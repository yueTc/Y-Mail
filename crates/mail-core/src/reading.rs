//! 读信与附件下载的编排（Wave 4）。
//!
//! 设计要点：
//! - 正文懒加载：先看本地缓存，没有才联网拉原文；缓存写库后界面只读本地；
//! - 远程图片默认拦截，用户放行只影响本次返回的 HTML，不回写数据库；
//! - 附件按需下载到本地，文件名先消毒，防止路径穿越；
//! - 邮件正文是不可信内容，本模块只做解析与清洗，不据此触发任何动作。
//!
//! 锁纪律：存储锁只在同步代码里短暂持有，绝不跨 `.await`。

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Mutex, MutexGuard};

use mail_domain::auth::AuthMaterial;
use mail_domain::AccountId;
use mail_imap::{ClientConfig, ImapClient};
use mail_mime::{
    attachment_content, inline_image_data_url, is_renderable_inline_image_mime, normalize_content_id,
    parse_message, restore_remote_images, ParsedAttachment, ParsedInlineImage, MAX_INLINE_IMAGE_BYTES,
    REMOTE_SRC_ATTRIBUTE,
};
use mail_store::{AttachmentState, BodyState, MessageLocation, NewAttachment, Store, StoredAttachment};

use crate::engine::{EngineError, MailEngine};
use crate::proxies::resolve_route_with;

/// 内嵌图片（cid:）在本地是否可用。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InlineImageState {
    /// 本地已有可用字节，视图里带 data URL。
    Available,
    /// 本地还没下载；前端显示占位与「点一下加载」，由用户点击后走既有附件下载。
    NotDownloaded,
    /// 单张超过内联上限，拒绝渲染。
    TooLarge,
    /// 类型不在内联白名单里（例如 SVG 或非图片），拒绝渲染。
    Unsupported,
}

impl InlineImageState {
    /// 存库 / 过接口用的稳定字符串。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Available => "available",
            Self::NotDownloaded => "not-downloaded",
            Self::TooLarge => "too-large",
            Self::Unsupported => "unsupported",
        }
    }
}

/// 正文里一个 cid 引用对应的内嵌图片。
///
/// 只描述本地已有或缺失的状态，绝不在这里联网抓图。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InlineImageView {
    /// 规范化后的 Content-ID。
    pub content_id: String,
    /// 对应的附件编号；有记录时前端可复用既有下载按钮。
    pub attachment_id: Option<i64>,
    /// MIME 类型。
    pub mime_type: String,
    /// 字节数。
    pub size: u64,
    /// 本地可用状态。
    pub state: InlineImageState,
    /// 本地可用时的受控 data URL；其余状态为 None。
    pub data_url: Option<String>,
}

/// 读信窗格要展示的一封邮件：正文、被拦图片数量、内嵌图片与附件清单。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageBodyView {
    /// 邮件主键。
    pub message_id: i64,
    /// 纯文本正文；没有则为 None。
    pub text_plain: Option<String>,
    /// 清洗后的 HTML 正文；没有则为 None。
    pub html: Option<String>,
    /// 被拦下的远程图片数量（按清洗结果里的占位属性统计）。
    pub blocked_remote_images: usize,
    /// 本次返回是否放行了远程图片（用户本封放行，或发件人在「记住」名单里）。
    pub remote_images_allowed: bool,
    /// 正文里可能用到的内嵌图片（只含本地状态，不含远程探测）。
    pub inline_images: Vec<InlineImageView>,
    /// 附件清单（含本地保存状态）。
    pub attachments: Vec<StoredAttachment>,
}

