//! 连接与命令收发：建连、可选 STARTTLS、登录、能力协商、抓取与 IDLE。

use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use mail_domain::account::Security;
use mail_domain::auth::{xoauth2_sasl, AuthMaterial};
use mail_domain::error::ConnectionError;
use mail_domain::proxy::ProxyRoute;
use mail_net::io::write_crlf_line;
use mail_net::{connect_tcp, tls_wrap, Stream};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::parse::{
    body_structure_has_attachments, format_uid_set, parse_fetch_line, parse_list_line, parse_search_line,
    parse_select_line, quote_imap_string, trailing_literal, SelectEvent, Value,
};
use super::{
    folder_rejection_reason, Address, ClientConfig, Envelope, FolderInfo, IdleInterrupt, IdleOutcome,
    ImapClient, MailboxStatus, MessageMeta,
};

/// 单行上限。
const MAX_LINE: usize = 8 * 1024 * 1024;
/// 一条应答里累计内容上限。
const MAX_TOTAL: usize = 32 * 1024 * 1024;
/// 一条命令的整串应答最多攒多少字节。
///
/// `MAX_TOTAL` 只管单条逻辑行；服务器可以一直发不带命令标签的行，
/// 原来的写法会把这些行全塞进 Vec 里，内存没有上限。
const MAX_REPLY_TOTAL: usize = 64 * 1024 * 1024;
/// 单封邮件原文上限（32 MiB，与解析层一致）。
const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;
/// 自报身份用的客户端名。
const CLIENT_NAME: &str = "ymail";
const TIMEOUT_TEXT: &str = "连接超时：服务器在规定时间内没有完成应答";

/// 一条服务器命令的应答。
pub(crate) struct CommandReply {
    pub status: String,
    pub detail: String,
    pub lines: Vec<Vec<u8>>,
}

impl ImapClient {
    /// 建连 → 欢迎语 → STARTTLS（可选）→ 登录 → 能力 → 必要时自报身份。
    pub async fn connect(config: &ClientConfig, route: Option<&ProxyRoute>) -> Result<Self, ConnectionError> {
        validate(config)?;
        match tokio::time::timeout(config.timeout, connect_inner(config, route)).await {
            Ok(result) => result,
            Err(_) => Err(ConnectionError::timeout(TIMEOUT_TEXT)),
        }
    }

    /// 服务器能力清单（大写）。
    pub fn capabilities(&self) -> &[String] {
        &self.capabilities
    }

    /// 服务器是否广告了某项能力（大小写不敏感）。
    pub fn supports(&self, capability: &str) -> bool {
        self.capabilities
            .iter()
            .any(|item| item.eq_ignore_ascii_case(capability))
    }

    /// 列出全部文件夹。
    pub async fn list_folders(&mut self) -> Result<Vec<FolderInfo>, ConnectionError> {
        let reply = self.command("LIST \"\" \"*\"").await?;
        if reply.status != "OK" {
            return Err(ConnectionError::protocol(format!(
                "读取文件夹列表失败：{}",
                reply.detail
            )));
        }
        let mut folders = Vec::new();
        for line in &reply.lines {
            if let Some(parsed) = parse_list_line(line) {
                folders.push(FolderInfo {
                    full_path: parsed.full_path,
                    server_path: parsed.server_path,
                    delimiter: parsed.delimiter,
                    attributes: parsed.attributes,
                });
            }
        }
        Ok(folders)
    }

    /// 选中一个文件夹并读取 UIDVALIDITY / UIDNEXT / 未读数。
    pub async fn select(&mut self, folder: &str) -> Result<MailboxStatus, ConnectionError> {
        let name = quote_imap_string(folder)?;
        let reply = self.command(&format!("SELECT {name}")).await?;
        if reply.status != "OK" {
            return Err(ConnectionError::rejected(format!(
                "打开文件夹失败：{}",
                reply.detail
            )));
        }
        let mut status = MailboxStatus::default();
        for line in &reply.lines {
            match parse_select_line(line) {
                Some(SelectEvent::Exists(n)) => status.exists = n,
                Some(SelectEvent::UidValidity(n)) => status.uidvalidity = Some(n),
                Some(SelectEvent::UidNext(n)) => status.uidnext = Some(n),
                Some(SelectEvent::Unseen(n)) => status.unseen = n,
                None => {}
            }
        }
        // 记下这次成功打开的文件夹；服务器后续若意外取消选中，搜索/抓取可以自动重开。
        self.selected_folder = Some(folder.to_string());
        Ok(status)
    }

    /// 在服务器上新建一个文件夹；`server_path` 必须是已编码的服务器路径。
    pub async fn create_folder(&mut self, server_path: &str) -> Result<(), ConnectionError> {
        let name = quote_imap_string(server_path)?;
        let reply = self.command(&format!("CREATE {name}")).await?;
        if reply.status != "OK" {
            tracing::debug!(detail = %reply.detail, "服务商拒绝新建文件夹");
            return Err(ConnectionError::rejected(format!(
                "新建文件夹失败：{}",
                folder_rejection_reason(&reply.detail)
            )));
        }
        Ok(())
    }

