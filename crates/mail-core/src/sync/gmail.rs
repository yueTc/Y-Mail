//! 谷歌邮箱走 HTTPS。先保存历史起点，再分批补旧信，每轮优先处理新变化。
use super::state::SyncState;
use super::worker::{self, lock_store, Failure, WorkerContext};
use crate::gmail::{self, query, remote_id, Gmail};
use mail_domain::{dates::unix_now, thread_key, Account, ConnectionError, FolderKind};
use mail_store::{NewMessage, StoreError};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};

impl From<ConnectionError> for Failure {
    fn from(e: ConnectionError) -> Self {
        Self::connection(e)
    }
}
impl From<StoreError> for Failure {
    fn from(e: StoreError) -> Self {
        Self::store(e)
    }
}

pub(super) fn active(ctx: &WorkerContext) -> Result<bool, Failure> {
    Ok(lock_store(&ctx.store)
        .get_setting(&gmail::active_key(ctx.account_id))?
        .is_some())
}

async fn connect(ctx: &WorkerContext, account: &Account) -> Result<(Gmail, String), Failure> {
    if !gmail::enabled(account) {
        return Err(Failure::internal("请检查谷歌授权设置"));
    }
    let secret = worker::load_secret(ctx, account).await?;
    let route = crate::proxies::resolve_route_with(&ctx.store, ctx.secrets.as_ref(), account.proxy)
        .map_err(|_| Failure::internal("选择代理失败"))?;
    let mut api = Gmail::new(secret, route);
    let history = api.verify(&account.email).await?;
    Ok((api, history))
}

pub(super) async fn flush(ctx: &WorkerContext, account: &Account) -> Result<(), Failure> {
    let (mut api, _) = connect(ctx, account).await?;
    stars(ctx, &mut api).await
}

async fn stars(ctx: &WorkerContext, api: &mut Gmail) -> Result<(), Failure> {
    let pending = lock_store(&ctx.store).list_pending_flags(ctx.account_id)?;
    for item in pending {
        if ctx.cancel.is_cancelled() {
            break;
        }
        let Some(identity) = lock_store(&ctx.store).gmail_identity(ctx.account_id, item.message_id)? else {
            continue;
        };
        let id = match api.resolve(identity).await {
            Ok(id) => id,
            Err(e) if e.kind == mail_domain::ConnectionErrorKind::Rejected => {
                tracing::warn!(account = ctx.account_id, "旧邮件尚未匹配，暂缓星标回写");
                continue;
            }
            Err(e) => return Err(e.into()),
        };
        api.star(&id, item.flagged).await?;
        lock_store(&ctx.store).confirm_gmail_star(item.message_id, item.flagged)?;
    }
    Ok(())
}

pub(super) async fn run(
    ctx: &WorkerContext,
    account: &Account,
    mut attempt: Option<&mut u32>,
) -> Result<(), Failure> {
    loop {
        if ctx.cancel.is_cancelled() {
            return Ok(());
        }
        let (mut api, start) = connect(ctx, account).await?;
        let job = worker::start_job(ctx);
        let result = cycle(ctx, &mut api, &start).await;
        if let Some(job) = job {
            worker::finish_job(ctx, job, result.is_ok(), 0, None);
        }
        let capped = result?;
        let Some(count) = attempt.as_deref_mut() else {
            return Ok(());
        };
        *count = 0;
        worker::set_status(
            ctx,
            SyncState::IdleWaiting,
            0,
            0,
            if capped {
                "已达本机容量上限"
            } else {
                "谷歌网页收信，等待新邮件"
            },
        );
        if ctx.poll_interval.sleep(&ctx.cancel).await {
            return Ok(());
        }
    }
}

type Folders = HashMap<String, i64>;

