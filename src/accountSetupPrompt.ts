//! 新安装和升级后的账号配置提醒。
//!
//! 数据目录向导可能直接结束，也可能选目录后重启；用本地待办标记把这两种
//! 情况接起来。标记只表示“还应弹一次添加邮箱”，不保存任何账号或凭据。

export const ACCOUNT_SETUP_PROMPT_KEY = "ymail.account-setup-prompt.v1";
export const LAST_SEEN_APP_VERSION_KEY = "ymail.last-seen-app-version.v1";

/** 自动弹窗模式：初次安装只在没有账号时弹，版本更新后强制弹一次。 */
export type AccountSetupPromptMode = "missing-account" | "always";

/** 记下一条一次性待办：下次回到主界面时检查有没有邮箱账号。 */
export function markAccountSetupPromptPending(): void {
  try {
    window.localStorage.setItem(ACCOUNT_SETUP_PROMPT_KEY, "1");
  } catch {
    // 本地存储不可用时不影响应用启动，只是无法跨重启保留提醒。
  }
}

/** 读取待办但不删除；首次启动向导还没结束时不能提前消费。 */
export function readAccountSetupPromptPending(): boolean {
  try {
    return window.localStorage.getItem(ACCOUNT_SETUP_PROMPT_KEY) === "1";
  } catch {
    return false;
  }
}

/** 消费一次性待办。 */
export function consumeAccountSetupPromptPending(): boolean {
  if (!readAccountSetupPromptPending()) return false;
  try {
    window.localStorage.removeItem(ACCOUNT_SETUP_PROMPT_KEY);
  } catch {
    // 删除失败也不影响这一次提醒。
  }
  return true;
}

/** 记住本次运行的应用版本；首次安装也要记，免得下次被误判成升级。 */
export function rememberAppVersion(version: string): void {
  const normalized = version.trim();
  if (!normalized) return;
  try {
    window.localStorage.setItem(LAST_SEEN_APP_VERSION_KEY, normalized);
  } catch {
    // 本地存储不可用时忽略，不影响应用启动。
  }
}

/**
 * 检查版本是否变化并立即记住新版本。
 *
 * 只有主界面已经启动、且不是全新安装时才调用。返回真表示本次要强制弹一次
 * 添加邮箱；同一个版本只返回一次真。
 */
export function shouldPromptForAppVersion(version: string): boolean {
  const normalized = version.trim();
  if (!normalized) return false;
  try {
    const previous = window.localStorage.getItem(LAST_SEEN_APP_VERSION_KEY);
    window.localStorage.setItem(LAST_SEEN_APP_VERSION_KEY, normalized);
    return previous !== normalized;
  } catch {
    return false;
  }
}