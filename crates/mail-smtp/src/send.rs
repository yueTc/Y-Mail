//! SMTP 投递（Wave 5）。
//!
//! 流程：建连 → EHLO → 可选 STARTTLS → 认证 → MAIL FROM → 逐个 RCPT TO
//! → DATA（正文做点号转义）→ QUIT。
//!
//! 错误分类只有四类：临时（4xx，可重试）、永久（5xx，不重试）、认证、网络。
//! 重试策略不在本 crate：投递本身不重发，由 mail-core 的 outbox 队列统一控制，
//! 避免网络抖动时重复投递同一封信。

use std::time::Duration;

use mail_domain::account::Security;
use mail_domain::auth::AuthMaterial;
use mail_domain::error::{ConnectionError, ConnectionErrorKind};
use mail_domain::proxy::ProxyRoute;
use mail_net::Stream;
use tokio::io::AsyncWriteExt;

use crate::message::normalize_address;
use crate::protocol::{authenticate, connect_greeted, read_reply, send_command, start_session};

/// 单封邮件上限；与 MIME 组装层保持一致。
pub const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;

/// 投递需要的全部信息。
#[derive(Clone, PartialEq, Eq)]
pub struct SendRequest {
    /// 发件服务器地址。
    pub host: String,
    /// 发件服务器端口。
    pub port: u16,
    /// 加密方式。
    pub security: Security,
    /// 登录名（多数邮箱就是邮箱地址）。
    pub username: String,
    /// 认证材料：授权码或 OAuth2 访问令牌；只用于认证命令，绝不出现在日志与错误里。
    pub auth: AuthMaterial,
    /// 整个投递的超时时间。
    pub timeout: Duration,
    /// 信封发件人。
    pub mail_from: String,
    /// 信封收件人（发件人自己不在其中）。
    pub recipients: Vec<String>,
    /// 已组装好的 MIME 字节（CRLF 行尾）。
    pub raw: Vec<u8>,
}

impl std::fmt::Debug for SendRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // 授权码不进 Debug 输出，避免被上层日志间接带出去。
        f.debug_struct("SendRequest")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("security", &self.security)
            .field("username", &self.username)
            .field("mail_from", &self.mail_from)
            .field("recipients", &self.recipients)
            .field("raw_bytes", &self.raw.len())
            .finish_non_exhaustive()
    }
}

/// 投递结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SendReport {
    /// 服务器接受的收件人数量。
    pub accepted_recipients: usize,
}

/// 投递失败的大类，决定 outbox 是退回队列还是标记永久失败。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendErrorKind {
    /// 临时失败（4xx、网络抖动、超时），可以稍后重试。
    Temporary,
    /// 永久失败（5xx、地址被拒），重试没有意义。
    Permanent,
    /// 认证失败，需要用户检查授权码。
    Auth,
    /// 连接阶段失败（DNS、TCP、代理、加密握手），当作临时失败重试。
    Network,
}

impl SendErrorKind {
    /// 是否值得自动重试。
    pub fn is_retryable(self) -> bool {
        matches!(self, Self::Temporary | Self::Network)
    }
}

/// 一条面向用户的投递错误；`message` 已脱敏，可直接进 outbox.last_error。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SendError {
    /// 失败大类。
    pub kind: SendErrorKind,
    /// 服务器返回码（连接阶段失败时为 None）。
    pub code: Option<u16>,
    /// 脱敏后的中文描述。
    pub message: String,
}

impl SendError {
    fn new(kind: SendErrorKind, code: Option<u16>, message: impl Into<String>) -> Self {
        Self {
            kind,
            code,
            message: message.into(),
        }
    }

    /// 由连接阶段错误转换。
    fn from_connection(error: ConnectionError) -> Self {
        let kind = match error.kind {
            ConnectionErrorKind::AuthFailed => SendErrorKind::Auth,
            _ => SendErrorKind::Network,
        };
        Self::new(kind, None, error.message)
    }