impl MailEngine {
    /// 取一封邮件的正文；本地没有就联网拉一次并落库。
    ///
    /// `allow_remote_images` 只是本封邮件的临时放行：命中缓存时把占位属性还原成
    /// 真实地址返回给界面，但库里保存的始终是清洗后的版本。
    pub async fn get_message_body(
        &self,
        message_id: i64,
        allow_remote_images: bool,
    ) -> Result<MessageBodyView, EngineError> {
        let (cached, location) = {
            let store = lock_store(&self.store);
            let cached = store.get_message_body(message_id)?;
            let location = store.message_location(message_id)?;
            (cached, location)
        };

        let location = location.ok_or(EngineError::MessageNotFound(message_id))?;
        // 全局默认开关：默认是「拦」，用户显式关掉后这里直接放行。
        // 单封放行与「记住的发件人」两条规则仍然有效。
        let blocked_by_default = self.block_remote_images.load(Ordering::Relaxed);
        let allow_remote_images =
            !blocked_by_default || allow_remote_images || self.sender_trusts_remote_images(message_id);
        if let Some(body) = cached {
            let attachments = {
                let store = lock_store(&self.store);
                store.list_attachments(message_id)?
            };
            return Ok(self.view_of(
                message_id,
                body.text_plain,
                body.html_sanitized,
                allow_remote_images,
                attachments,
            ));
        }

        {
            let store = lock_store(&self.store);
            let _ = store.set_message_body_state(message_id, BodyState::Loading);
        }

        let raw = match self.fetch_raw(&location).await {
            Ok(raw) => raw,
            Err(error) => {
                let store = lock_store(&self.store);
                let _ = store.set_message_body_state(message_id, BodyState::Failed);
                return Err(error);
            }
        };

        let parsed = match parse_message(&raw) {
            Ok(parsed) => parsed,
            Err(error) => {
                let store = lock_store(&self.store);
                let _ = store.set_message_body_state(message_id, BodyState::Failed);
                return Err(EngineError::BadRequest(format!(
                    "这封邮件的正文无法解析：{error}"
                )));
            }
        };

        let attachments = {
            let store = lock_store(&self.store);
            store.save_message_body(
                message_id,
                parsed.text_plain.as_deref(),
                parsed.html_sanitized.as_deref(),
            )?;
            let new_items: Vec<NewAttachment> = parsed.attachments.iter().map(new_attachment).collect();
            let count = store.replace_attachments(message_id, &new_items)?;
            store.set_message_has_attachments(message_id, count > 0)?;
            store.list_attachments(message_id)?
        };
        // 打开邮件时把已经随原文拉下来的内嵌图片顺带落盘，界面直接显示，不再联网。
        let attachments = self.persist_inline_images(attachments, &parsed.inline_images);

        Ok(self.view_of(
            message_id,
            parsed.text_plain,
            parsed.html_sanitized,
            allow_remote_images,
            attachments,
        ))
    }

    /// 下载一个附件到本地，返回保存路径。
    ///
    /// 流程：查本地附件元数据 → 联网重拉整封原文 → 取分片字节 → 文件名消毒 → 落盘 → 标记已下载。
    /// 任一步失败都把附件标成失败并返回可读错误。
    pub async fn download_attachment(&self, attachment_id: i64) -> Result<String, EngineError> {
        let (attachment, location) = {
            let store = lock_store(&self.store);
            let attachment = store
                .get_attachment(attachment_id)?
                .ok_or(EngineError::AttachmentNotFound(attachment_id))?;
            let location = store
                .message_location(attachment.message_id)?
                .ok_or(EngineError::MessageNotFound(attachment.message_id))?;
            (attachment, location)
        };

        // 已经下载过且文件还在，直接复用，不必再联网。
        if attachment.state == AttachmentState::Downloaded {
            if let Some(path) = attachment.local_path.as_deref() {
                if Path::new(path).is_file() {
                    return Ok(path.to_string());
                }
            }
        }

        {
            let store = lock_store(&self.store);
            let _ = store.set_attachment_state(attachment_id, AttachmentState::Downloading);
        }

        match self.save_attachment(&attachment, &location).await {
            Ok(path) => Ok(path),
            Err(error) => {
                let store = lock_store(&self.store);
                let _ = store.set_attachment_state(attachment_id, AttachmentState::Failed);
                Err(error)
            }
        }
    }

    /// 把解析结果拼成界面视图；只有本次放行时才还原远程图片地址。
    fn view_of(
        &self,
        message_id: i64,
        text_plain: Option<String>,
        html: Option<String>,
        allow_remote_images: bool,
        attachments: Vec<StoredAttachment>,
    ) -> MessageBodyView {
        let blocked_remote_images = html
            .as_deref()
            .map(|value| value.matches(REMOTE_SRC_ATTRIBUTE).count())
            .unwrap_or(0);
        let html = match (html, allow_remote_images) {
            (Some(value), true) => Some(restore_remote_images(&value)),
            (other, _) => other,
        };
        let inline_images = attachments.iter().filter_map(inline_image_view).collect();
        MessageBodyView {
            message_id,
            text_plain,
            html,
            blocked_remote_images,
            remote_images_allowed: allow_remote_images,
            inline_images,
            attachments,
        }
    }

