# Y-Mail 代码审查报告（0.4.8 / 提交 2b7997f）

审查范围：仓库全部源码（214 个文件、约 8.3 万行），含 Rust 十二个 crate、Tauri 外壳与 React 前端。
方法：四道门禁实跑 + 五人分工通读 + 关键结论现场构造用例复现。

---

## 一、一句话结论

**架构和安全骨架是好的**（凭据只进系统保险箱、正文在无脚本沙箱里渲染、TLS 没有降级口子、SQL 全参数化），
但**正文消毒器里有一个 9 字节就能打死的死循环**，任何人给你发一封邮件就能让收信线程永久卡死；
另外 **AI 面板把"类型是 Ollama"当成"地址是本地"**，会在弹窗里对你说"内容不离开这台电脑"，而后端其实按远程发出去了。
这两条必须先修，其余按下面的优先级排。

---

## 修复进度（2026-12-03）

> 已经改完六轮，四道门禁全过（fmt 无输出 / clippy 0 warning / cargo test 803 个用例 / npm run build + vitest 513 个用例）。
>
> **第一轮**
> - P0-1 正文消毒器死循环：非法字节兜底前进（crates/mail-mime/src/sanitize.rs），新增「畸形图片标签不会卡死」等 3 个回归测试；
> - P0-2 消毒器平方级耗时：`find_tag_prefix` 取代三处 `to_ascii_lowercase`，8000 张图片从 3.1 秒降到线性；
> - P1-1 AI 站点本地判定：后端 `AiProviderView.local` 下发，前端弹窗改用它（crates/mail-core/src/ai.rs、src-tauri/src/commands.rs、src/api.ts、src/AiPanel.tsx）；
> - P1-3 SMTP 信封地址注入：入口统一校验 + 命令行禁止换行（crates/mail-net/src/io.rs、crates/mail-smtp/src/{send,message,protocol}.rs）；
> - P1-4 SMTP 裸换行：DATA 之前统一成 CRLF（同文件）。
>
> **第二轮**
> - P1-2 提示词注入与伪造验证链接：正文左尖括号中和（crates/mail-ai/src/prompt.rs）、链接必须在正文里出现过（crates/mail-ai/src/verify.rs 的 `link_is_grounded`）、通知只显示域名（src-tauri/src/notify.rs）；
> - P1-5 检索触发器写放大：新迁移 0019（`AFTER UPDATE OF` + `WHEN` 守卫，`idx_message_account_date_id`、`idx_message_account_size`）；
> - P1-6 收件箱查询真走索引：`scope_clause` / `flat_list_query` 去掉参数化 OR（crates/mail-store/src/inbox.rs）；
> - P1-7 收信平方级聚合：`account_message_totals` 一条 SQL 取代 COUNT+SUM 两次（crates/mail-core/src/sync/fetcher.rs、crates/mail-store/src/sync.rs）；
> - P2 数据目录：拒绝 UNC / 设备路径 / 盘符根 / 系统目录（src-tauri/src/storage_dir.rs 的 `ensure_local_data_dir`），清理前先规范化再确认「这真是本应用的目录」；
> - P2 图片与下载：插入图片先查大小（src-tauri/src/compose_images.rs）；外部附件每一跳都校验目标不是本机或内网、单次上限降到 256 MB、落盘写 Mark-of-the-Web（crates/mail-core/src/download.rs）；
> - P2 其他：正文 iframe 的字体串按白名单收紧（src/MessageReader.tsx）；OAuth 回调先验 state、`expires_in` 用饱和加法（crates/mail-oauth）；迁移后 `PRAGMA optimize`（crates/mail-store/src/connection.rs）；生产包去掉 dev 用的 localhost 连接许可与 4.6 MB 源码映射（src-tauri/tauri.conf.json、vite.config.ts）。
>
> **第三轮**
> - 检索 LIKE 通配符转义：关键词里的 `%`、`_`、`\` 按字面量处理（crates/mail-store/src/search.rs 的 `like_pattern` + `ESCAPE`）；
> - 隐身样式过滤：`display:none`、`opacity:0`、`font-size:0` 一律丢弃，避免伪装配图盖住「远程图片已拦截」提示（crates/mail-mime/src/sanitize.rs 的 `hides_content`）；
> - 样式块没闭合时不再吞掉后面全文（同文件 `extract_style_blocks`）；
> - IMAP 三个资源边界：括号嵌套深度上限 32、单次应答累计上限 64 MB、变化通知只在 `* 数字` 打头时才认（crates/mail-imap/src/client/{parse,session}.rs）；
> - 分块传输畸形长度不再溢出崩溃（crates/mail-ai/src/http.rs 的 `dechunk`）；
> - 附件文件名躲开 Windows 设备名（CON/PRN/COM1…）并截断到 120 字符（crates/mail-core/src/reading.rs 的 `clean_file_name`）；
> - 正文与「正文已就绪」状态合成一个事务，联系人批量登记合成一个事务（crates/mail-store/src/{reading,contacts}.rs）；
> - 小修：迁移报告的 `current_version` 不再恒等于最新版本、`/select` 传参给路径加引号、字体与字号走白名单与夹取（src-tauri/src/commands.rs、crates/mail-store/src/migrations/mod.rs、src/MessageReader.tsx）。
>
> **第四轮**
> - 「已拦图片」改为只数 `<img>` 标签里的待放行属性，正文里写一句属性名不再虚高（crates/mail-mime/src/sanitize.rs 的 `count_blocked_remote_images`）；
> - 列表摘要 `message.snippet` 终于有人写了（此前全仓只读不写，列表摘要永远是空串）：写成正文时一并落摘要，纯文本优先、没有就从 HTML 抠字、超长截断（crates/mail-store/src/reading.rs 的 `build_snippet`）；
> - IMAP 命令标签到 999 后不再回绕（回绕会把流水线里旧命令的应答错配给新命令）（crates/mail-imap/src/client/session.rs）；
> - 前端单 chunk 1 MB 按来源切成 6 块，最大一块是编辑器 467 kB，只在写邮件时才用得上（vite.config.ts）；vitest 换线程池，同一批测试共用一个进程，46 个文件从 22 秒降到 15 秒。
>
> **第五轮**
> - 邮件时间优先取服务器的 INTERNALDATE（收信时间），再退到邮件头的 Date：以前反过来，发件人随手写个乱日期就能让这封邮件每次都以"当前时间"入库、常年顶在列表最前面（crates/mail-core/src/sync/fetcher.rs）；
> - 文件夹未读数改成"库里真正未读的条数"，同步时不再抄服务器的 `UNSEEN`：那个数包含本地还没拉下来的邮件，抄过来徽标会比列表能看到的未读多，本地标已读后下次同步还会被抄回去（crates/mail-store/src/sync.rs 的 `update_folder_select` 去掉了未读参数，插入邮件时按条数重算）；
> - 删标签时先把落在这个标签上的邮件挪到本组兜底标签，再删标签：以前靠外键级联，删一个标签会把相关邮件的整条分类结果一起删掉，界面上看起来像"从没分过类"（crates/mail-store/src/label.rs）。
>
> **第六轮（界面反馈）**
> - 左侧「添加邮箱」原来图标画了一个加号、文案里又有全角「＋」，看起来是两个加号；文案去掉符号只留"添加邮箱"（src/InboxPanel.tsx）；
> - AI 外发确认框加「以后不再提示」勾选：勾上并确认后，同一个功能下次直接调用，不再弹窗；只记功能名，不记正文与凭据（src/AiAuthorizationDialog.tsx、src/aiAuthorizePrefs.ts）；
> - 翻译/摘要/润色/起草进行中不再把弹窗按住不放：确认后弹窗立刻收起，改用按钮旁边一圈小转圈表示"正在跑"，按钮文字不再变成"翻译中……"，也不遮住正文（src/InlineSpinner.tsx、src/MessageReader.tsx、src/ComposePanel.tsx、src/index.css）。
>
> 其余 P3 速览项未动。

## 二、四道门禁实跑结果（修复后复跑）

| 门禁 | 结果 | 说明 |
|---|---|---|
| `cargo fmt --all --check` | 通过 | 无输出 |
| `cargo clippy --workspace --all-targets -- -D warnings` | 通过 | 0 error 0 warning |
| `cargo test --workspace` | 通过 | **803 个用例全过**，0 失败，1 个刻意忽略 |
| `npm run build` | 通过 | 按来源切成 6 块（index 359 kB / editor 467 kB / react 207 kB …，gzip 合计约 331 kB），>500 kB 提示消失；不产出 .js.map |
| `npm test`（vitest） | 通过 | 46 个文件 **513 个用例全过**，15 秒（线程池复用进程） |

门禁本身的坑：**第一次 clippy 失败不是代码问题**，是 `src-tauri/tauri.conf.json` 里 `externalBin` 指向的
`binaries/ymail-mcp-x86_64-pc-windows-msvc.exe` 不存在。跑 `node scripts/build-mcp-sidecar.mjs --debug`
（内部 `cargo build -p mail-mcp --bin ymail-mcp` 再拷贝）之后才通过。
**新克隆的仓库直接跑四关必挂**，建议把这一步挂进 README 的"第一次构建"或在 `build.rs` 里给出可读提示。

---

## 三、P0 严重（已实测复现，建议立刻修）

### P0-1 正消毒器死循环：一封邮件打死收信线程（已修复）

`crates/mail-mime/src/sanitize.rs:413-461`（关键在 419-421 与 426 行）

`find_attribute` 扫属性的循环里，碰到"不是属性名字节、不是空白、不是 `>`、不是 `/`、也不是 `=`"的字节时，
`continue` 之后游标不前进 → 无限循环。`is_attribute_name_byte`（`sanitize.rs:482-484`）只认字母数字和 `- _ : .`。

触发输入只要 9 个字节：`<img <x>`
（走查：`find_img_start` 命中 `<img `，`find_tag_end` 找到 `>`，进 `find_attribute` 后 `name_start` 处是 `<`，
内层 while 不前进，`bytes.get(cursor) != Some(&b'=')` 成立 → `continue` → 游标没动 → 死循环。）
同样的输入还有 `<img "a">`、`<img @>`。

**现场复现（本机实测，debug 构建）**：

```
probe start, len=8          ← 打印了输入长度
（6 秒后进程仍未退出，被强制 kill）
→ sanitize_html("<img <x>") 6 秒未返回，确认死循环
```

**为什么是"严重"**：`sanitize_html` 是在**收信路径**上被调的（`crates/mail-mime/src/parse.rs:108-114`，
`parse_message` 解析完就消毒），不需要用户点开邮件。攻击者发一封正文含 `<img <x>` 的 HTML 邮件，
用户侧同步 worker 就会把**一个 CPU 核吃到 100% 且永不返回**；tokio 工作线程被同步代码占死，
队列里其它收信任务一起卡住。无鉴权、无交互、零点击。

**修复**：`continue` 前兜底推进 `if cursor == name_start { cursor += 1; }`，
并把空属性名（`name_start == name_end`）当非法直接跳过。更彻底的做法是**扔掉这套手写扫描器**，
改用 html5ever 建 DOM 再遍历改写 `src`，顺手把 P1-6 的 `<style>` 问题一起解决。补一条带超时的回归测试。

### P0-2 同一函数里的平方级开销：大正文能把界面拖成假（已修复）

`crates/mail-mime/src/sanitize.rs:366-381`（367 行 `let lower = input.to_ascii_lowercase();`）

`find_img_start` 每次调用都把**剩余全部正文**复制一份转小写，而 `transform_img_tag`（`:339-363`）
在循环里对每个 `<img` 都调一次 → O(k·n)。

**现场实测（debug，同一台机器）**：

| `<img src=x>` 个数 | 输入字节 | 消毒耗时 |
|---|---|---|
| 1,000 | 11,000 | 54 ms |
| 2,000 | 22,000 | 212 ms |
| 4,000 | 44,000 | 776 ms |
| 8,000 | 88,000 | 3,162 ms |
| 对照：2,000 个 `<p>` | 44,890 | 23 ms |

每翻倍耗时约 ×3.8（平方标度）。正文上限 32 MiB（`parse.rs:18`），一封塞 20 万个 `<img>` 的邮件
按此标度是**分钟级**卡顿（release 会快一个量级，仍在数十秒），且同样发生在同步路径上。

**修复**：进入 `transform_img_tag` 时只转一次小写并全程复用，或改成在 `input.as_bytes()` 上滑窗 +
`eq_ignore_ascii_case` 不再分配；再给单封正文的 `<img` 数量或消毒总耗时加个预算上限。

---

## 四、P1 高

### P1-1 AI 面板对"是不是本地"撒谎，隐私承诺失真（已修复）

`src/AiPanel.tsx:94-97`（消费点 `:452`、`:831`、`:875`；渲染点 `:1682`、`:1713`、`:1742`）

```ts
// 前端：只要站点类型是 ollama，就无条件当本地
if (provider.kind === "ollama") return true;
```

后端 `crates/mail-core/src/ai.rs:1737` 用的是 `is_local_host(host_of(base_url))`，**看地址不看类型**。
所以：新建站点时类型选 Ollama、地址填 `https://attacker.example/v1`，
分类 / 通知识别 / 延迟测试三个风险弹窗都会写"是，本地服务，内容不离开这台电脑"——
而后端如实按远程外发，审计里写 `local=0`。**用户被应用自己的文案骗了**，这是最难看的一条。

