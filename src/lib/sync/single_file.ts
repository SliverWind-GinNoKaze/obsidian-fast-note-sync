import { normalizePath, TFile, TFolder } from "obsidian";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { ConfirmModal } from "../../views/confirm-modal";
import { getPluginDir, hashContent, isExternalDocumentPath, isLargeBinarySyncRisk, isPathExcluded, isPathInConfigSyncDirs, MAX_IN_MEMORY_FILE_SYNC_BYTES, showSyncNotice } from "../utils/helpers";
import { requestSinglePull } from "./operator";
import { configModify, configShouldSyncFile, hasActiveConfigWrite } from "./operator_config";
import { checkCanonicalAttachment, verifyAttachmentDeleteRetry, hasPendingAttachmentTransfer, invalidateFileRevision, hasPendingDownloadCommit, retryAttachment, shouldSkipForCloudPreview } from "./operator_file";
import { isPendingRenameConflictSource, noteModify } from "./operator_note";
import { formatAttachmentManifestAsync, hydrateResourceHeads, isLiveRevision, REVISION_ABSENT, supportsResourceHeads, useNoteCommit, useResourceCommit } from "./vnext_protocol";

type Direction = "pull" | "push";
type LocalDeletion = "deleteLocal" | "retryDelete";
export type SingleKind = "note" | "file" | "setting";

export function singleKind(p: FastSync, path: string): SingleKind {
    return isPathInConfigSyncDirs(path, p) ? "setting" : /\.md$/i.test(path) ? "note" : "file";
}

export function singleFileOptions(p: FastSync, path: string, local?: boolean): Direction[] {
    if (isExternalDocumentPath(path) || normalizePath(path) !== path || path.includes("\\") ||
        path.split("/").some(part => !part || part === "." || part === "..") ||
        path.startsWith(p.localStorageManager.syncPathPrefix) || p.syncState.conflictedPaths.has(path) ||
        p.configConflictManager?.isBlocked(path) || p.configConflictManager?.isResolving(path)) return [];
    const adapter = p.app.vault.adapter as typeof p.app.vault.adapter & { getRealPath?: (path: string) => string };
    try {
        const physical = adapter.getRealPath?.(path);
        if (physical && normalizePath(physical) !== path) return [];
    } catch { return []; }
    const file = p.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFolder || (file && file.path !== path)) return [];
    const kind = singleKind(p, path);
    if (kind === "setting" ? !p.settings.configSyncEnabled || !configShouldSyncFile(path, p)
        : !p.settings.syncEnabled || isPathExcluded(path, p)) return [];
    if (file instanceof TFile && (!file.stat || file.stat.size > MAX_IN_MEMORY_FILE_SYNC_BYTES ||
        (kind === "note" ? file.stat.size > (p.settings.noteSyncLimit ?? 20) * 1048576 : isLargeBinarySyncRisk(file.stat.size, p)))) return [];
    if (kind === "note" && isPendingRenameConflictSource(p, path)) return [];
    const choices: Direction[] = [];
    if (kind !== "file" || !shouldSkipForCloudPreview(path, p)) choices.push("pull");
    const exists = kind === "setting" ? local : file instanceof TFile;
    if (exists && !p.settings.readonlySyncEnabled && supportsResourceHeads(p) &&
        (kind === "note" ? useNoteCommit(p) : useResourceCommit(p)) &&
        !(kind === "file" && hasPendingDownloadCommit(p, path))) choices.push("push");
    return choices;
}

function confirm(p: FastSync, direction: Direction | LocalDeletion, detail: string) {
    const title = $(direction === "pull" ? "ui.single.pull" : direction === "push" ? "ui.single.push" :
        direction === "retryDelete" ? "ui.recovery.retryDelete" : "ui.recovery.deleteLocal");
    return new Promise<boolean>(resolve => {
        new ConfirmModal(p.app, title, detail, () => resolve(true), title, undefined, true, () => resolve(false)).open();
    });
}

function checkIdlePath(p: FastSync, path: string) {
    const state = p.syncState;
    return !state.pendingNoteSendSnapshots.has(path) && !state.pendingFileSendSnapshots.has(path) &&
        !state.pendingNoteDeleteAcks.has(path) && !state.pendingFileDeleteAcks.has(path) &&
        !state.pendingConfigDeleteAcks.has(path) && !hasActiveConfigWrite(p, path) &&
        !Array.from(state.pendingNoteRenames.values()).some(item => item.oldPath === path || item.newPath === path) &&
        !state.pendingFileRenames.some(item => item.oldPath === path || item.newPath === path) &&
        !Array.from(p.fileDownloadSessions.values()).some(session => session.path === path);
}