    /// 在服务器上重命名文件夹；两个参数都必须是已编码的服务器路径。
    pub async fn rename_folder(&mut self, from: &str, to: &str) -> Result<(), ConnectionError> {
        let from = quote_imap_string(from)?;
        let to = quote_imap_string(to)?;
        let reply = self.command(&format!("RENAME {from} {to}")).await?;
        if reply.status != "OK" {
            tracing::debug!(detail = %reply.detail, "服务商拒绝重命名文件夹");
            return Err(ConnectionError::rejected(format!(
                "重命名文件夹失败：{}",
                folder_rejection_reason(&reply.detail)
            )));
        }
        Ok(())
    }

    /// 在服务器上删除一个空文件夹；`server_path` 必须是已编码的服务器路径。
    pub async fn delete_folder(&mut self, server_path: &str) -> Result<(), ConnectionError> {
        let name = quote_imap_string(server_path)?;
        let reply = self.command(&format!("DELETE {name}")).await?;
        if reply.status != "OK" {
            tracing::debug!(detail = %reply.detail, "服务商拒绝删除文件夹");
            return Err(ConnectionError::rejected(format!(
                "删除文件夹失败：{}",
                folder_rejection_reason(&reply.detail)
            )));
        }
        Ok(())
    }

    /// 把一封邮件复制到目标文件夹（目标必须是已编码的服务器路径）。
    pub async fn uid_copy(&mut self, uid: u32, destination: &str) -> Result<(), ConnectionError> {
        let target = quote_imap_string(destination)?;
        let command = format!("UID COPY {uid} {target}");
        let mut reply = self.command(&command).await?;
        if reply.status != "OK" && needs_reselect(&reply.detail) && self.recover_selection().await {
            reply = self.command(&command).await?;
        }
        if reply.status != "OK" {
            return Err(ConnectionError::rejected(format!(
                "复制邮件失败：{}",
                reply.detail
            )));
        }
        Ok(())
    }

    /// 把一封邮件移到目标文件夹。
    ///
    /// 服务器支持 `MOVE` 扩展就用一条 `UID MOVE`；否则回退成
    /// 「复制 → 标记删除 → 清理」。目标必须是已编码的服务器路径。
    pub async fn uid_move(&mut self, uid: u32, destination: &str) -> Result<(), ConnectionError> {
        let target = quote_imap_string(destination)?;
        if self.supports("MOVE") {
            let command = format!("UID MOVE {uid} {target}");
            let mut reply = self.command(&command).await?;
            if reply.status != "OK" && needs_reselect(&reply.detail) && self.recover_selection().await {
                reply = self.command(&command).await?;
            }
            if reply.status == "OK" {
                return Ok(());
            }
            tracing::debug!(detail = %reply.detail, "UID MOVE 被拒绝，改用复制加删除");
        }
        self.uid_copy(uid, destination).await?;
        self.uid_delete(uid).await
    }

    /// 彻底删除一封邮件：打上 `\Deleted` 标记后清理。
    ///
    /// 支持 `UIDPLUS` 时只清理这一封，避免误清同文件夹里其它已标记删除的邮件。
    pub async fn uid_delete(&mut self, uid: u32) -> Result<(), ConnectionError> {
        let command = format!("UID STORE {uid} +FLAGS.SILENT (\\Deleted)");
        let mut reply = self.command(&command).await?;
        if reply.status != "OK" && needs_reselect(&reply.detail) && self.recover_selection().await {
            reply = self.command(&command).await?;
        }
        if reply.status != "OK" {
            return Err(ConnectionError::rejected(format!(
                "删除邮件失败：{}",
                reply.detail
            )));
        }
        let expunge = if self.supports("UIDPLUS") {
            format!("UID EXPUNGE {uid}")
        } else {
            "EXPUNGE".to_string()
        };
        let reply = self.command(&expunge).await?;
        if reply.status != "OK" {
            return Err(ConnectionError::rejected(format!(
                "清理已删除邮件失败：{}",
                reply.detail
            )));
        }
        Ok(())
    }

    /// 上一次打开的文件夹仍然有效时，重新打开它；失败返回 false。
    async fn recover_selection(&mut self) -> bool {
        let folder = match self.selected_folder.clone() {
            Some(folder) => folder,
            None => return false,
        };
        self.select(&folder).await.is_ok()
    }

    /// 用 UID STORE 把一封邮件的 `\Flagged` 写回服务器。
    ///
    /// 只允许操作红旗：标红用 `+FLAGS.SILENT`，取消用 `-FLAGS.SILENT`。
    pub async fn uid_store_flags(&mut self, uid: u32, flagged: bool) -> Result<(), ConnectionError> {
        let operation = if flagged { "+FLAGS.SILENT" } else { "-FLAGS.SILENT" };
        let command = format!("UID STORE {uid} {operation} (\\Flagged)");
        let mut reply = self.command(&command).await?;
        // 和搜索/抓取一样：服务器若丢了选中状态，先重开文件夹再补一次。
        if reply.status != "OK" && needs_reselect(&reply.detail) && self.recover_selection().await {
            reply = self.command(&command).await?;
        }
        if reply.status != "OK" {
            return Err(ConnectionError::rejected(format!(
                "回写红旗失败：{}",
                reply.detail
            )));
        }
        Ok(())
    }

