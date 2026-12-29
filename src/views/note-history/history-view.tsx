import { showFileActions } from "../file-actions";
import { historyText } from "../../lib/ui/history_text";
import * as React from "react";

import { NoteHistoryItem, HttpApiService, NoteHistoryDetail as NoteHistoryDetailData } from "../../lib/api/http_api_service";
import { ConflictResolveModal, type HistorySide, type HistoryVersionOption } from "../conflict-resolve-modal";
import { HistoryDetail } from "./history-detail";
import { HistoryPreview } from "./history-preview";
import { LucideIcon } from "./lucide-icon";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { showSyncNotice, dumpError } from "../../lib/utils/helpers";
import { ConfirmModal } from "../confirm-modal";


type SortKey = "version" | "client" | "device" | "time";

const sortValue = (item: NoteHistoryItem, key: SortKey): number | string => {
    switch (key) {
        case "version": return item.version;
        case "client": return (item.clientType || item.clientName || "").toLowerCase();
        case "device": return (item.clientName || "").toLowerCase();
        case "time": return Date.parse(item.createdAt) || 0;
    }
};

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
    const [viewMode, setViewMode] = React.useState<"diff" | "preview">("diff");
    const isMarkdown = /\.(md|markdown)$/i.test(filePath);
    const [page, setPage] = React.useState(1);
    const [pageInput, setPageInput] = React.useState("1");
    const [totalRows, setTotalRows] = React.useState(0);
    const [selectedItem, setSelectedItem] = React.useState<NoteHistoryItem | null>(null);
    // 排序：点击列头在升/降序间切换；排序时一次性载入全部记录并在本地分页
    // Sorting: clicking a header toggles asc/desc; all rows are loaded once and paged locally
    const [sort, setSort] = React.useState<{ key: SortKey; dir: "asc" | "desc" } | null>(null);
    const sortRef = React.useRef(sort);
    sortRef.current = sort;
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

    const loadHistory = React.useCallback(async (targetPage = 1, sorting = sortRef.current !== null) => {
        listAbortRef.current?.abort();
        const controller = new AbortController();
        listAbortRef.current = controller;
        const reqSeq = ++listReqSeqRef.current;

        try {
            setLoading(true);
            setError(null);
            const fetchPage = (p: number, size: number) => kind === "setting"
                ? service.getSettingHistoryList(filePath, p, size, controller.signal)
                : service.getNoteHistoryList(filePath, p, size, controller.signal);
            let list: NoteHistoryItem[];
            let total: number;
            if (sorting) {
                const bulk = 100;
                const first = await fetchPage(1, bulk);
                list = first?.list || [];
                total = first?.totalRows || list.length;
                for (let p = 2; list.length < total && p <= Math.ceil(total / bulk); p++) {
                    const more = await fetchPage(p, bulk);
                    if (!more?.list?.length) break;
                    list = list.concat(more.list);
                }
            } else {
                const data = await fetchPage(targetPage, pageSize);
                list = data?.list || [];
                total = data?.totalRows || 0;
            }
            if (!isMountedRef.current || controller.signal.aborted || reqSeq !== listReqSeqRef.current) return;
            setHistoryList(list);
            setTotalRows(sorting ? list.length : total);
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

    const pageRows = (): NoteHistoryItem[] => {
        if (!sort) return historyList;
        const factor = sort.dir === "asc" ? 1 : -1;
        const sorted = [...historyList].sort((a, b) => {
            const x = sortValue(a, sort.key), y = sortValue(b, sort.key);
            const order = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
            return (order || a.version - b.version) * factor;
        });
        return sorted.slice((page - 1) * pageSize, page * pageSize);
    };
    const rows = pageRows();

    const goPage = (target: number) => {
        if (sort) setPage(target);
        else void loadHistory(target);
    };

    const toggleSort = (key: SortKey) => {
        const next = { key, dir: sort?.key === key && sort.dir === "asc" ? "desc" as const : "asc" as const };
        const wasSorting = sort !== null;
        setSort(next);
        sortRef.current = next;
        setPage(1);
        if (!wasSorting) void loadHistory(1, true);
    };

    const sortColumns: Array<{ key: SortKey; label: string }> = [
        { key: "version", label: $("ui.history.version") },
        { key: "client", label: $("ui.history.client") },
        { key: "device", label: $("ui.history.device_name") },
        { key: "time", label: $("ui.history.time") },
    ];
    const sortIcon = (key: SortKey) => sort?.key !== key ? "arrow-up-down" : sort.dir === "asc" ? "arrow-up" : "arrow-down";
    const ariaSort = (key: SortKey): "none" | "ascending" | "descending" =>
        sort?.key !== key ? "none" : sort.dir === "asc" ? "ascending" : "descending";

    React.useEffect(() => {
        setPageInput(String(page));
    }, [page]);

    const pageInfoTemplate = $("ui.history.page_info");
    const [pagePrefix = "", pageSuffixTemplate = ""] = pageInfoTemplate.split("{page}");
    const pageSuffix = pageSuffixTemplate.replace("{total}", String(totalPages));
    const commitPageInput = () => {
        const parsed = Number.parseInt(pageInput, 10);
        if (!Number.isFinite(parsed)) {
            setPageInput(String(page));
            return;
        }
        const target = Math.min(Math.max(parsed, 1), totalPages);
        setPageInput(String(target));
        if (target !== page && !loading) goPage(target);
    };

    const [base, setBase] = React.useState<NoteHistoryItem | null>(null);
    const [comparing, setComparing] = React.useState(false);
    const restoringRef = React.useRef(false);
    const { api, vault: vaultName, apiToken } = React.useRef({ api: plugin.settings.api, vault: plugin.settings.vault, apiToken: plugin.settings.apiToken }).current;
    const inScope = () => isMountedRef.current && api === plugin.settings.api &&
        vaultName === plugin.settings.vault && apiToken === plugin.settings.apiToken;
    const detailFor = (id: number) => kind === "setting"
        ? service.getSettingHistoryDetail(id) : service.getNoteHistoryDetail(id);

    const handleView = async (item: NoteHistoryItem) => {
        const reqSeq = ++detailReqSeqRef.current;
        try {
            const detail = await detailFor(item.id);
            if (!isMountedRef.current || reqSeq !== detailReqSeqRef.current) return;
            setSelectedItem(item);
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
            const detailCache = new Map<number, Promise<string>>();
            const versionText = (id: number) => {
                let cached = detailCache.get(id);
                if (!cached) {
                    cached = detailFor(id).then(d => historyText(d, kind, "after"));
                    detailCache.set(id, cached);
                }
                return cached;
            };
            const fetchAllVersions = async (): Promise<NoteHistoryItem[]> => {
                if (historyList.length >= totalRows && historyList.length > 0) return historyList;
                const fetchPage = (p: number, size: number) => kind === "setting"
                    ? service.getSettingHistoryList(filePath, p, size)
                    : service.getNoteHistoryList(filePath, p, size);
                const bulk = 100;
                const first = await fetchPage(1, bulk);
                let all = first?.list || [];
                const total = first?.totalRows || all.length;
                for (let p = 2; all.length < total && p <= Math.ceil(total / bulk); p++) {
                    const more = await fetchPage(p, bulk);
                    if (!more?.list?.length) break;
                    all = all.concat(more.list);
                }
                return all.length ? all : historyList;
            };
            const readCurrent = async (): Promise<{ content: string; side: HistorySide }> => {
                const liveFile = vault.getFileByPath(filePath);
                const content = liveFile ? await vault.read(liveFile) : await vault.adapter.read(filePath);
                if (typeof content !== "string") throw Error();
                const mtime = liveFile?.stat.mtime ?? (await vault.adapter.stat(filePath))?.mtime;
                return { content, side: { label: $("ui.history.current"), mtime, clientName: plugin.getClientName() } };
            };
            const [first, secondRes, allItems] = await Promise.all([
                versionText(base.id),
                other ? versionText(other.id).then(content => ({ content, side: undefined as HistorySide | undefined })) : readCurrent(),
                fetchAllVersions().catch(() => historyList),
            ]);
            if (!isMountedRef.current) return;
            if (!inScope()) throw Error();
            const version = (item: NoteHistoryItem): HistorySide => ({
                label: "v" + item.version,
                mtime: Date.parse(item.createdAt),
                clientName: item.clientName,
                restore: close => handleRestore(item, close),
            });
            const byId = new Map<string, NoteHistoryItem>();
            const merged = [...allItems];
            for (const must of [base, ...(other ? [other] : [])]) {
                if (!merged.some(i => i.id === must.id)) merged.push(must);
            }
            merged.sort((a, b) => b.version - a.version);
            for (const item of merged) byId.set(String(item.id), item);
            const formatOptionDate = (iso?: string) => {
                if (!iso) return "";
                const ts = Date.parse(iso);
                if (!Number.isFinite(ts)) return iso;
                const d = new Date(ts);
                const pad = (n: number) => String(n).padStart(2, "0");
                return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
            };
            const options: HistoryVersionOption[] = [
                { id: "current", label: $("ui.history.current"), detailLabel: $("ui.history.current") },
                ...merged.map(item => {
                    const meta = [formatOptionDate(item.createdAt), item.clientName].filter(Boolean).join(" · ");
                    return {
                        id: String(item.id),
                        label: `v${item.version}`,
                        detailLabel: meta ? `v${item.version} · ${meta}` : `v${item.version}`,
                        mtime: Date.parse(item.createdAt),
                        clientName: item.clientName,
                    };
                }),
            ];
            const loadSide = async (id: string): Promise<{ content: string; side: HistorySide } | null> => {
                if (id === "current") return await readCurrent();
                const item = byId.get(id);
                if (!item) return null;
                const content = await versionText(item.id);
                return { content, side: version(item) };
            };
            ConflictResolveModal.openHistory(plugin, first, secondRes.content, {
                path: filePath,
                local: version(base),
                remote: other ? version(other) : (secondRes.side ?? { label: $("ui.history.current"), mtime: file?.stat.mtime, clientName: plugin.getClientName() }),
                options,
                localId: String(base.id),
                remoteId: other ? String(other.id) : "current",
                loadSide,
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
                        setSelectedItem(null);
                        setBase(null);
                        showSyncNotice($("ui.history.restore_success"), 2500, { tone: "success" });
                        await loadHistory(page, sortRef.current !== null);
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
        <div className={`note-history-view ${selectedHistory ? "is-detail" : "no-selection"}`}>
            {!selectedHistory && base && <div className="fns-compare-tools">
                <div className="fns-compare-tools-info">
                    <strong className="fns-compare-badge">v{base.version}</strong>
                    <span className="fns-compare-hint">{$("ui.history.choose")}</span>
                </div>
                <div className="fns-compare-tools-actions">
                    <button className="fns-compare-current-btn" disabled={comparing} onClick={() => void compare()}>{$("ui.history.current")}</button>
                    <button className="fns-compare-cancel-btn" disabled={comparing} onClick={() => setBase(null)}>{$("ui.button.cancel")}</button>
                </div>
            </div>}
            {!selectedHistory && <div className="history-list-section">
                <div className="history-sort-bar">
                    {sortColumns.map(col => (
                        <button key={col.key} type="button" className={`history-sort-chip ${sort?.key === col.key ? "is-sorted" : ""}`} onClick={() => toggleSort(col.key)}>
                            {col.label}
                            <LucideIcon icon={sortIcon(col.key)} size={12} />
                        </button>
                    ))}
                </div>
                <div className="history-table-container">
                    <table className="history-table">
                        <thead>
                            <tr>
                                {sortColumns.map(col => (
                                    <th key={col.key} aria-sort={ariaSort(col.key)} className={`history-sortable ${sort?.key === col.key ? "is-sorted" : ""}`}>
                                        <button type="button" className="history-sort-btn" onClick={() => toggleSort(col.key)}>
                                            {col.label}
                                            <LucideIcon icon={sortIcon(col.key)} size={13} />
                                        </button>
                                    </th>
                                ))}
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
                            ) : rows.length > 0 ? (
                                rows.map(item => (
                                    <tr key={item.id} className={selectedItem?.id === item.id ? "is-selected" : ""}>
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
                                                <button className="view-btn" onClick={() => { void handleView(item); }}>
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
                                    <td colSpan={5} className="state">{$("ui.history.no_history")}
                                        <button type="button" className="fns-empty-actions" onClick={event => {
                                            const anchor = event.currentTarget;
                                            void plugin.app.vault.adapter.stat(filePath).catch(() => null).then(stat => {
                                                if (anchor.isConnected) showFileActions(plugin, filePath, anchor, stat?.type === "file");
                                            });
                                        }}>{$("ui.single.menu")}</button>
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>

                <div className="history-pagination">
                    <button
                        className="pagination-btn"
                        disabled={page <= 1 || loading}
                        onClick={() => goPage(page - 1)}
                        title={$("ui.history.page_prev")}
                    >
                        <LucideIcon icon="chevron-left" size={14} />
                    </button>
                    <span className="pagination-info">
                        {pagePrefix.trim() && <span>{pagePrefix.trim()}</span>}
                        <input
                            type="number"
                            className="pagination-input"
                            min={1}
                            max={totalPages}
                            step={1}
                            inputMode="numeric"
                            value={pageInput}
                            disabled={loading || totalPages <= 1}
                            aria-label={pageInfoTemplate
                                .replace("{page}", page.toString())
                                .replace("{total}", totalPages.toString())}
                            onChange={(e) => setPageInput(e.target.value)}
                            onBlur={commitPageInput}
                            onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                    e.currentTarget.blur();
                                } else if (e.key === "Escape") {
                                    setPageInput(String(page));
                                    e.currentTarget.blur();
                                }
                            }}
                        />
                        {pageSuffix.trim() && <span>{pageSuffix.trim()}</span>}
                    </span>
                    <button
                        className="pagination-btn"
                        disabled={page >= totalPages || loading}
                        onClick={() => goPage(page + 1)}
                        title={$("ui.history.page_next")}
                    >
                        <LucideIcon icon="chevron-right" size={14} />
                    </button>
                </div>
            </div>}

            {selectedHistory && (
                <div className="history-detail-section">
                    <div className="detail-controls">
                        <div className="detail-title">
                            <button className="detail-back-btn clickable-icon" aria-label={$("ui.history.back")} title={$("ui.history.back")}
                                onClick={() => { setSelectedHistory(null); setSelectedItem(null); }}>
                                <LucideIcon icon="arrow-left" size={18} />
                            </button>
                            <span className="title-icon-wrap"><LucideIcon icon="file-diff" size={16} className="title-icon" /></span>
                            <span className="detail-title-text">
                                {$("ui.history.version")} v{selectedHistory.version}{viewMode === "diff" ? " " + $("ui.history.diff") : ""}
                            </span>
                            {viewMode === "diff" && <>
                                <span className="type-badge badge-add">{$("ui.history.added")}</span>
                                <span className="type-badge badge-delete">{$("ui.history.deleted")}</span>
                            </>}
                            <div className="conflict-mode-switch">
                                <button type="button" className={`conflict-mode-btn ${viewMode === "diff" ? "is-active" : ""}`}
                                    aria-pressed={viewMode === "diff"} onClick={() => setViewMode("diff")}>
                                    <LucideIcon icon="git-compare" size={14} />
                                    {$("ui.history.mode_diff")}
                                </button>
                                <button type="button" className={`conflict-mode-btn ${viewMode === "preview" ? "is-active" : ""}`}
                                    aria-pressed={viewMode === "preview"} onClick={() => setViewMode("preview")}>
                                    <LucideIcon icon={isMarkdown ? "file-text" : "code"} size={14} />
                                    {isMarkdown ? $("ui.history.mode_markdown") : $("ui.history.mode_code")}
                                </button>
                            </div>
                        </div>
                        <div className="detail-toggles">
                            {viewMode === "diff" && <>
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
                            </>}
                            {selectedItem && (
                                <>
                                    <button className="view-btn detail-action-btn" onClick={() => { setBase(selectedItem); setSelectedHistory(null); setSelectedItem(null); }}>
                                        <LucideIcon icon="git-compare" size={14} />
                                        {$("ui.history.pick_target")}
                                    </button>
                                    <button className="restore-btn detail-action-btn" onClick={() => { handleRestore(selectedItem); }}>
                                        <LucideIcon icon="rotate-ccw" size={14} />
                                        {$("ui.history.restore")}
                                    </button>
                                </>
                            )}
                        </div>
                    </div>
                    <div className="history-detail-container">
                        {viewMode === "preview" ? (
                            <HistoryPreview
                                plugin={plugin}
                                content={selectedHistory.content}
                                path={selectedHistory.path || filePath}
                                markdown={isMarkdown}
                            />
                        ) : (
                            <HistoryDetail
                                content={selectedHistory.content}
                                diffs={selectedHistory.diffs}
                                showOnlyDiff={showOnlyDiff}
                                showOriginal={showOriginal}
                                path={selectedHistory.path}
                            />
                        )}
                    </div>
                </div>
            )}
        </div>
    );
};
