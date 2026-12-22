import { TFolder, normalizePath } from "obsidian";

import { SyncEndData, FolderSyncRenameMessage } from "../utils/types";
import { hashContent, dump, dumpError, isFolderSyncPathExcluded, waitForFolderEmpty, vaultDelete, checkAndNotifyCaseConflict, ensureParentFolder, generateClientOpId } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import type FastSync from "../../main";

// Local folder events must win against any server/client clock skew until the
// next server-confirmed FolderSync round replaces this marker with the watermark.
const DIRTY_FOLDER_MTIME = Number.MAX_SAFE_INTEGER;
// Remote folders are already known to the server; never echo them back as local changes.
const RECEIVED_FOLDER_MTIME = 1;

let localFolderClientOpSeq = 0;
function newFolderClientOpId(): string {
    if (typeof generateClientOpId === "function") return generateClientOpId();
    return `folder-op-${Date.now().toString(36)}-${++localFolderClientOpSeq}-${Math.random().toString(36).slice(2, 10)}`;
}
const hasFolderClientOpId = (value: unknown): value is string => typeof value === "string" && value.length > 0;
function getFolderOpIds(store: WeakMap<FastSync, Map<string, string>>, plugin: FastSync): Map<string, string> {
    let map = store.get(plugin);
    if (!map) {
        map = new Map<string, string>();
        store.set(plugin, map);
    }
    return map;
}

// Pending live folder renames (newPath -> oldPath) so FolderRenameAck can clear both paths.
const pendingFolderRenames = new WeakMap<FastSync, Map<string, string>>();
const pendingFolderRenameOpIds = new WeakMap<FastSync, Map<string, string>>();
const pendingFolderModifyOpIds = new WeakMap<FastSync, Map<string, string>>();
const pendingFolderDeleteOpIds = new WeakMap<FastSync, Map<string, string>>();
// Local folder deletes stay in the folder snapshot until the server ACKs them.
const pendingFolderDeletes = new WeakMap<FastSync, string[]>();
function getPendingFolderDeletes(plugin: FastSync): string[] {
    let paths = pendingFolderDeletes.get(plugin);
    if (!paths) {
        paths = [];
        pendingFolderDeletes.set(plugin, paths);
    }
    return paths;
}
function addPendingFolderDelete(plugin: FastSync, path: string): void {
    const paths = getPendingFolderDeletes(plugin);
    if (!paths.includes(path)) paths.push(path);
}
function takePendingFolderDelete(plugin: FastSync, path?: string): string {
    const paths = pendingFolderDeletes.get(plugin);
    if (!paths?.length) return "";
    const index = path ? paths.indexOf(path) : 0;
    if (index < 0) return "";
    const removed = paths.splice(index, 1)[0];
    pendingFolderDeleteOpIds.get(plugin)?.delete(removed);
    return removed;
}
export function pendingFolderDeleteAffects(plugin: FastSync, path: string): boolean {
    const paths = pendingFolderDeletes.get(plugin);
    if (!paths?.length) return false;
    return paths.some(deleted => path === deleted || path.startsWith(deleted + "/"));
}
function getPendingFolderRenames(plugin: FastSync): Map<string, string> {
    let map = pendingFolderRenames.get(plugin);
    if (!map) {
        map = new Map<string, string>();
        pendingFolderRenames.set(plugin, map);
    }
    return map;
}

export function clearPendingFolderRenames(plugin: FastSync): void {
    pendingFolderRenames.get(plugin)?.clear();
    pendingFolderRenameOpIds.get(plugin)?.clear();
    pendingFolderModifyOpIds.get(plugin)?.clear();
    pendingFolderDeleteOpIds.get(plugin)?.clear();
    pendingFolderDeletes.get(plugin)?.splice(0);
}

/** A live rename owns both directory trees until the server acknowledges it. */
export function pendingFolderRenameAffects(plugin: FastSync, path: string): boolean {
    const pending = pendingFolderRenames.get(plugin);
    if (!pending?.size) return false;
    for (const [to, from] of pending) {
        if (path === from || path === to || path.startsWith(from + "/") || path.startsWith(to + "/")) return true;
    }
    return false;
}

export function clearPendingFolderRenamePath(plugin: FastSync, path: string): void {
    if (!path) return;
    const normalized = normalizePath(path);
    pendingFolderRenames.get(plugin)?.delete(normalized);
    pendingFolderRenameOpIds.get(plugin)?.delete(normalized);
}

