//! 界面材质：只改本地显示，不涉及邮件数据，也不发网络请求。
//!
//! 四种材质都写到 <html data-material="...">，CSS 根据这个属性切换底色、
//! 半透明度、模糊强度和面板阴影。默认用「实色」，性能和可读性最稳。

import { isTauri } from "@tauri-apps/api/core";
import { Effect, getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useState } from "react";

/** 可选界面材质。 */
export type MaterialStyle = "solid" | "acrylic" | "mica" | "glass";

/** 本地存储键：界面材质。 */
export const MATERIAL_STYLE_KEY = "ymail.material-style.v1";

/** 本地存储键：透明材质的背景不透明度。 */
export const MATERIAL_OPACITY_KEY = "ymail.material-opacity.v1";

/** 本地存储键：第一栏和标题栏是否带底色。 */
export const MATERIAL_CHROME_BACKGROUND_KEY = "ymail.material-chrome-background.v1";

/** 实际材质写在 <html> 上的属性名。 */
export const MATERIAL_ATTRIBUTE = "data-material";

/** 第一栏和标题栏底色开关写在 <html> 上的属性名。 */
export const MATERIAL_CHROME_BACKGROUND_ATTRIBUTE = "data-material-chrome-background";

/** 透明度通过根节点 CSS 变量传给所有材质面板。 */
export const MATERIAL_OPACITY_CSS_VARIABLE = "--material-opacity";

export const MATERIAL_OPACITY_DEFAULT = 65;
export const MATERIAL_OPACITY_MIN = 30;
export const MATERIAL_OPACITY_MAX = 100;
export const MATERIAL_CHROME_BACKGROUND_DEFAULT = true;

/** 同一窗口里改材质后通知其它组件刷新；浏览器自带的 storage 事件只在别的窗口触发。 */
const MATERIAL_STYLE_EVENT = "ymail:material-style-change";
const MATERIAL_OPACITY_EVENT = "ymail:material-opacity-change";
const MATERIAL_CHROME_BACKGROUND_EVENT = "ymail:material-chrome-background-change";

export type MaterialStyleOption = {
  id: MaterialStyle;
  label: string;
  description: string;
};

/** 顺序即界面选项顺序。 */
export const MATERIAL_STYLE_OPTIONS: readonly MaterialStyleOption[] = [
  {
    id: "solid",
    label: "实色",
    description: "清晰、稳妥，性能最好",
  },
  {
    id: "mica",
    label: "云母",
    description: "细纹底图，像 Windows 11",
  },
  {
    id: "acrylic",
    label: "亚克力",
    description: "半透明，颜色更活",
  },
  {
    id: "glass",
    label: "磨砂玻璃",
    description: "强模糊，玻璃层次更明显",
  },
];

export const MATERIAL_STYLE_DEFAULT: MaterialStyle = "solid";

/** 透明材质对应的 Windows 原生窗口效果；实色返回 null。 */
export type NativeMaterialEffect = "mica" | "acrylic" | null;

export function nativeEffectForMaterial(style: MaterialStyle): NativeMaterialEffect {
  switch (normalizeMaterialStyle(style)) {
    case "mica":
      return "mica";
    case "acrylic":
      return "acrylic";
    case "glass":
      // Windows 11 的普通模糊在拖动时会掉帧；磨砂玻璃也走更稳的亚克力通道。
      return "acrylic";
    default:
      return null;
  }
}

/**
 * 把材质同步给真正的桌面窗口。
 *
 * 浏览器预览没有 Tauri 窗口，直接跳过；Windows 原生效果失败时也不影响
 * 页面内的半透明和模糊，界面仍能正常使用。
 */
export async function applyNativeMaterialEffect(style: MaterialStyle) {
  if (!isTauri()) return;
  try {
    const appWindow = getCurrentWindow();
    const effect = nativeEffectForMaterial(style);
    if (effect === null) {
      await appWindow.clearEffects();
      return;
    }
    const nativeEffect = effect === "mica" ? Effect.Mica : Effect.Acrylic;
    await appWindow.setEffects({ effects: [nativeEffect] });
  } catch {
    // 系统不支持窗口特效时保留 CSS 半透明效果，不打断用户操作。
  }
}