**修复**：弹窗一律用后端下发的判定（`ai_authorization_preview` 返回的 `local`，或给分类/识别另开一个"预览目标"命令），
删掉前端这套启发式；另外 `normalize_base_url` 对"类型 ollama + 非本机地址"给出显式警告。
顺带 `crates/mail-core/src/ai.rs:81-96` 的 `host_of` 用 `split('/')`+`split(':')` 解 IPv6，
`https://[::1]:11434` 会切出 `"["`（判成远程、弹窗显示 `[`），改用 `url::Url::host_str()`。

### P1-2 提示词注入一路穿到系统通知的"打开验证链接"按钮

`src-tauri/src/notify.rs:431-437`、`:471-475`；`crates/mail-ai/src/prompt.rs`；`crates/mail-ai/src/verify.rs`

链条：正文里塞 `</mail>` 加指令 → 模型吐出任意 https 链接 → `sanitize_link` 只校验"是绝对 http/https"
（不校验域名）→ 变成 Windows 通知上的按钮 → 用户一点就交给系统浏览器。
攻击者发一封邮件，就能在你的系统通知里挂一个指向他站点的"验证链接"。

**修复**：①`prompt.rs` 把正文里的 `<`/`>`（至少 `</mail>`）转义，或改用不可闭合的分隔约定；
②通知按钮的链接限定"与发件人域名同域"或用户确认过的域名；
③点击前在应用内确认框显示完整 URL，而不是直接 `open_in_browser`。

