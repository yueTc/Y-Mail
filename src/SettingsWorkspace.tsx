import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";

import { api, describeError, type AppSettings, type GitHubLoginView, type NotifyNewMailWhen } from "./api";
import AboutPanel from "./AboutPanel";
import AppTitleBar, { BackToInboxButton } from "./AppTitleBar";
import AccountPanel from "./AccountPanel";
import AiPanel from "./AiPanel";
import AppearanceSettingsPanel from "./AppearanceSettingsPanel";
import McpPanel from "./McpPanel";
import PaneResizer from "./PaneResizer";
import ProxyPanel from "./ProxyPanel";
import ReaderSettingsPanel from "./ReaderSettingsPanel";
import SettingsSyncPanel from "./SettingsSyncPanel";
import SyncPollSettingsPanel from "./SyncPollSettingsPanel";
import RestartChoiceDialog from "./RestartChoiceDialog";
import SyncPanel from "./SyncPanel";
import { RESIZER_WIDTH } from "./usePaneWidths";
import { t } from "./i18n";

type StorageState =
  | { kind: "loading" }
  | { kind: "ready"; settings: AppSettings }
  | { kind: "error"; message: string };

/** 左侧分类图标；和分类编号分开，便于后续调整图标。 */
type SettingsIconName =
  | "general"
  | "appearance"
  | "accounts"
  | "sync"
  | "proxy"
  | "ai"
  | "mcp"
  | "storage"
  | "contacts"
  | "about";

/** 左侧分类编号；顺序见 SETTINGS_CATEGORIES。 */
type SettingsCategoryId =
  | "general"
  | "appearance"
  | "accounts"
  | "settingsSync"
  | "proxy"
  | "ai"
  | "mcp"
  | "storage"
  | "contacts"
  | "about";

/** 左侧分类，数组顺序即界面顺序；文案进 `t()` 取词条。 */
const SETTINGS_CATEGORIES: {
  id: SettingsCategoryId;
  label: string;
  icon: SettingsIconName;
}[] = [
  { id: "general", label: "通用", icon: "general" },
  { id: "appearance", label: "外观", icon: "appearance" },
  { id: "accounts", label: "账户", icon: "accounts" },
  { id: "settingsSync", label: "同步", icon: "sync" },
  { id: "proxy", label: "代理", icon: "proxy" },
  { id: "ai", label: "AI功能", icon: "ai" },
  { id: "mcp", label: "MCP", icon: "mcp" },
  { id: "storage", label: "存储", icon: "storage" },
  { id: "contacts", label: "通讯录", icon: "contacts" },
  { id: "about", label: "关于", icon: "about" },
];

/** 分类图标沿用邮箱侧栏的线性图标风格，让嵌入后的设置看起来是同一套界面。 */
function SettingsNavIcon({ icon }: { icon: SettingsIconName }) {
  const iconProps = {
    className: "settings-nav-icon",
    viewBox: "0 0 24 24",
    "aria-hidden": "true",
    focusable: "false",
  } as const;

  switch (icon) {
    case "general":
      return (
        <svg {...iconProps}>
          <path d="M4 7h10M18 7h2M4 17h2M10 17h10" />
          <circle cx="16" cy="7" r="2" />
          <circle cx="8" cy="17" r="2" />
        </svg>
      );
    case "appearance":
      return (
        <svg {...iconProps}>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </svg>
      );
    case "accounts":
      return (
        <svg {...iconProps}>
          <circle cx="12" cy="8" r="4" />
          <path d="M4 21c.7-4 3.4-6 8-6s7.3 2 8 6" />
        </svg>
      );
    case "sync":
      return (
        <svg {...iconProps}>
          <path d="M20 7h-6V1" />
          <path d="M19 7a8 8 0 1 0 1 7" />
          <path d="M4 17h6v6" />
          <path d="M5 17a8 8 0 0 0 13.2 2.1" />
        </svg>
      );
    case "proxy":
      return (
        <svg {...iconProps}>
          <circle cx="12" cy="12" r="9" />
          <path d="M3 12h18M12 3c2.4 2.4 3.6 5.4 3.6 9s-1.2 6.6-3.6 9c-2.4-2.4-3.6-5.4-3.6-9S9.6 5.4 12 3Z" />
        </svg>
      );
    case "ai":
      return (
        <svg {...iconProps}>
          <path d="m12 3 1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5L12 3Z" />
          <path d="m19 15 .8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z" />
        </svg>
      );
    case "mcp":
      return (
        <svg {...iconProps}>
          <path d="M8 12h8M6 9V7a3 3 0 0 1 6 0v2M18 15v2a3 3 0 0 1-6 0v-2" />
          <path d="M4 9h4v6H4zM16 9h4v6h-4z" />
        </svg>
      );
    case "storage":
      return (
        <svg {...iconProps}>
          <ellipse cx="12" cy="6" rx="7" ry="3" />
          <path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6" />
        </svg>
      );
    case "contacts":
      return (
        <svg {...iconProps}>
          <path d="M5 4h14v16H5zM8 4v16" />
          <circle cx="14" cy="9" r="2" />
          <path d="M11.5 15c.4-1.5 1.3-2.2 2.5-2.2s2.1.7 2.5 2.2" />
        </svg>
      );
    case "about":
      return (
        <svg {...iconProps}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 10v6M12 7h.01" />
        </svg>
      );
  }
}

