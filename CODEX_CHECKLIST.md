# 客户端核验清单

[返回交接记录](CODEX_HANDOFF.md) · 适用于 #357 的 `201cf0b`，配合 #560 的 `dc782f1`。以下复选框留给下一轮核验。

## 本地复跑

在仓库根目录使用 Node 24 和 pnpm 12.31.0。使用测试库，保留原始文件副本。

```bash
git status -sb
git ls-remote origin refs/heads/codex/log-diagnostics
pnpm install --frozen-lockfile
pnpm run check
pnpm run lint
pnpm run lint:css
pnpm run test
pnpm run build
css_check=$(mktemp --suffix=.css)
pnpm exec sass --no-source-map src/styles.scss "$css_check"
cmp styles.css "$css_check"
git status -sb
```

重点测试文件为 `tests/conflict-find.test.mjs`、`tests/log-rows.test.mjs`、`tests/log-origins.test.mjs` 和 `tests/sync-diagnostics.test.mjs`。记录测试文件数、失败用例和实际提交号。

## 真实 Obsidian 核验

- [ ] **窄屏**　在手机竖屏下展开自动同步分组，切换“仅失败”、分类、行为筛选。检查长中文路径、长设备名、计数和操作按钮，确认没有遮挡或横向溢出。
- [ ] **长笔记冲突**　在桌面端按 Ctrl/Cmd+F 查找含方括号的文字。用 Enter 和 Shift+Enter 验证首尾循环。用单侧多行选区替换草稿片段，检查空行保留、行号和按钮文字被排除。取消后原文件不变，高亮清除。
- [ ] **文件操作**　在临时库验证普通重命名、非法文件名修正、历史、规则、重试和取消移入回收站。重命名后日志路径应更新，失败项在恢复后仍保留历史。
- [ ] **双设备**　用不同设备名先后修改同一路径，分辨“来自”和“最近变更”。核对直接设备名不会被补查结果替换，未知来源保持空白。
- [ ] **切换范围**　在等待结果时切换账号、同名库或服务器，或关闭插件。旧响应不能改写新日志。验证 97 条不同路径分成两批。
- [ ] **旧服务端**　在缺少查询接口的版本上验证 404 后暂缓请求、日志筛选可用且同步不受影响。
- [ ] **隐私**　核对文件日志默认关闭。启用后检查轮换与清空。分享截图或日志前清除真实路径、设备名、令牌和账户信息。

核验记录应包含提交、Obsidian 与系统版本、实际设备、复现步骤、预期和实际结果。未实际操作的条目继续留空。
