import * as React from "react";
import { Modal, TFolder, normalizePath, setIcon } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { displayLogMessage, folderFailureHint, deleteFailureHint, isLocalDeleteFailure, isOpenIssue, recoveryChoices, type Solution } from "../lib/ui/log_recovery";
import { failedHttp, SyncLogManager, type SyncLog } from "../lib/sync/sync_log_manager";
import { checkCanonicalAttachment } from "../lib/sync/operator_file";
import { trashLocalAttachment, runSingleFile, singleFileOptions, singleKind } from "../lib/sync/single_file";
import { AboutModal } from "./about-modal";
import { openAttachmentCheck } from "./attachment-check";
import { retrySingleFile, startupFullSync, startupInventorySync, startupSync } from "../lib/sync/operator";
import { isExternalDocumentPath, isPathInConfigSyncDirs, needsPortableFileNameFix, showSyncNotice } from "../lib/utils/helpers";
import { RecycleBinModal } from "./recycle-bin-modal";
import { FixRenameModal } from "./fix-rename-modal";
import { ConfirmModal } from "./confirm-modal";
import { NoteHistoryModal, SettingHistoryModal } from "./note-history/history-modal";
import { LucideIcon } from "./note-history/lucide-icon";

const labels = {
    version: ["package-search", "ui.about.plugin_version", "ui.recovery.whyVersion"],
    push: ["cloud-upload", "ui.single.push", "ui.recovery.whyPush"],
    pull: ["cloud-download", "ui.single.pull", "ui.recovery.whyPull"],
    retry: ["refresh-cw", "ui.recovery.retry", "ui.recovery.whyRetry"],
    retryDelete: ["trash-2", "ui.recovery.retryDelete", "ui.recovery.whyRetryDelete"],
    deleteLocal: ["trash-2", "ui.recovery.deleteLocal", "ui.recovery.whyDeleteLocal"],
    variant: ["shield-check", "ui.recovery.variant", "ui.recovery.whyVariant"],
    verify: ["file-search", "ui.recovery.check", "ui.recovery.whyVerify"],
    conflict: ["git-merge", "ui.conflict.menu_item", "ui.recovery.whyConflict"],
    history: ["history", "ui.log.action_history", "ui.recovery.whyHistory"],
    recycle: ["archive-restore", "ui.recycle_bin.title", "ui.recovery.whyRecycle"],
    rename: ["pencil", "ui.log.action_rename", "ui.recovery.whyRename"],
    scan: ["scan-search", "ui.menu.inventory_sync", "ui.recovery.inventoryScope"],
    settings: ["settings", "ui.menu.settings", "ui.recovery.whySettings"],
    connect: ["plug-zap", "ui.recovery.connect", "ui.recovery.whyConnect"],
    inventory: ["list-checks", "ui.menu.inventory_sync", "ui.recovery.inventoryScope"],
    deep: ["layers", "ui.menu.full_sync", "ui.recovery.whyDeep"],
    vaultPull: ["cloud-download", "ui.tools.pull", "ui.recovery.whyVaultPull"],
    vaultPush: ["cloud-upload", "ui.tools.push", "ui.recovery.whyVaultPush"],
    sync: ["refresh-cw", "ui.menu.default_sync", "ui.recovery.whySync"],
} as const;

function inspect(plugin: FastSync, log: SyncLog) {
    const path = log.path && !isExternalDocumentPath(log.path) && normalizePath(log.path) === log.path &&
        !log.path.split("/").some(part => !part || part === ".") ? log.path : "";
    const file = path ? plugin.app.vault.getAbstractFileByPath(path) : null;
    const folder = file instanceof TFolder;
    const config = log.category === "config" || !!path && isPathInConfigSyncDirs(path, plugin);
    const conflict = !!path && (plugin.configConflictManager?.has(path) || plugin.syncState.conflictedPaths.has(path));
    const http = failedHttp(log.message);
    const connected = plugin.websocket.isAuth && plugin.websocket.isConnected();
    return { path, file, folder, config, connected, conflict, http, local: !!file,
        syncEnabled: plugin.settings.syncEnabled, readonly: plugin.settings.readonlySyncEnabled };
}

