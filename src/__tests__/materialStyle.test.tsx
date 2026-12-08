//! 界面材质：本地保存、启动恢复，以及外观页的材质和透明度设置。

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import AppearanceSettingsPanel from "../AppearanceSettingsPanel";
import {
  MATERIAL_ATTRIBUTE,
  MATERIAL_CHROME_BACKGROUND_ATTRIBUTE,
  MATERIAL_CHROME_BACKGROUND_KEY,
  MATERIAL_OPACITY_CSS_VARIABLE,
  MATERIAL_OPACITY_DEFAULT,
  MATERIAL_OPACITY_KEY,
  MATERIAL_STYLE_KEY,
  applyStoredMaterialChromeBackground,
  applyStoredMaterialOpacity,
  applyStoredMaterialStyle,
  nativeEffectForMaterial,
  normalizeMaterialChromeBackground,
  normalizeMaterialOpacity,
  normalizeMaterialStyle,
  readStoredMaterialChromeBackground,
  readStoredMaterialOpacity,
  readStoredMaterialStyle,
  writeStoredMaterialChromeBackground,
  writeStoredMaterialOpacity,
  writeStoredMaterialStyle,
} from "../materialStyle";

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute(MATERIAL_ATTRIBUTE);
  document.documentElement.removeAttribute(MATERIAL_CHROME_BACKGROUND_ATTRIBUTE);
  document.documentElement.style.removeProperty(MATERIAL_OPACITY_CSS_VARIABLE);
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  document.documentElement.removeAttribute(MATERIAL_ATTRIBUTE);
  document.documentElement.removeAttribute(MATERIAL_CHROME_BACKGROUND_ATTRIBUTE);
  document.documentElement.style.removeProperty(MATERIAL_OPACITY_CSS_VARIABLE);
});

