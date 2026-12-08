//! 读信窗格（Wave 4）。
//!
//! 安全约定：
//! - 正文一律放进不含 `allow-scripts` 的 iframe，文档再上一条严格 CSP；
//!   沙箱额外带 `allow-same-origin`，外层才拿得到正文文档、把链接接管给系统浏览器；
//! - 远程图片默认拦截；用户可「本封放行」，也可记住发件人以后自动放行（名单存本地设置）；
//! - 附件只给本地下载按钮；可执行文件用红色警示提醒来源风险；
//! - 正文内容不可信，界面不据此跳转、不执行任何脚本。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  api,
  describeError,
  type AiAuthorization,
  type AiTranslation,
  type GroupResult,
  type InboxMessage,
  type InlineImage,
  type LabelGroup,
  type MessageAttachment,
  type MessageBody,
} from "./api";
import AiAuthorizationDialog from "./AiAuthorizationDialog";
import InlineSpinner from "./InlineSpinner";
import { rememberSkipAuthorize, shouldSkipAuthorize } from "./aiAuthorizePrefs";
import FlagButton from "./FlagButton";
import { GroupPills, scoreOptions } from "./labelPill";
import ReaderResizer from "./ReaderResizer";
import { isDarkTheme, useReaderTheme, useSystemDark } from "./readerTheme";
import { UI_FONT_FAMILY_STACKS, useUiScale } from "./uiScale";
import {
  findExternalAttachments,
  isExternalExpired,
  writeClipboard,
  type ExternalAttachment,
} from "./externalAttachments";
import { applyInlineImages, MAX_INLINE_IMAGE_BYTES } from "./inlineImages";
import { useAttachmentHeight, useElementHeight } from "./useAttachmentHeight";
import { t } from "./i18n";

// 深色模式偏好搬到了设置页，这里只保留原有导出，实际读写由 readerTheme.ts 负责。
export { READER_THEME_KEY, type ReaderTheme } from "./readerTheme";

/** 会被当作危险可执行文件的扩展名。 */
const EXECUTABLE_EXTENSIONS = new Set([
  "exe", "com", "bat", "cmd", "scr", "msi", "ps1", "vbs", "js", "jse",
  "wsf", "wsh", "jar", "lnk", "reg", "hta", "cpl", "dll", "pif",
]);

/** 会被当作危险可执行文件的 MIME 类型片段。 */
const EXECUTABLE_MIME_PATTERNS = [
  "application/x-msdownload",
  "application/x-dosexec",
  "application/x-executable",
  "application/x-msdos-program",
  "application/vnd.microsoft.portable-executable",
  "application/x-sh",
];

/** 把纯文本正文转义成 HTML，避免把文本当标签解释。 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 附件是否是可执行文件；命中扩展名或危险 MIME 都算。 */
export function isExecutableAttachment(attachment: MessageAttachment): boolean {
  const name = attachment.filename.trim().toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot >= 0 && EXECUTABLE_EXTENSIONS.has(name.slice(dot + 1))) return true;
  const mime = attachment.mimeType.trim().toLowerCase();
  return EXECUTABLE_MIME_PATTERNS.some((pattern) => mime.includes(pattern));
}