export function recoveryFor(plugin: FastSync, log: SyncLog, localConfig = false) {
    if (!isOpenIssue(log) || (log.vault && log.vault !== plugin.settings.vault)) return [];
    const state = inspect(plugin, log);
    if (log.path && !state.path) return [];
    const kind = state.path && singleKind(plugin, state.path);
    const matches = log.category === "other" || log.category === "note" && kind === "note" ||
        log.category === "attachment" && kind === "file" || log.category === "config" && kind === "setting";
    const directions = matches && state.path && !state.folder ?
        singleFileOptions(plugin, state.path, localConfig) : [];
    return recoveryChoices(log, {...state, local: state.local || localConfig}, directions);
}

async function execute(plugin: FastSync, log: SyncLog, action: Solution, button: HTMLButtonElement, modal: Modal) {
    const state = inspect(plugin, log);
    const {path, config, folder, connected} = state;
    const {vault, api: server, apiToken} = plugin.settings;
    const current = () => !plugin.unloaded && plugin.settings.vault === vault && plugin.settings.api === server &&
        plugin.settings.apiToken === apiToken && (!log.vault || log.vault === vault) && SyncLogManager.getInstance().canRecover(log);
    if (!current()) return;
    if (action === "version") return new AboutModal(plugin.app, plugin, "plugin").open();
    if (action === "push" || action === "pull") return runSingleFile(plugin, path, action, current);
    if (action === "verify") return openAttachmentCheck(plugin, path);
    if (action === "settings") return plugin.activateSettings();
    if (action === "connect") return plugin.websocket.triggerReconnect();
    if (action === "conflict" || (action === "retry" && state.conflict)) return plugin.menuManager.openConflictResolverForPath(path);
    if (action === "recycle") return new RecycleBinModal(plugin.app, plugin, /\.md$/i.test(path) || log.code === 430 ? "note" : "file").open();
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
    if (action === "vaultPull" || action === "vaultPush") {
        return plugin.menuManager.showOneWayModes(action === "vaultPull" ? "pull" : "push", button, run => {
            if (!current() || !recoveryFor(plugin, log).includes(action)) return;
            modal.close();
            run();
        });
    }
    if (action === "scan" || action === "inventory" || action === "deep" || action === "sync") {
        const [title, detail, run] = action === "deep"
            ? [$("ui.menu.full_sync"), $("ui.menu.full_sync_desc"), startupFullSync] as const
            : action === "sync" ? [$("ui.menu.default_sync"), $("ui.menu.default_sync_desc"), startupSync] as const
            : [$("ui.menu.inventory_sync"), $("ui.recovery.inventoryScope"), startupInventorySync] as const;
        return new ConfirmModal(plugin.app, title, detail, () => {
            if (current()) void run(plugin);
        }, title).open();
    }
    if (action === "deleteLocal" || action === "retryDelete") {
        if (await trashLocalAttachment(plugin, path, action, current) && current()) {
            const manager = SyncLogManager.getInstance();
            if (action === "retryDelete") {
                manager.resolveFailuresMatching((target, row) => target === path && isLocalDeleteFailure(row), vault);
            } else {
                manager.resolveFailures(["FileDeleteVariantCheckFailed"], path, vault);
            }
            showSyncNotice($("ui.recovery.trashedLocal"), 3500, {tone:"success"});
        }
        return;
    }
    if (action === "variant") {
        if (!connected) return showSyncNotice($("ui.recovery.offline"), 3500, {tone:"warning"});
        const result = await checkCanonicalAttachment(plugin, path);
        if (!current()) return;
        if (result === "keep") {
            SyncLogManager.getInstance().resolveFailures(["FileDeleteVariantCheckFailed"], path, vault);
            return showSyncNotice($("ui.log.file_delete_variant_skipped"), 5000, {tone:"success"});
        }
        return showSyncNotice($(result === "delete" ? "ui.recovery.missing" : "ui.log.file_delete_variant_check_failed"), 5000, {tone:"warning"});
    }
    return retrySingleFile(plugin, path, log.category);
}