export function clearPendingFolderDeletePath(plugin: FastSync, path?: string): void {
    const paths = pendingFolderDeletes.get(plugin);
    if (!path) {
        paths?.splice(0);
        pendingFolderDeleteOpIds.get(plugin)?.clear();
        return;
    }
    pendingFolderDeleteOpIds.get(plugin)?.delete(normalizePath(path));
    if (!paths?.length) return;
    const index = paths.indexOf(normalizePath(path));
    if (index !== -1) paths.splice(index, 1);
}

// A queued folder operation must never run against the next vault or session.
function folderSession(plugin: FastSync, context?: string) {
    const {api, apiToken, vault} = plugin.settings;
    const socket = plugin.websocket?.ws;
    return () => !plugin.unloaded && plugin.settings.syncEnabled &&
        plugin.settings.api === api && plugin.settings.apiToken === apiToken && plugin.settings.vault === vault &&
        plugin.websocket?.ws === socket && (!socket || socket.readyState === 1) &&
        (!context || context === plugin.syncState?.activeSyncContext);
}

// A path may point at an entirely different directory after a lock or an I/O wait.
function checkFolder(plugin: FastSync, path: string, expected: TFolder | null, empty = false) {
    const actual = plugin.app.vault.getAbstractFileByPath(path);
    if (actual !== expected || (empty && expected?.children.length) || isFolderSyncPathExcluded(path, plugin)) {
        throw Error("目录已变化，保留本地内容等待重新同步：" + path);
    }
}

function isNotFoundError(error: unknown): boolean {
    if (!error) return false;
    if (typeof error === "object" && "code" in error) {
        const rawCode = (error as { code?: unknown }).code;
        if (typeof rawCode === "string" && rawCode.toUpperCase() === "ENOENT") {
            return true;
        }
    }
    const msg = (error instanceof Error ? error.message : typeof error === "string" ? error : "").toLowerCase();
    return msg.includes("enoent") || msg.includes("no such file") || msg.includes("does not exist") || msg.includes("not found");
}

/**
 * 文件夹修改/创建事件处理
 */
export const folderModify = async function (folder: TFolder, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
    const normalizedPath = normalizePath(folder.path);
    if (eventEnter && plugin.isIgnoredFile(normalizedPath)) return;
    if (isFolderSyncPathExcluded(normalizedPath, plugin)) return;

    await plugin.lockManager.withLock(normalizedPath, async () => {
        plugin.addIgnoredFile(normalizedPath);
        try {
            const dirtyMarker = DIRTY_FOLDER_MTIME;
            const clientOpId = newFolderClientOpId();
            const data = {
                vault: plugin.settings.vault,
                path: normalizedPath,
                pathHash: hashContent(normalizedPath),
                clientOpId,
            };
            const opIds = getFolderOpIds(pendingFolderModifyOpIds, plugin);
            opIds.set(normalizedPath, clientOpId);
            void plugin.websocket.SendMessage("FolderModify", data, undefined, () => {
                plugin.folderSnapshotManager.setFolderMtime(normalizedPath, dirtyMarker);
            }).then(sent => {
                if (!sent && opIds.get(normalizedPath) === clientOpId) opIds.delete(normalizedPath);
            }, () => {
                if (opIds.get(normalizedPath) === clientOpId) opIds.delete(normalizedPath);
            });
            dump(`Folder modify send`, data.path, data.pathHash);
        } finally {
            plugin.removeIgnoredFile(normalizedPath);
        }
    }, { maxRetries: 3, retryInterval: 50 });
};

/**
 * 文件夹删除事件处理
 */
export const folderDelete = async function (folder: TFolder, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
    const normalizedPath = normalizePath(folder.path);
    if (eventEnter && plugin.isIgnoredFile(normalizedPath)) return;
    if (isFolderSyncPathExcluded(normalizedPath, plugin)) return;

    // --- 新增：删除拦截 ---
    if (plugin.lastSyncPathDeleted.has(normalizedPath)) {
        dump(`Folder delete intercepted: ${normalizedPath}`);
        return;
    }

    await plugin.lockManager.withLock(normalizedPath, async () => {
        plugin.addIgnoredFile(normalizedPath);
        try {
            const clientOpId = newFolderClientOpId();
            const opIds = getFolderOpIds(pendingFolderDeleteOpIds, plugin);
            const data = {
                vault: plugin.settings.vault,
                path: normalizedPath,
                pathHash: hashContent(normalizedPath),
                clientOpId,
            };
            const sent = await plugin.websocket.SendMessage("FolderDelete", data, undefined, () => {
                addPendingFolderDelete(plugin, normalizedPath);
                opIds.set(normalizedPath, clientOpId);
            });
            if (sent === false && (opIds.get(normalizedPath) === clientOpId || !opIds.has(normalizedPath))) {
                opIds.delete(normalizedPath);
                takePendingFolderDelete(plugin, normalizedPath);
            }
            dump(`Folder delete send`, normalizedPath);
        } finally {
            plugin.removeIgnoredFile(normalizedPath);
        }
    }, { maxRetries: 3, retryInterval: 50 });
};