    /// 联网取一封邮件的原始字节。
    async fn fetch_raw(&self, location: &MessageLocation) -> Result<Vec<u8>, EngineError> {
        if location.folder_path.trim().is_empty() {
            return Err(EngineError::BadRequest(
                "这封邮件缺少文件夹信息，无法读取正文".to_string(),
            ));
        }
        let mut client = self.connect_client(location.account_id).await?;
        let outcome = async {
            client.select(&location.folder_path).await?;
            Ok::<Vec<u8>, EngineError>(client.fetch_body_raw(location.uid).await?)
        }
        .await;
        if outcome.is_ok() {
            client.logout().await;
        }
        outcome
    }

    /// 取附件分片字节并写入本地下载目录。
    async fn save_attachment(
        &self,
        attachment: &StoredAttachment,
        location: &MessageLocation,
    ) -> Result<String, EngineError> {
        if location.folder_path.trim().is_empty() {
            return Err(EngineError::BadRequest(
                "这封邮件缺少文件夹信息，无法下载附件".to_string(),
            ));
        }
        let mut client = self.connect_client(location.account_id).await?;
        let raw = async {
            client.select(&location.folder_path).await?;
            Ok::<Vec<u8>, EngineError>(client.fetch_body_raw(location.uid).await?)
        }
        .await;
        let raw = match raw {
            Ok(raw) => {
                client.logout().await;
                raw
            }
            Err(error) => return Err(error),
        };

        let bytes = attachment_content(&raw, attachment.part_index)
            .map_err(|error| EngineError::BadRequest(format!("这封邮件里找不到该附件：{error}")))?;
        let path = self.attachment_path(attachment)?;
        std::fs::write(&path, bytes)?;
        // 附件同样是外来的；打上「来自网络」标记，双击可执行文件才会走系统的提醒。
        crate::download::mark_from_internet(&path);
        {
            let store = lock_store(&self.store);
            store.set_attachment_downloaded(attachment.id, &path.to_string_lossy())?;
        }
        Ok(path.to_string_lossy().to_string())
    }

    /// 计算附件的落盘路径：下载目录 + 消毒后的文件名。
    fn attachment_path(&self, attachment: &StoredAttachment) -> Result<PathBuf, EngineError> {
        let dir = PathBuf::from(self.init_summary().attachment_dir);
        std::fs::create_dir_all(&dir)?;
        let name = sanitize_filename(&attachment.filename, attachment.id);
        let path = dir.join(&name);
        if path.exists() {
            return Ok(dir.join(unique_name(&name, attachment.id)));
        }
        Ok(path)
    }

    /// 按账号组装建连参数并连上服务器。
    ///
    /// 与同步工作线程保持同一套口径：账号来自本地库，授权码只在建连前从保险箱取出。
    pub(crate) async fn connect_client(&self, account_id: i64) -> Result<ImapClient, EngineError> {
        let account = {
            let store = lock_store(&self.store);
            store
                .get_account(AccountId(account_id))?
                .ok_or(EngineError::AccountNotFound(account_id))?
        };
        let secret = self.resolved_secret(&account).await?;
        let route = resolve_route_with(&self.store, self.secrets(), account.proxy)?;
        let config = ClientConfig {
            host: account.imap.host.clone(),
            port: account.imap.port,
            security: account.imap.security,
            username: account.username.clone(),
            auth: AuthMaterial::for_account(account.auth_type, secret),
            timeout: mail_net::DEFAULT_TIMEOUT,
        };
        ImapClient::connect(&config, route.as_ref())
            .await
            .map_err(EngineError::from)
    }

    /// 把这次已经拿到的内嵌图片字节落盘并标记已下载；失败就跳过，留给兜底按钮。
    fn persist_inline_images(
        &self,
        attachments: Vec<StoredAttachment>,
        images: &[ParsedInlineImage],
    ) -> Vec<StoredAttachment> {
        if images.is_empty() {
            return attachments;
        }
        let mut attachments = attachments;
        for image in images {
            let Some(target) = attachments
                .iter_mut()
                .find(|item| item.part_index == image.part_index)
            else {
                continue;
            };
            if target.state == AttachmentState::Downloaded {
                continue;
            }
            let path = match self.attachment_path(target) {
                Ok(path) => path,
                Err(_) => continue,
            };
            if std::fs::write(&path, &image.bytes).is_err() {
                continue;
            }
            let local = path.to_string_lossy().to_string();
            let marked = {
                let store = lock_store(&self.store);
                store.set_attachment_downloaded(target.id, &local).is_ok()
            };
            if marked {
                target.state = AttachmentState::Downloaded;
                target.local_path = Some(local);
            }
        }
        attachments
    }

