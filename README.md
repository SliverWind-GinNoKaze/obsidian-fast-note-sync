[简体中文](docs/README.zh-CN.md) / [English](README.md) / [日本語](docs/README.ja.md) / [한국어](docs/README.ko.md) / [繁體中文](docs/README.zh-TW.md)

<h1 align="center">Fast Note Sync Altered (v3.2.18)</h1>

<p align="center">
  <strong>Fast, quiet, and reliable multi-device sync for Obsidian — built for daily writing on desktop, tablet, and mobile.</strong>
</p>

<p align="center">
  <a href="https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases"><img src="https://img.shields.io/github/release/SliverWind-GinNoKaze/obsidian-fast-note-sync?style=flat-square" alt="release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/SliverWind-GinNoKaze/obsidian-fast-note-sync?style=flat-square" alt="license"></a>
  <img src="https://img.shields.io/badge/Companion_Server-v3.9.0-16a34a?style=flat-square" alt="Server v3.9.0">
</p>

<p align="center">
  Companion server: <a href="https://github.com/SliverWind-GinNoKaze/fast-note-sync-service">Fast Note Sync Service (Altered v3.9.0)</a> · Derived from Fast Note Sync by <a href="https://github.com/haierkeys">haierkeys</a>
</p>

> **Getting Started & Switching Between Versions**
> - **New users**: Deploy the companion fork server ([`SliverWind-GinNoKaze/fast-note-sync-service`](https://github.com/SliverWind-GinNoKaze/fast-note-sync-service)) and use this plugin directly out of the box.
> - **Existing Fast Note Sync users**: Upgrade your backend server to `v3.9.0` to unlock all speed and reliability features (the Setup Wizard will detect older servers and guide you through upgrading).
> - **Two-way transition friendly**: If the original author resumes updates and you prefer the upstream release, you can switch in either direction — upgrading or rolling back keeps your vault, database, and storage layout intact.
> - **Open to contributions**: Issues and pull requests are welcome on GitHub. Built-in update sources include both this Altered repo and upstream.

<div align="center">
  <img src="/docs/images/demo.gif" alt="Fast Note Sync Preview" width="800" />
</div>

---

## Why Altered?

Fast Note Sync Altered focuses on four everyday goals: **fast startup, smooth typing, zero lost edits, and isolated error recovery**.

- **Instant Warm Startups**: SmartSync tracks only changed files and `.obsidian` configs. On a real 1.9 GB vault with 536 config files, startup config scanning dropped from `1,250 ms` to **`5 ms`** on desktop (and from `5.7 s` to **`0.7 s`** under mobile throttling).
- **Stay Out of Your Way**: Background checks wait 30 seconds after startup and pause automatically while you type. If a local cache shard is ever corrupted, it repairs just that shard quietly in the background.
- **No Silent Overwrites**: Before writing a remote note, attachment, or config, the plugin verifies local changes first. Choose automatic 3-way merge (`ignoreTimeMerge` / `newTimeMerge`) or resolve conflicts visually with native Markdown rendering, a code editor view, and automatic jump-to-diff line.
- **Built for Mobile & Tablet Too**: Responsive settings bar, customizable floating quick-action ball, one-way push/pull mirror, file & config history compare/rollback, and a step-by-step setup wizard that automatically detects older servers and guides you through upgrading.

---

## Documentation & Reports

- 📐 **[Mechanism Design Report](docs/MECHANISM_DESIGN.md)** — Plain-language walkthrough of SmartSync, `changeSequence`, 64-bucket self-healing, and conflict protection.
- 📊 **[Public Test Report](docs/PUBLIC_TEST_REPORT.md)** — Real-world 1.9 GB vault benchmarks, mobile memory/CPU throttling results, crash recovery, and 15-scenario combinatorial test matrix.
- 🧭 **[Roadmap: Test Background & Next Direction](docs/ROADMAP.md)** — Why recent cross-module testing points toward protocol-level correlation and server-side simplification (Chinese).
- 🗺️ **[Architecture Diagram (Excalidraw)](docs/architecture/fns-sync-architecture.excalidraw)** — Open directly in [excalidraw.com](https://excalidraw.com) or the Obsidian Excalidraw plugin.

---

## Quick Start

1. **Install the plugin**: Download `main.js`, `styles.css`, and `manifest.json` from the [Releases page](https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases) into `.obsidian/plugins/fast-note-sync-rev/`, then enable **Fast Note Sync Altered** in Obsidian Settings → Community Plugins.
2. **Connect to your server**: Open the built-in Setup Wizard, enter your server URL and device token, and pick your vault. If your server is running an older version, the wizard will prompt you to upgrade to `v3.9.0` (or let you continue in compatibility mode).

---

## What's new in 3.3.9

- **Resolve sync issues** from the log. Review attachment backups, retry a deletion, or run a quick sync. Matching successful writes can resolve multiple related errors.
- **Push or pull a single file** from its menu or the file manager, including eligible files without history. Push requires server support for resource versions and conditional commits.
- **Connection and mobile status** show connectivity five seconds after success, a progress ring during mobile sync, and warnings or errors when attention is needed. Tap mobile notices to dismiss them.
- **Compact logs** align timeline markers with timestamps and keep wrapped paths and messages in the same column.

## What's new in 3.3.8

- **Sync log fidelity & status**: First-line log details now wrap in full instead of ellipsis truncation, with the time and action icon aligned to the first line; *Only failed* now includes unresolved conflicts; *Show abnormal only* is renamed *Show non-success only*; sync summary capsules distinguish failures from warnings, with per-category warning badges and an explicit warning status for conflicts, rate limits, and timeout/partial conditions; abnormal status-bar states now show an alert icon.
- **Config conflict & data safety**: Hardened configuration conflict snapshots, revision rechecks, and rollback; isolated external document paths; prevented non-empty unreadable files from syncing as empty edits; corrected applied-remote-delete logging and conflict/recovery states; expanded version comparison in conflict and history views.
- **Setup wizard & layout**: Fixed the wizard skipping from step 3 to step 6 and made the backup-confirmation warning explicit on the disabled Next button; widened floating-panel setting labels so Chinese labels stay on one line.
- **Tests & stability**: Full local test suite (670 tests) passing.

## What's new in 3.3.6

- **Sync log workflow**: Sync summary cards now show per-category failure capsules and jump straight into filtered logs with a sticky filter return bar below the search box (restoring prior filters, query, page, and scroll position on back); fixed *Only failed* combined with category filters; added contextual error recovery actions and always-visible path jump buttons.
- **Conflict resolution & config merge**: Added structured config merge tools (*Merge all* / *Selective merge*) and a *Future exclude* shortcut directly from conflict views, plus a unified find bar.
- **File history file manager**: Added a segmented *List / File Manager* toggle (with arrow-key navigation) and right-aligned modification timestamps per row.
- **Mobile UI/UX audit & consistency**: Converted Share Manager rows to mobile cards; prevented narrow sync-log titles from collapsing and constrained the mobile filter drawer height; prevented short/landscape squashing in Add Rule modals; added landscape compaction and a two-tier button scale for conflict modals; fixed history table tooltip overflow, file-manager chevron sizing, settings rule textarea clipping, and sync-indicator preview offset; aligned mobile history modal width, button radii, and touch targets.
- **Attachment sampling & reliability**: Improved streamed attachment range sampling and mirror-restore edge cases with regression test coverage.

## What's new in 3.3.5

- **Mobile layout pass**: Recycle bin, conflict list/comparison, history list/detail, About/update panels, dashboard stat cards and action buttons were reworked for narrow screens with consistent rounded corners and touch-friendly controls.
- **History & pagination**: Page number is now an editable number input, pagination buttons are compact, and mobile history comparison uses a native-style circular back button.
- **Floating ball & progress rings**: The active floating ball now shows an 18px progress ring with an accent sheen clipped to the completed arc instead of a spinning icon; its settled logo uses `wifi-sync`; the status bar ring sheen is sped up to 0.36s; the floating popup header now has a title plus icon-only open-dashboard and close buttons.
- **Android 1.16 native header**: The menu-bar status icon now registers through `view.addAction()` / `headerButtons` so it appears in the native Android top bar instead of being hidden with `.view-actions`.
- **Sync menu & dashboard**: Advanced sync modes are grouped under *More sync options* with icons unified with the panel; the menu's *Sync Log* entry is replaced by *File History*; opening the sync dashboard on mobile collapses sidebars and returns to the main view; quick sync now highlights icon + label instead of filling the background.
- **Polish & fixes**: Recycle bin shows the file name and directory path on separate lines; the conflict list remove button has a visible label; the merged tab is renamed to *Resolved preview*; redundant rows in the update-check panel were removed.

## What's new in 3.3.4

- **History view upgrades**: Sort the version table by version, client, device, or time; preview Markdown or code inside history details; jump between detail and table with the back button, and pick a compare target or restore directly from the detail view. The history comparison modal also gets a back arrow to return to the version table.
- **Check for updates in About**: The plugin tab can now query the release source on demand, show the latest version, verify the installed `main.js` / `manifest.json` / `styles.css`, and check that the release assets are complete before reinstalling files.
- **Version info always visible**: The sync menu now always shows plugin and server versions; the debug toggle to hide them has been removed.

## What's new in 3.3.3

- **Smarter conflict comparison**: Find text in either version, compare by section, and build a merge draft with *Merge selection*, *Merge all*, or *Selective merge* (overlapping changes are flagged for review). Nothing is saved until you click Resolve Conflict.
- **History restore fixes**: Note and config history now show the correct before/after text.
- **Command palette**: Pause and resume sync directly from the command palette.
- **Sync log file**: Optional local diagnostic log (see below).

## Local sync logs

In the plugin’s debug settings, turn on **Save sync logs to a file** to record new sync events. **Open log** reads both files on desktop and mobile, even after recording is turned off. The plugin keeps `sync.log` and one previous file, `sync.log.1`, in its own directory, up to 1 MiB each. Both are excluded from configuration sync. Credentials are redacted, but relative file paths, device names and error messages can still be sensitive. Review before sharing. Clearing the sync log removes both files.

## Upgrading from `2.4.0` or `3.0.255`

- **Your settings carry over automatically**: Server URL, token, vault name, and exclusion rules migrate into `fns-sync-rules.json` on startup without wiping your config or re-opening the wizard.
- **Works with older `3.7.x` servers**: If you upgrade the plugin first, it automatically falls back to the classic sync protocol until you upgrade the server to `v3.9.0`.
- **Upgrading directly from upstream `2.4.0`**: Because Altered uses plugin ID `fast-note-sync-rev` (instead of `fast-note-sync`), simply re-enable **Fast Note Sync Altered** in Community Plugins after updating files and re-bind any custom hotkeys.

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