/** 把字节数说成大白话。 */
export function formatAttachmentSize(size: number): string {
  if (!Number.isFinite(size) || size < 0) return t("未知大小");
  if (size < 1024) return t("{0} 字节", [size]);
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** 把 UTC 时间说成本地可读时间。 */
function formatReaderTime(iso: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", { hour12: false });
}

/** 附件列表里的文件名；空名给个能认出来的兜底。 */
export function attachmentLabel(attachment: MessageAttachment): string {
  const name = attachment.filename.trim();
  if (name) return name;
  return attachment.isInline ? t("内嵌图片") : t("未命名附件");
}

/**
 * 拼出 iframe 里的完整文档。
 *
 * CSP 说明：默认什么都不许；图片基础只放 `data:` 与 `cid:`，
 * 用户放行本封后才把 `http:` / `https:` 加进去。
 */
export function buildReaderDocument(
  contentHtml: string,
  options: {
    allowRemoteImages: boolean;
    dark: boolean;
    /** 正文基准字号（像素）；不传按 15。跟设置里的「字体大小」同一个值。 */
    fontSizePx?: number;
    /** 正文字体栈；不传用原来的默认栈。跟设置里的「字体样式」同一个值。 */
    fontFamily?: string;
    translations?: readonly TranslationAnnotation[];
    /** insert：译文逐段插在原文后面；replace：把原文各段文字换成译文。 */
    translationMode?: "insert" | "replace";
  },
): string {
  // 字体串和字号是拼进 iframe 的 `<style>` 里的：设置若被改出一个 `</style>`，
  // 后面的东西就会变成正文 HTML，绕过正文清洗（能塞远程图片之类的探测像素）。
  // 所以先按白名单收紧，收不紧就退回默认值。
  const fontFamily = safeFontFamily(options.fontFamily);
  const fontSizePx = safeFontSize(options.fontSizePx);
  const imgSources = options.allowRemoteImages ? "data: cid: http: https:" : "data: cid:";
  const csp = [
    "default-src 'none'",
    `img-src ${imgSources}`,
    "style-src 'unsafe-inline'",
    "font-src data:",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  const background = options.dark ? "#1b1f2a" : "#ffffff";
  const foreground = options.dark ? "#e6e9f2" : "#1f2430";
  const link = options.dark ? "#8ab4ff" : "#1a5fb4";
  return [
    "<!doctype html>",
    '<html lang="zh-CN">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    '<meta name="referrer" content="no-referrer">',
    "<style>",
    `html,body{margin:0;padding:0;background:${background};color:${foreground};`,
    `font-family:${fontFamily};font-size:${fontSizePx}px;line-height:1.6;}`,
    "body{padding:14px 16px;overflow-wrap:break-word;}",
    `a{color:${link};}`,
    "img{max-width:100%;height:auto;}",
    "table{max-width:100%;border-collapse:collapse;}",
    "pre{white-space:pre-wrap;}",
    "blockquote{margin:8px 0;padding-left:10px;border-left:3px solid rgba(128,128,128,0.5);}",
    "span.em-inline-placeholder{display:inline-block;padding:2px 6px;border:1px dashed rgba(128,128,128,0.6);border-radius:4px;font-size:12px;line-height:1.5;opacity:0.85;}",
    "</style>",
    "</head>",
    `<body>${applyTranslations(contentHtml, options.translations ?? [], options.translationMode ?? "insert")}</body>`,
    "</html>",
  ].join("");
}

/**
 * 正文默认字体。
 */
export const DEFAULT_READER_FONT_FAMILY = "'Segoe UI','Microsoft YaHei',system-ui,sans-serif";

/**
 * 把字体串收成"只可能是字体名"的样子。
 *
 * 它要被拼进 iframe 的 `<style>`：允许 `<`、`{`、`}`、`;`、`(`、`)` 就等于允许
 * 提前关掉 `</style>` 再写任意 HTML，正文清洗就被绕过了。收不紧就退回默认字体。
 */
export function safeFontFamily(value?: string | null): string {
  const text = (value ?? "").trim();
  if (text.length === 0 || text.length > 200) return DEFAULT_READER_FONT_FAMILY;
  if (!/^[\p{L}\p{N} ,'"_-]+$/u.test(text)) return DEFAULT_READER_FONT_FAMILY;
  return text;
}

/**
 * 字号限制在 10–28 之间，非法值退回 15。
 */
export function safeFontSize(value?: number | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 15;
  const rounded = Math.round(value);
  if (rounded < 10) return 10;
  if (rounded > 28) return 28;
  return rounded;
}

/**
 * 正文里哪些链接该交给系统浏览器：只认绝对的 `http` / `https` / `mailto`。
 *
 * 其余一律不外开：`#` 锚点留在正文里跳，相对地址没法外开，
 * `file:`、`javascript:` 和第三方自定义协议都可能被系统协议处理器拿去干别的。
 * 后端还会再校验一次。大小写不敏感。
 */
export function externalReaderLink(href: string | null | undefined): string | undefined {
  const value = (href ?? "").trim();
  if (!/^(https?:\/\/|mailto:)\S/i.test(value)) return undefined;
  return value;
}

/**
 * 给一段正文文档挂上链接接管：点正文里的链接交给系统浏览器，不让正文自己导航。
 *
 * 外层能拿到正文文档，是因为正文 iframe 带了 `allow-same-origin`
 * （依旧没有 `allow-scripts`，正文自己跑不了脚本）。
 * 返回解绑函数，正文整篇换掉时换绑用。
 */
export function bindReaderLinks(doc: Document, onOpen: (url: string) => void): () => void {
  const onClick = (event: Event) => {
    const target = event.target as Element | null;
    const anchor = target?.closest?.("a[href]") ?? null;
    if (!anchor) return;
    const raw = anchor.getAttribute("href") ?? "";
    // 页内锚点仍由 iframe 自己跳，不交给系统浏览器。
    if (raw.startsWith("#")) return;
    // 其余链接一律拦下来：沙箱里正文自己导航既没用，也容易把读信界面顶坏。
    event.preventDefault();
    const url = externalReaderLink(raw);
    if (url) onOpen(url);
  };
  doc.addEventListener("click", onClick, true);
  return () => doc.removeEventListener("click", onClick, true);
}

/**
 * 读信正文 iframe：静态 HTML + 严格 CSP，正文自己不能跑脚本。
 *
 * 沙箱里那条 `allow-same-origin` 是给外层用的：只有同源，外层才拿得到
 * `contentDocument`，把正文里的链接点击接管成「用系统默认浏览器打开」。
 * 没有 `allow-scripts`，正文里的脚本照样跑不起来。
 */
function ReaderFrame({ html, onOpenLink }: { html: string; onOpenLink: (url: string) => void }) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const unbind = useRef<(() => void) | null>(null);

  const bind = useCallback(() => {
    const doc = frameRef.current?.contentDocument;
    if (!doc) return;
    unbind.current?.();
    unbind.current = bindReaderLinks(doc, onOpenLink);
  }, [onOpenLink]);

  useEffect(() => {
    bind();
    return () => {
      unbind.current?.();
      unbind.current = null;
    };
  }, [bind, html]);

  return (
    <iframe
      ref={frameRef}
      className="reader-frame reader-frame-primary"
      title={t("邮件正文")}
      sandbox="allow-same-origin"
      referrerPolicy="no-referrer"
      srcDoc={html}
      onLoad={bind}
    />
  );
}

/** 一段「原文 → 译文」对照，用在正文里就地插译。 */
export interface TranslationAnnotation {
  original: string;
  translated: string;
}

/** 参与读信切段的块级标签，与后端分段规则保持一致。 */
const READER_BLOCK_TAGS = new Set([
  "p", "div", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6",
  "blockquote", "td", "th", "tr", "table", "pre", "section", "article",
  "header", "footer", "main", "dl", "dt", "dd",
]);

/** 这些标签里的文字不算正文，避免把样式表或脚本当成段落。 */
const READER_SKIP_TAGS = new Set(["style", "script", "head", "title", "template"]);

/**
 * 找出「一段」对应的元素，规则贴合后端 mail-ai 的 split_html：
 * - 最外层的块级元素算一段；
 * - <li> 例外，每个列表项各自成段，译文才能逐条落在对应条目后面；
 * - 普通数据表格整块算一段；整封邮件套在排版表格里时继续下钻逐段切。
 */
function normalizeReaderText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * 比对用的键：把所有空白都去掉。
 * 前后端对 <br>、&nbsp;、换行缩进的还原口径不完全一样，去掉空白再比就不会因为这些差异漏配。
 */
function matchReaderText(value: string): string {
  return value.replace(/\s+/g, "");
}

/**
 * 找一段原文对应的段落元素：
 * 1) 先看游标指向的下一段，命中率最高；
 * 2) 再往后按文本找（前端切段可能比后端多出一段，比如只有图片的段落）；
 * 3) 实在对不上就按顺序兜底，宁可错位也不把译文整段丢到末尾。
 */
function locateReaderSegment(segments: Element[], cursor: number, needle: string): number {
  if (cursor >= segments.length) return -1;
  if (matchReaderText(segments[cursor].textContent ?? "").includes(needle)) return cursor;
  for (let offset = cursor + 1; offset < segments.length; offset += 1) {
    if (matchReaderText(segments[offset].textContent ?? "").includes(needle)) return offset;
  }
  return cursor;
}

/**
 * 表格里出现这些标签，就说明它不只是数据表：邮件常拿表格当整页排版外壳。
 * 这种表格要继续下钻，否则整封邮件会被当成一大段。
 */
const READER_TABLE_BREAK_TAGS = new Set([
  "p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre",
  "section", "article", "header", "footer", "main", "dl", "dt", "dd",
  "ul", "ol", "table",
]);

const READER_TABLE_BREAK_SELECTOR = Array.from(READER_TABLE_BREAK_TAGS).join(",");

/** 表格里还有段落、标题或嵌套表格，就按排版外壳继续下钻。 */
function isReaderLayoutTable(element: Element): boolean {
  return element.querySelector(READER_TABLE_BREAK_SELECTOR) !== null;
}

/** 直接子元素里有没有块级元素；有的话当前元素只当容器。 */
function hasReaderBlockChild(element: Element): boolean {
  for (const child of Array.from(element.children)) {
    const tag = child.tagName.toLowerCase();
    if (READER_SKIP_TAGS.has(tag)) continue;
    if (READER_BLOCK_TAGS.has(tag)) return true;
  }
  return false;
}

/**
 * 深度优先收集「成段」的元素，顺序即原文顺序。
 *
 * `looseText` 决定容器里的裸文字要不要单独成段。进 `<li>` 时关掉：列表项本身已经算了一段，
 * 再把它里面的文字切出来会重复计价。顶层和普通容器打开，这样没有 `<p>` 的邮件也能逐句翻译。
 */
function collectReaderBlocks(node: Node, out: Element[], looseText: boolean): void {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) {
      if (!looseText) continue;
      // 容器里的裸文字也算一段：先包一层行内 <span>，再当成段落处理，排版不变。
      const textNode = child as Text;
      if (normalizeReaderText(textNode.nodeValue ?? "")) {
        const owner = textNode.ownerDocument ?? document;
        const span = owner.createElement("span");
        textNode.replaceWith(span);
        span.appendChild(textNode);
        out.push(span);
      }
      continue;
    }
    if (child.nodeType !== 1) continue;
    const element = child as Element;
    const tag = element.tagName.toLowerCase();
    if (READER_SKIP_TAGS.has(tag)) continue;
    if (!READER_BLOCK_TAGS.has(tag)) {
      // 行内元素不单独成段，继续往里找块级元素。
      collectReaderBlocks(element, out, looseText);
      continue;
    }
    if (tag === "li") {
      if (normalizeReaderText(element.textContent ?? "")) out.push(element);
      // 列表项里的嵌套列表还要继续往下找，但不再拆列表项自己的文字。
      collectReaderBlocks(element, out, false);
      continue;
    }
    if (tag === "table") {
      if (isReaderLayoutTable(element)) {
        // 排版表格只当外壳，继续找里面的段落、标题和按钮文字。
        collectReaderBlocks(element, out, looseText);
      } else if (normalizeReaderText(element.textContent ?? "")) {
        out.push(element);
      }
      continue;
    }
    if (hasReaderBlockChild(element)) {
      // 里面还有块级元素，它只当容器，继续往里找最内层的段落。
      collectReaderBlocks(element, out, looseText);
      continue;
    }
    if (normalizeReaderText(element.textContent ?? "")) out.push(element);
  }
}

function walkReaderBlocks(root: Node, out: Element[]): void {
  collectReaderBlocks(root, out, true);
}

/** 译文块：只放纯文字，样式内联，避免邮件自带样式把它吃掉。 */
function createTranslationElement(owner: Document, translated: string): HTMLElement {
  const box = owner.createElement("div");
  box.className = "em-inline-translation";
  box.setAttribute("data-em-translation", "1");
  box.setAttribute(
    "style",
    "margin:8px 0 4px;padding:6px 10px;border-left:3px solid #2f7cf6;border-radius:4px;background:rgba(47,124,246,0.08);white-space:pre-wrap;word-break:break-word;",
  );
  // textContent 不解析 HTML，模型就算吐出标签也只会被当普通文字。
  box.textContent = translated;
  return box;
}

/** 把译文放到目标元素后面；表格与列表里没有 div 的位置，改用合法的子元素。 */
function insertTranslationElement(target: Element, translated: string): void {
  const box = createTranslationElement(target.ownerDocument, translated);
  const tag = target.tagName.toLowerCase();
  const owner = target.ownerDocument;
  if (tag === "tr") {
    const cell = owner.createElement("td");
    cell.setAttribute("colspan", "99");
    cell.appendChild(box);
    target.appendChild(cell);
    return;
  }
  if (tag === "td" || tag === "th") {
    // 单元格里没有 <div> 的合法位置时，译文直接放进单元格末尾。
    target.appendChild(box);
    return;
  }
  if (tag === "ul" || tag === "ol") {
    const item = owner.createElement("li");
    item.appendChild(box);
    target.appendChild(item);
    return;
  }
  if (tag === "li") {
    // 列表项要插成兄弟 <li>，直接塞 <div> 会被列表当成非法子元素。
    const item = owner.createElement("li");
    item.appendChild(box);
    target.insertAdjacentElement("afterend", item);
    return;
  }
  target.insertAdjacentElement("afterend", box);
}

/**
 * 把译文按段落嵌回邮件正文：先按后端同样的块级规则切段，再逐段插在原文后面。
 * 这样图片、链接、原始排版都留在原位，译文只多出一块，不会把正文变成纯文字。
 */
export function annotateEmailTranslations(
  contentHtml: string,
  translations: readonly TranslationAnnotation[],
): string {
  if (!contentHtml || translations.length === 0) return contentHtml;
  if (typeof document === "undefined") return contentHtml;
  // 单独建一个不挂到页面上的文档，解析邮件 HTML 时不会执行脚本，也不影响当前界面。
  const parsed = document.implementation.createHTMLDocument("");
  parsed.body.innerHTML = contentHtml;
  const segments: Element[] = [];
  walkReaderBlocks(parsed.body, segments);
  let cursor = 0;
  const leftovers: string[] = [];
  for (const item of translations) {
    const needle = matchReaderText(item.original);
    if (!needle) continue;
    const translated = item.translated ?? "";
    const target = locateReaderSegment(segments, cursor, needle);
    if (target >= 0) {
      cursor = target + 1;
      if (translated.trim()) insertTranslationElement(segments[target], translated);
    } else if (translated.trim()) {
      // 段落用完了也不能丢：留到最后统一补在正文末尾。
      leftovers.push(translated);
    }
  }
  if (leftovers.length > 0) {
    const tail = parsed.createElement("section");
    tail.setAttribute("data-em-translation-tail", "1");
    for (const leftover of leftovers) {
      tail.appendChild(createTranslationElement(parsed, leftover));
    }
    parsed.body.appendChild(tail);
  }
  return parsed.body.innerHTML;
}

/** 块里嵌了子列表 / 表格时不替换文字，改成「原文 + 译文」并列，免得把内层结构弄丢。 */
function blockHasNestedBlock(element: Element): boolean {
  return element.querySelector("ul,ol,table") !== null;
}

/** 递归收集一块里全部文字节点，顺序即原文顺序（链接里的文字也算）。 */
function collectTextNodes(node: Node, out: Text[]): void {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) {
      out.push(child as Text);
    } else if (child.nodeType === 1) {
      collectTextNodes(child, out);
    }
  }
}