    /// 这个发件人是否已经被用户记住，打开邮件时自动放行远程图片。
    fn sender_trusts_remote_images(&self, message_id: i64) -> bool {
        let (address, trusted) = {
            let store = lock_store(&self.store);
            let address = store
                .get_inbox_message(message_id)
                .ok()
                .flatten()
                .map(|message| message.from_addr);
            let trusted = trusted_remote_senders(&store).unwrap_or_default();
            (address, trusted)
        };
        let Some(address) = address.and_then(|value| normalize_sender_address(&value)) else {
            return false;
        };
        trusted.iter().any(|item| item == &address)
    }
}

/// 记住的发件人存放在这个设置项里，值是 JSON 字符串数组。
pub const TRUSTED_REMOTE_SENDERS_KEY: &str = "reader.trusted_remote_senders";

/// 发件人地址的基本校验：只接受 `本地部分@域名`，两边都不许有空白的常见非法字符。
fn normalize_sender_address(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches(['<', '>']);
    let (local, domain) = trimmed.split_once('@')?;
    if local.is_empty() || domain.is_empty() || trimmed.len() > 254 {
        return None;
    }
    if trimmed.matches('@').count() != 1 {
        return None;
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control() || matches!(ch, '<' | '>' | '"' | ',' | ';' | '\\'))
    {
        return None;
    }
    if !domain.contains('.') || domain.starts_with('.') || domain.ends_with('.') {
        return None;
    }
    Some(trimmed.to_ascii_lowercase())
}

/// 读「记住的发件人」列表；坏数据当作空列表，不让它影响读信。
fn trusted_remote_senders(store: &Store) -> Result<Vec<String>, EngineError> {
    let raw = store.get_setting(TRUSTED_REMOTE_SENDERS_KEY)?;
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let parsed: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
    let mut unique: Vec<String> = Vec::new();
    for item in parsed {
        if let Some(address) = normalize_sender_address(&item) {
            if !unique.contains(&address) {
                unique.push(address);
            }
        }
    }
    Ok(unique)
}

/// 写回「记住的发件人」列表。
fn save_trusted_remote_senders(store: &Store, senders: &[String]) -> Result<(), EngineError> {
    let value = serde_json::to_string(senders)
        .map_err(|error| EngineError::BadRequest(format!("记住发件人失败：{error}")))?;
    store.set_setting(TRUSTED_REMOTE_SENDERS_KEY, &value)?;
    Ok(())
}

impl MailEngine {
    /// 记住一封邮件的发件人：以后打开这个发件人的邮件时自动放行远程图片。
    pub fn remember_remote_sender(&self, message_id: i64) -> Result<Vec<String>, EngineError> {
        let address = {
            let store = lock_store(&self.store);
            let message = store
                .get_inbox_message(message_id)?
                .ok_or(EngineError::MessageNotFound(message_id))?;
            normalize_sender_address(&message.from_addr)
                .ok_or_else(|| EngineError::BadRequest("这封邮件的发件人地址不合法，无法记住".to_string()))?
        };
        let store = lock_store(&self.store);
        let mut senders = trusted_remote_senders(&store)?;
        if !senders.contains(&address) {
            senders.push(address);
            senders.sort();
        }
        save_trusted_remote_senders(&store, &senders)?;
        Ok(senders)
    }

    /// 当前记住的发件人列表（按字母序）。
    pub fn trusted_remote_senders(&self) -> Result<Vec<String>, EngineError> {
        let store = lock_store(&self.store);
        trusted_remote_senders(&store)
    }

    /// 从名单里移除一个发件人；移除后这个发件人的邮件恢复默认拦截。
    pub fn forget_remote_sender(&self, address: &str) -> Result<Vec<String>, EngineError> {
        let normalized = normalize_sender_address(address)
            .ok_or_else(|| EngineError::BadRequest("发件人地址不合法".to_string()))?;
        let store = lock_store(&self.store);
        let mut senders = trusted_remote_senders(&store)?;
        let before = senders.len();
        senders.retain(|item| item != &normalized);
        if senders.len() == before {
            return Err(EngineError::BadRequest(format!(
                "这个发件人不在记住名单里：{normalized}"
            )));
        }
        save_trusted_remote_senders(&store, &senders)?;
        Ok(senders)
    }
}