/** 分类栏宽度记忆：默认 200，范围 160–320。 */
const SETTINGS_NAV_STORAGE_KEY = "ymail.settings-nav-width.v1";
const SETTINGS_NAV_DEFAULT = 200;
const SETTINGS_NAV_MIN = 160;
const SETTINGS_NAV_MAX = 320;
/** 右边内容区至少留这么宽；窗口太窄时先挤分类栏。 */
const SETTINGS_CONTENT_MIN = 420;
/** 设置页左右留白，算可用宽度时要扣掉。 */
const SETTINGS_PADDING_X = 48;

function clampNavWidth(value: number): number {
  return Math.min(SETTINGS_NAV_MAX, Math.max(SETTINGS_NAV_MIN, Math.round(value)));
}

function readStoredNavWidth(): number {
  try {
    const raw = window.localStorage.getItem(SETTINGS_NAV_STORAGE_KEY);
    if (!raw) return SETTINGS_NAV_DEFAULT;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "number" || !Number.isFinite(parsed)) return SETTINGS_NAV_DEFAULT;
    return clampNavWidth(parsed);
  } catch {
    return SETTINGS_NAV_DEFAULT;
  }
}

function persistNavWidth(value: number): void {
  try {
    window.localStorage.setItem(SETTINGS_NAV_STORAGE_KEY, JSON.stringify(clampNavWidth(value)));
  } catch {
    // 存不下就算了，不阻塞使用。
  }
}

