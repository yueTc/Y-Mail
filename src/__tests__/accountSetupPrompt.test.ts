import { beforeEach, describe, expect, it } from "vitest";

import {
  ACCOUNT_SETUP_PROMPT_KEY,
  consumeAccountSetupPromptPending,
  LAST_SEEN_APP_VERSION_KEY,
  markAccountSetupPromptPending,
  readAccountSetupPromptPending,
  rememberAppVersion,
  shouldPromptForAppVersion,
} from "../accountSetupPrompt";

describe("新安装账号配置提醒", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("标记后可以读取，消费一次就删除", () => {
    markAccountSetupPromptPending();

    expect(readAccountSetupPromptPending()).toBe(true);
    expect(consumeAccountSetupPromptPending()).toBe(true);
    expect(readAccountSetupPromptPending()).toBe(false);
    expect(consumeAccountSetupPromptPending()).toBe(false);
  });

  it("其他值不算待办", () => {
    window.localStorage.setItem(ACCOUNT_SETUP_PROMPT_KEY, "0");
    expect(readAccountSetupPromptPending()).toBe(false);
  });
});
describe("应用更新提醒", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("版本变化时返回真并记住新版本，同一版本不重复", () => {
    window.localStorage.setItem(LAST_SEEN_APP_VERSION_KEY, "0.4.8");

    expect(shouldPromptForAppVersion("0.4.9")).toBe(true);
    expect(window.localStorage.getItem(LAST_SEEN_APP_VERSION_KEY)).toBe("0.4.9");
    expect(shouldPromptForAppVersion("0.4.9")).toBe(false);
  });

  it("首次安装可以只记版本不触发更新提醒", () => {
    rememberAppVersion("0.4.9");

    expect(window.localStorage.getItem(LAST_SEEN_APP_VERSION_KEY)).toBe("0.4.9");
    expect(shouldPromptForAppVersion("0.4.9")).toBe(false);
  });

  it("空版本号不做判断", () => {
    expect(shouldPromptForAppVersion("   ")).toBe(false);
    expect(window.localStorage.getItem(LAST_SEEN_APP_VERSION_KEY)).toBeNull();
  });
});