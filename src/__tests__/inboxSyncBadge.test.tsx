//! 多邮箱同步数量回归：统一入口合计，账号入口只显示当前邮箱。

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import InboxPanel from "../InboxPanel";
import { api, type SyncStatus } from "../api";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: () => ({ getVirtualItems: () => [], getTotalSize: () => 0 }),
}));

vi.mock("../api", async (importOriginal) => {
  const original = await importOriginal<typeof import("../api")>();
  return {
    ...original,
    api: {
      ...original.api,
      listAiProviders: vi.fn().mockResolvedValue([]),
      listLabelGroups: vi.fn().mockResolvedValue([]),
      listInboxThreads: vi.fn().mockResolvedValue({ items: [], total: 0 }),
      listInboxMessages: vi.fn().mockResolvedValue({ items: [], total: 0 }),
      listInboxFolders: vi.fn().mockResolvedValue([]),
      inboxSummary: vi.fn(),
      syncStatus: vi.fn(),
      stopSync: vi.fn().mockResolvedValue(undefined),
      startSync: vi.fn().mockResolvedValue(1),
    },
  };
});

function status(accountId: number, progress: number, total = progress): SyncStatus {
  return {
    accountId,
    email: `mail${accountId}@example.com`,
    state: "syncing",
    stateLabel: "同步中",
    progress,
    total,
    message: "",
    needsReauth: false,
    updatedAt: "2026-10-15T00:00:00Z",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.syncStatus).mockResolvedValue([
    status(1, 1306), status(2, 200), status(3, 30, 50),
  ]);
  vi.mocked(api.inboxSummary).mockResolvedValue({
    accounts: [1, 2, 3].map((accountId) => ({
      accountId,
      email: `mail${accountId}@example.com`,
      displayName: `邮箱${accountId}`,
      color: "#3366ff",
      enabled: true,
      messageCount: 0,
      unreadCount: 0,
    })),
    totalMessages: 0,
    totalUnread: 0,
  });
});

afterEach(cleanup);

async function refreshButton() {
  await screen.findByRole("button", { name: "邮箱1" });
  const refresh = screen.getByRole("button", { name: "刷新" }) as HTMLButtonElement;
  await waitFor(() => expect(refresh.disabled).toBe(false));
  return refresh;
}