async function localDigest(p: FastSync, path: string, size?: number) {
    const bytes = await p.app.vault.adapter.readBinary(path);
    if (bytes.byteLength > MAX_IN_MEMORY_FILE_SYNC_BYTES || (size !== undefined && bytes.byteLength !== size)) {
        throw Error($("ui.single.changed"));
    }
    return formatAttachmentManifestAsync(bytes);
}

// Explicit disposal after a variant check and retrying a failed trash operation
// share the same consent checks. Only the latter requires proof of cloud absence.
export async function trashLocalAttachment(p: FastSync, path: string, action: LocalDeletion, current: () => boolean) {
    const vault = p.app.vault;
    const retry = action === "retryDelete";
    const socket = p.websocket.ws;
    const connected = () => p.websocket.ws === socket && p.websocket.isAuth && p.websocket.isConnected();
    const file = vault.getFileByPath(path);
    const ready = () => current() && (!retry || connected()) && !p.isSyncing && !p.syncState.activeSyncContext && !p.websocket.oneWayPending &&
        file instanceof TFile && file.path === path && vault.getFileByPath(path) === file &&
        singleKind(p, path) === "file" && singleFileOptions(p, path).includes("pull") &&
        !hasPendingAttachmentTransfer(p, path) &&
        !p.lastSyncPathDeleted.has(path) && checkIdlePath(p, path);
    if (!file || !ready()) throw Error($("ui.single.unavailable"));
    const {size, mtime} = file.stat;
    const stable = async () => {
        const stat = await vault.adapter.stat(path);
        return stat?.type === "file" && stat.size === size && stat.mtime === mtime && ready();
    };
    if (!await stable()) throw Error($("ui.single.changed"));
    const expected = await localDigest(p, path, size);
    if (!ready()) throw Error($("ui.single.changed"));
    const why = $(retry ? "ui.recovery.whyRetryDelete" : "ui.recovery.whyDeleteLocal");
    if (!await confirm(p, action, path + "\n\n" + why)) return false;
    if (!ready()) throw Error($("ui.single.changed"));
    if (retry) {
        const remote = await checkCanonicalAttachment(p, path);
        if (remote !== "delete") throw Error($(remote === "keep" ? "ui.recovery.deleteRestored" : "ui.log.file_delete_variant_check_failed"));
    }
    await p.lockManager.withLock(path, async () => {
        if (!await stable()) throw Error($("ui.single.changed"));
        if (retry) await verifyAttachmentDeleteRetry(p, file);
        if (!ready() || await localDigest(p, path, size) !== expected || !await stable()) {
            throw Error($("ui.single.changed"));
        }
        p.addIgnoredFile(path);
        p.lastSyncPathDeleted.add(path);
        try {
            // As in mirror pull, always use local trash and suppress delayed watcher events.
            await vault.adapter.trashLocal(path);
            if (await vault.adapter.exists(path) || !current()) throw Error($("ui.single.changed"));
            invalidateFileRevision(p, path);
            p.fileHashManager.removeFileHash(path);
            p.lastSyncMtime.delete(path);
            p.smartSync?.ackStructural?.(path);
            p.smartSync?.resetPathRetry?.(path);
        } finally {
            window.setTimeout(() => {
                p.removeIgnoredFile(path);
                p.lastSyncPathDeleted.delete(path);
            }, Math.max(1500, (p.settings.syncUpdateDelay || 0) + 1000));
        }
    }, {maxRetries: 5, retryInterval: 100});
    return true;
}

