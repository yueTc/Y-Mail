//! 标题栏回归：双击只切换一次、第二次能还原；拖动仍在，且不会吃掉双击。

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const windowMock = vi.hoisted(() => {
  const state = { maximized: false };
  return {
    state,
    minimize: vi.fn(),
    startDragging: vi.fn(() => Promise.resolve()),
    toggleMaximize: vi.fn(() => {
      state.maximized = !state.maximized;
      return Promise.resolve();
    }),
    close: vi.fn(),
  };
});

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => windowMock,
}));

import AppTitleBar, { AppBrand } from "../AppTitleBar";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  windowMock.state.maximized = false;
});

describe("应用标题栏", () => {
  it("品牌区不再交给 Tauri 拖动区，避免原生拖动吃掉第二次按下", () => {
    render(<AppTitleBar leading={<AppBrand />} />);

    const header = document.querySelector(".app-titlebar");
    expect(header).not.toBeNull();
    // 显式禁用 Tauri 的拖动区域，拖动和双击都由组件自己处理。
    expect(header?.getAttribute("data-tauri-drag-region")).toBe("false");
    expect(document.querySelector(".app-brand")?.hasAttribute("data-tauri-drag-region")).toBe(false);
  });

  it("双击品牌区只最大化一次，再双击能还原", () => {
    render(<AppTitleBar leading={<AppBrand />} />);

    const brand = screen.getByText("Y-Mail");

    fireEvent.doubleClick(brand);
    expect(windowMock.toggleMaximize).toHaveBeenCalledTimes(1);
    expect(windowMock.state.maximized).toBe(true);

    // 第二次双击必须走相反方向，不能原地切换两次抵消。
    fireEvent.doubleClick(brand);
    expect(windowMock.toggleMaximize).toHaveBeenCalledTimes(2);
    expect(windowMock.state.maximized).toBe(false);
  });

  it("双击按钮不会顺带最大化窗口", () => {
    render(<AppTitleBar leading={<AppBrand />} />);

    fireEvent.doubleClick(screen.getByRole("button", { name: "最大化或还原" }));
    expect(windowMock.toggleMaximize).not.toHaveBeenCalled();
  });

  it("按住品牌区移动超过阈值仍能拖动窗口", () => {
    render(<AppTitleBar leading={<AppBrand />} />);

    const brand = screen.getByText("Y-Mail");

    fireEvent.mouseDown(brand, { button: 0, clientX: 40, clientY: 20 });
    fireEvent.mouseMove(window, { clientX: 60, clientY: 20 });
    expect(windowMock.startDragging).toHaveBeenCalledTimes(1);

    fireEvent.mouseUp(window);
    expect(windowMock.startDragging).toHaveBeenCalledTimes(1);
  });

  it("原地双击不会触发拖动", () => {
    render(<AppTitleBar leading={<AppBrand />} />);

    const brand = screen.getByText("Y-Mail");

    fireEvent.mouseDown(brand, { button: 0, clientX: 40, clientY: 20 });
    fireEvent.mouseMove(window, { clientX: 42, clientY: 21 });
    fireEvent.mouseUp(window);
    fireEvent.mouseDown(brand, { button: 0, clientX: 40, clientY: 20 });
    fireEvent.mouseMove(window, { clientX: 41, clientY: 20 });
    fireEvent.mouseUp(window);
    fireEvent.doubleClick(brand);

    expect(windowMock.startDragging).not.toHaveBeenCalled();
    expect(windowMock.toggleMaximize).toHaveBeenCalledTimes(1);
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
