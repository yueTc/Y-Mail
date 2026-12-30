<div align="center">

<img src="src-tauri/icons/icon.png" alt="Y-Mail" width="128">

# Y-Mail

**A free, open-source, local-first unified inbox for all your mailboxes**

_163, QQ, WeCom, Gmail, Outlook — all in one inbox_

[![Release](https://img.shields.io/github/v/release/yueTc/Y-Mail?style=flat-square&color=06b6d4&label=release)](https://github.com/yueTc/Y-Mail/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/yueTc/Y-Mail/ci.yml?style=flat-square&label=CI)](https://github.com/yueTc/Y-Mail/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square&logo=opensourceinitiative&logoColor=white)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078D4?style=flat-square&logo=windows11&logoColor=white)](#installation)
[![Tauri](https://img.shields.io/badge/shell-Tauri%202-24C8DB?style=flat-square&logo=tauri&logoColor=white)](src-tauri)
[![Rust](https://img.shields.io/badge/engine-Rust-f74c00?style=flat-square&logo=rust)](crates)
[![React](https://img.shields.io/badge/ui-React%2019-61DAFB?style=flat-square&logo=react&logoColor=black)](src)
[![SQLite](https://img.shields.io/badge/store-SQLite%20FTS5-003B57?style=flat-square&logo=sqlite&logoColor=white)](crates/mail-store)
[![Stars](https://img.shields.io/github/stars/yueTc/Y-Mail?style=flat-square&color=22c55e&label=stars)](https://github.com/yueTc/Y-Mail/stargazers)

[**User Guide**](docs/user-guide.md) · [**Security Audit**](docs/security-audit.md) · [**Download**](https://github.com/yueTc/Y-Mail/releases/latest) · [**Feedback**](https://github.com/yueTc/Y-Mail/issues)

**English** | [简体中文](README.zh-CN.md)

</div>

---

> Current version `0.4.14`. Product name `Y-Mail`, bundle identifier `com.ymail.desktop`.
>
> Quit Y-Mail and back up your mail data folder before upgrading. The first launch migrates the database to schema 20. Older versions cannot open the upgraded database.
> Standard Gmail accounts send and receive mail through the Gmail API on port 443. If you use your own Google Cloud project, enable the Gmail API for it.

## Highlights

- **Local-first, no Y-Mail cloud** — syncing, searching, reading and attachments all happen on your machine; mail is fetched from your existing provider straight to your machine, with no server of ours in between; no account to create, no telemetry, nothing reported
- **Free and open source, no paywall** — MIT licensed, no subscription, no feature limits meant to push you into an upgrade
- **Chinese and Western mailboxes in one place** — 163 / QQ / WeCom sign in with an app password, Gmail / Outlook use OAuth2 (PKCE + loopback callback), and everything merges into a single view
- **Proxies you can set per account** — account-level > global custom > follow system > direct, and an AI provider can point at its own proxy on top of that
- **Search that handles Chinese properly** — a local SQLite FTS5 index with substring matching for Chinese, plus `from:` / `has:attachment` / `is:unread` / `before:`
- **Safe reading by default** — HTML is allowlist-sanitized and rendered in a sandbox, remote images are blocked, and secrets only ever go to the system keychain (Windows Credential Manager / Linux Secret Service)
- **AI and MCP are off by default** — every AI call first names the target domain / model / whether it is local and only sends once you confirm, with a one-click kill switch; MCP is read-only by default over local stdio and listens on no port; both leave a local audit trail
- **Multi-dimensional classification** — label groups: one group per judgement dimension, and a message gets one result in every enabled group without them overwriting each other
- **Desktop integration and signed updates** — tray residency, single instance, silent launch at startup, a data directory you choose; **Settings → About** checks for updates and installs a signed package in place, then restarts into the new build

## Why Y-Mail

Most mail clients make you trade these things off. Y-Mail answers them differently:

| Concern | The usual trade-off | Y-Mail |
|---|---|---|
| Where your mail lives | Many clients sync through a third-party cloud service; another device means signing into that service | Mail comes straight from your own provider to your machine, with no Y-Mail cloud in between; secrets only ever go to the system keychain, no account to create, no telemetry |
| What it costs | Many clients are subscription-based, or cap features and accounts in the free tier | MIT licensed; features are not put behind a paywall |
| Chinese mailboxes | App-password quirks and folder oddities at 163 / QQ / WeCom are often basic or need extra setup | 163 / QQ / WeCom use app passwords, Gmail / Outlook use OAuth2 — one UI, one inbox |
| Networks | Many clients offer only a single global proxy switch | Proxies are per account: account-level > global custom > follow system > direct, and an AI provider can point at its own proxy too |
| Reading safely | Many clients load remote images by default, or route them through a vendor proxy; body links jump straight out | HTML allowlist sanitization + sandboxed rendering, remote images blocked until you allow one message, body links handed to your system browser |
| Searching Chinese | Limited by tokenization or whole-word matching, so results come up short | Local FTS5 index with substring matching for Chinese, plus `from:` / `has:attachment` / `is:unread` / `before:` |
| Auto-classification | Often one fixed rule set, where multiple dimensions overwrite each other | Label groups: one group per judgement dimension, and a message gets one result in every enabled group without overwriting |
| Using AI | Many clients switch it on by default or push you hard to enable it, message content goes straight to the cloud, and which model is used is unclear | Off by default; every outbound call first names the target domain / model / whether it is local, and only sends once you confirm — with one-click disable and cache clearing |
| Letting an AI assistant read mail | Either not possible, or the permission, audit and write boundaries are unclear | MCP speaks local stdin/stdout only, listens on no port and is read-only by default; message content is marked untrusted; the only write tool creates a draft and is disabled by default, no send tools exist, and every call is audited locally |
| Updating | Download and overwrite manually, or rely on the vendor's update channel | Signed in-app updates: check → download and install in place → restart into the new build, verified against a public key baked into the app |

> This table describes differences in design direction — it is not a claim that others cannot do these things, nor that Y-Mail has finished everything. What has not been verified yet is listed in the [security audit](docs/security-audit.md) and the [manual acceptance checklist](docs/manual-acceptance-checklist.md).

## Features

| Area | What you get |
|---|---|
| **Accounts & sync** | Multiple accounts side by side — Chinese providers sign in with an app password (授权码), Gmail / Outlook use OAuth2 (tokens go straight into the OS credential vault, and plaintext auth is never a fallback) · Layered proxies: per-account > global custom > follow system > direct, configurable per account · Folder mapping, snapshot + background backfill + on-demand deep fetch, incremental sync, IMAP IDLE push (polling where unsupported), resumable fetching, automatic rebuild when UIDVALIDITY changes, backoff retries; one unreachable account never blocks the others |
| **Unified inbox** | Merged across accounts, account color tags, combined unread count, account / folder tree, virtualized scrolling and paging · Flat by default, switchable to a “group by conversation” view · Per-message red flag / starred, with a dedicated “Starred” view |
| **Reading** | Bodies lazy-loaded and cached locally · HTML allowlist sanitization + sandboxed rendering · Remote images blocked by default and loaded only when allowed for that message · Inline images (`cid:`) rendered safely · Links in the body open in your default browser · Attachments downloaded on demand with sanitized filenames · Draggable divider between body and attachments |
| **Search** | SQLite FTS5 full-text search with substring matching for Chinese · Supports `from:` / `has:attachment` / `is:unread` / `before:` · Fetches a batch of history from the network on demand when local results don’t fill a page |
| **Compose / reply / forward** | Rich-text editor (bold, color, font size, alignment, indent, line spacing, lists, tables, images, links, plus a format painter and clear-formatting) · Drafts, attachments, per-account signatures · The outbox claims each message atomically before sending so nothing is delivered twice, retries on failure, and best-effort appends to the Sent folder |
| **Contacts** | A local contacts page populated automatically from the people you mail, with no network access and no CardDAV / LDAP · “Write email” on a contact opens the composer with the recipient already filled in |
| **AI & translation** | Off by default · Works with OpenAI-compatible relays / local Ollama / DeepL, with keys going straight into the OS credential vault · Translation in **side-by-side / inline / direct** modes, all three sharing one paragraph-aligned translation so switching modes costs no extra model calls · Also summarization, polishing and AI drafting, with four levels of reasoning effort and automatic fallback when the endpoint doesn’t support them · Every outbound call shows a dialog naming the target domain / model / whether it’s local, and only sends once you confirm; settings offers one-click “disable AI” and “clear cache” |
| **MCP integration** | Off by default and read-only by default, over local stdin/stdout only — it listens on no port · With the master switch on, settings generates ready-to-paste config for Codex / Claude Desktop / Cursor (`command` pointing at `ymail-mcp.exe` in the install directory, `env.YMAIL_DATA_DIR` at the app data directory) · Read-only tools `list_accounts` / `list_folders` / `search_messages` / `get_message` / `get_thread`, plus one write tool `create_draft` (off by default; it can only create drafts, never send) · Every call is recorded in a local audit log (tool name / account scope / argument hash / status, never message bodies); “disable MCP” takes effect immediately |
| **Desktop integration** | Lives in the system tray — closing the window tucks it away and new mail raises a system notification · Single instance: launching again just brings the existing window forward, so two instances never fight over the same database · Launch at startup drops silently into the tray and keeps fetching mail in the background; the switch reflects real system state · On first launch a wizard asks where to keep mail data — the default location or a folder you pick — and it can be changed later in settings; changing it restarts the app and optionally cleans up the old directory (the settings file is kept) |
| **Appearance** | Light / dark / follow system, applied across the whole app |
| **About & updates** | **Settings → About** shows the current version, read from the app itself rather than hard-coded · “Check for update” reads the release manifest published with every release and answers with “already up to date”, the new version plus its release notes, or a plain error · “Download and install” runs in place with a progress bar: the package is verified against the public key baked into the app before it is applied, and the app restarts into the new build · One-click shortcuts to the project page and the release page |

## Installation

Grab the latest version from [**GitHub Releases**](https://github.com/yueTc/Y-Mail/releases/latest):

| Platform | Installer |
|---|---|
| **Windows 10 / 11 (x64)** | [`Y-Mail_0.4.14_x64_en-US.msi`](https://github.com/yueTc/Y-Mail/releases/download/v0.4.14/Y-Mail_0.4.14_x64_en-US.msi) (MSI, recommended, ~14 MB)<br/>[`Y-Mail_0.4.14_x64-setup.exe`](https://github.com/yueTc/Y-Mail/releases/download/v0.4.14/Y-Mail_0.4.14_x64-setup.exe) (NSIS, ~10 MB) |
| **Linux (x64)** | [`Y-Mail_0.4.14_amd64.AppImage`](https://github.com/yueTc/Y-Mail/releases/download/v0.4.14/Y-Mail_0.4.14_amd64.AppImage) (AppImage, ~92 MB)<br/>[`Y-Mail_0.4.14_amd64.deb`](https://github.com/yueTc/Y-Mail/releases/download/v0.4.14/Y-Mail_0.4.14_amd64.deb) (Debian / Ubuntu package, ~19 MB) |

Windows x64 and Linux x64 installers are published. On Linux, run `chmod +x Y-Mail_0.4.14_amd64.AppImage` and launch it directly, or install the Debian package with `sudo apt install ./Y-Mail_0.4.14_amd64.deb`. See [Linux build prerequisites](#linux-build-prerequisites) for runtime requirements and source builds.

### Requirements

- Windows 10 / 11 (x64) or Linux (x64, X11 / Wayland)
- Windows: the WebView2 runtime; Linux: WebKitGTK 4.1 and a working Secret Service provider (see below)
- Windows builds: MSVC build tools (the `x86_64-pc-windows-msvc` target)
- Building from source additionally needs: Node.js 24+ and npm 11+, plus Rust stable (`rust-toolchain.toml` pins the channel and components, and `rustup` installs them on demand)

### Build from source

```powershell
npm ci                      # install frontend dependencies
npm run build               # type-check and build the frontend
npm run tauri build         # bundle (MSI / NSIS; generates the MCP sidecar for you)
npm run tauri dev           # or: run the desktop app in development mode
```

> `npm run tauri build` also produces the updater artifacts, so it expects the Tauri signing key in `TAURI_SIGNING_PRIVATE_KEY`. Without it the build stops with “A public key has been found, but no private key”. For a local build you do not intend to publish, add `--no-sign` to skip signing.

### Linux build prerequisites

GitHub Releases provides Linux x64 `.deb` and `.AppImage` packages. The release workflow builds them on Ubuntu 24.04 and checks installation and launch in a headless X11 environment. rpm packages are not provided.

On Ubuntu or Debian, install the build tools and system libraries first.

```bash
sudo apt update
sudo apt install -y build-essential pkg-config libclang-dev \
  libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev librsvg2-dev \
  libayatana-appindicator3-dev libxdo-dev libssl-dev \
  libdbus-1-dev libxcb1-dev
```

Screen capture also requires the PipeWire development files. Ubuntu 22.04 ships 0.3.48, which fails to compile `libspa`.
If your package repository offers 1.0.5 or later, run both commands below. Otherwise, build and install a newer PipeWire from source and run only the second command to check the version.

```bash
sudo apt install -y libpipewire-0.3-dev
pkg-config --modversion libpipewire-0.3
```

- `mise run setup` needs `pkg-config` and `libdbus-1-dev` to build the sidecar with system keychain support.
- When building the screen capture dependencies, `bindgen` uses `libclang` to read the headers. If you see `Unable to find libclang`, check that `libclang-dev` is installed.

At least one Secret Service provider must be running:

- GNOME: `gnome-keyring` (the Ubuntu default)
- KDE Plasma: KWallet
- Other desktops: KeePassXC with Secret Service integration, and similar

Run `busctl --user list | grep org.freedesktop.secrets` to check. Without a provider, saving credentials fails with a clear “credential store operation failed” error; it does not fall back to plaintext or an in-memory fake vault. On Linux, credentials passed between the app and the Secret Service are encrypted in transit with `crypto-rust`; Windows still uses Credential Manager.

Build with mise:

```bash
mise install
mise run setup     # npm ci + debug MCP sidecar
mise run check     # formatting, lint, Rust tests, frontend build and tests
mise run build     # produces target/release/ymail, no installer
```

Verified build combinations (2026-12-29):

| System | Desktop | PipeWire | Toolchain | Result |
|---|---|---|---|---|
| Ubuntu 22.04 x86_64 | X11 + Openbox | 1.0.5 | Node 24 / Rust stable | `mise run setup`, `check`, `build`, and desktop launch pass |
| Arch Linux x86_64 | X11 (Xvfb + Openbox) | 1.6.12 | Node 24 / Rust 1.101.0 | `mise run setup`, `check`, `build`, and desktop launch pass |

## Getting started

1. The first launch shows a wizard asking where to keep your mail data: use the default location, or pick a folder yourself (a restart applies it).
2. Go to **Settings → Accounts** and add an account. For Chinese providers, enter the address and an app password (generate one in the provider’s web mail first); Gmail / Outlook use one-click OAuth2. Hit “connection self-check” and only save once it passes.
3. Open the sync panel and sync once, then watch mail land in the unified inbox.
4. For Gmail / Outlook over OAuth2, register a desktop app with the provider and add the local loopback redirect URI; built-in client IDs work out of the box, or bring your own. See [section 4 of the user guide](docs/user-guide.md).
5. Accounts that need a proxy are configured individually under **Settings → Proxy**.

## Privacy

- Secrets go only to the system keychain (Windows Credential Manager / Linux Secret Service); no plaintext in the database, logs or error reports.
- Syncing, searching, reading and attachments all happen locally; the app has no telemetry and reports nothing.
- Remote images in HTML mail are blocked by default and loaded only when allowed for that message.
- AI / translation are off by default and authorized per use; model output is rendered as plain text only.
- AI and MCP calls leave a local audit trail that never includes message bodies.

## Documentation

> The documents below are currently written in Chinese only.

| Document | Contents |
|---|---|
| [User Guide](docs/user-guide.md) | Installation, first-time setup, accounts and proxies, OAuth2, AI, MCP, troubleshooting |
| [Security Audit Report](docs/security-audit.md) | Point-by-point conclusions, evidence and unverified areas for each security rule |
| [Manual Acceptance Checklist](docs/manual-acceptance-checklist.md) | Real mailboxes / real AI / tray / installer scenarios that automation can’t cover |
| [Release Checklist and Rollback Plan](docs/release-checklist.md) | Version numbers, artifact list, database backup and upgrade, uninstall and rollback |
| Design specs (`docs/superpowers/specs/`) | The unified inbox master spec (v1.2), plus sub-specs for UI polish, folders and flags, contacts, launch at startup, renaming, data-directory cleanup, and the About page with signed updates |

## Architecture

**One Rust engine, one desktop shell, one frontend.** Dependencies run one way and never form a cycle: `mail-domain` ← everything else; `mail-store` ← `mail-core`; the protocol layer ← `mail-core`; `mail-core` ← `src-tauri` ← frontend.

```mermaid
flowchart TD
    UI["React 19 / TS frontend"] -->|"Tauri IPC"| HOST["src-tauri · desktop shell<br/>windows, lifecycle, command forwarding"]
    HOST --> CORE["mail-core · engine facade<br/>the only public interface"]
    MCP["mail-mcp · MCP stdio server"] --> CORE
    CORE --> PROTO["Protocol layer<br/>mail-imap · mail-smtp · mail-oauth"]
    CORE --> MIME["mail-mime · message parsing and HTML allowlist sanitization"]
    CORE --> AI["mail-ai · AI and translation sidecar"]
    CORE --> STORE["mail-store · SQLite connection and migrations<br/>sole writer to the database"]
    PROTO --> NET["mail-net · connections, proxy routing and TLS wrapping"]
    AI --> NET
    NET --> DOMAIN["mail-domain · pure types and domain models"]
    MIME --> DOMAIN
    STORE --> DOMAIN
```

- **`mail-core` is the only facade:** the frontend and `src-tauri` reach the engine exclusively through it, and the protocol, storage and AI layers stay unaware of one another.
- **`mail-store` is the only writer:** no other crate writes SQLite directly, so there is never more than one writer.
- **`mail-domain` sits at the bottom:** pure types and domain models, depending on no other crate.

| Layer | Stack | Directory |
|---|---|---|
| Desktop shell | Tauri 2 (Rust); windows, lifecycle, command forwarding | [`src-tauri/`](src-tauri) |
| Frontend | React 19 + TypeScript + Vite | [`src/`](src) |
| Engine facade | Rust; the only public interface | [`crates/mail-core/`](crates/mail-core) |
| Protocols & storage | IMAP / SMTP / OAuth2, SQLite (FTS5) + MIME sanitization, AI sidecar off by default | [`crates/`](crates) |
| MCP server | stdio server, executable entry point `ymail-mcp` | [`crates/mail-mcp/`](crates/mail-mcp) |
| In-repo scripts | Icon generation, MCP sidecar generation, and more | [`scripts/`](scripts) |

<details>
<summary><b>Directory layout</b></summary>

```
crates/
  mail-domain/   Pure types and domain models (bottom layer, depends on no other crate)
  mail-net/      Connections, proxy routing and TLS wrapping shared by IMAP / SMTP
  mail-store/    SQLite connection and migrations; the sole writer
  mail-mime/     Message parsing and HTML allowlist sanitization
  mail-imap/     IMAP client (including connection self-check)
  mail-smtp/     SMTP client
  mail-oauth/    OAuth2 / XOAUTH2
  mail-ai/       AI and translation sidecar (off by default)
  mail-core/     Engine facade, the only public interface
  mail-mcp/      MCP stdio server (executable entry point ymail-mcp)
src-tauri/       Desktop shell: windows, lifecycle, command forwarding
src/             React/TS frontend
scripts/         In-repo helper scripts (icon generation, MCP sidecar, and more)
docs/            User guide, security audit, manual acceptance, release and rollback, design specs
```

</details>

## Development

### Common commands

```powershell
npm ci                      # install frontend dependencies
npm run build               # type-check and build the frontend
npm run tauri dev           # run the desktop app in development mode
npm run tauri build         # bundle (MSI / NSIS; generates the MCP sidecar for you)
npm run build:mcp-sidecar   # generate the MCP sidecar on its own
npm test                    # frontend tests

cargo fmt --all --check                                 # formatting check
cargo clippy --workspace --all-targets -- -D warnings   # lints (warnings are errors)
cargo test --workspace                                  # all Rust tests (including Wave 9 end-to-end acceptance)
```

Before opening a PR, make sure `npm run build`, `npm test`, `cargo fmt --all --check`, `cargo clippy --workspace --all-targets -- -D warnings` and `cargo test --workspace` all pass — that is exactly what CI runs (see [`.github/workflows/ci.yml`](.github/workflows/ci.yml)).

## Contributing

Issues and pull requests are welcome.

- **Bug reports / feature requests** — [GitHub Issues](https://github.com/yueTc/Y-Mail/issues)
- **Pull requests** — branch off `main` and target `main`
- For security reports, please read the conclusions and unverified areas already listed in the [security audit report](docs/security-audit.md) first, to avoid duplicates

Join the [LinuxDO](https://linux.do/) community to share tips on using AI tools and prompts.

## License

Distributed under the [MIT License](LICENSE). Copyright (c) 2026 yueTc.

---

<div align="center">

**If Y-Mail makes handling your mail a little easier, a star goes a long way ⭐**

Made by [yueTc](https://github.com/yueTc)

</div>
