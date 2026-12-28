//! 标题栏回归：双击最大化交给 Tauri 拖动区域，React 不再重复切换。

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const windowMock = vi.hoisted(() => ({
  minimize: vi.fn(),
  toggleMaximize: vi.fn(),
  close: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => windowMock,
}));

import AppTitleBar from "../AppTitleBar";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("应用标题栏", () => {
  it("整条标题栏都是拖动区域，双击不再由 React 切换最大化", () => {
    render(
      <AppTitleBar leading={<span>品牌</span>} actions={<button type="button">通讯录</button>} />,
    );

    const header = document.querySelector(".app-titlebar");
    expect(header).not.toBeNull();
    expect(header?.getAttribute("data-tauri-drag-region")).toBe("deep");

    // 双击不应由 React 触发最大化。
    fireEvent.doubleClick(header!);
    fireEvent.doubleClick(screen.getByText("品牌"));
    expect(windowMock.toggleMaximize).not.toHaveBeenCalled();
  });

  it("窗口按钮仍然各自可用", () => {
    render(<AppTitleBar leading={<span>品牌</span>} />);

    fireEvent.click(screen.getByRole("button", { name: "最小化" }));
    expect(windowMock.minimize).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "最大化或还原" }));
    expect(windowMock.toggleMaximize).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(windowMock.close).toHaveBeenCalledTimes(1);
  });
});
