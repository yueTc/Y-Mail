<div align="center">

<img src="src-tauri/icons/icon.png" alt="Y-Mail" width="128">

# Y-Mail

**免费开源、本地优先的多邮箱统一收件箱客户端**

_163、QQ、企业微信、Gmail、Outlook —— 收进同一个收件箱_

[![Release](https://img.shields.io/github/v/release/yueTc/Y-Mail?style=flat-square&color=06b6d4&label=release)](https://github.com/yueTc/Y-Mail/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/yueTc/Y-Mail/ci.yml?style=flat-square&label=CI)](https://github.com/yueTc/Y-Mail/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square&logo=opensourceinitiative&logoColor=white)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078D4?style=flat-square&logo=windows11&logoColor=white)](#安装)
[![Tauri](https://img.shields.io/badge/shell-Tauri%202-24C8DB?style=flat-square&logo=tauri&logoColor=white)](src-tauri)
[![Rust](https://img.shields.io/badge/engine-Rust-f74c00?style=flat-square&logo=rust)](crates)
[![React](https://img.shields.io/badge/ui-React%2019-61DAFB?style=flat-square&logo=react&logoColor=black)](src)
[![SQLite](https://img.shields.io/badge/store-SQLite%20FTS5-003B57?style=flat-square&logo=sqlite&logoColor=white)](crates/mail-store)
[![Stars](https://img.shields.io/github/stars/yueTc/Y-Mail?style=flat-square&color=22c55e&label=stars)](https://github.com/yueTc/Y-Mail/stargazers)

[**用户手册**](docs/user-guide.md) · [**安全审计**](docs/security-audit.md) · [**下载**](https://github.com/yueTc/Y-Mail/releases/latest) · [**反馈**](https://github.com/yueTc/Y-Mail/issues)

[English](README.md) | **简体中文**

</div>

---

> 当前版本 `0.4.14`。产品名 `Y-Mail`，机器标识 `com.ymail.desktop`。
>
> 升级前请退出程序，备份邮件数据目录。首次运行会将数据库升级到第 20 版，旧版无法直接打开升级后的数据库。
> 标准 Gmail 账号通过谷歌官方接口（443 端口）收发邮件。使用自建谷歌应用时，请在对应项目中启用 Gmail API。

## 亮点

- **本地优先，没有 Y-Mail 云端** —— 同步、检索、读信、附件都在本机完成；邮件只从你原来的邮箱服务器取到本机，不经过我们的服务端；不用注册 Y-Mail 账号、无遥测、不上报
- **免费开源，不设付费墙** —— MIT 许可，没有订阅，不靠限制功能逼你升级
- **国内国外邮箱一个界面** —— 163 / QQ / 企微走授权码，Gmail / Outlook 走 OAuth2（PKCE + 本机回环回调），跨账号合并查看
- **代理能按账号配** —— 「账号级 > 全局自定义 > 跟随系统 > 直连」，AI 站点还能再单独指定代理
- **中文搜得准** —— SQLite FTS5 本地索引，中文按子串命中，支持 `from:` / `has:attachment` / `is:unread` / `before:`
- **收信安全默认收紧** —— HTML 白名单清洗 + 沙箱渲染，远程图片默认拦截，密钥只进系统保险箱（Windows 凭据管理器 / Linux Secret Service）
- **AI 与 MCP 默认关闭** —— AI 每次外发先弹窗写清「发给谁 / 哪个模型 / 是否本地」，点头才发、可一键全关；MCP 默认只读且只走本地 stdio，不监听端口；两者调用都在本地留审计
- **多维度自动分类** —— 「标签组」一个判断维度一组，一封邮件在每个开启的组里各有一条结果，互不覆盖
- **桌面集成与签名更新** —— 托盘常驻、单实例、开机静默启动、数据目录可自选；**设置 → 关于** 能检查更新、就地下载安装签名过的更新包，装完重启进新版本

## 为什么选 Y-Mail

同类客户端大多要在下面这些地方做取舍，Y-Mail 的答案不太一样：

| 关注点 | 常见做法 | Y-Mail |
|---|---|---|
| 邮件存哪 | 不少客户端经由第三方云服务同步，换台设备要登录该服务 | 邮件从你自己的邮箱服务器直接取到本机，不经过 Y-Mail 云端；密钥只进系统保险箱，不注册账号、无遥测 |
| 要不要花钱 | 不少客户端是订阅制，或免费版限功能、限账号数 | MIT 开源，功能不做付费墙 |
| 国内邮箱 | 对 163 / QQ / 企微的授权码和文件夹怪癖，支持往往一般或要额外配置 | 163 / QQ / 企微用授权码，Gmail / Outlook 用 OAuth2，同一套界面、同一个收件箱 |
| 网络环境 | 不少客户端只有一个全局代理开关 | 代理按账号配：「账号级 > 全局自定义 > 跟随系统 > 直连」；AI 站点还能再单独指定代理 |
| 看信安全 | 不少客户端默认加载远程图片，或经厂商代理加载；正文链接直接跳出 | HTML 白名单清洗 + 沙箱渲染，远程图片默认拦截、单封放行才加载，正文链接交给系统浏览器 |
| 搜中文 | 受分词或整词匹配限制，常搜不全 | 本地 FTS5 索引，中文按子串命中，支持 `from:` / `has:attachment` / `is:unread` / `before:` |
| 自动分类 | 常见是一套固定规则，多个维度容易互相覆盖 | 「标签组」：一个判断维度一组，一封邮件在每个开启的组里各有一条结果，互不覆盖 |
| 用 AI | 不少客户端默认开启或强烈引导开启，邮件内容直传云端，用哪家模型不透明 | 默认关闭；每次外发先弹窗写清「发给谁 / 哪个模型 / 是否本地」，点头才发；可一键全关并清缓存 |
| 让 AI 助手读信 | 要么没有，要么权限、审计和写操作边界不清 | MCP 只走本地标准输入输出、不开端口；默认只读，读信内容标为不可信；写工具只有「建草稿」且默认关闭，发送类工具不提供，每次调用本地留审计 |
| 升级 | 手动下载覆盖安装，或依赖厂商的更新通道 | 内置签名更新：检查 → 就地下载安装 → 重启进新版，装前用内置公钥验签 |

> 上表讲的是设计取向上的差别，不是说别人做不到，也不是说 Y-Mail 已经什么都做完了；还没验过的部分列在[安全审计报告](docs/security-audit.md)和[人工验收清单](docs/manual-acceptance-checklist.md)里。

## 功能特性

| 模块 | 能力 |
|---|---|
| **账号与同步** | 多账号并存，国内邮箱用「授权码」登录，Gmail / Outlook 走 OAuth2（令牌只进系统保险箱，绝不退回明文认证）· 代理分层：账号级 > 全局自定义 > 跟随系统 > 直连，按账号单独配 · 文件夹映射、快照 + 后台补齐 + 按需深拉、增量拉取、IDLE 实时收信（不支持就轮询）、断点续传、UIDVALIDITY 变化自动重建、退避重试；一个账号连不上不影响其它账号 |
| **统一收件箱** | 跨账号合并、账号色标、未读合计、账号 / 文件夹树、虚拟滚动分页 · 默认平铺，可切「按会话聚合」· 单封红旗 / 已标记，带「已标记」视图 |
| **读信** | 正文懒加载并本地缓存 · HTML 白名单清洗 + 沙箱渲染 · 远程图片默认拦截，单封放行才加载 · 内嵌图片（`cid:`）安全显示 · 正文链接用系统默认浏览器打开 · 附件按需下载、文件名消毒 · 正文框与附件栏可拖动 |
| **搜索** | SQLite FTS5 全文检索，中文按子串命中 · 支持 `from:` / `has:attachment` / `is:unread` / `before:` 四种语法 · 本地搜不满一页时按需联网补一批历史 |
| **写信 / 回复 / 转发** | 富文本编辑器（加粗、颜色、字号、对齐、缩进、行距、列表、表格、图片、链接，另有格式刷与清除格式）· 草稿、附件、每账号签名 · 发件队列发送前原子认领防重复投递，失败自动重试，发成功后尽力追加到「已发送」文件夹 |
| **通讯录** | 本地联系人页，联系人来自收发件人自动登记，不联网、不接 CardDAV / LDAP · 点某位联系人的「写邮件」直接带着收件人打开写信窗格 |
| **AI 与翻译** | 默认关闭 · 站点支持 OpenAI 兼容中转站 / 本机 Ollama / DeepL，密钥只进系统保险箱 · 翻译支持**对照 / 行内 / 直接**三种模式，三种模式共用同一份段落对齐译文，切换不重复调用模型 · 另支持摘要、润色与 AI 起草，思考程度四档，站点不支持时自动降级 · 每次外发都会弹窗写清「目标域名 / 模型 / 是否本地」，确认后才发；设置页可「一键关闭 AI」并「清空缓存」 |
| **MCP 外部接入** | 默认关闭、默认只读，只走本地标准输入输出，不监听任何端口 · 打开总开关后设置页生成给 Codex / Claude Desktop / Cursor 用的配置示例（`command` 指向安装目录里的 `ymail-mcp.exe`，`env.YMAIL_DATA_DIR` 指向应用数据目录）· 只读工具 `list_accounts` / `list_folders` / `search_messages` / `get_message` / `get_thread`，写工具仅 `create_draft`（默认关闭，只能建草稿，不能发送）· 每次调用都写本地审计（工具名 / 账号范围 / 参数哈希 / 状态，不含正文）；「关闭 MCP」一键生效 |
| **桌面集成** | 托盘常驻，关窗收进托盘，新邮件弹系统通知 · 单实例：重复启动只唤起已有窗口，不会两个实例抢同一个数据库 · 开机自动启动，勾上后开机静默进托盘，开关以系统真实状态为准 · 数据目录首次启动向导可选「用默认位置」或「自己选文件夹」，之后也能在设置里改，改完自动重启，可选顺手清理旧目录（保留设置文件） |
| **外观** | 浅色 / 深色 / 跟随系统，全站生效 |
| **关于与更新** | **设置 → 关于** 显示当前版本号（从程序本身读，不写死）· 「检查更新」读取随每次发布一起上传的更新清单，给出「已是最新」「发现新版本 + 更新说明」或明确的报错 · 「下载并安装」就地安装并显示进度，安装前用内置公钥验签，装完重启进新版本 · 一键打开项目主页与发布页 |

## 安装

从 [**GitHub Releases**](https://github.com/yueTc/Y-Mail/releases/latest) 获取最新版本：

| 平台 | 安装包 |
|---|---|
| **Windows 10 / 11（x64）** | [`Y-Mail_0.4.14_x64_en-US.msi`](https://github.com/yueTc/Y-Mail/releases/download/v0.4.14/Y-Mail_0.4.14_x64_en-US.msi)（MSI，推荐，约 14 MB）<br/>[`Y-Mail_0.4.14_x64-setup.exe`](https://github.com/yueTc/Y-Mail/releases/download/v0.4.14/Y-Mail_0.4.14_x64-setup.exe)（NSIS，约 10 MB） |
| **Linux（x64）** | [`Y-Mail_0.4.14_amd64.AppImage`](https://github.com/yueTc/Y-Mail/releases/download/v0.4.14/Y-Mail_0.4.14_amd64.AppImage)（AppImage，约 92 MB）<br/>[`Y-Mail_0.4.14_amd64.deb`](https://github.com/yueTc/Y-Mail/releases/download/v0.4.14/Y-Mail_0.4.14_amd64.deb)（Debian / Ubuntu 安装包，约 19 MB） |

Windows x64 和 Linux x64 都已发布安装包。Linux 可下载 `.AppImage` 后加执行权限直接运行，或运行 `sudo apt install ./Y-Mail_0.4.14_amd64.deb` 安装 `.deb` 包。运行依赖和从源码构建说明见下方「Linux 构建前提」。

### 系统要求

- Windows 10 / 11（x64）或 Linux（x64，X11 / Wayland）
- Windows 需 WebView2 运行时；Linux 需 WebKitGTK 4.1 等系统库和一个可用的系统保险箱服务（见下方「Linux 构建前提」）
- Windows 打包需 MSVC 生成工具（`x86_64-pc-windows-msvc` 目标）
- 从源码构建另需：Node.js 24+ 与 npm 11+、Rust stable（`rust-toolchain.toml` 已固定 channel 与组件，`rustup` 会自动按需安装）

### 从源码构建

```powershell
npm ci                      # 安装前端依赖
npm run build               # 前端类型检查 + 构建
npm run tauri build         # 打包（含 MSI / NSIS；会自动生成 MCP sidecar）
npm run tauri dev           # 或：启动桌面应用（开发模式）
```

> `npm run tauri build` 会同时产出更新包，因此需要 `TAURI_SIGNING_PRIVATE_KEY` 里的签名私钥；没配会报「A public key has been found, but no private key」。只想在本机试装、不打算发布时，加 `--no-sign` 跳过签名。

### Linux 构建前提

GitHub Releases 提供 Linux x64 的 `.deb` 与 `.AppImage` 安装包。发布流程会在 Ubuntu 24.04 上构建，并在无头 X11 环境里检查安装和启动；暂未提供 rpm 包。

在 Ubuntu / Debian 上，先安装下面的编译工具和系统库。

```bash
sudo apt update
sudo apt install -y build-essential pkg-config libclang-dev \
  libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev librsvg2-dev \
  libayatana-appindicator3-dev libxdo-dev libssl-dev \
  libdbus-1-dev libxcb1-dev
```

截图功能还需要 PipeWire 开发文件。Ubuntu 22.04 默认提供的 0.3.48 会导致 `libspa` 编译失败。
软件源提供 1.0.5 或更高版本时，运行下面的命令。否则请从源码安装新版 PipeWire，跳过第一行，只运行第二行检查版本。

```bash
sudo apt install -y libpipewire-0.3-dev
pkg-config --modversion libpipewire-0.3
```

- `mise run setup` 编译附属程序时需要 `pkg-config` 和 `libdbus-1-dev` 来接入系统保险箱。
- 编译截图依赖时，`bindgen` 需要 `libclang` 读取头文件。如果提示 `Unable to find libclang`，请确认已安装 `libclang-dev`。

系统保险箱（Secret Service）至少要有一个在跑：

- GNOME 桌面：`gnome-keyring`（Ubuntu 默认）
- KDE Plasma：KWallet
- 其它桌面：带 Secret Service 集成的 KeePassXC 等

可以用 `busctl --user list | grep org.freedesktop.secrets` 确认服务在线。没有服务时，保存账号凭据会明确报「系统凭据库操作失败」，不会退回明文或内存里的假保险箱。Linux 下程序与系统保险箱之间的本机传递已用 `crypto-rust` 加密，Windows 仍走系统凭据管理器。

用 mise 构建：

```bash
mise install
mise run setup     # npm ci + 调试版 MCP 附属程序
mise run check     # 格式、静态检查、Rust 测试、前端构建与测试
mise run build     # 产出 target/release/ymail，不产安装包
```

已验证的构建组合（2026-12-29）：

| 系统 | 桌面 | PipeWire | 工具链 | 结果 |
|---|---|---|---|---|
| Ubuntu 22.04 x86_64 | X11 + Openbox | 1.0.5 | Node 24 / Rust stable | `mise run setup`、`check`、`build` 和桌面启动通过 |
| Arch Linux x86_64 | X11（Xvfb + Openbox） | 1.6.12 | Node 24 / Rust 1.101.0 | `mise run setup`、`check`、`build` 和桌面启动通过 |

## 第一次使用

1. 第一次打开会弹向导，选邮件数据放哪：直接用默认位置，或自己挑一个文件夹（挑完要重启生效）。
2. 进「设置 → 账号」添加账号：国内邮箱填邮箱与授权码（授权码要先去网页版邮箱生成）；Gmail / Outlook 走 OAuth2 一键授权。填完点「连接自检」，通过再保存。
3. 打开同步面板同步一次，等邮件进统一收件箱。
4. Gmail / Outlook 若要走 OAuth2，需要在服务商后台注册桌面应用、登记本机回环回调地址；内置客户端编号可直接用，也可以填自己的。详见[用户手册第 4 节](docs/user-guide.md)。
5. 需要代理的账号，在「设置 → 代理」按账号单独配置。

## 隐私说明

- 密钥只进系统保险箱（Windows 凭据管理器 / Linux Secret Service），数据库 / 日志 / 报错里没有明文。
- 同步、搜索、读信、附件都在本机完成；应用无遥测、不上报。
- HTML 邮件里的远程图片默认拦截，单封放行才加载。
- AI / 翻译默认关闭，逐次授权；模型输出只作纯文本渲染。
- AI 与 MCP 调用都在本地留审计，不记正文原文。

## 文档

| 文档 | 内容 |
|---|---|
| [用户手册](docs/user-guide.md) | 安装、首次配置、账号与代理、OAuth2、AI、MCP、故障排查 |
| [安全审计报告](docs/security-audit.md) | 安全铁律逐条结论、证据、未验部分 |
| [人工验收清单](docs/manual-acceptance-checklist.md) | 真邮箱 / 真 AI / 托盘 / 安装器等自动化测不了的场景 |
| [发布检查清单与回滚方案](docs/release-checklist.md) | 版本号、产物清单、数据库备份与升级、卸载与回退 |
| 设计规格（`docs/superpowers/specs/`） | 统一收件箱总规格（v1.2），以及界面优化、文件夹与旗标、通讯录、开机启动、改名、数据目录清理、关于页与签名更新等子规格 |

## 架构

**一套 Rust 引擎，一个桌面外壳，一个前端。** 依赖方向单向、无环：`mail-domain` ← 其余全部；`mail-store` ← `mail-core`；协议层 ← `mail-core`；`mail-core` ← `src-tauri` ← 前端。

```mermaid
flowchart TD
    UI["React 19 / TS 前端"] -->|"Tauri IPC"| HOST["src-tauri｜桌面外壳<br/>窗口、生命周期、命令转发"]
    HOST --> CORE["mail-core｜引擎门面<br/>唯一对外接口"]
    MCP["mail-mcp｜MCP stdio 服务端"] --> CORE
    CORE --> PROTO["协议层<br/>mail-imap · mail-smtp · mail-oauth"]
    CORE --> MIME["mail-mime｜邮件解析与 HTML 白名单清洗"]
    CORE --> AI["mail-ai｜AI 与翻译旁路"]
    CORE --> STORE["mail-store｜SQLite 连接与迁移<br/>唯一写库者"]
    PROTO --> NET["mail-net｜连接、代理选路与 TLS 包装"]
    AI --> NET
    NET --> DOMAIN["mail-domain｜纯类型与业务模型"]
    MIME --> DOMAIN
    STORE --> DOMAIN
```

- **`mail-core` 是唯一门面：** 前端与 `src-tauri` 只经它访问引擎，协议层、存储层、AI 旁路互不感知。
- **`mail-store` 是唯一写库者：** 其它 crate 不直接写 SQLite，避免多个写入方。
- **`mail-domain` 在最低层：** 纯类型与业务模型，不依赖任何其它 crate。

| 层 | 技术栈 | 目录 |
|---|---|---|
| 桌面外壳 | Tauri 2（Rust）；窗口、生命周期、命令转发 | [`src-tauri/`](src-tauri) |
| 前端 | React 19 + TypeScript + Vite | [`src/`](src) |
| 引擎门面 | Rust，唯一对外接口 | [`crates/mail-core/`](crates/mail-core) |
| 协议与存储 | IMAP / SMTP / OAuth2、SQLite(FTS5) + MIME 清洗、AI 旁路默认关闭 | [`crates/`](crates) |
| MCP 服务端 | stdio 服务端，可执行入口 `ymail-mcp` | [`crates/mail-mcp/`](crates/mail-mcp) |
| 仓库内脚本 | 图标生成、MCP sidecar 生成等 | [`scripts/`](scripts) |

<details>
<summary><b>目录结构</b></summary>

```
crates/
  mail-domain/   纯类型与业务模型（最底层，不依赖任何其它 crate）
  mail-net/      IMAP / SMTP 共用的连接、代理选路与 TLS 包装
  mail-store/    SQLite 连接与迁移；唯一写库者
  mail-mime/     邮件解析与 HTML 白名单清洗
  mail-imap/     IMAP 客户端（含连接自检）
  mail-smtp/     SMTP 客户端
  mail-oauth/    OAuth2 / XOAUTH2
  mail-ai/       AI 与翻译旁路（默认关闭）
  mail-core/     引擎门面，唯一对外接口
  mail-mcp/      MCP stdio 服务端（可执行入口 ymail-mcp）
src-tauri/       桌面外壳：窗口、生命周期、命令转发
src/             React/TS 前端
scripts/         仓库内辅助脚本（图标生成、MCP sidecar 生成等）
docs/            用户手册、安全审计、人工验收、发布与回滚、设计规格
```

</details>

## 开发

### 常用命令

```powershell
npm ci                      # 安装前端依赖
npm run build               # 前端类型检查 + 构建
npm run tauri dev           # 启动桌面应用（开发模式）
npm run tauri build         # 打包（含 MSI / NSIS；会自动生成 MCP sidecar）
npm run build:mcp-sidecar   # 单独生成 MCP sidecar
npm test                    # 前端测试

cargo fmt --all --check                                 # 格式检查
cargo clippy --workspace --all-targets -- -D warnings   # 静态检查（警告视为错误）
cargo test --workspace                                  # 全部 Rust 测试（含 Wave 9 端到端验收）
```

提交前请确保 `npm run build`、`npm test`、`cargo fmt --all --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace` 全部通过——CI 跑的就是这几条（见 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)）。

## 参与贡献

欢迎提交 Issue 与 Pull Request。

- **Bug 反馈 / 功能建议** —— [GitHub Issues](https://github.com/yueTc/Y-Mail/issues)
- **提交 PR** —— 从 `main` 拉分支，把 PR 提到 `main`
- 涉及安全问题的报告，请先看[安全审计报告](docs/security-audit.md)里已列出的结论与未验部分，避免重复

欢迎到 [LinuxDO](https://linux.do/) 社区交流 AI 工具与提示词使用心得。

## 许可证

基于 [MIT License](LICENSE) 分发。Copyright (c) 2026 yueTc。

---

<div align="center">

**如果 Y-Mail 让收信这件事省心了一点，欢迎点个 Star ⭐**

Made by [yueTc](https://github.com/yueTc)

</div>