/**
 * 按路径字符串发送文件夹删除消息（用于无法获取 TFolder 对象的场景，如 rename 后旧路径已不存在）
 * Send folder delete message by path string (for scenarios where TFolder object is unavailable, e.g., old path after rename)
 */
export const folderDeleteByPath = async function (folderPath: string, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
    const normalizedPath = normalizePath(folderPath);
    if (isFolderSyncPathExcluded(normalizedPath, plugin)) return;
    if (plugin.lastSyncPathDeleted.has(normalizedPath)) return;

    await plugin.lockManager.withLock(normalizedPath, async () => {
        plugin.addIgnoredFile(normalizedPath);
        try {
            const clientOpId = newFolderClientOpId();
            const opIds = getFolderOpIds(pendingFolderDeleteOpIds, plugin);
            const data = {
                vault: plugin.settings.vault,
                path: normalizedPath,
                pathHash: hashContent(normalizedPath),
                clientOpId,
            };
            const sent = await plugin.websocket.SendMessage("FolderDelete", data, undefined, () => {
                addPendingFolderDelete(plugin, normalizedPath);
                opIds.set(normalizedPath, clientOpId);
            });
            if (sent === false && (opIds.get(normalizedPath) === clientOpId || !opIds.has(normalizedPath))) {
                opIds.delete(normalizedPath);
                takePendingFolderDelete(plugin, normalizedPath);
            }
            dump('Folder delete by path send', normalizedPath);
        } finally {
            plugin.removeIgnoredFile(normalizedPath);
        }
    }, { maxRetries: 3, retryInterval: 50 });
};

/**
 * 文件夹重命名事件处理
 */
export const folderRename = async function (folder: TFolder, oldPath: string, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
    const normalizedNewPath = normalizePath(folder.path);
    const normalizedOldPath = normalizePath(oldPath);
    if (eventEnter && plugin.isIgnoredFile(normalizedNewPath)) return;
    const newExcluded = isFolderSyncPathExcluded(normalizedNewPath, plugin);
    const oldExcluded = isFolderSyncPathExcluded(normalizedOldPath, plugin);

    // Cross-exclusion-boundary rename handling
    // 跨排除边界重命名处理
    if (newExcluded && !oldExcluded) {
        // Moving from normal folder to excluded folder: delete old path on server
        // 从正常文件夹移至排除文件夹：删除服务端旧路径
        void folderDeleteByPath(normalizedOldPath, plugin);
        return;
    }
    if (!newExcluded && oldExcluded) {
        // Moving from excluded folder to normal folder: create new folder on server
        // 从排除文件夹移至正常文件夹：在服务端创建新文件夹
        void folderModify(folder, plugin, true);
        return;
    }
    if (newExcluded && oldExcluded) {
        // Both paths excluded: do nothing
        // 两个路径均被排除：不处理
        return;
    }

    // --- 新增：重命名拦截 ---
    if (plugin.lastSyncPathRenamed.has(normalizedNewPath)) {
        dump(`Folder rename intercepted: ${normalizedNewPath}`);
        return;
    }

    await plugin.lockManager.withLock(normalizedNewPath, async () => {
        plugin.addIgnoredFile(normalizedNewPath);
        try {
            const dirtyMarker = DIRTY_FOLDER_MTIME;
            const clientOpId = newFolderClientOpId();
            const data = {
                vault: plugin.settings.vault,
                path: normalizedNewPath,
                pathHash: hashContent(normalizedNewPath),
                oldPath: normalizedOldPath,
                oldPathHash: hashContent(normalizedOldPath),
                clientOpId,
            };
            const pendingMap = getPendingFolderRenames(plugin);
            const renameOpIds = getFolderOpIds(pendingFolderRenameOpIds, plugin);
            pendingMap.set(normalizedNewPath, normalizedOldPath);
            renameOpIds.set(normalizedNewPath, clientOpId);
            const sent = await plugin.websocket.SendMessage("FolderRename", data, undefined, () => {
                // Keep the old snapshot until FolderRenameAck confirms the server moved it.
                plugin.folderSnapshotManager.setFolderMtime(normalizedNewPath, dirtyMarker);
            });
            if (sent === false && pendingMap.get(normalizedNewPath) === normalizedOldPath &&
                renameOpIds.get(normalizedNewPath) === clientOpId) {
                pendingMap.delete(normalizedNewPath);
                renameOpIds.delete(normalizedNewPath);
            }
            dump(`Folder rename send`, data.path, data.pathHash);
        } finally {
            plugin.removeIgnoredFile(normalizedNewPath);
        }
    }, { maxRetries: 5, retryInterval: 50 });
};

