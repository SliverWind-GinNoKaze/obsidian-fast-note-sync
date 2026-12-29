import type { SyncLog } from "../sync/sync_log_manager";

export type Recovery = "conflict" | "history" | "rename" | "verify" | "variant" | "scan" | "retry" | "settings" | "connect" | "sync" | "recycle";
type State = { syncEnabled?: boolean; readonly?: boolean; conflict: boolean; folder: boolean; local: boolean; config: boolean; http: boolean; connected: boolean };

// The wire protocol uses business codes which overlap with HTTP status codes.
// 协议错误码与 HTTP 数字重叠，只有明确的传输错误才走 HTTP 重试。
export function logRecovery(log: SyncLog, state: State): Recovery | undefined {
    if (!isOpenIssue(log)) return;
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
        if ((code >= 430 && code <= 444) || (code >= 470 && code <= 479) || code === 490 || code === 491 || code === 492) return "history";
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

export function isOpenIssue(log: SyncLog) {
    return !log.resolvedAt && (log.status === "error" || log.status === "warning");
}

export function folderFailureHint(log: SyncLog, http: boolean) {
    if (http || !isOpenIssue(log)) return;
    if (log.code === 449) return "ui.recovery.folderDeleteHelp";
    if (log.code === 450) return "ui.recovery.folderListHelp";
    if (log.code === undefined && log.category === "folder" &&
        (log.action === "FolderDelete" || log.action === "ScanRetry" || log.cause === "folder_not_empty")) {
        return "ui.recovery.folderAccessHelp";
    }
}

export function isLocalDeleteFailure(log: SyncLog) {
    return log.action === "FileDelete" && log.type === "receive" && log.category === "attachment" &&
        log.status === "error" && log.cause === "local_delete" && log.code === undefined;
}

export function deleteFailureHint(message: string) {
    if (/未核实的变化|尚未核对|无法凭采样/.test(message)) return "ui.recovery.deleteProtected";
    if (/\bEROFS\b|read-only file system|只读文件系统/i.test(message)) return "ui.recovery.deleteReadOnly";
    if (/\b(EACCES|EPERM|NotAllowedError|SecurityException)\b|permission denied|access (?:is )?denied|operation not permitted|权限不足|拒绝访问/i.test(message)) return "ui.recovery.deletePermission";
    if (/\b(EBUSY|ETXTBSY|ERROR_SHARING_VIOLATION)\b|resource busy|being used by another process|文件被占用/i.test(message)) return "ui.recovery.deleteBusy";
    return "ui.recovery.deleteUnknown";
}

export type Solution = Recovery | "inventory" | "deep" | "vaultPull" | "vaultPush" | "deleteLocal" | "retryDelete" | "pull" | "push" | "version";

// Estimate the work involved, keeping equally costly options in their contextual order.
// Same-device checks and single paths precede inventory scans and whole-vault writes.
const work: Record<Solution, number> = {
    settings: 0, version: 0, connect: 0,
    conflict: 1, history: 1, recycle: 1, variant: 1, rename: 1, verify: 1,
    retry: 2, retryDelete: 2, deleteLocal: 2, pull: 2, push: 2,
    sync: 3, inventory: 4, scan: 4, deep: 5, vaultPull: 6, vaultPush: 6,
};

function vaultModes(state: State): Solution[] {
    if (!state.connected) return ["connect", "settings"];
    const modes: Solution[] = ["sync", "inventory", "deep"];
    if (state.syncEnabled) {
        modes.push("vaultPull");
        if (!state.readonly) modes.push("vaultPush");
    }
    return modes;
}

export function recoveryChoices(log: SyncLog, state: State, directions: ("pull" | "push")[] = []): Solution[] {
    return availableSolutions(log, state, directions).sort((a, b) => work[a] - work[b]);
}

// The log describes what failed, not what is safe to do now. Prefer inspection
// over replaying a delete, rename, or a write rejected as a conflict.
function availableSolutions(log: SyncLog, state: State, directions: ("pull" | "push")[]): Solution[] {
    const {action, path, code} = log;
    if (!isOpenIssue(log)) return [];
    if (["ScanExcluded", "FileDeleteVariantSkipped", "RateLimited", "NoteEmptyProbe"].includes(action) ||
        action.endsWith("NotePathSkipped") || action.endsWith("PathAliasBlocked") || log.cause === "op_id_reused" || log.failureIds?.length) return [];
    const folder = state.folder || log.category === "folder";
    const attachment = path && !state.config && !folder && !/\.md$/i.test(path);
    const review = attachment ? "verify" : "history";
    if (state.conflict && path) return ["conflict", review];
    if (action === "VersionGateBlocked" || (!state.http && code === 316)) return ["version"];
    if (action === "Authorization" || (!state.http && (code === 420 || code === 304))) return ["settings"];
    if (!state.http && code !== undefined && (code <= 303 || code === 305 || code === 442 || code === 443 ||
        (code >= 400 && code <= 429) || (code >= 480 && code !== 490 && code !== 491 && code !== 492 && code !== 530))) return [];
    if (!state.http && code && code >= 306 && code <= 315) return ["settings"];
    if (!state.http && (code === 436 || code === 460 || code === 476)) return ["scan"];
    if (action === "SyncFailed" && !path && state.connected) return [...vaultModes(state), "settings"];
    if (!state.http && (log.category === "folder" || (code !== undefined && code >= 445 && code <= 451)) &&
        log.cause !== "invalid_target" && log.cause !== "ambiguous_path") {
        if (state.syncEnabled === false) return ["settings"];
        const modes = vaultModes(state);
        if (path && state.folder && logRecovery(log, state) === "rename") modes.unshift("rename");
        return modes;
    }
    if (action === "SyncTimeout" || action === "SyncFailed" || /^(Note|Setting|File|Folder)Sync(_|$|Page)/.test(action)) {
        return state.connected ? ["sync", "settings"] : ["connect", "settings"];
    }
    if (action === "ConfigScan" || action === "ConfigScanStats") return ["scan", "settings"];
    if (action.startsWith("VaultScanning_") || (action === "ScanRetry" && !path)) return vaultModes(state);
    if (isLocalDeleteFailure(log) && attachment && state.local && directions.includes("pull")) {
        return [state.connected ? "retryDelete" : "connect", "recycle", "verify", "scan"];
    }
    if (action === "FileDeleteVariantCheckFailed") {
        const choices: Solution[] = state.connected ? ["variant", "verify", "scan"] : ["connect", "verify"];
        if (log.status === "error" && log.category === "attachment" && attachment && state.local && directions.includes("pull")) {
            choices.push("deleteLocal");
        }
        return choices;
    }
    if ((!state.http && code === 444) || log.cause === "invalid_target" || log.cause === "ambiguous_path") return path && state.local && !state.config ? ["rename"] : ["settings"];
    const primary = logRecovery(log, state) ?? (path && /^(File|Note|Config|Setting)(Sync|Chunk|Mtime|Upload|Download|Modify|Commit)/.test(action) ? "retry" : undefined);
    if (!primary) return [];
    if (primary === "settings") return ["settings"];
    if (folder) return primary === "rename" ? ["rename", "scan"] : ["scan"];
    if (!path) return primary === "retry" ? [state.connected ? "sync" : "connect", "settings"] : [primary];
    if (primary === "rename" || /Rename/.test(action) || log.cause === "target_exists" || (!state.http && (code === 437 || code === 438 || code === 465 || code === 467))) {
        return primary === "rename" ? ["rename", review, "scan"] : [review, "scan"];
    }
    if (primary === "recycle" || (!state.http && (code === 430 || code === 470 || code === 435 || code === 459 || code === 475)) ||
        /Delete/.test(action) || ["deleted", "remote_deleted", "not_found"].includes(log.cause || "")) {
        return state.config ? ["history", "scan"] : ["recycle", review, "scan"];
    }
    if (primary === "scan" && action !== "ScanRetry") return ["scan"];
    const results = new Set<Solution>();
    if (!state.connected) results.add("connect");
    if (primary === "scan" || primary === "sync") results.add(primary);
    results.add(review);
    if (state.connected) {
        if (primary === "retry" && !/Conflict|Mtime/.test(action) && state.local && directions.includes("push") &&
            !/Download|SyncUpdate|SyncModify/.test(action)) results.add("retry");
        for (const direction of directions) results.add(direction);
    }
    // Let a user retry a group of writes without choosing a source version for each file.
    if (state.connected && !state.http && !attachment && !folder &&
        /^(?:Note|Config|Setting)(?:Modify|ModifyCheck|Mtime|Commit|CommitAck)$|^(?:TransferRetry|ScanRetry|IndexRecovery)$/.test(action)) {
        results.add("sync");
    }
    return [...results];
}
