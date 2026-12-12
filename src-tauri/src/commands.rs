//! 前端可调用的命令。
//!
//! 职责边界（规格 4.1）：外壳只做窗口、生命周期与命令转发；
//! 账号、代理、连接自检全部走 `mail-core` 门面。
//!
//! 安全约定：授权码与代理密码只从界面传入、写进系统凭据管理器；出参一律不含凭据本体，
//! 已保存的账号只回一个 `hasCredential` 布尔值。命令入参不写日志。

use std::path::{Path, PathBuf};

use mail_core::{
    ai_provider_supports, decode_encoded_words, AccountInboxSummary, AiAuthorizationPreview, AiFunction,
    AiModelMapEntry, AiProviderInput, AiProviderKind, AiProviderView, AiTextOutcome, AiThinkingLevel,
    AiTranslation, AttachmentFilter, ClassifyPreview, ConnectionReport, ContactDraft, ContactExportKind,
    ContactImportEntry, ContactImportMode, ContactScope, EngineError, InboxFolder, InboxMessage, InboxQuery,
    InboxThread, LabelGroup, LabelGroupKind, MailEngine, MailLabel, MessageGroupResult, NewOutbox,
    OutboxKind, ReadFilter, SearchHit, SearchQuery, SearchScope, SnippetSegment, StoredAiAudit,
    StoredAttachment, StoredContact, StoredOutbox, StoredSignature,
};
use mail_domain::account::{
    Account, AccountDraft, AccountId, AccountProxyMode, AuthType, OAuthProvider, Security, ServerConfig,
};
use mail_domain::proxy::{GlobalProxyMode, ProxyConfig, ProxyId, ProxyKind, Secret};
use serde::{Deserialize, Serialize};
use tauri::Manager;
use tauri_plugin_autostart::ManagerExt;

use crate::settings::{
    AppSettings, SYNC_POLL_INTERVAL_MAX_SECONDS, SYNC_POLL_INTERVAL_MIN_SECONDS,
    UPDATE_CHECK_INTERVAL_MAX_HOURS, UPDATE_CHECK_INTERVAL_MIN_HOURS,
};
use crate::state::AppState;
use crate::storage_dir::{self, ChangeDataDirResult, MigrationStart};

// ============================ 错误 ============================

/// 命令错误：给界面看的可读结构。
///
/// - `kind`：错误大类（认证失败 / 超时 / 输入有误……）；
/// - `message`：具体描述（已脱敏）；
/// - `hint`：排查建议；
/// - `details`：表单校验等问题清单。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    /// 具体描述。
    pub message: String,
    /// 错误大类；无分类时为 `None`。
    pub kind: Option<String>,
    /// 排查建议。
    pub hint: Option<String>,
    /// 问题清单（校验类错误）。
    pub details: Vec<String>,
}

impl CommandError {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: None,
            hint: None,
            details: Vec::new(),
        }
    }

    pub(crate) fn input(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: Some("输入有误".to_string()),
            hint: None,
            details: Vec::new(),
        }
    }
}

impl From<EngineError> for CommandError {
    fn from(err: EngineError) -> Self {
        match err {
            EngineError::Connection(connection) => Self {
                message: connection.message.clone(),
                kind: Some(connection.kind.label().to_string()),
                hint: Some(connection.kind.hint().to_string()),
                details: Vec::new(),
            },
            EngineError::Validation(validation) => Self {
                message: "输入有误，请检查下面列出的问题".to_string(),
                kind: Some("输入有误".to_string()),
                hint: None,
                details: validation.messages.clone(),
            },
            other => Self::new(other.to_string()),
        }
    }
}

// ============================ 枚举 ============================

/// 认证方式（`password` / `oauth2`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthTypeDto {
    /// 授权码 / 密码（Wave 1）。
    Password,
    /// OAuth2（Wave 6）。
    OAuth2,
}

impl AuthTypeDto {
    fn to_domain(self) -> AuthType {
        match self {
            Self::Password => AuthType::Password,
            Self::OAuth2 => AuthType::OAuth2,
        }
    }

    fn from_domain(value: AuthType) -> Self {
        match value {
            AuthType::Password => Self::Password,
            AuthType::OAuth2 => Self::OAuth2,
        }
    }
}

/// OAuth2 服务商（`gmail` / `microsoft`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OAuthProviderDto {
    /// 谷歌 Gmail。
    Gmail,
    /// 微软 Outlook。
    Microsoft,
}

impl OAuthProviderDto {
    fn to_domain(self) -> OAuthProvider {
        match self {
            Self::Gmail => OAuthProvider::Gmail,
            Self::Microsoft => OAuthProvider::Microsoft,
        }
    }

    fn from_domain(value: OAuthProvider) -> Self {
        match value {
            OAuthProvider::Gmail => Self::Gmail,
            OAuthProvider::Microsoft => Self::Microsoft,
        }
    }
}

/// 传输加密方式（`tls` / `starttls` / `plain`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SecurityDto {
    /// 隐式 SSL/TLS。
    Tls,
    /// 先明文后升级。
    StartTls,
    /// 不加密。
    Plain,
}

impl SecurityDto {
    fn to_domain(self) -> Security {
        match self {
            Self::Tls => Security::Tls,
            Self::StartTls => Security::StartTls,
            Self::Plain => Security::Plain,
        }
    }

    fn from_domain(value: Security) -> Self {
        match value {
            Security::Tls => Self::Tls,
            Security::StartTls => Self::StartTls,
            Security::Plain => Self::Plain,
        }
    }
}

/// 账号级代理策略（`inherit` / `direct` / `custom`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountProxyModeKind {
    /// 跟随全局。
    Inherit,
    /// 强制直连。
    Direct,
    /// 指定代理。
    Custom,
}

/// 全局代理策略（`system` / `direct` / `custom`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GlobalProxyModeKind {
    /// 跟随系统。
    System,
    /// 直连。
    Direct,
    /// 自定义代理。
    Custom,
}

/// 代理类型（`socks5` / `http`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProxyKindDto {
    /// 袜子五。
    Socks5,
    /// HTTP 隧道。
    Http,
}

impl ProxyKindDto {
    fn to_domain(self) -> ProxyKind {
        match self {
            Self::Socks5 => ProxyKind::Socks5,
            Self::Http => ProxyKind::Http,
        }
    }

    fn from_domain(value: ProxyKind) -> Self {
        match value {
            ProxyKind::Socks5 => Self::Socks5,
            ProxyKind::Http => Self::Http,
        }
    }
}

// ============================ 账号 DTO ============================

/// 一台服务器的地址、端口与加密方式。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfigDto {
    /// 主机名。
    pub host: String,
    /// 端口。
    pub port: u16,
    /// 加密方式。
    pub security: SecurityDto,
}

impl ServerConfigDto {
    fn to_domain(&self) -> ServerConfig {
        ServerConfig {
            host: self.host.clone(),
            port: self.port,
            security: self.security.to_domain(),
        }
    }

    fn from_domain(value: &ServerConfig) -> Self {
        Self {
            host: value.host.clone(),
            port: value.port,
            security: SecurityDto::from_domain(value.security),
        }
    }
}

/// 账号级代理选择。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountProxyDto {
    /// 策略。
    pub mode: AccountProxyModeKind,
    /// 「指定代理」时必填。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_id: Option<i64>,
}

impl AccountProxyDto {
    fn to_domain(&self) -> Result<AccountProxyMode, CommandError> {
        match self.mode {
            AccountProxyModeKind::Inherit => Ok(AccountProxyMode::InheritGlobal),
            AccountProxyModeKind::Direct => Ok(AccountProxyMode::Direct),
            AccountProxyModeKind::Custom => self
                .proxy_id
                .map(|id| AccountProxyMode::Custom(ProxyId(id)))
                .ok_or_else(|| CommandError::input("选了「指定代理」就要挑一个具体代理")),
        }
    }

    fn from_domain(value: AccountProxyMode) -> Self {
        match value {
            AccountProxyMode::InheritGlobal => Self {
                mode: AccountProxyModeKind::Inherit,
                proxy_id: None,
            },
            AccountProxyMode::Direct => Self {
                mode: AccountProxyModeKind::Direct,
                proxy_id: None,
            },
            AccountProxyMode::Custom(id) => Self {
                mode: AccountProxyModeKind::Custom,
                proxy_id: Some(id.0),
            },
        }
    }
}

/// 新建 / 修改账号时界面提交的草稿；**不含授权码**。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountDraftDto {
    /// 显示名。
    pub display_name: String,
    /// 邮箱地址。
    pub email: String,
    /// 认证方式。
    pub auth_type: AuthTypeDto,
    /// 登录名。
    pub username: String,
    /// 收件服务器。
    pub imap: ServerConfigDto,
    /// 发件服务器。
    pub smtp: ServerConfigDto,
    /// 账号级代理。
    pub proxy: AccountProxyDto,
    /// 界面色标。
    #[serde(default)]
    pub color: String,
    /// 是否启用。
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// OAuth2 服务商；密码登录时为 `None`。
    #[serde(default)]
    pub oauth_provider: Option<OAuthProviderDto>,
    /// OAuth2 客户端编号；密码登录时留空。
    #[serde(default)]
    pub oauth_client_id: String,
}

fn default_enabled() -> bool {
    true
}

/// AI 站点草稿缺省代理：跟随全局。
fn default_account_proxy() -> AccountProxyDto {
    AccountProxyDto {
        mode: AccountProxyModeKind::Inherit,
        proxy_id: None,
    }
}

impl AccountDraftDto {
    fn to_domain(&self) -> Result<AccountDraft, CommandError> {
        Ok(AccountDraft {
            display_name: self.display_name.clone(),
            email: self.email.clone(),
            auth_type: self.auth_type.to_domain(),
            username: self.username.clone(),
            imap: self.imap.to_domain(),
            smtp: self.smtp.to_domain(),
            proxy: self.proxy.to_domain()?,
            color: self.color.clone(),
            enabled: self.enabled,
            oauth_provider: self.oauth_provider.map(OAuthProviderDto::to_domain),
            oauth_client_id: self.oauth_client_id.clone(),
        })
    }
}

/// 返回给界面的账号；**不含凭据引用键**，只给 `hasCredential`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountDto {
    /// 主键。
    pub id: i64,
    /// 显示名。
    pub display_name: String,
    /// 邮箱地址。
    pub email: String,
    /// 认证方式。
    pub auth_type: AuthTypeDto,
    /// 登录名。
    pub username: String,
    /// 收件服务器。
    pub imap: ServerConfigDto,
    /// 发件服务器。
    pub smtp: ServerConfigDto,
    /// 账号级代理。
    pub proxy: AccountProxyDto,
    /// 界面色标。
    pub color: String,
    /// 是否启用。
    pub enabled: bool,
    /// OAuth2 服务商；密码登录时为 `None`。
    pub oauth_provider: Option<OAuthProviderDto>,
    /// OAuth2 客户端编号；密码登录时为空串。
    pub oauth_client_id: String,
    /// 系统凭据管理器里是否已有凭据。
    pub has_credential: bool,
    /// 创建时间（UTC）。
    pub created_at: String,
    /// 更新时间（UTC）。
    pub updated_at: String,
}

impl AccountDto {
    fn from_domain(account: &Account) -> Self {
        Self {
            id: account.id.0,
            display_name: account.display_name.clone(),
            email: account.email.clone(),
            auth_type: AuthTypeDto::from_domain(account.auth_type),
            username: account.username.clone(),
            imap: ServerConfigDto::from_domain(&account.imap),
            smtp: ServerConfigDto::from_domain(&account.smtp),
            proxy: AccountProxyDto::from_domain(account.proxy),
            color: account.color.clone(),
            enabled: account.enabled,
            oauth_provider: account.oauth_provider.map(OAuthProviderDto::from_domain),
            oauth_client_id: account.oauth_client_id.clone(),
            has_credential: account.credential_key.is_some(),
            created_at: account.created_at.clone(),
            updated_at: account.updated_at.clone(),
        }
    }
}

// ============================ 代理 DTO ============================

/// 新建 / 修改代理时界面提交的配置；**不含密码**。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfigDto {
    /// 主键；新建时省略。
    #[serde(default)]
    pub id: Option<i64>,
    /// 便于识别的名字。
    #[serde(default)]
    pub label: String,
    /// 代理类型。
    pub kind: ProxyKindDto,
    /// 代理主机。
    pub host: String,
    /// 代理端口。
    pub port: u16,
    /// 代理登录名。
    #[serde(default)]
    pub username: String,
}

impl ProxyConfigDto {
    fn to_domain(&self) -> ProxyConfig {
        ProxyConfig {
            id: self.id.map(ProxyId),
            label: self.label.clone(),
            kind: self.kind.to_domain(),
            host: self.host.clone(),
            port: self.port,
            username: self.username.clone(),
        }
    }
}

/// 返回给界面的代理；**不含密码与凭据引用键**。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyDto {
    /// 主键。
    pub id: i64,
    /// 便于识别的名字。
    pub label: String,
    /// 代理类型。
    pub kind: ProxyKindDto,
    /// 代理主机。
    pub host: String,
    /// 代理端口。
    pub port: u16,
    /// 代理登录名。
    pub username: String,
    /// 是否已保存密码。
    pub has_password: bool,
}

impl ProxyDto {
    fn from_parts(config: &ProxyConfig, has_password: bool) -> Self {
        Self {
            id: config.id.map_or(0, |id| id.0),
            label: config.label.clone(),
            kind: ProxyKindDto::from_domain(config.kind),
            host: config.host.clone(),
            port: config.port,
            username: config.username.clone(),
            has_password,
        }
    }
}

/// 全局代理设置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalProxyDto {
    /// 策略。
    pub mode: GlobalProxyModeKind,
    /// 「自定义代理」时必填。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_id: Option<i64>,
}

impl GlobalProxyDto {
    fn to_domain(&self) -> Result<GlobalProxyMode, CommandError> {
        match self.mode {
            GlobalProxyModeKind::System => Ok(GlobalProxyMode::System),
            GlobalProxyModeKind::Direct => Ok(GlobalProxyMode::Direct),
            GlobalProxyModeKind::Custom => self
                .proxy_id
                .map(|id| GlobalProxyMode::Custom(ProxyId(id)))
                .ok_or_else(|| CommandError::input("全局选了「自定义代理」就要挑一个具体代理")),
        }
    }

    fn from_domain(value: GlobalProxyMode) -> Self {
        match value {
            GlobalProxyMode::System => Self {
                mode: GlobalProxyModeKind::System,
                proxy_id: None,
            },
            GlobalProxyMode::Direct => Self {
                mode: GlobalProxyModeKind::Direct,
                proxy_id: None,
            },
            GlobalProxyMode::Custom(id) => Self {
                mode: GlobalProxyModeKind::Custom,
                proxy_id: Some(id.0),
            },
        }
    }
}

// ============================ 自检报告 ============================

/// 连接自检结果，供界面显示「可用」及观察到的事实。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionReportDto {
    /// 收件服务器上能看到的文件夹数量。
    pub imap_folder_count: usize,
    /// 发件服务器实际使用的认证方式。
    pub smtp_mechanism: String,
}

impl ConnectionReportDto {
    fn from_report(report: &ConnectionReport) -> Self {
        Self {
            imap_folder_count: report.imap_folder_count,
            smtp_mechanism: report.smtp_mechanism.clone(),
        }
    }
}

// ============================ 存储目录与通知设置 ============================

/// 存储目录与通知开关快照，字段名与前端 TypeScript 类型保持一致。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettingsDto {
    /// 已保存的邮件数据目录；空字符串表示用默认。
    pub data_dir: String,
    /// 已保存的附件下载目录；空字符串表示用默认。
    pub attachment_dir: String,
    /// 新邮件是否弹系统通知。
    pub notify_new_mail: bool,
    /// 通知智能识别开关；默认关，前端必须显式带上。
    #[serde(default)]
    pub notify_ai_enabled: bool,
    /// 新邮件提醒时机；默认「不聚焦时通知」。
    pub notify_new_mail_when: mail_core::NotifyNewMailWhen,
    /// 读信是否默认拦截远程图片；出厂与默认都是拦。
    pub block_remote_images_by_default: bool,
    /// 按关闭键时是收进托盘还是退出应用；默认收。
    pub minimize_to_tray_on_close: bool,
    /// 启动时是不是直接进托盘、不弹主窗口；默认否。
    pub start_minimized_to_tray: bool,
    /// 是否自动检测更新；默认关。
    pub auto_check_update: bool,
    /// 自动检测更新的间隔小时数；默认 24。
    pub update_check_interval_hours: u32,
    /// 服务器不支持推送时的轮询间隔秒数；默认 60。
    pub sync_poll_interval_seconds: u32,
    /// 默认邮件数据目录（界面上做提示）。
    pub default_data_dir: String,
    /// 附件目录留空时会用的默认位置。
    pub default_attachment_dir: String,
    /// 当前引擎实际在用的邮件数据目录。
    pub active_data_dir: String,
    /// 当前引擎实际在用的附件目录。
    pub active_attachment_dir: String,
    /// 附件目录里普通文件的总大小；统计失败时为空。
    pub active_attachment_bytes: Option<u64>,
    /// 「邮件自动分类」开关；默认关，只存本机，不同步。
    pub classify_enabled: bool,
    /// 分类把握程度门槛（百分数，50–99）；只读兼容字段，分类不再使用，界面不展示。
    pub classify_confidence_percent: u8,
    /// 手动右键「立即分类」是否跳过每封外发确认；默认 false，只存本机，不同步。
    pub classify_skip_manual_confirm: bool,
    /// 是不是全新安装后的第一次启动；界面据此弹「数据放哪」向导。
    pub first_run: bool,
}

/// 保存设置时前端传进来的内容。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettingsInputDto {
    /// 邮件数据目录；留空表示用默认。
    pub data_dir: String,
    /// 旧版附件下载目录；只保留兼容，保存时一律置空。
    #[serde(default)]
    pub attachment_dir: String,
    /// 新邮件是否弹系统通知。
    pub notify_new_mail: bool,
    /// 通知智能识别开关；默认关，前端必须显式带上。
    #[serde(default)]
    pub notify_ai_enabled: bool,
    /// 新邮件提醒时机；默认「不聚焦时通知」，旧调用不带时按默认处理。
    #[serde(default)]
    pub notify_new_mail_when: mail_core::NotifyNewMailWhen,
    /// 读信是否默认拦截远程图片；前端必须显式带上，防止旧调用悄悄变成放行。
    pub block_remote_images_by_default: bool,
}

/// 把界面上的路径文本转成 `Option<PathBuf>` 并做校验。
///
/// 规则：留空 = 用默认；非空必须是绝对路径，并且真的能建出来（顺手验证权限）。
fn normalize_dir(raw: &str, label: &str) -> Result<Option<PathBuf>, CommandError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(CommandError::input(format!("{label}要填完整路径，例如 D:\\邮件")));
    }
    // 网络共享 / 设备路径 / 盘符根 / 系统目录一律不收：这类目录要么会把凭据和整库送到远端，
    // 要么会让清理阶段变得危险。校验只看路径形态，先于建目录。
    storage_dir::ensure_local_data_dir(&path, label).map_err(CommandError::input)?;
    std::fs::create_dir_all(&path)
        .map_err(|error| CommandError::new(format!("{label}没法使用（{}）：{error}", path.display())))?;
    Ok(Some(path))
}