/**
 * 接收服务端文件夹修改通知
 */
export const receiveFolderSyncModify = async function (data: { path: string, mtime?: number, lastTime?: number, pathHash?: string, pageIndex?: number; context?: string }, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return;
    const normalizedPath = normalizePath(data.path);
    if (isFolderSyncPathExcluded(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('folder', data.pageIndex, data.context ?? "");
        return;
    }
    dump(`Receive folder modify:`, normalizedPath, data.pathHash);
    const current = folderSession(plugin, data.context);

    try {
        await plugin.lockManager.withLock(normalizedPath, async () => {
            if (!current() || isFolderSyncPathExcluded(normalizedPath, plugin)) return;
            plugin.addIgnoredFile(normalizedPath);
            try {
                const existingFolder = plugin.app.vault.getAbstractFileByPath(normalizedPath);
                if (existingFolder && !(existingFolder instanceof TFolder)) {
                    throw new Error(`本地已存在同名文件，无法创建文件夹：${normalizedPath}`);
                }
                if (!existingFolder) {
                    try {
                        await plugin.app.vault.createFolder(normalizedPath);
                    } catch (e) {
                        if (checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'FolderModify')) {
                            throw e;
                        }
                        if (!plugin.app.vault.getFolderByPath(normalizedPath)) {
                            throw e;
                        }
                        // 文件夹因并发创建已存在（Linux 上会抛 "Folder already exists"），视为成功
                        dump(`Folder create ignored (already exists): ${normalizedPath}`, e);
                    }
                }
                if (!current()) return;
                plugin.folderSnapshotManager.setFolderMtime(normalizedPath, RECEIVED_FOLDER_MTIME);
                plugin.smartSync?.ackStructural?.(normalizedPath);
            } finally {
                window.setTimeout(() => {
                    plugin.removeIgnoredFile(normalizedPath);
                }, 500);
            }
        }, { maxRetries: 5, retryInterval: 100 });
    } catch (e) {
        if (!current()) return;
        dumpError(`[FastSync] Failed to receiveFolderSyncModify: ${normalizedPath}`, e);
        if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'FolderModify')) {
            SyncLogManager.getInstance().addLog('receive', 'FolderModify', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
        }
        plugin.folderSyncTasks.failed++;
    } finally {
        if (current()) plugin.recordSyncCompleted('folder', data.pageIndex, data.context ?? "");
    }
};

/**
 * 接收服务端文件夹删除通知
 */