fn folders(ctx: &WorkerContext, data: &Value) -> Result<Folders, Failure> {
    let mut result = Folders::new();
    let store = lock_store(&ctx.store);
    let existing = store.list_folders(ctx.account_id)?;
    for (key, kind) in [
        ("INBOX", FolderKind::Inbox),
        ("SENT", FolderKind::Sent),
        ("DRAFT", FolderKind::Draft),
        ("TRASH", FolderKind::Trash),
        ("SPAM", FolderKind::Junk),
        ("ALL", FolderKind::Custom),
    ] {
        let prev = existing.iter().find(|f| {
            if key == "ALL" {
                f.attributes.iter().any(|a| a.eq_ignore_ascii_case("\\All"))
            } else {
                f.kind == kind
            }
        });
        let id = if let Some(f) = prev {
            f.id
        } else {
            let path = match key {
                "INBOX" => "INBOX".to_string(),
                "ALL" => "[Gmail]/所有邮件".to_string(),
                _ => format!("[Gmail]/{}", kind.label()),
            };
            store.upsert_folder(ctx.account_id, &path, "/", kind)?
        };
        result.insert(key.to_string(), id);
    }
    for label in data["labels"]
        .as_array()
        .ok_or_else(|| Failure::internal("谷歌未返回标签列表"))?
    {
        if label["type"] != "user" {
            continue;
        }
        let key = remote_id(&label["id"])?;
        if let Some(name) = label["name"].as_str().filter(|s| !s.is_empty()) {
            let id = match existing.iter().find(|f| f.full_path == name) {
                Some(f) => f.id,
                None => store.upsert_folder(ctx.account_id, name, "/", FolderKind::Custom)?,
            };
            result.insert(key.into(), id);
        }
    }
    Ok(result)
}

fn destinations(map: &Folders, labels: &[String]) -> Vec<i64> {
    for special in ["TRASH", "SPAM"] {
        if labels.iter().any(|x| x == special) {
            return vec![map[special]];
        }
    }
    let mut ids = labels
        .iter()
        .filter_map(|k| map.get(k).copied())
        .collect::<Vec<_>>();
    if ids.is_empty() {
        ids.push(map["ALL"]);
    }
    ids.sort_unstable();
    ids.dedup();
    ids
}

fn addresses(value: Option<&mail_parser::Address<'_>>) -> String {
    Value::Array(
        value
            .into_iter()
            .flat_map(|a| a.iter())
            .map(|a| {
                json!({
                    "name":a.name().unwrap_or_default(),"address":a.address().unwrap_or_default()
                })
            })
            .collect(),
    )
    .to_string()
}

fn has_files(part: &Value) -> bool {
    part["filename"].as_str().is_some_and(|s| !s.is_empty())
        || part["parts"]
            .as_array()
            .is_some_and(|parts| parts.iter().any(has_files))
}

fn metadata(account_id: i64, v: &Value, labels: &[String]) -> Result<NewMessage, Failure> {
    let mut text = String::new();
    for name in ["Subject", "From", "To", "Cc"] {
        let value = gmail::header(v, name).replace(['\r', '\n'], " ");
        text.push_str(&format!("{name}: {value}\r\n"));
    }
    text.push_str("\r\n");
    let parsed = mail_parser::MessageParser::default()
        .parse(text.as_bytes())
        .ok_or_else(|| Failure::internal("无法解析谷歌邮件头"))?;
    let from = parsed.from().and_then(|a| a.iter().next());
    let subject = parsed.subject().unwrap_or_default().to_string();
    let header = gmail::header(v, "Message-ID").to_owned();
    let has = |s: &str| labels.iter().any(|l| l == s);
    Ok(NewMessage {
        account_id,
        folder_id: 0,
        uid: 0,
        thread_key: thread_key(&subject, Some(&header)),
        message_id_header: header,
        subject,
        from_addr: from.and_then(|a| a.address()).unwrap_or_default().into(),
        from_name: from.and_then(|a| a.name()).unwrap_or_default().into(),
        to_json: addresses(parsed.to()),
        cc_json: addresses(parsed.cc()),
        date_utc: gmail::received(v)?,
        size: v["sizeEstimate"].as_u64().unwrap_or(0).min(u32::MAX as u64) as u32,
        is_read: !has("UNREAD"),
        is_flagged: has("STARRED"),
        is_answered: false,
        is_draft: has("DRAFT"),
        has_attachments: has_files(&v["payload"]),
    })
}

