import { App, Menu, Modal, normalizePath } from "obsidian";
import { createPortal } from "react-dom";
import { createRoot, Root } from "react-dom/client";
import * as React from "react";

import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { showSyncNotice } from "../lib/utils/helpers";
import { LucideIcon } from "./note-history/lucide-icon";
import { clearRenameConflictSourceByNewPath } from "../lib/sync/operator_note";
import {
    loadConflictData,
    pickConflictChoice,
    type ConflictBatchMode,
} from "../lib/ui/conflict_resolution";

export class ConflictListModal extends Modal {
    private root: Root | null = null;
    private plugin: FastSync;
    public static activeInstance: ConflictListModal | null = null;

    constructor(app: App, plugin: FastSync) {
        super(app);
        this.plugin = plugin;
    }

    onOpen() {
        // 保证全局最多只打开一个冲突列表窗口，防抖避重叠
        if (ConflictListModal.activeInstance && ConflictListModal.activeInstance !== this) {
            try {
                ConflictListModal.activeInstance.close();
            } catch {
                // Ignore error on close // 忽略关闭时的异常
            }
        }
        ConflictListModal.activeInstance = this;

        const { contentEl } = this;
        this.modalEl.setAttribute("aria-label", $("ui.menu.conflicts"));
        this.titleEl.addClass("fns-list-title");
        this.containerEl.addClass("fns-ws-clients-modal-container", "fns-list-modal"); // 复用样式，保持一致

        this.root = createRoot(contentEl);
        this.root.render(
            <ConflictListView plugin={this.plugin} titleEl={this.titleEl} />
        );
    }

    onClose() {
        if (ConflictListModal.activeInstance === this) {
            ConflictListModal.activeInstance = null;
        }
        this.containerEl.removeClass("fns-ws-clients-modal-container", "fns-list-modal");
        if (this.root) {
            this.root.unmount();
            this.root = null;
        }
        this.contentEl.empty();
    }
}

const BATCH_SCHEMES: Array<{ id: ConflictBatchMode; icon: string; labelKey: Parameters<typeof $>[0] }> = [
    { id: "local", icon: "monitor", labelKey: "ui.conflict.batch_mode_local" },
    { id: "remote", icon: "cloud", labelKey: "ui.conflict.batch_mode_remote" },
    { id: "larger", icon: "file-up", labelKey: "ui.conflict.batch_mode_larger" },
    { id: "smaller", icon: "file-down", labelKey: "ui.conflict.batch_mode_smaller" },
];

type ConflictTab = "notes" | "configs" | "attachments";
type Attachment = ReturnType<FastSync["syncOutbox"]["attachmentConflicts"]>[number];

function ChoiceStatus({plugin, path}: {plugin: FastSync; path: string}) {
    const entry = plugin.conflictChoices.get(path);
    if (!entry) return null;
    return <div className="fns-conflict-row-desc">
        {$(entry.status === "review" ? "ui.conflict.review" : entry.status === "sending" ? "ui.conflict.sending" : "ui.conflict.waiting")}
        {entry.choice.remove && " · " + $("ui.conflict.accept_remote_delete")}
        {entry.status !== "sending" && <button type="button" className="clickable-icon" onClick={event => {
            event.stopPropagation();
            void plugin.conflictChoices.cancel(path);
        }}>{$("ui.conflict.withdraw")}</button>}
    </div>;
}

function AttachmentRow({ plugin, item }: { plugin: FastSync; item: Attachment }) {
    const [confirm, setConfirm] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const resolve = async (choice: "local" | "delete") => {
        if (busy) return;
        setBusy(true);
        try {
            const result = await plugin.conflictChoices.attachment(item, choice);
            if (result === "queued" || result === "session") {
                showSyncNotice($(result === "queued" ? "ui.conflict.queued" : "ui.conflict.session"), 6500,
                    { tone: result === "queued" ? "info" : "warning" });
            } else if (result !== "sent") {
                showSyncNotice($("ui.conflict.attachment_retry"), 5000, { tone: "warning" });
            }
        } catch {
            showSyncNotice($("ui.conflict.attachment_retry"), 5000, { tone: "error" });
        } finally {
            setConfirm(false);
            setBusy(false);
        }
    };
    return <div className="fns-ws-clients-item">
        <strong style={{ overflowWrap: "anywhere" }}>{item.path}</strong>
        <ChoiceStatus plugin={plugin} path={item.path} />
        <div className="fns-conflict-row-desc">{confirm ? $("ui.conflict.attachment_confirm") : $("ui.conflict.attachment_deleted")}</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
            {confirm ? <>
                <button disabled={busy} onClick={() => setConfirm(false)}>{$("ui.button.cancel")}</button>
                <button disabled={busy} className="mod-warning" onClick={() => void resolve("delete")}>{$("ui.conflict.attachment_remove")}</button>
            </> : <>
                <button disabled={busy} className="mod-cta" onClick={() => void resolve("local")}>{$("ui.conflict.batch_mode_local")}</button>
                <button disabled={busy} onClick={() => setConfirm(true)}>{$("ui.conflict.accept_remote_delete")}</button>
            </>}
        </div>
    </div>;
}

