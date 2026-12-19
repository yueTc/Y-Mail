//! Gmail 的收发请求固定发送到谷歌官方域名。复用账号代理和证书验证，不跟随跳转。
use std::time::Duration;

use http_body_util::{BodyExt, Full, Limited};
use hyper::{body::Bytes, client::conn::http1, header, Request, StatusCode};
use hyper_util::rt::TokioIo;
use mail_domain::{Account, AuthType, ConnectionError as Error, OAuthProvider, ProxyRoute, Secret};
use serde_json::Value;

const HOST: &str = "gmail.googleapis.com";
const ROOT: &str = "/gmail/v1/users/me/";
const NORMAL_LIMIT: usize = 8 * 1024 * 1024;
const RAW_LIMIT: usize = 70 * 1024 * 1024;

pub(crate) fn enabled(account: &Account) -> bool {
    eligible(account.auth_type, account.oauth_provider, &account.imap.host)
}

pub(crate) fn eligible(auth: AuthType, provider: Option<OAuthProvider>, host: &str) -> bool {
    auth == AuthType::OAuth2
        && provider == Some(OAuthProvider::Gmail)
        && host.eq_ignore_ascii_case("imap.gmail.com")
}

pub(crate) struct Gmail {
    secret: Secret,
    route: Option<ProxyRoute>,
    sender: Option<http1::SendRequest<Full<Bytes>>>,
    #[cfg(test)]
    script: Option<std::collections::VecDeque<(&'static str, u16, Value)>>,
}

fn interrupted(_: impl std::fmt::Debug) -> Error {
    Error::network("谷歌网页收信连接中断，请重试")
}

fn malformed() -> Error {
    Error::protocol("谷歌网页收信返回的数据不完整")
}

fn response_error(status: StatusCode, data: &[u8]) -> Error {
    // 服务端原文可能含用户数据，绝不直接拼进日志或界面。
    let body = String::from_utf8_lossy(data);
    match status.as_u16() {
        401 => Error::auth("谷歌授权已失效，请重新授权"),
        403 if body.contains("SERVICE_DISABLED") || body.contains("accessNotConfigured") => {
            Error::rejected(DISABLED)
        }
        403 if body.contains("rateLimitExceeded") || body.contains("userRateLimitExceeded") => {
            Error::network("谷歌收信请求过于频繁，请稍后重试")
        }
        403 => Error::rejected("谷歌拒绝了网页收信请求，请检查 Gmail API 和邮箱授权权限"),
        404 => Error::rejected("谷歌邮箱中找不到这项内容"),
        408 | 429 | 500..=599 => Error::network("谷歌网页收信服务暂时不可用，请稍后重试"),
        _ => Error::rejected(format!("谷歌网页收信请求未成功（{}）", status.as_u16())),
    }
}

impl Gmail {
    pub(crate) fn new(secret: Secret, route: Option<ProxyRoute>) -> Self {
        Self {
            secret,
            route,
            sender: None,
            #[cfg(test)]
            script: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn scripted(responses: Vec<(&'static str, u16, Value)>) -> Self {
        let mut api = Self::new(Secret::new(String::new()), None);
        api.script = Some(responses.into());
        api
    }

    async fn send(
        &mut self,
        method: &str,
        path: &str,
        body: Vec<u8>,
        limit: usize,
    ) -> Result<(StatusCode, Bytes), Error> {
        #[cfg(test)]
        if let Some(script) = self.script.as_mut() {
            let (prefix, status, data) = script.pop_front().expect("请求超出测试脚本");
            assert!(
                format!("{method} {path}").starts_with(prefix),
                "unexpected: {method} {path}"
            );
            if path == "messages/send" {
                use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
                let request = serde_json::from_slice::<Value>(&body).unwrap();
                assert_eq!(
                    URL_SAFE_NO_PAD.decode(request["raw"].as_str().unwrap()).unwrap(),
                    b"Subject: test\r\n\r\nhello"
                );
            }
            if path.ends_with("/modify") {
                assert_eq!(
                    serde_json::from_slice::<Value>(&body).unwrap(),
                    serde_json::json!({"addLabelIds":["STARRED"]})
                );
            }
            return Ok((StatusCode::from_u16(status).unwrap(), data.to_string().into()));
        }
        let reuse = match self.sender.as_mut() {
            Some(sender) => sender.ready().await.is_ok(),
            None => false,
        };
        if !reuse {
            let tcp =
                mail_net::connect_tcp(HOST, 443, self.route.as_ref(), mail_net::DEFAULT_TIMEOUT).await?;
            let tls = mail_net::tls_wrap(tcp, HOST).await?;
            let (sender, connection) = http1::handshake(TokioIo::new(tls)).await.map_err(interrupted)?;
            tokio::spawn(async move {
                let _ = connection.await;
            });
            self.sender = Some(sender);
        }
        let mut auth = header::HeaderValue::from_str(&format!("Bearer {}", self.secret.expose()))
            .map_err(|_| Error::auth("谷歌授权格式无效"))?;
        auth.set_sensitive(true);
        let req = Request::builder()
            .method(method)
            .uri(format!("{ROOT}{path}"))
            .header(header::HOST, HOST)
            .header(header::AUTHORIZATION, auth)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from(body)))
            .map_err(|_| malformed())?;
        let res = self
            .sender
            .as_mut()
            .ok_or_else(malformed)?
            .send_request(req)
            .await
            .map_err(interrupted)?;
        let status = res.status();
        let bytes = Limited::new(res.into_body(), limit)
            .collect()
            .await
            .map_err(|_| Error::network("谷歌收信响应中断或超出大小限制"))?
            .to_bytes();
        Ok((status, bytes))
    }

    async fn request(
        &mut self,
        method: &str,
        path: &str,
        body: Option<Value>,
        optional: bool,
    ) -> Result<Option<Value>, Error> {
        let raw = path.contains("format=raw");
        let sending = path == "messages/send";
        let limit = if raw { RAW_LIMIT } else { NORMAL_LIMIT };
        let data = body.map(|v| v.to_string().into_bytes()).unwrap_or_default();
        let (status, bytes) = tokio::time::timeout(
            Duration::from_secs(if raw || sending { 120 } else { 30 }),
            self.send(method, path, data, limit),
        )
        .await
        .map_err(|_| Error::timeout("谷歌网页收信超时"))??;
        if status == StatusCode::NOT_FOUND && optional {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(response_error(status, &bytes));
        }
        if status == StatusCode::NO_CONTENT {
            return Ok(Some(Value::Null));
        }
        serde_json::from_slice(&bytes).map(Some).map_err(|_| malformed())
    }

    pub(crate) async fn get(&mut self, path: &str) -> Result<Value, Error> {
        self.request("GET", path, None, false)
            .await?
            .ok_or_else(malformed)
    }

    pub(crate) async fn verify(&mut self, email: &str) -> Result<String, Error> {
        let profile = self.get("profile?fields=emailAddress,historyId").await?;
        if !profile["emailAddress"]
            .as_str()
            .ok_or_else(malformed)?
            .eq_ignore_ascii_case(email.trim())
        {
            return Err(Error::auth(
                "谷歌授权的邮箱与当前账号不一致，请选择对应账号重新授权",
            ));
        }
        profile["historyId"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(malformed)
    }
}

// 不把第三方邮件中的字段当作路径或查询语法。
pub(crate) fn remote_id(v: &Value) -> Result<&str, Error> {
    v.as_str().filter(|s| valid_id(s)).ok_or_else(malformed)
}
fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}
pub(crate) fn query(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}
pub(crate) fn active_key(account: i64) -> String {
    format!("gmail.active.{account}")
}
pub(crate) fn disabled(e: &Error) -> bool {
    e.message.starts_with(DISABLED)
}
pub(crate) const DISABLED: &str = "此谷歌授权项目未启用 Gmail API，请在谷歌云控制台启用后刷新";

pub(crate) fn labels(v: &Value) -> Result<Vec<String>, Error> {
    match v.get("labelIds") {
        None => Ok(Vec::new()),
        Some(list) => list
            .as_array()
            .ok_or_else(malformed)?
            .iter()
            .map(|id| Ok(remote_id(id)?.to_string()))
            .collect(),
    }
}

pub(crate) fn received(v: &Value) -> Result<String, Error> {
    let ms = v["internalDate"]
        .as_str()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|x| (0..253402300800000).contains(x))
        .ok_or_else(malformed)?;
    Ok(mail_domain::format_iso8601_utc(ms / 1000))
}
pub(crate) fn header<'a>(v: &'a Value, name: &str) -> &'a str {
    v["payload"]["headers"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|h| h["name"].as_str().is_some_and(|n| n.eq_ignore_ascii_case(name)))
        .and_then(|h| h["value"].as_str())
        .unwrap_or("")
        .trim()
}

