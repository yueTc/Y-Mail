import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// Tauri 开发约定：端口固定，不许自动换端口（换了外壳就连不上）。
// 1420 落在 Windows 的保留端口段（1374-1473，Hyper-V/WSL 动态保留）里会被拒绝绑定，
// 所以改用 5173（Vite 默认端口，在保留段之外）。
export default defineConfig({
  plugins: [react()],
  // 清屏会顶掉 Rust 侧日志，开发时保持关闭。
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    watch: {
      // 不监听 Rust 产物，避免前端热更新被编译产物触发。
      ignored: ["**/src-tauri/**"],
    },
  },
  // 允许读取 Tauri 注入的环境变量（TAURI_ENV_*）。
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  // 前端自动化测试：跑在 jsdom 里，测试文件与被测代码放在一起。
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    // 默认每个测试文件起一个进程（这里 46 个文件就要重建 46 次 jsdom），
    // 换线程池后同一批测试共用一个进程，省掉重复启动的开销。
    pool: "threads",
  },
  build: {
    target: "chrome120",
    // Linux 的 WebKitGTK 仍需要 -webkit-user-select，压缩样式时保留前缀。
    cssTarget: ["chrome120", "safari16"],
    // 生产包不带源码映射：开了会让 dist 多出一个 4.6 MB 的 .js.map，
    // 而这个包要整个塞进安装程序里；WebView2 的报错本来也看不到映射后的栈。
    sourcemap: false,
    // 单文件 1 MB 会让启动时把编辑器、图标库一起解析完才出界面。
    // 按来源切成几块：编辑器只在写邮件时才加载，启动时不必付这份代价。
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (!id.includes("node_modules")) {
            return undefined;
          }
          if (/[\\/]node_modules[\\/](@tiptap|prosemirror)/.test(id)) {
            return "editor";
          }
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) {
            return "react";
          }
          if (/[\\/]node_modules[\\/]@tauri-apps/.test(id)) {
            return "tauri";
          }
          return "vendor";
        },
      },
    },
  },
});