const SUMMARY:&str="format=full&fields=id,labelIds,internalDate,sizeEstimate,payload(headers,filename,parts(filename,parts(filename,parts(filename,parts(filename)))))";

async fn pull(
    ctx: &WorkerContext,
    api: &mut Gmail,
    map: &Folders,
    id: &str,
    changed: bool,
) -> Result<bool, Failure> {
    let known = lock_store(&ctx.store).gmail_known(ctx.account_id, id)?;
    if !changed && known {
        return Ok(false);
    }
    if !known {
        let (count, bytes) = lock_store(&ctx.store).account_message_totals(ctx.account_id)?;
        if count >= ctx.config.max_messages_per_account || bytes >= ctx.config.max_bytes_per_account {
            return Ok(true);
        }
    }
    let Some(data) = api.optional(&format!("messages/{id}?{SUMMARY}")).await? else {
        if changed && known {
            lock_store(&ctx.store).remove_gmail_message(ctx.account_id, id)?;
        }
        return Ok(false);
    };
    if remote_id(&data["id"])? != id {
        return Err(Failure::internal("谷歌邮件编号不匹配"));
    }
    let labels = gmail::labels(&data)?;
    let folders = destinations(map, &labels);
    let msg = metadata(ctx.account_id, &data, &labels)?;
    let contacts = vec![(msg.from_name.clone(), msg.from_addr.clone())];
    let inserted = {
        let store = lock_store(&ctx.store);
        let ids = store.save_gmail_message(id, msg, &folders)?;
        if !ids.is_empty() && !contacts[0].1.is_empty() {
            store.upsert_contacts(&contacts)?;
        }
        ids
    };
    worker::enqueue_classify_ids(ctx, &inserted);
    Ok(false)
}

fn next_page(data: &Value) -> Option<&str> {
    data["nextPageToken"].as_str().filter(|s| !s.is_empty())
}

