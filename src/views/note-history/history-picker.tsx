import { FindBar } from "../find-bar";
import { moment } from "obsidian";
import { historyEntries, historyFolder, type HistoryEntry } from "../../lib/ui/history_browser";
import * as React from "react";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { SyncLogManager } from "../../lib/sync/sync_log_manager";
import { HistoryView } from "./history-view";
import { LucideIcon } from "./lucide-icon";

const localTime = moment as unknown as (ms: number) => { format(pattern: string): string };

function HistoryModified({ plugin, row }: { plugin: FastSync; row: HistoryEntry }) {
    const vault = plugin.app.vault;
    const {path, folder} = row;
    const target = React.useRef<HTMLSpanElement>(null);
    const [mtime, setMtime] = React.useState(() => vault.getFileByPath(path)?.stat.mtime);
    React.useEffect(() => {
        // 仅在目录或配置文件进入可视区时读取元数据 / Stat visible folders and config files only.
        if (mtime !== undefined || !target.current || historyFolder(path, true) !== path) return;
        if (!vault.getFolderByPath(path) && path !== vault.configDir && !path.startsWith(vault.configDir + "/")) return;
        let active = true;
        const observer = new IntersectionObserver(entries => {
            if (!active || !entries.some(entry => entry.isIntersecting)) return;
            observer.disconnect();
            void vault.adapter.stat(path).then(stat => {
                if (active && stat) setMtime(stat.mtime);
            }).catch(() => { /* 记录可能只在远端存在 / Remote-only entry. */ });
        });
        observer.observe(target.current);
        return () => { active = false; observer.disconnect(); };
    }, [vault, path, mtime]);
    const time = mtime && mtime > 0 && Number.isFinite(new Date(mtime).getTime()) ? mtime : undefined;
    const text = time ? localTime(time).format("YYYY-MM-DD HH:mm:ss") : $("ui.compare.unknown");
    const label = $("ui.compare.modified", {time: text});
    return <span className="fns-history-modified" ref={target} title={label}>
        {time ? <time dateTime={new Date(time).toISOString()} aria-label={label}>{text}</time> : <span aria-label={label}>—</span>}
        <span className="fns-history-chevron" aria-hidden="true">
            {folder && <LucideIcon icon="chevron-right" size={14} />}
        </span>
    </span>;
}

