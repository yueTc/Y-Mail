//! 在内存中构建实际样式，防止压缩时丢掉 Linux 桌面需要的前缀。
import { afterAll, beforeAll, expect, it } from "vitest";
import { build } from "vite";

const style = document.createElement("style");

beforeAll(async () => {
  const result = await build({
    logLevel: "error",
    build: { write: false, rollupOptions: { input: "src/index.css" } },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  if (!("output" in bundle)) throw new Error("未生成样式");
  const css = bundle.output.find((file) => file.fileName.endsWith(".css"));
  if (css?.type !== "asset") throw new Error("找不到样式文件");
  style.textContent = String(css.source);
  document.head.append(style);
});

afterAll(() => style.remove());

it.each(["user-select", "-webkit-user-select"])(
  "打包后的 %s 默认防误选，仍允许手动复制配置、邮件和编辑区内容",
  (property) => {
    expect(getComputedStyle(document.body).getPropertyValue(property)).toBe("none");
    const content = document.createElement("div");
    content.innerHTML = `
      <pre class="path"></pre><code></code><span class="path"></span>
      <h3 class="reader-subject"></h3><div class="reader-meta"></div>
      <div class="attachment-info"></div><span class="rte-attachment-name"></span>
      <section class="reader-summary"><p></p></section>
      <input><textarea readonly></textarea><select></select><div contenteditable="true"></div>
    `;
    document.body.append(content);
    try {
      for (const node of content.querySelectorAll(":scope > :not(section), .reader-summary p")) {
        expect(getComputedStyle(node).getPropertyValue(property), node.outerHTML).toBe("text");
      }
    } finally {
      content.remove();
    }
  },
);