async fn cycle(ctx: &WorkerContext, api: &mut Gmail, start: &str) -> Result<bool, Failure> {
    worker::set_status(ctx, SyncState::Syncing, 0, 0, "正在通过谷歌网页接口收信");
    let data = api.get("labels?fields=labels(id,name,type)").await?;
    let map = folders(ctx, &data)?;
    let key = gmail::active_key(ctx.account_id);
    let history = lock_store(&ctx.store).get_setting(&key)?;
    let range = super::fetcher::history_range(ctx).cutoff_days();
    let page_key = format!("gmail.backfill.{}.{}", ctx.account_id, range.unwrap_or_default());
    if history.is_none() {
        lock_store(&ctx.store).set_setting(&key, start)?;
    }
    stars(ctx, api).await?;
    if let Some(old) = history.filter(|s| s != start) {
        let mut page = String::new();
        loop {
            if ctx.cancel.is_cancelled() {
                return Ok(false);
            }
            let path=format!("history?startHistoryId={}&maxResults=100&fields=nextPageToken,historyId,history(messages(id)){}",query(&old),page);
            let Some(history) = api.optional(&path).await? else {
                // 变更记录过期。保留现有邮件，从最新一页重新补齐。
                let store = lock_store(&ctx.store);
                store.set_setting(&page_key, "")?;
                store.set_setting(&key, start)?;
                break;
            };
            let mut changed = BTreeSet::new();
            for event in history["history"].as_array().into_iter().flatten() {
                for msg in event["messages"].as_array().into_iter().flatten() {
                    changed.insert(remote_id(&msg["id"])?);
                }
            }
            for id in changed {
                if ctx.cancel.is_cancelled() {
                    return Ok(false);
                }
                if pull(ctx, api, &map, id, true).await? {
                    return Ok(true);
                }
            }
            match next_page(&history) {
                Some(next) => page = format!("&pageToken={}", query(next)),
                None => {
                    lock_store(&ctx.store).set_setting(&key, start)?;
                    break;
                }
            }
        }
    }
    let saved = lock_store(&ctx.store).get_setting(&page_key)?.unwrap_or_default();
    if saved != "done" {
        let (cutoff, token) = saved
            .split_once(':')
            .and_then(|(t, p)| t.parse::<i64>().ok().map(|t| (t, p)))
            .unwrap_or_else(|| {
                (
                    range
                        .map(|days| unix_now() - 86400 * i64::from(days))
                        .unwrap_or_default(),
                    "",
                )
            });
        let mut path =
            "messages?includeSpamTrash=true&maxResults=50&fields=messages(id),nextPageToken".to_string();
        if cutoff > 0 {
            path.push_str(&format!("&q=after%3A{cutoff}"));
        }
        if !token.is_empty() {
            path.push_str(&format!("&pageToken={}", query(token)));
        }
        let list = match api.get(&path).await {
            Ok(list) => list,
            Err(err) => {
                if !token.is_empty() && err.message.ends_with("（400）") {
                    lock_store(&ctx.store).set_setting(&page_key, "")?;
                }
                return Err(err.into());
            }
        };
        for msg in list["messages"].as_array().into_iter().flatten() {
            if ctx.cancel.is_cancelled() {
                return Ok(false);
            }
            if pull(ctx, api, &map, remote_id(&msg["id"])?, false).await? {
                return Ok(true);
            }
        }
        let next = next_page(&list)
            .map(|v| format!("{cutoff}:{v}"))
            .unwrap_or_else(|| "done".into());
        lock_store(&ctx.store).set_setting(&page_key, &next)?;
    }
    let store = lock_store(&ctx.store);
    for &id in map.values() {
        store.touch_folder_synced_at(id)?;
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::super::tests::{context, engine_with_account};
    use super::*;
    fn labels() -> (&'static str, u16, Value) {
        (
            "GET labels?",
            200,
            json!({"labels":[{"id":"INBOX","type":"system","name":"INBOX"}]}),
        )
    }
    fn email(id: &str) -> Value {
        json!({"id":id,"labelIds":["INBOX","UNREAD"],"internalDate":"1704067200100","sizeEstimate":123,
    "payload":{"headers":[{"name":"From","value":"Tester <sender@example.com>"},{"name":"Subject","value":"测试邮件"},
    {"name":"Message-ID","value":format!("<{id}@example.com>")}],"parts":[{"filename":"a.png"}]}})
    }

    #[tokio::test]
    async fn 谷歌首次同步认领旧信且翻页前先收新信() {
        let (engine, _, a) = engine_with_account("tester@example.com", 993, None);
        let ctx = context(&engine, a);
        let old = {
            let store = engine.store();
            let folder = store.upsert_folder(a, "INBOX", "/", FolderKind::Inbox).unwrap();
            let mut m = metadata(a, &email("abc"), &[]).unwrap();
            m.folder_id = folder;
            m.message_id_header = "abc@example.com".into();
            m.uid = 17;
            m.is_read = true;
            store.insert_messages_returning_ids(&[m]).unwrap()[0]
        };
        let mut api = Gmail::scripted(vec![
            labels(),
            (
                "GET messages?",
                200,
                json!({"messages":[{"id":"abc"}],"nextPageToken":"page 2"}),
            ),
            ("GET messages/abc?", 200, email("abc")),
            labels(),
            (
                "GET history?startHistoryId=100",
                200,
                json!({"history":[{"messages":[{"id":"def"},{"id":"def"}]}]}),
            ),
            ("GET messages/def?", 200, email("def")),
            (
                "GET messages?",
                200,
                json!({"messages":[{"id":"abc"},{"id":"def"}]}),
            ),
        ]);
        cycle(&ctx, &mut api, "100").await.unwrap();
        cycle(&ctx, &mut api, "101").await.unwrap();
        let store = engine.store();
        assert_eq!(store.count_account_messages(a).unwrap(), 2);
        assert!(store.get_inbox_message(old).unwrap().unwrap().is_read);
        assert_eq!(
            store.gmail_identity(a, old).unwrap().unwrap().remote.as_deref(),
            Some("abc")
        );
        assert_eq!(
            store.get_setting(&gmail::active_key(a)).unwrap().as_deref(),
            Some("101")
        );
        let inbox = store.get_folder(a, "INBOX").unwrap().unwrap();
        assert_eq!(inbox.unread_count, 1);
        assert!(inbox.last_sync_at.is_some());
    }

    #[tokio::test]
    async fn 谷歌断线保留进度且旧记录过期时重新分页() {
        let (engine, _, a) = engine_with_account("tester@example.com", 993, None);
        let ctx = context(&engine, a);
        let mut api = Gmail::scripted(vec![
            labels(),
            ("GET messages?", 200, json!({"messages":[{"id":"abc"}]})),
            ("GET messages/abc?", 503, json!({})),
            labels(),
            ("GET history?", 404, json!({})),
            ("GET messages?", 200, json!({"messages":[{"id":"abc"}]})),
            ("GET messages/abc?", 200, email("abc")),
        ]);
        assert!(cycle(&ctx, &mut api, "100").await.is_err());
        assert_eq!(engine.store().count_account_messages(a).unwrap(), 0);
        cycle(&ctx, &mut api, "222").await.unwrap();
        assert_eq!(engine.store().count_account_messages(a).unwrap(), 1);
        assert_eq!(
            engine
                .store()
                .get_setting(&gmail::active_key(a))
                .unwrap()
                .as_deref(),
            Some("222")
        );
    }

    #[tokio::test]
    async fn 谷歌收信区分未启用和授权错误且拒绝串号() {
        let mut api = Gmail::scripted(vec![
            (
                "GET profile?",
                403,
                json!({"error":{"reason":"SERVICE_DISABLED","private":"private-value"}}),
            ),
            ("GET profile?", 401, json!({})),
            (
                "GET profile?",
                200,
                json!({"emailAddress":"other@example.com","historyId":"1"}),
            ),
        ]);
        let err = api.verify("me@example.com").await.unwrap_err();
        assert!(gmail::disabled(&err));
        assert!(!err.message.contains("private-value"));
        for _ in 0..2 {
            assert_eq!(
                api.verify("me@example.com").await.unwrap_err().kind,
                mail_domain::ConnectionErrorKind::AuthFailed
            );
        }
        assert!(remote_id(&json!("../a?x")).is_err());
        assert!(!gmail::eligible(
            mail_domain::AuthType::Password,
            Some(mail_domain::OAuthProvider::Gmail),
            "imap.gmail.com"
        ));
    }

    #[tokio::test]
    async fn 谷歌正文星标移入回收站与彻底删除分开() {
        let mut api = Gmail::scripted(vec![
            ("GET messages/abc?format=raw", 200, json!({"raw":"aGVsbG8"})),
            ("POST messages/abc/modify", 200, json!({})),
            ("POST messages/abc/trash", 200, json!({})),
            ("DELETE messages/abc", 204, Value::Null),
            (
                "GET messages?",
                200,
                json!({"messages":[{"id":"abc"},{"id":"def"}]}),
            ),
        ]);
        assert_eq!(api.raw("abc").await.unwrap(), b"hello");
        api.star("abc", true).await.unwrap();
        api.delete("abc", false).await.unwrap();
        api.delete("abc", true).await.unwrap();
        assert!(api
            .resolve(mail_store::GmailIdentity {
                remote: None,
                header: "<abc@example.com>".into(),
                date: "".into()
            })
            .await
            .is_err());
    }
}