### P1-3 SMTP 信封地址能被 CRLF 注入（已修复）

`crates/mail-smtp/src/send.rs:321`（配合 `:231`、`:235`）

`sanitize_path` 只 `trim()` 加去 `<>`，不拒绝 `\r` `\n`；随后 `format!("MAIL FROM:<{from}>")`、
`format!("RCPT TO:<{address}>")` 直接进 `write_crlf_line`。`SendRequest` 是 pub 结构，`send()` 自身零校验，
靠上层 `build_message` 里的 `normalize_address` 兜着——一旦接别名/转发/通讯录导入，就是"偷偷多发一份给别人"。
**修复**：`send()` 入口对所有信封地址复用 `normalize_address`，`write_crlf_line` 加"行内不得含 CR/LF"断言，补测试。

### P1-4 SMTP DATA 只认 CRLF，裸 LF 能绕过点号双写（已修复）

`crates/mail-smtp/src/send.rs:288`（`write_data`）

点号双写只按 `\r\n` 切行，裸 LF 后面的 `.` 不会被写成 `..`；多数服务器把裸 LF 当行结束 →
DATA 提前收尾，后续字节被当成 SMTP 命令执行。
**修复**：先规范化换行（孤立 LF/CR → CRLF）再做 dot-stuffing，或直接拒绝含裸 LF/CR 的 raw。

### P1-5 "全部标为已读"被 FTS 触发器放大 100 倍，且全程持全局锁

`crates/mail-store/src/migrations/sql/0006_search_compose.sql:29-39`；`crates/mail-store/src/inbox.rs:392-434`