/** 只认白名单，别的都当没设置过。 */
export function isMaterialStyle(value: unknown): value is MaterialStyle {
  return (
    typeof value === "string" &&
    MATERIAL_STYLE_OPTIONS.some((option) => option.id === value)
  );
}

export function normalizeMaterialStyle(value: unknown): MaterialStyle {
  return isMaterialStyle(value) ? value : MATERIAL_STYLE_DEFAULT;
}

/** 读本地存储里的材质；读不到或存坏了就用实色。 */
export function readStoredMaterialStyle(): MaterialStyle {
  try {
    return normalizeMaterialStyle(window.localStorage.getItem(MATERIAL_STYLE_KEY));
  } catch {
    return MATERIAL_STYLE_DEFAULT;
  }
}

/** 把材质写到根节点，CSS 会跟着整套换底。 */
export function applyMaterialStyle(style: MaterialStyle) {
  const next = normalizeMaterialStyle(style);
  document.documentElement.setAttribute(MATERIAL_ATTRIBUTE, next);
  void applyNativeMaterialEffect(next);
}

/** 启动时按本地偏好先上一次材质，避免加载后才换。 */
export function applyStoredMaterialStyle() {
  applyMaterialStyle(readStoredMaterialStyle());
}

/** 写材质并通知同窗口的其它组件；存储不可用时只影响下次打开。 */
export function writeStoredMaterialStyle(style: MaterialStyle) {
  const next = normalizeMaterialStyle(style);
  try {
    window.localStorage.setItem(MATERIAL_STYLE_KEY, next);
  } catch {
    // 本地存储不可用时忽略，界面照常当场切换。
  }
  applyMaterialStyle(next);
  window.dispatchEvent(new CustomEvent(MATERIAL_STYLE_EVENT, { detail: next }));
}

/** 外观设置共用的材质状态：[当前选择, 改选择]。 */
export function useMaterialStyle(): [MaterialStyle, (value: MaterialStyle) => void] {
  const [style, setStyle] = useState<MaterialStyle>(() => readStoredMaterialStyle());

  useEffect(() => {
    const sync = () => {
      const stored = readStoredMaterialStyle();
      applyMaterialStyle(stored);
      setStyle(stored);
    };
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      setStyle(normalizeMaterialStyle(detail));
    };
    applyStoredMaterialStyle();
    window.addEventListener("storage", sync);
    window.addEventListener(MATERIAL_STYLE_EVENT, onChanged);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(MATERIAL_STYLE_EVENT, onChanged);
    };
  }, []);

  const update = useCallback((value: MaterialStyle) => {
    writeStoredMaterialStyle(value);
    setStyle(normalizeMaterialStyle(value));
  }, []);

  return [style, update];
}

/** 把任意输入收拾成 30% 到 100% 的整数；存坏时回到默认值。 */
export function normalizeMaterialOpacity(value: unknown): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(parsed)) return MATERIAL_OPACITY_DEFAULT;
  return Math.min(MATERIAL_OPACITY_MAX, Math.max(MATERIAL_OPACITY_MIN, Math.round(parsed)));
}

/** 读本地存储里的透明度；读不到或存坏了就用默认值。 */
export function readStoredMaterialOpacity(): number {
  try {
    return normalizeMaterialOpacity(window.localStorage.getItem(MATERIAL_OPACITY_KEY));
  } catch {
    return MATERIAL_OPACITY_DEFAULT;
  }
}

/** 把透明度写到根节点 CSS 变量，所有透明材质会一起更新。 */
export function applyMaterialOpacity(opacity: number) {
  const next = normalizeMaterialOpacity(opacity);
  document.documentElement.style.setProperty(MATERIAL_OPACITY_CSS_VARIABLE, `${next}%`);
}

/** 启动时先恢复透明度，避免第一帧从默认值跳到用户设置。 */
export function applyStoredMaterialOpacity() {
  applyMaterialOpacity(readStoredMaterialOpacity());
}