    /// 执行一次 UID 搜索，返回升序去重的 UID 列表。
    pub async fn uid_search(&mut self, criteria: &str) -> Result<Vec<u32>, ConnectionError> {
        let command = format!("UID SEARCH {criteria}");
        let mut reply = self.command(&command).await?;
        // 少数服务器会在长连接中途丢掉当前打开的文件夹，先自动重开再补一次。
        if reply.status != "OK" && needs_reselect(&reply.detail) && self.recover_selection().await {
            reply = self.command(&command).await?;
        }
        if reply.status != "OK" {
            return Err(ConnectionError::protocol(format!(
                "搜索邮件失败：{}",
                reply.detail
            )));
        }
        let mut uids: Vec<u32> = reply
            .lines
            .iter()
            .flat_map(|line| parse_search_line(line).unwrap_or_default())
            .collect();
        uids.sort_unstable();
        uids.dedup();
        Ok(uids)
    }

    /// 搜索某天（含）之后的邮件。
    pub async fn uid_search_since(&mut self, date: &str) -> Result<Vec<u32>, ConnectionError> {
        self.uid_search(&format!("SINCE {date}")).await
    }

    /// 搜索不小于 `from_uid` 的邮件。
    ///
    /// 注意 RFC 3501 的坑：`n:*` 在 n 超过最大 UID 时仍会返回最后一封，所以要再过滤。
    pub async fn uid_search_after(&mut self, from_uid: u32) -> Result<Vec<u32>, ConnectionError> {
        let found = self.uid_search(&format!("UID {from_uid}:*")).await?;
        Ok(found.into_iter().filter(|uid| *uid >= from_uid).collect())
    }

    /// 搜索小于 `bound` 的全部邮件（后台补齐用）。
    pub async fn uid_search_older_than(&mut self, bound: u32) -> Result<Vec<u32>, ConnectionError> {
        if bound <= 1 {
            return Ok(Vec::new());
        }
        self.uid_search(&format!("UID 1:{}", bound - 1)).await
    }

    /// 按 UID 抓取信封元数据。
    pub async fn fetch_metadata(&mut self, uids: &[u32]) -> Result<Vec<MessageMeta>, ConnectionError> {
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let set = format_uid_set(uids);
        let command = format!("UID FETCH {set} (UID FLAGS INTERNALDATE RFC822.SIZE ENVELOPE BODYSTRUCTURE)");
        let mut reply = self.command(&command).await?;
        // 和搜索同样的防御：服务器若丢失选中状态，就重开文件夹再抓一次。
        if reply.status != "OK" && needs_reselect(&reply.detail) && self.recover_selection().await {
            reply = self.command(&command).await?;
        }
        if reply.status != "OK" {
            return Err(ConnectionError::protocol(format!(
                "抓取邮件失败：{}",
                reply.detail
            )));
        }
        let mut messages = Vec::new();
        for line in &reply.lines {
            if let Some(parsed) = parse_fetch_line(line) {
                if let Some(uid) = parsed.uid {
                    messages.push(MessageMeta {
                        uid,
                        flags: parsed.flags,
                        internal_date: parsed.internal_date.unwrap_or_default(),
                        size: parsed.size.unwrap_or_default(),
                        envelope: parsed.envelope.as_deref().map(build_envelope).unwrap_or_default(),
                        has_attachments: parsed
                            .body_structure
                            .as_ref()
                            .is_some_and(body_structure_has_attachments),
                    });
                }
            }
        }
        Ok(messages)
    }

    /// 按 UID 拉取整封原文，供懒加载正文与附件使用。
    ///
    /// 用 `BODY.PEEK[]` 而不是 `BODY[]`，避免顺手把邮件标成已读；应答里的字面量按 `{n}`
    /// 长度原样读字节，不走会把字面量转义成引号串的通用读取，保证拿到的是原始 MIME 字节。
    pub async fn fetch_body_raw(&mut self, uid: u32) -> Result<Vec<u8>, ConnectionError> {
        let first = self.fetch_body_raw_once(uid).await;
        match first {
            Err(error) if needs_reselect(&error.message) && self.recover_selection().await => {
                self.fetch_body_raw_once(uid).await
            }
            other => other,
        }
    }

    /// 真正发送一次正文抓取；外层负责服务器丢失选中时的重试。
    async fn fetch_body_raw_once(&mut self, uid: u32) -> Result<Vec<u8>, ConnectionError> {
        if uid == 0 {
            return Err(ConnectionError::protocol("UID 不能为 0"));
        }
        let tag = self.next_tag();
        let line = format!("{tag} UID FETCH {uid} (BODY.PEEK[])");
        let command_timeout = self.timeout;
        match tokio::time::timeout(command_timeout, async {
            write_crlf_line(&mut self.stream, &line).await?;
            self.read_body_until_tag(&tag).await
        })
        .await
        {
            Ok(result) => result,
            Err(_) => Err(ConnectionError::timeout(TIMEOUT_TEXT)),
        }
    }