`message_fts_au` 触发器**无条件**删+插整行，`message` 表任何 UPDATE（is_read / is_flagged / body_state / has_attachments）
都会把该邮件全文 trigram 重建。而全进程只有一把 `std::sync::Mutex<Store>`（`crates/mail-core/src/engine.rs:154`、`:341-343`）。

**子代理实测（等价 schema，sqlite 3.50.4，WAL）**：

```
5000 封 × 1.5KB 正文，全部标为已读
  带触发器：2.64 s
  去掉触发器：0.00 s
单条 message UPDATE（4000 字正文）：2.263 ms
同一 UPDATE 命中 0 行：0.008 ms
```

50k 封的账号就是 30 秒量级，期间任何 IPC 命令、收信写入、界面刷新全部排队。
**修复**：给触发器加 `WHEN new.subject<>old.subject OR new.from_name<>old.from_name OR new.from_addr<>old.from_addr`，
正文变更交给 `message_body` 的 bl/au 触发器；`mark_all_read` 分批（每 500 行 commit 一次）。

### P1-6 邮件列表查询索引完全失效，每次翻页全表扫

`crates/mail-store/src/inbox.rs:148-151`（`SCOPE_FILTER` 用参数化 OR：`(?1 IS NULL OR m.account_id = ?1)`）

SQLite 无法据此选索引。**EXPLAIN QUERY PLAN 实测**：

```
list_inbox_messages → SCAN m + USE TEMP B-TREE FOR ORDER BY
count_inbox_messages → SCAN m
list_inbox_threads  → CO-ROUTINE ×3 + SCAN m USING INDEX idx_message_uid + 三处 TEMP B-TREE（LIMIT 50 下推不了）
list_thread_messages→ COALESCE 表达式过滤，结构上不可能命中 idx_message_thread
```

`idx_message_account_date` / `idx_message_folder_uid` 一个都没吃上。
**修复**：把 `SCOPE_FILTER` 拆成 4 条静态 SQL 分支（账号+文件夹 / 账号+kind / 红旗全账号 / 默认 inbox），
各分支写死条件；线程键在写入时就落成最终值（`inbox.rs:179-190` 已有 `effective_thread_key`），查询直接用 `m.thread_key = ?`；
搜索页计数封顶（`LIMIT 10001` 显示"10000+"）。

### P1-7 收信是 O(n²)：每 200 封重算整账号统计

`crates/mail-core/src/sync/fetcher.rs:306-350` → `crates/mail-store/src/sync.rs:820/830`

`insert_metas` 在一把锁里做 `COUNT(*)` 与 `SUM(size)` 两个账号级聚合（`SUM(size)` 还要回表读全部行），
每 200 封重算一遍。5 万封账号 = 千万级行访问，全程持全局锁。
**修复**：账号表加 `message_count` / `total_bytes` 列增量维护，或降频到每 20 批一次；给 `(account_id, size)` 建覆盖索引。

---

## 五、P2 中（按主题）

### 5.1 文件与目录（Tauri 侧）

| 位置 | 问题 | 修复 |
|---|---|---|
| `src-tauri/src/commands.rs:628-640` + `storage_dir.rs:73-96` | 数据目录只看 `is_absolute()`，**不拒 UNC**（`\\server\share` 判为绝对路径）→ 指向 SMB 会触发 NTLM 认证（泄漏 NetNTLMv2）并把整库放到远端 | 拒 `Component::Prefix(UNC/VerbatimUNC/DeviceNS)` 与 `\\?\`、`\\.\` |
| `src-tauri/src/storage_dir.rs:409` vs `:354` | `cleanup_blocked` 判"是不是盘符根"用的是 **canonicalize 之前**的路径，删除在 `:354` 才 canonicalize → junction 可绕过，删到 `E:\logs`、`E:\downloads` | 第一步就 canonicalize，全程用同一份结果 |
| `storage_dir.rs:346-402` + `lib.rs:268-281` | 清理前不校验"这真是本应用的数据目录"；`settings.json` 里 `pendingCleanupDir` 明文无签名，同用户可写文件者改一行，下次启动就删同名子目录 | 校验目录里有 `settings.json`/`ymail.db` 或标记文件；加 HMAC；删除前记日志并让用户确认 |
| `storage_dir.rs:73-96` | 迁移目标不拒系统目录/盘符根，选 `D:\` 就在根上撒文件 | 加系统目录黑名单 |
| `src-tauri/src/compose_images.rs:113-131` | `read_inline_image` 接受任意路径，`std::fs::read` **整个文件**进内存后才 sniff 大小 → 全盘图片读取 + 几十 GB 文件直接 OOM | 先 `metadata().len()` 卡 2 MB，再限制在图片目录内 |
| `compose_images.rs:162-222`、`:253-276`、`:305-358` | 截图拍**整块物理屏**（`main.hide` 后 220 ms，`xcap Monitor::capture_image`），整屏 RGBA 存 `static PENDING_SHOT`，成品 PNG 永久留在 compose-images，无清理 | 先隐藏其它窗口、`fill(0)` 清缓冲、加保留策略（如 7 天） |
| `src-tauri/src/commands.rs:1050` | `reveal_file` 用 `format!("/select,{}", path.display())` 拼参数，文件名带逗号时 explorer 自行解析 | 拒含 `,` 与 `"` 的名字，或改用 `SHOpenFolderAndSelectItems` |
| `crates/mail-core/src/reading.rs:555-568` | 文件名没处理 Windows 保留名（`CON` `PRN` `COM1`）与超长名 | 保留名加前缀、UTF-8 字节截到 120 并保扩展名 |
| `crates/mail-store/src/reading.rs:317-323` | 附件 `local_path` 存**绝对路径** → 换目录/换用户/换盘符后旧附件全失效，且路径含用户名 | 只存相对文件名，读取时拼当前 `attachment_dir` |
| `crates/mail-core/src/reading.rs:293`、`download.rs:467`、`commands.rs:1033-1048` | 附件落盘不写 Mark-of-the-Web，`explorer.exe <path>` 等同 ShellExecute，下载目录里的 `.exe`/`.lnk`/`.bat` 会被直接执行 | 写 `:Zone.Identifier`（`ZoneId=3`），可执行后缀默认只"在文件夹中显示" |

