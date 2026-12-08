//! 全新安装完成后要接着弹一次添加邮箱，已有账号时不能重复打扰。

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "../App";
import {
  ACCOUNT_SETUP_PROMPT_KEY,
  LAST_SEEN_APP_VERSION_KEY,
  markAccountSetupPromptPending,
} from "../accountSetupPrompt";
import { api, type AppSettings } from "../api";

vi.mock("../api", () => ({
  describeError: (error: unknown) => error instanceof Error ? error.message : String(error),
  api: {
    getAppSettings: vi.fn(),
    appVersion: vi.fn(),
    checkForUpdate: vi.fn(),
  },
}));

vi.mock("../FirstRunWizard", () => ({
  default: ({ onDone }: { onDone: () => void }) => (
    <button type="button" onClick={onDone}>完成数据目录向导</button>
  ),
}));

vi.mock("../InboxPanel", () => ({
  default: ({
    autoOpenAccountSetupMode,
  }: {
    autoOpenAccountSetupMode?: "missing-account" | "always" | null;
  }) => (
    <div>
      {autoOpenAccountSetupMode === "always"
        ? "更新账号引导已打开"
        : autoOpenAccountSetupMode === "missing-account"
          ? "新装账号引导已打开"
          : "账号引导未打开"}
    </div>
  ),
}));

vi.mock("../ContactsWorkspace", () => ({ default: () => null }));
vi.mock("../SettingsWorkspace", () => ({ default: () => null }));
vi.mock("../WorkspaceShell", () => ({
  default: ({ inbox }: { inbox: ReactNode }) => <main>{inbox}</main>,
}));

const SETTINGS: AppSettings = {
  dataDir: "",
  attachmentDir: "",
  notifyNewMail: true,
  notifyNewMailWhen: "unfocused",
  notifyAiEnabled: false,
  blockRemoteImagesByDefault: true,
  minimizeToTrayOnClose: true,
  startMinimizedToTray: false,
  autoCheckUpdate: false,
  updateCheckIntervalHours: 24,
  syncPollIntervalSeconds: 60,
  defaultDataDir: "C:/Users/me/AppData/Roaming/com.ymail.desktop",
  defaultAttachmentDir: "C:/Users/me/AppData/Roaming/com.ymail.desktop/downloads",
  activeDataDir: "C:/Users/me/AppData/Roaming/com.ymail.desktop",
  activeAttachmentDir: "C:/Users/me/AppData/Roaming/com.ymail.desktop/downloads",
  activeAttachmentBytes: null,
  firstRun: false,
  classifyEnabled: false,
  classifyConfidencePercent: 75,
  classifySkipManualConfirm: false,
};

beforeEach(() => {
  window.localStorage.clear();
  vi.mocked(api.getAppSettings).mockResolvedValue(SETTINGS);
  vi.mocked(api.appVersion).mockResolvedValue("0.4.9");
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("新安装账号引导", () => {
  it("数据目录向导结束后打开添加邮箱", async () => {
    vi.mocked(api.getAppSettings).mockResolvedValue({ ...SETTINGS, firstRun: true });
    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: "完成数据目录向导" }));

    expect(await screen.findByText("新装账号引导已打开")).toBeTruthy();
    await waitFor(() => expect(window.localStorage.getItem(ACCOUNT_SETUP_PROMPT_KEY)).toBeNull());
  });

  it("选目录后重启也能继续弹出一次", async () => {
    window.localStorage.setItem(LAST_SEEN_APP_VERSION_KEY, "0.4.9");
    markAccountSetupPromptPending();
    render(<App />);

    expect(await screen.findByText("新装账号引导已打开")).toBeTruthy();
    await waitFor(() => expect(window.localStorage.getItem(ACCOUNT_SETUP_PROMPT_KEY)).toBeNull());
  });

  it("应用版本变化后强制弹出，同一版本只弹一次", async () => {
    window.localStorage.setItem(LAST_SEEN_APP_VERSION_KEY, "0.4.8");
    const first = render(<App />);

    expect(await screen.findByText("更新账号引导已打开")).toBeTruthy();
    await waitFor(() =>
      expect(window.localStorage.getItem(LAST_SEEN_APP_VERSION_KEY)).toBe("0.4.9"),
    );

    first.unmount();
    render(<App />);
    await waitFor(() => expect(api.appVersion).toHaveBeenCalledTimes(2));
    expect(screen.getByText("账号引导未打开")).toBeTruthy();
  });
});