    /// 读到 tagged 应答为止，途中把 `{n}` 字面量按长度读成原始字节。
    async fn read_body_until_tag(&mut self, tag: &str) -> Result<Vec<u8>, ConnectionError> {
        let prefix = format!("{tag} ");
        let mut body: Option<Vec<u8>> = None;
        loop {
            let line = read_line_bytes(&mut self.stream, MAX_LINE).await?;
            if line.starts_with(prefix.as_bytes()) {
                let rest = String::from_utf8_lossy(&line[prefix.len()..]).to_string();
                let status = rest
                    .split_whitespace()
                    .next()
                    .unwrap_or_default()
                    .to_ascii_uppercase();
                if status != "OK" {
                    return Err(ConnectionError::protocol(format!(
                        "拉取邮件正文失败：{}",
                        self.sanitize(&rest)
                    )));
                }
                return body.ok_or_else(|| ConnectionError::protocol("服务器没有返回邮件正文"));
            }
            if let Some(length) = trailing_literal(&line) {
                if length > MAX_BODY_BYTES {
                    return Err(ConnectionError::protocol("邮件原文超过 32 MiB 上限，已拒绝拉取"));
                }
                let mut literal = vec![0u8; length];
                self.stream.read_exact(&mut literal).await.map_err(|err| {
                    ConnectionError::network(format!(
                        "读取服务器响应失败：{}",
                        mail_net::error::describe_io(&err)
                    ))
                })?;
                if body.is_none() {
                    body = Some(literal);
                }
                // 字面量后面还有半行收尾（如 `)`），留到下一轮当普通行读掉。
            }
        }
    }
    /// 把一封完整邮件原文追加到指定文件夹（发送成功后存一份到「已发送」）。
    ///
    /// 用带字面量的 APPEND：先发命令头，等服务器回 `+` 继续提示，再按长度发原始字节，
    /// 最后读 tagged 应答。`\Seen` 表示追加进去就按已读处理，不需要用户再点一次。
    pub async fn append(&mut self, folder: &str, raw: &[u8], seen: bool) -> Result<(), ConnectionError> {
        if raw.is_empty() {
            return Err(ConnectionError::protocol("要追加的邮件内容为空"));
        }
        if raw.len() > MAX_BODY_BYTES {
            return Err(ConnectionError::protocol("要追加的邮件超过 32 MiB 上限"));
        }
        let name = quote_imap_string(folder)?;
        let flags = if seen { "(\\Seen)" } else { "()" };
        let tag = self.next_tag();
        let head = format!("{tag} APPEND {name} {flags} {{{}}}", raw.len());
        let command_timeout = self.timeout;
        match tokio::time::timeout(command_timeout, async {
            write_crlf_line(&mut self.stream, &head).await?;
            // 服务器会先回 `+` 表示可以开始发内容。不是 `+` 就说明被拒了，直接读 tagged 应答给错误。
            let line = read_line_bytes(&mut self.stream, MAX_LINE).await?;
            if !line.starts_with(b"+") {
                return self.finish_append(&tag, Some(line)).await;
            }
            self.stream.write_all(raw).await.map_err(|err| {
                ConnectionError::network(format!(
                    "发送邮件内容失败：{}",
                    mail_net::error::describe_io(&err)
                ))
            })?;
            self.stream.write_all(b"\r\n").await.map_err(|err| {
                ConnectionError::network(format!(
                    "发送邮件内容失败：{}",
                    mail_net::error::describe_io(&err)
                ))
            })?;
            self.finish_append(&tag, None).await
        })
        .await
        {
            Ok(result) => result,
            Err(_) => Err(ConnectionError::timeout(TIMEOUT_TEXT)),
        }
    }

    /// 收尾 APPEND：读 tagged 应答，确认服务器真正收下。
    async fn finish_append(&mut self, tag: &str, first_line: Option<Vec<u8>>) -> Result<(), ConnectionError> {
        let prefix = format!("{tag} ");
        let mut pending = first_line;
        loop {
            let line = match pending.take() {
                Some(line) => line,
                None => read_line_bytes(&mut self.stream, MAX_LINE).await?,
            };
            if line.starts_with(prefix.as_bytes()) {
                let rest = String::from_utf8_lossy(&line[prefix.len()..]).to_string();
                let status = rest
                    .split_whitespace()
                    .next()
                    .unwrap_or_default()
                    .to_ascii_uppercase();
                if status != "OK" {
                    return Err(ConnectionError::protocol(format!(
                        "把邮件存入已发送失败：{}",
                        self.sanitize(&rest)
                    )));
                }
                return Ok(());
            }
            if line.starts_with(b"* BYE") {
                return Err(ConnectionError::rejected("服务器中断了连接"));
            }
        }
    }