/// 把一条附件记录转成内嵌图片视图。
///
/// 只读本地已下载的文件；没下载、文件缺失或读不出来都返回 NotDownloaded，
/// 由用户点击后走既有附件下载路径，绝不在渲染时联网。
fn inline_image_view(attachment: &StoredAttachment) -> Option<InlineImageView> {
    let content_id = attachment.content_id.as_deref().and_then(normalize_content_id)?;
    let mime_type = attachment.mime_type.trim().to_string();
    let view = |state: InlineImageState, data_url: Option<String>| InlineImageView {
        content_id: content_id.clone(),
        attachment_id: Some(attachment.id),
        mime_type: mime_type.clone(),
        size: attachment.size,
        state,
        data_url,
    };

    if !is_renderable_inline_image_mime(&mime_type) {
        return Some(view(InlineImageState::Unsupported, None));
    }
    if attachment.size > MAX_INLINE_IMAGE_BYTES as u64 {
        return Some(view(InlineImageState::TooLarge, None));
    }
    if attachment.state != AttachmentState::Downloaded {
        return Some(view(InlineImageState::NotDownloaded, None));
    }
    let Some(path) = attachment.local_path.as_deref() else {
        return Some(view(InlineImageState::NotDownloaded, None));
    };
    let Ok(metadata) = std::fs::metadata(path) else {
        return Some(view(InlineImageState::NotDownloaded, None));
    };
    if !metadata.is_file() {
        return Some(view(InlineImageState::NotDownloaded, None));
    }
    if metadata.len() > MAX_INLINE_IMAGE_BYTES as u64 {
        return Some(view(InlineImageState::TooLarge, None));
    }
    let Ok(bytes) = std::fs::read(path) else {
        return Some(view(InlineImageState::NotDownloaded, None));
    };
    match inline_image_data_url(&mime_type, &bytes) {
        Ok(data_url) => Some(view(InlineImageState::Available, Some(data_url))),
        Err(mail_mime::InlineImageError::TooLarge { .. }) => Some(view(InlineImageState::TooLarge, None)),
        Err(_) => Some(view(InlineImageState::Unsupported, None)),
    }
}

/// 解析出的附件元数据转成准备写库的形状。
fn new_attachment(parsed: &ParsedAttachment) -> NewAttachment {
    NewAttachment {
        part_index: parsed.part_index,
        filename: parsed.filename.clone(),
        mime_type: parsed.mime_type.clone(),
        size: parsed.size,
        content_id: parsed.content_id.clone(),
        is_inline: parsed.is_inline,
    }
}

/// Windows 上不能直接当文件名用的设备名（比较时忽略大小写与扩展名）。
const RESERVED_FILE_NAMES: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// 文件名最长留多少个字符（整条路径还有 260 的老限制，留点余量）。
const MAX_FILE_NAME_CHARS: usize = 120;