impl Gmail {
    pub(crate) async fn optional(&mut self, path: &str) -> Result<Option<Value>, Error> {
        self.request("GET", path, None, true).await
    }

    // 旧版缓存只有 IMAP 序号。精确查询并比对日期和邮件头，绝不猜测操作目标。
    pub(crate) async fn resolve(&mut self, identity: mail_store::GmailIdentity) -> Result<String, Error> {
        if let Some(id) = identity.remote.filter(|id| valid_id(id)) {
            return Ok(id);
        }
        let key = identity.header.trim().trim_matches(['<', '>']);
        let uncertain = || Error::rejected("无法唯一匹配旧邮件，请刷新邮箱后重试");
        if key.is_empty()
            || key.len() > 512
            || !key.contains('@')
            || key
                .chars()
                .any(|c| c.is_whitespace() || c.is_control() || "<>:\"(){}".contains(c))
        {
            return Err(uncertain());
        }
        let list = self
            .get(&format!(
                "messages?includeSpamTrash=true&maxResults=2&q={}",
                query(&format!("rfc822msgid:<{key}>"))
            ))
            .await?;
        let rows = list["messages"].as_array().ok_or_else(uncertain)?;
        if rows.len() != 1 || list.get("nextPageToken").is_some() {
            return Err(uncertain());
        }
        let id = remote_id(&rows[0]["id"])?;
        let v = self
            .get(&format!(
                "messages/{id}?format=metadata&metadataHeaders=Message-ID"
            ))
            .await?;
        if received(&v)? != identity.date
            || header(&v, "message-id").trim_matches(['<', '>']) != key
            || v["id"] != id
        {
            return Err(uncertain());
        }
        Ok(id.into())
    }