    /// 在收件箱挂一次 IDLE，最多等 `wait`。
    pub async fn idle_wait(&mut self, wait: Duration) -> Result<IdleOutcome, ConnectionError> {
        self.idle_wait_inner(wait, None).await
    }

    /// 同 [`ImapClient::idle_wait`]，但被 `interrupt` 命中时立刻收尾。
    ///
    /// 停止同步用它把「等新邮件」喊醒：不再等满超时；连接会正常发 `DONE` 收尾，
    /// 之后仍可继续使用。
    pub async fn idle_wait_interruptible(
        &mut self,
        wait: Duration,
        interrupt: &IdleInterrupt,
    ) -> Result<IdleOutcome, ConnectionError> {
        self.idle_wait_inner(wait, Some(interrupt)).await
    }

    /// IDLE 的公共实现；`interrupt` 为 `None` 表示不响应打断。
    async fn idle_wait_inner(
        &mut self,
        wait: Duration,
        interrupt: Option<&IdleInterrupt>,
    ) -> Result<IdleOutcome, ConnectionError> {
        let tag = self.next_tag();
        write_crlf_line(&mut self.stream, &format!("{tag} IDLE")).await?;
        let deadline = tokio::time::Instant::now() + wait;
        let tagged = format!("{tag} ");

        // 先等 `+` 继续提示；服务器直接回 tagged 应答说明不支持 IDLE。
        loop {
            let line =
                match tokio::time::timeout_at(deadline, read_response(&mut self.stream, MAX_LINE, MAX_TOTAL))
                    .await
                {
                    Ok(result) => result?,
                    Err(_) => return Err(ConnectionError::timeout("等待 IDLE 继续提示超时")),
                };
            if line.starts_with(b"+") {
                break;
            }
            if line.starts_with(tagged.as_bytes()) {
                let detail = self.sanitize(&String::from_utf8_lossy(&line));
                return Err(ConnectionError::rejected(format!("服务器不支持 IDLE：{detail}")));
            }
            if is_bye_line(&line) {
                return Err(ConnectionError::network("服务器已结束收信连接"));
            }
        }

        let outcome = loop {
            let reading =
                tokio::time::timeout_at(deadline, read_response(&mut self.stream, MAX_LINE, MAX_TOTAL));
            tokio::pin!(reading);
            let line = match interrupt {
                Some(signal) => tokio::select! {
                    biased;
                    _ = signal.wait() => break IdleOutcome::Cancelled,
                    result = &mut reading => match result {
                        Ok(result) => result?,
                        Err(_) => break IdleOutcome::Timeout,
                    },
                },
                None => match reading.await {
                    Ok(result) => result?,
                    Err(_) => break IdleOutcome::Timeout,
                },
            };
            if is_change_line(&line) {
                break IdleOutcome::Changed;
            }
            if is_bye_line(&line) {
                return Err(ConnectionError::network("服务器已结束收信连接"));
            }
        };

        // 无论超时、有变化还是被喊停，都要用 DONE 收尾，再读掉 tagged 应答。
        write_crlf_line(&mut self.stream, "DONE").await?;
        let command_timeout = self.timeout;
        match tokio::time::timeout(command_timeout, self.read_until_tag(&tag)).await {
            Ok(result) => {
                result?;
            }
            Err(_) => return Err(ConnectionError::timeout("等待 IDLE 结束应答超时")),
        }
        Ok(outcome)
    }

    /// 体面退出；失败不报错（连接随对象一起释放）。
    pub async fn logout(&mut self) {
        let tag = self.next_tag();
        let line = format!("{tag} LOGOUT");
        let command_timeout = self.timeout;
        let _ = tokio::time::timeout(command_timeout, self.exchange(&tag, &line)).await;
    }

    async fn login(&mut self, username: &str, password: &str) -> Result<(), ConnectionError> {
        let user = quote_imap_string(username)?;
        let pass = quote_imap_string(password)?;
        let reply = self.command(&format!("LOGIN {user} {pass}")).await?;
        if reply.status != "OK" {
            tracing::debug!(reply = %reply.detail, "IMAP 登录未通过");
            return Err(ConnectionError::auth(
                "登录被服务器拒绝：请检查登录名与授权码（多数邮箱需要单独申请授权码）",
            ));
        }
        Ok(())
    }

    /// 用 OAuth2 访问令牌登录（SASL XOAUTH2）。
    ///
    /// 初始响应直接跟在命令后面，兼容 Gmail / Outlook；令牌只用于拼这一条命令，
    /// 已被登记进脱敏表，错误文案不会回显它。
    async fn login_xoauth2(&mut self, username: &str, token: &str) -> Result<(), ConnectionError> {
        if username.contains(['\r', '\n']) {
            return Err(ConnectionError::protocol("登录名包含不支持的换行符"));
        }
        let payload = STANDARD.encode(xoauth2_sasl(username, token));
        let tag = self.next_tag();
        let line = format!("{tag} AUTHENTICATE XOAUTH2 {payload}");
        write_crlf_line(&mut self.stream, &line).await?;
        let reply = self.read_auth_reply(&tag).await?;
        if reply.status != "OK" {
            tracing::debug!(reply = %reply.detail, "IMAP XOAUTH2 登录未通过");
            return Err(ConnectionError::auth(
                "OAuth2 授权被服务器拒绝：授权可能已过期，请重新授权",
            ));
        }
        Ok(())
    }

