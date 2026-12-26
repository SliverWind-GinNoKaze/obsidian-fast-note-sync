import { historyText } from "../../lib/ui/history_text";
import * as React from "react";

import { NoteHistoryItem, HttpApiService, NoteHistoryDetail as NoteHistoryDetailData } from "../../lib/api/http_api_service";
import { ConflictResolveModal, type HistorySide } from "../conflict-resolve-modal";
import { HistoryDetail } from "./history-detail";
import { LucideIcon } from "./lucide-icon";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { showSyncNotice, dumpError } from "../../lib/utils/helpers";
import { ConfirmModal } from "../confirm-modal";


interface HistoryViewProps {
    plugin: FastSync;
    filePath: string;
    kind?: "note" | "setting";
}

export const HistoryView: React.FC<HistoryViewProps> = ({ plugin, filePath, kind = "note" }) => {
    const [historyList, setHistoryList] = React.useState<NoteHistoryItem[]>([]);
    const [selectedHistory, setSelectedHistory] = React.useState<NoteHistoryDetailData | null>(null);
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState<string | null>(null);
    const [showOnlyDiff, setShowOnlyDiff] = React.useState(false);
    const [showOriginal, setShowOriginal] = React.useState(false);
    const [page, setPage] = React.useState(1);
    const [totalRows, setTotalRows] = React.useState(0);
    const pageSize = 5;
    const service = React.useMemo(() => new HttpApiService(plugin), [plugin]);
    const isMountedRef = React.useRef(true);
    const listReqSeqRef = React.useRef(0);
    const detailReqSeqRef = React.useRef(0);
    const listAbortRef = React.useRef<AbortController | null>(null);

    React.useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
            listAbortRef.current?.abort();
            listAbortRef.current = null;
        };
    }, []);

    const loadHistory = React.useCallback(async (targetPage = 1) => {
        listAbortRef.current?.abort();
        const controller = new AbortController();
        listAbortRef.current = controller;
        const reqSeq = ++listReqSeqRef.current;

        try {
            setLoading(true);
            setError(null);
            const data = kind === "setting"
                ? await service.getSettingHistoryList(filePath, targetPage, pageSize)
                : await service.getNoteHistoryList(filePath, targetPage, pageSize);
            if (!isMountedRef.current || controller.signal.aborted || reqSeq !== listReqSeqRef.current) return;
            setHistoryList(data?.list || []);
            setTotalRows(data?.totalRows || 0);
            setPage(targetPage);
        } catch (e) {
            if (!isMountedRef.current || controller.signal.aborted || reqSeq !== listReqSeqRef.current) return;
            dumpError("loadHistory error:", e);
            const errorMessage = e instanceof Error ? e.message : $("ui.history.load_failed");
            setError(errorMessage);
        } finally {
            if (isMountedRef.current && reqSeq === listReqSeqRef.current) {
                setLoading(false);
            }
        }
    }, [filePath, kind, service]);

    React.useEffect(() => {
        void loadHistory(1);
    }, [loadHistory]);

    const totalPages = Math.ceil(totalRows / pageSize) || 1;

    const [base, setBase] = React.useState<NoteHistoryItem | null>(null);
    const [comparing, setComparing] = React.useState(false);
    const restoringRef = React.useRef(false);
    const { api, vault: vaultName, apiToken } = React.useRef({ api: plugin.settings.api, vault: plugin.settings.vault, apiToken: plugin.settings.apiToken }).current;
    const inScope = () => isMountedRef.current && api === plugin.settings.api &&
        vaultName === plugin.settings.vault && apiToken === plugin.settings.apiToken;
    const detailFor = (id: number) => kind === "setting"
        ? service.getSettingHistoryDetail(id) : service.getNoteHistoryDetail(id);

    const handleView = async (id: number) => {
        const reqSeq = ++detailReqSeqRef.current;
        try {
            const detail = await detailFor(id);
            if (!isMountedRef.current || reqSeq !== detailReqSeqRef.current) return;
            setSelectedHistory({ ...detail, content: historyText(detail, kind, "before") });
        } catch {
            if (isMountedRef.current) showSyncNotice($("ui.history.load_failed"), 4000, {tone:"error"});
        }
    };

    const compare = async (other?: NoteHistoryItem) => {
        if (!base || comparing) return;
        setComparing(true);
        try {
            const vault = plugin.app.vault;
            const file = vault.getFileByPath(filePath);
            const versionText = async (id: number) => historyText(await detailFor(id), kind, "after");
            const [first, second] = await Promise.all([
                versionText(base.id),
                other ? versionText(other.id)
                    : file ? vault.read(file) : vault.adapter.read(filePath)
            ]);
            if (!isMountedRef.current) return;
            if (typeof second !== "string") throw Error();
            if (!inScope()) throw Error();
            const version = (item: NoteHistoryItem): HistorySide => ({
                label: "v" + item.version,
                mtime: Date.parse(item.createdAt),
                clientName: item.clientName,
                restore: close => handleRestore(item, close),
            });
            const currentTime = other ? undefined : file?.stat.mtime ?? (await vault.adapter.stat(filePath))?.mtime;
            if (!inScope()) return;
            ConflictResolveModal.openHistory(plugin, first, second, {
                path: filePath,
                local: version(base),
                remote: other ? version(other) : { label: $("ui.history.current"), mtime: currentTime, clientName: plugin.getClientName() },
            });
        } catch {
            if (isMountedRef.current) showSyncNotice($("ui.history.load_failed"), 4000, {tone:"error"});
        } finally {
            if (isMountedRef.current) setComparing(false);
        }
    };

    const handleRestore = (item: NoteHistoryItem, onRestored?: () => void) => {
        const { id, version } = item;
        const confirmText = kind === "setting"
            ? $("ui.history.setting_restore_confirm")
            : $("ui.history.restore_confirm");
        new ConfirmModal(plugin.app, $("ui.history.restore") + " v" + version, filePath + "\n\n" + confirmText, () => {
            if (restoringRef.current || !inScope()) return;
            restoringRef.current = true;
            void (async () => {
                try {
                    if (isMountedRef.current) setLoading(true);
                    const success = kind === "setting"
                        ? await service.restoreSettingVersion(id)
                        : await service.restoreNoteVersion(id);
                    if (!isMountedRef.current) return;
                    if (success) {
                        onRestored?.();
                        setSelectedHistory(null);
                        setBase(null);
                        showSyncNotice($("ui.history.restore_success"), 2500, { tone: "success" });
                        await loadHistory(page);
                    }
                } catch (e) {
                    dumpError("handleRestore error:", e);
                } finally {
                    restoringRef.current = false;
                    if (isMountedRef.current) setLoading(false);
                }
            })();
        }).open();
    };

    const getClientIcon = (clientName: string) => {
        const name = (clientName || "Unknown").toLowerCase();
        if (name.includes("web")) return "globe";
        if (name.includes("mac")) return "laptop";
        if (name.includes("win") || name.includes("iwin")) return "monitor";
        if (name.includes("android")) return "bot";
        if (name.includes("ios") || name.includes("os")) return "smartphone";
        return "help-circle";
    };

    return (
        <div className={`note-history-view ${selectedHistory ? "has-selection" : "no-selection"}`}>
            {base && <div className="fns-compare-tools">
                <div className="fns-compare-tools-info">
                    <strong className="fns-compare-badge">v{base.version}</strong>
                    <span className="fns-compare-hint">{$("ui.history.choose")}</span>
                </div>
                <div className="fns-compare-tools-actions">
                    <button className="fns-compare-current-btn" disabled={comparing} onClick={() => void compare()}>{$("ui.history.current")}</button>
                    <button className="fns-compare-cancel-btn" disabled={comparing} onClick={() => setBase(null)}>{$("ui.button.cancel")}</button>
                </div>
            </div>}
            <div className="history-list-section">
                <div className="history-table-container">
                    <table className="history-table">
                        <thead>
                            <tr>
                                <th>{$("ui.history.version")}</th>
                                <th>{$("ui.history.client")}</th>
                                <th>{$("ui.history.device_name")}</th>
                                <th>{$("ui.history.time")}</th>
                                <th>{$("ui.history.action")}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {error ? (
                                <tr>
                                    <td colSpan={5} className="state error-state">
                                        <span>{error}</span>
                                    </td>
                                </tr>
                            ) : loading ? (
                                <tr>
                                    <td colSpan={5} className="state">{$("ui.history.loading")}</td>
                                </tr>
                            ) : historyList.length > 0 ? (
                                historyList.map(item => (
                                    <tr key={item.id} className={selectedHistory?.id === item.id ? "is-selected" : ""}>
                                        <td>v{item.version}</td>
                                        <td>
                                            <div className="fns-tooltip-container" style={{ cursor: 'help' }}>
                                                <span className="fns-badge">{item.clientType || item.clientName || $("ui.common.na")}</span>
                                                <LucideIcon icon={getClientIcon(item.clientName)} size={14} />
                                                <div className="fns-tooltip">
                                                    <div className="fns-tooltip-row">
                                                        <span className="fns-tooltip-label">{$("ui.system.wsClientName")}</span>
                                                        <span className="fns-tooltip-value" style={{ textTransform: 'capitalize' }}>{item.clientType || $("ui.common.na")}</span>
                                                    </div>
                                                    <div className="fns-tooltip-row">
                                                        <span className="fns-tooltip-label">{$("ui.history.version")}</span>
                                                        <span className="fns-tooltip-value" style={{ fontFamily: 'var(--font-monospace)' }}>{item.clientVersion ? `v${item.clientVersion}` : $("ui.common.na")}</span>
                                                    </div>
                                                    <div className="fns-tooltip-row">
                                                        <span className="fns-tooltip-label">{$("ui.common.name")}</span>
                                                        <span className="fns-tooltip-value">{item.clientName || $("ui.common.na")}</span>
                                                    </div>
                                                </div>
                                            </div>
                                        </td>
                                        <td>{item.clientName || $("ui.common.na")}</td>
                                        <td>{item.createdAt}</td>
                                        <td>
                                            <div className="history-actions">
                                                <button className="view-btn" onClick={() => { void handleView(item.id); }}>
                                                    <LucideIcon icon="eye" size={14} />
                                                    {$("ui.history.view")}
                                                </button>
                                                <button className="view-btn" disabled={comparing || base?.id === item.id}
                                                    onClick={() => base ? void compare(item) : setBase(item)}>
                                                    <LucideIcon icon="git-compare" size={14} />
                                                    {$("ui.history.compare")}
                                                </button>
                                                <button className="restore-btn" onClick={() => { handleRestore(item); }}>
                                                    <LucideIcon icon="rotate-ccw" size={14} />
                                                    {$("ui.history.restore")}
                                                </button>
                                            </div>
                                        </td>
                                    </tr>
                                ))
                            ) : (
                                <tr>
                                    <td colSpan={5} className="state">{$("ui.history.no_history")}</td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>

                <div className="history-pagination">
                    <button
                        className="pagination-btn"
                        disabled={page <= 1 || loading}
                        onClick={() => { void loadHistory(page - 1); }}
                        title={$("ui.history.page_prev")}
                    >
                        <LucideIcon icon="chevron-left" size={14} />
                    </button>
                    <span className="pagination-info">
                        {$("ui.history.page_info")
                            .replace("{page}", page.toString())
                            .replace("{total}", totalPages.toString())}
                    </span>
                    <button
                        className="pagination-btn"
                        disabled={page >= totalPages || loading}
                        onClick={() => { void loadHistory(page + 1); }}
                        title={$("ui.history.page_next")}
                    >
                        <LucideIcon icon="chevron-right" size={14} />
                    </button>
                </div>
            </div>

            {selectedHistory && (
                <div className="history-detail-section">
                    <div className="detail-controls">
                        <div className="detail-title">
                            <LucideIcon icon="file-diff" size={16} className="title-icon" />
                            {$("ui.history.version")} v{selectedHistory.version} {$("ui.history.diff")}
                            <span className="type-badge badge-add">{$("ui.history.added")}</span>
                            <span className="type-badge badge-delete">{$("ui.history.deleted")}</span>
                        </div>
                        <div className="detail-toggles">
                            <label className="detail-toggle-item">
                                <input
                                    type="checkbox"
                                    checked={showOnlyDiff}
                                    onChange={(e) => {
                                        setShowOnlyDiff(e.target.checked);
                                        if (e.target.checked) setShowOriginal(false);
                                    }}
                                />
                                {$("ui.history.diff_only")}
                            </label>
                            <label className="detail-toggle-item">
                                <input
                                    type="checkbox"
                                    checked={showOriginal}
                                    onChange={(e) => {
                                        setShowOriginal(e.target.checked);
                                        if (e.target.checked) setShowOnlyDiff(false);
                                    }}
                                />
                                {$("ui.history.content_pre")}
                            </label>
                        </div>
                    </div>
                    <div className="history-detail-container">
                        <HistoryDetail
                            content={selectedHistory.content}
                            diffs={selectedHistory.diffs}
                            showOnlyDiff={showOnlyDiff}
                            showOriginal={showOriginal}
                            path={selectedHistory.path}
                        />
                    </div>
                </div>
            )}
        </div>
    );
};