/// 读取系统提供的电脑名称，只在本机使用，不联网也不写日志。
#[tauri::command]
pub fn get_computer_name() -> String {
    ["COMPUTERNAME", "HOSTNAME"]
        .into_iter()
        .filter_map(|key| std::env::var(key).ok())
        .map(|value| value.trim().to_string())
        .find(|value| !value.is_empty())
        .unwrap_or_else(|| "本机".to_string())
}
/// 读取已保存的存储目录与通知开关。
#[tauri::command]
pub async fn get_app_settings(state: tauri::State<'_, AppState>) -> Result<AppSettingsDto, CommandError> {
    Ok(build_settings_dto(state.inner()))
}

/// 保存数据目录与通知开关。
///
/// 数据目录下次启动生效（引擎已经开在旧目录上，不能中途搬家）；
/// 通知开关立刻生效。旧附件目录字段只做兼容，保存时一律置空。
#[tauri::command]
pub async fn set_app_settings(
    state: tauri::State<'_, AppState>,
    input: AppSettingsInputDto,
) -> Result<AppSettingsDto, CommandError> {
    let data_dir = normalize_dir(&input.data_dir, "邮件数据目录")?;
    // 待清理记录只由迁移流程和后端重启命令写，界面传不进来，这里原样保留。
    let mut previous = state.settings_snapshot();
    let settings = AppSettings {
        data_dir,
        attachment_dir: None,
        notify_new_mail: input.notify_new_mail,
        notify_ai_enabled: input.notify_ai_enabled,
        notify_new_mail_when: input.notify_new_mail_when,
        block_remote_images_by_default: input.block_remote_images_by_default,
        // 这两个开关由「启动与托盘」分组单独维护，这里从旧值原样带过。
        minimize_to_tray_on_close: previous.minimize_to_tray_on_close,
        start_minimized_to_tray: previous.start_minimized_to_tray,
        // 自动检测更新由「关于」分组单独维护，这里也从旧值带过。
        auto_check_update: previous.auto_check_update,
        update_check_interval_hours: previous.update_check_interval_hours,
        // 拉信间隔由「账户」分组单独维护，这里从旧值带过。
        sync_poll_interval_seconds: previous.sync_poll_interval_seconds,
        pending_cleanup_dir: previous.pending_cleanup_dir.take(),
        // 分类开关与门槛由 AI 面板单独维护，这里从旧值原样带过。
        classify_enabled: previous.classify_enabled,
        classify_confidence_percent: previous.classify_confidence_percent,
        classify_skip_manual_confirm: previous.classify_skip_manual_confirm,
        classify_confidence_migrated: previous.classify_confidence_migrated,
    };
    state
        .save_settings(settings.clone())
        .map_err(|error| CommandError::new(format!("保存设置失败：{error}")))?;
    bridge_synced_toggles(state.inner(), &settings).await;
    Ok(build_settings_dto(state.inner()))
}

/// 保存「邮件自动分类」总开关。
///
/// 只存本机、不参与账号同步；把握门槛按标签组各存各的，全局门槛字段只读兼容、不再写入。
#[tauri::command]
pub async fn set_classify_settings(
    state: tauri::State<'_, AppState>,
    enabled: bool,
) -> Result<AppSettingsDto, CommandError> {
    let mut settings = state.settings_snapshot();
    settings.classify_enabled = enabled;
    state
        .save_settings(settings)
        .map_err(|error| CommandError::new(format!("保存设置失败：{error}")))?;
    Ok(build_settings_dto(state.inner()))
}

/// 保存「手动右键分类是否跳过每封外发确认」；只写本机设置，不参与账号同步。
///
/// 打开后，右键「立即分类」会直接外发、不再弹每封确认；随时可在 AI 面板关掉。
#[tauri::command]
pub async fn set_classify_skip_manual_confirm(
    state: tauri::State<'_, AppState>,
    skip: bool,
) -> Result<AppSettingsDto, CommandError> {
    let mut settings = state.settings_snapshot();
    settings.classify_skip_manual_confirm = skip;
    state
        .save_settings(settings)
        .map_err(|error| CommandError::new(format!("保存设置失败：{error}")))?;
    Ok(build_settings_dto(state.inner()))
}

/// 老全局门槛一次性搬进「内容分类」组；返回 `true` 表示设置需要写回磁盘。
///
/// 只在标记没置位时动手：把老百分比（如 80）换算成组门槛（0.80）写进
/// 「内容分类」组，再把标记翻成已搬。搬过之后再也不碰，避免覆盖用户
/// 后来在界面上改过的组门槛。找不到组或写库失败就保持原样，下次启动再试。
pub(crate) fn migrate_classify_confidence(engine: &MailEngine, settings: &mut AppSettings) -> bool {
    let Some(threshold) = settings.pending_classify_confidence_migration() else {
        return false;
    };
    let group = engine
        .list_label_groups()
        .ok()
        .and_then(|groups| groups.into_iter().find(|group| group.name == "内容分类"));
    let Some(group) = group else {
        tracing::warn!("找不到内容分类组，老门槛暂不搬家");
        return false;
    };
    if let Err(error) = engine.set_label_group_threshold(group.id, threshold) {
        tracing::warn!(error = %error, "老门槛搬进内容分类组失败，下次启动再试");
        return false;
    }
    settings.mark_classify_confidence_migrated();
    true
}

/// 更改数据目录：复制旧数据、校验通过后才写设置。
#[tauri::command]
pub async fn change_data_dir(
    state: tauri::State<'_, AppState>,
    new_dir: String,
    confirmed: bool,
) -> Result<ChangeDataDirResult, CommandError> {
    if !state.try_begin_data_dir_migration() {
        return Err(CommandError::new("目录迁移正在进行，请等这次完成后再试"));
    }
    let result = change_data_dir_inner(state.inner(), &new_dir, confirmed).await;
    state.finish_data_dir_migration();
    result
}

async fn change_data_dir_inner(
    state: &AppState,
    new_dir: &str,
    confirmed: bool,
) -> Result<ChangeDataDirResult, CommandError> {
    let settings = state.settings_snapshot();
    let active_dir = PathBuf::from(state.active_data_dir());
    let legacy_attachment = settings.attachment_dir.clone();
    let target = PathBuf::from(new_dir.trim());

    let plan =
        match storage_dir::prepare_migration(&active_dir, legacy_attachment.as_deref(), &target, confirmed)
            .map_err(CommandError::new)?
        {
            MigrationStart::NeedsConfirmation => {
                return Ok(ChangeDataDirResult {
                    needs_confirmation: true,
                    message: "目标目录已有数据。继续会复制到该目录，但不会覆盖任何同名文件；请确认后再继续。"
                        .to_string(),
                });
            }
            MigrationStart::Ready(plan) => plan,
        };

    {
        let engine = state.engine().await;
        engine
            .store()
            .backup_to(plan.database_file())
            .map_err(|error| CommandError::new(format!("复制数据库失败：{error}")))?;
    }

    storage_dir::copy_planned_files(&plan).map_err(CommandError::new)?;
    storage_dir::verify_database_file(plan.database_file()).map_err(CommandError::new)?;

    let mut updated = settings;
    updated.data_dir = Some(plan.new_dir().to_path_buf());
    updated.attachment_dir = None;
    state
        .save_settings(updated)
        .map_err(|error| CommandError::new(format!("保存设置失败：{error}")))?;

    // 迁移成功：旧目录只暂存在内存里。重启命令据此决定清不清，界面拿不到路径，
    // 也传不进来，避免界面传错路径导致误删。
    state.set_pending_cleanup_dir(Some(active_dir));

    Ok(ChangeDataDirResult {
        needs_confirmation: false,
        message: "目录已切换，请选择是否清理旧文件并重启".to_string(),
    })
}

/// 打开当前引擎正在使用的数据目录，只接受后端自己确定的路径。
#[tauri::command]
pub async fn open_data_dir(state: tauri::State<'_, AppState>) -> Result<(), CommandError> {
    let path = PathBuf::from(state.active_data_dir());
    std::fs::create_dir_all(&path)
        .map_err(|error| CommandError::new(format!("数据目录没法创建（{}）：{error}", path.display())))?;
    open_directory(&path).map_err(|error| CommandError::new(format!("打开数据目录失败：{error}")))?;
    Ok(())
}

// ============================ 开机启动 ============================

/// 读开机启动的真实状态：直接问系统启动项，不看本地缓存。
///
/// 用户在「任务管理器 → 启动」里手动禁用后，这里读到的也是真实值。
#[tauri::command]
pub async fn autostart_status(app: tauri::AppHandle) -> Result<bool, CommandError> {
    app.autolaunch()
        .is_enabled()
        .map_err(|error| CommandError::new(format!("读取开机启动状态失败：{error}")))
}

/// 打开 / 关闭开机启动，返回改完之后的真实状态。
#[tauri::command]
pub async fn set_autostart(app: tauri::AppHandle, enabled: bool) -> Result<bool, CommandError> {
    let manager = app.autolaunch();
    if enabled {
        manager
            .enable()
            .map_err(|error| CommandError::new(format!("开启开机启动失败：{error}")))?;
    } else {
        manager
            .disable()
            .map_err(|error| CommandError::new(format!("关闭开机启动失败：{error}")))?;
    }
    manager
        .is_enabled()
        .map_err(|error| CommandError::new(format!("确认开机启动状态失败：{error}")))
}

/// 保存「关闭时最小化到托盘」与「启动时最小化到托盘」两个开关。
///
/// 这两个开关只影响外壳行为：前端单独提交、不带上整份设置，免得跟别的分组互相覆盖。
/// 写盘后外壳下一次关窗 / 启动就按新值走。
#[tauri::command]
pub async fn set_tray_settings(
    state: tauri::State<'_, AppState>,
    minimize_to_tray_on_close: bool,
    start_minimized_to_tray: bool,
) -> Result<AppSettingsDto, CommandError> {
    let previous = state.settings_snapshot();
    let settings = AppSettings {
        minimize_to_tray_on_close,
        start_minimized_to_tray,
        ..previous
    };
    state
        .save_settings(settings.clone())
        .map_err(|error| CommandError::new(format!("保存设置失败：{error}")))?;
    bridge_synced_toggles(state.inner(), &settings).await;
    Ok(build_settings_dto(state.inner()))
}

/// 保存「自动检测更新」开关与间隔小时数。
///
/// 这两个设置只在本机生效，不参与账号同步；单独提交也免得跟别的分组互相覆盖。
/// 间隔只接受 1–168 的整数小时，越界直接报错、不写盘。
#[tauri::command]
pub async fn set_update_settings(
    state: tauri::State<'_, AppState>,
    auto_check_update: bool,
    interval_hours: u32,
) -> Result<AppSettingsDto, CommandError> {
    if !(UPDATE_CHECK_INTERVAL_MIN_HOURS..=UPDATE_CHECK_INTERVAL_MAX_HOURS).contains(&interval_hours) {
        return Err(CommandError::input(format!(
            "检测间隔要填 {UPDATE_CHECK_INTERVAL_MIN_HOURS} 到 {UPDATE_CHECK_INTERVAL_MAX_HOURS} 小时"
        )));
    }
    let mut settings = state.settings_snapshot();
    settings.auto_check_update = auto_check_update;
    settings.update_check_interval_hours = interval_hours;
    state
        .save_settings(settings)
        .map_err(|error| CommandError::new(format!("保存设置失败：{error}")))?;
    Ok(build_settings_dto(state.inner()))
}

/// 保存「服务器不支持推送时的拉信间隔」。
///
/// 只动这一个字段；写盘成功后立刻写进同步引擎的共享句柄，正在等待的轮询会被叫醒。
#[tauri::command]
pub async fn set_sync_poll_settings(
    state: tauri::State<'_, AppState>,
    seconds: u32,
) -> Result<AppSettingsDto, CommandError> {
    if !(SYNC_POLL_INTERVAL_MIN_SECONDS..=SYNC_POLL_INTERVAL_MAX_SECONDS).contains(&seconds) {
        return Err(CommandError::input(format!(
            "拉信间隔要填 {SYNC_POLL_INTERVAL_MIN_SECONDS} 到 {SYNC_POLL_INTERVAL_MAX_SECONDS} 秒"
        )));
    }
    let mut settings = state.settings_snapshot();
    settings.sync_poll_interval_seconds = seconds;
    state
        .save_settings(settings)
        .map_err(|error| CommandError::new(format!("保存设置失败：{error}")))?;
    let engine = state.engine().await;
    engine.set_sync_poll_interval_seconds(u64::from(seconds));
    Ok(build_settings_dto(state.inner()))
}
/// 重启应用：迁移完成后由界面明确选择要不要清理旧目录。
///
/// 待清理路径只从后端内存里取，界面只能传“清不清”，不能传路径。
#[tauri::command]
pub async fn restart_app(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    cleanup: bool,
) -> Result<(), CommandError> {
    if cleanup {
        let Some(pending_dir) = state.pending_cleanup_dir() else {
            return Err(CommandError::new("没有找到待清理的旧数据目录，请重新选择目录"));
        };
        let mut settings = state.settings_snapshot();
        settings.pending_cleanup_dir = Some(pending_dir);
        state
            .save_settings(settings)
            .map_err(|error| CommandError::new(format!("保存待清理目录失败：{error}")))?;
    } else {
        let mut settings = state.settings_snapshot();
        settings.pending_cleanup_dir = None;
        state
            .save_settings(settings)
            .map_err(|error| CommandError::new(format!("清掉待清理记录失败：{error}")))?;
        state.clear_pending_cleanup_dir();
    }
    app.restart()
}

fn open_directory(path: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer").arg(path).spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(path).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open").arg(path).spawn()?;
    }
    Ok(())
}

/// 外部大附件下载结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalDownloadDto {
    /// 本地绝对路径。
    pub path: String,
    /// 文件名。
    pub filename: String,
    /// 字节数。
    pub size: u64,
}

/// 下载正文里的外部大附件（网易超大附件）。
///
/// 链接直接来自正文，所以后端会再校验一次域名；过期这种状态由网易接口给出，
/// 这里原样翻成中文交给界面显示。
#[tauri::command]
pub async fn download_external_attachment(
    state: tauri::State<'_, AppState>,
    url: String,
) -> Result<ExternalDownloadDto, CommandError> {
    let engine = state.engine().await;
    let saved = engine.download_external_attachment(url.trim()).await?;
    Ok(ExternalDownloadDto {
        path: saved.path,
        filename: saved.filename,
        size: saved.size,
    })
}

/// 用系统默认程序打开一个已经下载好的附件。
///
/// 路径由后端校验：只接受下载目录里真实存在的文件，界面指定不了任意路径。
#[tauri::command]
pub async fn open_downloaded_file(
    state: tauri::State<'_, AppState>,
    path: String,
) -> Result<(), CommandError> {
    let engine = state.engine().await;
    let target = engine.resolve_download_path(path.trim())?;
    open_with_default(&target).map_err(|error| CommandError::new(format!("打开文件失败：{error}")))?;
    Ok(())
}

/// 打开附件所在的目录，并尽量把文件本身选中。
#[tauri::command]
pub async fn open_downloaded_file_dir(
    state: tauri::State<'_, AppState>,
    path: String,
) -> Result<(), CommandError> {
    let engine = state.engine().await;
    let target = engine.resolve_download_path(path.trim())?;
    reveal_file(&target).map_err(|error| CommandError::new(format!("打开所在位置失败：{error}")))?;
    Ok(())
}

fn open_with_default(path: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "windows")]
    {
        // 交给系统外壳，不经过 cmd，路径不会被当成命令解析。
        std::process::Command::new("explorer").arg(path).spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(path).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open").arg(path).spawn()?;
    }
    Ok(())
}

fn reveal_file(path: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "windows")]
    {
        // explorer 只吃 `/select,<路径>` 这一整条参数，而且路径里的逗号会被它当分隔符。
        // 含逗号时加引号，否则"在文件夹中显示"会跑到别的地方去。
        let target = path.display().to_string();
        let argument = if target.contains(',') {
            format!("/select,\"{target}\"")
        } else {
            format!("/select,{target}")
        };
        std::process::Command::new("explorer").arg(argument).spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg("-R").arg(path).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir = path.parent().unwrap_or(path);
        std::process::Command::new("xdg-open").arg(dir).spawn()?;
    }
    Ok(())
}

/// 组装返回给界面的设置快照。
///
/// 界面上的路径统一去掉 Windows 规范化前缀 `\\?\`，避免用户看到莫名符号。
/// 把外壳设置里会参与同步的界面开关摘出来，交给 mail-core 的 `setting` 表。
fn synced_toggles(settings: &AppSettings) -> mail_core::SyncedToggles {
    mail_core::SyncedToggles {
        notify_new_mail: settings.notify_new_mail,
        notify_ai_enabled: settings.notify_ai_enabled,
        notify_new_mail_when: Some(settings.notify_new_mail_when),
        block_remote_images_by_default: settings.block_remote_images_by_default,
        minimize_to_tray_on_close: settings.minimize_to_tray_on_close,
        start_minimized_to_tray: settings.start_minimized_to_tray,
    }
}

/// 保存设置后把界面开关同步进 mail-core；有变化就顺手打上待同步标记。
async fn bridge_synced_toggles(state: &AppState, settings: &AppSettings) {
    let engine = state.engine().await;
    match engine.store_synced_toggles(&synced_toggles(settings)) {
        Ok(true) => engine.mark_settings_changed(),
        Ok(false) => {}
        Err(error) => tracing::warn!(error = %error, "写入待同步的界面开关失败"),
    }
}

fn build_settings_dto(state: &AppState) -> AppSettingsDto {
    let settings = state.settings_snapshot();
    let default_dir = state.default_data_dir();
    let active_attachment_bytes = storage_dir::directory_size_bytes(Path::new(state.active_attachment_dir()))
        .map(Some)
        .unwrap_or_else(|error| {
            tracing::warn!(error = %error, "统计附件目录占用失败");
            None
        });
    AppSettingsDto {
        data_dir: path_text(settings.data_dir.as_deref()),
        attachment_dir: path_text(settings.attachment_dir.as_deref()),
        notify_new_mail: settings.notify_new_mail,
        notify_ai_enabled: settings.notify_ai_enabled,
        notify_new_mail_when: settings.notify_new_mail_when,
        block_remote_images_by_default: settings.block_remote_images_by_default,
        minimize_to_tray_on_close: settings.minimize_to_tray_on_close,
        start_minimized_to_tray: settings.start_minimized_to_tray,
        auto_check_update: settings.auto_check_update,
        update_check_interval_hours: settings.update_check_interval_hours,
        sync_poll_interval_seconds: settings.sync_poll_interval_seconds,
        classify_enabled: settings.classify_enabled,
        classify_confidence_percent: settings.normalized_classify_confidence_percent(),
        classify_skip_manual_confirm: settings.classify_skip_manual_confirm,
        default_data_dir: strip_verbatim_prefix(&default_dir.to_string_lossy()),
        default_attachment_dir: strip_verbatim_prefix(
            &settings.effective_attachment_dir(default_dir).to_string_lossy(),
        ),
        active_data_dir: strip_verbatim_prefix(state.active_data_dir()),
        active_attachment_dir: strip_verbatim_prefix(state.active_attachment_dir()),
        active_attachment_bytes,
        first_run: state.first_run(),
    }
}

/// `Option<&Path>` 转成界面用的字符串：没有就是空串；顺带去掉 `\\?\` 前缀。
fn path_text(path: Option<&Path>) -> String {
    path.map(|value| strip_verbatim_prefix(&value.to_string_lossy()))
        .unwrap_or_default()
}