    /// 写请求只发一次。没有拿到回执时，不能断言邮件没有投递。
    pub(crate) async fn submit(&mut self, raw: &[u8]) -> Result<(), String> {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
        let payload = serde_json::json!({"raw":URL_SAFE_NO_PAD.encode(raw)});
        let uncertain = "谷歌发信结果未确认，请先检查「已发送」，避免重复投递";
        let result = self.request("POST", "messages/send", Some(payload), false).await;
        match result {
            Ok(Some(data)) if remote_id(&data["id"]).is_ok() => Ok(()),
            Err(e) if e.kind == mail_domain::ConnectionErrorKind::AuthFailed => Err(e.message),
            Err(e) if e.kind == mail_domain::ConnectionErrorKind::Rejected => {
                Err(e.message.replace("网页收信", "网页发信"))
            }
            _ => Err(uncertain.into()),
        }
    }

    pub(crate) async fn raw(&mut self, id: &str) -> Result<Vec<u8>, Error> {
        use base64::{
            engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD},
            Engine,
        };
        let data = self.get(&format!("messages/{id}?format=raw&fields=raw")).await?;
        let raw = data["raw"].as_str().ok_or_else(malformed)?;
        URL_SAFE
            .decode(raw)
            .or_else(|_| URL_SAFE_NO_PAD.decode(raw))
            .map_err(|_| malformed())
    }

    pub(crate) async fn star(&mut self, id: &str, flagged: bool) -> Result<(), Error> {
        let key = if flagged { "addLabelIds" } else { "removeLabelIds" };
        self.request(
            "POST",
            &format!("messages/{id}/modify"),
            Some(serde_json::json!({(key):["STARRED"]})),
            false,
        )
        .await?;
        Ok(())
    }

    pub(crate) async fn delete(&mut self, id: &str, permanent: bool) -> Result<(), Error> {
        if permanent {
            self.request("DELETE", &format!("messages/{id}"), None, false)
                .await?;
        } else {
            self.request("POST", &format!("messages/{id}/trash"), None, false)
                .await?;
        }
        Ok(())
    }
}

impl crate::MailEngine {
    pub(crate) async fn gmail_for_message(
        &self,
        account_id: i64,
        local: i64,
    ) -> Result<Option<(Gmail, String)>, crate::EngineError> {
        let account = self.get_account(mail_domain::AccountId(account_id))?;
        let identity = {
            let store = self.store();
            if store.get_setting(&active_key(account_id))?.is_none() {
                return Ok(None);
            }
            if !enabled(&account) {
                return Err(crate::EngineError::BadRequest(
                    "该邮箱已使用谷歌网页收信，请检查账号设置".into(),
                ));
            }
            store
                .gmail_identity(account_id, local)?
                .ok_or(crate::EngineError::MessageNotFound(local))?
        };
        let secret = self.resolved_secret(&account).await?;
        let route = crate::proxies::resolve_route_with(&self.store, self.secrets(), account.proxy)?;
        let mut gmail = Gmail::new(secret, route);
        gmail.verify(&account.email).await?;
        let id = gmail.resolve(identity).await?;
        Ok(Some((gmail, id)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn 谷歌发信要求有效回执且不自动重发() {
        let raw = b"Subject: test\r\n\r\nhello";
        let mut api = Gmail::scripted(vec![("POST messages/send", 200, json!({"id":"abc"}))]);
        api.submit(raw).await.unwrap();
        for status in [200, 503] {
            let mut api = Gmail::scripted(vec![("POST messages/send", status, json!({}))]);
            assert!(api.submit(raw).await.unwrap_err().contains("避免重复投递"));
        }
    }
}