    /// 由服务器返回码转换：4xx 临时，5xx 永久。
    fn from_reply(stage: &str, code: u16, summary: &str) -> Self {
        let kind = if code >= 500 {
            SendErrorKind::Permanent
        } else {
            SendErrorKind::Temporary
        };
        let detail = if summary.is_empty() {
            String::new()
        } else {
            format!("：{summary}")
        };
        Self::new(
            kind,
            Some(code),
            format!("服务器在{stage}阶段拒绝了本次投递（返回码 {code}）{detail}"),
        )
    }
}

impl std::fmt::Display for SendError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for SendError {}

/// 投递一封已经组装好的邮件。不做重试。
pub async fn send(request: &SendRequest, route: Option<&ProxyRoute>) -> Result<SendReport, SendError> {
    validate(request)?;
    match tokio::time::timeout(request.timeout, run(request, route)).await {
        Ok(result) => result,
        Err(_) => Err(SendError::new(
            SendErrorKind::Temporary,
            None,
            "投递超时：服务器在规定时间内没有完成应答",
        )),
    }
}

fn validate(request: &SendRequest) -> Result<(), SendError> {
    if request.host.trim().is_empty() {
        return Err(SendError::new(
            SendErrorKind::Permanent,
            None,
            "发件服务器地址为空，请到账号设置里检查",
        ));
    }
    if request.username.trim().is_empty() {
        return Err(SendError::new(
            SendErrorKind::Auth,
            None,
            "登录名为空，请到账号设置里检查",
        ));
    }
    if request.auth.is_empty() {
        return Err(SendError::new(
            SendErrorKind::Auth,
            None,
            "账号没有可用的凭据，请到账号设置里重新填写或授权",
        ));
    }
    if request.mail_from.trim().is_empty() {
        return Err(SendError::new(
            SendErrorKind::Permanent,
            None,
            "发件人地址为空，无法投递",
        ));
    }
    // 信封地址是不可信输入：一个 `\r\n` 就能把 `MAIL FROM` 一条命令拆成两条，
    // 后面跟 `RCPT TO:` 就能把信投给任意人。这里和 MIME 组装层共用同一套规则。
    if normalize_address(&request.mail_from).is_none() {
        return Err(SendError::new(
            SendErrorKind::Permanent,
            None,
            "发件人地址里含换行、空白或尖括号等非法字符，无法投递",
        ));
    }
    if request.recipients.is_empty() {
        return Err(SendError::new(
            SendErrorKind::Permanent,
            None,
            "没有收件人，无法投递",
        ));
    }
    if request
        .recipients
        .iter()
        .any(|item| normalize_address(item).is_none())
    {
        return Err(SendError::new(
            SendErrorKind::Permanent,
            None,
            "收件人地址里含换行、空白或尖括号等非法字符，无法投递",
        ));
    }
    if request.raw.is_empty() {
        return Err(SendError::new(
            SendErrorKind::Permanent,
            None,
            "邮件内容为空，无法投递",
        ));
    }
    if request.raw.len() > MAX_MESSAGE_BYTES {
        return Err(SendError::new(
            SendErrorKind::Permanent,
            None,
            format!("邮件太大（超过 {MAX_MESSAGE_BYTES} 字节），请减少附件后重试"),
        ));
    }
    Ok(())
}