/// 去掉 Windows 规范化路径前缀，让界面显示成普通路径。
///
/// - `\\?\C:\dir` 还原成 `C:\dir`；
/// - `\\?\UNC\server\share` 还原成 `\\server\share`；
/// - 其它路径原样返回。
fn strip_verbatim_prefix(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        path.to_string()
    }
}

// ============================ 外观命令 ============================

/// 页面缩放的允许范围；界面只给 80%–150%，这里留一点余量防越界值。
pub(crate) const UI_ZOOM_MIN: f64 = 0.5;
pub(crate) const UI_ZOOM_MAX: f64 = 3.0;

/// 把缩放比例夹进允许范围；非法值（NaN / 无穷）退回 100%。
pub(crate) fn clamp_ui_zoom(scale: f64) -> f64 {
    if !scale.is_finite() {
        return 1.0;
    }
    scale.clamp(UI_ZOOM_MIN, UI_ZOOM_MAX)
}

/// 页面缩放：把主窗口的网页整体放大或缩小；只动 WebView 显示，不碰任何数据。
#[tauri::command]
pub fn set_ui_zoom(app: tauri::AppHandle, scale: f64) -> Result<(), CommandError> {
    let scale = clamp_ui_zoom(scale);
    if let Some(window) = app.get_webview_window("main") {
        window
            .set_zoom(scale)
            .map_err(|error| CommandError::new(format!("设置页面缩放失败：{error}")))?;
    }
    Ok(())
}

// ============================ 账号命令 ============================

/// 列出全部账号（不联网）。
#[tauri::command]
pub async fn list_accounts(state: tauri::State<'_, AppState>) -> Result<Vec<AccountDto>, CommandError> {
    let engine = state.engine().await;
    let accounts = engine.list_accounts()?;
    Ok(accounts.iter().map(AccountDto::from_domain).collect())
}

/// 用一份尚未保存的草稿做连接自检；不写库、不写保险箱。
#[tauri::command]
pub async fn test_account_connection(
    state: tauri::State<'_, AppState>,
    draft: AccountDraftDto,
    secret: String,
) -> Result<ConnectionReportDto, CommandError> {
    let draft = draft.to_domain()?;
    let engine = state.engine().await;
    let report = engine
        .test_account_connection(&draft, &Secret::new(secret))
        .await?;
    Ok(ConnectionReportDto::from_report(&report))
}

/// 账号保存后立刻起同步；已在跑或账号停用时不重复处理。
fn ensure_sync_started(engine: &MailEngine, account: &Account) {
    if !account.enabled {
        return;
    }
    match engine.start_sync(Some(account.id.0)) {
        Ok(started) if started > 0 => tracing::info!(account_id = account.id.0, "账号已自动开始同步"),
        Ok(_) => {}
        Err(error) => {
            tracing::warn!(account_id = account.id.0, error = %error, "账号自动同步启动失败");
        }
    }
}

/// 新建账号：引擎会先连接自检，通过后才落库；保存成功后立即开始收邮件。
#[tauri::command]
pub async fn create_account(
    state: tauri::State<'_, AppState>,
    draft: AccountDraftDto,
    secret: String,
) -> Result<AccountDto, CommandError> {
    let draft = draft.to_domain()?;
    let engine = state.engine().await;
    let account = engine.create_account(&draft, &Secret::new(secret)).await?;
    ensure_sync_started(&engine, &account);
    Ok(AccountDto::from_domain(&account))
}

/// 修改账号；`secret` 省略或留空表示沿用已保存的授权码。
#[tauri::command]
pub async fn update_account(
    state: tauri::State<'_, AppState>,
    id: i64,
    draft: AccountDraftDto,
    secret: Option<String>,
) -> Result<AccountDto, CommandError> {
    let draft = draft.to_domain()?;
    let secret = secret.map(Secret::new);
    let engine = state.engine().await;
    let account = engine
        .update_account(mail_domain::AccountId(id), &draft, secret.as_ref())
        .await?;
    Ok(AccountDto::from_domain(&account))
}

/// 删除账号；凭据一并从系统凭据管理器删除。
#[tauri::command]
pub async fn delete_account(state: tauri::State<'_, AppState>, id: i64) -> Result<(), CommandError> {
    let engine = state.engine().await;
    engine.delete_account(mail_domain::AccountId(id))?;
    Ok(())
}

/// 对已保存的账号再做一次自检，授权码从系统凭据管理器取。
#[tauri::command]
pub async fn test_saved_account(
    state: tauri::State<'_, AppState>,
    id: i64,
) -> Result<ConnectionReportDto, CommandError> {
    let engine = state.engine().await;
    let report = engine.test_saved_account(mail_domain::AccountId(id)).await?;
    Ok(ConnectionReportDto::from_report(&report))
}

/// 一次待完成的 OAuth2 授权的发起信息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthAuthorizationDto {
    /// 已经在系统浏览器里打开的授权页地址；打不开时可手工复制。
    pub authorize_url: String,
    /// 本次授权的校验串；收口与取消都要带上它。
    pub state: String,
    /// 本机回调地址。
    pub redirect_uri: String,
}

/// 授权完成后的账号与自检结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthOutcomeDto {
    /// 落库后的账号。
    pub account: AccountDto,
    /// 连接自检结果。
    pub report: ConnectionReportDto,
}

/// OAuth2 账号当前的授权状态。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthStatusDto {
    /// 保险箱里有没有可用的访问令牌。
    pub authorized: bool,
    /// 到期时间（Unix 秒）；服务器没给就是 `None`。
    pub expires_at: Option<i64>,
    /// 申请的权限范围。
    pub scope: Option<String>,
    /// 有没有刷新令牌。
    pub has_refresh_token: bool,
}

/// 发起 OAuth2 浏览器授权，并直接用系统浏览器打开授权页。
#[tauri::command]
pub async fn begin_oauth_authorize(
    state: tauri::State<'_, AppState>,
    draft: AccountDraftDto,
    account_id: Option<i64>,
    client_secret: Option<String>,
) -> Result<OAuthAuthorizationDto, CommandError> {
    let draft = draft.to_domain()?;
    let client_secret = client_secret.map(Secret::new);
    let authorization = {
        let engine = state.engine().await;
        engine
            .begin_oauth_authorize_with_secret(&draft, account_id.map(AccountId), client_secret.as_ref())
            .await?
    };
    if let Err(error) = open_in_browser(&authorization.authorize_url) {
        // 打不开浏览器不算失败：界面会把地址显示出来让用户手工复制。
        tracing::warn!(error = %error, "打开系统浏览器失败，请手工复制授权地址");
    }
    Ok(OAuthAuthorizationDto {
        authorize_url: authorization.authorize_url,
        state: authorization.state,
        redirect_uri: authorization.redirect_uri,
    })
}

/// 收口一次授权：等回调、换令牌、自检、落库。
#[tauri::command]
pub async fn complete_oauth_authorize(
    state: tauri::State<'_, AppState>,
    state_key: String,
) -> Result<OAuthOutcomeDto, CommandError> {
    let engine = state.engine().await;
    let outcome = engine.complete_oauth_authorize(&state_key).await?;
    ensure_sync_started(&engine, &outcome.account);
    Ok(OAuthOutcomeDto {
        account: AccountDto::from_domain(&outcome.account),
        report: ConnectionReportDto::from_report(&outcome.report),
    })
}

/// 取消一次还没收口的授权；返回是否真的取消掉了。
#[tauri::command]
pub async fn cancel_oauth_authorize(
    state: tauri::State<'_, AppState>,
    state_key: String,
) -> Result<bool, CommandError> {
    let engine = state.engine().await;
    Ok(engine.cancel_oauth_authorize(&state_key))
}

/// 查一个账号的 OAuth2 授权状态。
#[tauri::command]
pub async fn oauth_status(
    state: tauri::State<'_, AppState>,
    id: i64,
) -> Result<OAuthStatusDto, CommandError> {
    let engine = state.engine().await;
    let status = engine.oauth_status(AccountId(id))?;
    Ok(OAuthStatusDto {
        authorized: status.authorized,
        expires_at: status.expires_at,
        scope: status.scope,
        has_refresh_token: status.has_refresh_token,
    })
}

/// 用系统默认浏览器打开一个地址。
///
/// 不经过 shell：地址作为参数直接交给系统打开器，避免被当成命令解析。
#[cfg(target_os = "windows")]
pub(crate) fn open_in_browser(url: &str) -> std::io::Result<()> {
    std::process::Command::new("rundll32.exe")
        .arg("url.dll,FileProtocolHandler")
        .arg(url)
        .spawn()
        .map(|_| ())
}

/// 用系统默认浏览器打开一个地址（macOS）。
#[cfg(target_os = "macos")]
pub(crate) fn open_in_browser(url: &str) -> std::io::Result<()> {
    std::process::Command::new("open").arg(url).spawn().map(|_| ())
}

/// 用系统默认浏览器打开一个地址（Linux 等）。
#[cfg(all(unix, not(target_os = "macos")))]
pub(crate) fn open_in_browser(url: &str) -> std::io::Result<()> {
    std::process::Command::new("xdg-open")
        .arg(url)
        .spawn()
        .map(|_| ())
}

/// 用系统默认浏览器打开正文里的一个外部链接。
///
/// 正文是不可信内容，所以这里只放行绝对的 `http` / `https` / `mailto`：
/// `file:`、`javascript:` 和第三方自定义协议都可能被系统协议处理器拿去干别的，
/// 一律拒绝。`open_in_browser` 走的是系统打开器、不经过 shell，
/// 地址只当参数，不会被当成命令解析。
#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), CommandError> {
    let target = url.trim();
    if !is_external_link(target) {
        return Err(CommandError::new("这个链接的地址不支持打开".to_string()));
    }
    open_in_browser(target).map_err(|error| CommandError::new(format!("打开链接失败：{error}")))?;
    Ok(())
}

/// 只认绝对 `http` / `https` / `mailto` 链接，大小写不敏感。
pub(crate) fn is_external_link(url: &str) -> bool {
    let lowered = url.to_ascii_lowercase();
    ["http://", "https://", "mailto:"]
        .iter()
        .any(|prefix| lowered.len() > prefix.len() && lowered.starts_with(prefix))
}

// ============================ 代理命令 ============================

/// 列出全部代理（不含密码）。
#[tauri::command]
pub async fn list_proxies(state: tauri::State<'_, AppState>) -> Result<Vec<ProxyDto>, CommandError> {
    let engine = state.engine().await;
    let proxies = engine.list_proxies()?;
    Ok(proxies
        .iter()
        .map(|stored| ProxyDto::from_parts(&stored.config, stored.password_key.is_some()))
        .collect())
}

/// 新建或修改代理。
///
/// `password` 的语义：省略表示保持原密码；空串表示清空密码；非空表示换新密码。
#[tauri::command]
pub async fn save_proxy(
    state: tauri::State<'_, AppState>,
    config: ProxyConfigDto,
    password: Option<String>,
) -> Result<ProxyDto, CommandError> {
    let config = config.to_domain();
    let password = password.map(Secret::new);
    let engine = state.engine().await;
    let stored = engine.save_proxy(&config, password.as_ref())?;
    Ok(ProxyDto::from_parts(
        &stored.config,
        stored.password_key.is_some(),
    ))
}

/// 删除代理；引用它的账号会自动改回「跟随全局」。
#[tauri::command]
pub async fn delete_proxy(state: tauri::State<'_, AppState>, id: i64) -> Result<(), CommandError> {
    let engine = state.engine().await;
    engine.delete_proxy(ProxyId(id))?;
    Ok(())
}

/// 读取全局代理策略。
#[tauri::command]
pub async fn get_proxy_settings(state: tauri::State<'_, AppState>) -> Result<GlobalProxyDto, CommandError> {
    let engine = state.engine().await;
    let mode = engine.global_proxy_mode()?;
    Ok(GlobalProxyDto::from_domain(mode))
}

/// 保存全局代理策略。
#[tauri::command]
pub async fn set_proxy_settings(
    state: tauri::State<'_, AppState>,
    mode: GlobalProxyDto,
) -> Result<GlobalProxyDto, CommandError> {
    let mode = mode.to_domain()?;
    let engine = state.engine().await;
    engine.set_global_proxy_mode(mode)?;
    Ok(GlobalProxyDto::from_domain(engine.global_proxy_mode()?))
}

/// 测试一个代理能不能真的访问到目标网站，返回往返耗时（毫秒）。
///
/// 目标端口是 80 或 443 时会真发一次 HTTP 请求、等网站回话，数字才有意义。
/// `target` 省略或为空时用默认目标 `www.google.com:443`。
#[tauri::command]
pub async fn test_proxy(
    state: tauri::State<'_, AppState>,
    id: i64,
    target: Option<String>,
) -> Result<u64, CommandError> {
    let target = parse_target(target)?;
    let engine = state.engine().await;
    Ok(engine.test_proxy(ProxyId(id), Some(target)).await?)
}

/// 解析「主机:端口」形式的测试目标；空值回退到默认目标。
fn parse_target(target: Option<String>) -> Result<(String, u16), CommandError> {
    let Some(raw) = target else {
        return Ok(("www.google.com".to_string(), 443));
    };
    let value = raw.trim();
    if value.is_empty() {
        return Ok(("www.google.com".to_string(), 443));
    }
    let (host, port) = value
        .rsplit_once(':')
        .ok_or_else(|| CommandError::input("测试目标要写成「主机:端口」，例如 www.google.com:443"))?;
    let host = host.trim();
    if host.is_empty() {
        return Err(CommandError::input("测试目标的主机名不能为空"));
    }
    let port: u16 = port
        .trim()
        .parse()
        .map_err(|_| CommandError::input("测试目标的端口要在 1 到 65535 之间"))?;
    Ok((host.to_string(), port))
}

// ============================ 同步命令 ============================

/// 一个账号的同步状态；字段名与前端 TypeScript 类型保持一致。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatusDto {
    /// 账号编号。
    pub account_id: i64,
    /// 邮箱地址。
    pub email: String,
    /// 状态标识（idle / connecting / syncing / backfilling / idle_waiting / error / needs_reauth / stopped）。
    pub state: String,
    /// 状态的中文名。
    pub state_label: String,
    /// 已处理条数。
    pub progress: i64,
    /// 本轮总条数；未知时为 0。
    pub total: i64,
    /// 给用户看的一句话说明。
    pub message: String,
    /// 是否需要用户重新填写授权码。
    pub needs_reauth: bool,
    /// 状态更新时间（UTC ISO-8601）。
    pub updated_at: String,
}

impl SyncStatusDto {
    /// 由引擎的状态快照转换。
    fn from_status(status: &mail_core::AccountSyncStatus) -> Self {
        Self {
            account_id: status.account_id,
            email: status.email.clone(),
            state: status.state.as_str().to_string(),
            state_label: status.state.label().to_string(),
            progress: status.progress,
            total: status.total,
            message: status.message.clone(),
            needs_reauth: status.needs_reauth,
            updated_at: status.updated_at.clone(),
        }
    }
}

/// 读取各账号的同步状态（只读内存快照，不联网）。
#[tauri::command]
pub async fn sync_status(state: tauri::State<'_, AppState>) -> Result<Vec<SyncStatusDto>, CommandError> {
    let engine = state.engine().await;
    Ok(engine
        .sync_statuses()
        .iter()
        .map(SyncStatusDto::from_status)
        .collect())
}

/// 启动同步：传入账号编号就只起这一个，省略就起全部启用账号。
#[tauri::command]
pub async fn start_sync(
    state: tauri::State<'_, AppState>,
    account_id: Option<i64>,
) -> Result<usize, CommandError> {
    let engine = state.engine().await;
    Ok(engine.start_sync(account_id)?)
}

/// 停止同步：传入账号编号就只停这一个，省略就全停。
#[tauri::command]
pub async fn stop_sync(
    state: tauri::State<'_, AppState>,
    account_id: Option<i64>,
) -> Result<(), CommandError> {
    // 只借引擎锁取出同步句柄，取到就放锁。
    // 等线程退出（最长一次 IDLE 收尾可达 4 分钟）期间不能再攥着引擎，
    // 否则收件箱列表、读信、同步状态轮询都会一起卡成「正在加载」。
    let sync = {
        let engine = state.engine().await;
        engine.sync_handle()
    };
    sync.stop(account_id).await;
    Ok(())
}

// ============================ 统一收件箱命令（Wave 3） ============================

/// 收件箱默认每页条数。
const INBOX_DEFAULT_LIMIT: i64 = 200;
/// 收件箱每页条数上限（列表与线程展开共用）。
const INBOX_MAX_LIMIT: i64 = 500;
/// 允许前端指定的文件夹类型，取值与 folder 表的 kind 一致。
const INBOX_FOLDER_KINDS: [&str; 6] = ["inbox", "draft", "sent", "trash", "junk", "custom"];

/// 统一收件箱查询条件（前端传入，全部字段可选）。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InboxQueryDto {
    /// 只看某个账号；省略表示全部账号。
    pub account_id: Option<i64>,
    /// 只看某个文件夹；省略表示各账号的收件箱。
    pub folder_id: Option<i64>,
    /// 只看未读。
    pub unread_only: bool,
    /// 只看标红旗的邮件（左侧「红旗邮件」入口用）。
    pub flagged_only: bool,
    /// 只看某一类文件夹（「所有草稿」「所有已发送」用）；省略按默认范围。
    pub folder_kind: Option<String>,
    /// 跳过条数。
    pub offset: i64,
    /// 最多返回条数；省略用默认值。
    pub limit: Option<i64>,
}

impl InboxQueryDto {
    /// 转成存储层查询；顺带把条数与偏移量夹在合法范围。
    fn to_query(&self) -> Result<InboxQuery, CommandError> {
        if self.offset < 0 {
            return Err(CommandError::input("分页偏移量不能是负数"));
        }
        let limit = self.limit.unwrap_or(INBOX_DEFAULT_LIMIT);
        if limit <= 0 {
            return Err(CommandError::input("每页条数要大于 0"));
        }
        if limit > INBOX_MAX_LIMIT {
            return Err(CommandError::input(format!("每页最多 {INBOX_MAX_LIMIT} 条")));
        }
        let folder_kind = match self.folder_kind.as_deref() {
            None => None,
            Some(value) => {
                let normalized = value.trim().to_ascii_lowercase();
                if !INBOX_FOLDER_KINDS.contains(&normalized.as_str()) {
                    return Err(CommandError::input(
                        "文件夹类型只能是 inbox、draft、sent、trash、junk 或 custom",
                    ));
                }
                Some(normalized)
            }
        };
        Ok(InboxQuery {
            account_id: self.account_id,
            folder_id: self.folder_id,
            unread_only: self.unread_only,
            flagged_only: self.flagged_only,
            folder_kind,
            offset: self.offset,
            limit,
        })
    }
}

/// 一个账号的收件箱汇总。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountInboxDto {
    /// 账号编号。
    pub account_id: i64,
    /// 邮箱地址。
    pub email: String,
    /// 显示名。
    pub display_name: String,
    /// 色标。
    pub color: String,
    /// 是否启用。
    pub enabled: bool,
    /// 收件箱邮件总数。
    pub message_count: i64,
    /// 收件箱未读数。
    pub unread_count: i64,
}

impl AccountInboxDto {
    fn from_summary(summary: &AccountInboxSummary) -> Self {
        Self {
            account_id: summary.account_id,
            email: summary.email.clone(),
            display_name: summary.display_name.clone(),
            color: summary.color.clone(),
            enabled: summary.enabled,
            message_count: summary.message_count,
            unread_count: summary.unread_count,
        }
    }
}