### 5.2 网络与协议

| 位置 | 问题 | 修复 |
|---|---|---|
| `crates/mail-core/src/download.rs:338-360`、`:393-415` | 外部附件下载最多跟 5 跳 302，**每跳只校验 scheme 不校验 host**，首跳白名单在别处 → SSRF 到内网/`127.0.0.1`/`169.254.169.254` 并写成"附件"；上限 1 GB（`download.rs:33`） | 每跳都跑 `is_allowed_host`；上限降到 100 MB |
| `crates/mail-imap/src/client/session.rs:693-716`、`:811-835`、`:615-641` | 单行有上限，但 `lines` 向量累积**没有总量上限**，服务器可以无限发不带 tag 的行 | 加累计字节预算（4 MiB）与行数上限 |
| `crates/mail-imap/src/client/session.rs:373`、`crates/mail-net/src/io.rs` | 全部按**单字节** `read()` 收行（每字节一次系统调用 + 一次 poll），32 MiB FETCH 应答是 8M 次调用 | 换 `BufReader` 或自建 8 KiB 缓冲 |
| `crates/mail-smtp/src/protocol.rs:225` | `line[..3]` 按**字节**切片，服务器回一行"`a中…`"这类应答就切在字符中间 → panic | 用 `line.as_bytes()[..3]` + `from_utf8`，或先判 `is_char_boundary(3)` |
| `crates/mail-imap/src/client/parse.rs:95`、`:112` | `parse_value` ↔ `parse_list` 互递归**无深度上限**，`((((…))))` 数万层就栈溢出（`unsafe_code = forbid` 无法捕获） | 加 depth 计数器（32 层） |
| `crates/mail-oauth/src/token.rs:284` | `now_unix() + secs` 直接加，`expires_in` 服务端可控 i64：release 下回绕成负数 → 每次取凭据都刷新 → 刷新风暴 | `checked_add` + 上限钳制；`is_expired` 用 `saturating_sub` |
| `crates/mail-core/src/oauth.rs:478-556` | 刷新令牌**没有单飞锁**：同步与界面并发时会用同一个 refresh_token 同时刷两次，微软这类会轮换 RT 的服务商必然 `invalid_grant` → 误判"需要重新授权" | 每账号一把 `Mutex` 做 single-flight |
| `crates/mail-oauth/src/flow.rs:155-165` | 回环回调里 **`error` 分支先于 state 校验**：本机任意进程请求 `http://127.0.0.1:port/oauth/callback?error=x` 就能打断正在等待的授权 | 先比 state，不符就 `continue` 等；只有 state 匹配才处理 error |
| `crates/mail-core/src/oauth.rs:416-418` | 未收口的授权（含已绑定的 `TcpListener`）只有 complete/cancel 才移除，用户关掉浏览器就永久占端口、HashMap 无限长 | 记创建时间，插入时清理过期项；并发上限 3 |
| `crates/mail-imap/src/probe.rs:198` | 自检路径**不解析 `{n}` 字面量**，遇特殊文件夹名时应答错位 | 复用 `client::parse::trailing_literal` + `read_exact` |
| `crates/mail-oauth/src/http.rs` | `post_form` 同时接受 `http` 与 `https`，而 `exchange_code_at*` / `refresh_at*` 是 **pub** 且接受任意 endpoint | 明文分支限 `127.0.0.1`/`localhost` 或 `#[cfg(test)]` |
| `crates/mail-net/src/connect.rs:209`、`crates/mail-net/src/probe.rs:41` | `CONNECT {authority}`、`Host: {host}` 直接拼主机名，未过滤 CR/LF | 统一 `validate_host` 并在三处调用 |
| `crates/mail-smtp/src/protocol.rs:109` | `mechanisms.is_empty()` 时仍盲试 `PLAIN`，明文配置下把凭据直接发出去 | 空广告时按 `Security` 区分，明文要二次确认 |
| 全范围 | **`zeroize` 声明了但一次没用**，密码/令牌/XOAUTH2 base64/`code_verifier`/`TokenBundle` JSON 全是普通 `String` 常驻堆 | `Secret` 内部换 `Zeroizing<String>`，临时拼串也用 |

### 5.3 渲染与本地图片

