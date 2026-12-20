import * as React from "react";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { SyncLogManager } from "../../lib/sync/sync_log_manager";
import { HistoryView } from "./history-view";
import { LucideIcon } from "./lucide-icon";

export function HistoryPicker({ plugin }: { plugin: FastSync }) {
    const [query, setQuery] = React.useState("");
    const [path, select] = React.useState("");
    const [remote, setRemote] = React.useState<string[]>([]);
    const [status, setStatus] = React.useState("");
    const [index, highlight] = React.useState(0);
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
    const candidates = React.useMemo(() => {
        const needle = term.toLowerCase();
        const hits = new Set<string>();
        for (const name of local) {
            if (name.toLowerCase().includes(needle)) hits.add(name);
            if (hits.size >= 12) break;
        }
        for (const name of remote) if (name) hits.add(name);
        if (term.startsWith(plugin.app.vault.configDir + "/") && !term.endsWith("/") && !term.split("/").includes("..")) hits.add(term);
        return Array.from(hits);
    }, [local, term, remote, plugin]);
    const choose = (name: string) => { select(name); setQuery(name); };
    return <>
        <input className="fns-history-input" type="search" autoFocus placeholder={$("ui.history.search")}
            aria-label={$("ui.history.search")} value={query}
            onChange={e => {
                setQuery(e.target.value); select(""); highlight(0);
                if (term !== e.target.value.trim() || path) { setRemote([]); setStatus(""); }
            }}
            onKeyDown={e => {
                if (path || e.nativeEvent.isComposing || !candidates.length) return;
                if (e.key === "Enter") choose(candidates[index]);
                else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    const next = (index + (e.key === "ArrowDown" ? 1 : -1) + candidates.length) % candidates.length;
                    highlight(next);
                    e.currentTarget.nextElementSibling?.children[next]?.scrollIntoView({block:"nearest"});
                } else return;
                e.preventDefault();
            }} />
        {path ? <HistoryView key={path} plugin={plugin} filePath={path} kind={config(path) ? "setting" : "note"} /> :
            <div className="fns-history-options">
                {candidates.map((name,i) => <button key={name} className={i === index ? "is-selected" : ""}
                    onClick={() => choose(name)}>
                    <LucideIcon icon={config(name) ? "settings" : "file-text"} size={16} />
                    <span>{name}</span>
                </button>)}
                <div role="status">{status || (!candidates.length && $("ui.setting.no_results"))}</div>
            </div>}
    </>;
}