    /// 读取一次 SASL 交换的应答。
    ///
    /// 令牌被拒时服务器会先回一行 `+` 挑战，要求客户端再发一次响应才给最终错误码；
    /// 这里遇到 `+` 就回一个空行，然后继续等 tagged 应答。
    async fn read_auth_reply(&mut self, tag: &str) -> Result<CommandReply, ConnectionError> {
        let prefix = format!("{tag} ");
        let mut lines = Vec::new();
        let mut buffered = 0usize;
        loop {
            let line = read_response(&mut self.stream, MAX_LINE, MAX_TOTAL).await?;
            if line.starts_with(prefix.as_bytes()) {
                let rest = String::from_utf8_lossy(&line[prefix.len()..]).to_string();
                let status = rest
                    .split_whitespace()
                    .next()
                    .unwrap_or_default()
                    .to_ascii_uppercase();
                return Ok(CommandReply {
                    status,
                    detail: self.sanitize(&rest),
                    lines,
                });
            }
            if line.first() == Some(&b'+') {
                write_crlf_line(&mut self.stream, "").await?;
                continue;
            }
            if line.starts_with(b"* BYE") {
                return Err(ConnectionError::rejected("服务器中断了连接"));
            }
            buffered = buffered.saturating_add(line.len());
            if buffered > MAX_REPLY_TOTAL {
                return Err(ConnectionError::protocol(
                    "服务器一直发数据却不说命令结束，已中止",
                ));
            }
            lines.push(line);
        }
    }

    async fn load_capabilities(&mut self) -> Result<(), ConnectionError> {
        let reply = self.command("CAPABILITY").await?;
        if reply.status != "OK" {
            return Err(ConnectionError::protocol("服务器没有返回能力清单"));
        }
        let mut capabilities: Vec<String> = Vec::new();
        for line in &reply.lines {
            let text = String::from_utf8_lossy(line).to_ascii_uppercase();
            if let Some(rest) = text.strip_prefix("* CAPABILITY") {
                capabilities.extend(rest.split_whitespace().map(str::to_string));
            }
        }
        self.capabilities = capabilities;
        Ok(())
    }

    async fn send_id_if_supported(&mut self) -> Result<(), ConnectionError> {
        if !self.supports("ID") {
            return Ok(());
        }
        let id = format!(
            "ID (\"name\" \"{CLIENT_NAME}\" \"version\" \"{}\" \"vendor\" \"{CLIENT_NAME}\")",
            env!("CARGO_PKG_VERSION")
        );
        match self.command(&id).await {
            Ok(reply) if reply.status == "OK" => Ok(()),
            Ok(reply) => {
                tracing::debug!(status = %reply.status, "IMAP ID 命令未被接受");
                Ok(())
            }
            Err(err) => Err(err),
        }
    }

    async fn command(&mut self, command: &str) -> Result<CommandReply, ConnectionError> {
        let tag = self.next_tag();
        let line = format!("{tag} {command}");
        let command_timeout = self.timeout;
        match tokio::time::timeout(command_timeout, self.exchange(&tag, &line)).await {
            Ok(result) => result,
            Err(_) => Err(ConnectionError::timeout(TIMEOUT_TEXT)),
        }
    }

    async fn exchange(&mut self, tag: &str, line: &str) -> Result<CommandReply, ConnectionError> {
        write_crlf_line(&mut self.stream, line).await?;
        self.read_until_tag(tag).await
    }

    async fn read_until_tag(&mut self, tag: &str) -> Result<CommandReply, ConnectionError> {
        let prefix = format!("{tag} ");
        let mut lines = Vec::new();
        let mut buffered = 0usize;
        loop {
            let line = read_response(&mut self.stream, MAX_LINE, MAX_TOTAL).await?;
            if line.starts_with(prefix.as_bytes()) {
                let rest = String::from_utf8_lossy(&line[prefix.len()..]).to_string();
                let status = rest
                    .split_whitespace()
                    .next()
                    .unwrap_or_default()
                    .to_ascii_uppercase();
                return Ok(CommandReply {
                    status,
                    detail: self.sanitize(&rest),
                    lines,
                });
            }
            if line.starts_with(b"* BYE") {
                return Err(ConnectionError::rejected("服务器中断了连接"));
            }
            buffered = buffered.saturating_add(line.len());
            if buffered > MAX_REPLY_TOTAL {
                return Err(ConnectionError::protocol(
                    "服务器一直发数据却不说命令结束，已中止",
                ));
            }
            lines.push(line);
        }
    }