export const receiveFolderSyncDelete = async function (data: { path: string, lastTime?: number, pathHash?: string, pageIndex?: number; context?: string }, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return;
    const normalizedPath = normalizePath(data.path);
    if (isFolderSyncPathExcluded(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('folder', data.pageIndex, data.context ?? "");
        return;
    }
    dump(`Receive folder delete:`, normalizedPath, data.pathHash);
    const current = folderSession(plugin, data.context);
    const original = plugin.app.vault.getAbstractFileByPath(normalizedPath);

    try {
        await plugin.lockManager.withLock(normalizedPath, async () => {
            if (!current()) return;
            const folder = plugin.app.vault.getAbstractFileByPath(normalizedPath);
            if (folder && folder !== original) throw Error("目录已被替换，跳过删除：" + normalizedPath);
            if (folder instanceof TFolder) {
                plugin.addIgnoredFile(normalizedPath);
                try {
                    // 必须检测并等到目录里的所有文件数量为 0 之后再执行
                    const isEmpty = await waitForFolderEmpty(normalizedPath, plugin);
                    if (!current()) return;
                    if (!isEmpty) {
                        // 超时后目录仍非空（可能有文件未下载完或用户新建了文件），放弃本次删除，
                        // 避免强制递归删除误删用户数据；不推进 lastFolderSyncTime，等待下一轮同步重新判定
                        plugin.folderSyncTasks.failed++;
                        dump(`[FastSync] Folder not empty after wait, skip delete: ${normalizedPath}`);
                        SyncLogManager.getInstance().addLog('receive', 'FolderDeleteSkipped', `目录非空，跳过删除，等待下轮同步: ${normalizedPath}`, 'cancelled', normalizedPath);
                        return;
                    }
                    // 重新确认文件夹仍然存在
                    const latestFolder = plugin.app.vault.getAbstractFileByPath(normalizedPath);
                    if (latestFolder) {
                        checkFolder(plugin, normalizedPath, folder, true);
                        plugin.lastSyncPathDeleted.add(normalizedPath);
                        try {
                            await vaultDelete(plugin.app.vault, folder, false);
                        } catch (deleteErr) {
                            // Issue #257: 删除时若目录已被系统/父目录删除（ENOENT），视为幂等成功
                            if (isNotFoundError(deleteErr) || !plugin.app.vault.getAbstractFileByPath(normalizedPath)) {
                                dump(`[FastSync] Folder already gone (ENOENT), treating delete as idempotent success: ${normalizedPath}`);
                            } else {
                                throw deleteErr;
                            }
                        }
                    }
                    if (!current()) return;
                    checkFolder(plugin, normalizedPath, null);
                    plugin.folderSnapshotManager.removeFolder(normalizedPath);
                    plugin.smartSync?.ackStructural?.(normalizedPath);
                } finally {
                    window.setTimeout(() => {
                        plugin.removeIgnoredFile(normalizedPath);
                        plugin.lastSyncPathDeleted.delete(normalizedPath);
                    }, 500);
                }
            } else {
                // 目录已不存在，视为幂等成功并清理快照
                plugin.folderSnapshotManager.removeFolder(normalizedPath);
                plugin.smartSync?.ackStructural?.(normalizedPath);
            }
        }, { maxRetries: 10, retryInterval: 200 });
    } catch (e) {
        if (!current()) return;
        dumpError(`[FastSync] Failed to receiveFolderSyncDelete: ${normalizedPath}`, e);
        SyncLogManager.getInstance().addLog('receive', 'FolderDelete', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
        plugin.smartSync?.retryTransfer?.(normalizedPath);
        plugin.folderSyncTasks.failed++;
    } finally {
        if (current()) plugin.recordSyncCompleted('folder', data.pageIndex, data.context ?? "");
    }
};

/**
 * 接收服务端文件夹重命名通知
 */
export const receiveFolderSyncRename = async function (data: FolderSyncRenameMessage, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return;
    const normalizedOldPath = normalizePath(data.oldPath);
    const normalizedNewPath = normalizePath(data.path);
    if (isFolderSyncPathExcluded(normalizedNewPath, plugin) || isFolderSyncPathExcluded(normalizedOldPath, plugin)) {
        plugin.recordSyncCompleted('folder', data.pageIndex, data.context ?? "");
        return;
    }

    if (normalizedOldPath === normalizedNewPath) {
        dump(`Receive folder rename skipped (same path): ${normalizedNewPath}`);
        plugin.recordSyncCompleted('folder', data.pageIndex, data.context ?? "");
        return;
    }

    dump(`Receive folder rename:`, normalizedOldPath, "->", normalizedNewPath);
    const current = folderSession(plugin, data.context);
    const original = plugin.app.vault.getAbstractFileByPath(normalizedOldPath);
    const destination = plugin.app.vault.getAbstractFileByPath(normalizedNewPath);

    try {
        const runRename = async () => {
            if (!current()) return;
            const folder = plugin.app.vault.getAbstractFileByPath(normalizedOldPath);
            if (folder !== original || plugin.app.vault.getAbstractFileByPath(normalizedNewPath) !== destination) {
                throw Error("目录已变化，跳过重命名：" + normalizedOldPath);
            }
            if (folder instanceof TFolder) {
                plugin.addIgnoredFile(normalizedNewPath);
                plugin.addIgnoredFile(normalizedOldPath);

                // 记录新路径
                plugin.lastSyncPathRenamed.add(normalizedNewPath);

                try {
                    const target = plugin.app.vault.getAbstractFileByPath(normalizedNewPath);
                    if (target && target !== folder) {
                        if (target instanceof TFolder) {
                            // 绝不强制递归删除非空目标目录，防止误删用户数据
                            const isEmpty = await waitForFolderEmpty(normalizedNewPath, plugin);
                            if (!current()) return;
                            if (!isEmpty) {
                                dump(`[FastSync] Target folder not empty, skip rename: ${normalizedOldPath} -> ${normalizedNewPath}`);
                                SyncLogManager.getInstance().addLog('receive', 'FolderRenameSkipped', `目标目录非空，跳过重命名: ${normalizedOldPath} -> ${normalizedNewPath}`, 'cancelled', normalizedNewPath);
                                plugin.smartSync?.retryTransfer(normalizedOldPath);
                                plugin.smartSync?.retryTransfer(normalizedNewPath);
                                plugin.folderSyncTasks.failed++;
                                return;
                            }
                            checkFolder(plugin, normalizedOldPath, folder);
                            checkFolder(plugin, normalizedNewPath, target, true);
                            await vaultDelete(plugin.app.vault, target, false);
                        } else {
                            // 远端文件夹重命名绝不允许删除占位的本地同名文件（无论 protectLocal 是否开启）
                            throw new Error(`重命名目标已有同名本地文件，已保留：${normalizedNewPath}`);
                        }
                    }

                    if (!current()) return;
                    await ensureParentFolder(plugin, normalizedNewPath);
                    if (!current()) return;
                    checkFolder(plugin, normalizedOldPath, folder);
                    checkFolder(plugin, normalizedNewPath, target === folder ? folder : null);
                    await plugin.app.vault.rename(folder, normalizedNewPath);
                    if (!current()) return;
                    plugin.folderSnapshotManager.removeFolder(normalizedOldPath);
                    plugin.folderSnapshotManager.setFolderMtime(normalizedNewPath, RECEIVED_FOLDER_MTIME);
                    plugin.smartSync?.ackStructural?.(normalizedOldPath, normalizedNewPath);
                } finally {
                    window.setTimeout(() => {
                        plugin.removeIgnoredFile(normalizedNewPath);
                        plugin.removeIgnoredFile(normalizedOldPath);
                        plugin.lastSyncPathRenamed.delete(normalizedNewPath);
                    }, 500);
                }
            } else {
                plugin.addIgnoredFile(normalizedNewPath);
                try {
                    const target = plugin.app.vault.getAbstractFileByPath(normalizedNewPath);
                    if (target && !(target instanceof TFolder)) {
                        throw new Error(`重命名目标已有同名本地文件，已保留：${normalizedNewPath}`);
                    }
                    if (!target) {
                        try {
                            await plugin.app.vault.createFolder(normalizedNewPath);
                        } catch (e) {
                            if (checkAndNotifyCaseConflict(e, normalizedNewPath, plugin, 'FolderRename')) {
                                throw e;
                            }
                            if (!plugin.app.vault.getFolderByPath(normalizedNewPath)) {
                                throw e;
                            }
                            dump(`Folder create ignored (already exists): ${normalizedNewPath}`, e);
                        }
                    }
                    if (!current()) return;
                    plugin.folderSnapshotManager.removeFolder(normalizedOldPath);
                    plugin.folderSnapshotManager.setFolderMtime(normalizedNewPath, RECEIVED_FOLDER_MTIME);
                    plugin.smartSync?.ackStructural?.(normalizedOldPath, normalizedNewPath);
                } finally {
                    window.setTimeout(() => {
                        plugin.removeIgnoredFile(normalizedNewPath);
                    }, 500);
                }
            }
        };
        if (typeof plugin.lockManager.withRenameLocks === "function") {
            await plugin.lockManager.withRenameLocks(normalizedOldPath, normalizedNewPath, runRename);
        } else {
            const [first, second] = [normalizedOldPath, normalizedNewPath].sort();
            await plugin.lockManager.withLock(first, () => first === second ? runRename() : plugin.lockManager.withLock(second, runRename), { maxRetries: 10, retryInterval: 100 });
        }
    } catch (e) {
        if (!current()) return;
        dumpError(`[FastSync] Failed to receiveFolderSyncRename: ${normalizedOldPath} -> ${normalizedNewPath}`, e);
        if (!checkAndNotifyCaseConflict(e, normalizedNewPath, plugin, 'FolderRename')) {
            SyncLogManager.getInstance().addLog('receive', 'FolderRename', e instanceof Error ? e.message : String(e), 'error', normalizedNewPath);
        }
        plugin.smartSync?.retryTransfer(normalizedOldPath);
        plugin.smartSync?.retryTransfer(normalizedNewPath);
        plugin.folderSyncTasks.failed++;
    } finally {
        if (current()) plugin.recordSyncCompleted('folder', data.pageIndex, data.context ?? "");
    }
};

// Folder ACKs confirm a single operation, never a complete inventory.
export const receiveFolderModifyAck = function (data?: { lastTime?: number; path?: string; clientOpId?: string }, plugin?: FastSync) {
    let normalizedPath = data?.path ? normalizePath(data.path) : "";
    const clientOpId = hasFolderClientOpId(data?.clientOpId) ? (data?.clientOpId ?? "") : "";
    if (clientOpId) {
        if (!plugin) return;
        const opIds = pendingFolderModifyOpIds.get(plugin);
        let matchedPath = "";
        if (normalizedPath && opIds?.get(normalizedPath) === clientOpId) matchedPath = normalizedPath;
        if (!matchedPath && opIds) {
            for (const [candidatePath, candidateOpId] of opIds) {
                if (candidateOpId === clientOpId) {
                    matchedPath = candidatePath;
                    break;
                }
            }
        }
        if (!matchedPath) {
            dump(`FolderModifyAck ignored (unknown/stale clientOpId): ${clientOpId}`);
            return;
        }
        opIds?.delete(matchedPath);
        normalizedPath = matchedPath;
    }
    if (normalizedPath && (!plugin?.app?.vault?.getAbstractFileByPath || plugin.app.vault.getAbstractFileByPath(normalizedPath))) {
        plugin?.smartSync?.ackStructural?.(normalizedPath);
    }
};
export const receiveFolderRenameAck = function (data?: { lastTime?: number; path?: string; clientOpId?: string }, plugin?: FastSync) {
    if (!plugin) return;
    const normalizedPath = data?.path ? normalizePath(data.path) : "";
    const clientOpId = hasFolderClientOpId(data?.clientOpId) ? (data?.clientOpId ?? "") : "";
    const pendingMap = pendingFolderRenames.get(plugin);
    const renameOpIds = pendingFolderRenameOpIds.get(plugin);
    let newPath = normalizedPath;
    let oldPath: string | undefined;
    if (clientOpId) {
        let matchedKey = "";
        if (normalizedPath && pendingMap?.has(normalizedPath) && renameOpIds?.get(normalizedPath) === clientOpId) {
            matchedKey = normalizedPath;
        }
        if (!matchedKey && pendingMap && renameOpIds) {
            for (const [candidatePath, candidateOpId] of renameOpIds) {
                if (candidateOpId === clientOpId && pendingMap.has(candidatePath)) {
                    matchedKey = candidatePath;
                    break;
                }
            }
        }
        if (!matchedKey) {
            dump(`FolderRenameAck ignored (unknown/stale clientOpId): ${clientOpId}`);
            return;
        }
        newPath = matchedKey;
        oldPath = pendingMap!.get(matchedKey);
        pendingMap!.delete(matchedKey);
        renameOpIds!.delete(matchedKey);
    } else if (normalizedPath && pendingMap?.has(normalizedPath)) {
        oldPath = pendingMap.get(normalizedPath);
        pendingMap.delete(normalizedPath);
        renameOpIds?.delete(normalizedPath);
    } else if (!normalizedPath && pendingMap?.size) {
        const firstKey = Array.from(pendingMap.keys())[0];
        if (firstKey !== undefined) {
            newPath = firstKey;
            oldPath = pendingMap.get(firstKey);
            pendingMap.delete(firstKey);
            renameOpIds?.delete(firstKey);
        }
    }
    if (newPath) {
        if (oldPath) plugin.folderSnapshotManager?.removeFolder(oldPath);
        const exists = !plugin.app?.vault?.getAbstractFileByPath || !!plugin.app.vault.getAbstractFileByPath(newPath);
        plugin.smartSync?.ackStructural?.(oldPath, exists ? newPath : undefined);
    }
};
export const receiveFolderDeleteAck = function (data?: { lastTime?: number; path?: string; clientOpId?: string }, plugin?: FastSync) {
    if (!plugin) return;
    let normalizedPath = data?.path ? normalizePath(data.path) : "";
    const clientOpId = hasFolderClientOpId(data?.clientOpId) ? (data?.clientOpId ?? "") : "";
    let deletedPath = "";
    if (clientOpId) {
        const paths = pendingFolderDeletes.get(plugin) ?? [];
        const opIds = pendingFolderDeleteOpIds.get(plugin);
        let matchedPath = "";
        if (normalizedPath && paths.includes(normalizedPath) && opIds?.get(normalizedPath) === clientOpId) {
            matchedPath = normalizedPath;
        }
        if (!matchedPath && opIds) {
            for (const [candidatePath, candidateOpId] of opIds) {
                if (candidateOpId === clientOpId && paths.includes(candidatePath)) {
                    matchedPath = candidatePath;
                    break;
                }
            }
        }
        if (!matchedPath) {
            dump(`FolderDeleteAck ignored (unknown/stale clientOpId): ${clientOpId}`);
            return;
        }
        deletedPath = takePendingFolderDelete(plugin, matchedPath) || matchedPath;
        normalizedPath = matchedPath;
    } else {
        deletedPath = takePendingFolderDelete(plugin, normalizedPath || undefined) || normalizedPath;
    }
    if (deletedPath && !plugin.app?.vault?.getAbstractFileByPath?.(deletedPath)) {
        plugin.folderSnapshotManager?.removeFolder(deletedPath);
        plugin.smartSync?.ackStructural?.(deletedPath);
    }
};

/**
 * 判断带 clientOpId 的错误 ACK 是否属于当前待确认文件夹操作。
 * Legacy errors (no clientOpId) pass through; stale/unknown opIds must not
 * clear newer pending folder operations or structural snapshots.
 */
export function acceptFolderClientOpError(plugin: FastSync, action: string, path: string, clientOpId?: string | null): boolean {
    if (!clientOpId) return true;
    const normalizedPath = path ? normalizePath(path) : "";
    if (action.includes("Rename")) {
        const pendingMap = pendingFolderRenames.get(plugin);
        const opIds = pendingFolderRenameOpIds.get(plugin);
        if (!pendingMap || !opIds) return false;
        let matchedKey = "";
        if (normalizedPath && pendingMap.has(normalizedPath) && opIds.get(normalizedPath) === clientOpId) matchedKey = normalizedPath;
        if (!matchedKey) {
            for (const [candidatePath, candidateOpId] of opIds) {
                if (candidateOpId === clientOpId && pendingMap.has(candidatePath)) {
                    matchedKey = candidatePath;
                    break;
                }
            }
        }
        if (!matchedKey) return false;
        if (matchedKey !== normalizedPath) {
            pendingMap.delete(matchedKey);
            opIds.delete(matchedKey);
        }
        return true;
    }
    if (action.includes("Delete")) {
        const paths = pendingFolderDeletes.get(plugin) ?? [];
        const opIds = pendingFolderDeleteOpIds.get(plugin);
        if (!opIds) return false;
        let matchedPath = "";
        if (normalizedPath && paths.includes(normalizedPath) && opIds.get(normalizedPath) === clientOpId) matchedPath = normalizedPath;
        if (!matchedPath) {
            for (const [candidatePath, candidateOpId] of opIds) {
                if (candidateOpId === clientOpId && paths.includes(candidatePath)) {
                    matchedPath = candidatePath;
                    break;
                }
            }
        }
        if (!matchedPath) return false;
        if (matchedPath !== normalizedPath) {
            opIds.delete(matchedPath);
            takePendingFolderDelete(plugin, matchedPath);
        }
        return true;
    }
    const opIds = pendingFolderModifyOpIds.get(plugin);
    if (!opIds) return false;
    let matchedPath = "";
    if (normalizedPath && opIds.get(normalizedPath) === clientOpId) matchedPath = normalizedPath;
    if (!matchedPath) {
        for (const [candidatePath, candidateOpId] of opIds) {
            if (candidateOpId === clientOpId) {
                matchedPath = candidatePath;
                break;
            }
        }
    }
    if (!matchedPath) return false;
    opIds.delete(matchedPath);
    return true;
};

/**
 * 接收文件夹同步结束通知
 */
export const receiveFolderSyncEnd = async function (data: unknown, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return;
    dump(`Receive folder end:`, data);

    const syncData = data as SyncEndData;
    // 更新任务统计信息，用于进度条计算 (Update task stats for progress bar)
    plugin.folderSyncTasks.needUpload = syncData.needUploadCount || 0;
    plugin.folderSyncTasks.needModify = syncData.needModifyCount || 0;
    plugin.folderSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0;
    plugin.folderSyncTasks.needDelete = syncData.needDeleteCount || 0;

    plugin.syncTypeCompleteCount++;
};