async fn run(request: &SendRequest, route: Option<&ProxyRoute>) -> Result<SendReport, SendError> {
    let stream = connect_greeted(
        &request.host,
        request.port,
        request.security,
        route,
        request.timeout,
    )
    .await
    .map_err(SendError::from_connection)?;
    let (mut stream, ehlo) = start_session(stream, request.security, &request.host)
        .await
        .map_err(SendError::from_connection)?;

    authenticate(&mut stream, &request.username, &request.auth, &ehlo)
        .await
        .map_err(SendError::from_connection)?;

    let from = sanitize_path(&request.mail_from);
    expect_reply(&mut stream, &format!("MAIL FROM:<{from}>"), "发件人").await?;

    for recipient in &request.recipients {
        let address = sanitize_path(recipient);
        let command = format!("RCPT TO:<{address}>");
        let reply = send_command(&mut stream, &command)
            .await
            .map_err(SendError::from_connection)?;
        if reply.code != 250 && reply.code != 251 {
            return Err(SendError::from_reply("收件人", reply.code, &reply.summary()));
        }
    }

    let reply = send_command(&mut stream, "DATA")
        .await
        .map_err(SendError::from_connection)?;
    if reply.code != 354 {
        return Err(SendError::from_reply("正文", reply.code, &reply.summary()));
    }
    write_data(&mut stream, &request.raw)
        .await
        .map_err(SendError::from_connection)?;
    let reply = read_reply(&mut stream)
        .await
        .map_err(SendError::from_connection)?;
    if reply.code != 250 {
        return Err(SendError::from_reply("投递", reply.code, &reply.summary()));
    }

    // 退出失败不影响「已经投递成功」的结论。
    match send_command(&mut stream, "QUIT").await {
        Ok(reply) if reply.code != 221 => {
            tracing::debug!(code = reply.code, "退出命令没有得到预期应答");
        }
        Ok(_) => {}
        Err(error) => {
            tracing::debug!(kind = %error.kind.label(), "退出命令失败，不影响投递结果");
        }
    }

    Ok(SendReport {
        accepted_recipients: request.recipients.len(),
    })
}

/// 发一条期望 250 的命令（MAIL FROM）。
async fn expect_reply(stream: &mut Stream, command: &str, stage: &str) -> Result<(), SendError> {
    let reply = send_command(stream, command)
        .await
        .map_err(SendError::from_connection)?;
    if reply.code != 250 {
        return Err(SendError::from_reply(stage, reply.code, &reply.summary()));
    }
    Ok(())
}

/// 写 DATA 内容：点号转义 + 结束标记 `\r\n.\r\n`。
async fn write_data(stream: &mut Stream, raw: &[u8]) -> Result<(), ConnectionError> {
    let (body, fixed_breaks) = normalize_crlf(raw);
    if fixed_breaks > 0 {
        // 裸 LF / 裸 CR 会让服务器按自己的理解断行，行首点号的转义规则随之失效：
        // 正文里一行开头的 `.` 就再也转不成 `..`，可以直接伪造结束标记 `\r\n.\r\n`。
        tracing::debug!("正文里有 {fixed_breaks} 处裸换行，已统一成 CRLF");
    }
    let raw = body.as_slice();
    let mut payload = Vec::with_capacity(raw.len() + 16);
    // 逐行处理；行首的点号要双写，这是 SMTP 的转义规则。
    let mut start = 0usize;
    while start < raw.len() {
        let end = raw[start..]
            .windows(2)
            .position(|pair| pair == b"\r\n")
            .map(|offset| start + offset + 2)
            .unwrap_or(raw.len());
        let line = &raw[start..end];
        if line.first() == Some(&b'.') {
            payload.push(b'.');
        }
        payload.extend_from_slice(line);
        start = end;
    }
    if !payload.ends_with(b"\r\n") {
        payload.extend_from_slice(b"\r\n");
    }
    payload.extend_from_slice(b".\r\n");

    stream
        .write_all(&payload)
        .await
        .map_err(|error| ConnectionError::network(format!("发送邮件正文失败：{error}")))?;
    stream
        .flush()
        .await
        .map_err(|error| ConnectionError::network(format!("发送邮件正文失败：{error}")))
}

