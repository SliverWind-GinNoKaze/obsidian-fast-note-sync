import * as React from "react";
import { Modal, TFile, TFolder, normalizePath } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { logRecovery, type Recovery } from "../lib/ui/log_recovery";
import { failedHttp, SyncLogManager, type SyncLog } from "../lib/sync/sync_log_manager";
import { checkCanonicalAttachment } from "../lib/sync/operator_file";
import { supportsResourceHeads, useResourceCommit } from "../lib/sync/vnext_protocol";
import { retrySingleFile, startupInventorySync, startupSync } from "../lib/sync/operator";
import { isPathInConfigSyncDirs, needsPortableFileNameFix, showSyncNotice } from "../lib/utils/helpers";
import { RecycleBinModal } from "./recycle-bin-modal";
import { FixRenameModal } from "./fix-rename-modal";
import { ConfirmModal } from "./confirm-modal";
import { NoteHistoryModal, SettingHistoryModal } from "./note-history/history-modal";
import { LucideIcon } from "./note-history/lucide-icon";

const labels = {
    retry: ["refresh-cw", "ui.recovery.retry"],
    variant: ["shield-check", "ui.recovery.variant"],
    verify: ["file-search", "ui.recovery.verify"],
    conflict: ["git-merge", "ui.conflict.menu_item"],
    history: ["history", "ui.recovery.history"],
    recycle: ["archive-restore", "ui.recycle_bin.title"],
    rename: ["pencil", "ui.log.action_rename"],
    scan: ["scan-search", "ui.recovery.scan"],
    settings: ["settings", "ui.menu.settings"],
    connect: ["plug-zap", "ui.recovery.connect"],
    sync: ["refresh-cw", "ui.menu.default_sync"],
} as const;

function inspect(plugin: FastSync, log: SyncLog) {
    const path = log.path && !/(^|[\\/])\.\.([\\/]|$)|^[\\/]|^[a-z]:/i.test(log.path) ? normalizePath(log.path) : "";
    const file = path ? plugin.app.vault.getAbstractFileByPath(path) : null;
    const folder = file instanceof TFolder;
    const config = log.category === "config" || !!path && isPathInConfigSyncDirs(path, plugin);
    const conflict = !!path && (plugin.configConflictManager?.has(path) || plugin.syncState.conflictedPaths.has(path));
    const http = failedHttp(log.message);
    const connected = plugin.websocket.isAuth && plugin.websocket.isConnected();
    return { path, file, folder, config, connected, conflict, http, local: !!file };
}

export function recoveryFor(plugin: FastSync, log: SyncLog) {
    if (log.resolvedAt || (log.status !== "error" && log.status !== "warning" && log.status !== "cancelled")) return;
    return logRecovery(log, inspect(plugin, log));
}

