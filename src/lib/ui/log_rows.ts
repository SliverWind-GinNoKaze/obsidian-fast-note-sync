import type { SyncLog } from "../sync/sync_log_manager";

// Manager order is newest first. Acks without session IDs refer to the
// preceding local operation, never to a remote edit or another vault.
export function logRows(logs: SyncLog[], developer: boolean): SyncLog[] {
    if (developer) return logs;
    const rows: SyncLog[] = [];
    const pending = new Map<string, number>();
    for (let i = logs.length - 1; i >= 0; --i) {
        const log = logs[i];
        // Negotiation is not a disk update. Applied events are emitted by the write handler.
        if (log.status === "success" && ["SettingSyncModify","SettingSyncNeedUpload","SettingSyncMtime"].includes(log.action)) continue;
        if (log.path && (log.type === "send" || log.action === "FileUpload" || log.action.endsWith("Ack"))) {
            const action = log.action.replace(/Ack$/, "");
            const key = [log.vault, action, log.path].join("\0");
            if (log.action.endsWith("Ack")) {
                const index = pending.get(key);
                pending.delete(key);
                if (index !== undefined) {
                    const start = rows[index];
                    rows[index] = { ...log, id: start.id, timestamp: start.timestamp,
                        clientName: log.clientName || start.clientName };
                    continue;
                }
            } else if (log.status === "error" || log.status === "cancelled") {
                pending.delete(key);
            } else {
                pending.set(key, rows.length);
            }
        }
        rows.push(log);
    }
    return rows.reverse();
}

export type LogGroup = SyncLog & {entries?: SyncLog[]; realtimeOnline?: boolean};

export const REALTIME_ONLINE_GROUP_ID = "fns-realtime-online";

// Collapse before pagination. Keep failures and conflicts individually actionable.
export function groupAutomatic(logs: SyncLog[]): LogGroup[] {
    const result: LogGroup[] = [];
    let group: LogGroup | undefined;
    for (const log of logs) {
        if (!log.automatic || log.status !== "success" || /Conflict/.test(log.action)) {
            if (!log.automatic) group = undefined;
            result.push(log);
            continue;
        }
        if (!group || group.vault !== log.vault) {
            group = {...log, entries: []};
            result.push(group);
        }
        group.entries!.push(log);
        group.id = "auto-" + log.id;
    }
    return result;
}

// Merge "real-time sync online" into the top collapsible automatic-sync block
// instead of rendering a separate banner above the timeline.
export function pinRealtimeGroup(rows: LogGroup[], online: boolean): LogGroup[] {
    if (!online) return rows;
    if (rows.length > 0 && rows[0].entries) {
        return [{...rows[0], realtimeOnline: true}, ...rows.slice(1)];
    }
    return [
        {
            id: REALTIME_ONLINE_GROUP_ID,
            timestamp: 0,
            type: "info",
            action: "RealtimeOnline",
            category: "other",
            status: "success",
            automatic: true,
            entries: [],
            realtimeOnline: true,
        },
        ...rows,
    ];
}
