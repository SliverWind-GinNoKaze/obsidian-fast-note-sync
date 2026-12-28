[简体中文](README.zh-CN.md) / [English](../README.md) / [日本語](README.ja.md) / [한국어](README.ko.md) / [繁體中文](README.zh-TW.md)

<h1 align="center">Fast Note Sync Altered（v3.2.18）</h1>

<p align="center">
  <strong>快速、无感、稳妥的 Obsidian 多端实时同步插件——为桌面端、平板和手机的日常写作打磨。</strong>
</p>

<p align="center">
  <a href="https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases"><img src="https://img.shields.io/github/release/SliverWind-GinNoKaze/obsidian-fast-note-sync?style=flat-square" alt="release"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/github/license/SliverWind-GinNoKaze/obsidian-fast-note-sync?style=flat-square" alt="license"></a>
  <img src="https://img.shields.io/badge/配套服务端-v3.9.0-16a34a?style=flat-square" alt="Server v3.9.0">
</p>

<p align="center">
  配套服务端：<a href="https://github.com/SliverWind-GinNoKaze/fast-note-sync-service">Fast Note Sync Service（Altered v3.9.0）</a> · 基于 <a href="https://github.com/haierkeys">haierkeys</a> 的 Fast Note Sync 衍生
</p>

> **开始使用与版本过渡说明**
> - **新用户**：直接部署本仓库配套的 Altered 服务端（[`SliverWind-GinNoKaze/fast-note-sync-service`](https://github.com/SliverWind-GinNoKaze/fast-note-sync-service)）搭配本插件即可开箱使用。
> - **原 Fast Note Sync 老用户**：换用本插件时，需要将后端服务端更新到对应的 `v3.9.0` 版本（初始化向导会自动检测旧版服务端并引导升级）。
> - **双向自由过渡**：不排除原作者后续恢复更新；如果你觉得原作者的版本更适合自己，完全支持平滑过渡——无论是升级还是回退到原作者版本，笔记、数据库与存储目录都保持兼容。
> - **开放社区贡献**：本 GitHub 仓库完全开放他人贡献，欢迎提交 Issue 和 PR；插件内置更新源已同时支持本仓库与原仓库自由切换。

<div align="center">
  <img src="/docs/images/demo.gif" alt="Fast Note Sync 预览" width="800" />
</div>

---

## Altered 版带来了什么

一切改动都围绕普通 Obsidian 用户每天最在乎的四件事：**打开就快、打字不卡、绝不丢字、坏哪儿修哪儿**。

- **日常启动快到几乎无感**：SmartSync 只追踪真正改过的文件和 `.obsidian` 配置。在 1.9 GB、含 536 个配置文件的真实大库里，桌面端启动配置扫描从 `1,250 ms` 降到了 **`5 ms`**，低配手机模拟环境从 `5.7 秒` 降到了 **`0.7 秒`**。
- **后台巡检绝不抢前台**：打开 Obsidian 后前 30 秒主动静默让路；只要你在打字或界面忙碌，后台核对立刻暂停。哪怕本地缓存分片意外损坏，也会在空闲时只拉取那 1 个分片静默修好，不弹吓人的报错。
- **任何覆盖前都先保护本地修改**：收到远端笔记、附件或配置更新前，会先核对本地是否有未上传改动。双端离线编辑既支持服务端三路自动合并，也支持用新版可视化冲突窗口处理——Markdown 笔记原生渲染、代码/配置用代码编辑器展示，打开自动跳到差异行号。
- **手机、平板、电脑都顺手**：设置页随窗口宽度自动切换顶栏与下拉菜单；悬浮球快捷键支持在设置和向导中按需显隐；支持单向推/拉镜像、笔记与配置历史版本对比回滚；初始化向导会自动识别旧版服务端并引导升级。

---

## 详细文档与实测报告

- 📐 **[机制设计报告](MECHANISM_DESIGN.md)** — 用通俗语言讲清 SmartSync、服务端变更序号、64 桶自愈与冲突保护是怎么协同工作的。
- 📊 **[公开测试报告](PUBLIC_TEST_REPORT.md)** — 1.9 GB 真实大库对比数据、2.4 GiB 移动端内存上限压测、断电杀后台测试与 15 组组合矩阵全量实测结果。
- 🧭 **[路线图：测试背景与下一阶段方向](ROADMAP.md)** — 从近期跨模块测试结论引出协议关联与服务端简化的下一步方向。
- 🗺️ **[系统架构图（Excalidraw）](architecture/fns-sync-architecture.excalidraw)** — 可直接拖入 [excalidraw.com](https://excalidraw.com) 或 Obsidian Excalidraw 插件查看。

---

## 快速上手

1. **安装插件**：从 [Releases 页面](https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases) 下载 `main.js`、`styles.css`、`manifest.json` 放入 `.obsidian/plugins/fast-note-sync-rev/`，在 Obsidian **设置 → 社区插件** 中启用 **Fast Note Sync Altered**。
2. **连接服务端**：打开内置初始化向导，填入服务端地址与设备令牌即可查找并接入远端库。如果向导检测到你的服务端还是旧版本，会自动插入升级指引步骤，帮你平滑升到 `v3.9.0`（也可以选择暂不升级、以兼容模式继续连接）。

---

## 3.3.8 更新内容

- **同步日志与状态展示**：日志首行信息改为完整换行显示，不再用省略号截断，时间与操作图标对齐首行；「仅看失败」纳入未解决的冲突，「仅看非正常」更名为「仅看非成功」；同步小结状态胶囊区分失败与告警，分类行新增告警徽标；冲突、限流、超时及部分失败归类为告警；底部状态栏异常终态显示对应图标。
- **配置冲突与数据安全**：加固配置冲突快照、版本复核与回滚流程；隔离外部文档路径，防止非空但不可读的文件被当作空内容同步；修正远端已应用删除的日志与冲突恢复状态，完善冲突/历史对比中的版本切换。
- **设置向导与布局**：修复向导从第 3 步直接跳到第 6 步的问题，备份未确认时在下一步按钮上明确提示并禁用；加宽悬浮面板设置项标签列，中文标签保持单行。
- **测试与稳定性**：本地完整测试集 670 项通过。

## 3.3.6 更新内容

- **同步日志体验升级**：同步小结支持按类别展示失败计数胶囊（圆形错误图标），点击统计胶囊或小结条目可联动跳转筛选日志，并在搜索框下方展示带返回按钮的固定筛选栏（返回时恢复原筛选、搜索、页码与滚动位置）；修复「仅看失败」与类别筛选无法同时生效的问题；日志条目新增针对性恢复操作与路径常显跳转图标。
- **冲突解决与配置合并**：新增配置智能合并工具（「全部合并」/「选择性合并」分段确认）与「后续排除」规则快捷入口；日志与冲突界面统一查找栏组件。
- **文件历史文件管理器**：文件历史选择器新增两段式「列表 / 文件管理器」视图切换（支持键盘左右键），文件管理器每行右侧对齐显示文件修改时间。
- **移动端专项验收与样式统一**：分享管理条目改为移动端卡片布局；同步日志窄屏标题自动折行防挤压，手机端筛选抽屉限高独立滚动；添加规则/后续排除弹窗防短屏压扁；冲突解决弹窗新增横屏紧凑布局并将竖屏按钮收敛为两档统一高度；修复历史版本表 tooltip 横向溢出、文件管理器箭头图标溢出、设置页规则输入框裁剪与指示器偏移；统一历史弹窗宽幅、按钮圆角与触控热区。
- **附件采样与底层稳健性**：优化大附件流式范围采样与镜像恢复边界处理，补齐对应回归测试。

## 3.3.5 更新内容

- **移动端界面整体适配**：回收站、冲突列表/对比、历史列表/详情、版本与检查更新面板、同步面板统计卡片和按钮组均按手机宽度重新排版，统一大圆角与触控尺寸。
- **历史与分页**：页码改为可输入的数字框，翻页按钮缩小；历史对比移动端使用原生样式圆形返回按钮；详情控件改成居中两列对齐。
- **悬浮球与圆环进度**：悬浮球进行中状态改为 18px 圆环进度，只显示已完成弧段内的强调色高光，不再旋转图标；稳定态 logo 改为 `wifi-sync`；底部圆环高光加速到 0.36s；悬浮面板顶部改为左侧标题、右侧图标式「打开面板 / 关闭」按钮。
- **Android 1.16 原生顶栏**：菜单栏模式状态图标改为通过 `view.addAction()` / `headerButtons` 注册，可正常显示在 Android 原生顶栏，不再被 `.view-actions` 隐藏。
- **同步菜单与面板**：高级同步收纳到「更多同步」子菜单，图标与面板统一；「同步日志」菜单项改为「文件历史版本」；移动端点击同步面板会收起侧栏并切回主视图；快速同步改为图标与文字强调高亮，不再整块填充背景。
- **细节修复**：回收站文件名与目录路径分行显示；冲突列表的移除按钮显示「移出列表」标签；合并页签改名「解决后预览」；去除检查更新面板中的重复信息。

## 3.3.4 更新内容

- **历史版本视图升级**：版本表格支持按版本、客户端、设备、时间排序；历史详情可在差异对比与 Markdown / 代码预览间切换；详情页提供返回按钮，并可直接选择对比目标或恢复。历史版本对比弹窗左上角新增返回箭头，可回到历史版本表格。
- **关于页检查更新**：插件页签可手动查询更新源，显示最新版本，检测本地 `main.js` / `manifest.json` / `styles.css` 是否齐全，并核对发布附件完整性后重新安装插件文件。
- **版本信息常驻**：同步菜单中始终显示插件与服务端版本，移除调试设置中的「显示版本信息」开关。

## 3.3.3 更新内容

- **更强的冲突对比**：支持在任一版本中查找文本、按段落对比，并可通过「合并选中内容」「全部合并」「选择性合并」生成合并草稿（重叠改动会标记待检查）。点击「解决冲突」前不会保存任何内容。
- **历史恢复修正**：笔记与配置历史现在能正确显示变更前后的文本。
- **命令面板**：可直接在命令面板中暂停 / 恢复同步。
- **同步日志文件**：可选的本地诊断日志（见下文）。

## 本地诊断日志

在插件设置的「调试」中开启「将同步日志写入文件」后，新产生的同步事件会保存在插件目录的 `sync.log`。达到 1 MiB 时轮换，保留上一份 `sync.log.1`。两份文件均排除在配置同步之外。点击「打开日志」可读取这两份文件、刷新或复制。关闭开关会停止记录，清空同步日志会删除两份文件。

日志会遮盖凭据，但仍可能包含文件相对路径、设备名和错误详情，分享前请检查。

## 从 `2.4.0` 或 `3.0.255` 平滑升级

- **原有设置自动继承**：服务器地址、令牌、仓库名和同步排除规则会在启动时自动迁移到 `fns-sync-rules.json`，不会清空你的配置，也不会对已配置好的设备重弹初始化向导。
- **兼容旧版 `3.7.x` 服务端**：先升级插件、稍后再升级服务端完全没问题，插件会自动降级回传统同步协议；将服务端升到 `v3.9.0` 后即可解锁全部提速与自愈能力。
- **从原版 `2.4.0` 直接升级**：Altered 的插件 ID 为 `fast-note-sync-rev`（原版为 `fast-note-sync`）。覆盖文件后重启 Obsidian，在社区插件列表中重新打开 **Fast Note Sync Altered** 开关即可；如曾绑过自定义快捷键，重新绑定一次即可。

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