const ConflictListView = ({ plugin, titleEl }: { plugin: FastSync; titleEl: HTMLElement }) => {
    // 动态同步笔记冲突与配置冲突列表，检测到发生解决或新增时刷新
    const [conflicts, setConflicts] = React.useState<string[]>(() => Array.from(plugin.syncState.conflictedPaths));
    const [configConflicts, setConfigConflicts] = React.useState<string[]>(() => plugin.configConflictManager?.getPaths() ?? []);
    const [attachments, setAttachments] = React.useState(() => plugin.syncOutbox?.attachmentConflicts?.() ?? []);
    const [activeTab, setActiveTab] = React.useState<ConflictTab>(() =>
        conflicts.length ? "notes" : attachments.length ? "attachments" : configConflicts.length ? "configs" : "notes");
    const [batchMode, setBatchMode] = React.useState<ConflictBatchMode>("local");
    const [, setChoiceVersion] = React.useState(plugin.conflictChoices.version);
    const [processing, setProcessing] = React.useState(false);
    const [progress, setProgress] = React.useState<{ done: number; total: number } | null>(null);
    const selectedScheme = BATCH_SCHEMES.find(scheme => scheme.id === batchMode) ?? BATCH_SCHEMES[0];

    const openSchemeMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
        const menu = new Menu();
        for (const scheme of BATCH_SCHEMES) {
            menu.addItem((item) => {
                item.setTitle($(scheme.labelKey))
                    .setIcon(scheme.icon)
                    .setChecked(batchMode === scheme.id)
                    .onClick(() => setBatchMode(scheme.id));
            });
        }
        const rect = event.currentTarget.getBoundingClientRect();
        menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
    };

    const handleBatchResolve = async () => {
        if (processing || conflicts.length === 0) return;
        const targets = Array.from(plugin.syncState.conflictedPaths).filter(path => !plugin.conflictChoices.has(path));
        if (targets.length === 0) return;
        setProcessing(true);
        let success = 0;
        let failed = 0, queued = 0, session = 0;
        try {
            let done = 0;
            for (const rawPath of targets) {
                done++;
                setProgress({ done, total: targets.length });
                const path = normalizePath(rawPath);
                if (!plugin.syncState.conflictedPaths.has(path)) continue;
                try {
                    const data = await loadConflictData(plugin, path);
                    if (plugin.conflictChoices.has(path)) continue;
                    if (!data) {
                        plugin.syncState.dropConflict(
                            path,
                            () => plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths),
                            () => plugin.statusBarManager?.updateConflictBadge()
                        );
                        clearRenameConflictSourceByNewPath?.(plugin, path);
                        failed++;
                        continue;
                    }
                    const choice = pickConflictChoice(batchMode, data);
                    const result = await plugin.conflictChoices.note(data, choice.content, { intent: choice.intent });
                    if (result === "sent") {
                        success++;
                        setConflicts(Array.from(plugin.syncState.conflictedPaths));
                    } else if (result === "queued") queued++;
                    else if (result === "session") session++;
                    else failed++;
                } catch (error) {
                    console.error("Batch conflict resolve failed:", rawPath, error);
                    failed++;
                }
            }
        } finally {
            setProcessing(false);
            setProgress(null);
        }
        if (queued || session) {
            const summary = $("ui.conflict.batch_queued", { count: String(queued + session), sent: String(success), failed: String(failed) });
            showSyncNotice(summary + (session ? " " + $("ui.conflict.session_hint", {count: String(session)}) : ""), 7500,
                {tone: session || failed ? "warning" : "info"});
        } else if (success > 0 || failed > 0) {
            showSyncNotice(failed > 0
                ? $("ui.conflict.batch_result_partial", { success: String(success), failed: String(failed) })
                : $("ui.conflict.batch_result_success", { success: String(success) }), 4000, { tone: failed > 0 ? "warning" : "success" });
        }
    };

    React.useEffect(() => {
        const timer = window.setInterval(() => {
            setChoiceVersion(plugin.conflictChoices.version);
            const current = Array.from(plugin.syncState.conflictedPaths);
            setConflicts((prev) => {
                if (current.length !== prev.length || current.some((val, idx) => val !== prev[idx])) {
                    return current;
                }
                return prev;
            });
            const files = plugin.syncOutbox?.attachmentConflicts?.() ?? [];
            setAttachments(prev => JSON.stringify(prev) === JSON.stringify(files) ? prev : files);
            const currentConfigs = plugin.configConflictManager?.getPaths() ?? [];
            setConfigConflicts((prev) => {
                if (currentConfigs.length !== prev.length || currentConfigs.some((val, idx) => val !== prev[idx])) {
                    return currentConfigs;
                }
                return prev;
            });
        }, 300);
        return () => window.clearInterval(timer);
    }, [plugin]);

    const handleResolve = async (path: string) => {
        // 在去解决冲突时不再提前强制关闭列表页，以便用户回到列表页时能继续解决其他文件的冲突
        await plugin.menuManager.openConflictResolverForPath(path);
    };

    const handleConfigResolve = async (path: string) => {
        await plugin.menuManager.openConflictResolverForPath(path);
    };

    React.useEffect(() => {
        if (activeTab === "attachments" && !attachments.length) setActiveTab(configConflicts.length ? "configs" : "notes");
    }, [activeTab, attachments.length, configConflicts.length]);

    const totalCount = conflicts.length + configConflicts.length + attachments.length;

    return (
        <div className="fns-ws-clients-view">
            {createPortal(<div className="fns-ws-clients-header">
                <div className="fns-ws-clients-title-group">
                    <LucideIcon icon="alert-triangle" size={20} style={{ color: 'var(--text-warning)' }} />
                    {$("ui.menu.conflicts")}
                </div>
                <div className="fns-ws-clients-stats-group">
                    {totalCount > 0 && (
                        <span className="fns-ws-clients-count-badge">
                            {totalCount}{$("ui.conflict.count_suffix")}
                        </span>
                    )}
                </div>
            </div>, titleEl)}

            <div className="fns-conflict-tabs" role="tablist" aria-label={$("ui.conflict.tabs_label")}>
                <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "notes"}
                    className={`fns-conflict-tab${activeTab === "notes" ? " is-active" : ""}`}
                    onClick={() => setActiveTab("notes")}
                >
                    <LucideIcon icon="file-warning" size={15} />
                    <span>{$("ui.conflict.tab_notes")}</span>
                    <span className="fns-conflict-tab-count">{conflicts.length}</span>
                </button>
                <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "configs"}
                    className={`fns-conflict-tab${activeTab === "configs" ? " is-active" : ""}`}
                    onClick={() => setActiveTab("configs")}
                >
                    <LucideIcon icon="settings-2" size={15} />
                    <span>{$("ui.conflict.tab_configs")}</span>
                    <span className="fns-conflict-tab-count">{configConflicts.length}</span>
                </button>
                {attachments.length > 0 && <button type="button" role="tab"
                    aria-selected={activeTab === "attachments"}
                    className={`fns-conflict-tab${activeTab === "attachments" ? " is-active" : ""}`}
                    onClick={() => setActiveTab("attachments")}>
                    <LucideIcon icon="paperclip" size={15} />
                    <span>{$("ui.conflict.tab_attachments")}</span>
                    <span className="fns-conflict-tab-count">{attachments.length}</span>
                </button>}
            </div>

            {activeTab === "notes" && conflicts.length > 0 && (
                <div className="fns-conflict-batch-bar" role="group" aria-label={$("ui.conflict.batch_group")}>
                    <div className="fns-conflict-batch-scheme">
                        <button
                            type="button"
                            className="fns-conflict-scheme-trigger"
                            onClick={openSchemeMenu}
                            disabled={processing}
                            aria-haspopup="menu"
                            title={$("ui.conflict.batch_scheme_label")}
                        >
                            <LucideIcon icon={selectedScheme.icon} size={15} className="fns-conflict-scheme-icon" />
                            <span className="fns-conflict-scheme-text">{$(selectedScheme.labelKey)}</span>
                            <LucideIcon icon="chevron-down" size={13} />
                        </button>
                        <button
                            type="button"
                            className="fns-conflict-batch-apply mod-cta"
                            onClick={() => { void handleBatchResolve(); }}
                            disabled={processing || !conflicts.some(path => !plugin.conflictChoices.has(path))}
                            title={$("ui.conflict.batch_process_title")}
                        >
                            <LucideIcon icon={processing ? "loader-2" : "check-check"} size={15} className={processing ? "fns-conflict-spin" : ""} />
                            <span>
                                {processing && progress
                                    ? $("ui.conflict.batch_processing_progress", { done: String(progress.done), total: String(progress.total) })
                                    : $("ui.conflict.batch_process")}
                            </span>
                        </button>
                    </div>
                </div>
            )}

            <div className="fns-ws-clients-list">
                {activeTab === "attachments" ? attachments.map(item =>
                    <AttachmentRow key={JSON.stringify(item)} item={item} plugin={plugin} />
                ) : activeTab === "notes" ? (
                    conflicts.length === 0 ? (
                        <div className="fns-ws-clients-empty-state">
                            <div className="fns-empty-state fns-padding-60 fns-text-center fns-muted-text">
                                <div className="fns-margin-b-15 fns-opacity-6" style={{ color: 'var(--text-success)' }}>
                                    <LucideIcon icon="check-circle" size={48} />
                                </div>
                                <div className="fns-font-lg">
                                    {$("ui.conflict.empty")}
                                </div>
                            </div>
                        </div>
                    ) : (
                        conflicts.map((path) => {
                            const fileName = path.split(/[\\/]/).pop() || "";
                            return (
                                <div
                                    key={path}
                                    className="fns-ws-clients-item mod-clickable"
                                    onClick={() => { void handleResolve(path); }}
                                    style={{ cursor: 'pointer' }}
                                >
                                    <div className="fns-ws-clients-item-top">
                                        <div className="fns-ws-clients-item-main">
                                            <div className="fns-ws-clients-item-icon-wrapper">
                                                <LucideIcon icon="file-warning" size={16} style={{ color: 'var(--text-warning)' }} />
                                            </div>
                                            <div className="fns-ws-clients-item-identity">
                                                <div className="fns-ws-clients-item-name-row" style={{ fontWeight: 'bold' }}>
                                                    <span className="fns-conflict-kind-tag is-note">{$("ui.conflict.tab_notes")}</span>
                                                    {fileName}
                                                </div>
                                                <div className="fns-ws-clients-item-address-line">
                                                    {path}
                                                </div>
                                                <ChoiceStatus plugin={plugin} path={path} />
                                            </div>
                                        </div>
                                        <div className="fns-conflict-item-actions">
                                            <button
                                                type="button"
                                                className="fns-conflict-remove-btn"
                                                disabled={plugin.conflictChoices.has(path)}
                                                aria-label={$("ui.conflict.remove_from_list")}
                                                title={$("ui.conflict.remove_from_list")}
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    plugin.menuManager.removeConflictedPath(path);
                                                    setConflicts(Array.from(plugin.syncState.conflictedPaths));
                                                }}
                                            >
                                                <LucideIcon icon="x" size={14} />
                                                <span>{$("ui.conflict.remove_from_list")}</span>
                                            </button>
                                            <button
                                                type="button"
                                                className="fns-ws-clients-item-type-tag fns-conflict-resolve-btn"
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    void handleResolve(path);
                                                }}
                                            >
                                                {$("ui.conflict.resolve_btn")}
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            );
                        })
                    )
                ) : (
                    configConflicts.length === 0 ? (
                        <div className="fns-ws-clients-empty-state">
                            <div className="fns-empty-state fns-padding-60 fns-text-center fns-muted-text">
                                <div className="fns-margin-b-15 fns-opacity-6" style={{ color: 'var(--text-success)' }}>
                                    <LucideIcon icon="check-circle" size={48} />
                                </div>
                                <div className="fns-font-lg">
                                    {$("ui.conflict.empty_config")}
                                </div>
                            </div>
                        </div>
                    ) : (
                        configConflicts.map((path) => {
                            const fileName = path.split(/[\\/]/).pop() || "";
                            const record = plugin.configConflictManager?.getLoaded(path);
                            return (
                                <div
                                    key={path}
                                    className="fns-ws-clients-item mod-clickable"
                                    onClick={() => { void handleConfigResolve(path); }}
                                    style={{ cursor: 'pointer' }}
                                >
                                    <div className="fns-ws-clients-item-top">
                                        <div className="fns-ws-clients-item-main">
                                            <div className="fns-ws-clients-item-icon-wrapper">
                                                <LucideIcon icon="file-cog" size={16} style={{ color: 'var(--color-orange)' }} />
                                            </div>
                                            <div className="fns-ws-clients-item-identity">
                                                <div className="fns-ws-clients-item-name-row" style={{ fontWeight: 'bold' }}>
                                                    <span className="fns-conflict-kind-tag is-config">{$("ui.conflict.tab_configs")}</span>
                                                    {fileName}
                                                </div>
                                                <div className="fns-ws-clients-item-address-line">
                                                    {path}
                                                </div>
                                                <ChoiceStatus plugin={plugin} path={path} />
                                                <div className="fns-conflict-row-desc">
                                                    {record?.remoteDeleted
                                                        ? $("ui.conflict.config_row_deleted_desc")
                                                        : $("ui.conflict.config_row_desc")}
                                                </div>
                                            </div>
                                        </div>
                                        <button
                                            type="button"
                                            className="fns-ws-clients-item-type-tag fns-conflict-resolve-btn"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                void handleConfigResolve(path);
                                            }}
                                        >
                                            {$("ui.conflict.resolve_btn")}
                                        </button>
                                    </div>
                                </div>
                            );
                        })
                    )
                )}
            </div>
        </div>
    );
};