describe("刷新图标与多邮箱同步状态", () => {
  it("去掉文字标签，旋转时悬停显示合计和各邮箱进度", async () => {
    const { container } = render(<InboxPanel />);
    const button = await refreshButton();
    expect(container.querySelector(".sync-badge")).toBeNull();
    expect(screen.queryByText(/同步中/)).toBeNull();
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.title).toContain("同步中 1536/1556");
    for (const [accountId, progress, total] of [[1, 1306, 1306], [2, 200, 200], [3, 30, 50]]) {
      expect(button.title).toContain(`mail${accountId}@example.com`);
      expect(button.title).toContain(`进度 ${progress}/${total}`);
    }
    expect(button.querySelector(".sync-error-dot")).toBeNull();
  });

  it("切换账号仅显示该邮箱数量，回到统一入口恢复合计", async () => {
    render(<InboxPanel />);
    const button = await refreshButton();
    fireEvent.click(screen.getByRole("button", { name: "邮箱2" }));
    await waitFor(() => expect(button.title).toContain("同步中 200/200"));
    expect(button.title).toContain("mail2@example.com");
    expect(button.title).not.toContain("mail1@example.com");
    fireEvent.click(screen.getByRole("button", { name: /未读邮件/ }));
    await waitFor(() => expect(button.title).toContain("同步中 1536/1556"));
  });

  it("一个邮箱同步、另一个出错时红点独立于旋转的箭头，只重试失败账号", async () => {
    vi.mocked(api.syncStatus).mockResolvedValue([
      status(1, 1306),
      { ...status(2, 100, 200), state: "error", stateLabel: "同步出错", message: "连接超时" },
    ]);
    render(<InboxPanel />);
    const button = await refreshButton();
    expect(button.title).toContain("同步出错 1406/1506");
    expect(button.title).toContain("连接超时");
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.querySelector(":scope > .sync-error-dot")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "邮箱1" }));
    expect(button.querySelector(".sync-error-dot")).toBeNull();
    expect(button.title).not.toContain("连接超时");
    fireEvent.click(screen.getByRole("button", { name: /未读邮件/ }));
    await waitFor(() => expect(button.disabled).toBe(false));
    vi.mocked(api.syncStatus).mockResolvedValue([
      { ...status(2, 200), state: "idle_waiting", stateLabel: "等待新邮件" },
    ]);
    fireEvent.click(button);
    await waitFor(() => expect(button.querySelector(".sync-error-dot")).toBeNull());
    expect(vi.mocked(api.stopSync).mock.calls).toEqual([[2]]);
    expect(vi.mocked(api.startSync).mock.calls).toEqual([[2]]);
    expect(button.getAttribute("aria-busy")).toBe("false");
    expect(button.title).toBe("刷新");
  });

  it.each(["connecting", "backfilling"] as const)("%s 时旋转，点击仍正常刷新列表", async (state) => {
    vi.mocked(api.syncStatus).mockResolvedValue([{ ...status(1, 10), state }]);
    render(<InboxPanel />);
    const button = await refreshButton();
    expect(button.getAttribute("aria-busy")).toBe("true");
    vi.mocked(api.listInboxMessages).mockClear();
    fireEvent.click(button);
    await waitFor(() => expect(api.listInboxMessages).toHaveBeenCalled());
    expect(api.stopSync).not.toHaveBeenCalled();
  });

  it.each(["needs_reauth", "error"] as const)("%s 时有红点，箭头静止", async (state) => {
    vi.mocked(api.syncStatus).mockResolvedValue([{ ...status(1, 1), state, stateLabel: "同步异常" }]);
    render(<InboxPanel />);
    const button = await refreshButton();
    expect(button.getAttribute("aria-busy")).toBe("false");
    expect(button.querySelector(".sync-error-dot")).toBeTruthy();
    expect(button.getAttribute("aria-description")).toContain("同步异常");
  });

  it("有邮箱尚未取得总数时不把局部数量当成全部数量", async () => {
    vi.mocked(api.syncStatus).mockResolvedValue([status(1, 1306), status(2, 20, 0)]);
    render(<InboxPanel />);
    const button = await refreshButton();
    expect(button.title).not.toContain("同步中 1306/");
    expect(button.title).toContain("已处理 20 封");
  });

  it("空闲或等待新邮件时图标静止，忽略已经删除的邮箱错误", async () => {
    vi.mocked(api.syncStatus).mockResolvedValue([
      { ...status(1, 1306), state: "idle", stateLabel: "空闲" },
      { ...status(2, 200), state: "idle_waiting", stateLabel: "等待新邮件" },
      { ...status(4, 0), state: "error", stateLabel: "同步出错" },
    ]);
    render(<InboxPanel />);
    const button = await refreshButton();
    expect(button.getAttribute("aria-busy")).toBe("false");
    expect(button.title).toBe("刷新");
    expect(button.querySelector(".sync-error-dot")).toBeNull();
  });

  it("没有同步状态时保持普通刷新按钮", async () => {
    vi.mocked(api.syncStatus).mockResolvedValue([]);
    render(<InboxPanel />);
    const button = await refreshButton();
    expect(button.title).toBe("刷新");
    expect(button.getAttribute("aria-busy")).toBe("false");
    expect(button.querySelector(".sync-error-dot")).toBeNull();
  });

  it("设置同步导入账号后，邮箱栏立即显示新账号", async () => {
    const view = render(<InboxPanel accountsVersion={0} />);
    await screen.findByRole("button", { name: "邮箱1" });

    vi.mocked(api.inboxSummary).mockResolvedValue({
      accounts: [1, 2].map((accountId) => ({
        accountId,
        email: `mail${accountId}@example.com`,
        displayName: `邮箱${accountId}`,
        color: "#3366ff",
        enabled: true,
        messageCount: 0,
        unreadCount: 0,
      })),
      totalMessages: 0,
      totalUnread: 0,
    });
    view.rerender(<InboxPanel accountsVersion={1} />);

    expect(await screen.findByRole("button", { name: "邮箱2" })).toBeTruthy();
  });
});