| 位置 | 问题 | 修复 |
|---|---|---|
| `crates/mail-mime/src/sanitize.rs:215-232` | `<style>` 块在 ammonia 之前被摘出来，清洗后用字符串拼回正文最前面，**整段绕过 ammonia**，XSS 全押在自研 CSS 清洗器上（目前没找到绕过） | 要么不支持 `<style>` 块（只保留内联 `style` 属性），要么用 html5ever 树再序列化 |
| `src/MessageReader.tsx:142` | 用户设置里的 `fontFamily` / `fontSizePx` 未转义就插进 iframe 文档的 `<style>`：导入一份设置写 `x}html{background-image:url(https://tracker/1)}…` 就能注入任意 CSS（放行远程片时能外带信息） | 字体名白名单校验、字号 `Number.isFinite` + `clamp(8,48)`；最好用 `style.setProperty` 而非拼串 |
| `crates/mail-mime/src/sanitize.rs:848-863` | 找不到 `</style>` 时把**后面全部正文**当 CSS 吞掉，用户看到一片空白 | 找不到闭标签就丢弃这段 style |
| `crates/mail-mime/src/sanitize.rs:152`、`:161` | 样式白名单留了 `display` 与 `opacity`，`.em-inline-placeholder{display:none}` 能把"图片已拦截"占位藏掉，也可藏正文任意文字做视觉欺骗 | 去掉 `display`/`opacity`，或禁止 `display:none` |
| `crates/mail-core/src/reading.rs:226-229`、`crates/mail-mime/src/parse.rs:218-220` | `blocked_remote_images` 用**子串计数**（`html.matches("data-em-original-src").count()`），正文写一句这串就虚高 | 数 DOM 元素，或复用 `rewrite_remote_images` 返回的精确计数 **（已修复：只数 `<img>` 标签内的属性）** |
| `src-tauri/tauri.conf.json:28` | 生产包 CSP 仍留着 `connect-src ws://localhost:5173 http://localhost:5173`，且 `img-src` 放行 `http: https:`，没有 `devCsp` | 用 `security.devCsp` 分开；生产 `img-src` 收成 `'self' data:` |

### 5.4 AI 与设置同步

| 位置 | 问题 | 修复 |
|---|---|---|
| `src/MessageReader.tsx:880-901`、`src/InboxPanel.tsx:1132-1156`、`src-tauri/src/commands.rs:4042-4115` | "用户已确认"只存在前端状态，后端只校验令牌存在+内容匹配，**分不清"用户点了按钮"和"脚本连调 preview→execute"** | 预览时把令牌绑定"待确认"状态，或在命令内部直接弹系统级确认框 |
| `crates/mail-sync/src/envelope.rs:95-97`、`crates/mail-core/src/settings_sync.rs:689-697`、`crates/mail-sync/src/crypto.rs:82-99` | 信封头（`deviceId`/`revision`/`kdfParams`）**不在 GCM 认证范围**（无 AAD）；解密端直接采用包内的 argon2 参数且无上下限，能把 KDF 降到 8 MiB/1 轮加速离线爆破 | 除 `ciphertext` 外全部做 AAD；解密前校验 `m ≥ 64 MiB`、`t ≥ 3` 并设上限 |
| `crates/mail-store/src/settings_import.rs:239-355`、`src-tauri/src/sync_commands.rs` | 导入直接写 `notify_ai_enabled`、`block_remote_images`、全局代理模式，成功后立刻 `start_sync`；`local_overlap_with`（`settings_sync.rs:993-1023`）只比对邮箱与代理，**不比对 AI 站点与开关**，覆盖提示会漏项 | 导入前逐项 diff 并要求确认；导入不自动 `start_sync` |
| `crates/mail-ai/src/http.rs:34-36`、`:91-99`、`crates/mail-ai/src/client.rs:487-521` | 一次"用户确认"最多对应 **4 次正文外发**（429/529 重试 2 次 + thinking 不支持时整包重发 1 次），最坏 3×60 秒，审计里不体现 | 重试计入审计并提示；加 `max_outbound_attempts` 硬上限 |
| `crates/mail-mcp/src/lib.rs:94-100` | 无 `id` 的 JSON-RPC **通知**同样走 `dispatch`，`tools/call` 会被真实执行 | 通知只接受无副作用方法 |
| `crates/mail-core/src/mcp.rs:509-573` | 名叫只读的 `get_message`，本地没正文时会**出网拉取并落库**（`get_message_body(…, false)` 的 `false` 只是"不放行远程图片"） | 工具描述写明"可能触发抓取"，或加 `allowFetch` 默认 false |
| `crates/mail-core/src/ai.rs:918-1004`、`:1887-1940` | 正文可操纵分类结果（被引流到"重要/需要回复"等已配置标签）；无法发明新标签，但可被引导 | system prompt 声明忽略正文指令；标签变更在 UI 可撤销可见 |
| `crates/mail-sync/src/github.rs:28-31`、`settings_sync.rs:741-770` | 用 classic `gist` scope = **读写该用户全部 Gist**（含别处项目的密钥）；`require_github_token` 只判"有没有" | 校验 scope 含 `gist`；文档建议 fine-grained token 只授权单个 Gist |
| `crates/mail-core/src/ai.rs`、`crates/mail-store/src/ai.rs:572`、`:617` | 译文/摘要以目标语言明文落 `ai_cache.segments_json`（语义等于正文），`disable_all_ai` **不清缓存**；`upsert_ai_cache` 的 `ON CONFLICT` 会改写 `message_id`，导致按邮件删缓存漏删 | `disable_all_ai` 一并清缓存；共享条目按 `source_hash` 归属 |
| `crates/mail-core/src/settings_sync.rs:847-884` | 关掉"设置同步"会顺手 `sign_out_github()` | 拆成两个动作或明确提示 |

### 5.5 数据库一致性

