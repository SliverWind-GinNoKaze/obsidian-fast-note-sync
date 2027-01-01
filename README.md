[简体中文](docs/README.zh-CN.md) / [English](README.md) / [日本語](docs/README.ja.md) / [한국어](docs/README.ko.md) / [繁體中文](docs/README.zh-TW.md)

<h1 align="center">Fast Note Sync Altered (v4.0.0 · next development build)</h1>

<p align="center">
  <strong>Fast, quiet, and reliable multi-device sync for Obsidian — built for daily writing on desktop, tablet, and mobile.</strong>
</p>

<p align="center">
  <a href="https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases"><img src="https://img.shields.io/github/release/SliverWind-GinNoKaze/obsidian-fast-note-sync?style=flat-square" alt="release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/SliverWind-GinNoKaze/obsidian-fast-note-sync?style=flat-square" alt="license"></a>
  <a href="https://github.com/SliverWind-GinNoKaze/fast-note-sync-service/releases"><img src="https://img.shields.io/badge/Companion_Server-v3.10.256-16a34a?style=flat-square" alt="Server v3.10.256"></a>
  <img src="https://img.shields.io/badge/Obsidian-%E2%89%A51.8.7-7c3aed?style=flat-square" alt="Obsidian >= 1.8.7">
</p>

<p align="center">
  Companion server: <a href="https://github.com/SliverWind-GinNoKaze/fast-note-sync-service">Fast Note Sync Service (Altered v3.10.302)</a> · Derived from Fast Note Sync by <a href="https://github.com/haierkeys">haierkeys</a>
</p>

> **Stability Milestone (`v3.3.300` + Server `v3.10.300`)**
>
> `3.3.300` (client) and `3.10.300` (server) mark a thoroughly verified **stability milestone** with **no known obvious bugs**, validated across full unit test suites, Go `-race` concurrency runs, cross-end Protobuf protocol tests, multi-peer chaos & journal-recovery drills, and live browser WebGUI verification.