/** 写透明度并通知同窗口的其它组件。 */
export function writeStoredMaterialOpacity(opacity: number) {
  const next = normalizeMaterialOpacity(opacity);
  try {
    window.localStorage.setItem(MATERIAL_OPACITY_KEY, String(next));
  } catch {
    // 本地存储不可用时忽略，界面照常当场切换。
  }
  applyMaterialOpacity(next);
  window.dispatchEvent(new CustomEvent(MATERIAL_OPACITY_EVENT, { detail: next }));
}

/** 外观设置共用的透明度状态：[当前百分比, 改百分比]。 */
export function useMaterialOpacity(): [number, (value: number) => void] {
  const [opacity, setOpacity] = useState<number>(() => readStoredMaterialOpacity());

  useEffect(() => {
    const sync = () => {
      const stored = readStoredMaterialOpacity();
      applyMaterialOpacity(stored);
      setOpacity(stored);
    };
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      setOpacity(normalizeMaterialOpacity(detail));
    };
    applyStoredMaterialOpacity();
    window.addEventListener("storage", sync);
    window.addEventListener(MATERIAL_OPACITY_EVENT, onChanged);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(MATERIAL_OPACITY_EVENT, onChanged);
    };
  }, []);

  const update = useCallback((value: number) => {
    writeStoredMaterialOpacity(value);
    setOpacity(normalizeMaterialOpacity(value));
  }, []);

  return [opacity, update];
}

/** 底色开关只认开关值；存坏时回到默认开启。 */
export function normalizeMaterialChromeBackground(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "1" || normalized === "true" || normalized === "on") return true;
    if (normalized === "0" || normalized === "false" || normalized === "off") return false;
  }
  return MATERIAL_CHROME_BACKGROUND_DEFAULT;
}

/** 读本地存储里的第一栏和标题栏底色开关。 */
export function readStoredMaterialChromeBackground(): boolean {
  try {
    return normalizeMaterialChromeBackground(window.localStorage.getItem(MATERIAL_CHROME_BACKGROUND_KEY));
  } catch {
    return MATERIAL_CHROME_BACKGROUND_DEFAULT;
  }
}

/** 把底色开关写到根节点，CSS 会据此决定第一栏和标题栏是否铺底色。 */
export function applyMaterialChromeBackground(enabled: boolean) {
  document.documentElement.setAttribute(
    MATERIAL_CHROME_BACKGROUND_ATTRIBUTE,
    enabled ? "on" : "off",
  );
}

/** 启动时先恢复开关，避免第一栏先闪一下底色。 */
export function applyStoredMaterialChromeBackground() {
  applyMaterialChromeBackground(readStoredMaterialChromeBackground());
}

/** 写底色开关并通知同窗口的其它组件。 */
export function writeStoredMaterialChromeBackground(enabled: boolean) {
  const next = normalizeMaterialChromeBackground(enabled);
  try {
    window.localStorage.setItem(MATERIAL_CHROME_BACKGROUND_KEY, next ? "1" : "0");
  } catch {
    // 本地存储不可用时忽略，界面照常当场切换。
  }
  applyMaterialChromeBackground(next);
  window.dispatchEvent(new CustomEvent(MATERIAL_CHROME_BACKGROUND_EVENT, { detail: next }));
}

/** 外观设置共用的底色开关状态：[是否开启, 改开关]。 */
export function useMaterialChromeBackground(): [boolean, (value: boolean) => void] {
  const [enabled, setEnabled] = useState<boolean>(() => readStoredMaterialChromeBackground());

  useEffect(() => {
    const sync = () => {
      const stored = readStoredMaterialChromeBackground();
      applyMaterialChromeBackground(stored);
      setEnabled(stored);
    };
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      setEnabled(normalizeMaterialChromeBackground(detail));
    };
    applyStoredMaterialChromeBackground();
    window.addEventListener("storage", sync);
    window.addEventListener(MATERIAL_CHROME_BACKGROUND_EVENT, onChanged);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(MATERIAL_CHROME_BACKGROUND_EVENT, onChanged);
    };
  }, []);

  const update = useCallback((value: boolean) => {
    const next = normalizeMaterialChromeBackground(value);
    writeStoredMaterialChromeBackground(next);
    setEnabled(next);
  }, []);

  return [enabled, update];
}