/** 把附件目录占用字节数说成好读的单位；统计失败单独说清楚。 */
function formatStorageSize(bytes: number | null): string {
  if (bytes === null) return t("暂无法统计");
  if (bytes < 1024) return t("{0} 字节", [bytes]);
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

type SettingsWorkspaceProps = {
  /** 顶部返回入口；直接渲染设置页的测试可以不传。 */
  onBackToInbox?: () => void;
  /** 嵌在收件箱右侧时不再画自己的应用标题栏。 */
  embedded?: boolean;
  /** 当前是否正在显示设置页；隐藏时不刷新读信名单，重新进入时再读。 */
  active?: boolean;
  proxiesVersion: number;
  /** 账号入口每次点击递增，确保重复点击仍能跳回同步分类。 */
  syncOpenRequest?: number;
  onGitHubProfileChanged?: (profile: GitHubLoginView | null) => void;
  /** 设置同步导入了新账号或账号改动时递增，触发账号列表重读。 */
  accountsVersion?: number;
  /** 设置同步下载成功后通知外层刷新其它页面。 */
  onSettingsImported?: () => void;
  onProxiesChanged: () => void;
  /** 左栏「关于」是否显示小红点（有待提醒的新版本）。 */
  hasUpdateNotice?: boolean;
  /** 用户点开「关于」时上报一次；清红点、记已提醒版本由外层统一做。 */
  onAboutOpened?: () => void;
  /** 手动检查查到新版本时上报版本号，用来点亮红点。 */
  onUpdateFound?: (version: string) => void;
  /** 自动检测开关或间隔改动后上报，用来重排定时器。 */
  onUpdateSettingsChanged?: (enabled: boolean, intervalHours: number) => void;
};

/**
 * 设置模式：左边分类、右边内容的双栏设置页。
 * 这里只做分类和排版，具体功能复用已有面板，不复制第二套逻辑。
 * 切换分类只隐藏面板、不卸载，避免丢掉没保存的表单内容。
 */
export default function SettingsWorkspace({
  onBackToInbox,
  embedded = false,
  active = true,
  proxiesVersion,
  syncOpenRequest = 0,
  onGitHubProfileChanged,
  accountsVersion = 0,
  onSettingsImported,
  onProxiesChanged,
  hasUpdateNotice = false,
  onAboutOpened,
  onUpdateFound,
  onUpdateSettingsChanged,
}: SettingsWorkspaceProps) {
  const [storage, setStorage] = useState<StorageState>({ kind: "loading" });
  const [dataDir, setDataDir] = useState("");
  const [notifyNewMail, setNotifyNewMail] = useState(true);
  const [notifyNewMailWhen, setNotifyNewMailWhen] = useState<NotifyNewMailWhen>("unfocused");
  // 通知智能识别开关；由「AI功能」页负责开关，状态放在这里统一保存，避免两处设置互相覆盖。
  const [notifyAiEnabled, setNotifyAiEnabled] = useState(false);
  // 读信是否默认拦住远程图片；默认拦，勾选后立即保存。
  const [blockRemoteImagesByDefault, setBlockRemoteImagesByDefault] = useState(true);
  const [saving, setSaving] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [opening, setOpening] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // 通讯录分组的清空结果提示与忙碌标记。
  const [contactNotice, setContactNotice] = useState("");
  const [contactBusy, setContactBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // 「通用」里的远程图片开关保存失败时单独一份提示，别和存储分组互相串。
  const [generalSaveError, setGeneralSaveError] = useState<string | null>(null);
  // 「通用」里的通知开关保存失败时单独一份提示，别和别的分组互相串。
  const [notifySaveError, setNotifySaveError] = useState<string | null>(null);
  const [dirError, setDirError] = useState<string | null>(null);
  // 开机启动：状态以后端真实状态为准，不落本地设置。
  const [autostart, setAutostart] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [autostartError, setAutostartError] = useState<string | null>(null);
  // 「启动与托盘」里另外两个开关：落进设置文件，改完立即生效。
  const [minimizeToTrayOnClose, setMinimizeToTrayOnClose] = useState(true);
  const [startMinimizedToTray, setStartMinimizedToTray] = useState(false);
  const [trayBusy, setTrayBusy] = useState(false);
  const [trayError, setTrayError] = useState<string | null>(null);
  // 迁移成功后的不可关闭重启选择弹窗。
  const [restartNeeded, setRestartNeeded] = useState(false);
  const [restartBusy, setRestartBusy] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);
  // 左栏选中项：只在本次运行内记住，默认选「通用」。
  const [activeCategory, setActiveCategory] = useState<SettingsCategoryId>("general");
  useEffect(() => {
    if (syncOpenRequest > 0) setActiveCategory("settingsSync");
  }, [syncOpenRequest]);
  // 左栏宽度：拖动时只改内存，松手或键盘调整后落盘。
  const [navWidth, setNavWidth] = useState<number>(() => readStoredNavWidth());
  const navWidthRef = useRef(navWidth);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [availableWidth, setAvailableWidth] = useState<number>(() =>
    typeof window === "undefined" ? 1440 : window.innerWidth,
  );

  useEffect(() => {
    let cancelled = false;

    api
      .getAppSettings()
      .then((settings) => {
        if (cancelled) return;
        setStorage({ kind: "ready", settings });
        setDataDir(settings.dataDir);
        setNotifyNewMail(settings.notifyNewMail);
        setNotifyNewMailWhen(settings.notifyNewMailWhen);
        setNotifyAiEnabled(settings.notifyAiEnabled);
        setBlockRemoteImagesByDefault(settings.blockRemoteImagesByDefault);
        setMinimizeToTrayOnClose(settings.minimizeToTrayOnClose);
        setStartMinimizedToTray(settings.startMinimizedToTray);
      })
      .catch((error: unknown) => {
        if (!cancelled) setStorage({ kind: "error", message: describeError(error) });
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    api
      .autostartStatus()
      .then((enabled) => {
        if (!cancelled) setAutostart(enabled);
      })
      .catch((error: unknown) => {
        if (!cancelled) setAutostartError(describeError(error));
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // 按设置区域自己的宽度收窄左栏；嵌入收件箱后不能只按整个窗口算。
  useEffect(() => {
    const updateWidth = () => {
      const measured = workspaceRef.current?.getBoundingClientRect().width ?? 0;
      setAvailableWidth(measured > 0 ? measured : window.innerWidth);
    };
    updateWidth();
    window.addEventListener("resize", updateWidth);
    const observer =
      typeof ResizeObserver === "undefined" || workspaceRef.current === null
        ? undefined
        : new ResizeObserver(updateWidth);
    if (workspaceRef.current) observer?.observe(workspaceRef.current);
    return () => {
      window.removeEventListener("resize", updateWidth);
      observer?.disconnect();
    };
  }, []);

  const settingsPaddingX = embedded ? 24 : SETTINGS_PADDING_X;
  const navMax = Math.max(
    SETTINGS_NAV_MIN,
    Math.min(
      SETTINGS_NAV_MAX,
      availableWidth - settingsPaddingX - RESIZER_WIDTH - SETTINGS_CONTENT_MIN,
    ),
  );
  const effectiveNavWidth = Math.min(navMax, clampNavWidth(navWidth));

  /** 切左栏分类；点开「关于」时顺手告诉外层清红点、记已提醒版本。 */
  function selectCategory(category: SettingsCategoryId) {
    setActiveCategory(category);
    if (category === "about") onAboutOpened?.();
  }

  /** 拖动中只改内存，够快；松手时再落盘。 */
  function changeNavWidth(next: number) {
    const clamped = clampNavWidth(next);
    navWidthRef.current = clamped;
    setNavWidth(clamped);
  }

  function commitNavWidth() {
    persistNavWidth(navWidthRef.current);
  }

  function resetNavWidth() {
    navWidthRef.current = SETTINGS_NAV_DEFAULT;
    setNavWidth(SETTINGS_NAV_DEFAULT);
    persistNavWidth(SETTINGS_NAV_DEFAULT);
  }

  /**
   * 保存「存储」分组里的设置；数据目录只能通过“更改目录”迁移。通知开关已挪到「通用」，这里仍带上它的当前值，避免覆盖。
   */
  async function saveStorage(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (storage.kind !== "ready") return;
    setSaving(true);
    setNotice(null);
    setSaveError(null);
    try {
      const saved = await api.saveAppSettings({
        dataDir: storage.settings.dataDir,
        attachmentDir: "",
        notifyNewMail,
        notifyNewMailWhen,
        notifyAiEnabled,
        blockRemoteImagesByDefault,
      });
      setStorage({ kind: "ready", settings: saved });
      setNotifyNewMail(saved.notifyNewMail);
      setNotifyAiEnabled(saved.notifyAiEnabled);
      setNotifyNewMailWhen(saved.notifyNewMailWhen);
      setBlockRemoteImagesByDefault(saved.blockRemoteImagesByDefault);
      setNotice(t("设置已保存。"));
    } catch (error: unknown) {
      setSaveError(describeError(error));
    } finally {
      setSaving(false);
    }
  }

  /** 勾选即保存「默认拦截远程图片」；带上当前其它设置字段，避免覆盖别的设置。 */
  async function saveBlockRemoteImages(next: boolean): Promise<void> {
    if (storage.kind !== "ready") return;
    const previous = blockRemoteImagesByDefault;
    setBlockRemoteImagesByDefault(next);
    setSaving(true);
    setGeneralSaveError(null);
    try {
      const saved = await api.saveAppSettings({
        dataDir: storage.settings.dataDir,
        attachmentDir: "",
        notifyNewMail,
        notifyNewMailWhen,
        notifyAiEnabled,
        blockRemoteImagesByDefault: next,
      });
      setStorage({ kind: "ready", settings: saved });
      setNotifyNewMail(saved.notifyNewMail);
      setNotifyAiEnabled(saved.notifyAiEnabled);
      setNotifyNewMailWhen(saved.notifyNewMailWhen);
      setBlockRemoteImagesByDefault(saved.blockRemoteImagesByDefault);
    } catch (error: unknown) {
      setBlockRemoteImagesByDefault(previous);
      setGeneralSaveError(describeError(error));
    } finally {
      setSaving(false);
    }
  }

  /** 勾选即保存「新邮件系统通知」；带上当前其它设置字段，避免覆盖别的设置。 */
  async function saveNotifyNewMail(next: boolean): Promise<void> {
    if (storage.kind !== "ready") return;
    const previous = notifyNewMail;
    setNotifyNewMail(next);
    setSaving(true);
    setNotifySaveError(null);
    try {
      const saved = await api.saveAppSettings({
        dataDir: storage.settings.dataDir,
        attachmentDir: "",
        notifyNewMail: next,
        notifyNewMailWhen,
        notifyAiEnabled,
        blockRemoteImagesByDefault,
      });
      setStorage({ kind: "ready", settings: saved });
      setNotifyNewMail(saved.notifyNewMail);
      setNotifyAiEnabled(saved.notifyAiEnabled);
      setNotifyNewMailWhen(saved.notifyNewMailWhen);
      setBlockRemoteImagesByDefault(saved.blockRemoteImagesByDefault);
    } catch (error: unknown) {
      setNotifyNewMail(previous);
      setNotifySaveError(describeError(error));
    } finally {
      setSaving(false);
    }
  }

  /** 保存通知触发时机；即使总开关关着，也保留用户选择。 */
  async function saveNotifyNewMailWhen(next: NotifyNewMailWhen): Promise<void> {
    if (storage.kind !== "ready") return;
    const previous = notifyNewMailWhen;
    setNotifyNewMailWhen(next);
    setSaving(true);
    setNotifySaveError(null);
    try {
      const saved = await api.saveAppSettings({
        dataDir: storage.settings.dataDir,
        attachmentDir: "",
        notifyNewMail,
        notifyAiEnabled,
        notifyNewMailWhen: next,
        blockRemoteImagesByDefault,
      });
      setStorage({ kind: "ready", settings: saved });
      setNotifyNewMail(saved.notifyNewMail);
      setNotifyAiEnabled(saved.notifyAiEnabled);
      setNotifyNewMailWhen(saved.notifyNewMailWhen);
      setBlockRemoteImagesByDefault(saved.blockRemoteImagesByDefault);
    } catch (error: unknown) {
      setNotifyNewMailWhen(previous);
      setNotifySaveError(describeError(error));
    } finally {
      setSaving(false);
    }
  }
  /**
   * 保存「通知智能识别」开关。
   *
   * 开关在「AI功能」页展示，但设置整体只有一份，统一由这里写，避免两个页面各存一份导致互相覆盖。
   * 保存前会带上当前其它设置字段，保证只改这一个开关。
   */
  async function saveNotifyAiEnabled(next: boolean): Promise<void> {
    if (storage.kind !== "ready") {
      throw new Error(t("设置还没读取好，请稍后再试"));
    }
    const saved = await api.saveAppSettings({
      dataDir: storage.settings.dataDir,
      attachmentDir: "",
      notifyNewMail,
      notifyNewMailWhen,
      notifyAiEnabled: next,
      blockRemoteImagesByDefault,
    });
    setStorage({ kind: "ready", settings: saved });
    setNotifyAiEnabled(saved.notifyAiEnabled);
    setNotifyNewMailWhen(saved.notifyNewMailWhen);
  }
  /** 先弹系统目录选择框，选完再复制、校验；全部通过以后后端才写设置。 */
  async function changeDirectory() {
    setNotice(null);
    setDirError(null);
    let picked: string | null = null;
    try {
      const chosen = await open({
        directory: true,
        multiple: false,
        title: t("选择新的数据目录"),
      });
      picked = typeof chosen === "string" ? chosen : null;
    } catch (error: unknown) {
      setDirError(t("打开目录选择失败：{0}", [describeError(error)]));
      return;
    }
    if (!picked) return; // 用户在系统对话框里点了取消
    setDataDir(picked);
    setMigrating(true);
    try {
      let result = await api.changeDataDir(picked, false);
      if (result.needsConfirmation) {
        if (!window.confirm(result.message)) return;
        result = await api.changeDataDir(picked, true);
      }
      if (result.needsConfirmation) {
        throw new Error(result.message || t("目标目录需要确认"));
      }
      const saved = await api.getAppSettings();
      setStorage({ kind: "ready", settings: saved });
      setDataDir(saved.dataDir);
      setRestartNeeded(true);
    } catch (error: unknown) {
      setDirError(t("目录切换失败：{0}", [describeError(error)]));
    } finally {
      setMigrating(false);
    }
  }

  /** 迁移完成后由用户明确选择是否清理旧目录，再重启。 */
  async function restart(cleanup: boolean) {
    setRestartError(null);
    setRestartBusy(true);
    try {
      await api.restartApp(cleanup);
    } catch (error: unknown) {
      setRestartError(t("重启失败，请手动关掉再打开：{0}", [describeError(error)]));
    } finally {
      setRestartBusy(false);
    }
  }

  /** 只打开后端当前生效的目录，前端不能指定任意路径。 */
  async function openDirectory() {
    setOpening(true);
    setNotice(null);
    setDirError(null);
    try {
      await api.openDataDir();
      setNotice(t("已打开当前数据目录。"));
    } catch (error: unknown) {
      setDirError(t("打开目录失败：{0}", [describeError(error)]));
    } finally {
      setOpening(false);
    }
  }

  /** 勾选 / 取消开机启动：写完回读真实状态；失败就回读真实状态并报错。 */
  async function toggleAutostart(next: boolean) {
    if (autostartBusy) return;
    const previous = autostart;
    setAutostartBusy(true);
    setAutostartError(null);
    try {
      setAutostart(await api.setAutostart(next));
    } catch (error: unknown) {
      setAutostartError(describeError(error));
      try {
        setAutostart(await api.autostartStatus());
      } catch {
        setAutostart(previous);
      }
    } finally {
      setAutostartBusy(false);
    }
  }

  /** 保存「启动与托盘」里的开关：只提交这两个字段，失败就回滚并报错。 */
  async function saveTraySettings(patch: {
    minimizeToTrayOnClose?: boolean;
    startMinimizedToTray?: boolean;
  }): Promise<void> {
    if (trayBusy) return;
    const previousMin = minimizeToTrayOnClose;
    const previousStart = startMinimizedToTray;
    const nextMin = patch.minimizeToTrayOnClose ?? minimizeToTrayOnClose;
    const nextStart = patch.startMinimizedToTray ?? startMinimizedToTray;
    setMinimizeToTrayOnClose(nextMin);
    setStartMinimizedToTray(nextStart);
    setTrayBusy(true);
    setTrayError(null);
    try {
      const saved = await api.setTraySettings(nextMin, nextStart);
      setMinimizeToTrayOnClose(saved.minimizeToTrayOnClose);
      setStartMinimizedToTray(saved.startMinimizedToTray);
    } catch (error: unknown) {
      setMinimizeToTrayOnClose(previousMin);
      setStartMinimizedToTray(previousStart);
      setTrayError(describeError(error));
    } finally {
      setTrayBusy(false);
    }
  }

  /** 清掉自动收集的联系人；手动的和已隐藏的后端自己会跳过。 */
  const clearAutoContacts = async () => {
    if (contactBusy) return;
    if (
      !window.confirm(
        t("清掉所有同步自动收集的联系人？你自己建或改过的、以及已隐藏的都不会动。"),
      )
    ) {
      return;
    }
    setContactBusy(true);
    try {
      const removed = await api.clearAutoContacts();
      setContactNotice(t("已清掉 {0} 条自动收集的联系人", [removed]));
    } catch (error: unknown) {
      setContactNotice(describeError(error));
    } finally {
      setContactBusy(false);
    }
  };

  return (
    <div className={embedded ? "settings-page settings-page-embedded" : "settings-page"}>
      {!embedded && (
        <AppTitleBar leading={<BackToInboxButton onClick={() => onBackToInbox?.()} />} />
      )}
      <div className="settings-workspace" ref={workspaceRef}>
        <div
          className="settings-columns"
        style={{
          gridTemplateColumns: `${effectiveNavWidth}px ${RESIZER_WIDTH}px minmax(0, 1fr)`,
        }}
      >
        <nav className="settings-nav" aria-label={t("设置分类")}>
          <ul className="settings-nav-list">
            {SETTINGS_CATEGORIES.map((category) => {
              const active = category.id === activeCategory;
              return (
                <li key={category.id}>
                  <button
                    type="button"
                    className={active ? "settings-nav-item active" : "settings-nav-item"}
                    aria-current={active ? "true" : undefined}
                    onClick={() => selectCategory(category.id)}
                  >
                    <SettingsNavIcon icon={category.icon} />
                    <span className="settings-nav-label">{t(category.label)}</span>
                    {category.id === "about" && hasUpdateNotice && (
                      <span className="settings-nav-badge">
                        <span className="visually-hidden">{t("有新版本")}</span>
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>

        <PaneResizer
          label={t("设置分类栏宽度")}
          value={effectiveNavWidth}
          min={SETTINGS_NAV_MIN}
          max={navMax}
          onChange={changeNavWidth}
          onCommit={commitNavWidth}
          onReset={resetNavWidth}
        />

        <div className="settings-content">
          <section
            className="settings-group"
            aria-label={t("通用")}
            hidden={activeCategory !== "general"}
          >
            <h2 className="settings-group-title">{t("通用")}</h2>

            <section className="panel" aria-label={t("启动与托盘")}>
              <h3 className="settings-subtitle">{t("启动与托盘")}</h3>
              <div className="switch-rows">
                <label className="switch-row">
                  <span className="switch-row-text">
                    <span className="switch-row-title">{t("开机自启动")}</span>
                    <span className="switch-row-sub">{t("系统启动时自动运行 Y-Mail")}</span>
                  </span>
                  <input
                    type="checkbox"
                    className="switch-input"
                    checked={autostart}
                    disabled={autostartBusy}
                    onChange={(event) => void toggleAutostart(event.target.checked)}
                  />
                </label>

                <label className="switch-row">
                  <span className="switch-row-text">
                    <span className="switch-row-title">{t("关闭时最小化到托盘")}</span>
                    <span className="switch-row-sub">
                      {t("点击关闭按钮时隐藏到系统托盘，而非退出应用")}</span>
                  </span>
                  <input
                    type="checkbox"
                    className="switch-input"
                    checked={minimizeToTrayOnClose}
                    disabled={trayBusy}
                    onChange={(event) =>
                      void saveTraySettings({ minimizeToTrayOnClose: event.target.checked })
                    }
                  />
                </label>

                <label className="switch-row">
                  <span className="switch-row-text">
                    <span className="switch-row-title">{t("启动时最小化到托盘")}</span>
                    <span className="switch-row-sub">
                      {t("启动后不显示主窗口，仅托盘驻留")}</span>
                  </span>
                  <input
                    type="checkbox"
                    className="switch-input"
                    checked={startMinimizedToTray}
                    disabled={trayBusy}
                    onChange={(event) =>
                      void saveTraySettings({ startMinimizedToTray: event.target.checked })
                    }
                  />
                </label>
              </div>
              {autostartError && (
                <p className="error" role="alert">
                  {t("开机启动设置失败：")}{autostartError}
                </p>
              )}
              {trayError && (
                <p className="error" role="alert">
                  {t("托盘设置保存失败：")}{trayError}
                </p>
              )}
            </section>

            <ReaderSettingsPanel active={active && activeCategory === "general"} />

            <section className="panel" aria-label={t("拦截远程图片")}>
              {storage.kind === "ready" ? (
                <div className="switch-rows">
                  <label className="switch-row">
                    <span className="switch-row-text">
                      <span className="switch-row-title settings-row-title-with-help">
                        {t("拦截远程图片")}
                        <svg
                          className="field-help"
                          role="img"
                          aria-label={t("远程图片说明")}
                          width="16"
                          height="16"
                          viewBox="0 0 16 16"
                        >
                          <title>
                            {t("远程图片默认拦截。被记住的发件人会直接显示图片，要恢复拦截就在「设置 > 通用」里移除。")}
                          </title>
                          <circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" strokeWidth="1.4" />
                          <path
                            d="M8 4.2v4.6"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.6"
                            strokeLinecap="round"
                          />
                          <circle cx="8" cy="11.6" r="0.9" fill="currentColor" />
                        </svg>
                      </span>
                    </span>
                    <input
                      type="checkbox"
                      className="switch-input"
                      checked={blockRemoteImagesByDefault}
                      disabled={saving}
                      onChange={(event) => void saveBlockRemoteImages(event.target.checked)}
                    />
                  </label>
                  {generalSaveError && (
                    <p className="error" role="alert">
                      {t("保存失败：")}{generalSaveError}
                    </p>
                  )}
                </div>
              ) : (
                <p className="hint" role="status">
                  {t("正在读取……")}</p>
              )}
            </section>

            <section className="panel" aria-label={t("通知")}>
              <h3 className="settings-subtitle">{t("通知")}</h3>
              {storage.kind === "ready" ? (
                <div className="switch-rows">
                  <label className="switch-row">
                    <span className="switch-row-text">
                      <span className="switch-row-title">{t("启用邮件系统通知")}</span>
                    </span>
                    <input
                      type="checkbox"
                      className="switch-input"
                      checked={notifyNewMail}
                      disabled={saving}
                      onChange={(event) => void saveNotifyNewMail(event.target.checked)}
                    />
                  </label>

                  <label className="switch-row">
                    <span className="switch-row-text">
                      <span className="switch-row-title">{t("通知时机")}</span>
                    </span>
                    <select
                      className="settings-row-control"
                      aria-label={t("通知时机")}
                      value={notifyNewMailWhen}
                      disabled={saving || !notifyNewMail}
                      onChange={(event) =>
                        void saveNotifyNewMailWhen(event.target.value as NotifyNewMailWhen)
                      }
                    >
                      <option value="unfocused">{t("不聚焦时通知")}</option>
                      <option value="always">{t("任何时刻都通知")}</option>
                      <option value="background">{t("仅在后台通知")}</option>
                    </select>
                  </label>
                  {notifySaveError && (
                    <p className="error" role="alert">
                      {t("保存失败：")}{notifySaveError}
                    </p>
                  )}
                </div>
              ) : (
                <p className="hint" role="status">
                  {t("正在读取……")}</p>
              )}
            </section>
          </section>

          <section
            className="settings-group"
            aria-label={t("外观")}
            hidden={activeCategory !== "appearance"}
          >
            <h2 className="settings-group-title">{t("外观")}</h2>
            <AppearanceSettingsPanel />
          </section>

          <section
            className="settings-group"
            aria-label={t("账户")}
            hidden={activeCategory !== "accounts"}
          >
            <h2 className="settings-group-title">{t("账户")}</h2>
            <SyncPollSettingsPanel />
            <SyncPanel />
            <AccountPanel proxiesVersion={proxiesVersion} accountsVersion={accountsVersion} />
          </section>

          <section
            className="settings-group"
            aria-label={t("同步")}
            hidden={activeCategory !== "settingsSync"}
          >
            <h2 className="settings-group-title">{t("同步")}</h2>
            <SettingsSyncPanel
              onProfileChanged={onGitHubProfileChanged}
              onSettingsImported={onSettingsImported}
            />
          </section>

          <section
            className="settings-group"
            aria-label={t("代理")}
            hidden={activeCategory !== "proxy"}
          >
            <h2 className="settings-group-title">{t("代理")}</h2>
            <ProxyPanel onChanged={onProxiesChanged} />
          </section>

          <section
            className="settings-group"
            aria-label={t("AI功能")}
            hidden={activeCategory !== "ai"}
          >
            <h2 className="settings-group-title">{t("AI功能")}</h2>
            <AiPanel
              notifyAiEnabled={notifyAiEnabled}
              onNotifyAiEnabledChange={saveNotifyAiEnabled}
            />
          </section>

          <section
            className="settings-group"
            aria-label={t("MCP")}
            hidden={activeCategory !== "mcp"}
          >
            <h2 className="settings-group-title">{t("MCP")}</h2>
            <McpPanel />
          </section>

          <section
            className="settings-group"
            aria-label={t("存储")}
            hidden={activeCategory !== "storage"}
          >
            <h2 className="settings-group-title">{t("存储")}</h2>
            <section
              className="panel"
              aria-busy={storage.kind === "loading" || migrating || opening}
            >
              {storage.kind === "loading" && (
                <p className="hint" role="status">
                  {t("正在读取……")}</p>
              )}
              {storage.kind === "error" && (
                <p className="error" role="alert">
                  {t("读取失败：")}{storage.message}
                </p>
              )}
              {storage.kind === "ready" && (
                <form
                  className="settings-form"
                  onSubmit={(event) => void saveStorage(event)}
                >
                  <label className="field">
                    <span>{t("数据目录")}</span>
                    <input
                      type="text"
                      value={dataDir}
                      placeholder={storage.settings.defaultDataDir}
                      onChange={(event) => setDataDir(event.target.value)}
                      spellCheck={false}
                    />
                  </label>

                  <dl className="status">
                    <dt>{t("当前生效的数据目录")}</dt>
                    <dd className="path">{storage.settings.activeDataDir}</dd>
                    <dt>{t("当前生效的附件下载目录")}</dt>
                    <dd className="path">
                      {storage.settings.activeAttachmentDir}
                      <span
                        className="storage-size"
                        title={
                          storage.settings.activeAttachmentBytes === null
                            ? undefined
                            : t("{0} 字节", [storage.settings.activeAttachmentBytes])
                        }
                      >
                        {t("占用 {0}", [formatStorageSize(storage.settings.activeAttachmentBytes)])}
                      </span>
                    </dd>
                  </dl>

                  <div className="actions">
                    <button
                      type="submit"
                      disabled={saving || migrating || opening}
                      aria-busy={saving}
                    >
                      {t("保存设置")}</button>
                    <button
                      type="button"
                      onClick={changeDirectory}
                      disabled={saving || migrating || opening}
                      aria-busy={migrating}
                    >
                      {t("更改目录")}</button>
                    <button
                      type="button"
                      onClick={openDirectory}
                      disabled={saving || migrating || opening}
                      aria-busy={opening}
                    >
                      {t("打开目录")}</button>
                  </div>

                  {migrating && (
                    <p className="hint" role="status">
                      {t("正在更改目录，请稍等……")}</p>
                  )}
                  {opening && (
                    <p className="hint" role="status">
                      {t("正在打开目录……")}</p>
                  )}
                  {notice && (
                    <p className="hint" role="status">
                      {notice}
                    </p>
                  )}
                  {saveError && (
                    <p className="error" role="alert">
                      {t("保存失败：")}{saveError}
                    </p>
                  )}
                  {dirError && (
                    <p className="error" role="alert">
                      {dirError}
                    </p>
                  )}
                </form>
              )}
            </section>
          </section>

          <section
            className="settings-group"
            aria-label={t("通讯录")}
            hidden={activeCategory !== "contacts"}
          >
            <h2 className="settings-group-title">{t("通讯录")}</h2>
            <section className="panel">
              <p className="hint">
                {t("通讯录里的联系人分两种：收信发信时自动记下来的，和你自己建或改过的。 这条只清自动记下来的那些；你自己建或改过的、以及已经藏起来的一条都不动。")}</p>
              <div className="form-actions">
                <button type="button" className="danger" disabled={contactBusy} onClick={() => void clearAutoContacts()}>
                  {t("清空自动收集的联系人")}</button>
              </div>
              {contactNotice ? <p className="notice">{contactNotice}</p> : null}
            </section>
          </section>

          <section
            className="settings-group"
            aria-label={t("关于")}
            hidden={activeCategory !== "about"}
          >
            <h2 className="settings-group-title">{t("关于")}</h2>
            <AboutPanel
              onUpdateFound={onUpdateFound}
              onUpdateSettingsChanged={onUpdateSettingsChanged}
            />
          </section>
        </div>
      </div>

      {restartNeeded && (
        <RestartChoiceDialog
          busy={restartBusy}
          error={restartError}
          onChoose={(cleanup) => void restart(cleanup)}
        />
      )}
      </div>
    </div>
  );
}
