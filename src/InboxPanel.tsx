//! 统一收件箱面板（Wave 3 起，Wave 5 加搜索与写信入口）。
//!
//! 三栏骨架：左栏账号 / 文件夹，中栏列表（含搜索结果），右栏读信或写信窗格。
//! 数据都来自外壳的只读命令；这里不接触凭据，正文交给独立的读信组件渲染。
//! 正文与搜索片段一律当普通文本处理，绝不注入 HTML。

import { listen } from "@tauri-apps/api/event";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { createPortal } from "react-dom";

import {
  api,
  describeError,
  type Account,
  type AccountInboxSummary,
  type ClassifyPreview,
  type ComposeParticipant,
  type GroupResult,
  type InboxFolder,
  type InboxMessage,
  type InboxQuery,
  type GitHubLoginView,
  type InboxSummary,
  type InboxThread,
  type LabelGroup,
  type SearchHit,
  type SearchScope,
  type SnippetSegment,
  type SyncStatus,
} from "./api";
import AccountRailButton from "./AccountRailButton";
import type { AccountSetupPromptMode } from "./accountSetupPrompt";
import AppTitleBar, { AppBrand } from "./AppTitleBar";
import ComposePanel, { type ComposeRequest } from "./ComposePanel";
import MessageReader from "./MessageReader";
import { GroupPills } from "./labelPill";
import MessageClassificationMenu from "./MessageClassificationMenu";
import FlagButton from "./FlagButton";
import { useMailSelection, type ActivateMail, type MailAction } from "./useMailSelection";
import AccountDialog from "./AccountDialog";
import PaneResizer from "./PaneResizer";
import {
  COMPOSE_MIN_WIDTH,
  DEFAULT_PANE_WIDTHS,
  READER_MIN_WIDTH,
  RESIZER_WIDTH,
  SIDEBAR_LIMITS,
  isSidebarCompact,
  usePaneWidths,
} from "./usePaneWidths";
import { t } from "./i18n";

/** 每页条数；外壳上限是 500。 */
const PAGE_SIZE = 200;

/** 搜索框的简短提示。 */
export const SEARCH_PLACEHOLDER = "搜索邮件";

/** 输入或删除文字后稍等片刻再查，避免每按一个键都打一次本地库。 */
const SEARCH_DEBOUNCE_MS = 300;

/** 一次搜索实际提交的条件；翻页时沿用这一份，不混入输入框里尚未提交的新内容。 */
type ReadFilter = "any" | "unread" | "read";
type AttachmentFilter = "any" | "with" | "without";
type DateRange = "any" | "7d" | "30d" | "1y";

type SearchCriteria = {
  raw: string;
  scope: SearchScope;
  readState: ReadFilter;
  attachmentState: AttachmentFilter;
  flaggedOnly: boolean;
  dateRange: DateRange;
};

const DEFAULT_SEARCH_CRITERIA: SearchCriteria = {
  raw: "",
  scope: "mail",
  readState: "any",
  attachmentState: "any",
  flaggedOnly: false,
  dateRange: "any",
};

const SEARCH_SCOPES: ReadonlyArray<{ value: SearchScope; label: string }> = [
  { value: "mail", label: "邮件" },
  { value: "content", label: "邮件内容" },
];

/** 时间范围换算成天数；用于算“最近 N 天”的起点。 */
const DATE_RANGE_DAYS: Record<Exclude<DateRange, "any">, number> = {
  "7d": 7,
  "30d": 30,
  "1y": 365,
};

/** 把时间范围换成 ISO 时间起点；不限期返回 undefined。 */
function dateFromForRange(range: DateRange): string | undefined {
  if (range === "any") return undefined;
  const days = DATE_RANGE_DAYS[range];
  return new Date(Date.now() - days * 86_400_000)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
}

/** 有文字或至少选了一个筛选条件才算一次有效搜索。 */
function hasSearchCriteria(criteria: SearchCriteria): boolean {
  return (
    criteria.raw !== "" ||
    criteria.readState !== "any" ||
    criteria.attachmentState !== "any" ||
    criteria.flaggedOnly ||
    criteria.dateRange !== "any"
  );
}

/**
 * 搜索浮层里的下拉框：点开弹出带勾选的菜单，选中项前面打勾，样式对齐系统文件类型菜单。
 */