/**
 * 把一块的文字换成译文：按各文字节点原来的长度比例把译文切开分配。
 * 这样 <a>、<strong>、<img> 这些元素都留在原位，链接照样能点，
 * 链接里的文字也一起变成中文。
 */
function replaceBlockText(element: Element, translated: string): void {
  const nodes: Text[] = [];
  collectTextNodes(element, nodes);
  if (nodes.length === 0) {
    element.textContent = translated;
    return;
  }
  const lengths = nodes.map((node) => (node.nodeValue ?? "").length);
  const total = lengths.reduce((sum, length) => sum + length, 0);
  if (total === 0) {
    nodes[0].nodeValue = translated;
    return;
  }
  // 按原文字数比例分配译文的字数。
  const counts = lengths.map((length) => Math.round((length / total) * translated.length));
  const nonEmpty = lengths.filter((length) => length > 0).length;
  let sum = counts.reduce((acc, count) => acc + count, 0);
  if (translated.length >= nonEmpty) {
    // 原文有字的节点至少分到一个字，免得链接里的字被切空、链接看不见。
    counts.forEach((count, index) => {
      if (lengths[index] > 0 && count === 0) {
        counts[index] = 1;
        sum += 1;
      }
    });
  }
  // 多退少补，保证合计正好等于译文长度。
  while (sum > translated.length) {
    let largest = -1;
    counts.forEach((count, index) => {
      if (count > 1 && (largest === -1 || count > counts[largest])) largest = index;
    });
    if (largest === -1) break;
    counts[largest] -= 1;
    sum -= 1;
  }
  if (sum < translated.length && counts.length > 0) {
    let largest = 0;
    counts.forEach((count, index) => {
      if (count > counts[largest]) largest = index;
    });
    counts[largest] += translated.length - sum;
  }
  let cursor = 0;
  nodes.forEach((node, index) => {
    node.nodeValue = translated.slice(cursor, cursor + counts[index]);
    cursor += counts[index];
  });
}