async function execute(plugin: FastSync, log: SyncLog, action: Recovery) {
    const state = inspect(plugin, log);
    const {path, config, folder, file, connected} = state;
    const vault = plugin.settings.vault, server = plugin.settings.api;
    const current = () => !plugin.unloaded && plugin.settings.vault === vault && plugin.settings.api === server &&
        (!log.vault || log.vault === vault) && !log.resolvedAt;
    if (!current()) return;
    if (action === "settings") return plugin.activateSettings();
    if (action === "connect") return plugin.websocket.triggerReconnect();
    if (action === "conflict" || (action === "retry" && state.conflict)) return plugin.menuManager.openConflictResolverForPath(path);
    if (action === "recycle") return new RecycleBinModal(plugin.app, plugin, "file").open();
    if (action === "history") {
        if (!path || folder || log.code === 444 || (!config && !/\.(md|markdown)$/i.test(path))) {
            return new NoteHistoryModal(plugin.app, plugin).open();
        }
        const History = config ? SettingHistoryModal : NoteHistoryModal;
        return new History(plugin.app, plugin, path).open();
    }
    if (action === "rename") {
        return new FixRenameModal(plugin, path, folder ? "folder" : log.category === "note" ? "note" : "attachment",
            needsPortableFileNameFix(path) ? "fix" : "rename", true).open();
    }
    if (action === "scan" || action === "sync" || (action === "retry" && (!path || folder || log.category === "folder"))) {
        if (action === "retry" && !connected) {
            plugin.websocket.triggerReconnect();
            return showSyncNotice($("ui.menu.reconnecting"), 2500, {tone:"info"});
        }
        const full = action === "scan" || folder || log.category === "folder";
        const title = $(full ? "ui.menu.inventory_sync" : "ui.menu.default_sync");
        const detail = $(full ? "ui.menu.inventory_sync_desc" : "ui.menu.default_sync_desc");
        return new ConfirmModal(plugin.app, title, [path, detail].filter(Boolean).join("\n"), () => {
            if (current()) void (full ? startupInventorySync(plugin) : startupSync(plugin));
        }, title).open();
    }
    if (action === "variant" || action === "verify" || (action === "retry" && log.action === "FileDeleteVariantCheckFailed")) {
        if (!connected) return showSyncNotice($("ui.recovery.offline"), 3500, {tone:"warning"});
        if (action === "variant" || log.action === "FileDeleteVariantCheckFailed") {
            const result = await checkCanonicalAttachment(plugin, path);
            if (!current()) return;
            if (result === "keep") {
                SyncLogManager.getInstance().resolveFailures(["FileDeleteVariantCheckFailed"], path, vault);
                return showSyncNotice($("ui.log.file_delete_variant_skipped"), 5000, {tone:"success"});
            }
            return showSyncNotice($(result === "delete" ? "ui.recovery.missing" : "ui.log.file_delete_variant_check_failed"), 5000, {tone:"warning"});
        }
        if (!(file instanceof TFile) || plugin.settings.readonlySyncEnabled || !useResourceCommit(plugin) || !supportsResourceHeads(plugin)) {
            const remote = await plugin.api.getFileInfo(path);
            if (!current()) return;
            if (!remote || remote.path !== path || remote.isRecycle) return showSyncNotice($("ui.recovery.missing"), 5000, {tone:"warning"});
            const info = new Modal(plugin.app);
            info.setTitle($("ui.recovery.verify"));
            info.contentEl.createEl("p", {text:path});
            info.contentEl.createEl("p", {text:$("ui.compare.local") + " · " + (file instanceof TFile ? file.stat.size + " B" : "—")});
            info.contentEl.createEl("p", {text:$("ui.compare.remote") + " · " + remote.size + " B"});
            info.contentEl.createEl("p", {text:$("ui.recovery.inspect")});
            return info.open();
        }
    }
    // Only the guarded attachment path may write after comparison and confirmation.
    // 附件分歧沿用原有校验、备份和确认流程。
    return retrySingleFile(plugin, path, log.category);
}

export function LogRecoveryButton({plugin, log, action}: {plugin: FastSync; log: SyncLog; action: Recovery}) {
    const [busy, setBusy] = React.useState(false);
    const [icon, key] = labels[action];
    const title = $(key);
    const run = async () => {
        if (busy) return;
        setBusy(true);
        try {
            const latest = recoveryFor(plugin, log);
            if (latest === action || latest === "conflict") await execute(plugin, log, latest);
            else SyncLogManager.getInstance().refreshViews();
        } catch (error) {
            showSyncNotice($("ui.retry.failed", { name: log.path || title, error: error instanceof Error ? error.message : String(error) }), 4000, {tone:"error"});
        } finally { setBusy(false); }
    };
    return <button type="button" className="fns-log-retry-btn" disabled={busy} title={title} aria-label={[title,log.path].filter(Boolean).join(" · ")}
        onClick={event => { event.stopPropagation(); void run(); }}>
        <LucideIcon icon={busy ? "loader-2" : icon} size={13} />
        <span>{busy ? $("ui.recovery.busy") : title}</span>
    </button>;
}
