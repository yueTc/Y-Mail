//! 外观设置：深色模式管整个界面，读信窗格也跟着一起换色。
//!
//! 界面语言、页面缩放、字体大小、字体样式也放在这里：都只读写本地偏好，
//! 不碰邮件数据，也不发任何网络请求。

import {
  ACCENT_PRESETS,
  isPresetId,
  useAccentColor,
  type AccentPresetId,
} from "./accentColor";
import { t, useLanguage, type Language } from "./i18n";
import {
  MATERIAL_OPACITY_MAX,
  MATERIAL_OPACITY_MIN,
  MATERIAL_STYLE_OPTIONS,
  useMaterialChromeBackground,
  useMaterialOpacity,
  useMaterialStyle,
  type MaterialStyle,
} from "./materialStyle";
import { useReaderTheme, type ReaderTheme } from "./readerTheme";
import {
  UI_FONT_FAMILIES,
  UI_FONT_FAMILY_LABELS,
  UI_FONT_LEVELS,
  UI_ZOOM_LEVELS,
  useUiScale,
  type UiFontFamily,
} from "./uiScale";

export default function AppearanceSettingsPanel() {
  const [theme, setTheme] = useReaderTheme();
  const [material, setMaterial] = useMaterialStyle();
  const [materialOpacity, setMaterialOpacity] = useMaterialOpacity();
  const [materialChromeBackground, setMaterialChromeBackground] =
    useMaterialChromeBackground();
  const [language, setLanguage] = useLanguage();
  const [accent, setAccent] = useAccentColor();
  const { zoom, font, fontFamily, setZoom, setFont, setFontFamily } = useUiScale();

  return (
    <section className="panel" aria-label={t("外观")}>
      <div className="panel-head">
        <h2>{t("主题")}</h2>
      </div>

      <fieldset className="appearance-fieldset appearance-material-fieldset">
        <legend>{t("界面材质")}</legend>
        <div className="material-options" role="group" aria-label={t("界面材质")}>
          {MATERIAL_STYLE_OPTIONS.map((option) => {
            const selected = material === option.id;
            return (
              <button
                key={option.id}
                type="button"
                className={selected ? "material-option is-selected" : "material-option"}
                aria-label={t(option.label)}
                aria-pressed={selected}
                onClick={() => setMaterial(option.id as MaterialStyle)}
              >
                <span
                  className={`material-swatch material-swatch-${option.id}`}
                  aria-hidden="true"
                >
                  <span className="material-swatch-pane material-swatch-pane-a" />
                  <span className="material-swatch-pane material-swatch-pane-b" />
                  <span className="material-swatch-pane material-swatch-pane-c" />
                </span>
                <span className="material-option-copy">
                  <span className="material-option-title">{t(option.label)}</span>
                  <span className="material-option-description">{t(option.description)}</span>
                </span>
                <span className="material-option-check" aria-hidden="true">
                  <svg viewBox="0 0 20 20">
                    <path d="m5 10.5 3 3 7-7" />
                  </svg>
                </span>
              </button>
            );
          })}
        </div>
      </fieldset>
      {material !== "solid" && (
        <>
          <label className="appearance-opacity-setting">
            <span className="appearance-opacity-heading">
              <span>{t("透明度")}</span>
              <output className="appearance-opacity-value">{`${materialOpacity}%`}</output>
            </span>
            <input
              type="range"
              min={MATERIAL_OPACITY_MIN}
              max={MATERIAL_OPACITY_MAX}
              step={1}
              value={materialOpacity}
              aria-label={t("透明度")}
              onChange={(event) => setMaterialOpacity(Number(event.target.value))}
            />
          </label>
          <label className="switch-row appearance-chrome-background-setting">
            <span className="switch-row-text">
              <span className="switch-row-title">{t("第一栏和标题栏底色")}</span>
              <span className="switch-row-sub">
                {t("关闭后只保留透明和模糊，不额外铺颜色")}
              </span>
            </span>
            <input
              className="switch-input"
              type="checkbox"
              checked={materialChromeBackground}
              aria-label={t("第一栏和标题栏底色")}
              onChange={(event) => setMaterialChromeBackground(event.target.checked)}
            />
          </label>
        </>
      )}
      <fieldset className="appearance-fieldset">
        <span>{t("主色调")}</span>
        <div className="appearance-swatches">
          {ACCENT_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="accent-swatch"
              style={{ background: preset.light }}
              aria-label={t(preset.label)}
              aria-pressed={accent === preset.id}
              title={t(preset.label)}
              onClick={() => setAccent(preset.id as AccentPresetId)}
            />
          ))}
          <label className="appearance-custom-color">
            <input
              type="color"
              aria-label={t("自己调色")}
              value={isPresetId(accent) ? ACCENT_PRESETS.find((preset) => preset.id === accent)!.light : accent}
              onChange={(event) => setAccent(event.target.value)}
            />
            <span>{t("自己调色")}</span>
          </label>
        </div>
      </fieldset>
      <label className="appearance-setting">
        <span>{t("深色模式")}</span>
        <select
          aria-label={t("深色模式")}
          value={theme}
          onChange={(event) => setTheme(event.target.value as ReaderTheme)}
        >
          <option value="auto">{t("跟随系统")}</option>
          <option value="light">{t("浅色")}</option>
          <option value="dark">{t("深色")}</option>
        </select>
      </label>

      <label className="appearance-setting">
        <span>{t("界面语言")}</span>
        <select
          aria-label={t("界面语言")}
          value={language}
          onChange={(event) => setLanguage(event.target.value as Language)}
        >
          <option value="zh">中文</option>
          <option value="en">English</option>
        </select>
      </label>

      <label className="appearance-setting">
        <span>{t("页面缩放")}</span>
        <select
          aria-label={t("页面缩放")}
          value={zoom}
          onChange={(event) => setZoom(Number(event.target.value))}
        >
          {UI_ZOOM_LEVELS.map((level) => (
            <option key={level} value={level}>
              {`${Math.round(level * 100)}%`}
            </option>
          ))}
        </select>
      </label>

      <label className="appearance-setting">
        <span>{t("字体大小")}</span>
        <select
          aria-label={t("字体大小")}
          value={font}
          onChange={(event) => setFont(Number(event.target.value))}
        >
          {UI_FONT_LEVELS.map((size) => (
            <option key={size} value={size}>
              {`${size} px`}
            </option>
          ))}
        </select>
      </label>

      <label className="appearance-setting">
        <span>{t("字体样式")}</span>
        <select
          aria-label={t("字体样式")}
          value={fontFamily}
          onChange={(event) => setFontFamily(event.target.value as UiFontFamily)}
        >
          {UI_FONT_FAMILIES.map((family) => (
            <option key={family} value={family}>
              {t(UI_FONT_FAMILY_LABELS[family])}
            </option>
          ))}
        </select>
      </label>
    </section>
  );
}