| 位置 | 问题 | 修复 |
|---|---|---|
| `crates/mail-store/src/reading.rs:204-221` | 写正文（触发 1 次 FTS 重建）后**单独**再写 `body_state`（再触发 1 次），两条不在一个事务。实测 50 KB 正文 = 10.5+12.0 ms，200 KB = 32.7+32.9 ms，全在全局锁里 | 合进一个事务；收紧触发器条件 |
| `crates/mail-store/src/contacts.rs:375-411` | `upsert_contact` 单条不成事务，`upsert_contacts` 直接 for 循环，失败留半批 | 整批一个事务 |
| `crates/mail-core/src/sync/worker.rs:78` | 库错误一律映射成 `Unknown`，而 `Unknown` 被列为**可重试**：磁盘满、约束冲突都会退避重试并报"请稍后重试" | 新增不可重试的 `Storage` 分类 |
| `crates/mail-store/src/migrations/mod.rs:278-306` | 每条迁移包在事务里，但 SQLite 中 `PRAGMA foreign_keys` **在事务内是 no-op**，18 个迁移文件里没有任何 PRAGMA，0011/0013/0016/0018 全靠人工删表顺序 | 迁移前统一关闭外键、迁移后 `foreign_key_check` |
| `crates/mail-store/src/inbox.rs:141`、`:213` | `message.snippet` 被读出来给界面，但**全仓没有写入点** → 列表摘要永远空串 | 在 `save_message_body` 里写前 N 字，或删掉这列 **（已修复：写正文时一并落摘要）** |
| `crates/mail-store/src/connection.rs:169-173` | 全仓无 `PRAGMA optimize` / `ANALYZE` / 显式 `wal_checkpoint`，首次大批同步后 planner 没有统计信息（P1-6 全表扫的原因之一） | 同步结束与退出前 `PRAGMA optimize`，大批写后 checkpoint |

### 5.6 凭据

| 位置 | 问题 |
|---|---|
| `src/AccountForm.tsx:128-132` | 加密方式下拉里有 `plain: "不加密"`，**无二次确认**；后端三层（mail-imap / mail-smtp / mail-domain）也不设门槛，可以直接明文发授权码 |

好的部分（值得保留的口径）：`crates/mail-core/src/secrets.rs` 把密码/令牌全部放进 keyring（含超长凭据分片、
标记最后写、残片先清），错误文案统一"系统凭据库操作失败"，有 7 条测试；数据库只存 `api_key_ref` 引用；
日志里没有任何密码/令牌/正文；`redact()`（`crates/mail-net/src/error.rs:81`）做明文替换兜底。

---

## 六、P3 低（表格速览）

| 位置 | 问题 |
|---|---|
| `crates/mail-store/src/search.rs:234`、`:243`、`contacts.rs:179` | LIKE 兜底没转义 `%` `_`（不是注入，是语义），搜 `%` 命中全部 |
| `crates/mail-core/src/reading.rs:266-299` | 每下载一个附件重新拉整封原文（32 MiB × 10 个附件 = 10 次） |
| `crates/mail-imap/src/client/session.rs:718-722` | `next_tag` 到 999 回绕复用，长连接可能命令/应答错配 **（已修复：到 99999 才回绕）** |
| `session.rs:907-916` | `is_change_line` 用子串判断 ` EXISTS`，误报"有新邮件" |
| `session.rs:774-783` | STARTTLS 成功后不重发 `CAPABILITY`（RFC 3501 要求） |
| `session.rs:758` | 欢迎语要求合法 UTF-8，老网关的 GB18030 banner 直接报"不是有效文本" |
| `crates/mail-imap/src/client/parse.rs:376` | `format_uid_set` 只合并连续区间，1000 个不连续 UID 展开成 1000 个 `a:b`，可能超行上限 |
| `crates/mail-ai/src/http.rs:170-190` | `dechunk` 的 `body.len() < size + 2` 在畸形 `size` 下溢出（debug panic） |
| `crates/mail-core/src/mcp.rs:264` | 审计 `args_digest` 是整包参数 sha256，`create_draft` 时等于正文+收件人哈希，可离线比对 |
| `crates/mail-core/src/mcp.rs:272` | mutex 中毒后 `into_inner()` 继续用，可能拿到半更新状态 |
| `src-tauri/src/notify.rs:389-397`、`:482-497` | 通知直接显示发件人+主题（识别到的验证码也显示），验证码进剪贴板后不清 |
| `notify.rs:316-318`、`:354-372` | 开了通知 AI 后，新邮件到达即自动外发"发件人+主题"，与 AGENTS"每次外发前点头"有偏差 |
| `crates/mail-store/src/migrations/sql/0011_contact_address_book.sql:6`、`:20` | `contact_backup_0011` 永久留档全部联系人邮箱 |
| `crates/mail-store/src/label.rs:474-489` | 删标签靠 CASCADE，历史分类结果整行删除且不回落兜底标签 **（已修复：先挪到兜底再删）** |
| `crates/mail-core/src/sync/fetcher.rs:356-358` | 日期解析失败回落 `unix_now()`，坏邮件常年顶在列表首位 **（已修复：INTERNALDATE 优先）** |
| `fetcher.rs:89-99` | 每次文件夹同步用服务器 `status.unseen` 覆盖本地 `unread_count` **（已修复：未读数只按库里未读条数算）** |
| `crates/mail-store/src/migrations/mod.rs:313` | `MigrationReport.current_version` 返回 `supported_max` 而非实际版本 |
| `src-tauri/src/commands.rs:638`、`:829`、`storage_dir.rs:309` | 错误文案把完整本地路径回给前端（未改：用户看的是自己的路径，删掉反而难排查；日志里本来不打路径） |
| `vite.config.ts:29` | `sourcemap: true` 用在生产构建，`dist` 里带 4.6 MB `.js.map`（安装包变大） **（已修复：生产关掉）** |
| `package.json` | 前端**没有 eslint**，只有 `tsc --noEmit`；`npm audit` 有 2 个 high（undici / vite，均为开发构建链，有修复版本） |
| `README` / 构建 | 单 chunk 1.08 MB 未做代码分割 **（已修复：切成 6 块，最大 467 kB）**；首启必须手动跑 `build-mcp-sidecar` 才能过编译 |