/// 收件箱总览：各账号汇总 + 未读与邮件合计。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxSummaryDto {
    /// 每个账号的汇总（含未启用账号）。
    pub accounts: Vec<AccountInboxDto>,
    /// 所有账号的未读合计。
    pub total_unread: i64,
    /// 所有账号的邮件合计。
    pub total_messages: i64,
}

/// 收件箱里的一封邮件。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxMessageDto {
    /// 邮件编号。
    pub id: i64,
    /// 所属账号。
    pub account_id: i64,
    /// 所属文件夹。
    pub folder_id: i64,
    /// 服务器 UID。
    pub uid: u32,
    /// 会话键。
    pub thread_key: String,
    /// 主题。
    pub subject: String,
    /// 发件人显示名。
    pub from_name: String,
    /// 发件人邮箱。
    pub from_addr: String,
    /// 日期（UTC）。
    pub date_utc: String,
    /// 大小（字节）。
    pub size: u32,
    /// 是否含附件。
    pub has_attachments: bool,
    /// 是否已读。
    pub is_read: bool,
    /// 是否星标。
    pub is_flagged: bool,
    /// 摘要。
    pub snippet: String,
    /// 账号邮箱。
    pub account_email: String,
    /// 账号显示名。
    pub account_name: String,
    /// 账号色标。
    pub account_color: String,
    /// 文件夹路径。
    pub folder_path: String,
    /// 一封邮件在各标签组里的结果，按组的显示顺序升序；没有结果就是空数组。
    pub group_results: Vec<GroupResultDto>,
}

impl InboxMessageDto {
    fn from_message(message: &InboxMessage) -> Self {
        Self {
            id: message.id,
            account_id: message.account_id,
            folder_id: message.folder_id,
            uid: message.uid,
            thread_key: message.thread_key.clone(),
            // 兜底解码：老版本存库时没解编码字，读出来再解一次，保证历史邮件
            // 也能正常显示；对普通文字是幂等的。
            subject: decode_encoded_words(&message.subject),
            from_name: decode_encoded_words(&message.from_name),
            from_addr: message.from_addr.clone(),
            date_utc: message.date_utc.clone(),
            size: message.size,
            has_attachments: message.has_attachments,
            is_read: message.is_read,
            is_flagged: message.is_flagged,
            snippet: message.snippet.clone(),
            account_email: message.account_email.clone(),
            account_name: message.account_display_name.clone(),
            account_color: message.account_color.clone(),
            folder_path: message.folder_path.clone(),
            group_results: message
                .group_results
                .iter()
                .map(GroupResultDto::from_result)
                .collect(),
        }
    }
}

/// 折叠后的一条会话线程。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxThreadDto {
    /// 所属账号。
    pub account_id: i64,
    /// 会话键。
    pub thread_key: String,
    /// 线程里的邮件条数。
    pub message_count: i64,
    /// 线程里的未读条数。
    pub unread_count: i64,
    /// 最新一封。
    pub latest: InboxMessageDto,
}

impl InboxThreadDto {
    fn from_thread(thread: &InboxThread) -> Self {
        Self {
            account_id: thread.account_id,
            thread_key: thread.thread_key.clone(),
            message_count: thread.message_count,
            unread_count: thread.unread_count,
            latest: InboxMessageDto::from_message(&thread.latest),
        }
    }
}

/// 一页邮件（含总数）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxMessagePageDto {
    /// 本页邮件。
    pub items: Vec<InboxMessageDto>,
    /// 符合条件的总条数。
    pub total: i64,
    /// 本页跳过的条数。
    pub offset: i64,
    /// 本页最大条数。
    pub limit: i64,
}

/// 一页线程（含总数）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxThreadPageDto {
    /// 本页线程。
    pub items: Vec<InboxThreadDto>,
    /// 符合条件的总行数。
    pub total: i64,
    /// 本页跳过的条数。
    pub offset: i64,
    /// 本页最大条数。
    pub limit: i64,
}

/// 一个账号下的文件夹（带本地邮件条数）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxFolderDto {
    /// 所属账号。
    pub account_id: i64,
    /// 文件夹编号。
    pub folder_id: i64,
    /// 服务器上的完整路径。
    pub full_path: String,
    /// 归类结果。
    pub kind: String,
    /// 本地邮件条数。
    pub message_count: i64,
    /// 本地未读条数。
    pub unread_count: i64,
    /// 层级分隔符；服务器不支持层级时为空串。
    pub delimiter: String,
    /// 能不能重命名或删除。
    pub changeable: bool,
    /// 能不能新建子文件夹。
    pub allows_children: bool,
    /// 服务商有没有明确拒绝过在这里建子文件夹。界面据此给置灰说明。
    pub child_create_blocked: bool,
}

impl InboxFolderDto {
    fn from_folder(folder: &InboxFolder) -> Self {
        Self {
            account_id: folder.account_id,
            folder_id: folder.folder_id,
            full_path: folder.full_path.clone(),
            kind: folder.kind.clone(),
            message_count: folder.message_count,
            unread_count: folder.unread_count,
            delimiter: folder.delimiter.clone(),
            changeable: folder.changeable,
            allows_children: folder.allows_children,
            child_create_blocked: folder.child_create_blocked,
        }
    }
}

/// 列出全部账号的文件夹（带本地条数，供左侧文件夹树）。
#[tauri::command]
pub async fn list_inbox_folders(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<InboxFolderDto>, CommandError> {
    let engine = state.engine().await;
    let folders = engine.inbox_folders()?;
    Ok(folders.iter().map(InboxFolderDto::from_folder).collect())
}
/// 在一个账号下新建文件夹；`parent_folder_id` 为空表示建在根下。
#[tauri::command]
pub async fn create_mail_folder(
    state: tauri::State<'_, AppState>,
    account_id: i64,
    parent_folder_id: Option<i64>,
    name: String,
) -> Result<(), CommandError> {
    if account_id <= 0 {
        return Err(CommandError::input("账号编号不合法"));
    }
    let engine = state.engine().await;
    engine.create_folder(account_id, parent_folder_id, &name).await?;
    Ok(())
}

/// 重命名一个文件夹。
#[tauri::command]
pub async fn rename_mail_folder(
    state: tauri::State<'_, AppState>,
    folder_id: i64,
    new_name: String,
) -> Result<(), CommandError> {
    if folder_id <= 0 {
        return Err(CommandError::input("文件夹编号不合法"));
    }
    let engine = state.engine().await;
    engine.rename_folder(folder_id, &new_name).await?;
    Ok(())
}

/// 删除一个空文件夹。
#[tauri::command]
pub async fn delete_mail_folder(
    state: tauri::State<'_, AppState>,
    folder_id: i64,
) -> Result<(), CommandError> {
    if folder_id <= 0 {
        return Err(CommandError::input("文件夹编号不合法"));
    }
    let engine = state.engine().await;
    engine.delete_folder(folder_id).await?;
    Ok(())
}

/// 删除一封邮件前的预览结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteMessagePreviewDto {
    /// 移到「已删除」时的目标文件夹名；彻底删除时为 None。
    pub target_folder: Option<String>,
    /// 是否会被彻底删除。
    pub permanent: bool,
}

/// 看看删除这封邮件会走哪条路：移到已删除，还是彻底删除。
#[tauri::command]
pub async fn preview_delete_message(
    state: tauri::State<'_, AppState>,
    message_id: i64,
) -> Result<DeleteMessagePreviewDto, CommandError> {
    if message_id <= 0 {
        return Err(CommandError::input("邮件编号不合法"));
    }
    let engine = state.engine().await;
    let preview = engine.preview_delete_message(message_id)?;
    Ok(DeleteMessagePreviewDto {
        target_folder: preview.target_folder,
        permanent: preview.permanent,
    })
}

/// 删除一封邮件并同步到服务商。
#[tauri::command]
pub async fn delete_message(
    state: tauri::State<'_, AppState>,
    message_id: i64,
    permanent: bool,
) -> Result<(), CommandError> {
    if message_id <= 0 {
        return Err(CommandError::input("邮件编号不合法"));
    }
    let engine = state.engine().await;
    engine.delete_message(message_id, permanent).await?;
    Ok(())
}

/// 收件箱总览：各账号未读与邮件合计。
#[tauri::command]
pub async fn inbox_summary(state: tauri::State<'_, AppState>) -> Result<InboxSummaryDto, CommandError> {
    let engine = state.engine().await;
    let accounts = engine.inbox_account_summary()?;
    let total_unread = accounts.iter().map(|s| s.unread_count).sum();
    let total_messages = accounts.iter().map(|s| s.message_count).sum();
    Ok(InboxSummaryDto {
        accounts: accounts.iter().map(AccountInboxDto::from_summary).collect(),
        total_unread,
        total_messages,
    })
}

/// 平铺模式：一页邮件（每封一行，时间倒序）。
#[tauri::command]
pub async fn list_inbox_messages(
    state: tauri::State<'_, AppState>,
    query: Option<InboxQueryDto>,
) -> Result<InboxMessagePageDto, CommandError> {
    let query = query.unwrap_or_default().to_query()?;
    let engine = state.engine().await;
    let page = engine.inbox_messages(&query)?;
    Ok(InboxMessagePageDto {
        items: page.items.iter().map(InboxMessageDto::from_message).collect(),
        total: page.total,
        offset: page.offset,
        limit: page.limit,
    })
}

/// 会话模式：一页线程（每个账号的同名主题折叠一行）。
#[tauri::command]
pub async fn list_inbox_threads(
    state: tauri::State<'_, AppState>,
    query: Option<InboxQueryDto>,
) -> Result<InboxThreadPageDto, CommandError> {
    let query = query.unwrap_or_default().to_query()?;
    let engine = state.engine().await;
    let page = engine.inbox_threads(&query)?;
    Ok(InboxThreadPageDto {
        items: page.items.iter().map(InboxThreadDto::from_thread).collect(),
        total: page.total,
        offset: page.offset,
        limit: page.limit,
    })
}

/// 展开一条会话：取该账号该线程的邮件（新的在前）。
#[tauri::command]
pub async fn list_thread_messages(
    state: tauri::State<'_, AppState>,
    account_id: i64,
    thread_key: String,
    limit: Option<i64>,
) -> Result<Vec<InboxMessageDto>, CommandError> {
    if thread_key.trim().is_empty() {
        return Err(CommandError::input("会话键不能为空"));
    }
    let limit = limit.unwrap_or(INBOX_DEFAULT_LIMIT);
    if limit <= 0 {
        return Err(CommandError::input("每页条数要大于 0"));
    }
    if limit > INBOX_MAX_LIMIT {
        return Err(CommandError::input(format!("每页最多 {INBOX_MAX_LIMIT} 条")));
    }
    let engine = state.engine().await;
    let messages = engine.thread_messages(account_id, thread_key.trim(), limit)?;
    Ok(messages.iter().map(InboxMessageDto::from_message).collect())
}

/// 切换一封邮件的已读状态。
///
/// 本地立即生效并维护所在文件夹的未读数。
/// 服务器 Seen 回写依赖现有同步能力，这里先只做本地闭环。
#[tauri::command]
pub async fn set_message_read(
    state: tauri::State<'_, AppState>,
    message_id: i64,
    read: bool,
) -> Result<(), String> {
    if message_id <= 0 {
        return Err("邮件编号不合法".to_string());
    }
    let engine = state.engine().await;
    engine
        .set_message_read(message_id, read)
        .map_err(|err| err.to_string())?;
    Ok(())
}

/// 批量标为已读的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkAllReadDto {
    /// 本次由未读变为已读的邮件数量。
    pub changed: usize,
}

/// 把当前账号或指定文件夹里的未读邮件一次改为已读，只写本机库。
#[tauri::command]
pub async fn mark_all_read(
    state: tauri::State<'_, AppState>,
    account_id: i64,
    folder_id: Option<i64>,
) -> Result<MarkAllReadDto, String> {
    if account_id <= 0 {
        return Err("邮箱编号不合法".to_string());
    }
    if folder_id.is_some_and(|id| id <= 0) {
        return Err("文件夹编号不合法".to_string());
    }
    let engine = state.engine().await;
    let changed = engine
        .mark_all_read(account_id, folder_id)
        .map_err(|err| err.to_string())?;
    Ok(MarkAllReadDto { changed })
}
/// 按编号取一封邮件；通知被点击时用来定位并打开具体邮件。
#[tauri::command]
pub async fn get_inbox_message(
    state: tauri::State<'_, AppState>,
    message_id: i64,
) -> Result<Option<InboxMessageDto>, CommandError> {
    if message_id <= 0 {
        return Err(CommandError::input("邮件编号不合法"));
    }
    let engine = state.engine().await;
    let message = engine.inbox_message(message_id)?;
    Ok(message.as_ref().map(InboxMessageDto::from_message))
}
/// 切换一封邮件的红旗本地状态，然后尝试回写服务器。
///
/// 本地写库先完成并立即返回状态；服务器这次没确认就保留「待同步」，
/// 后台同步会自动重试，界面据此提示用户。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagToggleResult {
    /// 本地状态是否真的变了。
    pub changed: bool,
    /// 服务器是否已确认（本地不再有待同步）。
    pub synced: bool,
}

#[tauri::command]
pub async fn set_message_flagged(
    state: tauri::State<'_, AppState>,
    message_id: i64,
    flagged: bool,
) -> Result<FlagToggleResult, String> {
    if message_id <= 0 {
        return Err("邮件编号不合法".to_string());
    }
    let engine = state.engine().await;
    let changed = engine
        .set_message_flagged(message_id, flagged)
        .map_err(|err| err.to_string())?;
    let synced = match engine.sync_message_flag(message_id).await {
        Ok(synced) => synced,
        Err(error) => {
            tracing::warn!(message_id, %error, "红旗回写失败，已留在待同步队列");
            false
        }
    };
    Ok(FlagToggleResult { changed, synced })
}

// ============================ 读信与附件（Wave 4） ============================

/// 一个附件的元数据与本地保存状态。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentDto {
    /// 附件编号。
    pub id: i64,
    /// 所属邮件。
    pub message_id: i64,
    /// MIME 分片下标。
    pub part_index: u32,
    /// 文件名。
    pub filename: String,
    /// MIME 类型。
    pub mime_type: String,
    /// 字节数。
    pub size: u64,
    /// Content-ID（内嵌图片引用用）。
    pub content_id: Option<String>,
    /// 是否内嵌展示。
    pub is_inline: bool,
    /// 本地保存路径；未下载时为 None。
    pub local_path: Option<String>,
    /// 下载状态：pending / downloading / downloaded / failed。
    pub state: String,
}

impl AttachmentDto {
    fn from_attachment(attachment: &StoredAttachment) -> Self {
        Self {
            id: attachment.id,
            message_id: attachment.message_id,
            part_index: attachment.part_index,
            filename: attachment.filename.clone(),
            mime_type: attachment.mime_type.clone(),
            size: attachment.size,
            content_id: attachment.content_id.clone(),
            is_inline: attachment.is_inline,
            local_path: attachment.local_path.clone(),
            state: attachment.state.as_str().to_string(),
        }
    }
}

/// 正文里一个 cid 引用对应的内嵌图片（只反映本地状态，不联网）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineImageDto {
    /// 规范化后的 Content-ID。
    pub content_id: String,
    /// 对应附件编号；有记录时前端复用既有下载按钮。
    pub attachment_id: Option<i64>,
    /// MIME 类型。
    pub mime_type: String,
    /// 字节数。
    pub size: u64,
    /// available / not-downloaded / too-large / unsupported。
    pub state: String,
    /// 本地可用时的受控 data URL；其余状态为 None。
    pub data_url: Option<String>,
}

/// 读信窗格要展示的一封邮件。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageBodyDto {
    /// 邮件编号。
    pub message_id: i64,
    /// 纯文本正文。
    pub text_plain: Option<String>,
    /// 清洗后的 HTML 正文；只有用户放行本封时才带远程图片地址。
    pub html: Option<String>,
    /// 被拦下的远程图片数量。
    pub blocked_remote_images: usize,
    /// 本次是否放行了远程图片（用户本封放行，或发件人在「记住」名单里）。
    pub remote_images_allowed: bool,
    /// 正文可用的内嵌图片（cid → 本地图片）；没缓存的不含图片字节。
    pub inline_images: Vec<InlineImageDto>,
    /// 附件清单。
    pub attachments: Vec<AttachmentDto>,
}

/// 取一封邮件的正文；本地没有就联网拉一次并落库。
///
/// `allow_remote_images` 是「本封放行」开关：默认关闭，只有用户点过一次才传 true；
/// 放行只影响本次返回的 HTML，库里保存的清洗结果不变。
#[tauri::command]
pub async fn get_message_body(
    state: tauri::State<'_, AppState>,
    message_id: i64,
    allow_remote_images: Option<bool>,
) -> Result<MessageBodyDto, CommandError> {
    if message_id <= 0 {
        return Err(CommandError::input("邮件编号不合法"));
    }
    let engine = state.engine().await;
    let view = engine
        .get_message_body(message_id, allow_remote_images.unwrap_or(false))
        .await?;
    Ok(MessageBodyDto {
        message_id: view.message_id,
        text_plain: view.text_plain,
        html: view.html,
        blocked_remote_images: view.blocked_remote_images,
        remote_images_allowed: view.remote_images_allowed,
        inline_images: view
            .inline_images
            .iter()
            .map(|image| InlineImageDto {
                content_id: image.content_id.clone(),
                attachment_id: image.attachment_id,
                mime_type: image.mime_type.clone(),
                size: image.size,
                state: image.state.as_str().to_string(),
                data_url: image.data_url.clone(),
            })
            .collect(),
        attachments: view
            .attachments
            .iter()
            .map(AttachmentDto::from_attachment)
            .collect(),
    })
}

/// 记住一封邮件的发件人：以后自动放行这个发件人的远程图片。
#[tauri::command]
pub async fn remember_remote_sender(
    state: tauri::State<'_, AppState>,
    message_id: i64,
) -> Result<Vec<String>, CommandError> {
    if message_id <= 0 {
        return Err(CommandError::input("邮件编号不合法"));
    }
    let engine = state.engine().await;
    Ok(engine.remember_remote_sender(message_id)?)
}

/// 当前记住的发件人名单（按字母序）。
#[tauri::command]
pub async fn list_trusted_remote_senders(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<String>, CommandError> {
    let engine = state.engine().await;
    Ok(engine.trusted_remote_senders()?)
}

/// 从名单里移除一个发件人；移除后恢复默认拦截。
#[tauri::command]
pub async fn forget_remote_sender(
    state: tauri::State<'_, AppState>,
    address: String,
) -> Result<Vec<String>, CommandError> {
    let engine = state.engine().await;
    Ok(engine.forget_remote_sender(&address)?)
}

/// 下载一个附件到本地，返回保存路径。
#[tauri::command]
pub async fn download_attachment(
    state: tauri::State<'_, AppState>,
    attachment_id: i64,
) -> Result<String, CommandError> {
    if attachment_id <= 0 {
        return Err(CommandError::input("附件编号不合法"));
    }
    let engine = state.engine().await;
    let path = engine.download_attachment(attachment_id).await?;
    Ok(path)
}

// ============================ 搜索与写信命令（Wave 5） ============================

/// 搜索默认每页条数。
const SEARCH_DEFAULT_LIMIT: i64 = 50;
/// 搜索每页条数上限。
const SEARCH_MAX_LIMIT: i64 = 200;

/// 关键词搜索范围（前端传入）。
#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchScopeDto {
    /// 主题、发件人和正文都搜。
    #[default]
    All,
    /// 只搜主题和发件人。
    Mail,
    /// 只搜正文。
    Content,
}