describe("界面材质", () => {
  it("默认使用实色，存坏的值也退回实色", () => {
    expect(readStoredMaterialStyle()).toBe("solid");
    expect(normalizeMaterialStyle("unknown")).toBe("solid");

    window.localStorage.setItem(MATERIAL_STYLE_KEY, "glass");
    expect(readStoredMaterialStyle()).toBe("glass");
    window.localStorage.setItem(MATERIAL_STYLE_KEY, "broken");
    expect(readStoredMaterialStyle()).toBe("solid");
  });

  it("写入材质后保存到本地并更新根节点", () => {
    writeStoredMaterialStyle("acrylic");

    expect(window.localStorage.getItem(MATERIAL_STYLE_KEY)).toBe("acrylic");
    expect(document.documentElement.getAttribute(MATERIAL_ATTRIBUTE)).toBe("acrylic");
  });

  it("启动时恢复之前选过的材质", () => {
    window.localStorage.setItem(MATERIAL_STYLE_KEY, "mica");

    applyStoredMaterialStyle();

    expect(document.documentElement.getAttribute(MATERIAL_ATTRIBUTE)).toBe("mica");
  });

  it("透明材质对应 Windows 原生窗口效果，实色会清掉效果", () => {
    expect(nativeEffectForMaterial("solid")).toBeNull();
    expect(nativeEffectForMaterial("mica")).toBe("mica");
    expect(nativeEffectForMaterial("acrylic")).toBe("acrylic");
    expect(nativeEffectForMaterial("glass")).toBe("acrylic");
  });

  it("外观页有四个材质按钮，点击立即生效", () => {
    render(<AppearanceSettingsPanel />);

    const solid = screen.getByRole("button", { name: "实色" });
    expect(solid.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "磨砂玻璃" }));

    expect(window.localStorage.getItem(MATERIAL_STYLE_KEY)).toBe("glass");
    expect(document.documentElement.getAttribute(MATERIAL_ATTRIBUTE)).toBe("glass");
    expect(screen.getByRole("button", { name: "磨砂玻璃" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("已存材质会回显到按钮选中态", () => {
    window.localStorage.setItem(MATERIAL_STYLE_KEY, "acrylic");

    render(<AppearanceSettingsPanel />);

    expect(screen.getByRole("button", { name: "亚克力" }).getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.getAttribute(MATERIAL_ATTRIBUTE)).toBe("acrylic");
  });
});

describe("材质透明度", () => {
  it("默认使用 65%，坏值回退并限制在可用范围内", () => {
    expect(readStoredMaterialOpacity()).toBe(MATERIAL_OPACITY_DEFAULT);
    expect(normalizeMaterialOpacity("broken")).toBe(MATERIAL_OPACITY_DEFAULT);
    expect(normalizeMaterialOpacity("12")).toBe(30);
    expect(normalizeMaterialOpacity("120")).toBe(100);
    expect(normalizeMaterialOpacity("48.6")).toBe(49);

    window.localStorage.setItem(MATERIAL_OPACITY_KEY, "broken");
    expect(readStoredMaterialOpacity()).toBe(MATERIAL_OPACITY_DEFAULT);
  });

  it("写入透明度后保存到本地并更新根节点变量", () => {
    writeStoredMaterialOpacity(42);

    expect(window.localStorage.getItem(MATERIAL_OPACITY_KEY)).toBe("42");
    expect(document.documentElement.style.getPropertyValue(MATERIAL_OPACITY_CSS_VARIABLE)).toBe("42%");
  });

  it("启动时恢复之前设置过的透明度", () => {
    window.localStorage.setItem(MATERIAL_OPACITY_KEY, "73");

    applyStoredMaterialOpacity();

    expect(document.documentElement.style.getPropertyValue(MATERIAL_OPACITY_CSS_VARIABLE)).toBe("73%");
  });

  it("实色不显示滑条，透明材质显示滑条并可立即调整", () => {
    window.localStorage.setItem(MATERIAL_STYLE_KEY, "solid");
    render(<AppearanceSettingsPanel />);

    expect(screen.queryByRole("slider", { name: "透明度" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "亚克力" }));

    const slider = screen.getByRole("slider", { name: "透明度" });
    expect(slider.getAttribute("min")).toBe("30");
    expect(slider.getAttribute("max")).toBe("100");

    fireEvent.change(slider, { target: { value: "44" } });

    expect(window.localStorage.getItem(MATERIAL_OPACITY_KEY)).toBe("44");
    expect(document.documentElement.style.getPropertyValue(MATERIAL_OPACITY_CSS_VARIABLE)).toBe("44%");
    expect(screen.getByText("44%")).toBeTruthy();
  });
});

describe("第一栏和标题栏底色", () => {
  it("默认开启，存坏的值也回到开启", () => {
    expect(readStoredMaterialChromeBackground()).toBe(true);
    expect(normalizeMaterialChromeBackground("broken")).toBe(true);
    expect(normalizeMaterialChromeBackground("0")).toBe(false);
    expect(normalizeMaterialChromeBackground("false")).toBe(false);
    expect(normalizeMaterialChromeBackground("1")).toBe(true);

    window.localStorage.setItem(MATERIAL_CHROME_BACKGROUND_KEY, "0");
    expect(readStoredMaterialChromeBackground()).toBe(false);
  });

  it("写入开关后保存到本地并更新根节点属性", () => {
    writeStoredMaterialChromeBackground(false);

    expect(window.localStorage.getItem(MATERIAL_CHROME_BACKGROUND_KEY)).toBe("0");
    expect(document.documentElement.getAttribute(MATERIAL_CHROME_BACKGROUND_ATTRIBUTE)).toBe("off");
  });

  it("启动时恢复之前关闭的底色", () => {
    window.localStorage.setItem(MATERIAL_CHROME_BACKGROUND_KEY, "0");

    applyStoredMaterialChromeBackground();

    expect(document.documentElement.getAttribute(MATERIAL_CHROME_BACKGROUND_ATTRIBUTE)).toBe("off");
  });

  it("只在透明材质下显示开关，并可立即关闭底色", () => {
    render(<AppearanceSettingsPanel />);

    expect(screen.queryByRole("checkbox", { name: "第一栏和标题栏底色" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "亚克力" }));

    const toggle = screen.getByRole("checkbox", { name: "第一栏和标题栏底色" });
    expect((toggle as HTMLInputElement).checked).toBe(true);

    fireEvent.click(toggle);

    expect(window.localStorage.getItem(MATERIAL_CHROME_BACKGROUND_KEY)).toBe("0");
    expect(document.documentElement.getAttribute(MATERIAL_CHROME_BACKGROUND_ATTRIBUTE)).toBe("off");
    expect((toggle as HTMLInputElement).checked).toBe(false);
  });
});