//! mail-store：本地存储层，SQLite 的唯一写入口。
//!
//! 约定：其它 crate 不得直接访问数据库，只能经本 crate 的接口读写。
//! Wave 0 实现连接（WAL）与迁移机制；Wave 1 加入账号与代理表；
//! Wave 2 加入文件夹、邮件与同步任务表；Wave 3 加入统一收件箱只读查询；
//! Wave 4 加入正文缓存与附件下载记录；Wave 5 加入全文搜索、发件队列、
//! 地址簿与签名；Wave 7 加入 AI 站点、模型映射、缓存与审计。

pub mod accounts;
pub mod ai;
pub mod compose;
pub mod connection;
pub mod contacts;
pub mod error;
mod gmail;
pub use gmail::GmailIdentity;
pub mod inbox;
pub mod label;
pub mod mcp;
pub mod migrations;
pub mod proxies;
pub mod reading;
pub mod search;
pub mod settings_import;
pub mod sync;

pub use ai::{
    AiFunction, AiModelMapEntry, AiProviderKind, AiThinkingLevel, NewAiAudit, NewAiProvider, StoredAiAudit,
    StoredAiCache, StoredAiProvider,
};
pub use compose::{ComposeSource, NewOutbox, OutboxKind, OutboxState, StoredOutbox, StoredSignature};
pub use connection::Store;
pub use contacts::{
    ContactDraft, ContactImportRow, ContactImportStats, ContactScope, ContactSource, StoredContact,
    StoredContactGroup, MAX_CONTACT_ROWS, MAX_GROUP_NAME_CHARS, MAX_NOTE_CHARS,
};
pub use error::StoreError;
pub use inbox::{AccountInboxSummary, InboxFolder, InboxMessage, InboxQuery, InboxThread};
pub use label::{
    ClassificationGroupWrite, LabelGroup, LabelGroupKind, MailLabel, MailLabelSource, MessageGroupResult,
    MAIL_LABEL_COLORS,
};
pub use mcp::{McpAuditRecord, MCP_ENABLED_KEY, MCP_WRITE_TOOLS_KEY};
pub use migrations::{MigrationOutcome, MigrationReport};
pub use proxies::StoredProxy;
pub use reading::{
    AttachmentState, BodyState, MessageLocation, NewAttachment, StoredAttachment, StoredMessageBody,
};
pub use search::{
    AttachmentFilter, ReadFilter, SearchHit, SearchPage, SearchQuery, SearchScope, SnippetSegment,
};
pub use settings_import::{
    AccountImport, AiModelMapImport, AiProviderImport, GlobalProxyImport, NotifyNewMailWhen, ProxyImport,
    SettingsImportPlan, SettingsImportValues, SignatureImport, SETTING_BLOCK_REMOTE_IMAGES,
    SETTING_MINIMIZE_TO_TRAY, SETTING_NOTIFY_AI_ENABLED, SETTING_NOTIFY_NEW_MAIL,
    SETTING_NOTIFY_NEW_MAIL_WHEN, SETTING_START_MINIMIZED,
};
pub use sync::{NewFolder, NewMessage, PendingFlag, StoredFolder, StoredSyncJob};

/// 本 crate 的用途标识，供工作区自检与日志使用。
pub const CRATE_PURPOSE: &str = "SQLite 存储与迁移（唯一写库者）";
