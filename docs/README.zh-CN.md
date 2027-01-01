[简体中文](README.zh-CN.md) / [English](../README.md) / [日本語](README.ja.md) / [한국어](README.ko.md) / [繁體中文](README.zh-TW.md)

<h1 align="center">Fast Note Sync Altered（v4.0.0 · next 开发版）</h1>

<p align="center">
  <strong>快速、无感、稳妥的 Obsidian 多端实时同步插件——为桌面端、平板和手机的日常写作打磨。</strong>
</p>

<p align="center">
  <a href="https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases"><img src="https://img.shields.io/github/release/SliverWind-GinNoKaze/obsidian-fast-note-sync?style=flat-square" alt="release"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/github/license/SliverWind-GinNoKaze/obsidian-fast-note-sync?style=flat-square" alt="license"></a>
  <a href="https://github.com/SliverWind-GinNoKaze/fast-note-sync-service/releases"><img src="https://img.shields.io/badge/配套服务端-v3.10.256-16a34a?style=flat-square" alt="Server v3.10.256"></a>
  <img src="https://img.shields.io/badge/Obsidian-%E2%89%A51.8.7-7c3aed?style=flat-square" alt="Obsidian >= 1.8.7">
</p>

<p align="center">
  配套服务端：<a href="https://github.com/SliverWind-GinNoKaze/fast-note-sync-service">Fast Note Sync Service（Altered v3.10.302）</a> · 基于 <a href="https://github.com/haierkeys">haierkeys</a> 的 Fast Note Sync 衍生
</p>

> **稳定性里程碑（`v3.3.300` + 服务端 `v3.10.300`）**
>
> `3.3.300`（客户端）与 `3.10.300`（服务端）是经过全面验收的**稳定性里程碑版本**：已完成全量单元测试、Go `-race` 并发竞态检测、跨端 Protobuf 协议联调、多端混沌与日志清空回退演练，以及真实浏览器 WebGUI 实测，**当前无已知明显缺陷**。