/**
 * 直接翻译 / 对照右栏用的文档：保留邮件原有的标签，只把每段文字换成译文。
 * 标题还是标题、列表还是列表、链接和图片留在原位，文字全部换成中文。
 */
export function replaceEmailTranslations(
  contentHtml: string,
  translations: readonly TranslationAnnotation[],
): string {
  if (!contentHtml || translations.length === 0) return contentHtml;
  if (typeof document === "undefined") return contentHtml;
  const parsed = document.implementation.createHTMLDocument("");
  parsed.body.innerHTML = contentHtml;
  const segments: Element[] = [];
  walkReaderBlocks(parsed.body, segments);
  let cursor = 0;
  const leftovers: string[] = [];
  for (const item of translations) {
    const needle = matchReaderText(item.original);
    if (!needle) continue;
    const translated = (item.translated ?? "").trim();
    if (!translated) continue;
    const index = locateReaderSegment(segments, cursor, needle);
    if (index < 0) {
      // 段落用完了也不能丢：留到最后统一补在正文末尾。
      leftovers.push(translated);
      continue;
    }
    cursor = index + 1;
    const target = segments[index];
    if (blockHasNestedBlock(target)) {
      insertTranslationElement(target, translated);
    } else {
      replaceBlockText(target, translated);
    }
  }
  for (const leftover of leftovers) {
    const paragraph = parsed.createElement("p");
    paragraph.textContent = leftover;
    parsed.body.appendChild(paragraph);
  }
  return parsed.body.innerHTML;
}

/** 按模式选插入还是替换；没有译文时原样返回。 */
function applyTranslations(
  contentHtml: string,
  translations: readonly TranslationAnnotation[],
  mode: "insert" | "replace",
): string {
  if (translations.length === 0) return contentHtml;
  return mode === "replace"
    ? replaceEmailTranslations(contentHtml, translations)
    : annotateEmailTranslations(contentHtml, translations);
}

/** 翻译三种显示模式。 */
export type TranslationMode = "side_by_side" | "inline" | "direct";

/** 目标语言选项。 */
export const TRANSLATION_LANGUAGES = [
  { value: "zh-CN", label: "简体中文" },
  { value: "zh-TW", label: "繁体中文" },
  { value: "en", label: "英语" },
  { value: "ja", label: "日语" },
  { value: "ko", label: "韩语" },
  { value: "fr", label: "法语" },
  { value: "de", label: "德语" },
  { value: "es", label: "西班牙语" },
] as const;

/** 读信窗格属性。 */
export interface MessageReaderProps {
  /** 当前选中的邮件；为空时只显示提示。 */
  message?: InboxMessage;
  /** 当前有没有启用的 AI 站点；没有时显示「需启用」。 */
  aiEnabled?: boolean;
  /** 切换红旗；不传时标题区不显示按钮。 */
  onToggleFlag?: (message: InboxMessage) => void;
  /** 手动改过标签后通知外层刷新列表；不传时只保存不刷新。 */
  onLabelChanged?: () => void;
}

