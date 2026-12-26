import { TFolder, normalizePath, type TAbstractFile, type Vault } from "obsidian";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { SyncLogManager } from "./sync_log_manager";

// getRealPath is a desktop adapter capability, not part of the portable API.
// getRealPath 是桌面端适配器能力，不属于通用 API。
type PathAwareAdapter = Vault["adapter"] & { getRealPath?: (path: string) => string };

/**
 * Check path identities before a remote destructive operation.
 * 在执行远端破坏性操作前校验路径身份。
 *
 * Paths are compared in Obsidian's canonical form (normalizePath: separators, NFC, no-break
 * spaces). Comparing raw server paths with already-normalized vault paths blocked legitimate
 * remote delete/rename of NFD or no-break-space names (common on iOS), leaving deleted files on
 * the device to be re-uploaded. Only a physical path that resolves to a different canonical
 * path (symlink, case alias) is treated as an alias.
 * 路径统一使用 Obsidian 的规范形式（normalizePath：分隔符、NFC、不间断空格）进行比对。
 * 仅当物理路径解析为不同的规范路径（如符号链接、大小写别名）时才视为别名并阻止破坏性操作。
 */
export function blockAliasedRemoteMutation(
  plugin: FastSync,
  file: TAbstractFile | null | undefined,
  requestedPath: string,
  action: string,
): boolean {
  if (!file) return false;
  const adapter = plugin.app.vault.adapter as PathAwareAdapter;
  const canonical = (path: string) => normalizePath(path.replace(/\\/g, "/"));
  const pending: TAbstractFile[] = [file];
  const visited = new Set<TAbstractFile>();
  while (pending.length) {
    const current = pending.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const expected = current === file ? requestedPath : current.path;
    const physical = adapter?.getRealPath?.(current.path) ?? current.path;
    if (canonical(current.path) !== canonical(expected) || canonical(physical) !== canonical(expected)) {
      SyncLogManager.getInstance().addLog(
        "receive",
        `${action}PathAliasBlocked`,
        $("ui.log.path_alias_blocked"),
        "error",
        requestedPath,
        plugin.settings.vault,
      );
      return true;
    }
    // A folder overwrite/delete can recursively affect an aliased descendant.
    // 文件夹覆盖或删除可能会递归影响包含别名的子节点。
    if (current instanceof TFolder && Array.isArray(current.children)) {
      pending.push(...current.children);
    }
  }
  return false;
}