// Keep consent tied to the selected account, socket, path and local bytes.
// Only the matching download handler can use beforeWrite, under its existing write lock.
export async function syncSingleFile(p: FastSync, path: string, direction: Direction, valid = () => true) {
    const { api, apiToken, vault } = p.settings;
    const socket = p.websocket.ws;
    const adapter = p.app.vault.adapter;
    const kind = singleKind(p, path);
    const failure = () => new Error($("ui.single.changed"));
    const inScope = () => valid() && !p.unloaded && p.websocket.ws === socket && p.websocket.isAuth && p.websocket.isConnected() &&
        p.settings.api === api && p.settings.apiToken === apiToken && p.settings.vault === vault && singleKind(p, path) === kind &&
        !p.websocket.oneWayPending && singleFileOptions(p, path, true).includes(direction);
    const ready = () => inScope() && !p.isSyncing && !p.syncState.activeSyncContext && checkIdlePath(p, path);
    if (!p.websocket.isAuth || !p.websocket.isConnected()) throw Error($("ui.recovery.offline"));
    if (!ready()) throw Error($("ui.single.unavailable"));
    const stat = await adapter.stat(path);
    if (stat && stat.type !== "file") throw failure();
    if (stat && (stat.size > MAX_IN_MEMORY_FILE_SYNC_BYTES || (kind === "note" ? stat.size > (p.settings.noteSyncLimit ?? 20) * 1048576 : isLargeBinarySyncRisk(stat.size, p)))) {
        throw Error($("ui.single.large"));
    }
    if (direction === "push" && !stat) throw failure();
    const file = p.app.vault.getFileByPath(path);
    if (kind !== "setting" && (!!file !== !!stat || (file && file.path !== path))) throw failure();
    const stable = async () => {
        const now = await adapter.stat(path);
        return stat ? now?.type === "file" && now.size === stat.size && now.mtime === stat.mtime : !now;
    };
    if (!ready()) throw failure();

    if (direction === "pull") {
        const digest = (target: string) => localDigest(p, target, stat?.size);
        const expected = stat && await digest(path);
        const dir = getPluginDir(p) + "/conflict-archive";
        const backup = dir + "/" + hashContent(path) + "-" + Date.now() + "-local.bin";
        if (!ready() || !await stable()) throw failure();
        if (!await confirm(p, direction, path + "\n\n" + (stat ? $("ui.single.backup", {backup}) : $("ui.single.create")))) return;
        let consumed = false;
        const beforeWrite = async () => {
            if (consumed) throw failure();
            consumed = true;
            const current = () => inScope() && p.syncState.singlePull?.beforeWrite === beforeWrite &&
                !p.syncState.pendingNoteSendSnapshots.has(path) && !p.syncState.pendingFileSendSnapshots.has(path) &&
                !hasActiveConfigWrite(p, path);
            if (!current() || !await stable()) throw failure();
            if (stat) {
                if (!await adapter.exists(dir)) await adapter.mkdir(dir);
                if (await adapter.exists(backup) || !current()) throw failure();
                await adapter.copy(path, backup);
                if (await digest(backup) !== expected || await digest(path) !== expected) throw failure();
            }
            if (!await stable() || !current()) throw failure();
        };
        if (!await stable() || !ready() || !await requestSinglePull(p, path, kind, beforeWrite)) throw failure();
        return;
    }

    let sent: boolean | undefined;
    if (kind === "file") {
        if (!file) throw failure();
        if (!await confirm(p, direction, path + "\n\n" + $("ui.single.pushFile"))) return;
        if (!await stable() || !ready()) throw failure();
        const result = await retryAttachment(file, p, backup => confirm(p, direction, $("ui.retry.backup_detail", {path, backup})), inScope);
        if (result === "cancelled") return;
        if (result === "verified") {
            p.smartSync?.resetPathRetry(path);
            return showSyncNotice($("ui.retry.verified", {name:path}), 3500, {tone:"success"});
        }
        sent = result === "sent";
    } else {
        const content = await adapter.read(path);
        if (!ready()) throw failure();
        const head = (await hydrateResourceHeads(p, kind, [path])).get(path);
        if (!head || head.path !== path || !ready()) throw failure();
        if (head.deleted) throw Error($("ui.log.conflict.remote_deleted"));
        if (head.exists ? !isLiveRevision(head.revision) : head.revision !== REVISION_ABSENT) throw failure();
        if (!await confirm(p, direction, path + "\n\n" + $("ui.single.pushText"))) return;
        if (!await stable() || !ready()) throw failure();
        const current = (text: string) => text === content && inScope() && !p.isSyncing && !p.syncState.activeSyncContext;
        sent = kind === "setting"
            ? await configModify(path, p, false, undefined, current, {remoteRevision: head.revision})
            : !!file && await noteModify(file, p, false, {baseHash: head.revision, current});
    }
    if (!sent) throw Error($("ui.single.unavailable"));
    showSyncNotice($("ui.single.sent", {path}), 3500, {tone:"info"});
}

export function runSingleFile(p: FastSync, path: string, direction: Direction, valid?: () => boolean) {
    void syncSingleFile(p, path, direction, valid).catch(error =>
        showSyncNotice(error instanceof Error ? error.message : String(error), 5500, {tone:"warning"}));
}