function openSolutions(plugin: FastSync, log: SyncLog, title: string, detail: string) {
    const {api, vault, apiToken} = plugin.settings;
    const modal = new Modal(plugin.app);
    const root = modal.contentEl;
    root.addClass("fns-solutions");
    modal.setTitle($("ui.recovery.choose"));
    root.createEl("strong", {text:title});
    if (log.path) root.createEl("code", {text:log.path});
    if (detail && detail !== title) root.createDiv({text:detail, cls:"fns-solution-detail"});
    const folderHint = folderFailureHint(log, failedHttp(log.message));
    if (folderHint) root.createDiv({text:$(folderHint), cls:"fns-solution-detail"});
    if (isLocalDeleteFailure(log)) {
        root.createDiv({text:$(deleteFailureHint(displayLogMessage(log.message || "", log.path))), cls:"fns-solution-detail"});
    }
    if (["SyncFailed", "SyncTimeout", "MirrorFailed"].includes(log.action)) {
        const checks = root.createDiv("fns-solution-checks");
        checks.createEl("strong", {text:$("ui.recovery.checkFirst")});
        checks.createDiv({text:$("ui.recovery.checkService")});
        if (log.action === "SyncTimeout") checks.createDiv({text:$("ui.recovery.checkTimeout")});
        if (log.action === "MirrorFailed") checks.createDiv({text:$("ui.recovery.checkMirror")});
    }
    const list = root.createDiv("fns-solution-list");
    const current = () => !plugin.unloaded && plugin.settings.api === api && plugin.settings.vault === vault &&
        plugin.settings.apiToken === apiToken && SyncLogManager.getInstance().canRecover(log);
    const {path, config} = inspect(plugin, log);
    let local = false;
    const render = () => {
        list.empty();
        const choices = current() ? recoveryFor(plugin, log, local) : [];
        if (!choices.length) list.createDiv({text:$("ui.single.changed")});
        for (const action of choices) {
            const [icon, key, why] = labels[action];
            const button = list.createEl("button", {type:"button"});
            if (action === "deleteLocal" || action === "retryDelete") button.addClass("fns-delete-local");
            setIcon(button.createSpan(), icon);
            const copy = button.createSpan();
            copy.createEl("strong", {text:$(key)});
            copy.createEl("small", {text:$(why)});
            setIcon(button.createSpan(), "chevron-right");
            button.onclick = () => {
                if (!current() || !recoveryFor(plugin, log, local).includes(action)) return render();
                if (!["verify", "history", "recycle", "vaultPull", "vaultPush"].includes(action)) modal.close();
                void execute(plugin, log, action, button, modal).catch(error => showSyncNotice(
                    $("ui.retry.failed", { name:path || title, error:error instanceof Error ? error.message : String(error) }),
                    5000, {tone:"error"}));
            };
        }
    };
    render();
    modal.open();
    if (config && path && !path.startsWith(plugin.localStorageManager.syncPathPrefix)) {
        void plugin.app.vault.adapter.stat(path).then(stat => {
            if (stat?.type === "file" && root.isConnected && current()) { local = true; render(); }
        }).catch(() => { /* No confirmed local copy to push. */ });
    }
}

export function LogRecoveryButton({plugin, log, title, detail}: {plugin: FastSync; log: SyncLog; title: string; detail: string}) {
    const label = $("ui.recovery.resolve");
    return <button type="button" className="fns-log-retry-btn" title={label} aria-label={[label, log.path || title].join(" · ")}
        onClick={event => { event.stopPropagation(); openSolutions(plugin, log, title, detail); }}>
        <LucideIcon icon="wrench" size={12} />
        <span>{label}</span>
    </button>;
}
