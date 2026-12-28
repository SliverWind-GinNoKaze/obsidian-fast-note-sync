import type { SyncLog } from "../sync/sync_log_manager";

export type Recovery = "conflict" | "history" | "rename" | "verify" | "variant" | "scan" | "retry" | "settings" | "connect" | "sync" | "recycle";
type State = { conflict: boolean; folder: boolean; local: boolean; config: boolean; http: boolean; connected: boolean };

// The wire protocol uses business codes which overlap with HTTP status codes.
// 协议错误码与 HTTP 数字重叠，只有明确的传输错误才走 HTTP 重试。
export function logRecovery(log: SyncLog, state: State): Recovery | undefined {
    if (log.resolvedAt || (log.status !== "error" && log.status !== "warning" && log.status !== "cancelled")) return;
    const {action, path, code} = log;
    if (state.http) return "retry";
    if (path && state.conflict) return "conflict";
    if (action === "Authorization" || action === "VersionGateBlocked" || (code && code >= 306 && code <= 316)) return "settings";
    if (action === "MirrorFailed") return "settings";
    // Resolve explicit business errors before inferring an operation from a broad message type.
    // 业务码优先于消息类型，缺少精确路径时仅打开选择器，不猜测目标文件。
    if (code !== undefined) {
        if (code === 439 || code === 440 || code === 477 || code === 478) return "sync";
        if (code === 437 || code === 438) return path && state.local && !state.folder && !state.config ? "rename" : "history";
        if ((code >= 430 && code <= 444) || (code >= 470 && code <= 479) || code === 491 || code === 492) return "history";
        if (code >= 445 && code <= 451) {
            if ((code === 446 || code === 451) && path && state.folder) return "rename";
            return "scan";
        }
        if (code >= 455 && code <= 467) {
            if (code === 455) return "recycle";
            if ((code === 465 || code === 467) && path && state.local && !state.folder) return "rename";
            if (code === 461 || code === 462 || code === 463) return path ? "retry" : "sync";
            return path ? "verify" : "scan";
        }
        if (code === 530 && !path) return "history";
    }
    if (!path) {
        if (log.category === "folder") return "scan";
        if (/^(Note|Setting|Config)/.test(action)) return "history";
        if (code !== undefined && code >= 400) return;
        if (action === "SyncFailed" && !log.failureIds?.length) return state.connected ? "sync" : "connect";
        return;
    }
    if (action === "FileDeleteVariantCheckFailed") return "variant";
    if (action === "ScanRetry") return "scan";
    if (log.cause && ["folder_not_empty", "parent_missing", "not_found"].includes(log.cause)) return "scan";
    if (/Rename/.test(action) || log.cause === "target_exists") {
        if (state.config) return "history";
        if (state.local) return "rename";
        return log.category === "note" ? "history" : "scan";
    }
    if (state.folder || log.category === "folder") return "scan";
    if (action === "IndexRecovery" || /Conflict$/.test(action) || log.cause === "remote_deleted" ||
        log.cause === "attachment_changed" || /Delete/.test(action) || code === 441 || code === 530) {
        if (state.config || path.toLowerCase().endsWith(".md")) return "history";
        return "verify";
    }
    if (log.cause) return "scan";
    if (log.status !== "error") return;
    if (action === "TransferRetry" || action === "RateLimited" || /^(Note|File|Setting|Config)(Modify|Upload|Download|Commit|SyncModify)/.test(action)) return "retry";
    if (/^(Note|Setting|Config)/.test(action) || state.config) return "history";
}

export function displayLogMessage(message: string, path?: string) {
    if (!path || !message.endsWith(path)) return message;
    const prefix = message.slice(0, -path.length);
    if (!/[\s:：·]$/u.test(prefix)) return message;
    return prefix.replace(/[\s·:：]+$/u, "") || message;
}