impl From<SearchScopeDto> for SearchScope {
    fn from(value: SearchScopeDto) -> Self {
        match value {
            SearchScopeDto::All => SearchScope::All,
            SearchScopeDto::Mail => SearchScope::Mail,
            SearchScopeDto::Content => SearchScope::Content,
        }
    }
}

/// 读没读的筛选（前端传入）。
#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReadFilterDto {
    /// 不限。
    #[default]
    Any,
    /// 只看未读。
    Unread,
    /// 只看已读。
    Read,
}

impl From<ReadFilterDto> for ReadFilter {
    fn from(value: ReadFilterDto) -> Self {
        match value {
            ReadFilterDto::Any => ReadFilter::Any,
            ReadFilterDto::Unread => ReadFilter::Unread,
            ReadFilterDto::Read => ReadFilter::Read,
        }
    }
}

/// 附件情况的筛选（前端传入）。
#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AttachmentFilterDto {
    /// 不限。
    #[default]
    Any,
    /// 只看有附件。
    With,
    /// 只看没有附件。
    Without,
}

impl From<AttachmentFilterDto> for AttachmentFilter {
    fn from(value: AttachmentFilterDto) -> Self {
        match value {
            AttachmentFilterDto::Any => AttachmentFilter::Any,
            AttachmentFilterDto::With => AttachmentFilter::With,
            AttachmentFilterDto::Without => AttachmentFilter::Without,
        }
    }
}

/// 搜索条件（前端传入）。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchQueryDto {
    /// 原始查询串，例如 `发票 from:alice has:attachment`。
    pub raw: String,
    /// 只看某个账号；省略表示全部账号。
    pub account_id: Option<i64>,
    /// 跳过条数。
    pub offset: i64,
    /// 最多返回条数；省略用默认值。
    pub limit: Option<i64>,
    /// 是否联网补历史；false 只查本地库。
    pub deep: bool,
    /// 关键词搜索范围；省略时搜全部字段。
    pub scope: SearchScopeDto,
    /// 读没读的筛选。
    pub read_state: ReadFilterDto,
    /// 附件情况的筛选。
    pub attachment_state: AttachmentFilterDto,
    /// 是否只看标了红旗的邮件。
    pub flagged_only: bool,
    /// 只看这个时间（含）之后的邮件，ISO 时间串；省略表示不限。
    pub date_from: Option<String>,
}

impl SearchQueryDto {
    /// 转成引擎查询；顺带把条数与偏移量夹在合法范围。
    fn to_query(&self) -> Result<SearchQuery, CommandError> {
        let read_state: ReadFilter = self.read_state.into();
        let attachment_state: AttachmentFilter = self.attachment_state.into();
        if self.raw.trim().is_empty()
            && read_state == ReadFilter::Any
            && attachment_state == AttachmentFilter::Any
            && !self.flagged_only
            && self.date_from.is_none()
        {
            return Err(CommandError::input("搜索关键词不能为空"));
        }
        if self.offset < 0 {
            return Err(CommandError::input("分页偏移量不能是负数"));
        }
        let limit = self.limit.unwrap_or(SEARCH_DEFAULT_LIMIT);
        if limit <= 0 {
            return Err(CommandError::input("每页条数要大于 0"));
        }
        if limit > SEARCH_MAX_LIMIT {
            return Err(CommandError::input(format!("每页最多 {SEARCH_MAX_LIMIT} 条")));
        }
        Ok(
            SearchQuery::new(self.raw.trim(), self.account_id, self.offset, limit)
                .with_scope(self.scope.into())
                .with_read_state(read_state)
                .with_attachment_state(attachment_state)
                .with_flagged_only(self.flagged_only)
                .with_date_from(self.date_from.clone()),
        )
    }
}

/// 高亮片段：命中处 `highlighted` 为 true，界面按普通文本渲染。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetSegmentDto {
    /// 片段文本。
    pub text: String,
    /// 是否是命中的关键词。
    pub highlighted: bool,
}

impl SnippetSegmentDto {
    fn from_segment(segment: &SnippetSegment) -> Self {
        Self {
            text: segment.text.clone(),
            highlighted: segment.highlighted,
        }
    }
}

/// 一条搜索结果：邮件 + 高亮片段。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHitDto {
    /// 命中的邮件。
    pub message: InboxMessageDto,
    /// 高亮片段。
    pub snippet: Vec<SnippetSegmentDto>,
}

impl SearchHitDto {
    fn from_hit(hit: &SearchHit) -> Self {
        Self {
            message: InboxMessageDto::from_message(&hit.message),
            snippet: hit.snippet.iter().map(SnippetSegmentDto::from_segment).collect(),
        }
    }
}

/// 一页搜索结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPageDto {
    /// 本页结果。
    pub items: Vec<SearchHitDto>,
    /// 符合条件的总条数。
    pub total: i64,
    /// 本页跳过的条数。
    pub offset: i64,
    /// 本页最大条数。
    pub limit: i64,
    /// 本次是否真的联网补过历史。
    pub deep_synced: bool,
    /// 补历史失败时的可读原因；成功或无需要时为 None。
    pub deep_error: Option<String>,
}

/// 搜索邮件：`deep` 为 true 时先联网补一批未同步的历史再搜。
#[tauri::command]
pub async fn search_messages(
    state: tauri::State<'_, AppState>,
    query: SearchQueryDto,
) -> Result<SearchPageDto, CommandError> {
    let deep = query.deep;
    let query = query.to_query()?;
    let engine = state.engine().await;
    if deep {
        let result = engine.search_messages_deep(&query).await?;
        Ok(SearchPageDto {
            items: result.page.items.iter().map(SearchHitDto::from_hit).collect(),
            total: result.page.total,
            offset: result.page.offset,
            limit: result.page.limit,
            deep_synced: result.deep_synced,
            deep_error: result.deep_error,
        })
    } else {
        let page = engine.search_messages(&query)?;
        Ok(SearchPageDto {
            items: page.items.iter().map(SearchHitDto::from_hit).collect(),
            total: page.total,
            offset: page.offset,
            limit: page.limit,
            deep_synced: false,
            deep_error: None,
        })
    }
}

// ============================ 写信与发件队列命令（Wave 5） ============================

/// 写信类型标识：new / reply / forward。
fn parse_outbox_kind(value: &str) -> Result<OutboxKind, CommandError> {
    OutboxKind::parse(value.trim()).ok_or_else(|| CommandError::input("写信类型只能是 new、reply 或 forward"))
}

/// 一位收件人（显示名可空）。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParticipantDto {
    /// 显示名。
    pub name: String,
    /// 邮箱地址。
    pub address: String,
}

/// 一个待发附件：本地路径 + 展示文件名。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposeAttachmentDto {
    /// 本地文件路径。
    pub path: String,
    /// 展示文件名。
    pub filename: String,
    /// 正文内嵌图片的编号；普通附件为空。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_id: Option<String>,
}

/// 把收件人列表转成库里存的 JSON 数组。
fn participants_to_json(people: &[ParticipantDto]) -> String {
    let value: Vec<serde_json::Value> = people
        .iter()
        .map(|person| {
            serde_json::json!({
                "name": person.name,
                "address": person.address,
            })
        })
        .collect();
    serde_json::Value::Array(value).to_string()
}

/// 把库里存的 JSON 数组读回收件人列表；内容坏了就当空列表，不让界面崩。
fn participants_from_json(raw: &str) -> Vec<ParticipantDto> {
    serde_json::from_str::<Vec<mail_core::ComposeParticipant>>(raw)
        .unwrap_or_default()
        .into_iter()
        .map(|person| ParticipantDto {
            name: person.name,
            address: person.address,
        })
        .collect()
}

/// 附件清单转 JSON。
fn attachments_to_json(items: &[ComposeAttachmentDto]) -> String {
    let value: Vec<serde_json::Value> = items
        .iter()
        .map(|item| {
            let mut entry = serde_json::json!({
                "path": item.path,
                "filename": item.filename,
            });
            if let Some(content_id) = item.content_id.as_deref() {
                entry["content_id"] = serde_json::Value::String(content_id.to_string());
            }
            entry
        })
        .collect();
    serde_json::Value::Array(value).to_string()
}

/// 附件清单读回；内容坏了就当空列表。
fn attachments_from_json(raw: &str) -> Vec<ComposeAttachmentDto> {
    serde_json::from_str::<Vec<mail_core::ComposeAttachment>>(raw)
        .unwrap_or_default()
        .into_iter()
        .map(|item| ComposeAttachmentDto {
            path: item.path,
            filename: item.filename,
            content_id: item.content_id,
        })
        .collect()
}

/// References 读回；内容坏了就当空列表。
fn references_from_json(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

/// References 转 JSON。
fn references_to_json(items: &[String]) -> String {
    serde_json::Value::Array(
        items
            .iter()
            .map(|item| serde_json::Value::String(item.clone()))
            .collect(),
    )
    .to_string()
}

/// 写信窗格的预填内容（新建 / 回复 / 转发都走同一个结构）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftSeedDto {
    /// 写信类型。
    pub kind: String,
    /// 所属账号。
    pub account_id: i64,
    /// 收件人。
    pub to: Vec<ParticipantDto>,
    /// 抄送。
    pub cc: Vec<ParticipantDto>,
    /// 密送。
    pub bcc: Vec<ParticipantDto>,
    /// 主题。
    pub subject: String,
    /// HTML 正文。
    pub body_html: String,
    /// 纯文本正文。
    pub body_text: String,
    /// 回复的原始 Message-ID。
    pub in_reply_to: Option<String>,
    /// References 里的 Message-ID 列表。
    pub references: Vec<String>,
    /// 附件清单。
    pub attachments: Vec<ComposeAttachmentDto>,
}

impl DraftSeedDto {
    fn from_seed(seed: &mail_core::DraftSeed) -> Self {
        Self {
            kind: seed.kind.as_str().to_string(),
            account_id: seed.account_id,
            to: participants_from_json(&seed.to_json),
            cc: participants_from_json(&seed.cc_json),
            bcc: participants_from_json(&seed.bcc_json),
            subject: seed.subject.clone(),
            body_html: seed.body_html.clone(),
            body_text: seed.body_text.clone(),
            in_reply_to: seed.in_reply_to.clone(),
            references: references_from_json(&seed.references_json),
            attachments: attachments_from_json(&seed.attachments_json),
        }
    }
}

/// 组装一封回信 / 转发的预填内容；新建邮件由界面自己给空模板。
#[tauri::command]
pub async fn compose_draft(
    state: tauri::State<'_, AppState>,
    kind: String,
    source_message_id: i64,
) -> Result<DraftSeedDto, CommandError> {
    if source_message_id <= 0 {
        return Err(CommandError::input("原邮件编号不合法"));
    }
    let kind = parse_outbox_kind(&kind)?;
    let engine = state.engine().await;
    let seed = engine.compose_draft(kind, source_message_id)?;
    Ok(DraftSeedDto::from_seed(&seed))
}

/// 写信窗格提交的一封草稿；`id` 省略表示新建。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxDraftDto {
    /// 已有草稿编号；新建时省略。
    pub id: Option<i64>,
    /// 所属账号。
    pub account_id: i64,
    /// 写信类型。
    pub kind: String,
    /// 收件人。
    #[serde(default)]
    pub to: Vec<ParticipantDto>,
    /// 抄送。
    #[serde(default)]
    pub cc: Vec<ParticipantDto>,
    /// 密送。
    #[serde(default)]
    pub bcc: Vec<ParticipantDto>,
    /// 主题。
    #[serde(default)]
    pub subject: String,
    /// HTML 正文。
    #[serde(default)]
    pub body_html: String,
    /// 纯文本正文。
    #[serde(default)]
    pub body_text: String,
    /// 回复的原始 Message-ID。
    #[serde(default)]
    pub in_reply_to: Option<String>,
    /// References 里的 Message-ID 列表。
    #[serde(default)]
    pub references: Vec<String>,
    /// 附件清单。
    #[serde(default)]
    pub attachments: Vec<ComposeAttachmentDto>,
}

impl OutboxDraftDto {
    fn to_new_outbox(&self) -> Result<NewOutbox, CommandError> {
        if self.account_id <= 0 {
            return Err(CommandError::input("请先选择发信账号"));
        }
        let kind = parse_outbox_kind(&self.kind)?;
        Ok(NewOutbox {
            account_id: self.account_id,
            kind,
            to_json: participants_to_json(&self.to),
            cc_json: participants_to_json(&self.cc),
            bcc_json: participants_to_json(&self.bcc),
            subject: self.subject.clone(),
            body_html: self.body_html.clone(),
            body_text: self.body_text.clone(),
            in_reply_to: self.in_reply_to.clone(),
            references_json: references_to_json(&self.references),
            attachments_json: attachments_to_json(&self.attachments),
        })
    }
}

/// 发件队列里的一条记录（含账号展示信息）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxItemDto {
    /// 记录编号。
    pub id: i64,
    /// 所属账号。
    pub account_id: i64,
    /// 写信类型。
    pub kind: String,
    /// 收件人。
    pub to: Vec<ParticipantDto>,
    /// 抄送。
    pub cc: Vec<ParticipantDto>,
    /// 密送。
    pub bcc: Vec<ParticipantDto>,
    /// 主题。
    pub subject: String,
    /// HTML 正文。
    pub body_html: String,
    /// 纯文本正文。
    pub body_text: String,
    /// 回复的原始 Message-ID。
    pub in_reply_to: Option<String>,
    /// References 列表。
    pub references: Vec<String>,
    /// 附件清单。
    pub attachments: Vec<ComposeAttachmentDto>,
    /// 状态：draft / queued / sending / sent / failed。
    pub state: String,
    /// 已尝试发送次数。
    pub attempts: i64,
    /// 最近一次失败原因。
    pub last_error: Option<String>,
    /// 创建时间。
    pub created_at: String,
    /// 更新时间。
    pub updated_at: String,
    /// 发送成功时间。
    pub sent_at: Option<String>,
    /// 账号邮箱。
    pub account_email: String,
    /// 账号显示名。
    pub account_display_name: String,
}

impl OutboxItemDto {
    fn from_item(item: &mail_core::OutboxItem) -> Self {
        Self::from_parts(&item.outbox, &item.account_email, &item.account_display_name)
    }

    fn from_parts(outbox: &StoredOutbox, account_email: &str, account_display_name: &str) -> Self {
        Self {
            id: outbox.id,
            account_id: outbox.account_id,
            kind: outbox.kind.as_str().to_string(),
            to: participants_from_json(&outbox.to_json),
            cc: participants_from_json(&outbox.cc_json),
            bcc: participants_from_json(&outbox.bcc_json),
            subject: outbox.subject.clone(),
            body_html: outbox.body_html.clone(),
            body_text: outbox.body_text.clone(),
            in_reply_to: outbox.in_reply_to.clone(),
            references: references_from_json(&outbox.references_json),
            attachments: attachments_from_json(&outbox.attachments_json),
            state: outbox.state.as_str().to_string(),
            attempts: outbox.attempts,
            last_error: outbox.last_error.clone(),
            created_at: outbox.created_at.clone(),
            updated_at: outbox.updated_at.clone(),
            sent_at: outbox.sent_at.clone(),
            account_email: account_email.to_string(),
            account_display_name: account_display_name.to_string(),
        }
    }
}

/// 保存草稿：`id` 省略时新建，返回记录编号。
#[tauri::command]
pub async fn save_draft(
    state: tauri::State<'_, AppState>,
    draft: OutboxDraftDto,
) -> Result<i64, CommandError> {
    let id = draft.id;
    let payload = draft.to_new_outbox()?;
    let engine = state.engine().await;
    Ok(engine.save_draft(id, &payload)?)
}

/// 把草稿 / 失败件放进待发队列。
#[tauri::command]
pub async fn enqueue_outbox(state: tauri::State<'_, AppState>, id: i64) -> Result<bool, CommandError> {
    if id <= 0 {
        return Err(CommandError::input("记录编号不合法"));
    }
    let engine = state.engine().await;
    Ok(engine.enqueue_outbox(id)?)
}

/// 把失败件退回队列，尝试次数清零。
#[tauri::command]
pub async fn retry_outbox(state: tauri::State<'_, AppState>, id: i64) -> Result<bool, CommandError> {
    if id <= 0 {
        return Err(CommandError::input("记录编号不合法"));
    }
    let engine = state.engine().await;
    Ok(engine.retry_outbox(id)?)
}

/// 读发件队列；不传账号就列全部。
#[tauri::command]
pub async fn list_outbox(
    state: tauri::State<'_, AppState>,
    account_id: Option<i64>,
    limit: Option<usize>,
) -> Result<Vec<OutboxItemDto>, CommandError> {
    let limit = limit.unwrap_or(100);
    let engine = state.engine().await;
    let items = engine.list_outbox(account_id, limit)?;
    Ok(items.iter().map(OutboxItemDto::from_item).collect())
}

/// 读一条发件记录；不存在返回 None。
#[tauri::command]
pub async fn get_outbox(
    state: tauri::State<'_, AppState>,
    id: i64,
) -> Result<Option<OutboxItemDto>, CommandError> {
    if id <= 0 {
        return Err(CommandError::input("记录编号不合法"));
    }
    let engine = state.engine().await;
    let Some(outbox) = engine.get_outbox(id)? else {
        return Ok(None);
    };
    let accounts = engine.list_accounts()?;
    let account = accounts.iter().find(|item| item.id.0 == outbox.account_id);
    Ok(Some(OutboxItemDto::from_parts(
        &outbox,
        account.map_or("", |item| item.email.as_str()),
        account.map_or("", |item| item.display_name.as_str()),
    )))
}

/// 删除草稿 / 失败件；已发送的记录不删。
#[tauri::command]
pub async fn delete_outbox(state: tauri::State<'_, AppState>, id: i64) -> Result<bool, CommandError> {
    if id <= 0 {
        return Err(CommandError::input("记录编号不合法"));
    }
    let engine = state.engine().await;
    Ok(engine.delete_outbox(id)?)
}

/// 联系人自动补全：按名字或邮箱片段搜；已隐藏的人不出现。
#[tauri::command]
pub async fn search_contacts(
    state: tauri::State<'_, AppState>,
    keyword: String,
    limit: Option<usize>,
) -> Result<Vec<ContactDto>, CommandError> {
    let keyword = keyword.trim();
    if keyword.is_empty() {
        return Ok(Vec::new());
    }
    let limit = limit.unwrap_or(10);
    let engine = state.engine().await;
    let contacts = engine.search_contacts(keyword, limit)?;
    Ok(contacts.iter().map(ContactDto::from_contact).collect())
}

/// 通讯录列表；`scope` 传 `hidden` 时看「已隐藏」。
#[tauri::command]
pub async fn list_contacts(
    state: tauri::State<'_, AppState>,
    keyword: Option<String>,
    limit: Option<usize>,
    scope: Option<String>,
) -> Result<Vec<ContactDto>, CommandError> {
    let keyword = keyword.unwrap_or_default();
    let limit = limit.unwrap_or(500);
    let scope = parse_contact_scope(scope.as_deref())?;
    let engine = state.engine().await;
    let contacts = engine.list_contacts(keyword.trim(), limit, scope)?;
    Ok(contacts.iter().map(ContactDto::from_contact).collect())
}

