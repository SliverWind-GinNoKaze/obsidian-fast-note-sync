# Fast Note Sync 客户端交接 · 2026-12-27

**下一步**　从 [核验清单](CODEX_CHECKLIST.md) 的移动端布局和双设备测试开始。[配套服务端交接](https://github.com/SliverWind-GinNoKaze/fast-note-sync-service/blob/codex/ui-ux-handoff/CODEX_HANDOFF.md)

## 当前约定

- 本轮只核验同步日志、冲突对比和可选的设备查询。两个上游 PR 均保持 **Draft**，等维护此 fork 的作者核验。暂不推送到 PR 分支、不更新上游文案、不转正式评审、不合并、不发版。
- PR 标题和正文用简体中文。客户端按上游 `.github/PULL_REQUEST_TEMPLATE.md` 逐项填写，服务端没有独立模板，按相同结构列出 Go 检查项。新版文案仍待核验。
- 交接分支 `codex/ui-ux-handoff` 以当时的 PR 提交为父提交，只新增两份文档。可在此复测。后续若要修复，请从最新的对应 PR 来源分支另开工作分支，避免把交接文件带进上游。
- [客户端 #354](https://github.com/haierkeys/obsidian-fast-note-sync/pull/354) 已关闭，提交 `950aeff` 完整保留在 #357。无需重复移植。Smart Sync（客户端 #353、#356、#358）和 vNext（客户端 #355、#359，服务端 #557、#558、#559）是独立草稿，保持分开。

## 两端版本

| 项目 | 上游草稿 | fork 来源分支 | 核验提交 | 上游 master 基线 |
| --- | --- | --- | --- | --- |
| Obsidian 插件 | [#357](https://github.com/haierkeys/obsidian-fast-note-sync/pull/357) | `codex/log-diagnostics` | [201cf0b](https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/commit/201cf0b9824b2028cfb0038614de62e5b35f578d) | `554127c` |
| Go 服务 | [#560](https://github.com/haierkeys/fast-note-sync-service/pull/560) | `codex/log-device-origins` | [dc782f1](https://github.com/SliverWind-GinNoKaze/fast-note-sync-service/commit/dc782f112bfcab9cfe6972764d2c8293b15b5311) | `0870a27` |

先用 `git status -sb` 查看工作区，再用 `git ls-remote origin refs/heads/分支名` 核对来源分支。若提交已变化，按新差异补测，保留下方历史结论的版本范围。

## 已完成

- `src/views/sync-log-view.tsx` 和 `src/lib/ui/log_rows.ts` 处理日志分组、操作与回执合并、筛选计数及按路径统计。失败和冲突单独展示。单条记录可查看历史、重命名、添加规则、确认移入回收站或按增量计划重试。
- `src/views/conflict-find.ts`、`conflict-resolve-modal.ts` 提供桌面端正文查找、选区插入与草稿来源高亮。确认写入沿用原流程。
- `src/lib/sync/sync_log_manager.ts` 和 `src/lib/api/http_api_service.ts` 处理设备查询及切换账号、服务器、库后的迟到结果。旧服务返回 404 后暂缓探测。调试文件日志默认关闭，启用时轮换保留约 1 MiB 的两份文件。
- 已同步更新 Sass、编译后的 CSS 和六种语言资源。部分文案沿用英文回退。

## 两端约定

客户端只对缺少直接设备名、路径明确且符合条件的成功接收记录补查。消息自带的设备名显示为“来自”，日志补查结果显示为“最近变更”。后者只说明查询时该路径最近的成功记录，不能证明历史版本作者或对端落盘。

`GET /api/{note,file,folder,setting}/origins` 沿用各资源读取权限。请求携带 `vault` 和 `hashes`，每批最多 96 个逗号分隔的有符号 32 位路径哈希。响应 `data.items` 只含 `path`、`clientName`、`action`。服务按用户、库、类型和完整路径隔离。客户端核对路径和动作，缺失、过期或不匹配时留空。服务端异步写日志，有些记录可能尚未写入或已清理。

## 已有验证

在 `201cf0b`，Node 24.24.0、pnpm 12.31.0 下，类型检查、ESLint、Stylelint、生产构建和 50 个测试文件通过。重新编译的 CSS 与提交内容逐字节一致。上游 [工作流](https://github.com/haierkeys/obsidian-fast-note-sync/actions/runs/51980536196) 交接时为 `action_required`，等维护者批准。

此前使用测试账号、模拟库服务、实际客户端 HTTP 请求代码、Go 鉴权和 SQLite 完成本地联调。四类设备提示与两项权限限制符合预期。临时联调脚本未纳入项目，移动端真机与跨设备验证仍待完成。