> **Getting Started & Switching Between Versions**
> - **New users**: Deploy the companion fork server ([`SliverWind-GinNoKaze/fast-note-sync-service`](https://github.com/SliverWind-GinNoKaze/fast-note-sync-service) `v3.10.300`) and install this plugin to get the full vNext conditional sync experience out of the box.
> - **Existing Fast Note Sync users**: Upgrade your backend server to `v3.10.256` to unlock vNext conditional commits, resource-head checks, single-file push, and independent setting history (the Setup Wizard automatically detects older servers and guides you through upgrading, or lets you continue in compatibility mode).
> - **Two-way transition friendly**: If the original author resumes updates and you prefer the upstream release, you can switch in either direction — upgrading or rolling back keeps your vault, database, and storage layout intact.
> - **Open to contributions**: Issues and pull requests are welcome on GitHub. Built-in update sources support both this Altered repo and upstream.

<div align="center">
  <img src="/docs/images/demo.gif" alt="Fast Note Sync Preview" width="800" />
</div>

---

## Why Altered?

Fast Note Sync Altered focuses on four everyday goals: **fast startup, smooth typing, zero lost edits, and actionable recovery**.

- **Instant Warm Startups**: SmartSync tracks only changed files and `.obsidian` configs. On a real 1.9 GB vault with 536 config files, startup config scanning dropped from `1,250 ms` to **`5 ms`** on desktop (and from `5.7 s` to **`0.7 s`** under mobile throttling).
- **vNext Conditional Sync & Zero Silent Overwrites**: Paired with Server `v3.10.x`, writes across notes, settings, attachments, and folders use authoritative server revisions, conditional commits, idempotent operation receipts, durable journal replay with safe wiped-journal inventory fallback, and structured conflict snapshots. Choose automatic 3-way merge (`ignoreTimeMerge` / `newTimeMerge`) or resolve conflicts visually with native Markdown rendering, code editor views, structured config merge (*Merge all* / *Selective merge*), and find-in-diff navigation.
- **Sync Log Recovery, Solutions & Attachment Check**: Review failures and warnings directly in the sync log with contextual **Solutions** — verify local attachments against backups, retry deletions, trigger targeted quick syncs, and batch-resolve matching write errors once a subsequent write succeeds.
- **Single-File Transfers & Setting History**: Push or pull a single file directly from its file menu or the File History file manager (including eligible files without prior history). Compare and roll back both **note history** and **`.obsidian` setting history** (backed by independent server retention controls and UTF-8/UTF-16 non-ASCII config hash compatibility).
- **Clear Connection Indicators & Mobile-First UX**: Post-sync status settles to an accented connectivity icon after 5 seconds and switches clearly when offline or warning/error states need attention. Mobile builds feature a native Android 1.16 header icon, circular sync progress ring, tap-to-dismiss notices, responsive settings bar, customizable floating quick-action ball, one-way push/pull mirror, and a step-by-step Setup Wizard.
- **Quiet Background Maintenance**: Background audits wait 30 seconds after startup and yield while you type. Corrupted local cache shards repair quietly in the background without alarming popups.

---

## Quick Start

1. **Install the plugin**: Download `main.js`, `styles.css`, and `manifest.json` from the [Releases page](https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases) into `.obsidian/plugins/fast-note-sync-rev/`, then enable **Fast Note Sync Altered** in Obsidian **Settings → Community Plugins**.
2. **Connect to your server**: Open the built-in Setup Wizard, paste the API config from your server WebGUI (or enter the server URL and token manually), and choose your vault. If your server is running an older version, the wizard will offer to guide you through upgrading to `v3.10.256` or continue in compatibility mode.

---

## What's New in `3.3.300` (Stability Milestone)

- **Thoroughly verified milestone**: End-to-end verification completed alongside **Fast Note Sync Service `v3.10.300`** across unit tests, Go race detector, cross-end Protobuf tests, multi-peer chaos drills, durable journal survival & wiped-journal inventory fallback live-sync tests, and live browser WebGUI checks — **no known obvious bugs**.
- **vNext conditional sync & recovery**: Authoritative revision tracking, conditional commits across notes/settings/attachments/folders, idempotent operation receipts, and automatic archival of divergent cloud versions before conditional uploads.
- **Sync log solutions & attachment check**: Contextual recovery actions inside the sync log, attachment integrity & backup checks, deletion retry, quick-sync recovery, and batch resolution of related errors after matching writes succeed.
- **Single-file push & pull**: Trigger targeted single-file transfers from the file menu or file manager, including eligible files without existing history (single-file push pairs with `v3.10.x` resource heads & conditional commits).
- **Connection & mobile status indicators**: Accent WiFi connectivity indicator 5 seconds after sync success, explicit offline/warning/error states, mobile top-bar progress ring, tap-to-dismiss notices, and aligned compact log layouts.
- **Setting & note history**: Full diff/preview/sort/restore workflows for both notes and `.obsidian` configs, paired with `v3.10.256` independent setting history retention and non-ASCII UTF-8/UTF-16 config hash compatibility.

<details>
<summary><strong>Previous 3.3.x release highlights (3.3.3 – 3.3.9)</strong></summary>

### 3.3.9
- **Resolve sync issues** from the log: review attachment backups, retry deletions, run quick sync, and batch-resolve matching write errors on subsequent success.
- **Single-file push/pull** from file menus or the file manager, including eligible files without history (push requires server resource-version & conditional-commit support).
- **Connection & mobile status**: 5-second post-success connectivity indicator, mobile progress ring, warning/error indicators, and tap-to-dismiss mobile notices.
- **Compact logs**: Aligned timeline markers, timestamps, wrapped paths, and messages.

### 3.3.8
- **Sync log fidelity & status**: Full line wrapping for first-line log details, *Only failed* includes unresolved conflicts, *Show non-success only* filter, distinct warning vs. failure summary capsules, and status-bar alert icons.
- **Config conflict & data safety**: Hardened config conflict snapshots, revision rechecks, and rollback; isolated external document paths; prevented non-empty unreadable files from syncing as empty edits; corrected applied-remote-delete logging.
- **Setup wizard & layout**: Fixed step 3 → step 6 skip, made backup confirmation explicit on the disabled Next button, and widened floating-panel labels.

### 3.3.6
- **Sync log workflow**: Per-category failure capsules jumping straight into filtered logs with a sticky filter return bar restoring filters, search, page, and scroll position.
- **Conflict resolution & config merge**: Structured config merge tools (*Merge all* / *Selective merge*), *Future exclude* shortcut, and unified find bar.
- **File history file manager**: Segmented *List / File Manager* toggle with keyboard navigation and right-aligned timestamps.
- **Mobile UI/UX polish & attachment sampling**: Card layout for Share Manager, landscape-compact conflict modals, unified mobile touch targets, and improved streamed attachment range sampling.

### 3.3.5
- **Mobile layout & floating progress**: Narrow-screen rework across recycle bin, conflicts, history, About, and dashboard; 18px floating-ball progress ring with `wifi-sync` settled icon; Android 1.16 native header bar icon via `view.addAction()`.
- **Sync menu & dashboard**: Grouped advanced modes under *More sync options* and replaced menu *Sync Log* with *File History*.

### 3.3.4
- **History view upgrades**: Sortable version tables, inline Markdown/code preview, direct compare/restore from detail view, and back navigation.
- **Manual update check in About**: Query release sources on demand, verify installed files (`main.js`, `manifest.json`, `styles.css`), and validate release asset completeness before reinstalling.

### 3.3.3
- **Smarter conflict comparison**: In-diff text search, section comparison, and non-destructive merge drafts (*Merge selection* / *Merge all* / *Selective merge*).
- **History restore fixes, command palette pause/resume, and optional local diagnostic log files**.

</details>

---

## Local Sync Logs

In the plugin's **Debug** settings, turn on **Save sync logs to a file** to record new sync events. **Open log** reads both files on desktop and mobile, even after recording is turned off. The plugin keeps `sync.log` and one previous file, `sync.log.1`, in its own directory, up to 1 MiB each. Both are excluded from configuration sync. Credentials are redacted, but relative file paths, device names, and error messages can still be sensitive — review before sharing. Clearing the sync log removes both files.

---

## Optional display settings update

**Choose Keep current settings if you may return to an older version.** Closing the prompt also keeps your settings. Sync continues either way. The choice applies only to this device, vault and version.

The prompt appears only for missing or extra status bar or floating button options. With your approval, the plugin backs up affected display options on the device before adding defaults and removing unused switches. Older versions may not restore these preferences automatically. Notes, attachments, credentials and server data stay unchanged.

## Upgrading from `2.4.0`, `3.0.255`, or `3.2.x`

- **Your settings carry over automatically**: Server URL, token, vault name, and exclusion rules migrate into `fns-sync-rules.json` on startup without wiping your config or re-opening the wizard.
- **Compatible with older `3.7.x` / `3.9.x` servers**: If you upgrade the plugin first, it automatically negotiates capabilities and falls back to the classic/hybrid protocol until you upgrade the server to `v3.10.256`.
- **Upgrading directly from upstream `2.4.0`**: Because Altered uses plugin ID `fast-note-sync-rev` (instead of `fast-note-sync`), simply re-enable **Fast Note Sync Altered** in Community Plugins after updating files and re-bind any custom hotkeys.

---

## Documentation & Reports

- 📐 **[Mechanism Design Report](docs/MECHANISM_DESIGN.md)** — Plain-language walkthrough of SmartSync, `changeSequence`, 64-bucket self-healing, and conflict protection.
- 📊 **[Public Test Report](docs/PUBLIC_TEST_REPORT.md)** — Real-world 1.9 GB vault benchmarks, mobile memory/CPU throttling results, crash recovery, and 15-scenario combinatorial test matrix.
- 🧭 **[Roadmap: Test Background & Next Direction](docs/ROADMAP.md)** — Why cross-module testing led to protocol-level correlation and server-side authority (Chinese).
- 🗺️ **[Architecture Diagram (Excalidraw)](docs/architecture/fns-sync-architecture.excalidraw)** — Open directly in [excalidraw.com](https://excalidraw.com) or the Obsidian Excalidraw plugin.

---

## License, Attribution & Support

This project is a derivative work of Fast Note Sync by [haierkeys](https://github.com/haierkeys) under the **Apache-2.0 License**. Because the original project has been updated infrequently, this Altered fork was created to keep improving daily usability. Every change is personally evaluated by the maintainer, both the plugin and backend service have gone through multiple rounds of real-vault and edge-case testing, and all test reports, mechanism design notes, and architecture diagrams are published openly in this repository.

### Altered Fork Maintainer (`SliverWind-GinNoKaze`)
- **Maintainer Profile**: [SliverWind-GinNoKaze](https://github.com/SliverWind-GinNoKaze)
- **Repository & Contributions**: [SliverWind-GinNoKaze/obsidian-fast-note-sync](https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync) · [Issues & PRs Welcome](https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/issues)

### Original Author (`haierkeys`)
Thank you to [haierkeys](https://github.com/haierkeys) for creating the original Fast Note Sync project.

| Ko-fi *(International)* | | WeChat Pay *(Mainland China)* |
| :--- | :---: | :--- |
| [<img src="/docs/images/kofi.png" alt="Ko-fi" height="150">](https://ko-fi.com/haierkeys) | or | <img src="/docs/images/wxds.png" alt="WeChat Pay" height="150"> |

- Original Supporter List: [Support.en.md](https://github.com/haierkeys/fast-note-sync-service/blob/master/docs/Support.en.md)