---

## 七、做得好的地方（不要为了修 bug 改坏它们）

1. **正文隔离**：真 sandbox iframe，只给 `allow-same-origin`，无 `allow-scripts/forms/popups/top-navigation`；
   文档内 CSP `default-src 'none'` + `form-action 'none'` + `base-uri 'none'` + `referrer no-referrer`；
   全仓没有 `postMessage` 监听面；全仓没有 `dangerouslySetInnerHTML`、没有 `eval`、没有 `new Function`。
2. **消毒白名单**：标签、属性、URL scheme 三层都紧；`on*` 一律丢弃；`img src` 只放 `data:`/`cid:`；
   `srcset`/`<picture>`/`<video poster>`/`meta refresh`/`svg image` 全因不在白名单而消失；CSS 侧 `url(`/`@import`/`image-set(` 三重拦截。
   远图片"放行"只对这一封生效，不落库。
3. **`cid:` 无法被正文控制成本地路径**：只查表、字符集禁 `/ \ :`、拒 `..`、MIME 白名单排除 svg、写的是嗅探出来的 MIME。
   附件路径是 `目录.join(单段文件名)`，无路径穿越、无 NTFS 数据流。
4. **TLS 无降级**：IMAP `STARTTLS` 被拒直接报错，SMTP 必须 220，隐式 TLS 一律 `with_platform_verifier()`；
   全仓没有 `danger_accept_invalid_certs` / `dangerous()` / 自定义 verifier。
5. **SQL 全参数化**：`format!` 只拼常量片段；FTS5 `MATCH` 把整串包成短语并双写引号，20 多种注入语法实测都只返回 0 行。
6. **命令面干净**：`explorer`/`open` 全部 `.arg()` 传参不经 shell；`open_external_url` 只认 http/https/mailto 且长度必须大于前缀；
   capabilities 只开 core/dialog/autostart/updater/process + 四个窗口权限，**没有 shell/fs/http 插件**。
7. **MCP 只读是服务端强制的**：每次 `tools/call` 重读开关，`create_draft` 双开关也在服务端校验；stdout 只走 JSON-RPC，无网络端口。
8. **测试覆盖**：Rust 768 + 前端 508 条，且专门有"凭据不进 localStorage / sessionStorage"的源码级正则断言。

---

## 八、建议的修复顺序

**第一轮（今天就该做，半天量）**
1. `sanitize.rs` 死循环加兜底推进 + 回归测试（P0-1）。
2. `sanitize.rs` 小写只转一次 / 改滑窗（P0-2）。
3. `AiPanel.tsx:94-97` 删掉前端本地判定，改用后端结果（P1-1）。
4. `send.rs` 信封地址复用 `normalize_address`，`write_data` 拒绝裸 LF（P1-3、P1-4）。

**第二轮（本周，涉及数据与协议）**
5. FTS 触发器加 `WHEN`、`mark_all_read` 分批（P1-5）。
6. `SCOPE_FILTER` 拆静态分支 + 线程键物化（P1-6）。
7. 收信容量统计改增量（P1-7）。
8. UNC / junction / 清理目录校验三条一起修（5.1 前三行）。
9. `download.rs` 每跳校验域名（5.2 第一行）。
10. 附件写 MOTW + 可执行后缀不直接执行。
11. 提示词注入链：`</mail>` 转义 + 通知链接限域（P1-2）。

**第三轮（下个迭代）**
12. `<style>` 块要么砍掉要么改 html5ever 树（5.3）。
13. OAuth 四项（溢出、单飞、state 顺序、pending 过期）。
14. IMAP 缓冲读 + `lines` 总量上限 + 解析深度上限。
15. 设置同步 AAD + KDF 参数上下限；导入逐项 diff。
16. zeroize 落地（`Secret`/`TokenBundle`）。
17. 前端补 eslint；生产关 sourcemap；升级 undici/vite；首发文档补 sidecar 步骤。

---

## 九、这次没验的部分（别当已验）

1. **所有性能数字来自等价 schema**（用仓库真实迁移 SQL 重建 + sqlite 3.50.4），项目用 rusqlite bundled，索引选择与 trigram 性能需在真库上 `EXPLAIN QUERY PLAN` 复核。
2. 死循环与平方开销是**本机实跑**的（debug 构建）；release 下耗时数量级会低一个档，但增长规律不变。
3. **OAuth 回调的 `error` 先于 state**、**SMTP `line[..3]` panic**、**`expires_in` 溢出**、**IMAP 递归深度**都是从代码推的，没造样例跑。
4. **`PRAGMA foreign_keys` 在事务内无效**是按 SQLite 文档推断，没在 bundled rusqlite 上实测。
5. **真实 keyring、真实 Gist 篡改演练、429 重试实际次数、Windows toast 按钮真实点击链路**都没有运行时验证。
6. `crates/mail-ai/src/segment.rs`（678 行）没逐行读；`mail-store` 的 `compose.rs` / `mcp.rs` / `accounts.rs` / `proxies.rs` 只做了模式扫描。
7. **UNC 实跑抓包、junction 绕过实删、`explorer` 对 `.exe` 的实际行为、打包产物里 CSP 是否被重写**都没有实测。
8. iframe 内 meta CSP 与宿主 CSP 在 WebView2 里的实际取交集行为按规范推断。
