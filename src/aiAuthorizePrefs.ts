//! "以后不再提示 AI 外发"的记忆。
//!
//! 只记住**功能名**（翻译 / 摘要 / 润色 / 起草 …），不记邮件内容、不记域名以外的任何东西，
//! 也不碰凭据。存在 `localStorage` 里：这是本机的界面偏好，跟着这台机器走。
//!
//! 存不住（隐私模式、配额满、JSON 坏掉）时安静地当"没记住"处理——宁可下次再问一遍，
//! 也不能假装记住了，把用户没同意的内容发出去。

import type { AiFunction } from "./api";

/** 存储键带上版本号，将来改结构可以不误读老数据。 */
const STORAGE_KEY = "ymail.ai.skipAuthorize.v1";

function readAll(): Set<string> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return new Set();
  }
}

function writeAll(items: Set<string>): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...items]));
  } catch {
    // 写不进去就算了：下次照样弹窗问，不静默放行。
  }
}

/** 这个功能是不是已经被用户设成"以后不再提示"。 */
export function shouldSkipAuthorize(fn: AiFunction): boolean {
  return readAll().has(fn);
}

/** 记住"以后不再提示这个功能"。 */
export function rememberSkipAuthorize(fn: AiFunction): void {
  const all = readAll();
  all.add(fn);
  writeAll(all);
}

/** 忘掉某个功能的记忆；不传功能名就全部清空。 */
export function forgetSkipAuthorize(fn?: AiFunction): void {
  if (fn === undefined) {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // 同上：清不掉不影响使用。
    }
    return;
  }
  const all = readAll();
  all.delete(fn);
  writeAll(all);
}