/// 通讯录条数快照（正常 / 已隐藏 / 未分组）。
#[tauri::command]
pub async fn contact_counts(state: tauri::State<'_, AppState>) -> Result<ContactCountsDto, CommandError> {
    let engine = state.engine().await;
    let counts = engine.contact_counts()?;
    Ok(ContactCountsDto {
        active: counts.active,
        hidden: counts.hidden,
        ungrouped: counts.ungrouped,
    })
}

/// 新建联系人。
#[tauri::command]
pub async fn create_contact(
    state: tauri::State<'_, AppState>,
    draft: ContactDraftDto,
) -> Result<i64, CommandError> {
    let engine = state.engine().await;
    Ok(engine.create_contact(&draft.to_draft())?)
}

/// 修改联系人。
#[tauri::command]
pub async fn update_contact(
    state: tauri::State<'_, AppState>,
    id: i64,
    draft: ContactDraftDto,
) -> Result<(), CommandError> {
    let engine = state.engine().await;
    engine.update_contact(id, &draft.to_draft())?;
    Ok(())
}

/// 隐藏一位联系人（软删）。
#[tauri::command]
pub async fn hide_contact(state: tauri::State<'_, AppState>, id: i64) -> Result<(), CommandError> {
    let engine = state.engine().await;
    engine.hide_contact(id)?;
    Ok(())
}

/// 把一位已隐藏的联系人放回来。
#[tauri::command]
pub async fn restore_contact(state: tauri::State<'_, AppState>, id: i64) -> Result<(), CommandError> {
    let engine = state.engine().await;
    engine.restore_contact(id)?;
    Ok(())
}

/// 彻底删掉一位联系人。
#[tauri::command]
pub async fn purge_contact(state: tauri::State<'_, AppState>, id: i64) -> Result<(), CommandError> {
    let engine = state.engine().await;
    engine.purge_contact(id)?;
    Ok(())
}

/// 列出全部分组。
#[tauri::command]
pub async fn list_contact_groups(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<ContactGroupDto>, CommandError> {
    let engine = state.engine().await;
    let groups = engine.list_contact_groups()?;
    Ok(groups
        .iter()
        .map(|group| ContactGroupDto {
            id: group.id,
            name: group.name.clone(),
            member_count: group.member_count,
        })
        .collect())
}

/// 新建分组。
#[tauri::command]
pub async fn create_contact_group(
    state: tauri::State<'_, AppState>,
    name: String,
) -> Result<i64, CommandError> {
    let engine = state.engine().await;
    Ok(engine.create_contact_group(&name)?)
}

/// 给分组改名。
#[tauri::command]
pub async fn rename_contact_group(
    state: tauri::State<'_, AppState>,
    id: i64,
    name: String,
) -> Result<(), CommandError> {
    let engine = state.engine().await;
    engine.rename_contact_group(id, &name)?;
    Ok(())
}

/// 删分组；组内联系人回到未分组。
#[tauri::command]
pub async fn delete_contact_group(state: tauri::State<'_, AppState>, id: i64) -> Result<(), CommandError> {
    let engine = state.engine().await;
    engine.delete_contact_group(id)?;
    Ok(())
}

/// 清空自动收集的联系人（手动的和已隐藏的都不动）。
#[tauri::command]
pub async fn clear_auto_contacts(state: tauri::State<'_, AppState>) -> Result<usize, CommandError> {
    let engine = state.engine().await;
    Ok(engine.clear_auto_contacts()?)
}

/// 把通讯录导出到用户选定的文件。
#[tauri::command]
pub async fn export_contacts(
    state: tauri::State<'_, AppState>,
    path: String,
    kind: String,
    scope: Option<String>,
) -> Result<ContactExportDto, CommandError> {
    let path = path.trim();
    if path.is_empty() {
        return Err(CommandError::input("没有选保存位置"));
    }
    let kind = match kind.trim().to_ascii_lowercase().as_str() {
        "csv" => ContactExportKind::Csv,
        "vcf" | "vcard" => ContactExportKind::Vcf,
        other => return Err(CommandError::input(format!("不认识的导出格式：{other}"))),
    };
    let scope = parse_contact_scope(scope.as_deref())?;
    let engine = state.engine().await;
    let exported = engine.export_contacts(kind, scope)?;
    std::fs::write(path, exported.text.as_bytes())
        .map_err(|error| CommandError::input(format!("写不了这个文件：{error}")))?;
    Ok(ContactExportDto {
        count: exported.count,
        path: path.to_string(),
    })
}

/// 读一个导入文件并解析出预览；这一步只读文件，不写库。
#[tauri::command]
pub async fn preview_contact_import(
    state: tauri::State<'_, AppState>,
    path: String,
    email_column: Option<usize>,
) -> Result<ContactImportPreviewDto, CommandError> {
    let engine = state.engine().await;
    let preview = engine.preview_contact_import(&path, email_column)?;
    Ok(ContactImportPreviewDto {
        headers: preview.headers,
        email_column: preview.email_column,
        entries: preview
            .entries
            .iter()
            .map(ContactImportEntryDto::from_entry)
            .collect(),
        problems: preview
            .problems
            .iter()
            .map(|item| ContactProblemDto {
                line: item.line,
                reason: item.reason.clone(),
            })
            .collect(),
        duplicate_count: preview.duplicate_count,
        new_count: preview.new_count,
    })
}

/// 把预览里确认过的条目落库。
#[tauri::command]
pub async fn apply_contact_import(
    state: tauri::State<'_, AppState>,
    entries: Vec<ContactImportEntryDto>,
    overwrite: Option<bool>,
) -> Result<ContactImportOutcomeDto, CommandError> {
    let mode = if overwrite.unwrap_or(false) {
        ContactImportMode::Overwrite
    } else {
        ContactImportMode::Skip
    };
    let engine = state.engine().await;
    let outcome = engine.apply_contact_import(
        entries.iter().map(ContactImportEntryDto::to_entry).collect(),
        mode,
    )?;
    Ok(ContactImportOutcomeDto {
        imported: outcome.imported,
        skipped: outcome.skipped,
        overwritten: outcome.overwritten,
        invalid: outcome.invalid,
        groups_created: outcome.groups_created,
    })
}

/// 解析联系人范围参数。
fn parse_contact_scope(value: Option<&str>) -> Result<ContactScope, CommandError> {
    match value.unwrap_or("active").trim().to_ascii_lowercase().as_str() {
        "" | "active" => Ok(ContactScope::Active),
        "hidden" => Ok(ContactScope::Hidden),
        other => Err(CommandError::input(format!("不认识的联系人范围：{other}"))),
    }
}

/// 联系人展示信息。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactDto {
    /// 联系人编号。
    pub id: i64,
    /// 显示名，可能为空。
    pub name: String,
    /// 邮箱地址。
    pub email: String,
    /// 本地备注。
    pub note: String,
    /// 所属分组。
    pub group_id: Option<i64>,
    /// 分组名。
    pub group_name: Option<String>,
    /// `auto`（同步收集）/ `manual`（用户建或改过）。
    pub source: String,
    /// 是否已隐藏。
    pub hidden: bool,
    /// 最近一次收发信时间。
    pub last_used_at: Option<String>,
    /// 建库时间。
    pub created_at: String,
    /// 最近修改时间。
    pub updated_at: String,
}

impl ContactDto {
    fn from_contact(contact: &StoredContact) -> Self {
        Self {
            id: contact.id,
            name: contact.name.clone(),
            email: contact.email.clone(),
            note: contact.note.clone(),
            group_id: contact.group_id,
            group_name: contact.group_name.clone(),
            source: contact.source.as_str().to_string(),
            hidden: contact.hidden,
            last_used_at: contact.last_used_at.clone(),
            created_at: contact.created_at.clone(),
            updated_at: contact.updated_at.clone(),
        }
    }
}

/// 新建 / 修改联系人时提交的字段。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactDraftDto {
    /// 显示名，可空。
    pub name: String,
    /// 邮箱地址。
    pub email: String,
    /// 备注。
    pub note: String,
    /// 所属分组。
    pub group_id: Option<i64>,
}

impl ContactDraftDto {
    fn to_draft(&self) -> ContactDraft {
        ContactDraft {
            name: self.name.clone(),
            email: self.email.clone(),
            note: self.note.clone(),
            group_id: self.group_id,
        }
    }
}

/// 一个分组的展示信息。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactGroupDto {
    /// 分组编号。
    pub id: i64,
    /// 分组名。
    pub name: String,
    /// 组内没被隐藏的成员数。
    pub member_count: i64,
}

/// 通讯录条数快照。
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactCountsDto {
    /// 正常列表里的条数。
    pub active: i64,
    /// 已隐藏的条数。
    pub hidden: i64,
    /// 未分组的条数。
    pub ungrouped: i64,
}

/// 导出结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactExportDto {
    /// 导出了几条。
    pub count: usize,
    /// 写到哪个文件。
    pub path: String,
}

/// 一条读不出来的行。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactProblemDto {
    /// 行号，从 1 开始。
    pub line: usize,
    /// 原因。
    pub reason: String,
}

/// 导入里的一条联系人。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactImportEntryDto {
    /// 显示名。
    pub name: String,
    /// 邮箱。
    pub email: String,
    /// 备注。
    pub note: String,
    /// 分组名。
    pub group: String,
}

impl ContactImportEntryDto {
    fn from_entry(entry: &ContactImportEntry) -> Self {
        Self {
            name: entry.name.clone(),
            email: entry.email.clone(),
            note: entry.note.clone(),
            group: entry.group.clone(),
        }
    }

    fn to_entry(&self) -> ContactImportEntry {
        ContactImportEntry {
            name: self.name.clone(),
            email: self.email.clone(),
            note: self.note.clone(),
            group: self.group.clone(),
        }
    }
}

/// 导入预览。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactImportPreviewDto {
    /// CSV 表头。
    pub headers: Vec<String>,
    /// 认出来的邮箱列。
    pub email_column: Option<usize>,
    /// 解析出来的条目。
    pub entries: Vec<ContactImportEntryDto>,
    /// 坏行。
    pub problems: Vec<ContactProblemDto>,
    /// 几个邮箱库里已经有了。
    pub duplicate_count: usize,
    /// 几个是新的。
    pub new_count: usize,
}

/// 导入落库结果。
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactImportOutcomeDto {
    /// 新建几条。
    pub imported: usize,
    /// 跳过几条。
    pub skipped: usize,
    /// 覆盖几条。
    pub overwritten: usize,
    /// 坏行几条。
    pub invalid: usize,
    /// 顺手建了几个分组。
    pub groups_created: usize,
}

/// 一个账号的签名。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureDto {
    /// 所属账号。
    pub account_id: i64,
    /// 签名 HTML。
    pub html: String,
    /// 是否启用。
    pub enabled: bool,
    /// 更新时间。
    pub updated_at: String,
}

impl SignatureDto {
    fn from_signature(signature: &StoredSignature) -> Self {
        Self {
            account_id: signature.account_id,
            html: signature.html.clone(),
            enabled: signature.enabled,
            updated_at: signature.updated_at.clone(),
        }
    }
}

/// 读一个账号的签名；没设置过返回空签名。
#[tauri::command]
pub async fn get_signature(
    state: tauri::State<'_, AppState>,
    account_id: i64,
) -> Result<SignatureDto, CommandError> {
    if account_id <= 0 {
        return Err(CommandError::input("账号编号不合法"));
    }
    let engine = state.engine().await;
    Ok(SignatureDto::from_signature(&engine.get_signature(account_id)?))
}

/// 保存一个账号的签名。
#[tauri::command]
pub async fn save_signature(
    state: tauri::State<'_, AppState>,
    account_id: i64,
    html: String,
    enabled: bool,
) -> Result<SignatureDto, CommandError> {
    if account_id <= 0 {
        return Err(CommandError::input("账号编号不合法"));
    }
    let engine = state.engine().await;
    let signature = engine.save_signature(account_id, &html, enabled)?;
    Ok(SignatureDto::from_signature(&signature))
}

/// 一封成功投递的报告。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendReportDto {
    /// 服务器接收的收件人数量。
    pub accepted_recipients: usize,
}

/// 跑一轮发送队列的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendOutcomeDto {
    /// 本次尝试投递的封数（含失败）。
    pub attempted: usize,
    /// 投递成功的封数。
    pub sent: usize,
    /// 给用户看的失败说明。
    pub errors: Vec<String>,
    /// 成功投递的报告。
    pub reports: Vec<SendReportDto>,
}

/// 跑一轮发送队列；用户点了发送按钮才会调到这里。
#[tauri::command]
pub async fn send_outbox(state: tauri::State<'_, AppState>) -> Result<SendOutcomeDto, CommandError> {
    let engine = state.engine().await;
    let outcome = engine.send_outbox().await?;
    Ok(SendOutcomeDto {
        attempted: outcome.attempted,
        sent: outcome.sent,
        errors: outcome.errors.clone(),
        reports: outcome
            .reports
            .iter()
            .map(|report| SendReportDto {
                accepted_recipients: report.accepted_recipients,
            })
            .collect(),
    })
}

// ============================ AI 与翻译命令（Wave 7） ============================

/// 一个 AI 站点提交给引擎的配置；这里只带界面字段，不包含密钥明文。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderDraftDto {
    /// 已有站点编号；新建时省略。
    #[serde(default)]
    pub id: Option<i64>,
    /// 便于识别的站点名称。
    pub label: String,
    /// 站点类型：openai_compatible / deepl / ollama / typesafe / decision_api。
    pub kind: String,
    /// 站点根地址。
    pub base_url: String,
    /// 站点默认模型。
    #[serde(default)]
    pub default_model: String,
    /// 拉取或手工填写的模型列表。
    #[serde(default)]
    pub models: Vec<String>,
    /// 默认思考程度：off / low / medium / high。
    #[serde(default)]
    pub thinking_level: String,
    /// 是否启用。
    #[serde(default)]
    pub enabled: bool,
    /// 站点级代理策略；缺省跟随全局。
    #[serde(default = "default_account_proxy")]
    pub proxy: AccountProxyDto,
}

/// AI 站点类型的统一错误提示。
const AI_PROVIDER_KIND_ERROR: &str =
    "AI 站点类型只能是 openai_compatible、deepl、ollama、typesafe 或 decision_api";

/// 解析命令入口收到的站点类型，并复用同一份提示。
fn parse_ai_provider_kind(kind: &str) -> Result<AiProviderKind, CommandError> {
    AiProviderKind::parse(kind).ok_or_else(|| CommandError::input(AI_PROVIDER_KIND_ERROR))
}

impl AiProviderDraftDto {
    fn to_input(&self) -> Result<AiProviderInput, CommandError> {
        let kind = parse_ai_provider_kind(&self.kind)?;
        let level = self.thinking_level.trim().to_ascii_lowercase();
        if !matches!(level.as_str(), "" | "off" | "low" | "medium" | "high") {
            return Err(CommandError::input("思考程度只能是 off、low、medium 或 high"));
        }
        let thinking_level = if level.is_empty() {
            AiThinkingLevel::Off
        } else {
            AiThinkingLevel::parse(&level)
        };
        Ok(AiProviderInput {
            id: self.id,
            label: self.label.clone(),
            kind,
            base_url: self.base_url.clone(),
            default_model: self.default_model.clone(),
            models: self.models.clone(),
            thinking_level,
            enabled: self.enabled,
            proxy: self.proxy.to_domain()?,
        })
    }
}

/// 界面看到的 AI 站点；不包含 CDKey / API Key / 凭据引用键。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderDto {
    /// 主键。
    pub id: i64,
    /// 显示名。
    pub label: String,
    /// 站点类型。
    pub kind: String,
    /// 站点根地址。
    pub base_url: String,
    /// 默认模型。
    pub default_model: String,
    /// 模型列表。
    pub models: Vec<String>,
    /// 默认思考程度。
    pub thinking_level: String,
    /// 是否启用。
    pub enabled: bool,
    /// 站点级代理策略。
    pub proxy: AccountProxyDto,
    /// 保险箱里是否已有密钥。
    pub has_key: bool,
    /// 后端认定的「是否本地服务」；确认弹窗只许用这个值，不许前端自己按站点类型猜。
    pub local: bool,
    /// 这个站点类型支持的功能标识（邮件分类支持决策模型站点）。
    pub supported_functions: Vec<String>,
}

impl AiProviderDto {
    fn from_view(view: &AiProviderView) -> Self {
        Self {
            id: view.id,
            label: view.label.clone(),
            kind: view.kind.as_str().to_string(),
            base_url: view.base_url.clone(),
            default_model: view.default_model.clone(),
            models: view.models.clone(),
            thinking_level: view.thinking_level.as_str().to_string(),
            enabled: view.enabled,
            proxy: AccountProxyDto::from_domain(view.proxy),
            has_key: view.has_key,
            local: view.local,
            supported_functions: ALL_AI_FUNCTIONS
                .iter()
                .filter(|function| ai_provider_supports(view.kind, **function))
                .map(|function| function.as_str().to_string())
                .collect(),
        }
    }
}

/// 功能级模型配置。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiModelMapDto {
    /// 功能：translate / summary / polish / draft。
    pub function: String,
    /// 使用的站点主键。
    pub provider_id: i64,
    /// 功能级模型；空串表示回退站点默认。
    pub model: String,
    /// 功能级思考程度；null 表示回退站点默认。
    pub thinking_level: Option<String>,
    /// 更新时间。
    pub updated_at: String,
}

impl AiModelMapDto {
    fn from_entry(entry: &AiModelMapEntry) -> Self {
        Self {
            function: entry.function.as_str().to_string(),
            provider_id: entry.provider_id,
            model: entry.model.clone(),
            thinking_level: entry.thinking_level.map(|level| level.as_str().to_string()),
            updated_at: entry.updated_at.clone(),
        }
    }
}

/// 界面看到的分类标签。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailLabelDto {
    /// 主键。
    pub id: i64,
    /// 所属标签组主键。
    pub group_id: i64,
    /// 标签名。
    pub name: String,
    /// 固定色板键；界面按主题映射成色值。
    pub color: String,
    /// 显示顺序。
    pub sort_order: i64,
    /// 是否是兜底标签「其他」。
    pub is_fallback: bool,
}

impl MailLabelDto {
    fn from_label(label: &MailLabel) -> Self {
        Self {
            id: label.id,
            group_id: label.group_id,
            name: label.name.clone(),
            color: label.color.clone(),
            sort_order: label.sort_order,
            is_fallback: label.is_fallback,
        }
    }
}

/// 界面看到的一个标签组（含组内标签）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelGroupDto {
    /// 主键。
    pub id: i64,
    /// 组名。
    pub name: String,
    /// 题型标识：choice / boolean / score。
    pub kind: String,
    /// 这一组是否参与自动分类。
    pub enabled: bool,
    /// 这一组的把握门槛。
    pub confidence_threshold: f64,
    /// 打分题下限，其它类型为空。
    pub score_min: Option<i64>,
    /// 打分题上限，其它类型为空。
    pub score_max: Option<i64>,
    /// 显示顺序。
    pub sort_order: i64,
    /// 组内标签，按显示顺序。
    pub labels: Vec<MailLabelDto>,
}

impl LabelGroupDto {
    fn from_group(group: &LabelGroup, labels: &[MailLabel]) -> Self {
        Self {
            id: group.id,
            name: group.name.clone(),
            kind: group.kind.as_str().to_string(),
            enabled: group.enabled,
            confidence_threshold: group.confidence_threshold,
            score_min: group.score_min,
            score_max: group.score_max,
            sort_order: group.sort_order,
            labels: labels.iter().map(MailLabelDto::from_label).collect(),
        }
    }
}