/** 右栏读信窗格：正文、远程图片放行提示与附件清单。 */
export default function MessageReader({
  message,
  aiEnabled = false,
  onToggleFlag,
  onLabelChanged,
}: MessageReaderProps) {
  const [body, setBody] = useState<MessageBody>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [linkError, setLinkError] = useState<string>();
  const [remoteAllowedFor, setRemoteAllowedFor] = useState<number>();
  /** 本封已记住发件人（界面提示用）。 */
  const [rememberedFor, setRememberedFor] = useState<number>();
  const [rememberBusy, setRememberBusy] = useState(false);
  const [theme] = useReaderTheme();
  const systemDark = useSystemDark();
  const { font: readerFontPx, fontFamily: readerFontFamily } = useUiScale();
  const readerFontStack = UI_FONT_FAMILY_STACKS[readerFontFamily];
  const [downloading, setDownloading] = useState<ReadonlySet<number>>(new Set());
  const [downloadedPaths, setDownloadedPaths] = useState<Record<number, string>>({});
  const [inlineBusy, setInlineBusy] = useState<ReadonlySet<number>>(new Set());
  const [reloadKey, setReloadKey] = useState(0);
  /** 刚复制过链接的外部大附件地址（界面提示用）。 */
  const [copiedExternalLink, setCopiedExternalLink] = useState<string>();
  /** 正在下载的外部大附件地址。 */
  const [externalBusy, setExternalBusy] = useState<ReadonlySet<string>>(new Set());
  /** 已经下回来的外部大附件：地址 → 本地路径。 */
  const [externalSaved, setExternalSaved] = useState<Record<string, string>>({});
  /** 服务器说过期的外部大附件地址（正文里的到期时间也可能已经过期）。 */
  const [externalExpired, setExternalExpired] = useState<ReadonlySet<string>>(new Set());
  /** 正在用系统程序打开的本地文件。 */
  const [openingFile, setOpeningFile] = useState<string>();
  const [targetLanguage, setTargetLanguage] = useState("zh-CN");
  const [translationMode, setTranslationMode] = useState<TranslationMode>("side_by_side");
  const [translation, setTranslation] = useState<AiTranslation>();
  const [translationBusy, setTranslationBusy] = useState(false);
  const [translationError, setTranslationError] = useState("");
  const [translationAuth, setTranslationAuth] = useState<AiAuthorization>();
  const [summaryText, setSummaryText] = useState("");
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summaryError, setSummaryError] = useState("");
  const [summaryAuth, setSummaryAuth] = useState<AiAuthorization>();
  const [aiDowngraded, setAiDowngraded] = useState(false);
  // 本地标签组：读信页手动改标签用；保存失败不乐观改界面。
  const [groups, setGroups] = useState<LabelGroup[]>([]);
  const [labelBusy, setLabelBusy] = useState(false);
  const [labelError, setLabelError] = useState("");
  /** 展开手动修改入口的那个组；空表示没展开。 */
  const [editingGroupId, setEditingGroupId] = useState<number>();

  const messageId = message?.id;
  /** 用户本封点过放行（请求参数用它，避免后端已经自动放行时重复请求）。 */
  const userAllowedRemote = messageId !== undefined && remoteAllowedFor === messageId;
  /** 界面是否按放行渲染：用户本封放行，或后端因「记住的发件人」已自动放行。 */
  const allowRemote = userAllowedRemote || body?.remoteImagesAllowed === true;

  /** 切一封邮件或切换放行状态时重新取正文。 */
  useEffect(() => {
    if (messageId === undefined) {
      setBody(undefined);
      setError(undefined);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(undefined);
    setActionError(undefined);
    api
      .getMessageBody(messageId, userAllowedRemote)
      .then((value) => {
        if (!cancelled) setBody(value);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(describeError(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [messageId, userAllowedRemote, reloadKey]);

  /** 标签组只读一次；读取失败按没有可选值处理，不打断读信。 */
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const list = await api.listLabelGroups();
        if (!cancelled) setGroups(list);
      } catch {
        // 读不到标签组不影响读信；界面上就没有可选项。
        if (!cancelled) setGroups([]);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  /** 换一封邮件就收起上一封展开的手动修改入口。 */
  useEffect(() => {
    setEditingGroupId(undefined);
  }, [messageId]);

  /** 保存某组的手动结果：空值表示清除本组；成功后才通知外层刷新。 */
  const saveGroupValue = useCallback(
    async (result: GroupResult, raw: string) => {
      if (message === undefined) return;
      setLabelBusy(true);
      setLabelError("");
      try {
        if (raw === "") {
          await api.clearMessageGroupValue(message.id, result.groupId);
        } else if (result.kind === "score") {
          await api.setMessageGroupValue(message.id, result.groupId, null, Number(raw));
        } else {
          await api.setMessageGroupValue(message.id, result.groupId, Number(raw), null);
        }
        onLabelChanged?.();
      } catch (caught) {
        setLabelError(describeError(caught));
      } finally {
        setLabelBusy(false);
      }
    },
    [message, onLabelChanged],
  );

  /** 切邮件时清掉上一封的内嵌图加载状态，避免串封。 */
  useEffect(() => {
    setInlineBusy(new Set());
    setRememberedFor(undefined);
    setRememberBusy(false);
  }, [messageId]);

  /** 切邮件时清掉上一封的 AI 结果，避免串封。 */
  useEffect(() => {
    setTranslation(undefined);
    setSummaryText("");
    setTranslationError("");
    setSummaryError("");
    setAiDowngraded(false);
    setTranslationAuth(undefined);
    setSummaryAuth(undefined);
  }, [messageId]);

  const dark = isDarkTheme(theme, systemDark);

  const download = useCallback(async (attachment: MessageAttachment) => {
    setDownloading((old) => new Set(old).add(attachment.id));
    setActionError(undefined);
    try {
      const path = await api.downloadAttachment(attachment.id);
      setDownloadedPaths((old) => ({ ...old, [attachment.id]: path }));
      setBody((old) =>
        old
          ? {
              ...old,
              attachments: old.attachments.map((item) =>
                item.id === attachment.id
                  ? { ...item, state: "downloaded" as const, localPath: path }
                  : item,
              ),
            }
          : old,
      );
      if (attachment.isInline) setReloadKey((value) => value + 1);
    } catch (caught) {
      setActionError(describeError(caught));
    } finally {
      setDownloading((old) => {
        const next = new Set(old);
        next.delete(attachment.id);
        return next;
      });
    }
  }, []);

  /** 下载正文里的外部大附件（网易超大附件）；过期由后端或正文里的到期时间给出。 */
  const downloadExternal = useCallback(async (item: ExternalAttachment) => {
    setExternalBusy((old) => new Set(old).add(item.href));
    setActionError(undefined);
    try {
      const saved = await api.downloadExternalAttachment(item.href);
      setExternalSaved((old) => ({ ...old, [item.href]: saved.path }));
    } catch (caught) {
      const message = describeError(caught);
      setActionError(message);
      if (message.includes(t("过期"))) {
        setExternalExpired((old) => new Set(old).add(item.href));
      }
    } finally {
      setExternalBusy((old) => {
        const next = new Set(old);
        next.delete(item.href);
        return next;
      });
    }
  }, []);

  /** 用系统默认程序打开一个已经下载好的附件。 */
  const openSavedFile = useCallback(async (path: string) => {
    setOpeningFile(path);
    setActionError(undefined);
    try {
      await api.openDownloadedFile(path);
    } catch (caught) {
      setActionError(describeError(caught));
    } finally {
      setOpeningFile(undefined);
    }
  }, []);

  /** 打开附件所在的位置。 */
  const openSavedFileDir = useCallback(async (path: string) => {
    setOpeningFile(path);
    setActionError(undefined);
    try {
      await api.openDownloadedFileDir(path);
    } catch (caught) {
      setActionError(describeError(caught));
    } finally {
      setOpeningFile(undefined);
    }
  }, []);

  /**
   * 「点一下加载」内嵌图片：复用既有附件下载命令，下载成功后重新取一次正文。
   *
   * 只有用户点击才会联网；渲染正文本身绝不触发下载。
   */
  const loadInlineImage = useCallback(async (image: InlineImage) => {
    if (image.attachmentId === null || image.state !== "not-downloaded") return;
    setInlineBusy((old) => new Set(old).add(image.attachmentId as number));
    setActionError(undefined);
    try {
      await api.downloadAttachment(image.attachmentId);
      setReloadKey((value) => value + 1);
    } catch (caught) {
      setActionError(describeError(caught));
    } finally {
      setInlineBusy((old) => {
        const next = new Set(old);
        if (image.attachmentId !== null) next.delete(image.attachmentId);
        return next;
      });
    }
  }, []);

  /** 记住本封发件人：以后这个发件人的邮件自动放行远程图片。 */
  const rememberSender = useCallback(async () => {
    if (messageId === undefined || rememberBusy) return;
    setRememberBusy(true);
    setActionError(undefined);
    try {
      await api.rememberRemoteSender(messageId);
      setRemoteAllowedFor(messageId);
      setRememberedFor(messageId);
    } catch (caught) {
      setActionError(describeError(caught));
    } finally {
      setRememberBusy(false);
    }
  }, [messageId, rememberBusy]);

  /** 翻译按钮：先拿只读预览；缓存命中不弹窗，直接取结果。 */
  const requestTranslation = useCallback(async () => {
    if (messageId === undefined || translationBusy) return;
    setTranslationBusy(true);
    setTranslationError("");
    try {
      const preview = await api.aiAuthorizationPreview("translate", {
        messageId,
        targetLanguage,
      });
      if (preview.fromCache) {
        const result = await api.translateMessage(messageId, targetLanguage, "");
        setTranslation(result);
        setAiDowngraded(result.thinkingDowngraded);
        return;
      }
      // 之前勾过「以后不再提示」：不再站到弹窗前，直接拿这次授权去调用。
      if (shouldSkipAuthorize("translate")) {
        const result = await api.translateMessage(
          messageId,
          targetLanguage,
          preview.authorizationToken,
        );
        setTranslation(result);
        setAiDowngraded(result.thinkingDowngraded);
        return;
      }
      setTranslationAuth(preview);
    } catch (caught) {
      setTranslationError(describeError(caught));
    } finally {
      setTranslationBusy(false);
    }
  }, [messageId, targetLanguage, translationBusy]);

  /**
   * 用户在授权框点了确认后才真正外发；勾了「以后不再提示」就顺手记下来。
   *
   * 弹窗立刻收起，进度交给按钮旁边的小圈：不让用户对着一个转圈的弹窗干等，
   * 也不在调用期间把「取消」按住不动。
   */
  const confirmTranslation = useCallback(
    async (remember: boolean) => {
      if (!translationAuth || messageId === undefined) return;
      const token = translationAuth.authorizationToken;
      if (remember) rememberSkipAuthorize("translate");
      setTranslationAuth(undefined);
      setTranslationBusy(true);
      setTranslationError("");
      try {
        const result = await api.translateMessage(messageId, targetLanguage, token);
        setTranslation(result);
        setAiDowngraded(result.thinkingDowngraded);
      } catch (caught) {
        setTranslationError(describeError(caught));
      } finally {
        setTranslationBusy(false);
      }
    },
    [messageId, targetLanguage, translationAuth],
  );

  /** 摘要按钮走同一套预览与授权流程。 */
  const requestSummary = useCallback(async () => {
    if (messageId === undefined || summaryBusy) return;
    setSummaryBusy(true);
    setSummaryError("");
    try {
      const preview = await api.aiAuthorizationPreview("summary", { messageId });
      if (preview.fromCache) {
        const result = await api.summarizeMessage(messageId, "");
        setSummaryText(result.text);
        setAiDowngraded(result.thinkingDowngraded);
        return;
      }
      if (shouldSkipAuthorize("summary")) {
        const result = await api.summarizeMessage(messageId, preview.authorizationToken);
        setSummaryText(result.text);
        setAiDowngraded(result.thinkingDowngraded);
        return;
      }
      setSummaryAuth(preview);
    } catch (caught) {
      setSummaryError(describeError(caught));
    } finally {
      setSummaryBusy(false);
    }
  }, [messageId, summaryBusy]);

  const confirmSummary = useCallback(
    async (remember: boolean) => {
      if (!summaryAuth || messageId === undefined) return;
      const token = summaryAuth.authorizationToken;
      if (remember) rememberSkipAuthorize("summary");
      setSummaryAuth(undefined);
      setSummaryBusy(true);
      setSummaryError("");
      try {
        const result = await api.summarizeMessage(messageId, token);
        setSummaryText(result.text);
        setAiDowngraded(result.thinkingDowngraded);
      } catch (caught) {
        setSummaryError(describeError(caught));
      } finally {
        setSummaryBusy(false);
      }
    },
    [messageId, summaryAuth],
  );

  /** 复制外部大附件下载链接；失败时提示手动选中。 */
  const copyExternalLink = useCallback(async (href: string) => {
    setActionError(undefined);
    const ok = await writeClipboard(href);
    if (!ok) {
      setActionError(t("复制失败，请手动选中链接复制。"));
      return;
    }
    setCopiedExternalLink(href);
  }, []);

  /** 点正文里的链接：交给系统默认浏览器打开，别让正文自己跳走。 */
  const openExternalLink = useCallback(async (url: string) => {
    setLinkError(undefined);
    try {
      await api.openExternalUrl(url);
    } catch (caught) {
      setLinkError(describeError(caught));
    }
  }, []);
  const rawContentHtml = useMemo(() => {
    if (!body) return "";
    if (body.html) return body.html;
    if (body.textPlain) return `<pre>${escapeHtml(body.textPlain)}</pre>`;
    return "";
  }, [body]);

  /** 把正文里的 cid 引用换成受控 data URL 或静态占位；缺失的图不进 iframe。 */
  const inlineApplication = useMemo(
    () => applyInlineImages(rawContentHtml, body?.inlineImages ?? []),
    [rawContentHtml, body?.inlineImages],
  );

  /** 原邮件的完整 HTML 文档：对照模式左栏、切回原文都用它，正文原样渲染。 */
  const document_ = useMemo(() => {
    if (!inlineApplication.html) return "";
    return buildReaderDocument(inlineApplication.html, {
      allowRemoteImages: allowRemote,
      dark,
      fontSizePx: readerFontPx,
      fontFamily: readerFontStack,
    });
  }, [inlineApplication.html, allowRemote, dark, readerFontPx, readerFontStack]);

  /** 行内翻译用的文档：原邮件照旧，译文逐段插在对应内容后面。 */
  const inlineDocument_ = useMemo(() => {
    if (!inlineApplication.html || !translation) return "";
    return buildReaderDocument(inlineApplication.html, {
      allowRemoteImages: allowRemote,
      dark,
      fontSizePx: readerFontPx,
      fontFamily: readerFontStack,
      translations: translation.original.map((original, index) => ({
        original,
        translated: translation.translated[index] ?? "",
      })),
    });
  }, [inlineApplication.html, allowRemote, dark, translation, readerFontPx, readerFontStack]);

  /** 对照翻译右栏 / 直接翻译用的文档：原邮件排版原样，每段文字换成译文。 */
  const translatedDocument_ = useMemo(() => {
    if (!inlineApplication.html || !translation) return "";
    return buildReaderDocument(inlineApplication.html, {
      allowRemoteImages: allowRemote,
      dark,
      fontSizePx: readerFontPx,
      fontFamily: readerFontStack,
      translations: translation.original.map((original, index) => ({
        original,
        translated: translation.translated[index] ?? "",
      })),
      translationMode: "replace",
    });
  }, [inlineApplication.html, allowRemote, dark, translation, readerFontPx, readerFontStack]);

  /** 当前正文文档：有译文且选行内模式才用行内版；否则永远回原正文。 */
  const viewDocument =
    translation && translationMode === "inline" ? inlineDocument_ : document_;

  const { ref: readerBodyRef, height: readerBodyHeight } = useElementHeight<HTMLDivElement>();
  const {
    height: attachmentHeight,
    min: attachmentMinHeight,
    max: attachmentMaxHeight,
    setHeight: setAttachmentHeight,
    commit: commitAttachmentHeight,
    reset: resetAttachmentHeight,
  } = useAttachmentHeight(readerBodyHeight);
  const externalAttachments = useMemo(
    () => findExternalAttachments(body?.html ?? ""),
    [body?.html],
  );
  const hasAttachments = (body?.attachments.length ?? 0) > 0;
  const hasExternalAttachments = externalAttachments.length > 0;
  // 附件区为空时整块不显示，也不出拖动条。
  const showAttachmentPane = hasAttachments || hasExternalAttachments;

  if (!message) {
    return <div className="reader-pane" />;
  }

  const blocked = body?.blockedRemoteImages ?? 0;

  /** 当前展开手动修改的组结果；没展开或该组没结果时为 undefined。 */
  const editingResult = message.groupResults.find((result) => result.groupId === editingGroupId);
  const editingGroup = editingResult
    ? groups.find((group) => group.id === editingResult.groupId)
    : undefined;

  return (
    <div className={dark ? "reader-pane reader-dark" : "reader-pane"}>
      {translationAuth && (
        <AiAuthorizationDialog
          preview={translationAuth}
          onCancel={() => setTranslationAuth(undefined)}
          onConfirm={(remember) => void confirmTranslation(remember)}
        />
      )}
      {summaryAuth && (
        <AiAuthorizationDialog
          preview={summaryAuth}
          onCancel={() => setSummaryAuth(undefined)}
          onConfirm={(remember) => void confirmSummary(remember)}
        />
      )}
      <header className="reader-header">
        <div className="reader-head-top">
          <h3 className="reader-subject">{message.subject || t("（无主题）")}</h3>
          {message.groupResults.length > 0 && (
            <div className="reader-group-pills">
              <GroupPills
                results={message.groupResults}
                onClick={(result) =>
                  setEditingGroupId((old) => (old === result.groupId ? undefined : result.groupId))
                }
              />
            </div>
          )}
          <div className="reader-head-actions">
            {onToggleFlag && (
              <FlagButton
                flagged={message.isFlagged}
                onToggle={() => onToggleFlag(message)}
                label={message.isFlagged ? t("取消标红这封邮件") : t("标红这封邮件")}
                className="reader-flag"
              />
            )}
            <div className="reader-translation-bar">
              <select
                className="reader-translation-language"
                aria-label={t("目标语言")}
                title={t("目标语言")}
                value={targetLanguage}
                onChange={(event) => {
                  setTargetLanguage(event.target.value);
                  setTranslation(undefined);
                }}
                disabled={!aiEnabled}
              >
                {TRANSLATION_LANGUAGES.map((language) => (
                  <option key={language.value} value={language.value}>
                    {t(language.label)}
                  </option>
                ))}
              </select>
              <select
                className="reader-translation-mode"
                aria-label={t("翻译显示模式")}
                title={t("翻译显示模式")}
                value={translationMode}
                onChange={(event) => {
                  setTranslationMode(event.target.value as TranslationMode);
                }}
                disabled={!aiEnabled}
              >
                <option value="side_by_side">{t("对照翻译")}</option>
                <option value="inline">{t("行内翻译")}</option>
                <option value="direct">{t("直接翻译")}</option>
              </select>
              <span className="reader-ai-action-unit">
                <button
                  type="button"
                  className={translation ? "reader-translate-button active" : "reader-translate-button"}
                  aria-label={
                    translation
                      ? t("切回原文")
                      : aiEnabled
                        ? t("翻译")
                        : t("翻译（需启用）")
                  }
                  aria-busy={translationBusy}
                  aria-pressed={translation !== undefined}
                  disabled={!aiEnabled || translationBusy}
                  onClick={() => {
                    if (translation) {
                      setTranslation(undefined);
                      return;
                    }
                    void requestTranslation();
                  }}
                  title={
                    translation
                      ? t("切回原文")
                      : aiEnabled
                        ? t("翻译这封邮件")
                        : t("需先在设置里启用 AI 站点")
                  }
                >
                  <svg
                    className="reader-translate-icon"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    focusable="false"
                  >
                    <path d="M4 5h9M8.5 5v2.2c0 3.4-1.7 6.2-4.7 8.3M5.6 10c1.6 2 3.8 3.4 6.1 4.2M13.4 19.8l3.2-8.7h2l3.2 8.7M14.7 17h5.8" />
                  </svg>
                </button>
                {translationBusy && <InlineSpinner label={t("正在翻译这封邮件")} />}
              </span>
              <span className="reader-ai-action-unit">
                <button
                  type="button"
                  className={summaryText ? "reader-summary-button active" : "reader-summary-button"}
                  aria-label={
                    summaryText
                      ? t("收起摘要")
                      : aiEnabled
                        ? t("摘要")
                        : t("摘要（需启用）")
                  }
                  aria-busy={summaryBusy}
                  aria-pressed={summaryText !== ""}
                  disabled={!aiEnabled || summaryBusy}
                  onClick={() => {
                    if (summaryText) {
                      setSummaryText("");
                      return;
                    }
                    void requestSummary();
                  }}
                  title={
                    summaryText
                      ? t("收起摘要")
                      : aiEnabled
                        ? t("摘要这封邮件")
                        : t("需先在设置里启用 AI 站点")
                  }
                >
                  <svg
                    className="reader-summary-icon"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    focusable="false"
                  >
                    <path d="M6 3h9l4 4v14H6zM15 3v5h5M9 12h6M9 16h4" />
                  </svg>
                </button>
                {summaryBusy && <InlineSpinner label={t("正在摘要这封邮件")} />}
              </span>
            </div>
          </div>
        </div>
        <div className="reader-meta">
          <span>{message.fromName.trim() || message.fromAddr}</span>
          {message.fromAddr && message.fromName.trim() !== "" && (
            <span className="reader-meta-addr">{message.fromAddr}</span>
          )}
          <span>{formatReaderTime(message.dateUtc)}</span>
        </div>

        {editingResult && (
          <div className="reader-label-row">
            <label>
              {editingResult.groupName}
              <select
                aria-label={t("邮件标签")}
                value={
                  editingResult.kind === "score"
                    ? String(editingResult.scoreValue ?? "")
                    : String(editingResult.labelId ?? "")
                }
                disabled={labelBusy}
                onChange={(event) => void saveGroupValue(editingResult, event.target.value)}
              >
                <option value="">{t("未设置")}</option>
                {editingResult.kind === "score"
                  ? scoreOptions(editingResult.scoreMin, editingResult.scoreMax).map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))
                  : (editingGroup?.labels ?? []).map((label) => (
                      <option key={label.id} value={label.id}>
                        {label.name}
                      </option>
                    ))}
              </select>
            </label>
            {labelError && (
              <span className="error" role="alert">
                {labelError}
              </span>
            )}
          </div>
        )}

        {!aiEnabled && (
          <p className="hint reader-ai-disabled">
            {t("AI 和翻译默认关闭，需到「账号与代理」设置里添加并启用站点。")}</p>
        )}
        {aiDowngraded && (
          <p className="reader-ai-note" role="status">{t("该模型不支持所选思考程度，已按默认调用。")}</p>
        )}
        {translationError && <p className="error" role="alert">{t("翻译失败：")}{translationError}</p>}
        {summaryError && <p className="error" role="alert">{t("摘要失败：")}{summaryError}</p>}
      </header>

      <div className="reader-body" ref={readerBodyRef}>
        <div className="reader-content" aria-busy={loading}>
        {loading && <p className="hint" role="status">{t("正在读取正文……")}</p>}
        {error && <p className="error" role="alert">{t("读信失败：")}{error}</p>}
        {actionError && <p className="error" role="alert">{t("附件操作失败：")}{actionError}</p>}
        {linkError && <p className="error" role="alert">{t("打开链接失败：")}{linkError}</p>}

        {!loading && !error && body && (
          <>
            {blocked > 0 && !allowRemote && (
              <div className="reader-blocked">
                <span>
                  {t("已拦截远程图片（")}
                  {blocked}
                  {t(" 张）。放行后服务器可能知道你打开了这封邮件，请先确认发件人可信。")}
                </span>
                <span className="reader-blocked-actions">
                  <button
                    type="button"
                    className="reader-allow"
                    onClick={() => setRemoteAllowedFor(message.id)}
                  >
                    {t("本封放行远程图片")}</button>
                  <button
                    type="button"
                    className="reader-remember"
                    aria-busy={rememberBusy}
                    disabled={rememberBusy}
                    title={t("记住 {0}，以后自动显示远程图片", [message.fromAddr])}
                    onClick={() => void rememberSender()}
                  >
                    {rememberBusy ? t("记住中……") : t("以后这个发件人都自动显示")}
                  </button>
                </span>
              </div>
            )}
            {blocked > 0 && allowRemote && rememberedFor === message.id && (
              <p className="hint" role="status">
                {t("已记住这个发件人，以后自动显示远程图片；可在「设置 > 通用」里移除。")}
              </p>
            )}

            {(inlineApplication.pending.length > 0 || inlineApplication.rejected > 0) && (
              <section className="reader-inline-images" aria-label={t("内嵌图片")}>
                {inlineApplication.pending.length > 0 && (
                  <>
                    <p className="hint">
                      {t("有 ")}
                      {inlineApplication.pending.length}
                      {t(" 张内嵌图片还没下载。渲染时不会联网，点「点一下加载」才会去邮箱服务器取。")}
                    </p>
                    <ul className="reader-inline-list">
                      {inlineApplication.pending.map((image) => {
                        const attachment = body?.attachments.find(
                          (item) => item.id === image.attachmentId,
                        );
                        const busy = image.attachmentId !== null && inlineBusy.has(image.attachmentId);
                        return (
                          <li key={image.contentId}>
                            <span className="reader-inline-name">
                              {attachment ? attachmentLabel(attachment) : image.contentId}
                            </span>
                            <button
                              type="button"
                              className="reader-inline-load"
                              aria-busy={busy}
                              disabled={busy}
                              onClick={() => void loadInlineImage(image)}
                            >
                              {busy ? t("加载中……") : t("点一下加载")}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
                {inlineApplication.rejected > 0 && (
                  <p className="hint" role="status">
                    {t("还有 ")}
                    {inlineApplication.rejected}
                    {t(" 张内嵌图片未显示（缺失、类型不支持或超过")}{" "}
                    {formatAttachmentSize(MAX_INLINE_IMAGE_BYTES)}{t("）。")}</p>
                )}
              </section>
            )}

            {translation && translationMode === "direct" ? (
              translatedDocument_ ? (
                <ReaderFrame
                  html={translatedDocument_}
                  onOpenLink={openExternalLink}
                />
              ) : (
                <p className="hint">{t("这封邮件没有可显示的正文。")}</p>
              )
            ) : translation && translationMode === "side_by_side" ? (
              <div className="reader-translation-columns">
                <div className="reader-translation-column">
                  {document_ && (
                    <ReaderFrame html={document_} onOpenLink={openExternalLink} />
                  )}
                </div>
                <div className="reader-translation-column">
                  {translatedDocument_ && (
                    <ReaderFrame
                      html={translatedDocument_}
                      onOpenLink={openExternalLink}
                    />
                  )}
                </div>
              </div>
            ) : (
              <>
                {viewDocument && (
                  <ReaderFrame html={viewDocument} onOpenLink={openExternalLink} />
                )}
                {!viewDocument && (
                  <p className="hint">{t("这封邮件没有可显示的正文。")}</p>
                )}
              </>
            )}

            {summaryText && (
              <section className="reader-summary" aria-label={t("邮件摘要")}>
                <h4>{t("摘要")}</h4>
                <p>{summaryText}</p>
              </section>
            )}

          </>
        )}
        </div>

        {showAttachmentPane && (
          <ReaderResizer
            label={t("附件区高度")}
            value={attachmentHeight}
            min={attachmentMinHeight}
            max={attachmentMaxHeight}
            onChange={setAttachmentHeight}
            onCommit={commitAttachmentHeight}
            onReset={resetAttachmentHeight}
          />
        )}

        {!loading && !error && body && showAttachmentPane && (
          <section
            className="reader-attachments reader-attachments-docked"
            aria-label={t("附件")}
            style={{ height: attachmentHeight }}
          >
            {hasAttachments && (
              <>
                <h4>{t("附件（")}{body.attachments.length}{t("）")}</h4>
                <ul className="attachment-list">
                  {body.attachments.map((attachment) => {
                    const executable = isExecutableAttachment(attachment);
                    const path =
                      downloadedPaths[attachment.id] ?? attachment.localPath ?? undefined;
                    const busy = downloading.has(attachment.id);
                    return (
                      <li
                        key={attachment.id}
                        className={
                          executable ? "attachment-item attachment-danger" : "attachment-item"
                        }
                      >
                        <div className="attachment-info">
                          <span className="attachment-name">{attachmentLabel(attachment)}</span>
                          <span className="attachment-meta">
                            {attachment.mimeType || t("未知类型")} ·{" "}
                            {formatAttachmentSize(attachment.size)}
                            {attachment.isInline ? t(" · 内嵌") : ""}
                          </span>
                          {executable && (
                            <span className="attachment-warning">
                              {t("可执行文件，打开前请确认来源可信")}</span>
                          )}
                          {path && <span className="attachment-path">{t("已保存：")}{path}</span>}
                        </div>
                        <span className="attachment-actions">
                          <button
                            type="button"
                            className="attachment-download"
                            aria-busy={busy}
                            disabled={busy}
                            onClick={() => void download(attachment)}
                          >
                            {busy ? t("下载中……") : path ? t("重新下载") : t("下载")}
                          </button>
                          {path && (
                            <>
                              <button
                                type="button"
                                disabled={openingFile === path}
                                onClick={() => void openSavedFile(path)}
                              >
                                {t("打开文件")}</button>
                              <button
                                type="button"
                                disabled={openingFile === path}
                                onClick={() => void openSavedFileDir(path)}
                              >
                                {t("打开所在位置")}</button>
                            </>
                          )}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}

            {hasExternalAttachments && (
              <>
                <h4>{t("外部大附件（")}{externalAttachments.length}{t("）")}</h4>
                <p className="hint">
                  {t("文件放在邮箱服务器上，点「下载」本应用替你取回；下载完可以直接打开。")}</p>
                <ul className="attachment-list">
                  {externalAttachments.map((item) => {
                    const expired =
                      externalExpired.has(item.href) || isExternalExpired(item, new Date());
                    const busy = externalBusy.has(item.href);
                    const path = externalSaved[item.href];
                    return (
                      <li key={item.href} className="attachment-item">
                        <div className="attachment-info">
                          <span className="attachment-name">{item.name}</span>
                          <span className="attachment-meta">
                            {[item.sizeText, item.expiresText].filter(Boolean).join(" · ") ||
                              t("存在邮箱服务器上")}
                            {expired && <span className="attachment-expired">{t("已过期")}</span>}
                          </span>
                          <span className="attachment-path">
                            {path ? t("已保存：{0}", [path]) : item.href}
                          </span>
                        </div>
                        <span className="attachment-actions">
                          <button
                            type="button"
                            className="attachment-download"
                            aria-busy={busy}
                            disabled={busy || expired}
                            title={
                              expired ? t("这个超大附件已经过期，取不回来了") : t("从网易服务器下载")
                            }
                            onClick={() => void downloadExternal(item)}
                          >
                            {busy ? t("下载中……") : expired ? t("已过期") : path ? t("重新下载") : t("下载")}
                          </button>
                          <button type="button" onClick={() => void copyExternalLink(item.href)}>
                            {copiedExternalLink === item.href ? t("已复制") : t("复制链接")}
                          </button>
                          {path && (
                            <>
                              <button
                                type="button"
                                disabled={openingFile === path}
                                onClick={() => void openSavedFile(path)}
                              >
                                {t("打开文件")}</button>
                              <button
                                type="button"
                                disabled={openingFile === path}
                                onClick={() => void openSavedFileDir(path)}
                              >
                                {t("打开所在位置")}</button>
                            </>
                          )}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
