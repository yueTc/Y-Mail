import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";

import appIcon from "../src-tauri/icons/128x128.png";
import { t } from "./i18n";

/** 鼠标移动超过这个距离才算拖动，避免把双击吃成拖拽。 */
const DRAG_START_DISTANCE = 4;

/** 这些元素有自己的点击或输入语义，不参与窗口拖动和双击最大化。 */
const INTERACTIVE_SELECTOR = [
  "button",
  "a",
  "input",
  "select",
  "textarea",
  "label",
  "summary",
  "[contenteditable='true']",
  "[role='button']",
  "[role='link']",
  "[role='menuitem']",
  "[role='tab']",
  "[role='checkbox']",
  "[role='radio']",
  "[role='switch']",
  "[role='option']",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

function isInteractive(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(INTERACTIVE_SELECTOR) !== null;
}

type AppTitleBarProps = {
  /** 左侧固定区域，例如品牌或返回按钮。 */
  leading: ReactNode;
  /** 标题栏中间区域，用于和邮件列表栏对齐的搜索框。 */
  center?: ReactNode;
  /** 中间区域宽度；传入列表栏宽度后，搜索框会与下方栏位保持同一条竖线。 */
  centerWidth?: number;
  /** 中间区域覆盖在标题栏上方，以整个工作区为范围居中。 */
  centerOverlay?: boolean;
  /** 覆盖层的左边界，通常传邮箱栏宽度。 */
  centerInsetStart?: number;
  /** 最小化按钮前方的操作按钮。 */
  actions?: ReactNode;
  /** 左侧区域宽度；收件箱传入邮箱栏当前宽度，保证品牌和栏位对齐。 */
  leadingWidth?: number;
  className?: string;
};

/** 应用品牌：沿用安装包图标，不再另画一套标志。 */
export function AppBrand() {
  return (
    <div className="app-brand">
      <img
        className="app-brand-icon"
        src={appIcon}
        alt=""
        width={24}
        height={24}
        draggable={false}
      />
      <span className="app-brand-name">Y-Mail</span>
    </div>
  );
}

/** 通讯录和设置页共用的返回入口。 */
export function BackToInboxButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      className="titlebar-back"
      aria-label={t("返回收件箱")}
      title={t("返回收件箱")}
      onClick={onClick}
    >
      <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
        <path d="m11.5 4.5-5 5 5 5M7 9.5h7" />
      </svg>
      <span>{t("收件箱")}</span>
    </button>
  );
}

function windowAction(event: ReactMouseEvent<HTMLElement>): void {
  event.preventDefault();
  event.stopPropagation();
}

/** 自定义窗口按钮；浏览器预览时没有 Tauri 窗口，不渲染空按钮。 */
function WindowControls() {
  if (!isTauri()) return null;
  const currentWindow = getCurrentWindow();

  return (
    <div className="window-controls" aria-label={t("窗口控制")}>
      <button
        type="button"
        className="window-control-button"
        aria-label={t("最小化")}
        title={t("最小化")}
        onClick={() => void currentWindow.minimize()}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="M3 8.5h10" />
        </svg>
      </button>
      <button
        type="button"
        className="window-control-button"
        aria-label={t("最大化或还原")}
        title={t("最大化或还原")}
        onClick={() => void currentWindow.toggleMaximize()}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <rect x="3.5" y="3.5" width="9" height="9" />
        </svg>
      </button>
      <button
        type="button"
        className="window-control-button window-control-close"
        aria-label={t("关闭")}
        title={t("关闭")}
        onClick={() => void currentWindow.close()}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="m4 4 8 8M12 4l-8 8" />
        </svg>
      </button>
    </div>
  );
}

/**
 * 应用自己的窗口栏。系统标题栏关闭后，这里负责拖动和窗口按钮；
 * 操作按钮仍保持普通点击语义，不参与拖动。
 *
 * 拖动和双击都由这里自己处理，不再交给 Tauri 的拖动区域：Tauri 在第一次
 * 按下时就会开始原生窗口移动，X11（Openbox）下快速双击的第二次按下会被
 * 这次移动吞掉，表现为双击最大化时灵时不灵。改成鼠标移动超过阈值才开始
 * 拖动后，原地双击就不会触发拖动，双击事件能稳定送到这里。
 */
export default function AppTitleBar({
  leading,
  center,
  centerWidth,
  centerOverlay = false,
  centerInsetStart,
  actions,
  leadingWidth,
  className = "",
}: AppTitleBarProps) {
  const actionsRef = useRef<HTMLDivElement | null>(null);
  // 右侧操作按钮（通讯录、窗口按钮等）会占住标题栏右边一段。搜索框铺在
  // 覆盖层里居中时，必须先把这段宽度让出来，否则会压到「通讯录」上。
  const [actionsWidth, setActionsWidth] = useState(0);
  useLayoutEffect(() => {
    const element = actionsRef.current;
    if (element === null) return;
    const updateWidth = () => setActionsWidth(element.getBoundingClientRect().width);
    updateWidth();
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateWidth);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, []);

  // 按下时先记位置；只有真的移动了才让系统开始拖动。
  const dragCleanup = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => dragCleanup.current?.(), []);

  const beginDrag = (event: ReactMouseEvent<HTMLElement>) => {
    if (event.button !== 0 || !isTauri()) return;
    if (isInteractive(event.target)) return;
    dragCleanup.current?.();

    const startX = event.clientX;
    const startY = event.clientY;
    let started = false;
    const onMove = (moveEvent: MouseEvent) => {
      if (started) return;
      if (
        Math.abs(moveEvent.clientX - startX) < DRAG_START_DISTANCE &&
        Math.abs(moveEvent.clientY - startY) < DRAG_START_DISTANCE
      ) {
        return;
      }
      started = true;
      cleanup();
      void getCurrentWindow().startDragging();
    };
    const onUp = () => cleanup();
    function cleanup() {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      dragCleanup.current = null;
    }
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    dragCleanup.current = cleanup;
  };

  const toggleMaximize = (event: ReactMouseEvent<HTMLElement>) => {
    if (!isTauri()) return;
    if (isInteractive(event.target)) return;
    void getCurrentWindow().toggleMaximize();
  };

  return (
    <header
      className={className ? `app-titlebar ${className}` : "app-titlebar"}
      data-tauri-drag-region="false"
      onMouseDown={beginDrag}
      onDoubleClick={toggleMaximize}
    >
      <div
        className="app-titlebar-leading"
        style={leadingWidth === undefined ? undefined : { width: leadingWidth }}
      >
        {leading}
      </div>
      {center !== undefined && (
        <div
          className={centerOverlay ? "app-titlebar-center is-overlay" : "app-titlebar-center"}
          style={{
            width: centerWidth,
            left: centerOverlay ? centerInsetStart : undefined,
            right: centerOverlay && actionsWidth > 0 ? actionsWidth + 8 : undefined,
          }}
        >
          {center}
        </div>
      )}
      <div className="app-titlebar-drag" aria-hidden="true" />
      <div ref={actionsRef} className="app-titlebar-actions" onMouseDown={windowAction}>
        {actions}
        <WindowControls />
      </div>
    </header>
  );
}