/// 文件名消毒：只取最后一段，去掉路径与非法字符；什么都不剩时返回 None。
///
/// 外部大附件下载也用这一份规则，避免两处各写一套。
pub(crate) fn clean_file_name(raw: &str) -> Option<String> {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    let cleaned: String = base
        .chars()
        .filter(|ch| !matches!(ch, '\0' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect();
    let trimmed = cleaned.replace("..", "");
    let trimmed = trimmed.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(escape_reserved_name(&shorten_file_name(trimmed)))
}

/// 太长的文件名截断，但保住扩展名（不然双击时系统不知道拿什么打开）。
fn shorten_file_name(name: &str) -> String {
    if name.chars().count() <= MAX_FILE_NAME_CHARS {
        return name.to_string();
    }
    let (stem, extension) = match name.rfind('.') {
        Some(index) if index > 0 => name.split_at(index),
        _ => (name, ""),
    };
    let keep = MAX_FILE_NAME_CHARS.saturating_sub(extension.chars().count());
    let short_stem: String = stem.chars().take(keep).collect();
    format!("{short_stem}{extension}")
}

/// 撞上 `CON`、`PRN`、`COM1` 这类设备名时前面加下划线，否则文件写不出来。
fn escape_reserved_name(name: &str) -> String {
    let stem = name.split('.').next().unwrap_or(name).trim_end();
    if RESERVED_FILE_NAMES
        .iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
    {
        return format!("_{name}");
    }
    name.to_string()
}

/// 文件名消毒：空名给个兜底。
fn sanitize_filename(raw: &str, attachment_id: i64) -> String {
    clean_file_name(raw).unwrap_or_else(|| format!("attachment-{attachment_id}"))
}

/// 重名时给文件名加上附件编号，避免互相覆盖。
fn unique_name(name: &str, attachment_id: i64) -> String {
    let path = Path::new(name);
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("attachment");
    match path.extension().and_then(|value| value.to_str()) {
        Some(ext) if !ext.is_empty() => format!("{stem}-{attachment_id}.{ext}"),
        _ => format!("{stem}-{attachment_id}"),
    }
}

/// 取存储锁；锁中毒时取回内部值继续用。
fn lock_store(store: &Mutex<Store>) -> MutexGuard<'_, Store> {
    store.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use mail_store::{AttachmentState, StoredAttachment};

    use crate::secrets::MemorySecretStore;

    use super::{
        inline_image_view, normalize_sender_address, sanitize_filename, InlineImageState, MailEngine,
    };

    #[test]
    fn 发件人地址规范化会转小写并拒绝坏数据() {
        assert_eq!(
            normalize_sender_address(" Alice@Example.COM ").as_deref(),
            Some("alice@example.com")
        );
        assert_eq!(normalize_sender_address("<a@b.com>").as_deref(), Some("a@b.com"));
        for bad in [
            "",
            "no-at-sign",
            "a@b",
            "a b@c.com",
            "a@b.com, c@d.com",
            "a@@b.com",
            "a@.com",
            "a@b.com.",
            "a@b\\c.com",
        ] {
            assert!(normalize_sender_address(bad).is_none(), "{bad} 应被拒绝");
        }
    }

    #[test]
    fn 文件名消毒能挡住路径穿越() {
        assert_eq!(sanitize_filename("../../evil.exe", 7), "evil.exe");
        assert_eq!(sanitize_filename("..\\..\\evil.exe", 7), "evil.exe");
        assert_eq!(sanitize_filename("a:b*c?.txt", 7), "abc.txt");
        assert_eq!(sanitize_filename("..", 7), "attachment-7");
        assert_eq!(sanitize_filename("", 7), "attachment-7");
    }

    #[test]
    fn 文件名消毒躲开设备名和超长名() {
        // CON / LPT1 这类名字在 Windows 上会写不出来，前面加下划线。
        assert_eq!(sanitize_filename("CON", 1), "_CON");
        assert_eq!(sanitize_filename("con.txt", 1), "_con.txt");
        assert_eq!(sanitize_filename("LPT1.pdf", 1), "_LPT1.pdf");
        assert_eq!(sanitize_filename("CONSOLE.txt", 1), "CONSOLE.txt");

        // 超长名截断后仍要保住扩展名。
        let long = format!("{}.pdf", "很长的名字".repeat(40));
        let cleaned = sanitize_filename(&long, 1);
        assert!(cleaned.chars().count() <= 120, "{}", cleaned.chars().count());
        assert!(cleaned.ends_with(".pdf"), "{cleaned}");
    }

    #[tokio::test]
    async fn 不存在的邮件与附件给出可读错误() {
        let dir = tempfile::tempdir().expect("创建临时目录");
        let engine = MailEngine::initialize_with_secrets(dir.path(), Arc::new(MemorySecretStore::new()))
            .expect("初始化引擎");

        let err = engine.get_message_body(999, false).await.expect_err("应失败");
        assert!(err.to_string().contains("999"), "错误应含编号：{err}");

        let err = engine.download_attachment(999).await.expect_err("应失败");
        assert!(err.to_string().contains("999"), "错误应含编号：{err}");
    }

    /// 造一条带远程图片占位符的邮件，方便测全局默认拦截开关。
    fn engine_with_remote_image_message(dir: &std::path::Path) -> (MailEngine, i64) {
        use mail_domain::account::{AccountDraft, AccountProxyMode, AuthType, Security, ServerConfig};
        use mail_domain::FolderKind;
        use mail_store::{InboxQuery, NewMessage};

        let engine =
            MailEngine::initialize_with_secrets(dir, Arc::new(MemorySecretStore::new())).expect("初始化引擎");
        let store = engine.store();
        let draft = AccountDraft {
            display_name: "测试账号".to_string(),
            email: "me@example.com".to_string(),
            auth_type: AuthType::Password,
            username: "me@example.com".to_string(),
            imap: ServerConfig {
                host: "imap.example.com".to_string(),
                port: 993,
                security: Security::Tls,
            },
            smtp: ServerConfig {
                host: "smtp.example.com".to_string(),
                port: 465,
                security: Security::Tls,
            },
            proxy: AccountProxyMode::InheritGlobal,
            color: "#3366ff".to_string(),
            enabled: true,
            oauth_provider: None,
            oauth_client_id: String::new(),
        };
        let account_id = store.insert_account(&draft, None).expect("插账号").0;
        let folder_id = store
            .upsert_folder(account_id, "INBOX", "/", FolderKind::Inbox)
            .expect("插文件夹");
        store
            .insert_messages(&[NewMessage {
                account_id,
                folder_id,
                uid: 1,
                message_id_header: "<img@example.com>".to_string(),
                thread_key: "img".to_string(),
                subject: "远程图片".to_string(),
                from_name: "Alice".to_string(),
                from_addr: "alice@example.com".to_string(),
                to_json: "[]".to_string(),
                cc_json: "[]".to_string(),
                date_utc: "2026-10-08T01:00:00Z".to_string(),
                size: 100,
                has_attachments: false,
                is_read: false,
                is_flagged: false,
                is_answered: false,
                is_draft: false,
            }])
            .expect("插邮件");
        let message_id = store
            .list_inbox_messages(&InboxQuery {
                account_id: Some(account_id),
                folder_id: Some(folder_id),
                unread_only: false,
                flagged_only: false,
                folder_kind: None,
                offset: 0,
                limit: 10,
            })
            .expect("读回收件箱")
            .into_iter()
            .find(|message| message.uid == 1)
            .expect("应有邮件")
            .id;
        store
            .save_message_body(
                message_id,
                Some("hi"),
                Some(r#"<p>hi</p><img data-em-original-src="https://example.com/a.png">"#),
            )
            .expect("存正文缓存");
        drop(store);
        (engine, message_id)
    }

    #[tokio::test]
    async fn 默认拦截开关能放行或恢复拦截远程图片() {
        let dir = tempfile::tempdir().expect("临时目录");
        let (engine, message_id) = engine_with_remote_image_message(dir.path());

        // 默认是拦：占位属性还在，没放行。
        let blocked = engine.get_message_body(message_id, false).await.expect("读正文");
        assert!(!blocked.remote_images_allowed, "默认应拦住远程图片");
        assert_eq!(blocked.blocked_remote_images, 1);
        assert!(blocked
            .html
            .as_deref()
            .unwrap_or_default()
            .contains("data-em-original-src"));

        // 关掉全局开关：本封没点放行也直接放行。
        engine.set_block_remote_images(false);
        let allowed = engine.get_message_body(message_id, false).await.expect("读正文");
        assert!(allowed.remote_images_allowed, "关掉开关后应放行远程图片");
        assert!(allowed
            .html
            .as_deref()
            .unwrap_or_default()
            .contains("https://example.com/a.png"));

        // 再打开：恢复默认拦截。
        engine.set_block_remote_images(true);
        let blocked_again = engine.get_message_body(message_id, false).await.expect("读正文");
        assert!(!blocked_again.remote_images_allowed, "重新打开后应恢复拦截");
    }

    /// 造一条附件记录，方便测内嵌图映射。
    fn stored(
        id: i64,
        mime: &str,
        size: u64,
        content_id: Option<&str>,
        local_path: Option<&str>,
        state: AttachmentState,
    ) -> StoredAttachment {
        StoredAttachment {
            id,
            message_id: 42,
            part_index: 2,
            filename: String::new(),
            mime_type: mime.to_string(),
            size,
            content_id: content_id.map(str::to_string),
            is_inline: true,
            local_path: local_path.map(str::to_string),
            state,
        }
    }

    /// 一段最小 PNG 文件头，够嗅探识别。
    const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];

    #[test]
    fn 已下载的内嵌图会给出受控data_url() {
        let dir = tempfile::tempdir().expect("临时目录");
        let path = dir.path().join("图.png");
        std::fs::write(&path, PNG).expect("写图片");
        let attachment = stored(
            7,
            "image/png",
            PNG.len() as u64,
            Some("<Img-1@Example.com>"),
            Some(&path.to_string_lossy()),
            AttachmentState::Downloaded,
        );

        let view = inline_image_view(&attachment).expect("应有内嵌图视图");
        assert_eq!(view.content_id, "img-1@example.com");
        assert_eq!(view.attachment_id, Some(7));
        assert_eq!(view.state, InlineImageState::Available);
        assert!(view
            .data_url
            .as_deref()
            .unwrap_or_default()
            .starts_with("data:image/png;base64,"));
    }

    #[test]
    fn 没缓存的内嵌图只标未下载不给data_url() {
        let attachment = stored(
            8,
            "image/png",
            12,
            Some("img-2@example.com"),
            None,
            AttachmentState::Pending,
        );
        let view = inline_image_view(&attachment).expect("应有视图");
        assert_eq!(view.state, InlineImageState::NotDownloaded);
        assert!(view.data_url.is_none());
    }

    #[test]
    fn 记录说已下载但文件不在也只标未下载() {
        let attachment = stored(
            9,
            "image/png",
            12,
            Some("img-3@example.com"),
            Some("D:/not-there/x.png"),
            AttachmentState::Downloaded,
        );
        let view = inline_image_view(&attachment).expect("应有视图");
        assert_eq!(view.state, InlineImageState::NotDownloaded);
        assert!(view.data_url.is_none());
    }

    #[test]
    fn 非图片类型与svg不会被内联渲染() {
        for mime in ["application/pdf", "image/svg+xml", "text/html"] {
            let attachment = stored(
                10,
                mime,
                100,
                Some("part@example.com"),
                None,
                AttachmentState::Pending,
            );
            let view = inline_image_view(&attachment).expect("应有视图");
            assert_eq!(view.state, InlineImageState::Unsupported, "{mime} 不应内联");
            assert!(view.data_url.is_none());
        }
    }

    #[test]
    fn 超上限的内嵌图被拒() {
        let attachment = stored(
            11,
            "image/png",
            super::MAX_INLINE_IMAGE_BYTES as u64 + 1,
            Some("big@example.com"),
            None,
            AttachmentState::Pending,
        );
        let view = inline_image_view(&attachment).expect("应有视图");
        assert_eq!(view.state, InlineImageState::TooLarge);
        assert!(view.data_url.is_none());
    }

    #[test]
    fn 不安全的cid不会进入内嵌图映射() {
        for cid in ["../../etc/passwd", "a/../b@x", "bad\"id"] {
            let attachment = stored(12, "image/png", 12, Some(cid), None, AttachmentState::Pending);
            assert!(inline_image_view(&attachment).is_none(), "{cid} 不应有映射");
        }
    }

    #[test]
    fn 解析结果里的cid能与正文引用对应上() {
        let raw = concat!(
            "From: a@example.com\r\n",
            "Subject: 内嵌图\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/related; boundary=\"B\"\r\n",
            "\r\n",
            "--B\r\n",
            "Content-Type: text/html; charset=utf-8\r\n",
            "\r\n",
            "<p>看图</p><img src=\"cid:Inline-1@Example.com\">",
            "<img src=\"https://tracker.example/1.gif\">\r\n",
            "--B\r\n",
            "Content-Type: image/png\r\n",
            "Content-Disposition: inline\r\n",
            "Content-ID: <Inline-1@Example.com>\r\n",
            "Content-Transfer-Encoding: base64\r\n",
            "\r\n",
            "iVBORw0KGgo=\r\n",
            "--B--\r\n",
        );
        let parsed = mail_mime::parse_message(raw.as_bytes()).expect("应解析成功");
        assert_eq!(parsed.blocked_remote_images, 1, "远程图仍要被拦");
        let html = parsed.html_sanitized.as_deref().expect("应有 HTML");
        let lower = html.to_ascii_lowercase();
        assert!(
            lower.contains("cid:inline-1@example.com"),
            "cid 引用应保留：{html}"
        );
        assert!(
            !html.contains("<img src=\"http"),
            "远程图片不该还原成 src：{html}"
        );

        let image = parsed
            .attachments
            .iter()
            .find(|item| item.content_id.is_some())
            .expect("应有带 cid 的图片");
        assert_eq!(image.content_id.as_deref(), Some("inline-1@example.com"));
        assert_eq!(image.mime_type, "image/png");

        let stored = stored(
            13,
            &image.mime_type,
            image.size,
            image.content_id.as_deref(),
            None,
            AttachmentState::Pending,
        );
        let view = inline_image_view(&stored).expect("应有视图");
        assert_eq!(view.content_id, "inline-1@example.com");
        assert_eq!(view.state, InlineImageState::NotDownloaded);
    }
}