/// 一封邮件在某个标签组里的结果；只带展示字段。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupResultDto {
    /// 标签组主键。
    pub group_id: i64,
    /// 标签组名。
    pub group_name: String,
    /// 题型标识：choice / boolean / score。
    pub kind: String,
    /// 命中的标签主键；打分题为空。
    pub label_id: Option<i64>,
    /// 命中的标签名；打分题为空。
    pub label_name: Option<String>,
    /// 命中的标签颜色；打分题为空。
    pub label_color: Option<String>,
    /// 打分题的下限；选择题和是否题为空。
    pub score_min: Option<i64>,
    /// 打分题的上限；选择题和是否题为空。
    pub score_max: Option<i64>,
    /// 打分题的数字；选择题和是否题为空。
    pub score_value: Option<i64>,
}

impl GroupResultDto {
    pub(crate) fn from_result(result: &MessageGroupResult) -> Self {
        let kind = result.group.kind.as_str().to_string();
        match &result.label {
            Some(label) => Self {
                group_id: result.group.id,
                group_name: result.group.name.clone(),
                kind,
                label_id: Some(label.id),
                label_name: Some(label.name.clone()),
                label_color: Some(label.color.clone()),
                score_min: result.group.score_min,
                score_max: result.group.score_max,
                score_value: result.score_value,
            },
            None => Self {
                group_id: result.group.id,
                group_name: result.group.name.clone(),
                kind,
                label_id: None,
                label_name: None,
                label_color: None,
                score_min: result.group.score_min,
                score_max: result.group.score_max,
                score_value: result.score_value,
            },
        }
    }
}

/// 一次分类后，一封邮件写下的各组结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassifiedMessageDto {
    /// 邮件主键。
    pub message_id: i64,
    /// 这封邮件本次写下的各组结果，按组显示顺序。
    pub group_results: Vec<GroupResultDto>,
}

/// 分类预览里的一个「本次将开启的标签组」。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassifyGroupDto {
    /// 组名。
    pub name: String,
    /// 题型标识：choice / boolean / score。
    pub kind: String,
}

/// 分类预览里的一封目标邮件。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassifyTargetDto {
    /// 邮件主键。
    pub message_id: i64,
    /// 外发正文的内容哈希；只用于校验，不含正文。
    pub content_hash: String,
}

/// 分类前的外发确认预览；不含正文与密钥。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassifyPreviewDto {
    /// 站点主键。
    pub provider_id: i64,
    /// 站点显示名。
    pub provider_label: String,
    /// 外发域名。
    pub host: String,
    /// 模型。
    pub model: String,
    /// 是否本机服务。
    pub local: bool,
    /// 一次性授权令牌。
    pub authorization_token: String,
    /// 令牌有效期（秒）。
    pub expires_in_seconds: u64,
    /// 本次要分类的邮件与各自内容哈希。
    pub targets: Vec<ClassifyTargetDto>,
    /// 本次将开启的标签组。
    pub enabled_groups: Vec<ClassifyGroupDto>,
}

impl ClassifyPreviewDto {
    fn from_preview(preview: ClassifyPreview) -> Self {
        Self {
            provider_id: preview.provider_id,
            provider_label: preview.provider_label,
            host: preview.host,
            model: preview.model,
            local: preview.local,
            authorization_token: preview.authorization_token,
            expires_in_seconds: preview.expires_in_seconds,
            targets: preview
                .targets
                .into_iter()
                .map(|target| ClassifyTargetDto {
                    message_id: target.message_id,
                    content_hash: target.content_hash,
                })
                .collect(),
            enabled_groups: preview
                .enabled_groups
                .into_iter()
                .map(|group| ClassifyGroupDto {
                    name: group.name,
                    kind: group.kind,
                })
                .collect(),
        }
    }
}

/// 通知识别「检查延迟」的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationLatencyDto {
    /// 一次外发往返的毫秒数。
    pub elapsed_ms: u64,
    /// 有没有认出验证码。
    pub found_code: bool,
    /// 有没有认出验证链接。
    pub found_link: bool,
}

/// 外发授权弹窗展示的目标信息。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiAuthorizationDto {
    /// 功能。
    pub function: String,
    /// 站点主键。
    pub provider_id: i64,
    /// 站点显示名。
    pub provider_label: String,
    /// 外发域名。
    pub host: String,
    /// 模型。
    pub model: String,
    /// 是否本机服务。
    pub local: bool,
    /// 内容哈希；不包含正文。
    pub content_hash: String,
    /// 一次性授权令牌；缓存命中时为空串。
    pub authorization_token: String,
    /// 有效期（秒）。
    pub expires_in_seconds: u64,
    /// 是否命中本地缓存。
    pub from_cache: bool,
}

impl AiAuthorizationDto {
    fn from_preview(preview: AiAuthorizationPreview) -> Self {
        Self {
            function: preview.function,
            provider_id: preview.provider_id,
            provider_label: preview.provider_label,
            host: preview.host,
            model: preview.model,
            local: preview.local,
            content_hash: preview.content_hash,
            authorization_token: preview.authorization_token,
            expires_in_seconds: preview.expires_in_seconds,
            from_cache: preview.from_cache,
        }
    }
}

/// 摘要、润色、起草共用的纯文本结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTextOutcomeDto {
    /// 模型输出的纯文本。
    pub text: String,
    /// 是否因为模型不支持思考程度而降级。
    pub thinking_downgraded: bool,
    /// 是否命中本地缓存。
    pub from_cache: bool,
}

impl AiTextOutcomeDto {
    fn from_outcome(outcome: AiTextOutcome) -> Self {
        Self {
            text: outcome.text,
            thinking_downgraded: outcome.thinking_downgraded,
            from_cache: outcome.from_cache,
        }
    }
}

/// 段落对齐的翻译结果；三种显示模式共用这一份数据。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTranslationDto {
    /// 原文段落。
    pub original: Vec<String>,
    /// 对齐译文段落。
    pub translated: Vec<String>,
    /// 是否因为模型不支持思考程度而降级。
    pub thinking_downgraded: bool,
    /// 是否命中本地缓存。
    pub from_cache: bool,
}

impl AiTranslationDto {
    fn from_translation(translation: AiTranslation) -> Self {
        Self {
            original: translation.original,
            translated: translation.translated,
            thinking_downgraded: translation.thinking_downgraded,
            from_cache: translation.from_cache,
        }
    }
}

/// AI 调用审计；只读元数据，不含邮件正文与密钥。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiAuditDto {
    /// 主键。
    pub id: i64,
    /// 创建时间。
    pub created_at: String,
    /// 功能。
    pub function: String,
    /// 站点主键。
    pub provider_id: Option<i64>,
    /// 站点显示名。
    pub provider_label: String,
    /// 模型。
    pub model: String,
    /// 外发域名。
    pub target_host: String,
    /// 是否本机服务。
    pub local: bool,
    /// 是否发生外发。
    pub outbound: bool,
    /// 结果分类。
    pub outcome: String,
    /// 脱敏说明。
    pub detail: String,
}

impl AiAuditDto {
    fn from_audit(audit: &StoredAiAudit) -> Self {
        Self {
            id: audit.id,
            created_at: audit.created_at.clone(),
            function: audit.function.clone(),
            provider_id: audit.provider_id,
            provider_label: audit.provider_label.clone(),
            model: audit.model.clone(),
            target_host: audit.target_host.clone(),
            local: audit.local,
            outbound: audit.outbound,
            outcome: audit.outcome.clone(),
            detail: audit.detail.clone(),
        }
    }
}

/// 全部 AI 功能，按界面展示顺序；用来算站点支持哪些功能。
const ALL_AI_FUNCTIONS: [AiFunction; 6] = [
    AiFunction::Translate,
    AiFunction::Summary,
    AiFunction::Polish,
    AiFunction::Draft,
    AiFunction::NotificationVerify,
    AiFunction::Classify,
];

fn parse_ai_function(value: &str) -> Result<AiFunction, CommandError> {
    AiFunction::parse(value).ok_or_else(|| {
        CommandError::input(
            "AI 功能只能是 translate、summary、polish、draft、notification_verify 或 classify",
        )
    })
}

/// 解析界面传来的思考程度；空串按「跟随站点默认」处理。
fn parse_thinking_level(value: Option<String>) -> Result<Option<AiThinkingLevel>, CommandError> {
    match value {
        Some(value) => {
            let normalized = value.trim().to_ascii_lowercase();
            if normalized.is_empty() {
                Ok(None)
            } else if matches!(normalized.as_str(), "off" | "low" | "medium" | "high") {
                Ok(Some(AiThinkingLevel::parse(&normalized)))
            } else {
                Err(CommandError::input("思考程度只能是 off、low、medium 或 high"))
            }
        }
        None => Ok(None),
    }
}

/// 列出全部 AI 站点；不含密钥明文。
#[tauri::command]
pub async fn list_ai_providers(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<AiProviderDto>, CommandError> {
    let engine = state.engine().await;
    Ok(engine
        .list_ai_providers()?
        .iter()
        .map(AiProviderDto::from_view)
        .collect())
}

/// 新建或修改 AI 站点。
///
/// `apiKey` 语义：省略沿用旧密钥；空串清空；非空替换。密钥只进系统保险箱。
#[tauri::command]
pub async fn save_ai_provider(
    state: tauri::State<'_, AppState>,
    draft: AiProviderDraftDto,
    api_key: Option<String>,
) -> Result<AiProviderDto, CommandError> {
    let input = draft.to_input()?;
    let secret = api_key.map(Secret::new);
    let engine = state.engine().await;
    let view = engine.save_ai_provider(&input, secret.as_ref())?;
    Ok(AiProviderDto::from_view(&view))
}

/// 删除 AI 站点，并一并清理它的保险箱密钥和缓存。
#[tauri::command]
pub async fn delete_ai_provider(state: tauri::State<'_, AppState>, id: i64) -> Result<(), CommandError> {
    if id <= 0 {
        return Err(CommandError::input("AI 站点编号不合法"));
    }
    let engine = state.engine().await;
    engine.delete_ai_provider(id)?;
    Ok(())
}

/// 用尚未保存的配置测试连接并拉取模型列表；不写库、不写保险箱。
///
/// `apiKey` 留空且带上了 `id`（正在编辑的站点）时，回退使用该站点已存的密钥。
#[tauri::command]
pub async fn test_ai_provider(
    state: tauri::State<'_, AppState>,
    kind: String,
    base_url: String,
    api_key: Option<String>,
    id: Option<i64>,
    proxy: Option<AccountProxyDto>,
    model: Option<String>,
) -> Result<Vec<String>, CommandError> {
    let kind = parse_ai_provider_kind(&kind)?;
    let proxy = match proxy {
        Some(proxy) => proxy.to_domain()?,
        None => AccountProxyMode::InheritGlobal,
    };
    let secret = api_key.map(Secret::new);
    let engine = state.engine().await;
    let models = engine
        .test_ai_provider(
            kind,
            &base_url,
            model.as_deref().unwrap_or(""),
            secret.as_ref(),
            id,
            proxy,
        )
        .await?;
    Ok(models)
}

/// 对已保存站点重新拉取模型列表并落库。
#[tauri::command]
pub async fn refresh_ai_provider_models(
    state: tauri::State<'_, AppState>,
    id: i64,
) -> Result<Vec<String>, CommandError> {
    if id <= 0 {
        return Err(CommandError::input("AI 站点编号不合法"));
    }
    let engine = state.engine().await;
    Ok(engine.refresh_ai_provider_models(id).await?)
}

/// 用当前选的站点和模型发一封固定的假邮件，量一次通知识别的实际往返耗时。
///
/// 内容全部由程序编造，不含任何真实邮件；只在用户点按钮并确认后调用。
#[tauri::command]
pub async fn check_notification_latency(
    state: tauri::State<'_, AppState>,
    provider_id: i64,
    model: String,
    thinking_level: Option<String>,
) -> Result<NotificationLatencyDto, CommandError> {
    let level = parse_thinking_level(thinking_level)?;
    let engine = state.engine().await;
    let result = engine
        .check_notification_latency(provider_id, &model, level)
        .await?;
    Ok(NotificationLatencyDto {
        elapsed_ms: result.elapsed_ms,
        found_code: result.found_code,
        found_link: result.found_link,
    })
}

/// 列出功能级模型与思考程度配置。
#[tauri::command]
pub async fn list_ai_model_maps(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<AiModelMapDto>, CommandError> {
    let engine = state.engine().await;
    Ok(engine
        .list_ai_model_maps()?
        .iter()
        .map(AiModelMapDto::from_entry)
        .collect())
}

/// 设置某个功能使用哪个站点、模型和思考程度。
#[tauri::command]
pub async fn set_ai_feature(
    state: tauri::State<'_, AppState>,
    function: String,
    provider_id: i64,
    model: String,
    thinking_level: Option<String>,
) -> Result<(), CommandError> {
    if provider_id <= 0 {
        return Err(CommandError::input("请选择 AI 站点"));
    }
    let function = parse_ai_function(&function)?;
    let level = parse_thinking_level(thinking_level)?;
    let engine = state.engine().await;
    engine.set_ai_feature(function, provider_id, &model, level)?;
    Ok(())
}

/// 清除某个功能的配置，回退到站点默认。
#[tauri::command]
pub async fn clear_ai_feature(
    state: tauri::State<'_, AppState>,
    function: String,
) -> Result<(), CommandError> {
    let function = parse_ai_function(&function)?;
    let engine = state.engine().await;
    engine.clear_ai_feature(function)?;
    Ok(())
}

/// 外发前先拿目标信息；这一步不发网络请求，也不会把正文发出去。
#[tauri::command]
pub async fn ai_authorization_preview(
    state: tauri::State<'_, AppState>,
    function: String,
    message_id: Option<i64>,
    target_language: String,
    text: Option<String>,
) -> Result<AiAuthorizationDto, CommandError> {
    let function = parse_ai_function(&function)?;
    let engine = state.engine().await;
    let preview = engine.ai_authorization_preview(function, message_id, &target_language, text.as_deref())?;
    Ok(AiAuthorizationDto::from_preview(preview))
}

/// 翻译一封邮件，返回段落对齐译文。
#[tauri::command]
pub async fn translate_message(
    state: tauri::State<'_, AppState>,
    message_id: i64,
    target_language: String,
    authorization_token: String,
) -> Result<AiTranslationDto, CommandError> {
    if message_id <= 0 {
        return Err(CommandError::input("邮件编号不合法"));
    }
    if target_language.trim().is_empty() {
        return Err(CommandError::input("请先选择目标语言"));
    }
    let engine = state.engine().await;
    let result = engine
        .translate_message(message_id, &target_language, &authorization_token)
        .await?;
    Ok(AiTranslationDto::from_translation(result))
}

/// 总结一封邮件。
#[tauri::command]
pub async fn summarize_message(
    state: tauri::State<'_, AppState>,
    message_id: i64,
    authorization_token: String,
) -> Result<AiTextOutcomeDto, CommandError> {
    if message_id <= 0 {
        return Err(CommandError::input("邮件编号不合法"));
    }
    let engine = state.engine().await;
    let outcome = engine.summarize_message(message_id, &authorization_token).await?;
    Ok(AiTextOutcomeDto::from_outcome(outcome))
}

/// 润色一段用户正在写的文字。
#[tauri::command]
pub async fn polish_text(
    state: tauri::State<'_, AppState>,
    text: String,
    authorization_token: String,
) -> Result<AiTextOutcomeDto, CommandError> {
    let engine = state.engine().await;
    let outcome = engine.polish_text(&text, &authorization_token).await?;
    Ok(AiTextOutcomeDto::from_outcome(outcome))
}

/// 按一句要求起草正文。
#[tauri::command]
pub async fn draft_text(
    state: tauri::State<'_, AppState>,
    instruction: String,
    authorization_token: String,
) -> Result<AiTextOutcomeDto, CommandError> {
    let engine = state.engine().await;
    let outcome = engine.draft_text(&instruction, &authorization_token).await?;
    Ok(AiTextOutcomeDto::from_outcome(outcome))
}

/// 查询最近的 AI 审计；默认最多 200 条。
#[tauri::command]
pub async fn list_ai_audit(
    state: tauri::State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<AiAuditDto>, CommandError> {
    let limit = limit.unwrap_or(200).clamp(1, 1000);
    let engine = state.engine().await;
    Ok(engine
        .list_ai_audit(limit)?
        .iter()
        .map(AiAuditDto::from_audit)
        .collect())
}

/// 一键关闭所有 AI 站点，同时让待授权令牌失效。
#[tauri::command]
pub async fn disable_all_ai(state: tauri::State<'_, AppState>) -> Result<usize, CommandError> {
    let engine = state.engine().await;
    Ok(engine.disable_all_ai()?)
}

/// 清空 AI 本地缓存；不会联网，也不会动站点与密钥。
#[tauri::command]
pub async fn clear_ai_cache(state: tauri::State<'_, AppState>) -> Result<usize, CommandError> {
    let engine = state.engine().await;
    Ok(engine.clear_ai_cache()?)
}

// ============================ 邮件分类标签组 ============================

/// 标签名规整：去首尾空白、非空、不超过 64 个字符。
fn normalize_label_name(name: &str) -> Result<String, CommandError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(CommandError::input("标签名不能为空"));
    }
    if trimmed.chars().count() > 64 {
        return Err(CommandError::input("标签名不能超过 64 个字符"));
    }
    Ok(trimmed.to_string())
}

/// 组名规整：去首尾空白、非空、不超过 64 个字符、不含英文冒号。
fn normalize_group_name(name: &str) -> Result<String, CommandError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(CommandError::input("组名不能为空"));
    }
    if trimmed.chars().count() > 64 {
        return Err(CommandError::input("组名不能超过 64 个字符"));
    }
    if trimmed.contains(':') {
        return Err(CommandError::input("组名不能包含英文冒号"));
    }
    Ok(trimmed.to_string())
}

/// 标签组编号规整。
fn ensure_group_id(group_id: i64) -> Result<(), CommandError> {
    if group_id <= 0 {
        return Err(CommandError::input("标签组编号不合法"));
    }
    Ok(())
}

/// 标签编号规整。
fn ensure_label_id(label_id: i64) -> Result<(), CommandError> {
    if label_id <= 0 {
        return Err(CommandError::input("标签编号不合法"));
    }
    Ok(())
}

/// 取全部标签组（含组内标签），按显示顺序。
fn label_groups_snapshot(engine: &MailEngine) -> Result<Vec<LabelGroupDto>, CommandError> {
    let groups = engine.list_label_groups()?;
    let mut out = Vec::with_capacity(groups.len());
    for group in &groups {
        let labels = engine.list_group_labels(group.id)?;
        out.push(LabelGroupDto::from_group(group, &labels));
    }
    Ok(out)
}

/// 建组：组名先规整，题型与上下限交给引擎校验，再回一条完整快照。
fn create_label_group_snapshot(
    engine: &MailEngine,
    name: &str,
    kind: &str,
    score_min: Option<i64>,
    score_max: Option<i64>,
) -> Result<LabelGroupDto, CommandError> {
    let name = normalize_group_name(name)?;
    let group = engine.create_label_group(&name, kind, score_min, score_max)?;
    let labels = engine.list_group_labels(group.id)?;
    Ok(LabelGroupDto::from_group(&group, &labels))
}