    /// 取下一个命令标签（`a001`、`a002`……）。
    ///
    /// 到 999 之后接着往上走，不回到 1：回绕会把仍在流水线里的旧 `a001`
    /// 和新发的 `a001` 混起来，长连接上就会把上一条命令的应答当成这一条的。
    fn next_tag(&mut self) -> String {
        let value = self.tag;
        // 上限留到 99999：一天几千条命令也够用很久，真到这一步说明连接该重建了。
        self.tag = if self.tag >= 99_999 { 1 } else { self.tag + 1 };
        format!("a{value:03}")
    }

    fn sanitize(&self, text: &str) -> String {
        let secrets: Vec<&str> = self.redactor.iter().map(String::as_str).collect();
        mail_net::error::redact(text, &secrets).trim().to_string()
    }
}

fn validate(config: &ClientConfig) -> Result<(), ConnectionError> {
    if config.host.trim().is_empty() {
        return Err(ConnectionError::protocol("收件服务器地址为空"));
    }
    if config.username.trim().is_empty() {
        return Err(ConnectionError::protocol("登录名为空"));
    }
    if config.auth.is_empty() {
        let hint = if config.auth.is_bearer() {
            "该账号还没有可用的登录令牌，请重新授权"
        } else {
            "请先填写授权码"
        };
        return Err(ConnectionError::auth(hint));
    }
    Ok(())
}

async fn connect_inner(
    config: &ClientConfig,
    route: Option<&ProxyRoute>,
) -> Result<ImapClient, ConnectionError> {
    let tcp = connect_tcp(&config.host, config.port, route, config.timeout).await?;
    let mut stream = match config.security {
        Security::Tls => tls_wrap(tcp, &config.host).await?,
        Security::StartTls | Security::Plain => Stream::plain(tcp),
    };

    let greeting = mail_net::io::read_crlf_line(&mut stream, 65536).await?;
    let upper = greeting.to_ascii_uppercase();
    let mut authenticated = false;
    if upper.starts_with("* PREAUTH") {
        authenticated = true;
    } else if upper.starts_with("* OK") {
        // 正常欢迎语，继续登录流程。
    } else if upper.starts_with("* BYE") {
        return Err(ConnectionError::rejected("服务器拒绝连接，并主动断开了会话"));
    } else {
        return Err(ConnectionError::protocol(
            "服务器欢迎语无法识别：请确认收件地址与端口是否正确",
        ));
    }

    let mut tag = 1u32;
    if config.security == Security::StartTls {
        let reply = send_raw_command(&mut stream, &format!("a{tag:03}"), "STARTTLS").await?;
        if reply.status != "OK" {
            return Err(ConnectionError::tls(
                "服务器没有接受 STARTTLS 升级请求，请改用 SSL/TLS 或检查端口",
            ));
        }
        tag += 1;
        stream = stream.wrap_tls(&config.host).await?;
    }

    let mut client = ImapClient {
        stream,
        tag,
        capabilities: Vec::new(),
        redactor: vec![config.auth.expose().to_string()],
        timeout: config.timeout,
        selected_folder: None,
    };

    if !authenticated {
        match &config.auth {
            AuthMaterial::Password(_) => {
                client.login(&config.username, config.auth.expose()).await?;
            }
            AuthMaterial::Bearer(_) => {
                client
                    .login_xoauth2(&config.username, config.auth.expose())
                    .await?;
            }
        }
    }
    client.load_capabilities().await?;
    client.send_id_if_supported().await?;
    Ok(client)
}

async fn send_raw_command(
    stream: &mut Stream,
    tag: &str,
    command: &str,
) -> Result<CommandReply, ConnectionError> {
    write_crlf_line(stream, &format!("{tag} {command}")).await?;
    let prefix = format!("{tag} ");
    let mut lines = Vec::new();
    loop {
        let line = read_response(stream, MAX_LINE, MAX_TOTAL).await?;
        if line.starts_with(prefix.as_bytes()) {
            let rest = String::from_utf8_lossy(&line[prefix.len()..]).to_string();
            let status = rest
                .split_whitespace()
                .next()
                .unwrap_or_default()
                .to_ascii_uppercase();
            return Ok(CommandReply {
                status,
                detail: rest.trim().to_string(),
                lines,
            });
        }
        lines.push(line);
    }
}

async fn read_line_bytes(stream: &mut Stream, max: usize) -> Result<Vec<u8>, ConnectionError> {
    let mut buffer = Vec::with_capacity(128);
    loop {
        if buffer.len() > max {
            return Err(ConnectionError::protocol("服务器返回的单行内容过长"));
        }
        let mut byte = [0u8; 1];
        let read = stream.read(&mut byte).await.map_err(|err| {
            ConnectionError::network(format!(
                "读取服务器响应失败：{}",
                mail_net::error::describe_io(&err)
            ))
        })?;
        if read == 0 {
            return Err(ConnectionError::network("服务器没有应答就断开了连接"));
        }
        buffer.push(byte[0]);
        if buffer.ends_with(b"\r\n") {
            buffer.truncate(buffer.len() - 2);
            return Ok(buffer);
        }
    }
}

