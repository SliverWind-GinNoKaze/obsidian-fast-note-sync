export interface HistoryEntry { path: string; folder: boolean }

export function historyFolder(path: string, isFolder: boolean): string {
    const parts = path.replace(/\/+$/, "").split("/");
    if (parts.some(part => !part || part === "." || part === ".." || part.includes("\\"))) return "";
    if (!isFolder) parts.pop();
    return parts.join("/");
}

export function historyEntries(files: Iterable<string>, folder: string, explorer: boolean, configDir: string, children: string[] = []) {
    const prefix = folder ? folder + "/" : "";
    const rows: HistoryEntry[] = [];
    const folders = new Set(children);
    for (const path of files) {
        if (!path.startsWith(prefix) || path.length === prefix.length) continue;
        const end = explorer ? path.indexOf("/", prefix.length) : -1;
        if (end === -1) rows.push({ path, folder: false });
        else folders.add(path.slice(0, end));
    }
    if (!explorer) return rows;
    const collator = new Intl.Collator(undefined, { numeric: true });
    const byName = (a: HistoryEntry, b: HistoryEntry) => collator.compare(a.path, b.path);
    const dirs = Array.from(folders, path => ({ path, folder: true }));
    dirs.sort((a, b) => Number(b.path === configDir) - Number(a.path === configDir) || byName(a, b));
    return dirs.concat(rows.sort(byName));
}