/// 手动写某封邮件某组的结果；先校验组与标签的归属，再落库。
fn set_message_group_value_snapshot(
    engine: &MailEngine,
    message_id: i64,
    group_id: i64,
    label_id: Option<i64>,
    score_value: Option<i64>,
) -> Result<(), CommandError> {
    if message_id <= 0 {
        return Err(CommandError::input("邮件编号不合法"));
    }
    ensure_group_id(group_id)?;
    let group = engine
        .get_label_group(group_id)?
        .ok_or_else(|| CommandError::input("标签组不存在"))?;
    match group.kind {
        LabelGroupKind::Choice | LabelGroupKind::Boolean => {
            let label_id = label_id.ok_or_else(|| CommandError::input("这类标签组必须选一个标签"))?;
            let belongs = engine
                .list_group_labels(group_id)?
                .iter()
                .any(|label| label.id == label_id);
            if !belongs {
                return Err(CommandError::input("这个标签不属于该标签组"));
            }
            engine.set_message_group_value(message_id, group_id, Some(label_id), None)?;
        }
        LabelGroupKind::Score => {
            let value = score_value.ok_or_else(|| CommandError::input("打分题必须填一个数字"))?;
            engine.set_message_group_value(message_id, group_id, None, Some(value))?;
        }
    }
    Ok(())
}

/// 取全部标签组（含组内标签、类型、开关、门槛、上下限、排序）。
#[tauri::command]
pub async fn list_label_groups(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<LabelGroupDto>, CommandError> {
    let engine = state.engine().await;
    label_groups_snapshot(&engine)
}

/// 新建标签组；打分题要同时传下限和上限。
#[tauri::command]
pub async fn create_label_group(
    state: tauri::State<'_, AppState>,
    name: String,
    kind: String,
    score_min: Option<i64>,
    score_max: Option<i64>,
) -> Result<LabelGroupDto, CommandError> {
    let engine = state.engine().await;
    create_label_group_snapshot(&engine, &name, &kind, score_min, score_max)
}

/// 给标签组改名。
#[tauri::command]
pub async fn rename_label_group(
    state: tauri::State<'_, AppState>,
    group_id: i64,
    name: String,
) -> Result<(), CommandError> {
    ensure_group_id(group_id)?;
    let name = normalize_group_name(&name)?;
    let engine = state.engine().await;
    engine.rename_label_group(group_id, &name)?;
    Ok(())
}

/// 开或关一个标签组。
#[tauri::command]
pub async fn set_label_group_enabled(
    state: tauri::State<'_, AppState>,
    group_id: i64,
    enabled: bool,
) -> Result<(), CommandError> {
    ensure_group_id(group_id)?;
    let engine = state.engine().await;
    engine.set_label_group_enabled(group_id, enabled)?;
    Ok(())
}

/// 改一个标签组的把握门槛，范围 0.50 到 0.99。
#[tauri::command]
pub async fn set_label_group_threshold(
    state: tauri::State<'_, AppState>,
    group_id: i64,
    threshold: f64,
) -> Result<(), CommandError> {
    ensure_group_id(group_id)?;
    if threshold.is_nan() || !(0.5..=0.99).contains(&threshold) {
        return Err(CommandError::input("把握门槛必须在 0.50 到 0.99 之间"));
    }
    let engine = state.engine().await;
    engine.set_label_group_threshold(group_id, threshold)?;
    Ok(())
}

/// 删除标签组；组内标签与该组所有邮件结果一并清掉。
#[tauri::command]
pub async fn delete_label_group(
    state: tauri::State<'_, AppState>,
    group_id: i64,
) -> Result<(), CommandError> {
    ensure_group_id(group_id)?;
    let engine = state.engine().await;
    engine.delete_label_group(group_id)?;
    Ok(())
}

/// 按给定顺序重排全部标签组；必须传全部组编号。
#[tauri::command]
pub async fn reorder_label_groups(
    state: tauri::State<'_, AppState>,
    group_ids: Vec<i64>,
) -> Result<(), CommandError> {
    let engine = state.engine().await;
    engine.reorder_label_groups(&group_ids)?;
    Ok(())
}

/// 在某个组里新增标签；颜色由后端按固定色板自动分配。
#[tauri::command]
pub async fn create_mail_label(
    state: tauri::State<'_, AppState>,
    group_id: i64,
    name: String,
) -> Result<MailLabelDto, CommandError> {
    ensure_group_id(group_id)?;
    let name = normalize_label_name(&name)?;
    let engine = state.engine().await;
    let label = engine.create_group_label(group_id, &name)?;
    Ok(MailLabelDto::from_label(&label))
}

/// 给组内标签改名；兜底标签也能改名。
#[tauri::command]
pub async fn rename_mail_label(
    state: tauri::State<'_, AppState>,
    group_id: i64,
    label_id: i64,
    name: String,
) -> Result<(), CommandError> {
    ensure_group_id(group_id)?;
    ensure_label_id(label_id)?;
    let name = normalize_label_name(&name)?;
    let engine = state.engine().await;
    engine.rename_group_label(group_id, label_id, &name)?;
    Ok(())
}

/// 修改组内标签颜色；只接受固定色板键，兜底标签拒绝修改。
#[tauri::command]
pub async fn set_mail_label_color(
    state: tauri::State<'_, AppState>,
    group_id: i64,
    label_id: i64,
    color: String,
) -> Result<(), CommandError> {
    ensure_group_id(group_id)?;
    ensure_label_id(label_id)?;
    let engine = state.engine().await;
    engine.set_group_label_color(group_id, label_id, color.trim())?;
    Ok(())
}

/// 删除组内标签；兜底标签拒绝删除，关联的邮件结果由外键级联清掉。
#[tauri::command]
pub async fn delete_mail_label(
    state: tauri::State<'_, AppState>,
    group_id: i64,
    label_id: i64,
) -> Result<(), CommandError> {
    ensure_group_id(group_id)?;
    ensure_label_id(label_id)?;
    let engine = state.engine().await;
    engine.delete_group_label(group_id, label_id)?;
    Ok(())
}

/// 按给定顺序重排某个组内的全部标签；必须传该组全部标签编号。
#[tauri::command]
pub async fn reorder_mail_labels(
    state: tauri::State<'_, AppState>,
    group_id: i64,
    label_ids: Vec<i64>,
) -> Result<(), CommandError> {
    ensure_group_id(group_id)?;
    let engine = state.engine().await;
    engine.reorder_group_labels(group_id, &label_ids)?;
    Ok(())
}

/// 指定或取消某个组内标签的兜底；同组最多一个，兜底颜色固定灰色。
#[tauri::command]
pub async fn set_mail_label_fallback(
    state: tauri::State<'_, AppState>,
    group_id: i64,
    label_id: i64,
    is_fallback: bool,
) -> Result<(), CommandError> {
    ensure_group_id(group_id)?;
    ensure_label_id(label_id)?;
    let engine = state.engine().await;
    engine.set_group_label_fallback(group_id, label_id, is_fallback)?;
    Ok(())
}
/// 手动设置某封邮件某组的结果；来源记 `manual`，该组从此锁定。
#[tauri::command]
pub async fn set_message_group_value(
    state: tauri::State<'_, AppState>,
    message_id: i64,
    group_id: i64,
    label_id: Option<i64>,
    score_value: Option<i64>,
) -> Result<(), CommandError> {
    let engine = state.engine().await;
    set_message_group_value_snapshot(&engine, message_id, group_id, label_id, score_value)
}

/// 清空某封邮件某组的结果并解锁，后续可以重判。
#[tauri::command]
pub async fn clear_message_group_value(
    state: tauri::State<'_, AppState>,
    message_id: i64,
    group_id: i64,
) -> Result<(), CommandError> {
    if message_id <= 0 {
        return Err(CommandError::input("邮件编号不合法"));
    }
    ensure_group_id(group_id)?;
    let engine = state.engine().await;
    engine.clear_message_group_value(message_id, group_id)?;
    Ok(())
}

/// 分类前的外发确认预览；正文本地没有就先联网下载一次，不发网络请求。
#[tauri::command]
pub async fn preview_classify_messages(
    state: tauri::State<'_, AppState>,
    message_ids: Vec<i64>,
) -> Result<ClassifyPreviewDto, CommandError> {
    if message_ids.is_empty() {
        return Err(CommandError::input("请先选择要分类的邮件"));
    }
    let engine = state.engine().await;
    let preview = engine.preview_classify_messages(&message_ids).await?;
    Ok(ClassifyPreviewDto::from_preview(preview))
}

/// 拿预览回来的令牌执行分类；令牌一次性，只能消费一次。
#[tauri::command]
pub async fn classify_messages(
    state: tauri::State<'_, AppState>,
    token: String,
) -> Result<Vec<ClassifiedMessageDto>, CommandError> {
    if token.trim().is_empty() {
        return Err(CommandError::input("缺少外发确认令牌"));
    }
    let engine = state.engine().await;
    let messages = engine.classify_messages(&token).await?;
    Ok(messages
        .iter()
        .map(|message| ClassifiedMessageDto {
            message_id: message.message_id,
            group_results: message.results.iter().map(GroupResultDto::from_result).collect(),
        })
        .collect())
}
#[cfg(test)]
mod tests {
    use super::{
        clamp_ui_zoom, create_label_group_snapshot, default_account_proxy, is_external_link,
        label_groups_snapshot, migrate_classify_confidence, parse_ai_provider_kind,
        set_message_group_value_snapshot, strip_verbatim_prefix, AiProviderDraftDto, AiProviderDto,
        MailLabelDto,
    };
    use crate::settings::AppSettings;
    use mail_core::{AiProviderKind, AiProviderView, AiThinkingLevel, MailEngine};
    use mail_domain::account::AccountProxyMode;

    /// 建一个临时引擎，跑命令层抽出来的组逻辑。
    fn test_engine(dir: &std::path::Path) -> MailEngine {
        MailEngine::initialize_with_secrets(dir, std::sync::Arc::new(mail_core::MemorySecretStore::new()))
            .expect("初始化引擎")
    }

    #[test]
    fn command_ai_provider_keeps_decision_api() {
        let draft = AiProviderDraftDto {
            id: None,
            label: "StartLux".to_string(),
            kind: "decision_api".to_string(),
            base_url: "https://api.bamboonode.dev/v1/decisions".to_string(),
            default_model: "startlux-decision-27b-autothink".to_string(),
            models: vec!["startlux-decision-27b-autothink".to_string()],
            thinking_level: "off".to_string(),
            enabled: true,
            proxy: default_account_proxy(),
        };
        let input = draft.to_input().expect("通用决策站点应能提交");
        assert_eq!(input.kind, AiProviderKind::DecisionApi);

        let mut invalid = draft;
        invalid.kind = "unknown".to_string();
        let error = invalid.to_input().expect_err("未知站点类型应被拒");
        assert!(error.message.contains("decision_api"), "{}", error.message);

        let dto = AiProviderDto::from_view(&AiProviderView {
            id: 1,
            label: "StartLux".to_string(),
            kind: AiProviderKind::DecisionApi,
            base_url: "https://api.bamboonode.dev/v1/decisions".to_string(),
            default_model: "startlux-decision-27b-autothink".to_string(),
            models: vec!["startlux-decision-27b-autothink".to_string()],
            thinking_level: AiThinkingLevel::Off,
            enabled: true,
            proxy: AccountProxyMode::Direct,
            has_key: true,
            local: false,
        });
        assert_eq!(dto.supported_functions, vec!["classify"]);
    }
    #[test]
    fn command_test_ai_provider_rejects_unknown_kind_with_decision_api() {
        // `test_ai_provider` 需要 Tauri 的 State；这里直接测它进入网络逻辑前共用的解析函数。
        let error = parse_ai_provider_kind("unknown").expect_err("未知站点类型应被拒");
        assert!(error.message.contains("decision_api"), "{}", error.message);
    }
    #[test]
    fn label_group_commands_round_trip() {
        let dir = tempfile::tempdir().expect("临时目录");
        let engine = test_engine(dir.path());

        // 建组：默认关着、选择题默认门槛 0.75。
        // 注意：迁移已经建好「内容分类」组，这里换一个名字避免重名。
        let created = create_label_group_snapshot(&engine, "主题分类", "choice", None, None).expect("建组");
        assert_eq!(created.name, "主题分类");
        assert_eq!(created.kind, "choice");
        assert!(!created.enabled);
        assert!(created.labels.is_empty());

        // 列表能读到刚建的组。
        let listed = label_groups_snapshot(&engine).expect("列表");
        let found = listed
            .iter()
            .find(|group| group.id == created.id)
            .expect("列表里应有刚建的组");
        assert_eq!(found.name, "主题分类");

        // 改名、开组、改门槛都生效。
        engine.rename_label_group(created.id, "用途分类").expect("改名");
        engine.set_label_group_enabled(created.id, true).expect("开组");
        engine.set_label_group_threshold(created.id, 0.9).expect("改门槛");
        let listed = label_groups_snapshot(&engine).expect("再列表");
        let found = listed
            .iter()
            .find(|group| group.id == created.id)
            .expect("列表里应有改过的组");
        assert_eq!(found.name, "用途分类");
        assert!(found.enabled);
        assert!((found.confidence_threshold - 0.9).abs() < 1e-9);

        // 删组后列表里不再有这个编号。
        engine.delete_label_group(created.id).expect("删组");
        let listed = label_groups_snapshot(&engine).expect("列表");
        assert!(listed.iter().all(|group| group.id != created.id));
    }

    #[test]
    fn old_threshold_migrates_into_content_group_once() {
        let dir = tempfile::tempdir().expect("临时目录");
        let engine = test_engine(dir.path());
        let mut settings = AppSettings {
            classify_confidence_percent: 80,
            ..AppSettings::default()
        };
        assert!(!settings.classify_confidence_migrated, "默认还没搬过");

        // 第一次跑：老门槛 80 → 内容分类组 0.80，标记置位。
        assert!(migrate_classify_confidence(&engine, &mut settings));
        assert!(settings.classify_confidence_migrated);
        let content = engine
            .list_label_groups()
            .expect("列表")
            .into_iter()
            .find(|group| group.name == "内容分类")
            .expect("应有内容分类组");
        assert!((content.confidence_threshold - 0.8).abs() < 1e-9);

        // 用户后来把门槛改成 0.6，再跑一次不能覆盖。
        engine.set_label_group_threshold(content.id, 0.6).expect("改门槛");
        assert!(!migrate_classify_confidence(&engine, &mut settings));
        let content = engine
            .list_label_groups()
            .expect("再列表")
            .into_iter()
            .find(|group| group.name == "内容分类")
            .expect("应有内容分类组");
        assert!((content.confidence_threshold - 0.6).abs() < 1e-9);
    }

    #[test]
    fn set_message_group_value_rejects_foreign_label() {
        let dir = tempfile::tempdir().expect("临时目录");
        let engine = test_engine(dir.path());
        let group_a = engine
            .create_label_group("主题分类", "choice", None, None)
            .expect("建 A 组");
        let group_b = engine
            .create_label_group("优先级", "choice", None, None)
            .expect("建 B 组");
        let label_a = engine.create_group_label(group_a.id, "账单").expect("加标签");

        // 拿 A 组的标签往 B 组写：要报错，且是中文提示。
        let error = set_message_group_value_snapshot(&engine, 1, group_b.id, Some(label_a.id), None)
            .expect_err("跨组写标签必须报错");
        assert!(error.message.contains("不属于该标签组"), "{}", error.message);
    }

    #[test]
    fn label_dto_never_contains_secret_fields() {
        let dto = MailLabelDto {
            id: 1,
            group_id: 1,
            name: "账单".to_string(),
            color: "orange".to_string(),
            sort_order: 10,
            is_fallback: false,
        };
        let text = serde_json::to_string(&dto).expect("序列化");
        assert!(!text.contains("api_key"));
        assert!(!text.contains("secret"));
        assert!(text.contains("orange"));
    }

    #[test]
    fn only_absolute_http_https_mailto_links_are_opened() {
        assert!(is_external_link("http://example.com"));
        assert!(is_external_link("https://example.com/a?b=c"));
        assert!(is_external_link("HTTPS://Example.com/A"));
        assert!(is_external_link("mailto:someone@example.com"));

        // 正文是不可信内容：别的协议一律不放行。
        assert!(!is_external_link("file:///C:/Windows/System32"));
        assert!(!is_external_link("javascript:alert(1)"));
        assert!(!is_external_link("ms-msdt:/id"));
        assert!(!is_external_link("/relative/path"));
        assert!(!is_external_link("#anchor"));
        assert!(!is_external_link("http://"));
        assert!(!is_external_link("https://"));
        assert!(!is_external_link("mailto:"));
        assert!(!is_external_link(""));
    }

    #[test]
    fn ui_zoom_is_clamped_to_allowed_range() {
        assert_eq!(clamp_ui_zoom(1.0), 1.0);
        // 太低 / 太高都夹回边界，别把界面缩没或撑爆。
        assert_eq!(clamp_ui_zoom(0.1), 0.5);
        assert_eq!(clamp_ui_zoom(9.0), 3.0);
        // 非法值退回 100%。
        assert_eq!(clamp_ui_zoom(f64::NAN), 1.0);
        assert_eq!(clamp_ui_zoom(f64::INFINITY), 1.0);
    }

    #[test]
    fn verbatim_prefix_is_stripped_for_display() {
        // 盘符路径：只去掉前缀，保留反斜杠。
        assert_eq!(strip_verbatim_prefix(r"\\?\D:\File\mails"), r"D:\File\mails");
        assert_eq!(
            strip_verbatim_prefix(r"\\?\D:\File\mails\downloads"),
            r"D:\File\mails\downloads"
        );
        // 网络路径：\\?\UNC\server\share 还原成 \\server\share。
        assert_eq!(strip_verbatim_prefix(r"\\?\UNC\srv\share"), r"\\srv\share");
        // 本来就是普通路径：原样返回。
        assert_eq!(strip_verbatim_prefix(r"D:\File\mails"), r"D:\File\mails");
        assert_eq!(strip_verbatim_prefix(""), "");
    }
    #[test]
    fn 标签组与标签名的校验拒绝空白超长与冒号() {
        let dir = tempfile::tempdir().expect("临时目录");
        let engine = test_engine(dir.path());

        // 只有空白的组名（含换行）当空名拒掉。
        let blank = create_label_group_snapshot(&engine, "  \n  ", "choice", None, None)
            .expect_err("纯空白组名应被拒");
        assert!(blank.message.contains("空"), "{}", blank.message);

        // 含英文冒号拒掉，避免和 tag: 搜索解析打架。
        let colon = create_label_group_snapshot(&engine, "项目:类型", "choice", None, None)
            .expect_err("含冒号组名应被拒");
        assert!(colon.message.contains("冒号"), "{}", colon.message);

        // 超过 64 个字符拒掉。
        let long_name = "很长".repeat(40);
        let long = create_label_group_snapshot(&engine, &long_name, "choice", None, None)
            .expect_err("超长组名应被拒");
        assert!(
            long.message.contains("64") || long.message.contains("字符"),
            "{}",
            long.message
        );

        // 首尾空白会被规整掉，正常名字照样能建。
        let group = create_label_group_snapshot(&engine, "  主题分类\n", "choice", None, None)
            .expect("首尾空白应被规整");
        assert_eq!(group.name, "主题分类");

        // 标签名同样：纯空白、超长都拒；正常名字能加。
        assert!(
            engine.create_group_label(group.id, " \n ").is_err(),
            "纯空白标签名应被拒"
        );
        assert!(
            engine.create_group_label(group.id, &"长".repeat(65)).is_err(),
            "超长标签名应被拒"
        );
        let label = engine
            .create_group_label(group.id, "  账单\n")
            .expect("正常标签应能加");
        assert_eq!(label.name, "账单");
    }
}