export function HistoryPicker({ plugin, initialFolder }: { plugin: FastSync; initialFolder?: string }) {
    const [query, setQuery] = React.useState("");
    const [path, select] = React.useState("");
    const [remote, setRemote] = React.useState<string[]>([]);
    const [status, setStatus] = React.useState("");
    const [index, highlight] = React.useState(0);
    const [explorer, setExplorer] = React.useState(initialFolder !== undefined);
    const [folder, setFolder] = React.useState(initialFolder ?? "");
    const [limit, setLimit] = React.useState(100);
    const list = React.useRef<HTMLDivElement>(null);
    const [local] = React.useState(() => {
        const files = new Set<string>();
        const active = plugin.app.workspace.getActiveFile();
        if (active?.extension === "md") files.add(active.path);
        for (const log of SyncLogManager.getInstance().getLogs()) {
            if (log.vault && log.vault !== plugin.settings.vault) continue;
            if (log.path && (log.category === "config" || log.path.endsWith(".md"))) files.add(log.path);
        }
        for (const file of plugin.app.vault.getMarkdownFiles()) files.add(file.path);
        const cfgPrefix = plugin.app.vault.configDir + "/";
        for (const cfgPath of plugin.configHashManager?.getAllPaths?.() ?? []) {
            if (cfgPath && cfgPath.startsWith(cfgPrefix)) files.add(cfgPath);
        }
        return Array.from(files);
    });
    const term = query.trim();
    React.useEffect(() => {
        if (path || !term) return;
        const controller = new AbortController();
        const {signal} = controller;
        setStatus($("ui.history.loading"));
        const timer = window.setTimeout(() => {
            void plugin.api.getNoteList(1, 20, false, term, signal).then(data => {
                if (signal.aborted) return;
                setRemote((data.list || []).map(row => row.path));
                setStatus("");
            }).catch(() => { if (!signal.aborted) setStatus($("ui.history.offline")); });
        }, 300);
        return () => { window.clearTimeout(timer); controller.abort(); };
    }, [plugin, term, path]);
    const config = (name: string) => name.startsWith(plugin.app.vault.configDir + "/");
    const configDir = plugin.app.vault.configDir;
    const [directory, setDirectory] = React.useState<{path: string; files: string[]; folders: string[]}>();
    React.useEffect(() => {
        if (!explorer || path || !(folder === configDir || folder.startsWith(configDir + "/")) ||
            folder.split("/").some(part => !part || part === "." || part === ".." || part.includes("\\"))) return;
        let active = true;
        void plugin.app.vault.adapter.list(folder).then(contents => {
            if (active) setDirectory({path: folder, ...contents});
        }).catch(() => { if (active) setDirectory(undefined); });
        return () => { active = false; };
    }, [configDir, folder, explorer, path, plugin]);
    const rows = React.useMemo(() => {
        const needle = term.toLowerCase();
        const hits = new Set<string>();
        for (const name of local) {
            if (name.toLowerCase().includes(needle)) hits.add(name);
            if (!explorer && !needle && hits.size >= 12) break;
        }
        for (const name of remote) if (name) hits.add(name);
        if (term.startsWith(configDir + "/") && !term.endsWith("/") && !term.split("/").includes("..")) hits.add(term);
        const folders: string[] = [];
        if (explorer && !folder && (!needle || configDir.toLowerCase().includes(needle))) folders.push(configDir);
        if (explorer && directory?.path === folder) {
            for (const file of directory.files) if (file.toLowerCase().includes(needle)) hits.add(file);
            for (const dir of directory.folders) if (dir.toLowerCase().includes(needle)) folders.push(dir);
        }
        return historyEntries(hits, explorer ? folder : "", explorer, configDir, folders);
    }, [local, term, remote, configDir, folder, explorer, directory]);
    const current = Math.min(index, Math.max(rows.length - 1, 0));
    const reset = () => { highlight(0); select(""); setLimit(100); list.current?.scrollTo(0, 0); };
    const navigate = (dir: string) => { setFolder(dir); reset(); };
    const choose = (row: typeof rows[number]) => {
        if (!row) return;
        if (row.folder) navigate(row.path);
        else select(row.path);
    };
    const move = (step: number) => {
        if (!rows.length) return;
        const next = (current + step + rows.length) % rows.length;
        highlight(next);
        setLimit(n => Math.max(n, next + 1));
        window.requestAnimationFrame(() => list.current?.querySelector(".is-selected")?.scrollIntoView({block:"nearest"}));
    };
    const segments = folder ? folder.split("/") : [];
    const group = React.useId();
    return <>
        <FindBar label={$("ui.history.search")} query={path || query} autoFocus disabled={!!path}
            position={path ? 1 : rows.length ? current + 1 : 0} count={path ? 1 : rows.length}
            change={value => {
                reset(); setQuery(value);
                if (term !== value.trim() || path) { setRemote([]); setStatus(""); }
            }} move={step => { if (!path) move(step); }} choose={() => { if (!path) choose(rows[current]); }}>
            <fieldset className="fns-history-mode">
                <legend>{$("ui.history.view_mode")}</legend>
                {[false, true].map(tree => (
                    <label key={String(tree)}>
                        <input type="radio" name={group} checked={tree === explorer}
                            onChange={() => { setExplorer(tree); navigate(""); }} />
                        <span>
                            <LucideIcon icon={tree ? "folder-tree" : "list"} size={15} />
                            {tree ? $("ui.history.explorer") : $("ui.history.list")}
                        </span>
                    </label>
                ))}
            </fieldset>
        </FindBar>
        {(explorer || path) && <div className="fns-history-crumbs">
            <button type="button" className="clickable-icon" aria-label={$("ui.history.back")}
                onClick={() => navigate(path ? folder : segments.slice(0,-1).join("/"))} disabled={!folder && !path}>
                <LucideIcon icon="arrow-left" />
            </button>
            <button type="button" onClick={() => navigate("")}>{plugin.app.vault.getName()}</button>
            {segments.map((part, i) => <React.Fragment key={i}>
                <LucideIcon icon="chevron-right" size={14} />
                <button type="button" onClick={() => navigate(segments.slice(0,i+1).join("/"))}>{part}</button>
                {!i && part === configDir && <span className="fns-config-badge">{$("ui.history.config_folder")}</span>}
            </React.Fragment>)}
        </div>}
        {path ? <HistoryView key={path} plugin={plugin} filePath={path} kind={config(path) ? "setting" : "note"} /> :
            <div className="fns-history-options" ref={list}>
                {rows.slice(0, limit).map((row,i) => <button type="button" key={row.path} title={row.path}
                    className={i === current ? "is-selected" : ""} aria-current={i === current}
                    onClick={() => choose(row)}>
                    <LucideIcon icon={row.folder ? row.path === configDir ? "folder-cog" : "folder" : config(row.path) ? "settings" : "file-text"} />
                    <span className="fns-history-name">
                        <span>{explorer ? row.path.split("/").pop() : row.path}</span>
                        {row.folder && row.path === configDir && <span className="fns-config-badge">{$("ui.history.config_folder")}</span>}
                    </span>
                    {explorer && <HistoryModified plugin={plugin} row={row} />}
                </button>)}
                {limit < rows.length && <button type="button" onClick={() => setLimit(limit + 100)}>
                    <LucideIcon icon="chevrons-down" />{limit} / {rows.length}
                </button>}
                <div role="status">{status || (!rows.length && $("ui.setting.no_results"))}</div>
            </div>}
    </>;
}