function SearchSelect({
  ariaLabel,
  caption,
  value,
  options,
  open,
  onToggle,
  onSelect,
}: {
  ariaLabel: string;
  caption?: string;
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  open: boolean;
  onToggle: () => void;
  onSelect: (value: string) => void;
}) {
  const current = options.find((option) => option.value === value);
  return (
    <div className="search-select" data-search-select>
      <button
        type="button"
        className={open ? "search-select-button is-open" : "search-select-button"}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={onToggle}
      >
        {caption ? <span className="search-select-caption">{caption}</span> : null}
        <span className="search-select-value">{current ? current.label : ""}</span>
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="m7 9 5 5 5-5" />
        </svg>
      </button>
      {open ? (
        <div className="search-select-menu" role="menu" aria-label={ariaLabel}>
          {options.map((option) => {
            const selected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                className={selected ? "search-select-option is-selected" : "search-select-option"}
                aria-pressed={selected}
                onClick={() => onSelect(option.value)}
              >
                <span className="search-select-check" aria-hidden="true">
                  {selected ? (
                    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                      <path d="m5 12 5 5 9-11" />
                    </svg>
                  ) : null}
                </span>
                <span className="search-select-option-label">{option.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/** 列表里的一行：线程、平铺邮件、展开出来的子邮件，或一条搜索命中。 */
export type InboxRow =
  | { kind: "thread"; key: string; thread: InboxThread }
  | { kind: "message"; key: string; message: InboxMessage }
  | { kind: "thread-message"; key: string; message: InboxMessage }
  | { kind: "search"; key: string; hit: SearchHit };

/**
 * 列表行的初始估值和最小高度，保留现有密度。
 * 渲染后以实际内容高度更新位置，字号、字体和摘要变化时继续测量。
 */
export function inboxRowHeight(kind: InboxRow["kind"]): number {
  if (kind === "thread") return 40;
  if (kind === "thread-message") return 92;
  if (kind === "search") return 96;
  return 73;
}

/** 文件夹归类的中文名。 */
const FOLDER_KIND_LABEL: Record<string, string> = {
  inbox: "收件箱",
  sent: "已发送",
  draft: "草稿箱",
  trash: "已删除",
  junk: "垃圾邮件",
  custom: "自定义",
};

/**
 * 文件夹显示名：服务器给的展示名优先，只有 INBOX 这种纯英文占位名才回退到中文归类名。
 * 这样「广告邮件」不会被分类名「垃圾邮件」顶掉，左侧也不会出现两个同名文件夹。
 */
export function folderLabel(folder: InboxFolder): string {
  const path = folder.fullPath.trim();
  if (path && path.toUpperCase() !== "INBOX") return path;
  const kindLabel = FOLDER_KIND_LABEL[folder.kind];
  return kindLabel === undefined ? path : t(kindLabel);
}

/**
 * 左侧一条文件夹项：真文件夹，或者「红旗邮件」这条虚拟入口。
 *
 * 「红旗邮件」不落在服务器上，是按账号把所有标红的邮件收在一起看，
 * 所以它只在界面上存在，不占 folder 表。
 */
export type SidebarEntry =
  | { kind: "folder"; folder: InboxFolder }
  | { kind: "flagged"; accountId: number };

/**
 * 把一个账号的文件夹排成左侧顺序：文件夹照原样，
 * 只在「收件箱」后面插一条「红旗邮件」；账号没有收件箱时补在最后。
 */
export function accountSidebarEntries(
  folders: readonly InboxFolder[],
  accountId: number,
): SidebarEntry[] {
  const entries: SidebarEntry[] = [];
  let inserted = false;
  for (const folder of folders) {
    if (folder.accountId !== accountId) continue;
    entries.push({ kind: "folder", folder });
    if (folder.kind === "inbox") {
      entries.push({ kind: "flagged", accountId });
      inserted = true;
    }
  }
  if (!inserted) entries.push({ kind: "flagged", accountId });
  return entries;
}

/**
 * 顶部统一区的入口：收件箱 / 未读 / 红旗 / 草稿 / 已发送 / 垃圾邮件 / 已删除。
 *
 * 参考图里的「所有最近查看」按用户要求不做，所以这里没有那一项。
 */
export type UnifiedView =
  | "inbox"
  | "unread"
  | "flagged"
  | "draft"
  | "sent"
  | "junk"
  | "trash";

/** 顶部统一区的入口顺序，照着参考图来。 */
export const UNIFIED_VIEWS: ReadonlyArray<{ id: UnifiedView; label: string }> = [
  { id: "inbox", label: "收件箱" },
  { id: "unread", label: "未读邮件" },
  { id: "flagged", label: "红旗邮件" },
  { id: "draft", label: "草稿箱" },
  { id: "sent", label: "已发送" },
  { id: "junk", label: "垃圾邮件" },
  { id: "trash", label: "已删除" },
];

/** 统一入口和账号文件夹共用装饰图标：未知类型显示普通文件夹。 */
function SidebarEntryIcon({ kind }: { kind: string }) {
  const iconProps = {
    viewBox: "0 0 24 24",
    className: "sidebar-view-icon",
    "aria-hidden": "true",
    focusable: "false",
  } as const;

  switch (kind) {
    case "inbox":
      return (
        <svg {...iconProps}>
          <path d="M4 5h16v14H4z" />
          <path d="M4 9h4l2 2h4l2-2h4" />
        </svg>
      );
    case "unread":
      return (
        <svg {...iconProps}>
          <path d="M4 10h16v9H4z" />
          <path d="m4 10 8 6 8-6" />
          <path d="m4 10 5-5h6l5 5" />
        </svg>
      );
    case "flagged":
      return (
        <svg {...iconProps}>
          <path d="M6 21V4" />
          <path d="M6 4h11l-2.5 3.5L17 11H6" />
          <path className="sidebar-view-icon-flag" d="M14 4h3v4" />
        </svg>
      );
    case "draft":
      return (
        <svg {...iconProps}>
          <path d="M5 3h9l5 5v13H5z" />
          <path d="M14 3v5h5M8 13h7M8 17h5" />
        </svg>
      );
    case "sent":
      return (
        <svg {...iconProps}>
          <path d="m21 3-7 18-4-7-7-4 18-7Z" />
          <path d="m10 14 11-11" />
        </svg>
      );
    case "junk":
      return (
        <svg {...iconProps}>
          <path d="M12 3 20 6v5c0 5-3.5 8-8 10-4.5-2-8-5-8-10V6l8-3Z" />
          <path d="M12 8v5M12 16h.01" />
        </svg>
      );
    case "trash":
      return (
        <svg {...iconProps}>
          <path d="M4 7h16M9 4h6l1 3H8l1-3Z" />
          <path d="m7 7 1 14h8l1-14" />
          <path d="M10 11v6M14 11v6" />
        </svg>
      );
    case "add":
      return (
        <svg {...iconProps}>
          <path d="M12 5v14M5 12h14" />
        </svg>
      );
    default:
      return (
        <svg {...iconProps}>
          <path d="M3 7V5h6l2 2h10v13H3V7Z" />
          <path d="M3 10h18" />
        </svg>
      );
  }
}

/** 某一类文件夹（草稿、已发送、垃圾邮件、已删除）在各账号下的邮件合计。 */
export function folderKindMessageCount(
  folders: readonly InboxFolder[],
  kind: string,
): number {
  return folders
    .filter((folder) => folder.kind === kind)
    .reduce((sum, folder) => sum + folder.messageCount, 0);
}

/**
 * 列表空着时该说什么。
 *
 * 已经配了账号还说「先去配置账号」很误导，所以这里只在一个账号都没有时才提配置。
 */
export function inboxEmptyHint(options: {
  searchMode: boolean;
  flaggedView: boolean;
  hasAccounts: boolean;
}): string {
  if (options.searchMode) return t("没有找到匹配的邮件。");
  if (options.flaggedView) return t("还没有标红的邮件。在列表里点星星就能标红。");
  if (!options.hasAccounts) return t("这里还没有邮件。先在「账号与代理」里配置账号并同步。");
  return t("这里还没有邮件。");
}

function syncFailed(status: SyncStatus): boolean {
  return status.needsReauth || status.state === "error" || status.state === "needs_reauth";
}

function syncWorking(state: SyncStatus["state"]): boolean {
  return state === "connecting" || state === "syncing" || state === "backfilling";
}

/** 多账号时，刷新按钮的提示优先说明错误，再说明同步进度。 */
export function worstSyncStatus(list: SyncStatus[]): SyncStatus | undefined {
  if (list.length === 0) return undefined;
  const rank = (status: SyncStatus): number => {
    if (syncFailed(status)) return 0;
    if (syncWorking(status.state)) return 1;
    if (status.state === "idle" || status.state === "idle_waiting") return 2;
    return 3;
  };
  let worst = list[0];
  for (const status of list) {
    if (rank(status) < rank(worst)) worst = status;
  }
  return worst;
}

/** 刷新按钮悬停时，逐个列出邮箱的进度和错误。 */
function syncAccountTitle(status: SyncStatus): string {
  const parts = [t("账号 {0}", [status.email]), t("状态 {0}", [status.stateLabel])];
  if (status.total > 0) parts.push(t("进度 {0}/{1}", [status.progress, status.total]));
  else if (status.progress > 0) parts.push(t("已处理 {0} 封", [status.progress]));
  if (status.message) parts.push(status.message);
  return parts.join(t("；"));
}

/** 总数未齐时不显示局部合计。 */
export function syncSummaryText(
  status: SyncStatus,
  statuses: readonly SyncStatus[] = [status],
): string {
  if (statuses.length === 0 || statuses.some((item) => item.total <= 0)) return status.stateLabel;
  const progress = statuses.reduce((sum, item) => sum + item.progress, 0);
  const total = statuses.reduce((sum, item) => sum + item.total, 0);
  return `${status.stateLabel} ${progress}/${total}`;
}

/**
 * 判断这次同步状态是否该刷新列表：新账号第一次出现（可能已经同步完），
 * 或账号从连接 / 拉取态进入等待、出错、停止等稳定态。
 */
export function syncJustSettled(
  previous: ReadonlyMap<number, SyncStatus["state"]>,
  list: SyncStatus[],
): boolean {
  return list.some((status) => {
    const before = previous.get(status.accountId);
    if (syncWorking(status.state)) return false;
    return before === undefined || syncWorking(before);
  });
}

/** 把时间整理成列表里的短文本：今天只给时分，昨天给「昨天」，更早给月日。 */
export function formatListTime(iso: string, now: Date = new Date()): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;

  const startOfDay = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const dayDiff = Math.round((startOfDay(now) - startOfDay(date)) / 86400000);
  if (dayDiff <= 0) {
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }
  if (dayDiff === 1) return t("昨天");
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${mm}-${dd}`;
}

/** 把线程 / 邮件列表铺平成虚拟滚动的行；展开的线程把子邮件插在自己后面。 */
export function flattenInboxRows(
  threads: InboxThread[],
  messages: InboxMessage[],
  threadMode: boolean,
  expanded: ReadonlySet<string>,
  children: ReadonlyMap<string, readonly InboxMessage[]>,
): InboxRow[] {
  if (!threadMode) {
    return messages.map((message) => ({
      kind: "message" as const,
      key: `m-${message.id}`,
      message,
    }));
  }
  const rows: InboxRow[] = [];
  for (const thread of threads) {
    const key = `${thread.accountId}:${thread.threadKey}`;
    rows.push({ kind: "thread" as const, key, thread });
    if (!expanded.has(key)) continue;
    for (const message of children.get(key) ?? []) {
      rows.push({
        kind: "thread-message" as const,
        key: `${key}:${message.id}`,
        message,
      });
    }
  }
  return rows;
}

/** 把一批搜索命中铺平成虚拟滚动的行。 */
export function searchRows(hits: SearchHit[]): InboxRow[] {
  return hits.map((hit) => ({ kind: "search" as const, key: `s-${hit.message.id}`, hit }));
}

/**
 * 邮件行的键盘操作：回车 / 空格打开当前行，上下方向键在可见行之间搬焦点。
 * 虚拟列表只渲染可视行，所以方向键先在当前屏能到的行内移动。
 */
function handleRowKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  onActivate: ActivateMail,
): void {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    onActivate(event);
    return;
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const current = event.currentTarget;
  const scope = current.closest(".inbox-scroll") ?? document;
  const rows = Array.from(scope.querySelectorAll<HTMLElement>(".inbox-row[tabindex]"));
  const index = rows.indexOf(current);
  if (index < 0) return;
  const next = event.key === "ArrowDown" ? rows[index + 1] : rows[index - 1];
  next?.focus();
}
/** 列表行的发件人文本。 */
function senderText(message: InboxMessage): string {
  return message.fromName.trim() !== "" ? message.fromName : message.fromAddr;
}

/** 把搜索片段渲染成纯文本；命中处用 mark 标出来，其余原样，绝不注入 HTML。 */
export function SnippetText({ segments }: { segments: SnippetSegment[] }) {
  return (
    <span className="inbox-snippet">
      {segments.map((segment, index) =>
        segment.highlighted ? (
          <mark key={index}>{segment.text}</mark>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </span>
  );
}

/** 一行邮件（平铺行、子邮件行共用）。 */
function MessageRow({
  message,
  child,
  selected,
  onOpen,
  onToggleFlag,
  onLabelClick,
}: {
  message: InboxMessage;
  child?: boolean;
  selected?: boolean;
  onOpen?: ActivateMail;
  onToggleFlag?: (message: InboxMessage) => void;
  onLabelClick?: (result: GroupResult) => void;
}) {
  const className = ["inbox-row", child ? "inbox-row-child" : "", selected ? "inbox-row-selected" : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <div
      className={className}
      data-read={message.isRead ? "true" : "false"}
      aria-pressed={selected}
      onClick={onOpen}
      role={onOpen ? "button" : undefined}
      tabIndex={onOpen === undefined ? undefined : 0}
      onKeyDown={
        onOpen === undefined ? undefined : (event) => handleRowKeyDown(event, onOpen)
      }
    >
      <span className="dot" style={{ background: message.accountColor || "#888" }} />
      <div className="inbox-row-main">
        <div className="inbox-row-top">
          <span className="inbox-row-sender">{senderText(message)}</span>
          <GroupPills results={message.groupResults} onClick={onLabelClick} />
          <span className="inbox-row-time">{formatListTime(message.dateUtc)}</span>
        </div>
        <div className="inbox-row-bottom">
          <span className="inbox-row-subject">{message.subject || t("（无主题）")}</span>
          <span className="inbox-row-marks">
            {message.hasAttachments && <span title={t("有附件")}>📎</span>}
            {onToggleFlag && (
              <FlagButton flagged={message.isFlagged} onToggle={() => onToggleFlag(message)} />
            )}
          </span>
        </div>
        {child && (
          <div className="inbox-row-sub">
                         {t("来自 ")}{message.accountName || message.accountEmail}
          </div>
        )}
      </div>
    </div>
  );
}

/** 一条搜索结果行：邮件摘要加高亮片段。 */
function SearchResultRow({
  hit,
  selected,
  onOpen,
  onToggleFlag,
  onLabelClick,
}: {
  hit: SearchHit;
  selected?: boolean;
  onOpen: ActivateMail;
  onToggleFlag?: (message: InboxMessage) => void;
  onLabelClick?: (result: GroupResult) => void;
}) {
  const message = hit.message;
  const className = ["inbox-row", selected ? "inbox-row-selected" : ""].filter(Boolean).join(" ");
  return (
    <div
      className={className}
      data-read={message.isRead ? "true" : "false"}
      aria-pressed={selected}
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(event) => handleRowKeyDown(event, onOpen)}
    >
      <span className="dot" style={{ background: message.accountColor || "#888" }} />
      <div className="inbox-row-main">
        <div className="inbox-row-top">
          <span className="inbox-row-sender">{senderText(message)}</span>
          <GroupPills results={message.groupResults} onClick={onLabelClick} />
          <span className="inbox-row-time">{formatListTime(message.dateUtc)}</span>
        </div>
        <div className="inbox-row-bottom">
          <span className="inbox-row-subject">{message.subject || t("（无主题）")}</span>
          <span className="inbox-row-marks">
            {message.hasAttachments && <span title={t("有附件")}>📎</span>}
            {onToggleFlag && (
              <FlagButton flagged={message.isFlagged} onToggle={() => onToggleFlag(message)} />
            )}
            <span className="inbox-account-chip">{message.accountName || message.accountEmail}</span>
          </span>
        </div>
        {hit.snippet.length > 0 && (
          <div className="inbox-row-snippet">
            <SnippetText segments={hit.snippet} />
          </div>
        )}
      </div>
    </div>
  );
}

/** 会话分组标题：只负责显示发件方、封数和展开状态，邮件详情留给子行。 */
function ThreadRow({
  thread,
  expanded,
  onToggle,
}: {
  thread: InboxThread;
  expanded: boolean;
  onToggle: () => void;
}) {
  const sender = senderText(thread.latest);
  return (
    <div
      className="inbox-row inbox-row-thread"
      data-read={thread.unreadCount > 0 ? "false" : "true"}
      role="button"
      aria-label={`${sender} ${t("共 {0} 封", [thread.messageCount])}`}
      aria-expanded={expanded}
      onClick={onToggle}
      tabIndex={0}
      onKeyDown={(event) => handleRowKeyDown(event, onToggle)}
    >
      <svg className="thread-arrow" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
        <path d="m5 3 4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span className="inbox-thread-sender" title={sender}>{sender}</span>
      <span className="thread-count">{t("共 {0} 封", [thread.messageCount])}</span>
    </div>
  );
}

/** 从通讯录等别处发起的一次写信请求：这里只需要预填收件人。 */
export interface InboxComposeSeed {
  /** 要填进「收件人」的人。 */
  to: ComposeParticipant[];
}

type InboxPanelProps = {
  /** 外壳递进来的写信请求；非空时打开写信窗格并预填收件人。 */
  composeSeed?: InboxComposeSeed;
  /** 请求被消费后的回调，让外壳清空，避免重复打开。 */
  onComposeSeedConsumed?: () => void;
  /** 系统通知被点击时，让外壳切回收件箱。 */
  onNotificationOpen?: () => void;
  /** 邮箱栏底部账号入口的资料。 */
  githubProfile?: GitHubLoginView | null;
  /** 设置同步导入账号后由外层递增，触发邮箱栏和邮件列表重读。 */
  accountsVersion?: number;
  /** 自动打开添加邮箱：仅在初次安装缺账号时弹一次。 */
  autoOpenAccountSetupMode?: AccountSetupPromptMode | null;
  /** 自动添加邮箱请求已处理，通知外层清掉，避免重复触发。 */
  onAutoOpenAccountSetupHandled?: () => void;
  /** 顶栏「通讯录」入口。 */
  onOpenContacts?: () => void;
  /** 邮箱栏底部设置齿轮。 */
  onOpenSettings?: () => void;
  /** 邮箱栏底部账号头像；打开「同步」分类。 */
  onOpenSyncSettings?: () => void;
  /** 设置打开时，再点齿轮或点邮箱目录就回到邮件列表。 */
  onCloseSettings?: () => void;
  /** 设置是否替换右侧邮件列表和读信区。 */
  settingsOpen?: boolean;
  /** 设置内容常驻挂载，关闭时只隐藏，避免丢掉未保存的表单。 */
  settingsContent?: ReactNode;
};

/** 统一收件箱面板。 */
export default function InboxPanel({
  composeSeed,
  onComposeSeedConsumed,
  onNotificationOpen,
  githubProfile = null,
  accountsVersion = 0,
  autoOpenAccountSetupMode = null,
  onAutoOpenAccountSetupHandled,
  onOpenContacts,
  onOpenSettings,
  onOpenSyncSettings,
  onCloseSettings,
  settingsOpen = false,
  settingsContent,
}: InboxPanelProps) {
  const [summary, setSummary] = useState<InboxSummary>();
  const [folders, setFolders] = useState<InboxFolder[]>([]);
  const [selectedAccount, setSelectedAccount] = useState<number>();
  const [selectedFolder, setSelectedFolder] = useState<InboxFolder>();
  const [threadMode, setThreadMode] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  // 左侧「红旗邮件」虚拟入口是否选中；它按账号看全部标红邮件。
  const [flaggedView, setFlaggedView] = useState(false);
  // 顶部统一区选中的是哪一个入口。
  const [unifiedView, setUnifiedView] = useState<UnifiedView>("inbox");
  // 左侧展开的账号集合：点一下展开，再点一下收起，多个账号可以同时展开。
  const [expandedAccounts, setExpandedAccounts] = useState<Set<number>>(new Set());

  const [threads, setThreads] = useState<InboxThread[]>([]);
  const [messages, setMessages] = useState<InboxMessage[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  // 删除账号或设置同步导入账号后，即使查询条件没变，也重新读取列表。
  const [accountRevision, setAccountRevision] = useState(0);
  // 记住上次处理过的导入版本，避免首次挂载时多刷一次。
  const loadedAccountsVersion = useRef(accountsVersion);
  const [error, setError] = useState<string>();

  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [children, setChildren] = useState<Map<string, InboxMessage[]>>(new Map());
  const [selectedMessage, setSelectedMessage] = useState<InboxMessage>();
  const readingRequest = useRef(0);
  const [notificationError, setNotificationError] = useState<string>();
  // 一次性短提示，例如「未读筛选下已移出列表」。
  const [statusNote, setStatusNote] = useState("");
  // 批量标为已读进行中，挡住重复触发。
  const [bulkReadBusy, setBulkReadBusy] = useState(false);

  // 短提示只停留 3 秒；新提示会让旧计时自动失效。
  useEffect(() => {
    if (!statusNote) return;
    const timer = window.setTimeout(() => setStatusNote(""), 3000);
    return () => window.clearTimeout(timer);
  }, [statusNote]);

  // 搜索相关状态：输入值、已提交的查询、命中结果与深拉提示。
  const [searchInput, setSearchInput] = useState("");
  const [searchRaw, setSearchRaw] = useState("");
  const [searchActive, setSearchActive] = useState(false);
  const [searchScope, setSearchScope] = useState<SearchScope>("mail");
  const [searchReadState, setSearchReadState] = useState<ReadFilter>("any");
  const [searchAttachmentState, setSearchAttachmentState] = useState<AttachmentFilter>("any");
  const [searchFlaggedOnly, setSearchFlaggedOnly] = useState(false);
  const [searchDateRange, setSearchDateRange] = useState<DateRange>("any");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string>();
  const [searchNote, setSearchNote] = useState("");
  // 输入框空白时显示搜索范围和筛选浮层；一有文字就收起。
  const [searchOptionsOpen, setSearchOptionsOpen] = useState(false);
  // 浮层里当前展开的下拉框：状态、附件、时间、红旗各是一个带勾选菜单的下拉框。
  const [openSelect, setOpenSelect] = useState<
    "read" | "attachment" | "date" | "flagged" | null
  >(null);
  const [searchOptionsPosition, setSearchOptionsPosition] = useState<{
    top: number;
    left: number;
    width: number;
  }>();
  // 清空后忽略尚未返回的旧搜索，避免结果重新出现。
  const searchRequest = useRef(0);
  const searchInFlight = useRef(false);
  const searchDebounceRef = useRef<number | undefined>(undefined);
  const hitsRef = useRef<SearchHit[]>([]);
  const submittedSearch = useRef<SearchCriteria>(DEFAULT_SEARCH_CRITERIA);

  // 写信窗格的打开请求；为空表示当前在收件箱。
  const [composeRequest, setComposeRequest] = useState<ComposeRequest>();
  // 通知读信期间保留写信组件，避免未保存的正文丢失。
  const [readingNotification, setReadingNotification] = useState(false);
  useEffect(() => setReadingNotification(false), [composeRequest]);
  // 有没有启用的 AI 站点；只控制按钮是否可用，不触发任何请求。
  const [aiEnabled, setAiEnabled] = useState(false);
  // 已经消费过的通讯录写信请求，用来挡住重复触发。
  const consumedComposeSeed = useRef<InboxComposeSeed | undefined>(undefined);
  // 邮箱栏「添加邮箱」弹窗；保存成功后选中新账号。
  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const autoOpenAccountSetupHandled = useRef(false);
  // 没有账号表示在邮箱栏空白处打开菜单。
  const [accountMenu, setAccountMenu] = useState<{ account?: AccountInboxSummary; x: number; y: number }>();
  const [deleteAccountConfirm, setDeleteAccountConfirm] = useState<AccountInboxSummary>();
  const [accountDeleteBusy, setAccountDeleteBusy] = useState(false);
  const [accountDeleteError, setAccountDeleteError] = useState("");
  // 正在执行「停止后立即启动」的账号；按账号分开记，避免互相挡住。
  const [syncingAccounts, setSyncingAccounts] = useState<Set<number>>(new Set());
  const [restartErrors, setRestartErrors] = useState<Map<number, string>>(new Map());
  // 文件夹右键菜单：落在哪个文件夹上、鼠标位置在哪。
  const [folderMenu, setFolderMenu] = useState<{ folder: InboxFolder; x: number; y: number }>();
  // 文件夹操作弹窗：新建根文件夹 / 新建子文件夹 / 重命名 / 删除。
  const [folderDialog, setFolderDialog] = useState<{
    mode: "create" | "create-child" | "rename" | "delete";
    accountId: number;
    folder?: InboxFolder;
    name: string;
  }>();
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderError, setFolderError] = useState("");
  // 彻底删除一封邮件前的二次确认。
  const [deleteMessageConfirm, setDeleteMessageConfirm] = useState<InboxMessage>();
  // 邮件右键菜单与「立即分类」的一次性外发确认。
  const [messageMenu, setMessageMenu] = useState<{
    message: InboxMessage;
    batch?: boolean;
    x: number;
    y: number;
  }>();
  // 手动分类菜单的数据与读取状态；开菜单时只读取本地标签。
  const [menuGroups, setMenuGroups] = useState<LabelGroup[]>([]);
  const [menuGroupsLoading, setMenuGroupsLoading] = useState(false);
  const [menuGroupsError, setMenuGroupsError] = useState(false);
  const menuRequestId = useRef(0);
  const [classifyConfirm, setClassifyConfirm] = useState<{
    preview: ClassifyPreview;
    subject: string;
  }>();
  const [classifyBusy, setClassifyBusy] = useState(false);
  const [classifyError, setClassifyError] = useState("");
  // 确认框里勾了「下次不要提醒」就先记住：以后右键「立即分类」直接外发。
  const [classifySkipNext, setClassifySkipNext] = useState(false);
  // 正在编辑的账号：邮箱栏只有摘要，右键「编辑」时先取回完整账号再开弹窗。
  const [editingAccount, setEditingAccount] = useState<Account | null>(null);
  // 刷新按钮只反映当前范围内的邮箱状态。
  const [syncStatuses, setSyncStatuses] = useState<SyncStatus[]>([]);
  // 上一轮同步状态，用来判断新账号是否刚完成首次拉取。
  const lastSyncStates = useRef<Map<number, SyncStatus["state"]>>(new Map());

  const scrollRef = useRef<HTMLDivElement>(null);
  const searchBoxRef = useRef<HTMLInputElement>(null);
  const searchFieldRef = useRef<HTMLDivElement>(null);
  const searchOptionsRef = useRef<HTMLDivElement>(null);
  // 通讯录点了「写邮件」：开写信窗格并预填收件人，然后让外壳清掉这次请求。
  useEffect(() => {
    if (!composeSeed || consumedComposeSeed.current === composeSeed) return;
    consumedComposeSeed.current = composeSeed;
    setComposeRequest({ kind: "new", to: composeSeed.to });
    onComposeSeedConsumed?.();
  }, [composeSeed, onComposeSeedConsumed]);

  /** 把搜索选项浮层贴到搜索框下方，避免被标题栏和收件箱的裁切挡住。 */
  const updateSearchOptionsPosition = useCallback(() => {
    const rect = searchFieldRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(rect.width, Math.max(1, window.innerWidth - 24));
    const left = Math.min(
      Math.max(rect.left, 12),
      Math.max(12, window.innerWidth - width - 12),
    );
    setSearchOptionsPosition({ top: rect.bottom + 6, left, width });
  }, []);

  const openSearchOptions = useCallback(() => {
    updateSearchOptionsPosition();
    setSearchOptionsOpen(true);
  }, [updateSearchOptionsPosition]);

  // 浮层由搜索框内的按钮展开；点外面、按 Esc 或开始输入都会收起。
  useEffect(() => {
    if (!searchOptionsOpen) return;
    updateSearchOptionsPosition();
    const onResize = () => updateSearchOptionsPosition();
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (searchFieldRef.current?.contains(target) || searchOptionsRef.current?.contains(target)) {
        return;
      }
      setSearchOptionsOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (openSelect !== null) {
        setOpenSelect(null);
        return;
      }
      setSearchOptionsOpen(false);
      searchBoxRef.current?.focus();
    };
    window.addEventListener("resize", onResize);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", onResize);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [searchOptionsOpen, openSelect, updateSearchOptionsPosition]);

  // 浮层里展开的某个下拉框：点别处或浮层整体收起时关掉。
  useEffect(() => {
    if (openSelect === null) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest("[data-search-select]")) return;
      setOpenSelect(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [openSelect]);

  // 浮层一旦收起，里面的下拉框也一起收起。
  useEffect(() => {
    if (!searchOptionsOpen) setOpenSelect(null);
  }, [searchOptionsOpen]);

  useEffect(() => {
    if (settingsOpen) setSearchOptionsOpen(false);
  }, [settingsOpen]);

  // 三栏宽度：邮箱栏与邮件列表可拖动，邮件内容栏永远保底 360 像素。
  // 写信工作区最小 480 像素，普通阅读区最小 360 像素。
  const {
    widths,
    limits: paneLimits,
    setSidebar,
    setList,
    reset: resetPaneWidths,
    persist: persistPaneWidths,
  } = usePaneWidths(composeRequest ? COMPOSE_MIN_WIDTH : READER_MIN_WIDTH);

  // 点「收起/展开」时才开过渡，拖动分栏和窗口缩放都不走动画，免得发飘。
  const [paneAnimating, setPaneAnimating] = useState(false);
  const paneAnimTimer = useRef<number | undefined>(undefined);
  const paneAnimRaf = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      if (paneAnimTimer.current !== undefined) window.clearTimeout(paneAnimTimer.current);
      if (paneAnimRaf.current !== undefined) window.cancelAnimationFrame(paneAnimRaf.current);
    },
    [],
  );

  // 顶部统一区的入口只在没选具体账号 / 文件夹时生效。
  const inUnified = selectedAccount === undefined && selectedFolder === undefined;
  /** 红旗范围：账号里的「红旗邮件」，或顶部统一入口「红旗邮件」。 */
  const effectiveFlagged = flaggedView || (inUnified && unifiedView === "flagged");
  /** 未读范围：用户自己的「只看未读」开关，或顶部统一入口「未读邮件」。 */
  const effectiveUnread = unreadOnly || (inUnified && unifiedView === "unread");
  /** 文件夹类型范围：顶部草稿箱、已发送、垃圾邮件、已删除。 */
  const effectiveFolderKind =
    inUnified &&
    (unifiedView === "draft" ||
      unifiedView === "sent" ||
      unifiedView === "junk" ||
      unifiedView === "trash")
      ? unifiedView
      : undefined;

  /** 红旗视图按时间平铺，不折会话；其他视图照用户自己的开关来。 */
  const listThreadMode = threadMode && !effectiveFlagged;

  const query = useMemo<InboxQuery>(() => {
    const value: InboxQuery = { unreadOnly: effectiveUnread, limit: PAGE_SIZE };
    if (selectedAccount !== undefined) value.accountId = selectedAccount;
    if (selectedFolder !== undefined) value.folderId = selectedFolder.folderId;
    if (effectiveFlagged) value.flaggedOnly = true;
    if (effectiveFolderKind !== undefined) value.folderKind = effectiveFolderKind;
    return value;
  }, [selectedAccount, selectedFolder, effectiveUnread, effectiveFlagged, effectiveFolderKind]);

  /** 静默检查 AI 站点状态；默认关闭时按钮显示「需启用」。 */
  useEffect(() => {
    let cancelled = false;
    void api
      .listAiProviders()
      .then((providers) => {
        if (!cancelled) setAiEnabled(providers.some((provider) => provider.enabled));
      })
      .catch(() => {
        if (!cancelled) setAiEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /** 文件夹模式下用 folderId 收窄；不然按各账号收件箱。 */
  const currentCount = listThreadMode ? threads.length : messages.length;

  const load = useCallback(
    async (reset: boolean) => {
      setLoading(true);
      try {
        const offset = reset ? 0 : listThreadMode ? threads.length : messages.length;
        if (listThreadMode) {
          const page = await api.listInboxThreads({ ...query, offset });
          setThreads((old) => (reset ? page.items : [...old, ...page.items]));
          setTotal(page.total);
        } else {
          const page = await api.listInboxMessages({ ...query, offset });
          setMessages((old) => (reset ? page.items : [...old, ...page.items]));
          setTotal(page.total);
        }
        setError(undefined);
      } catch (caught) {
        setError(describeError(caught));
      } finally {
        setLoading(false);
      }
    },
    [query, listThreadMode, threads.length, messages.length],
  );

  /** 第一次进来，以及筛选条件变化时：清空并重新拉第一页。 */
  useEffect(() => {
    let cancelled = false;
    setThreads([]);
    setMessages([]);
    setTotal(0);
    setExpanded(new Set());
    setChildren(new Map());
    setLoading(true);

    const boot = async () => {
      try {
        if (listThreadMode) {
          const page = await api.listInboxThreads({ ...query, offset: 0 });
          if (cancelled) return;
          setThreads(page.items);
          setTotal(page.total);
        } else {
          const page = await api.listInboxMessages({ ...query, offset: 0 });
          if (cancelled) return;
          setMessages(page.items);
          setTotal(page.total);
        }
        setError(undefined);
      } catch (caught) {
        if (!cancelled) setError(describeError(caught));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void boot();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, listThreadMode, accountRevision]);

  /** 后台分类完成后只替换结果字段，列表位置和当前阅读状态都不动。 */
  const applyClassificationUpdate = useCallback(
    (messageId: number, groupResults: GroupResult[]) => {
      const patch = (item: InboxMessage): InboxMessage =>
        item.id === messageId ? { ...item, groupResults } : item;
      setMessages((old) => old.map(patch));
      setThreads((old) =>
        old.map((thread) =>
          thread.latest.id === messageId
            ? { ...thread, latest: { ...thread.latest, groupResults } }
            : thread,
        ),
      );
      setChildren((old) => {
        let changed = false;
        const copy = new Map(old);
        for (const [key, list] of copy) {
          if (list.some((item) => item.id === messageId)) {
            copy.set(key, list.map(patch));
            changed = true;
          }
        }
        return changed ? copy : old;
      });
      setHits((old) =>
        old.map((hit) =>
          hit.message.id === messageId ? { ...hit, message: { ...hit.message, groupResults } } : hit,
        ),
      );
      setSelectedMessage((old) =>
        old && old.id === messageId ? { ...old, groupResults } : old,
      );
      setMessageMenu((old) =>
        old && old.message.id === messageId
          ? { ...old, message: { ...old.message, groupResults } }
          : old,
      );
    },
    [],
  );

  /** 手动改完某组后取一次权威结果，保证读信页和列表同一时刻更新。 */
  const refreshMessageGroups = useCallback(async (messageId: number) => {
    try {
      const fresh = await api.getInboxMessage(messageId);
      if (fresh) applyClassificationUpdate(messageId, fresh.groupResults);
    } catch {
      // 读回失败不把已经写成功的操作改成报错；列表刷新仍会继续。
    }
  }, [applyClassificationUpdate]);

  /** 总览与文件夹：第一次进来拉一次，之后点刷新再拉。 */
  const refreshSidebar = useCallback(async () => {
    try {
      const [nextSummary, nextFolders] = await Promise.all([
        api.inboxSummary(),
        api.listInboxFolders(),
      ]);
      setSummary(nextSummary);
      setFolders(nextFolders);
    } catch (caught) {
      setError(describeError(caught));
    }
  }, []);

  useEffect(() => {
    void refreshSidebar();
  }, [refreshSidebar]);

  // 设置同步刚导入账号或账号配置：立即重读邮箱栏和当前邮件列表。
  useEffect(() => {
    if (loadedAccountsVersion.current === accountsVersion) return;
    loadedAccountsVersion.current = accountsVersion;
    setAccountRevision((current) => current + 1);
    void refreshSidebar();
  }, [accountsVersion, refreshSidebar]);

  // 初次安装缺账号时弹一次；升级不再自动弹。
  useEffect(() => {
    if (autoOpenAccountSetupMode === null) {
      autoOpenAccountSetupHandled.current = false;
      return;
    }
    if (summary === undefined || autoOpenAccountSetupHandled.current) return;
    autoOpenAccountSetupHandled.current = true;
    if (
      autoOpenAccountSetupMode === "always" ||
      summary.accounts.length === 0
    ) {
      setAddAccountOpen(true);
    }
    onAutoOpenAccountSetupHandled?.();
  }, [autoOpenAccountSetupMode, onAutoOpenAccountSetupHandled, summary]);

  // 邮箱栏右键菜单开着时，点别处 / 按 Esc / 一滚动就收起来。
  useEffect(() => {
    if (!accountMenu) return;
    const close = () => setAccountMenu(undefined);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("click", close);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("scroll", close, true);
    };
  }, [accountMenu]);

  /** 右键账号：在鼠标位置开菜单。 */
  const openAccountMenu = useCallback((event: ReactMouseEvent, account: AccountInboxSummary) => {
    event.preventDefault();
    event.stopPropagation();
    setFolderMenu(undefined);
    setMessageMenu(undefined);
    setAccountMenu({ account, x: event.clientX, y: event.clientY });
  }, []);

  /** 只接收邮箱栏自身的空白，避免覆盖账号、文件夹等按钮的菜单。 */
  const openSidebarMenu = useCallback((event: ReactMouseEvent) => {
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    setFolderMenu(undefined);
    setMessageMenu(undefined);
    setAccountMenu({ x: event.clientX, y: event.clientY });
  }, []);

  const openDeleteAccountDialog = useCallback((account: AccountInboxSummary) => {
    setAccountMenu(undefined);
    setAccountDeleteError("");
    setDeleteAccountConfirm(account);
  }, []);

  /** 打开账号编辑弹窗：邮箱栏只有账号摘要，先取回完整账号再开。 */
  const editAccount = useCallback(async (accountId: number) => {
    setAccountMenu(undefined);
    try {
      const list = await api.listAccounts();
      const found = list.find((item) => item.id === accountId);
      if (found) setEditingAccount(found);
    } catch (caught) {
      setError(describeError(caught));
    }
  }, []);

  // 文件夹右键菜单开着时，点别处 / 按 Esc / 一滚动就收起来。
  useEffect(() => {
    if (!folderMenu) return;
    const close = () => setFolderMenu(undefined);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("click", close);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("scroll", close, true);
    };
  }, [folderMenu]);

  /** 右键一个文件夹：在鼠标位置开菜单。 */
  const openFolderMenu = useCallback((event: ReactMouseEvent, folder: InboxFolder) => {
    event.preventDefault();
    event.stopPropagation();
    setAccountMenu(undefined);
    setMessageMenu(undefined);
    setFolderMenu({ folder, x: event.clientX, y: event.clientY });
  }, []);

  /** 开「新建文件夹」弹窗；parent 为空表示建在账号根下。 */
  const openCreateFolderDialog = useCallback((accountId: number, parent?: InboxFolder) => {
    setFolderMenu(undefined);
    setAccountMenu(undefined);
    setFolderError("");
    setFolderDialog({
      mode: parent ? "create-child" : "create",
      accountId,
      folder: parent,
      name: "",
    });
  }, []);

  /** 开重命名弹窗；输入框只预填最后一段名字。 */
  const openRenameFolderDialog = useCallback((folder: InboxFolder) => {
    setFolderMenu(undefined);
    setFolderError("");
    const leaf = folder.delimiter
      ? folder.fullPath.split(folder.delimiter).pop() ?? folder.fullPath
      : folder.fullPath;
    setFolderDialog({
      mode: "rename",
      accountId: folder.accountId,
      folder,
      name: leaf,
    });
  }, []);

  /** 开删除文件夹确认弹窗。 */
  const openDeleteFolderDialog = useCallback((folder: InboxFolder) => {
    setFolderMenu(undefined);
    setFolderError("");
    setFolderDialog({
      mode: "delete",
      accountId: folder.accountId,
      folder,
      name: folder.fullPath,
    });
  }, []);

  /** 提交文件夹操作：先落服务器，成功后再刷新侧栏。 */
  const submitFolderDialog = useCallback(async () => {
    if (!folderDialog) return;
    const name = folderDialog.name.trim();
    if (folderDialog.mode !== "delete" && !name) {
      setFolderError(t("文件夹名字不能为空"));
      return;
    }
    setFolderBusy(true);
    setFolderError("");
    try {
      if (folderDialog.mode === "create") {
        await api.createMailFolder(folderDialog.accountId, undefined, name);
      } else if (folderDialog.mode === "create-child") {
        await api.createMailFolder(folderDialog.accountId, folderDialog.folder?.folderId, name);
      } else if (folderDialog.mode === "rename" && folderDialog.folder) {
        await api.renameMailFolder(folderDialog.folder.folderId, name);
      } else if (folderDialog.mode === "delete" && folderDialog.folder) {
        await api.deleteMailFolder(folderDialog.folder.folderId);
      }
      setFolderDialog(undefined);
      setStatusNote(
        folderDialog.mode === "delete" ? t("文件夹已删除") : t("文件夹已同步到服务器"),
      );
      await refreshSidebar();
    } catch (caught) {
      setFolderError(describeError(caught));
      // 服务商拒绝后本地可能记下了「这里不能再分层」，刷新一下让右键菜单同步。
      if (folderDialog.mode === "create-child") {
        await refreshSidebar();
      }
    } finally {
      setFolderBusy(false);
    }
  }, [folderDialog, refreshSidebar]);

  // 邮件右键菜单开着时，点别处 / 按 Esc / 一滚动就收起来。
  useEffect(() => {
    if (!messageMenu) return;
    const close = () => setMessageMenu(undefined);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(".classification-submenu")) return;
      close();
    };
    document.addEventListener("click", close);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [messageMenu]);

  /** 右键一封邮件：在鼠标位置开菜单；只对点中的那一封生效。 */
  const openMessageMenu = useCallback((event: ReactMouseEvent, message: InboxMessage) => {
    event.preventDefault();
    event.stopPropagation();
    setAccountMenu(undefined);
    setFolderMenu(undefined);
    const requestId = ++menuRequestId.current;
    setMenuGroups([]);
    setMenuGroupsLoading(true);
    setMenuGroupsError(false);
    setMessageMenu({ message, x: event.clientX, y: event.clientY });
    void api.listLabelGroups()
      .then((groups) => {
        if (requestId === menuRequestId.current) setMenuGroups(groups);
      })
      .catch(() => {
        if (requestId === menuRequestId.current) setMenuGroupsError(true);
      })
      .finally(() => {
        if (requestId === menuRequestId.current) setMenuGroupsLoading(false);
      });
  }, []);

  /** 从邮件右键菜单打开回复或转发，并关闭菜单。 */
  const composeFromMessage = useCallback((kind: "reply" | "forward", message: InboxMessage) => {
    setMessageMenu(undefined);
    setComposeRequest({ kind, sourceMessageId: message.id });
  }, []);

  /**
   * 点「立即分类」：先拿外发预览。没开「下次不要提醒」就弹一次确认；
   * 开了就按用户偏好直接外发，不再逐封确认。取消时不外发、不写分类结果，但正文本地没有时可能已先下载到本机。
   */
  const startClassify = useCallback(async (message: InboxMessage) => {
    setMessageMenu(undefined);
    setClassifyError("");
    setClassifyBusy(true);
    try {
      const [settings, preview] = await Promise.all([
        api.getAppSettings(),
        api.previewClassifyMessages([message.id]),
      ]);
      if (settings.classifySkipManualConfirm) {
        const results = await api.classifyMessages(preview.authorizationToken);
        for (const result of results) {
          applyClassificationUpdate(result.messageId, result.groupResults);
        }
        await load(true);
      } else {
        setClassifySkipNext(false);
        setClassifyConfirm({ preview, subject: message.subject || t("（无主题）") });
      }
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setClassifyBusy(false);
    }
  }, [load, applyClassificationUpdate]);

  /**
   * 确认框里点「确认分类」：这时才真正外发；勾了「下次不要提醒」就先记住这个偏好。
   * 完成后刷新列表拿新标签。
   */
  const confirmClassify = useCallback(async () => {
    if (!classifyConfirm) return;
    setClassifyBusy(true);
    setClassifyError("");
    try {
      if (classifySkipNext) {
        await api.setClassifySkipManualConfirm(true);
      }
      const results = await api.classifyMessages(classifyConfirm.preview.authorizationToken);
      for (const result of results) {
        applyClassificationUpdate(result.messageId, result.groupResults);
      }
      setClassifyConfirm(undefined);
      setClassifySkipNext(false);
      await load(true);
    } catch (caught) {
      setClassifyError(describeError(caught));
    } finally {
      setClassifyBusy(false);
    }
  }, [classifyConfirm, classifySkipNext, load, applyClassificationUpdate]);

  /** 右键菜单里点某组的某个值：写入手动结果（该组从此锁定），再刷新列表。 */
  const setGroupValue = useCallback(
    async (groupId: number, labelId: number | null, scoreValue: number | null) => {
      if (!messageMenu) return;
      const messageId = messageMenu.message.id;
      setMessageMenu(undefined);
      try {
        await api.setMessageGroupValue(messageId, groupId, labelId, scoreValue);
        await refreshMessageGroups(messageId);
        await load(true);
      } catch (caught) {
        setError(describeError(caught));
      }
    },
    [messageMenu, load, refreshMessageGroups],
  );

  /** 右键菜单里点「清除本组结果」：删掉该组结果并解锁，再刷新列表。 */
  const clearGroupValue = useCallback(
    async (groupId: number) => {
      if (!messageMenu) return;
      const messageId = messageMenu.message.id;
      setMessageMenu(undefined);
      try {
        await api.clearMessageGroupValue(messageId, groupId);
        await refreshMessageGroups(messageId);
        await load(true);
      } catch (caught) {
        setError(describeError(caught));
      }
    },
    [messageMenu, load, refreshMessageGroups],
  );

  /**
   * 搜索：默认只查本地，绝不自动联网。
   * deep=true 才允许联网补历史；当前搜索栏不提供该入口。
   * append=true 表示继续加载未显示的结果，追加到已有列表。
   */
  const runSearch = useCallback(
    async (options?: { deep?: boolean; append?: boolean; raw?: string }) => {
      if (options?.append && searchInFlight.current) return;
      const append = options?.append === true;
      const raw = (options?.raw ?? searchInput).trim();
      const request = ++searchRequest.current;
      const criteria: SearchCriteria = append
        ? submittedSearch.current
        : {
            raw,
            scope: searchScope,
            readState: searchReadState,
            attachmentState: searchAttachmentState,
            flaggedOnly: searchFlaggedOnly,
            dateRange: searchDateRange,
          };
      if (!hasSearchCriteria(criteria)) {
        searchInFlight.current = false;
        setSearching(false);
        setSearchActive(false);
        setSearchRaw("");
        submittedSearch.current = DEFAULT_SEARCH_CRITERIA;
        hitsRef.current = [];
        setHits([]);
        setSearchTotal(0);
        setSearchNote("");
        setSearchError(undefined);
        return;
      }
      const deep = options?.deep === true;
      const offset = append ? hitsRef.current.length : 0;
      searchInFlight.current = true;
      setSearching(true);
      setSearchError(undefined);
      try {
        const dateFrom = dateFromForRange(criteria.dateRange);
        const page = await api.searchMessages({
          raw: criteria.raw,
          ...(selectedAccount === undefined ? {} : { accountId: selectedAccount }),
          ...(offset > 0 ? { offset } : {}),
          limit: PAGE_SIZE,
          deep,
          ...(criteria.scope === "all" ? {} : { scope: criteria.scope }),
          ...(criteria.readState !== "any" ? { readState: criteria.readState } : {}),
          ...(criteria.attachmentState !== "any"
            ? { attachmentState: criteria.attachmentState }
            : {}),
          ...(criteria.flaggedOnly ? { flaggedOnly: true } : {}),
          ...(dateFrom === undefined ? {} : { dateFrom }),
        });
        if (request !== searchRequest.current) return;
        submittedSearch.current = criteria;
        setSearchActive(true);
        setSearchRaw(criteria.raw);
        setHits((old) => {
          const next = append ? [...old, ...page.items] : page.items;
          hitsRef.current = next;
          return next;
        });
        setSearchTotal(page.total);
        setSearchNote(
          page.deepSynced
            ? t("已联网补拉一批历史")
            : page.deepError
              ? t("补拉历史失败：{0}", [page.deepError])
              : "",
        );
      } catch (caught) {
        if (request === searchRequest.current) setSearchError(describeError(caught));
      } finally {
        if (request === searchRequest.current) {
          searchInFlight.current = false;
          setSearching(false);
        }
      }
    },
    [
      searchInput,
      selectedAccount,
      searchScope,
      searchReadState,
      searchAttachmentState,
      searchFlaggedOnly,
      searchDateRange,
    ],
  );

  /** 输入、删文字或改范围筛选后自动查一次；回车只负责立即执行。 */
  useEffect(() => {
    searchRequest.current += 1;
    searchInFlight.current = false;
    setSearching(false);
    if (searchDebounceRef.current !== undefined) {
      window.clearTimeout(searchDebounceRef.current);
    }
    const timer = window.setTimeout(() => {
      searchDebounceRef.current = undefined;
      void runSearch({ raw: searchInput });
    }, SEARCH_DEBOUNCE_MS);
    searchDebounceRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (searchDebounceRef.current === timer) searchDebounceRef.current = undefined;
    };
  }, [runSearch, searchInput]);

  /** 搜索结果滚到列表底部附近时，继续加载未显示的结果。 */
  const loadMoreSearch = useCallback(() => {
    if (!searchActive || searching || hits.length >= searchTotal) return;
    const element = scrollRef.current;
    if (!element) return;
    const distanceToBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (distanceToBottom > 240) return;
    void runSearch({ append: true });
  }, [searchActive, searching, hits.length, searchTotal, runSearch]);

  /** Ctrl + F（macOS 为 Cmd + F）把焦点送到搜索框；空白时同时展开搜索选项。 */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        searchBoxRef.current?.focus();
        if (searchInput.length === 0) openSearchOptions();
        else setSearchOptionsOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openSearchOptions, searchInput.length]);

  /** 点列表里的胶囊：按 tag:组名:值 搜一次。 */
  const filterByLabel = useCallback(
    (result: GroupResult) => {
      const value =
        result.kind === "score" ? String(result.scoreValue ?? "") : (result.labelName ?? "");
      const raw = `tag:${result.groupName}:${value}`;
      setSearchInput(raw);
      setSearchOptionsOpen(false);
      if (searchInput === raw) void runSearch({ raw });
    },
    [runSearch, searchInput],
  );

  /** 退出搜索，回到普通收件箱列表；用户主动清空时顺手把搜索选项重新露出来。 */
  const clearSearch = useCallback((showOptions = false) => {
    searchRequest.current += 1;
    searchInFlight.current = false;
    setSearching(false);
    setSearchActive(false);
    setSearchInput("");
    setSearchRaw("");
    submittedSearch.current = DEFAULT_SEARCH_CRITERIA;
    hitsRef.current = [];
    setHits([]);
    setSearchTotal(0);
    setSearchNote("");
    setSearchError(undefined);
    setSearchOptionsOpen(showOptions);
  }, []);

  /** 确认后停止该账号同步，再复用现有本机删除功能。 */
  const confirmDeleteAccount = useCallback(async () => {
    if (!deleteAccountConfirm || accountDeleteBusy) return;
    const accountId = deleteAccountConfirm.accountId;
    setAccountDeleteBusy(true);
    setAccountDeleteError("");
    try {
      await api.stopSync(accountId);
      await api.deleteAccount(accountId);
      if (selectedAccount === accountId) {
        setSelectedAccount(undefined);
        setSelectedFolder(undefined);
        setFlaggedView(false);
        setUnifiedView("inbox");
      }
      setSelectedMessage((current) => current?.accountId === accountId ? undefined : current);
      setExpandedAccounts((current) => {
        const next = new Set(current);
        next.delete(accountId);
        return next;
      });
      setSyncStatuses((current) => current.filter((item) => item.accountId !== accountId));
      clearSearch();
      setAccountRevision((current) => current + 1);
      setDeleteAccountConfirm(undefined);
      setStatusNote(t("已删除账号「{0}」。", [deleteAccountConfirm.displayName || deleteAccountConfirm.email]));
      await refreshSidebar();
    } catch (caught) {
      setAccountDeleteError(describeError(caught));
    } finally {
      setAccountDeleteBusy(false);
    }
  }, [deleteAccountConfirm, accountDeleteBusy, selectedAccount, clearSearch, refreshSidebar]);

  const searchMode = searchActive;

  const rows = useMemo(
    () =>
      searchMode
        ? searchRows(hits)
        : flattenInboxRows(threads, messages, listThreadMode, expanded, children),
    [searchMode, hits, threads, messages, listThreadMode, expanded, children],
  );

  // 普通邮件和搜索结果使用各自的行键，避免按序号复用不同内容的高度。
  const getRowKey = useCallback((index: number) => rows[index]?.key ?? index, [rows]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getItemKey: getRowKey,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const row = rows[index];
      return row ? inboxRowHeight(row.kind) : 73;
    },
    overscan: 8,
  });

  const virtualItems = virtualizer.getVirtualItems();

  /** 普通列表按可见行补充邮件；搜索结果由列表滚动事件继续加载。 */
  useEffect(() => {
    if (searchMode) return;
    const last = virtualItems[virtualItems.length - 1];
    if (!last) return;
    if (loading) return;
    if (currentCount >= total) return;
    if (last.index < rows.length - 5) return;
    void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [virtualItems, loading, currentCount, total, rows.length, searchMode]);

  /** 展开 / 收起一条会话；第一次展开时拉子邮件。 */
  const toggleThread = useCallback(
    async (thread: InboxThread) => {
      const key = `${thread.accountId}:${thread.threadKey}`;
      const next = new Set(expanded);
      if (next.has(key)) {
        next.delete(key);
        setExpanded(next);
        return;
      }
      next.add(key);
      setExpanded(next);
      if (children.has(key)) return;
      try {
        const list = await api.listThreadMessages(thread.accountId, thread.threadKey, 200);
        setChildren((old) => {
          const copy = new Map(old);
          copy.set(key, list);
          return copy;
        });
      } catch (caught) {
        setError(describeError(caught));
      }
    },
    [expanded, children],
  );

  const refreshAll = useCallback(async () => {
    await refreshSidebar();
    await load(true);
  }, [refreshSidebar, load]);

  /** 批量已读后刷新侧栏；搜索中保留关键词重新搜索。 */
  const refreshAfterBulkRead = useCallback(async () => {
    await refreshSidebar();
    if (searchMode) {
      await runSearch({ raw: searchRaw });
    } else {
      await load(true);
    }
  }, [refreshSidebar, searchMode, searchRaw, runSearch, load]);

  /** 批量标为已读；folderId 为空表示当前账号所有文件夹。 */
  const markAllRead = useCallback(
    async (accountId: number, folderId?: number) => {
      if (bulkReadBusy) return;
      setAccountMenu(undefined);
      setFolderMenu(undefined);
      setStatusNote("");
      setError(undefined);
      setBulkReadBusy(true);
      try {
        const result = await api.markAllRead(accountId, folderId);
        setStatusNote(
          result.changed > 0
            ? t("已将 {0} 封邮件标为已读", [result.changed])
            : t("没有未读邮件"),
        );
        await refreshAfterBulkRead();
      } catch (caught) {
        setError(t("批量标为已读失败：{0}", [describeError(caught)]));
      } finally {
        setBulkReadBusy(false);
      }
    },
    [bulkReadBusy, refreshAfterBulkRead],
  );

  /** 点「删除」：先问后端会走哪条路；彻底删除才弹二次确认。 */
  const startDeleteMessage = useCallback(
    async (message: InboxMessage) => {
      setMessageMenu(undefined);
      try {
        const preview = await api.previewDeleteMessage(message.id);
        if (preview.permanent) {
          setDeleteMessageConfirm(message);
          return;
        }
        await api.deleteMessage(message.id, false);
        setStatusNote(t("邮件已移到「已删除」"));
        await refreshAll();
      } catch (caught) {
        setError(describeError(caught));
      }
    },
    [refreshAll],
  );

  /** 二次确认后彻底删除一封邮件。 */
  const confirmDeleteMessage = useCallback(async () => {
    if (!deleteMessageConfirm) return;
    setFolderBusy(true);
    try {
      await api.deleteMessage(deleteMessageConfirm.id, true);
      setDeleteMessageConfirm(undefined);
      setStatusNote(t("邮件已彻底删除"));
      await refreshAll();
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setFolderBusy(false);
    }
  }, [deleteMessageConfirm, refreshAll]);

  /** 打开邮件：本地先乐观标已读，失败回滚并提示；未读筛选下移出列表。 */
  const openMessage = useCallback(
    async (message: InboxMessage) => {
      const request = ++readingRequest.current;
      setNotificationError(undefined);
      setSelectedMessage(message.isRead ? message : { ...message, isRead: true });
      if (message.isRead) return;
      setStatusNote("");
      // 乐观更新：列表行样式和未读数先动起来，接口回来再拉权威数据。
      setMessages((old) => old.map((item) => (item.id === message.id ? { ...item, isRead: true } : item)));
      setThreads((old) =>
        old.map((item) =>
          item.accountId === message.accountId && item.threadKey === message.threadKey
            ? {
                ...item,
                unreadCount: Math.max(0, item.unreadCount - 1),
                latest:
                  item.latest.id === message.id ? { ...item.latest, isRead: true } : item.latest,
              }
            : item,
        ),
      );
      try {
        await api.setMessageRead(message.id, true);
        await refreshSidebar();
        await load(true);
        if (request === readingRequest.current && unreadOnly) setStatusNote(t("已标为已读，已移出「只看未读」列表"));
      } catch (caught) {
        if (request === readingRequest.current) {
          setSelectedMessage(message);
          setError(t("标记已读失败：{0}", [describeError(caught)]));
        }
        await load(true);
      }
    },
    [unreadOnly, refreshSidebar, load],
  );

  // 一批操作只更新一次各个列表。未成功的邮件仍保留原状态。
  function applyBatch(action: MailAction, ids: Set<number>) {
    const patch = (message: InboxMessage): InboxMessage => {
      if (!ids.has(message.id)) return message;
      if (action === "read" || action === "unread") return { ...message, isRead: action === "read" };
      if (action === "delete") return message;
      return { ...message, isFlagged: action === "star" };
    };
    const keep = (message: InboxMessage) => action !== "delete" || !ids.has(message.id);
    setSelectedMessage((old) => old && keep(old) ? patch(old) : undefined);
    setChildren((old) => new Map([...old].map(([key, list]) => [key, list.filter(keep).map(patch)])));
    const remove = action === "delete" || (effectiveUnread && action === "read") ||
      (effectiveFlagged && action === "unstar");
    if (remove) {
      const removed = messages.filter((message) => ids.has(message.id)).length;
      setTotal((count) => Math.max(0, count - removed));
    }
    setMessages((old) => remove ? old.filter((message) => !ids.has(message.id)) : old.map(patch));
    if (listThreadMode) void load(true);
    if (searchMode) {
      setHits((old) => old.filter((hit) => keep(hit.message)).map((hit) => ({ ...hit, message: patch(hit.message) })));
      void runSearch({ raw: searchRaw });
    }
    void refreshSidebar();
  }

  const selectionScope = JSON.stringify([query, listThreadMode, unifiedView, accountRevision, settingsOpen,
    searchMode, searchRaw, searchInput, searchScope, searchReadState, searchAttachmentState, searchFlaggedOnly, searchDateRange]);
  const selection = useMailSelection(rows, selectionScope, openMessage, applyBatch, setStatusNote);

  /** 把某个旗标状态铺到所有共享状态源：列表、会话、子邮件、搜索结果、读信页。 */
  const applyMessageFlag = useCallback((id: number, isFlagged: boolean) => {
    const patch = (item: InboxMessage): InboxMessage =>
      item.id === id ? { ...item, isFlagged } : item;
    setMessages((old) => old.map(patch));
    setThreads((old) =>
      old.map((item) =>
        item.latest.id === id ? { ...item, latest: { ...item.latest, isFlagged } } : item,
      ),
    );
    setChildren((old) => {
      let changed = false;
      const copy = new Map(old);
      for (const [key, list] of copy) {
        if (list.some((item) => item.id === id)) {
          copy.set(key, list.map(patch));
          changed = true;
        }
      }
      return changed ? copy : old;
    });
    setHits((old) =>
      old.map((hit) =>
        hit.message.id === id ? { ...hit, message: { ...hit.message, isFlagged } } : hit,
      ),
    );
    setSelectedMessage((old) => (old && old.id === id ? { ...old, isFlagged } : old));
  }, []);

  /** 切换红旗：本地先动，服务器确认失败就提示稍后自动重试。 */
  const toggleFlag = useCallback(
    async (message: InboxMessage) => {
      const next = !message.isFlagged;
      setStatusNote("");
      applyMessageFlag(message.id, next);
      try {
        const result = await api.setMessageFlagged(message.id, next);
        if (!result.synced) {
          setStatusNote(
            next
              ? t("已在本机标红，服务器同步失败，稍后会自动重试")
              : t("已在本机取消标红，服务器同步失败，稍后会自动重试"),
          );
        }
        // 红旗视图里取消标红，这一行就该走人，和「只看未读」一个道理。
        if (effectiveFlagged && !next) {
          setMessages((old) => old.filter((item) => item.id !== message.id));
          setTotal((old) => Math.max(0, old - 1));
          if (result.synced) setStatusNote(t("已取消标红，已移出「红旗邮件」"));
        }
      } catch (caught) {
        // 本地都没写成功：回滚到点击前的状态，别让界面骗人。
        applyMessageFlag(message.id, message.isFlagged);
        setStatusNote(t("切换红旗失败：{0}", [describeError(caught)]));
      }
    },
    [applyMessageFlag, effectiveFlagged],
  );

  // 外壳后台发现新邮件时会推一条事件过来；收到就刷新列表与未读计数。
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    const start = async () => {
      try {
        const off = await listen("inbox:new-mail", () => {
          void refreshAll();
        });
        if (cancelled) {
          off();
        } else {
          unlisten = off;
        }
      } catch {
        // 单元测试与浏览器预览里没有 Tauri 事件总线，忽略即可。
      }
    };
    void start();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [refreshAll]);

  // 后台分类完成后推一条结果事件：直接更新胶囊，不要求用户再点邮件，也不整页重载。
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    const start = async () => {
      try {
        const off = await listen<{ messageId: number; groupResults: GroupResult[] }>(
          "inbox:classification-updated",
          (event) => {
            const messageId = event.payload?.messageId;
            const groupResults = event.payload?.groupResults;
            if (!Number.isSafeInteger(messageId) || messageId <= 0 || !Array.isArray(groupResults)) {
              return;
            }
            applyClassificationUpdate(messageId, groupResults);
          },
        );
        if (cancelled) {
          off();
        } else {
          unlisten = off;
        }
      } catch {
        // 单元测试与浏览器预览里没有 Tauri 事件总线，忽略即可。
      }
    };
    void start();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [applyClassificationUpdate]);

  // 回调跟着当前筛选更新；事件本身只订阅一次，避免刷新时出现监听空档。
  const selectSingle = selection.single;
  const notificationHandlers = useRef({ openMessage, onNotificationOpen, selectSingle });
  useEffect(() => {
    notificationHandlers.current = { openMessage, onNotificationOpen, selectSingle };
  }, [openMessage, onNotificationOpen, selectSingle]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    let latestRequest = 0;
    const start = async () => {
      try {
        const off = await listen<{ messageId: number }>("inbox:open-message", (event) => {
          const messageId = event.payload?.messageId;
          if (!Number.isSafeInteger(messageId) || messageId <= 0) return;
          const request = ++latestRequest;
          setNotificationError(undefined);
          notificationHandlers.current.onNotificationOpen?.();
          void (async () => {
            try {
              const message = await api.getInboxMessage(messageId);
              if (cancelled || request !== latestRequest) return;
              if (!message) {
                setNotificationError(t("这封邮件已不存在，可能已被删除或重新同步。"));
                return;
              }
              setReadingNotification(true);
              setError(undefined);
              notificationHandlers.current.selectSingle(message.id);
              await notificationHandlers.current.openMessage(message);
            } catch (caught) {
              if (!cancelled && request === latestRequest) setNotificationError(describeError(caught));
            }
          })();
        });
        if (cancelled) off();
        else unlisten = off;
      } catch {
        // 单元测试与浏览器预览里没有 Tauri 事件总线，忽略即可。
      }
    };
    void start();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  /** 每两秒读一次同步状态；读不到不影响收发，静默即可。 */
  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      try {
        const list = await api.syncStatus();
        if (cancelled) return;
        setSyncStatuses(list);
        // 在设置页恢复同步后，也要清掉此前手动启动失败留下的提示。
        setRestartErrors((old) => {
          if (!old.size) return old;
          const next = new Map(old);
          for (const item of list) {
            if (syncWorking(item.state) || item.state === "idle_waiting") next.delete(item.accountId);
          }
          return next.size === old.size ? old : next;
        });
      } catch {
        // 同步状态读不到不影响收发，静默即可。
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  /**
   * 新账号第一次同步完成，或已有账号从连接 / 拉取态进入稳定态后，
   * 再刷新账号栏和邮件列表，避免只显示空列表。
   */
  useEffect(() => {
    if (syncJustSettled(lastSyncStates.current, syncStatuses)) {
      void refreshAll();
    }
    lastSyncStates.current = new Map(
      syncStatuses.map((status) => [status.accountId, status.state]),
    );
  }, [syncStatuses, refreshAll]);

  // 统一入口只统计仍存在的邮箱，切到账号后只看该账号。
  const scopedAccounts = (summary?.accounts ?? []).filter(
    (account) => selectedAccount === undefined || account.accountId === selectedAccount,
  );
  const scopedIds = new Set(scopedAccounts.map((account) => account.accountId));
  const visibleSyncStatuses = syncStatuses.filter(
    (item) => scopedIds.has(item.accountId) &&
      (syncFailed(item) || (item.state !== "idle" && item.state !== "idle_waiting")),
  );
  const currentSync = worstSyncStatus(visibleSyncStatuses);
  const failedIds = new Set(visibleSyncStatuses.filter(syncFailed).map((item) => item.accountId));
  const restartMessages: string[] = [];
  for (const account of scopedAccounts) {
    const message = restartErrors.get(account.accountId);
    if (message) {
      failedIds.add(account.accountId);
      restartMessages.push(`${account.email} · ${message}`);
    }
  }
  const restarting = scopedAccounts.some((account) => syncingAccounts.has(account.accountId));
  const spinning = restarting || visibleSyncStatuses.some((item) => !syncFailed(item) && syncWorking(item.state));
  const refreshTitle = [
    failedIds.size ? t("刷新并重试同步") : t("刷新"),
    ...restartMessages,
    ...(currentSync ? [syncSummaryText(currentSync, visibleSyncStatuses)] : []),
    ...visibleSyncStatuses.map(syncAccountTitle),
  ].join("\n");

  /** 右键立即同步和刷新按钮重试都只重启指定账号。 */
  async function restartAccounts(ids: number[]) {
    setSyncingAccounts((old) => new Set([...old, ...ids]));
    const errors = new Map<number, string>();
    try {
      for (const id of ids) {
        try {
          await api.stopSync(id);
          await api.startSync(id);
        } catch (caught) {
          errors.set(id, describeError(caught));
        }
      }
      setRestartErrors((old) => {
        const next = new Map(old);
        for (const id of ids) next.delete(id);
        for (const [id, message] of errors) next.set(id, message);
        return next;
      });
      setSyncStatuses(await api.syncStatus());
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setSyncingAccounts((old) => {
        const next = new Set(old);
        for (const id of ids) next.delete(id);
        return next;
      });
    }
  }

  function syncAccountNow(account: AccountInboxSummary) {
    setAccountMenu(undefined);
    setStatusNote(t("正在同步「{0}」", [account.displayName || account.email]));
    return restartAccounts([account.accountId]);
  }

  function refreshInbox() {
    if (failedIds.size) void restartAccounts([...failedIds]);
    void refreshAll();
  }

  const accounts: AccountInboxSummary[] = summary?.accounts ?? [];
  const menuAccount = accountMenu?.account;
  const sidebarCompact = isSidebarCompact(widths.sidebar);
  // 点右上角图标：收缩到最小宽度；已经是图标模式时，再点回到默认宽度。
  const handleToggleSidebar = () => {
    setPaneAnimating(true);
    if (paneAnimTimer.current !== undefined) window.clearTimeout(paneAnimTimer.current);
    paneAnimTimer.current = window.setTimeout(() => {
      setPaneAnimating(false);
      paneAnimTimer.current = undefined;
    }, 280);
    // 先让过渡样式落地（第一帧），再在第二帧改宽度，浏览器才认得出起点，动画才会跑。
    if (paneAnimRaf.current !== undefined) window.cancelAnimationFrame(paneAnimRaf.current);
    paneAnimRaf.current = window.requestAnimationFrame(() => {
      paneAnimRaf.current = window.requestAnimationFrame(() => {
        paneAnimRaf.current = undefined;
        setSidebar(sidebarCompact ? DEFAULT_PANE_WIDTHS.sidebar : SIDEBAR_LIMITS.min);
        persistPaneWidths();
      });
    });
  };
  // 搜索框比邮件列表更宽，最多 720 像素；窗口变窄时仍由父容器收住。
  const searchMaxWidth = Math.max(widths.list, Math.min(720, widths.list + 240));

  return (
    <>
      <div className={paneAnimating ? "inbox-shell is-pane-animating" : "inbox-shell"}>
        <AppTitleBar
          leading={
            <div className="titlebar-leading-row">
              <AppBrand />
              <button
                type="button"
                className="sidebar-collapse"
                aria-label={sidebarCompact ? t("展开侧栏") : t("收起侧栏")}
                title={sidebarCompact ? t("展开侧栏") : t("收起侧栏")}
                onClick={handleToggleSidebar}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <rect x="3" y="4" width="18" height="16" rx="3" />
                  <path d="M9 4v16" />
                </svg>
              </button>
            </div>
          }
          leadingWidth={widths.sidebar}
          className={sidebarCompact ? "inbox-titlebar is-sidebar-compact" : "inbox-titlebar"}
          centerOverlay={!settingsOpen}
          centerInsetStart={widths.sidebar}
          center={
            settingsOpen ? undefined : (
            <div className="inbox-search" style={{ maxWidth: searchMaxWidth }}>
              {composeRequest && readingNotification && (
                <button
                  type="button"
                  className="inbox-continue-compose"
                  onClick={() => setReadingNotification(false)}
                >
                  {t("继续写信")}
                </button>
              )}
              <div ref={searchFieldRef} className="inbox-search-field">
                <svg
                  className="inbox-search-icon"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  aria-hidden="true"
                  focusable="false"
                >
                  <circle cx="10.5" cy="10.5" r="7" />
                  <path d="m16 16 5 5" />
                </svg>
                <input
                  ref={searchBoxRef}
                  aria-label={t("搜索邮件")}
                  aria-keyshortcuts="Control+F Meta+F"
                  aria-busy={searching}
                  value={searchInput}
                  placeholder={t(SEARCH_PLACEHOLDER)}
                  onFocus={() => {
                    if (searchInput.length === 0) openSearchOptions();
                  }}
                  onClick={() => {
                    if (searchInput.length === 0) openSearchOptions();
                  }}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (
                      value.length === 0 &&
                      searchReadState === "any" &&
                      searchAttachmentState === "any" &&
                      !searchFlaggedOnly &&
                      searchDateRange === "any"
                    ) {
                      clearSearch(true);
                      return;
                    }
                    setSearchInput(value);
                    setSearchOptionsOpen(value.length === 0);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      if (searchDebounceRef.current !== undefined) {
                        window.clearTimeout(searchDebounceRef.current);
                        searchDebounceRef.current = undefined;
                      }
                      setSearchOptionsOpen(false);
                      void runSearch();
                    }
                    if (event.key === "Escape") {
                      if (searchOptionsOpen) {
                        event.preventDefault();
                        event.stopPropagation();
                        setSearchOptionsOpen(false);
                        return;
                      }
                      if (searchMode) {
                        event.preventDefault();
                        clearSearch(true);
                      }
                    }
                  }}
                />
                {searchInput.length > 0 ? (
                  <button
                    type="button"
                    className="inbox-search-clear"
                    aria-label={t("清空搜索")}
                    title={t("清空搜索")}
                    onClick={() => {
                      clearSearch(true);
                      searchBoxRef.current?.focus();
                    }}
                  >
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                      aria-hidden="true"
                      focusable="false"
                    >
                      <path d="m6 6 12 12M18 6 6 18" />
                    </svg>
                  </button>
                ) : (
                  <kbd className="inbox-search-shortcut" aria-hidden="true">Ctrl+F</kbd>
                )}
                <button
                  type="button"
                  className={searchOptionsOpen ? "inbox-search-options-button is-active" : "inbox-search-options-button"}
                  aria-label={t("搜索选项")}
                  title={t("搜索选项")}
                  aria-haspopup="dialog"
                  aria-expanded={searchOptionsOpen}
                  aria-controls="search-options-popover"
                  onClick={() => {
                    if (searchOptionsOpen) setSearchOptionsOpen(false);
                    else openSearchOptions();
                  }}
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    aria-hidden="true"
                    focusable="false"
                  >
                    <path d="M4 7h16M7 12h10M10 17h4" />
                  </svg>
                </button>
              </div>
              {searchOptionsOpen &&
                createPortal(
                  <div
                    ref={searchOptionsRef}
                    id="search-options-popover"
                    className="search-options-popover"
                    role="dialog"
                    aria-label={t("搜索选项")}
                    style={{
                      top: searchOptionsPosition?.top ?? 52,
                      left: searchOptionsPosition?.left ?? 12,
                      width: searchOptionsPosition?.width ?? 360,
                    }}
                  >
                    <section className="search-options-section">
                      <div className="search-options-heading">{t("类型")}</div>
                      <div className="search-segmented" role="group" aria-label={t("类型")}>
                        {SEARCH_SCOPES.map((option) => {
                          const selected = searchScope === option.value;
                          return (
                            <button
                              key={option.value}
                              type="button"
                              className={
                                selected
                                  ? "search-segmented-option is-selected"
                                  : "search-segmented-option"
                              }
                              aria-pressed={selected}
                              onClick={() => {
                                setSearchScope(option.value);
                                searchBoxRef.current?.focus();
                              }}
                            >
                              {t(option.label)}
                            </button>
                          );
                        })}
                      </div>
                    </section>
                    <section className="search-options-section">
                      <div className="search-options-heading">{t("筛选条件")}</div>
                      <div className="search-filter-dropdowns">
                        <SearchSelect
                          ariaLabel={t("状态")}
                          caption={t("状态")}
                          value={searchReadState}
                          options={[
                            { value: "any", label: t("不限") },
                            { value: "unread", label: t("只看未读") },
                            { value: "read", label: t("只看已读") },
                          ]}
                          open={openSelect === "read"}
                          onToggle={() => setOpenSelect(openSelect === "read" ? null : "read")}
                          onSelect={(value) => {
                            setSearchReadState(value as ReadFilter);
                            setOpenSelect(null);
                            searchBoxRef.current?.focus();
                          }}
                        />
                        <SearchSelect
                          ariaLabel={t("附件")}
                          caption={t("附件")}
                          value={searchAttachmentState}
                          options={[
                            { value: "any", label: t("不限") },
                            { value: "with", label: t("有附件") },
                            { value: "without", label: t("无附件") },
                          ]}
                          open={openSelect === "attachment"}
                          onToggle={() =>
                            setOpenSelect(openSelect === "attachment" ? null : "attachment")
                          }
                          onSelect={(value) => {
                            setSearchAttachmentState(value as AttachmentFilter);
                            setOpenSelect(null);
                            searchBoxRef.current?.focus();
                          }}
                        />
                        <SearchSelect
                          ariaLabel={t("时间")}
                          caption={t("时间")}
                          value={searchDateRange}
                          options={[
                            { value: "any", label: t("不限") },
                            { value: "7d", label: t("最近7天") },
                            { value: "30d", label: t("最近30天") },
                            { value: "1y", label: t("最近一年") },
                          ]}
                          open={openSelect === "date"}
                          onToggle={() => setOpenSelect(openSelect === "date" ? null : "date")}
                          onSelect={(value) => {
                            setSearchDateRange(value as DateRange);
                            setOpenSelect(null);
                            searchBoxRef.current?.focus();
                          }}
                        />
                        <SearchSelect
                          ariaLabel={t("红旗")}
                          caption={t("红旗")}
                          value={searchFlaggedOnly ? "flagged" : "any"}
                          options={[
                            { value: "any", label: t("不限") },
                            { value: "flagged", label: t("只看红旗") },
                          ]}
                          open={openSelect === "flagged"}
                          onToggle={() =>
                            setOpenSelect(openSelect === "flagged" ? null : "flagged")
                          }
                          onSelect={(value) => {
                            setSearchFlaggedOnly(value === "flagged");
                            setOpenSelect(null);
                            searchBoxRef.current?.focus();
                          }}
                        />
                      </div>
                    </section>
                  </div>,
                  document.body,
                )}
            </div>
            )
          }
          actions={
            settingsOpen ? undefined : (
            <>
              <button
                type="button"
                className="titlebar-contact-button"
                aria-label={t("通讯录")}
                title={t("通讯录")}
                onClick={() => onOpenContacts?.()}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                  <circle cx="9" cy="7" r="4" />
                  <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                  <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                </svg>
                <span>{t("通讯录")}</span>
              </button>
              <button
                type="button"
                className={threadMode ? "inbox-icon-button titlebar-icon-button is-active" : "inbox-icon-button titlebar-icon-button"}
                aria-label={t("按会话聚合")}
                aria-pressed={threadMode}
                title={t("按会话聚合")}
                disabled={effectiveFlagged}
                onClick={() => setThreadMode((current) => !current)}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  {threadMode ? (
                    <>
                      <path d="M7 4v16" />
                      <path d="M7 6h4a3 3 0 0 1 3 3v8" />
                      <path d="M7 12h4a3 3 0 0 1 3 3v2" />
                      <path d="M17 7h3M17 12h3M17 17h3" />
                    </>
                  ) : (
                    <>
                      <path d="M5 5h14M5 10h14M5 15h14M5 20h14" />
                      <path d="M3 5h.01M3 10h.01M3 15h.01M3 20h.01" />
                    </>
                  )}
                </svg>
              </button>
              <button
                type="button"
                className={effectiveUnread ? "inbox-icon-button titlebar-icon-button is-active" : "inbox-icon-button titlebar-icon-button"}
                aria-label={t("只看未读")}
                aria-pressed={effectiveUnread}
                title={
                  inUnified && unifiedView === "unread"
                    ? t("「未读邮件」已经只看未读了")
                    : t("只看未读")
                }
                disabled={inUnified && unifiedView === "unread"}
                onClick={() => setUnreadOnly((current) => !current)}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <rect x="3" y="5" width="18" height="14" rx="2" />
                  <path d="m4 7 8 6 8-6" />
                  {effectiveUnread && <circle cx="19" cy="5" r="2.5" fill="currentColor" stroke="none" />}
                </svg>
              </button>
              {searching && (
                <span className="hint titlebar-loading">{t("加载中……")}</span>
              )}
              <button
                type="button"
                className="inbox-icon-button titlebar-icon-button inbox-refresh"
                aria-label={t("刷新")}
                aria-description={refreshTitle}
                aria-busy={spinning}
                title={refreshTitle}
                onClick={refreshInbox}
                disabled={loading || restarting}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="M3 11a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 7" />
                  <path d="M21 2v5h-5" />
                  <path d="M21 13a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 17" />
                  <path d="M3 22v-5h5" />
                </svg>
                {failedIds.size > 0 && <span className="sync-error-dot" aria-hidden="true" />}
              </button>
            </>
            )
          }
        />
        <div
          className={settingsOpen ? "inbox-layout is-settings-open" : "inbox-layout"}
          style={{
            gridTemplateColumns: `${widths.sidebar}px ${RESIZER_WIDTH}px ${widths.list}px ${RESIZER_WIDTH}px minmax(0, 1fr)`,
          }}
        >
          <aside
            className={sidebarCompact ? "inbox-sidebar is-sidebar-compact" : "inbox-sidebar"}
            aria-label={t("邮箱栏")}
            onContextMenu={openSidebarMenu}
          >
            <div className="inbox-sidebar-scroll">
        <button
          type="button"
          className="sidebar-compose"
          aria-label={t("写邮件")}
          title={t("写邮件")}
          onClick={() => {
            onCloseSettings?.();
            setComposeRequest({ kind: "new" });
          }}
        >
          <svg
            className="sidebar-compose-icon"
            viewBox="0 0 24 24"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M4 20h4L18.5 9.5a2.12 2.12 0 0 0-3-3L5 17v3Z" />
            <path d="m13.5 7.5 3 3" />
          </svg>
          <span className="sidebar-compose-label">{t("写邮件")}</span>
        </button>

        {UNIFIED_VIEWS.map((view) => {
          // 收件箱和未读用未读计数；草稿、已发送、垃圾邮件和已删除用本地条数合计；红旗不显示计数。
          const badge =
            view.id === "inbox" || view.id === "unread"
              ? (summary?.totalUnread ?? 0)
              : folderKindMessageCount(folders, view.id);
          return (
            <button
              key={view.id}
              type="button"
              className={
                selectedAccount === undefined && unifiedView === view.id
                  ? "sidebar-item sidebar-view-item active"
                  : "sidebar-item sidebar-view-item"
              }
              aria-label={t(view.label)}
              title={t(view.label)}
              onClick={() => {
                onCloseSettings?.();
                setSelectedAccount(undefined);
                setSelectedFolder(undefined);
                setFlaggedView(false);
                setUnifiedView(view.id);
              }}
            >
              <SidebarEntryIcon kind={view.id} />
              <span className="sidebar-item-title">{t(view.label)}</span>
              {badge > 0 && <span className="sidebar-count">{badge}</span>}
            </button>
          );
        })}

        {accounts.map((account) => (
          <div key={account.accountId} className="sidebar-account">
            <button
              type="button"
              onContextMenu={(event) => openAccountMenu(event, account)}
              className={
                selectedAccount === account.accountId
                  ? "sidebar-item sidebar-account-item active"
                  : "sidebar-item sidebar-account-item"
              }
              aria-label={account.displayName || account.email}
              title={account.displayName || account.email}
              onClick={() => {
                onCloseSettings?.();
                setSelectedAccount(account.accountId);
                setSelectedFolder(undefined);
                setFlaggedView(false);
                setExpandedAccounts((current) => {
                  const next = new Set(current);
                  if (next.has(account.accountId)) {
                    next.delete(account.accountId);
                  } else {
                    next.add(account.accountId);
                  }
                  return next;
                });
              }}
              aria-expanded={expandedAccounts.has(account.accountId)}
            >
              <span className="dot" style={{ background: account.color || "#888" }} />
              <span className="sidebar-item-title">
                {account.displayName || account.email}
              </span>
              {account.unreadCount > 0 && (
                <span className="sidebar-count">{account.unreadCount}</span>
              )}
            </button>

            {expandedAccounts.has(account.accountId) && (
              <div className="sidebar-folders">
                {accountSidebarEntries(folders, account.accountId).map((entry) =>
                  entry.kind === "flagged" ? (
                    <button
                      key="flagged"
                      type="button"
                      className={
                        flaggedView && selectedAccount === account.accountId
                          ? "sidebar-item sidebar-folder active"
                          : "sidebar-item sidebar-folder"
                      }
                      aria-label={t("红旗邮件")}
                      title={t("这个账号里所有标红的邮件")}
                      onClick={() => {
                        onCloseSettings?.();
                        setSelectedAccount(account.accountId);
                        setSelectedFolder(undefined);
                        setFlaggedView(true);
                      }}
                    >
                      <SidebarEntryIcon kind="flagged" />
                      <span className="sidebar-item-title">{t("红旗邮件")}</span>
                    </button>
                  ) : (
                    <button
                      key={entry.folder.folderId}
                      type="button"
                      className={
                        selectedFolder?.folderId === entry.folder.folderId
                          ? "sidebar-item sidebar-folder active"
                          : "sidebar-item sidebar-folder"
                      }
                      aria-label={folderLabel(entry.folder)}
                      title={folderLabel(entry.folder)}
                      onContextMenu={(event) => openFolderMenu(event, entry.folder)}
                      onClick={() => {
                        onCloseSettings?.();
                        setSelectedAccount(entry.folder.accountId);
                        setSelectedFolder(entry.folder);
                        setFlaggedView(false);
                      }}
                    >
                      <SidebarEntryIcon kind={entry.folder.kind} />
                      <span className="sidebar-item-title">{folderLabel(entry.folder)}</span>
                      {entry.folder.unreadCount > 0 && (
                        <span className="sidebar-count">{entry.folder.unreadCount}</span>
                      )}
                    </button>
                  ),
                )}
              </div>
            )}
          </div>
        ))}
            <button
              type="button"
              className="sidebar-item sidebar-add-account"
              aria-label={t("添加邮箱")}
              title={t("添加邮箱")}
              onClick={() => {
                onCloseSettings?.();
                setAddAccountOpen(true);
              }}
            >
              {/* 加号已经由图标画出来了，文案里不再放全角＋，免得看起来是两个加号。 */}
              <SidebarEntryIcon kind="add" />
              <span className="sidebar-item-title">{t("添加邮箱")}</span>
            </button>
            </div>
            <div className="mailbox-footer">
              <AccountRailButton
                profile={githubProfile}
                onClick={() => onOpenSyncSettings?.()}
              />
              <button
                type="button"
                className={settingsOpen ? "mailbox-settings-button is-active" : "mailbox-settings-button"}
                aria-label={t("设置")}
                aria-pressed={settingsOpen}
                title={t("设置")}
                onClick={() => (settingsOpen ? onCloseSettings?.() : onOpenSettings?.())}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="3" />
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                </svg>
              </button>
            </div>
          </aside>

      <PaneResizer
        className="inbox-sidebar-resizer"
        label={t("邮箱栏宽度")}
        value={widths.sidebar}
        min={paneLimits.sidebar.min}
        max={paneLimits.sidebar.max}
        onChange={setSidebar}
        onReset={resetPaneWidths}
        onCommit={persistPaneWidths}
      />

      {!settingsOpen && (
        <>
      <section className="inbox-main">
        {notificationError && <p className="error" role="alert">{notificationError}</p>}
        {error && (
          <p className="error" role="alert">
            {t("加载失败：")}{error}
          </p>
        )}
        {restartMessages.length > 0 && (
          <p className="error" role="alert">
            {t("同步操作失败：")}{restartMessages.join(t("；"))}
          </p>
        )}
        {searchError && (
          <p className="error" role="alert">
            {t("搜索失败：")}{searchError}
          </p>
        )}
        {searchNote && <p className="hint inbox-search-note">{searchNote}</p>}
        {statusNote && (
          <p className="hint inbox-status-note" role="status">
            {statusNote}
          </p>
        )}
        <div className="inbox-scroll" ref={scrollRef} onScroll={loadMoreSearch}>
          {rows.length === 0 && !loading && !searching && (
            <p className="hint inbox-empty">
              {inboxEmptyHint({
                searchMode,
                flaggedView: effectiveFlagged,
                hasAccounts: accounts.length > 0,
              })}
            </p>
          )}
          <div
            className="inbox-virtual"
            style={{ height: virtualizer.getTotalSize(), position: "relative" }}
          >
            {virtualItems.map((item) => {
              const row = rows[item.index];
              if (!row) return null;
              return (
                <div
                  key={row.key}
                  className="inbox-virtual-item"
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${item.start}px)`,
                    minHeight: inboxRowHeight(row.kind),
                  }}
                  onContextMenu={(event) => {
                    const message = row.kind === "thread" ? row.thread.latest :
                      row.kind === "search" ? row.hit.message : row.message;
                    if (selection.busy) return event.preventDefault();
                    if (selection.multiple && row.kind !== "thread" && selection.ids.has(message.id)) {
                      event.preventDefault();
                      setMessageMenu({ message, batch: true, x: event.clientX, y: event.clientY });
                      return;
                    }
                    if (selection.multiple) selection.clear();
                    openMessageMenu(event, message);
                  }}
                >
                  {row.kind === "thread" ? (
                    <ThreadRow
                      thread={row.thread}
                      expanded={expanded.has(row.key)}
                      onToggle={() => void toggleThread(row.thread)}
                    />
                  ) : row.kind === "search" ? (
                    <SearchResultRow
                      hit={row.hit}
                      selected={selection.ids.has(row.hit.message.id)}
                      onOpen={(event) => selection.activate(row.hit.message, event)}
                      onToggleFlag={selection.busy ? undefined : (message) => void toggleFlag(message)}
                      onLabelClick={filterByLabel}
                    />
                  ) : (
                    <MessageRow
                      message={row.message}
                      child={row.kind === "thread-message"}
                      selected={selection.ids.has(row.message.id)}
                      onOpen={(event) => selection.activate(row.message, event)}
                      onToggleFlag={selection.busy ? undefined : (message) => void toggleFlag(message)}
                      onLabelClick={filterByLabel}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
        {selection.footer}
      </section>

      <PaneResizer
        className="inbox-reader-resizer"
        label={t("邮件列表宽度")}
        value={widths.list}
        min={paneLimits.list.min}
        max={paneLimits.list.max}
        onChange={setList}
        onReset={resetPaneWidths}
        onCommit={persistPaneWidths}
      />

      <aside className="inbox-reader">
        {composeRequest && (
          <ComposePanel
            request={composeRequest}
            accounts={accounts}
            onClose={() => setComposeRequest(undefined)}
            onSent={() => void refreshAll()}
            aiEnabled={aiEnabled}
            active={!readingNotification}
          />
        )}
        {(!composeRequest || readingNotification) && (
          <MessageReader
            message={selectedMessage}
            aiEnabled={aiEnabled}
            onToggleFlag={(message) => void toggleFlag(message)}
            onLabelChanged={() => void load(true)}
          />
        )}
      </aside>
        </>
      )}

      <div className="inbox-settings-pane" hidden={!settingsOpen}>
        {settingsContent}
      </div>
      </div>
      </div>
    {accountMenu && (
      <div
        className="context-menu"
        role="menu"
        aria-label={t("邮箱菜单")}
        style={{
          left: Math.min(accountMenu.x, Math.max(8, window.innerWidth - 220)),
          top: Math.min(accountMenu.y, Math.max(8, window.innerHeight - (menuAccount ? 240 : 60))),
        }}
        onClick={(event) => event.stopPropagation()}
      >
        {menuAccount ? (
          <>
            <button
              type="button"
              role="menuitem"
              className="context-menu-item"
              disabled={bulkReadBusy}
              onClick={() => {
                const name = menuAccount.displayName || menuAccount.email;
                setAccountMenu(undefined);
                if (
                  !window.confirm(
                    t("确定把「{0}」所有文件夹里的未读邮件都标为已读吗？只改本机，不回写服务器。", [
                      name,
                    ]),
                  )
                ) {
                  return;
                }
                void markAllRead(menuAccount.accountId);
              }}
            >
              {t("全部标为已读")}</button>
            <button
              type="button"
              role="menuitem"
              className="context-menu-item"
              disabled={syncingAccounts.has(menuAccount.accountId)}
              onClick={() => void syncAccountNow(menuAccount)}
            >
              {t("立即同步")}</button>
            <button
              type="button"
              role="menuitem"
              className="context-menu-item"
              onClick={() => void editAccount(menuAccount.accountId)}
            >
              {t("编辑")}</button>
            <button
              type="button"
              role="menuitem"
              className="context-menu-item"
              onClick={() => openCreateFolderDialog(menuAccount.accountId)}
            >
              {t("新建文件夹")}</button>
            <button
              type="button"
              role="menuitem"
              className="context-menu-item danger"
              onClick={() => openDeleteAccountDialog(menuAccount)}
            >
              {t("删除邮箱")}</button>
          </>
        ) : (
          <button
            type="button"
            role="menuitem"
            className="context-menu-item"
            onClick={() => {
              setAccountMenu(undefined);
              setAddAccountOpen(true);
            }}
          >
            {t("添加邮箱")}</button>
        )}
      </div>
    )}

    {folderMenu && (
      <div
        className="context-menu"
        role="menu"
        aria-label={t("文件夹菜单")}
        style={{
          left: Math.min(folderMenu.x, Math.max(8, window.innerWidth - 240)),
          top: Math.min(folderMenu.y, Math.max(8, window.innerHeight - 220)),
        }}
        onClick={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          role="menuitem"
          className="context-menu-item"
          disabled={bulkReadBusy}
          onClick={() => {
            const target = folderMenu.folder;
            setFolderMenu(undefined);
            void markAllRead(target.accountId, target.folderId);
          }}
        >
          {t("全部标为已读")}</button>
        {folderMenu.folder.allowsChildren && (
          <button
            type="button"
            role="menuitem"
            className="context-menu-item"
            onClick={() => openCreateFolderDialog(folderMenu.folder.accountId, folderMenu.folder)}
          >
            {t("新建子文件夹")}</button>
        )}
        {folderMenu.folder.childCreateBlocked && (
          <button type="button" role="menuitem" className="context-menu-item" disabled>
            {t("服务商不允许在此文件夹下建子文件夹")}</button>
        )}
        {folderMenu.folder.changeable && (
          <button
            type="button"
            role="menuitem"
            className="context-menu-item"
            onClick={() => openRenameFolderDialog(folderMenu.folder)}
          >
            {t("重命名")}</button>
        )}
        {folderMenu.folder.changeable && (
          <button
            type="button"
            role="menuitem"
            className="context-menu-item danger"
            onClick={() => openDeleteFolderDialog(folderMenu.folder)}
          >
            {t("删除文件夹")}</button>
        )}
        {!folderMenu.folder.changeable && (
          <button type="button" role="menuitem" className="context-menu-item" disabled>
            {t("系统文件夹不支持改名或删除")}</button>
        )}
      </div>
    )}

    {messageMenu && (!messageMenu.batch || (selection.multiple && selection.ids.has(messageMenu.message.id))) && (
      <div
        className="context-menu"
        role="menu"
        aria-label={t("邮件菜单")}
        style={{
          left: Math.min(messageMenu.x, Math.max(8, window.innerWidth - 220)),
          top: Math.min(messageMenu.y, Math.max(8, window.innerHeight - 170)),
        }}
        onClick={(event) => event.stopPropagation()}
      >
        {messageMenu.batch ? (
          selection.menuItems(() => setMessageMenu(undefined))
        ) : (
          <>
            <button
              type="button"
              role="menuitem"
              className="context-menu-item"
              onClick={() => composeFromMessage("reply", messageMenu.message)}
            >
              {t("回复")}</button>
            <button
              type="button"
              role="menuitem"
              className="context-menu-item"
              onClick={() => composeFromMessage("forward", messageMenu.message)}
            >
              {t("转发")}</button>
            <button
              type="button"
              role="menuitem"
              className="context-menu-item"
              onClick={() => void startClassify(messageMenu.message)}
              disabled={classifyBusy}
            >
              {t("立即分类")}</button>
            <MessageClassificationMenu
              groups={menuGroups}
              loading={menuGroupsLoading}
              error={menuGroupsError}
              onSetValue={(groupId, labelId, scoreValue) => void setGroupValue(groupId, labelId, scoreValue)}
              onClearValue={(groupId) => void clearGroupValue(groupId)}
            />
            <button
              type="button"
              role="menuitem"
              className="context-menu-item danger"
              onClick={() => void startDeleteMessage(messageMenu.message)}
            >
              {t("删除")}</button>
          </>
        )}
      </div>
    )}

    {classifyConfirm && (
      <div className="ai-modal-backdrop" role="presentation">
        <section
          className="ai-modal"
          role="dialog"
          aria-modal="true"
          aria-label={t("确认立即分类")}
        >
          <h3>{t("确认立即分类")}</h3>
          <p>{t("这封邮件的正文会发给下面的目标做一次分类，确认后才会外发。")}</p>
          <dl className="ai-modal-targets">
            <dt>{t("目标邮件")}</dt>
            <dd>{classifyConfirm.subject}</dd>
            <dt>{t("站点")}</dt>
            <dd>{classifyConfirm.preview.providerLabel}</dd>
            <dt>{t("完整域名")}</dt>
            <dd>{classifyConfirm.preview.host}</dd>
            <dt>{t("用哪个模型")}</dt>
            <dd>{classifyConfirm.preview.model}</dd>
            <dt>{t("是不是本地服务")}</dt>
            <dd>
              {classifyConfirm.preview.local
                ? t("是，本地服务，内容不离开这台电脑")
                : t("不是，内容会发送到远程站点")}
            </dd>
          </dl>
          <label className="checkbox">
            <input
              type="checkbox"
              aria-label={t("下次不要提醒")}
              checked={classifySkipNext}
              onChange={(event) => setClassifySkipNext(event.target.checked)}
              disabled={classifyBusy}
            />
            <span>{t("下次不要提醒")}</span>
          </label>
          {classifyError && (
            <p className="error" role="alert">
              {t("操作失败：")}{classifyError}
            </p>
          )}
          <div className="form-actions">
            <button
              type="button"
              className="primary"
              onClick={() => void confirmClassify()}
              disabled={classifyBusy}
            >
              {t("确认分类")}</button>
            <button
              type="button"
              onClick={() => setClassifyConfirm(undefined)}
              disabled={classifyBusy}
            >
              {t("取消")}</button>
          </div>
        </section>
      </div>
    )}

    {folderDialog && (
      <div className="ai-modal-backdrop" role="presentation">
        <section
          className="ai-modal"
          role="dialog"
          aria-modal="true"
          aria-label={folderDialog.mode === "delete" ? t("确认删除文件夹") : t("文件夹")}
        >
          <h3>
            {folderDialog.mode === "create"
              ? t("新建文件夹")
              : folderDialog.mode === "create-child"
                ? t("新建子文件夹")
                : folderDialog.mode === "rename"
                  ? t("重命名文件夹")
                  : t("确认删除文件夹")}
          </h3>
          {folderDialog.mode === "delete" ? (
            <p>
              {t("确定要删除「{0}」吗？文件夹里还有邮件或子文件夹时服务器会拒绝。", [
                folderDialog.folder ? folderLabel(folderDialog.folder) : folderDialog.name,
              ])}
            </p>
          ) : (
            <>
              {folderDialog.mode === "create-child" && folderDialog.folder && (
                <p>{t("建在「{0}」下面。", [folderLabel(folderDialog.folder)])}</p>
              )}
              <label className="field">
                <span>{t("文件夹名字")}</span>
                <input
                  autoFocus
                  value={folderDialog.name}
                  onChange={(event) =>
                    setFolderDialog((current) =>
                      current ? { ...current, name: event.target.value } : current,
                    )
                  }
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !folderBusy) void submitFolderDialog();
                  }}
                  disabled={folderBusy}
                />
              </label>
            </>
          )}
          {folderError && (
            <p className="error" role="alert">
              {t("操作失败：")}{folderError}
            </p>
          )}
          <div className="form-actions">
            <button
              type="button"
              className="primary"
              onClick={() => void submitFolderDialog()}
              disabled={folderBusy}
            >
              {folderDialog.mode === "delete" ? t("确认删除") : t("保存")}</button>
            <button
              type="button"
              onClick={() => setFolderDialog(undefined)}
              disabled={folderBusy}
            >
              {t("取消")}</button>
          </div>
        </section>
      </div>
    )}

    {deleteAccountConfirm && (
      <div className="ai-modal-backdrop" role="presentation">
        <section
          className="ai-modal"
          role="dialog"
          aria-modal="true"
          aria-label={t("确认删除邮箱")}
          aria-busy={accountDeleteBusy}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !accountDeleteBusy) {
              event.preventDefault();
              setDeleteAccountConfirm(undefined);
            }
            if (event.key === "Tab") {
              const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not([disabled])"));
              if (buttons.length === 0) return;
              const next = event.shiftKey ? buttons[0] : buttons[buttons.length - 1];
              if (document.activeElement === next) {
                event.preventDefault();
                (event.shiftKey ? buttons[buttons.length - 1] : buttons[0]).focus();
              }
            }
          }}
        >
          <h3>{t("确认删除邮箱")}</h3>
          <p>{t("确定删除邮箱「{0}」吗？", [deleteAccountConfirm.displayName || deleteAccountConfirm.email])}</p>
          <p>{t("将移除本机账号、关联邮件数据和保存的凭据，不会删除服务器上的邮件。")}</p>
          {accountDeleteError && <p className="error" role="alert">{t("操作失败：")}{accountDeleteError}</p>}
          <div className="form-actions">
            <button type="button" className="danger" onClick={() => void confirmDeleteAccount()} disabled={accountDeleteBusy}>
              {accountDeleteBusy ? t("删除中……") : t("确认删除")}</button>
            <button type="button" autoFocus onClick={() => setDeleteAccountConfirm(undefined)} disabled={accountDeleteBusy}>
              {t("取消")}</button>
          </div>
        </section>
      </div>
    )}

    {deleteMessageConfirm && (
      <div className="ai-modal-backdrop" role="presentation">
        <section
          className="ai-modal"
          role="dialog"
          aria-modal="true"
          aria-label={t("确认彻底删除邮件")}
        >
          <h3>{t("确认彻底删除邮件")}</h3>
          <p>{t("服务器上会真的删除这封邮件，找不回来。")}</p>
          <p className="muted">{deleteMessageConfirm.subject || t("（无主题）")}</p>
          <div className="form-actions">
            <button
              type="button"
              className="primary"
              onClick={() => void confirmDeleteMessage()}
              disabled={folderBusy}
            >
              {t("彻底删除")}</button>
            <button
              type="button"
              onClick={() => setDeleteMessageConfirm(undefined)}
              disabled={folderBusy}
            >
              {t("取消")}</button>
          </div>
        </section>
      </div>
    )}

    <AccountDialog
      open={addAccountOpen}
      source="mailbox"
      account={null}
      onClose={() => setAddAccountOpen(false)}
      onSaved={(accountId) => {
        setAddAccountOpen(false);
        void refreshSidebar();
        const id = Number(accountId);
        if (Number.isFinite(id)) {
          setSelectedAccount(id);
          setSelectedFolder(undefined);
          setExpandedAccounts((current) => new Set(current).add(id));
        }
      }}
    />

    <AccountDialog
      open={editingAccount !== null}
      source="mailbox"
      account={editingAccount}
      onClose={() => setEditingAccount(null)}
      onSaved={() => {
        setEditingAccount(null);
        setStatusNote(t("账号已更新。"));
        void refreshSidebar();
      }}
    />
    </>
  );
}