/// 把正文里的裸 LF / 裸 CR 统一成 CRLF，返回（新正文，修正了几处）。
///
/// SMTP 的 DATA 阶段只认 CRLF 作行结束。正文里若混进裸 LF，服务器会把两行并成一行，
/// [`write_data`] 里按 `\r\n` 切行做点号转义的前提就不成立了。
fn normalize_crlf(raw: &[u8]) -> (Vec<u8>, usize) {
    let mut out = Vec::with_capacity(raw.len() + 16);
    let mut fixed = 0usize;
    let mut index = 0usize;
    while index < raw.len() {
        match raw[index] {
            b'\r' => {
                if raw.get(index + 1) == Some(&b'\n') {
                    out.extend_from_slice(b"\r\n");
                    index += 2;
                } else {
                    out.extend_from_slice(b"\r\n");
                    fixed += 1;
                    index += 1;
                }
            }
            b'\n' => {
                out.extend_from_slice(b"\r\n");
                fixed += 1;
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    (out, fixed)
}

/// 去掉地址里的尖括号与首尾空白，并滤掉任何能把命令行拼坏的字符。
///
/// 这是第二层防线：[`validate`] 已经拒绝过非法地址，这里再滤一遍，
/// 保证就算有人绕过 `validate`，也拼不出第二行命令。
fn sanitize_path(value: &str) -> String {
    value
        .trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim()
        .chars()
        .filter(|ch| {
            !ch.is_control() && !ch.is_whitespace() && !matches!(ch, '<' | '>' | ',' | ';' | '"' | '\\')
        })
        .collect()
}
#[cfg(test)]
mod tests {
    use std::time::Duration;

    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;
    use mail_domain::account::Security;
    use mail_domain::auth::AuthMaterial;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{TcpListener, TcpStream};

    use super::{normalize_crlf, sanitize_path, send, SendErrorKind, SendRequest};
    use crate::message::normalize_address;

    fn request(port: u16) -> SendRequest {
        SendRequest {
            host: "127.0.0.1".to_string(),
            port,
            security: Security::Plain,
            username: "user@example.com".to_string(),
            auth: AuthMaterial::password("pw-secret"),
            timeout: Duration::from_secs(5),
            mail_from: "user@example.com".to_string(),
            recipients: vec!["to@example.com".to_string()],
            raw: b"Subject: test\r\n\r\nline 1\r\n.line 2\r\n".to_vec(),
        }
    }

    fn bearer_request(port: u16) -> SendRequest {
        SendRequest {
            auth: AuthMaterial::bearer("tok-secret-123"),
            ..request(port)
        }
    }

    async fn read_line(reader: &mut BufReader<TcpStream>) -> String {
        let mut line = String::new();
        reader.read_line(&mut line).await.expect("读取失败");
        line.trim_end().to_string()
    }

    /// 假服务器：欢迎 → EHLO/AUTH → 投递命令；`data_reply` 控制最终应答。
    async fn serve(listener: TcpListener, final_reply: &'static str) {
        let (socket, _) = listener.accept().await.expect("接受连接失败");
        let mut reader = BufReader::new(socket);
        reader
            .get_mut()
            .write_all(b"220 ready\r\n")
            .await
            .expect("写入失败");
        let ehlo = read_line(&mut reader).await;
        assert!(ehlo.starts_with("EHLO "), "{ehlo}");
        reader
            .get_mut()
            .write_all(b"250-smtp.example.com\r\n250 AUTH PLAIN\r\n")
            .await
            .expect("写入失败");
        let auth = read_line(&mut reader).await;
        assert!(auth.starts_with("AUTH PLAIN "), "{auth}");
        reader.get_mut().write_all(b"235 ok\r\n").await.expect("写入失败");
        let mail = read_line(&mut reader).await;
        assert_eq!(mail, "MAIL FROM:<user@example.com>");
        reader.get_mut().write_all(b"250 ok\r\n").await.expect("写入失败");
        let rcpt = read_line(&mut reader).await;
        assert_eq!(rcpt, "RCPT TO:<to@example.com>");
        reader.get_mut().write_all(b"250 ok\r\n").await.expect("写入失败");
        let data = read_line(&mut reader).await;
        assert_eq!(data, "DATA");
        reader
            .get_mut()
            .write_all(b"354 go ahead\r\n")
            .await
            .expect("写入失败");
        // 读到单独一行的点号为止，检查点号转义。
        let mut body = String::new();
        loop {
            let line = read_line(&mut reader).await;
            body.push_str(&line);
            body.push('\n');
            if line == "." {
                break;
            }
        }
        assert!(body.contains("..line 2"), "行首点号应双写：{body}");
        reader
            .get_mut()
            .write_all(final_reply.as_bytes())
            .await
            .expect("写入失败");
        if final_reply.starts_with("250") {
            let quit = read_line(&mut reader).await;
            assert_eq!(quit, "QUIT");
            reader
                .get_mut()
                .write_all(b"221 bye\r\n")
                .await
                .expect("写入失败");
        }
    }

    #[tokio::test]
    async fn 投递成功并按顺序走完命令() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("绑定失败");
        let addr = listener.local_addr().expect("取地址失败");
        tokio::spawn(serve(listener, "250 2.0.0 queued as ABC\r\n"));

        let report = send(&request(addr.port()), None).await.expect("应投递成功");
        assert_eq!(report.accepted_recipients, 1);
    }

    #[tokio::test]
    async fn 认证被拒归类为认证失败且错误不含密码() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("绑定失败");
        let addr = listener.local_addr().expect("取地址失败");
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.expect("接受连接失败");
            let mut reader = BufReader::new(socket);
            reader
                .get_mut()
                .write_all(b"220 ready\r\n")
                .await
                .expect("写入失败");
            let _ = read_line(&mut reader).await;
            reader
                .get_mut()
                .write_all(b"250 AUTH PLAIN\r\n")
                .await
                .expect("写入失败");
            let auth = read_line(&mut reader).await;
            reader
                .get_mut()
                .write_all(format!("535 bad credentials ({auth})\r\n").as_bytes())
                .await
                .expect("写入失败");
        });

        let err = send(&request(addr.port()), None).await.expect_err("应失败");
        assert_eq!(err.kind, SendErrorKind::Auth);
        assert!(!err.message.contains("pw-secret"));
        let encoded = {
            let mut raw = vec![0];
            raw.extend_from_slice(b"user@example.com");
            raw.push(0);
            raw.extend_from_slice(b"pw-secret");
            STANDARD.encode(raw)
        };
        assert!(!err.message.contains(&encoded));
    }

    #[tokio::test]
    async fn 令牌账号投递走xoauth2认证() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("绑定失败");
        let addr = listener.local_addr().expect("取地址失败");
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.expect("接受连接失败");
            let mut reader = BufReader::new(socket);
            reader
                .get_mut()
                .write_all(b"220 ready\r\n")
                .await
                .expect("写入失败");
            let ehlo = read_line(&mut reader).await;
            assert!(ehlo.starts_with("EHLO "), "{ehlo}");
            reader
                .get_mut()
                .write_all(b"250-smtp.example.com\r\n250 AUTH XOAUTH2\r\n")
                .await
                .expect("写入失败");
            let auth = read_line(&mut reader).await;
            let token = auth.strip_prefix("AUTH XOAUTH2 ").expect("应走 XOAUTH2");
            let decoded = STANDARD.decode(token).expect("应是 base64");
            assert_eq!(
                decoded,
                mail_domain::auth::xoauth2_sasl("user@example.com", "tok-secret-123")
            );
            reader.get_mut().write_all(b"235 ok\r\n").await.expect("写入失败");
            let mail = read_line(&mut reader).await;
            assert_eq!(mail, "MAIL FROM:<user@example.com>");
            reader.get_mut().write_all(b"250 ok\r\n").await.expect("写入失败");
            let rcpt = read_line(&mut reader).await;
            assert_eq!(rcpt, "RCPT TO:<to@example.com>");
            reader.get_mut().write_all(b"250 ok\r\n").await.expect("写入失败");
            let data = read_line(&mut reader).await;
            assert_eq!(data, "DATA");
            reader
                .get_mut()
                .write_all(b"354 go ahead\r\n")
                .await
                .expect("写入失败");
            loop {
                if read_line(&mut reader).await == "." {
                    break;
                }
            }
            reader.get_mut().write_all(b"250 ok\r\n").await.expect("写入失败");
            let quit = read_line(&mut reader).await;
            assert_eq!(quit, "QUIT");
            reader
                .get_mut()
                .write_all(b"221 bye\r\n")
                .await
                .expect("写入失败");
        });

        let report = send(&bearer_request(addr.port()), None)
            .await
            .expect("应投递成功");
        assert_eq!(report.accepted_recipients, 1);
    }

    #[tokio::test]
    async fn 令牌认证被拒时错误不泄露令牌与回显内容() {
        let encoded = STANDARD.encode(mail_domain::auth::xoauth2_sasl(
            "user@example.com",
            "tok-secret-123",
        ));
        let echo = encoded.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("绑定失败");
        let addr = listener.local_addr().expect("取地址失败");
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.expect("接受连接失败");
            let mut reader = BufReader::new(socket);
            reader
                .get_mut()
                .write_all(b"220 ready\r\n")
                .await
                .expect("写入失败");
            let _ = read_line(&mut reader).await;
            reader
                .get_mut()
                .write_all(b"250-smtp.example.com\r\n250 AUTH XOAUTH2\r\n")
                .await
                .expect("写入失败");
            let _ = read_line(&mut reader).await;
            reader
                .get_mut()
                .write_all(format!("334 {echo}\r\n").as_bytes())
                .await
                .expect("写入失败");
            let blank = read_line(&mut reader).await;
            assert!(blank.is_empty(), "应回空行：{blank}");
            reader
                .get_mut()
                .write_all(format!("535 5.7.8 bad token ({echo})\r\n").as_bytes())
                .await
                .expect("写入失败");
        });

        let err = send(&bearer_request(addr.port()), None)
            .await
            .expect_err("应认证失败");
        assert_eq!(err.kind, SendErrorKind::Auth);
        assert!(!err.message.contains("tok-secret-123"));
        assert!(!err.message.contains(&encoded), "错误不得包含 base64 令牌");
    }

    #[tokio::test]
    async fn 收件人被临时拒绝归为可重试() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("绑定失败");
        let addr = listener.local_addr().expect("取地址失败");
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.expect("接受连接失败");
            let mut reader = BufReader::new(socket);
            reader
                .get_mut()
                .write_all(b"220 ready\r\n")
                .await
                .expect("写入失败");
            let _ = read_line(&mut reader).await;
            reader
                .get_mut()
                .write_all(b"250 AUTH PLAIN\r\n")
                .await
                .expect("写入失败");
            let _ = read_line(&mut reader).await;
            reader.get_mut().write_all(b"235 ok\r\n").await.expect("写入失败");
            let _ = read_line(&mut reader).await;
            reader.get_mut().write_all(b"250 ok\r\n").await.expect("写入失败");
            let _ = read_line(&mut reader).await;
            reader
                .get_mut()
                .write_all(b"450 mailbox busy\r\n")
                .await
                .expect("写入失败");
        });

        let err = send(&request(addr.port()), None).await.expect_err("应失败");
        assert_eq!(err.kind, SendErrorKind::Temporary);
        assert!(err.kind.is_retryable());
        assert_eq!(err.code, Some(450));
    }

    #[tokio::test]
    async fn 收件人被永久拒绝归为不可重试() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("绑定失败");
        let addr = listener.local_addr().expect("取地址失败");
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.expect("接受连接失败");
            let mut reader = BufReader::new(socket);
            reader
                .get_mut()
                .write_all(b"220 ready\r\n")
                .await
                .expect("写入失败");
            let _ = read_line(&mut reader).await;
            reader
                .get_mut()
                .write_all(b"250 AUTH PLAIN\r\n")
                .await
                .expect("写入失败");
            let _ = read_line(&mut reader).await;
            reader.get_mut().write_all(b"235 ok\r\n").await.expect("写入失败");
            let _ = read_line(&mut reader).await;
            reader.get_mut().write_all(b"250 ok\r\n").await.expect("写入失败");
            let _ = read_line(&mut reader).await;
            reader
                .get_mut()
                .write_all(b"550 no such user\r\n")
                .await
                .expect("写入失败");
        });

        let err = send(&request(addr.port()), None).await.expect_err("应失败");
        assert_eq!(err.kind, SendErrorKind::Permanent);
        assert!(!err.kind.is_retryable());
        assert_eq!(err.code, Some(550));
    }

    #[tokio::test]
    async fn 正文阶段临时拒绝可重试() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("绑定失败");
        let addr = listener.local_addr().expect("取地址失败");
        tokio::spawn(serve(listener, "451 try later\r\n"));

        let err = send(&request(addr.port()), None).await.expect_err("应失败");
        assert_eq!(err.kind, SendErrorKind::Temporary);
        assert_eq!(err.code, Some(451));
    }

    #[tokio::test]
    async fn 连不上时归为网络类可重试() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("绑定失败");
        let addr = listener.local_addr().expect("取地址失败");
        drop(listener);

        let err = send(&request(addr.port()), None).await.expect_err("应失败");
        assert_eq!(err.kind, SendErrorKind::Network);
        assert!(err.kind.is_retryable());
    }

    #[tokio::test]
    async fn 没有收件人时不连网直接拒绝() {
        let mut request = request(1);
        request.recipients.clear();
        let err = send(&request, None).await.expect_err("应失败");
        assert_eq!(err.kind, SendErrorKind::Permanent);
    }

    #[tokio::test]
    async fn 调试输出不包含授权码() {
        let request = request(1);
        let text = format!("{request:?}");
        assert!(!text.contains("pw-secret"), "{text}");
    }

    #[tokio::test]
    async fn 发件人地址含换行时直接拒绝且不连网() {
        let mut request = request(1);
        request.mail_from = "user@example.com\r\nRCPT TO:<attacker@example.com>".to_string();
        let err = send(&request, None).await.expect_err("含换行的发件人必须被拒");
        assert_eq!(err.kind, SendErrorKind::Permanent);
        assert!(err.message.contains("非法字符"), "{}", err.message);
        assert!(
            !err.message.contains("attacker"),
            "错误信息不许回显地址：{}",
            err.message
        );
    }

    #[tokio::test]
    async fn 收件人地址含换行空白或尖括号时直接拒绝() {
        for recipient in [
            "victim@example.com;\r\nRCPT TO:<attacker@example.com>",
            "victim@example.com RCPT TO:<attacker@example.com>",
            "victim@exam\rple.com",
            "victim@example.com\nx@y.com",
            "victim example.com",
        ] {
            let mut request = request(1);
            request.recipients = vec![recipient.to_string()];
            let err = send(&request, None).await.expect_err("非法收件人必须被拒");
            assert_eq!(err.kind, SendErrorKind::Permanent, "{recipient:?}");
        }
    }

    #[test]
    fn 首尾尖括号与空白会被规整掉不算非法() {
        // `<>` 是 MIME 里合法的路径写法，首尾换行也进不了命令行（trim 掉了），
        // 规整就行，没必要让用户改地址；夹在中间的控制字符才是注入。
        assert!(normalize_address("victim@example.com>").is_some());
        assert!(normalize_address("victim@example.com\r").is_some());
        assert_eq!(
            normalize_address("<victim@example.com>").as_deref(),
            Some("victim@example.com")
        );
    }

    #[test]
    fn 裸换行会被统一成crlf() {
        let (fixed_lf, count) = normalize_crlf(b"a\nb");
        assert_eq!(fixed_lf, b"a\r\nb");
        assert_eq!(count, 1);

        let (fixed_cr, count) = normalize_crlf(b"a\rb");
        assert_eq!(fixed_cr, b"a\r\nb");
        assert_eq!(count, 1);

        let (untouched, count) = normalize_crlf(b"a\r\nb");
        assert_eq!(untouched, b"a\r\nb");
        assert_eq!(count, 0);
    }

    #[test]
    fn 地址消毒会滤掉换行与尖括号() {
        assert_eq!(sanitize_path("<a@b.com>"), "a@b.com");
        assert_eq!(
            sanitize_path("a@b.com\r\nRCPT TO:<x@y.com>"),
            "a@b.comRCPTTO:x@y.com"
        );
    }
}