> **开始使用与版本过渡说明**
> - **新用户**：直接部署配套的 Altered 服务端（[`SliverWind-GinNoKaze/fast-note-sync-service`](https://github.com/SliverWind-GinNoKaze/fast-note-sync-service) `v3.10.300`）搭配本插件，即可开箱体验完整的 vNext 条件同步能力。
> - **原 Fast Note Sync 老用户**：建议将服务端升级至 `v3.10.256`，以解锁 vNext 条件提交、资源头校验、单文件推送与独立配置历史控制（初始化向导会自动识别旧版服务端并引导升级，也支持暂以兼容模式继续连接）。
> - **双向自由过渡**：不排除原作者后续恢复更新；如果你觉得原作者的版本更适合自己，完全支持平滑过渡——无论是升级还是回退到原作者版本，笔记、数据库与存储目录都保持兼容。
> - **开放社区贡献**：本 GitHub 仓库完全开放他人贡献，欢迎提交 Issue 和 PR；插件内置更新源已同时支持本仓库与原仓库自由切换。

<div align="center">
  <img src="/docs/images/demo.gif" alt="Fast Note Sync 预览" width="800" />
</div>

---

## Altered 版带来了什么

一切改动都围绕普通 Obsidian 用户每天最在乎的四件事：**打开就快、打字不卡、绝不丢字、异常可解**。

- **日常启动快到几乎无感**：SmartSync 只追踪真正改过的文件和 `.obsidian` 配置。在 1.9 GB、含 536 个配置文件的真实大库里，桌面端启动配置扫描从 `1,250 ms` 降到了 **`5 ms`**，低配手机模拟环境从 `5.7 秒` 降到了 **`0.7 秒`**。
- **vNext 条件同步与零静默覆盖**：搭配 `v3.10.x` 服务端后，笔记、配置、附件、目录均采用服务端权威版本号、条件提交、幂等操作回执、持久化变更日志回放（含日志清空自动回退清单同步）与结构化冲突快照。双端离线编辑既支持三路自动合并，也支持可视化冲突处理——Markdown 原生渲染、配置智能合并（「全部合并」/「选择性合并」）、查找定位与自动跳差异行。
- **同步日志恢复、解决方案与附件核对**：日志中的异常与告警直接提供上下文**「解决」**入口——支持核对附件与本地备份、重试删除、发起针对性快速同步；后续匹配写入成功后可自动批量标记同类写入错误为已解决。
- **单文件定向推拉与配置历史**：可从文件菜单或文件历史的文件管理器直接发起单文件推送/拉取（无历史记录的合规文件同样支持）；笔记与 `.obsidian` 配置均支持历史版本排序、预览、对比与回滚，配合服务端独立配置历史保留策略与非 ASCII 字符 UTF-8/UTF-16 哈希兼容。
- **清晰的连接状态与移动端打磨**：同步成功 5 秒后自动回落为强调色连接图标，离线、告警与错误态清晰区分；支持 Android 1.16 原生顶栏图标、移动端圆环同步进度、轻触关闭通知、自适应设置顶栏、可定制悬浮球快捷键、单向推/拉镜像与引导式初始化向导。
- **后台巡检绝不抢前台**：打开 Obsidian 后前 30 秒主动静默让路；只要你在打字或界面忙碌，后台核对立刻暂停；哪怕本地缓存分片意外损坏，也会在空闲时仅拉取该分片静默自愈。

---

## 快速上手

1. **安装插件**：从 [Releases 页面](https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases) 下载 `main.js`、`styles.css`、`manifest.json` 放入 `.obsidian/plugins/fast-note-sync-rev/`，在 Obsidian **设置 → 社区插件** 中启用 **Fast Note Sync Altered**。
2. **连接服务端**：打开内置初始化向导，粘贴服务端 WebGUI 复制的 API 配置（或手动填写地址与设备令牌）并选择远端库。若检测到旧版服务端，向导会自动引导升级到 `v3.10.256`，也可按需先以兼容模式运行。

---

## `3.3.300` 更新亮点（稳定性里程碑）

- **全链路稳定验收**：与 **Fast Note Sync Service `v3.10.300`** 联合完成全量单元测试、Go 竞态检测、跨端 Protobuf 协议测试、多端混沌测试、持久化日志存活与清空回退实测及真实浏览器 WebGUI 验证，**无已知明显 Bug**。
- **vNext 条件同步与断线恢复**：覆盖笔记、配置、附件、目录的条件提交、权威版本校验、操作回执去重，以及条件上传前自动归档云端分叉版本。
- **同步日志「解决」与附件核对**：按错误/告警场景给出针对性处理方案，支持附件与备份完整性核对、删除重试、快速同步与写入成功后的批量消警。
- **单文件定向推拉**：从文件右键菜单或文件管理器单文件推送/拉取，支持无历史版本文件（单文件推送需搭配 `v3.10.x` 服务端资源头查询与条件提交协议）。
- **连接状态与移动端体验**：同步成功 5 秒后展示强调色 WiFi 连接状态，明确区分离线/告警/错误；移动端支持顶栏进度圆环、轻触关闭通知与窄屏对齐日志。
- **配置与笔记历史**：完整支持历史版本排序、代码/Markdown 预览、双向对比与恢复，配合 `v3.10.256` 独立配置历史控制与非 ASCII 配置哈希跨端兼容。

<details>
<summary><strong>过往 3.3.x 版本更新摘要（3.3.3 – 3.3.9）</strong></summary>

### 3.3.9
- **日志「解决」**：根据错误/告警列出可用操作并说明适用场景，支持核对附件与备份、重试删除、快速同步及同类写入错误批量标记已解决。
- **单文件推拉**：支持从文件菜单或文件管理器发起，覆盖无历史版本文件。
- **连接状态与窄屏日志**：同步成功 5 秒后显示强调色 WiFi、离线显示断开图标；移动端支持进度圆环与轻触关闭通知；优化窄屏时间轴与路径换行对齐。

### 3.3.8
- **同步日志与状态展示**：首行日志完整换行展示；「仅看失败」纳入未解决冲突，「仅看非成功」筛选；区分失败与告警胶囊，底部状态栏异常终态显示告警图标。
- **配置冲突与数据安全**：加固配置冲突快照、版本复核与回滚；隔离外部文档路径，防止非空不可读文件被同步为空内容；修正远端已应用删除日志。
- **设置向导与布局**：修复向导跳步问题，明确备份确认提示，加宽悬浮面板标签列。

### 3.3.6
- **同步日志联动**：同步小结按类别展示失败胶囊并跳转筛选，搜索框下方常驻返回筛选栏并恢复原筛选、页码与滚动位置。
- **配置智能合并与文件管理器**：新增配置「全部合并」/「选择性合并」与「后续排除」快捷入口；文件历史新增「列表 / 文件管理器」切换。
- **移动端专项验收与附件采样**：分享管理改为卡片布局，冲突弹窗适配横屏与统一触控尺寸，优化大附件流式范围采样。

### 3.3.5
- **移动端整体适配与圆环进度**：回收站、冲突、历史、关于与同步面板按窄屏重排；悬浮球升级为 18px 进度圆环与 `wifi-sync` 稳态图标；适配 Android 1.16 原生顶栏。
- **菜单整理**：高级同步收纳至「更多同步」子菜单，菜单「同步日志」替换为「文件历史版本」。

### 3.3.4
- **历史版本视图升级**：版本表支持多列排序，详情支持差异/Markdown/代码预览及返回、对比与直接恢复。
- **关于页手动检查更新**：按需查询更新源、校验本地三件套完整性并核验发布附件后重装。

### 3.3.3
- **更强的冲突对比**：支持双侧查找、按段对比与非破坏性合并草稿；修复历史恢复前后文展示；新增命令面板暂停/恢复同步及可选本地诊断日志。

</details>

---

## 本地诊断日志

在插件设置的「调试」中开启 **将同步日志写入文件** 后，新产生的同步事件会保存在插件目录的 `sync.log`。达到 1 MiB 时轮换，保留上一份 `sync.log.1`。两份文件均排除在配置同步之外。点击 **打开日志** 可在桌面端与移动端读取、刷新或复制这两份文件。关闭开关会停止记录，清空同步日志会删除两份文件。

> 日志会自动遮盖凭据，但仍可能包含文件相对路径、设备名和错误详情，分享前请自行检查。

---

## 升级时要不要整理显示设置？

**如果以后可能换回旧版，请选「保留现状」。** 关闭提示也会保留现状，同步照常进行。这个选择只对当前设备、当前笔记库和本次版本生效。

只有状态栏图标或悬浮按钮的选项有变化时，才会询问。选择「我已了解，整理设置」后，插件会先在本机备份涉及的显示选项，再补上缺少的选项，移除新版不再使用的选项。整理不会改动笔记、附件、登录信息或服务器数据。换回旧版时，部分显示设置可能无法自动恢复。

## 从 `2.4.0`、`3.0.255` 或 `3.2.x` 平滑升级

- **原有设置自动继承**：服务器地址、令牌、仓库名和同步排除规则会在启动时自动迁移到 `fns-sync-rules.json`，不会清空你的配置，也不会对已配置好的设备重弹初始化向导。
- **兼容旧版 `3.7.x` / `3.9.x` 服务端**：先升级插件、稍后再升级服务端完全没问题，插件会自动按能力协商降级运行；将服务端升到 `v3.10.256` 后即可解锁全部 vNext 条件同步与提速自愈能力。
- **从原版 `2.4.0` 直接升级**：Altered 的插件 ID 为 `fast-note-sync-rev`（原版为 `fast-note-sync`）。覆盖文件后重启 Obsidian，在社区插件列表中重新打开 **Fast Note Sync Altered** 开关即可；如曾绑过自定义快捷键，重新绑定一次即可。

---

## 详细文档与实测报告

- 📐 **[机制设计报告](MECHANISM_DESIGN.md)** — 用通俗语言讲清 SmartSync、服务端变更序号、64 桶自愈与冲突保护是怎么协同工作的。
- 📊 **[公开测试报告](PUBLIC_TEST_REPORT.md)** — 1.9 GB 真实大库对比数据、2.4 GiB 移动端内存上限压测、断电杀后台测试与 15 组组合矩阵全量实测结果。
- 🧭 **[路线图：测试背景与下一阶段方向](ROADMAP.md)** — 从跨模块测试结论引出协议关联与服务端权威设计的演进脉络。
- 🗺️ **[系统架构图（Excalidraw）](architecture/fns-sync-architecture.excalidraw)** — 可直接拖入 [excalidraw.com](https://excalidraw.com) 或 Obsidian Excalidraw 插件查看。

---

## 开源协议、原作者署名与支持

本项目遵循 **Apache-2.0 开源协议**，基于原作者 [haierkeys](https://github.com/haierkeys) 的 Fast Note Sync 衍生。由于原项目近期不常维护，故发起了这个 Altered 分支：由当前维护者亲自评估并持续优化日常使用体验，配套后端服务与插件均经过多重实机与极端边界测试，测试报告、机制设计说明和修改后的架构图已全部公开在本仓库中。

### Altered 分支维护者（`SliverWind-GinNoKaze`）
- **维护者主页**：[SliverWind-GinNoKaze](https://github.com/SliverWind-GinNoKaze)
- **仓库与贡献**：[SliverWind-GinNoKaze/obsidian-fast-note-sync](https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync) · 欢迎提交 [Issue / PR](https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/issues)

### 原作者贡献（`haierkeys`）
感谢原作者 [haierkeys](https://github.com/haierkeys) 打造了 Fast Note Sync 的原始基础。

| Ko-fi *非中国大陆地区* | | 微信扫码打赏 *中国大陆地区* |
| :--- | :---: | :--- |
| [<img src="/docs/images/kofi.png" alt="Ko-fi" height="150">](https://ko-fi.com/haierkeys) | 或 | <img src="/docs/images/wxds.png" alt="微信赞赏" height="150"> |

- 原作者致谢名单：[Support.zh-CN.md](https://github.com/haierkeys/fast-note-sync-service/blob/master/docs/Support.zh-CN.md)