/// 读一条完整应答：把 `{n}` 字面量折进同一逻辑行，并重新转义成引号串。
async fn read_response(
    stream: &mut Stream,
    max_line: usize,
    max_total: usize,
) -> Result<Vec<u8>, ConnectionError> {
    let mut physical = read_line_bytes(stream, max_line).await?;
    let mut logical = physical.clone();
    while let Some(length) = trailing_literal(&physical) {
        if length > max_line {
            return Err(ConnectionError::protocol("服务器返回的字面量过大"));
        }
        let mut literal = vec![0u8; length];
        stream.read_exact(&mut literal).await.map_err(|err| {
            ConnectionError::network(format!(
                "读取服务器响应失败：{}",
                mail_net::error::describe_io(&err)
            ))
        })?;
        if let Some(open) = physical.iter().rposition(|byte| *byte == b'{') {
            logical.truncate(logical.len().saturating_sub(physical.len() - open));
        }
        logical.extend_from_slice(&quote_literal(&literal));
        physical = read_line_bytes(stream, max_line).await?;
        logical.extend_from_slice(&physical);
        if logical.len() > max_total {
            return Err(ConnectionError::protocol("服务器返回的内容过大"));
        }
    }
    Ok(logical)
}

fn quote_literal(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len() + 2);
    out.push(b'"');
    for byte in bytes {
        if *byte == b'"' || *byte == b'\\' {
            out.push(b'\\');
        }
        out.push(*byte);
    }
    out.push(b'"');
    out
}

fn is_bye_line(line: &[u8]) -> bool {
    line.get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"* BYE"))
        && line.get(5).is_none_or(u8::is_ascii_whitespace)
}

fn is_change_line(line: &[u8]) -> bool {
    let Some(rest) = line.strip_prefix(b"* ") else {
        return false;
    };
    // 只认「序号/关键字打头」的形状：原来对整行做子串查找，
    // 一封正文里写着 " EXISTS" 的 FETCH 应答也会被当成"有新邮件"。
    let text = String::from_utf8_lossy(rest);
    let text = text
        .trim_start_matches(|ch: char| ch.is_ascii_digit() || ch == ' ')
        .trim_start()
        .to_ascii_uppercase();
    ["EXISTS", "EXPUNGE", "FETCH", "RECENT"]
        .iter()
        .any(|keyword| text.starts_with(keyword))
}

fn build_envelope(items: &[Value]) -> Envelope {
    let text_at = |index: usize| items.get(index).and_then(Value::as_text).unwrap_or_default();
    Envelope {
        date: text_at(0),
        subject: text_at(1),
        from: addresses_at(items, 2),
        to: addresses_at(items, 5),
        cc: addresses_at(items, 6),
        in_reply_to: text_at(8),
        message_id: text_at(9),
    }
}

fn addresses_at(items: &[Value], index: usize) -> Vec<Address> {
    items
        .get(index)
        .and_then(Value::as_list)
        .map(parse_addresses)
        .unwrap_or_default()
}

fn parse_addresses(list: &[Value]) -> Vec<Address> {
    let mut out = Vec::new();
    for entry in list {
        let Some(fields) = entry.as_list() else {
            continue;
        };
        let name = fields.first().and_then(Value::as_text).unwrap_or_default();
        let mailbox = fields.get(2).and_then(Value::as_text).unwrap_or_default();
        let host = fields.get(3).and_then(Value::as_text).unwrap_or_default();
        if mailbox.is_empty() {
            // 组起始/结束标记（mailbox 为空），忽略。
            continue;
        }
        let address = if host.is_empty() {
            mailbox
        } else {
            format!("{mailbox}@{host}")
        };
        out.push(Address { name, address });
    }
    out
}

/// 判断服务器是不是在说"还没打开文件夹"。有些校园邮会在长连接中途取消选中，
/// 再用这句话拒绝搜索或抓取；调用方据此重新 SELECT 一次。
fn needs_reselect(detail: &str) -> bool {
    let text = detail.to_ascii_lowercase();
    text.contains("need to select first")
        || text.contains("mailbox is not selected")
        || text.contains("mailbox not selected")
        || text.contains("no mailbox selected")
        || text.contains("not selected")
}

#[cfg(test)]
mod tests {
    use super::is_change_line;

    #[test]
    fn 只在编号打头时才算发生变化() {
        assert!(is_change_line(b"* 5 EXISTS"));
        assert!(is_change_line(b"* 3 EXPUNGE"));
        assert!(is_change_line(b"* 2 FETCH (UID 7)"));
        assert!(is_change_line(b"* 1 RECENT"));
        // 应答里"提到"关键字不算变化，否则读一封信就误报有新邮件。
        assert!(!is_change_line(
            b"* OK [PERMANENTFLAGS (\\Seen)] last time EXISTS"
        ));
        assert!(!is_change_line(b"* LIST () \"/\" INBOX"));
        assert!(!is_change_line(b"a001 OK done"));
    }
}
