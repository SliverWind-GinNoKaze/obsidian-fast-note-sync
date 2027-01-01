import { Platform } from "obsidian";
import { $ } from "../../i18n/lang";

import type FastSync from "../../main";
import { dump } from "../helpers_obsidian_bypass";

/**
 * 同步诊断缓冲（仅内存，不落盘、不上传）。
 * Sync diagnostics buffer (in-memory only — never persisted or uploaded).
 *
 * 只记录白名单运行时字段：启动状态快照、最近几轮同步摘要、失败/取消事件。
 * 输出只由白名单事件类型和数字 / 布尔 / 固定枚举字段拼装，不保存也不导出
 * 文件路径、日志自由文本、URL 参数、异常原文或用户配置值。
 * 脱敏调试日志由 redact_log 通道单独负责，两者互不混用。
 */

export type DiagLevel = "info" | "warn" | "error";

export type DiagKind =
  | "StartupState"
  | "StartupStateUnavailable"
  | "SyncRoundSummary"
  | "SyncError"
  | "SyncWarning"
  | "SyncCancelled";

export type SyncTypeLabel = "full" | "incremental" | "other";

export type LogCategoryLabel = "note" | "attachment" | "config" | "folder" | "summary" | "other";

export interface RoundCounts {
  upload: number;
  modify: number;
  delete: number;
}

export interface RoundSummary {
  syncType: SyncTypeLabel;
  status: "success" | "warning" | "cancelled" | "error";
  hasChanges: boolean;
  stalled: boolean;
  failed: number;
  warned: number;
  deferred: number;
  direction: "push" | "pull" | null;
  note: RoundCounts;
  file: RoundCounts;
  config: RoundCounts;
}

export interface StartupSnapshot {
  pluginVersion: string;
  isInitSync: boolean;
  cursors: {
    note: number;
    file: number;
    config: number;
    folder: number;
  };
  hashEntries: number;
  conflictedPaths: number;
  pendingNoteModifies: number;
  negotiated: {
    negotiated: boolean;
    chunkUp: number;
    chunkDown: number;
    windowUp: number;
    windowDown: number;
    serverProtocolVersion: number;
  };
  flags: {
    syncEnabled: boolean;
    manualSyncEnabled: boolean;
    readonlySyncEnabled: boolean;
    configSyncEnabled: boolean;
    offlineDeleteSyncEnabled: boolean;
    cloudPreviewEnabled: boolean;
    logEnabled: "off" | "console" | "internal";
  };
}

export interface SyncLogEventDetail {
  category: LogCategoryLabel;
  conflict: boolean;
  operation?: string;
  source?: "send" | "receive" | "info" | "error";
  code?: number;
  cause?: string;
}

export type DiagDetail = StartupSnapshot | RoundSummary | SyncLogEventDetail;

export interface DiagEntry {
  time: number;
  level: DiagLevel;
  kind: DiagKind;
  detail?: DiagDetail;
}

const MAX_ENTRIES = 300;
const MAX_ROUND_SUMMARIES = 5;

let entries: DiagEntry[] = [];
let startupState: StartupSnapshot | null = null;
let roundSummaries: RoundSummary[] = [];

/** 仅接受非负有限数字，统一转为非负整数；其余一律归零 */
function toCount(value: unknown): number {
  const num = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() !== ""
      ? Number(value)
      : NaN;
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(Math.floor(num), Number.MAX_SAFE_INTEGER);
}

/** 版本号仅允许数字点号与短后缀，避免任意文本进入输出 */
function toVersion(value: unknown): string {
  return typeof value === "string" && /^[0-9]+(?:\.[0-9]+){0,3}(?:[-+][0-9A-Za-z.-]{1,20})?$/.test(value)
    ? value
    : "n/a";
}

function toSyncType(value: unknown): SyncTypeLabel {
  return value === "full" || value === "incremental" ? value : "other";
}

function toLogLevel(value: unknown): "off" | "console" | "internal" {
  return value === "console" || value === "internal" ? value : "off";
}

function toFlag(value: unknown): boolean {
  return value === true;
}

function toRoundCounts(value: unknown): RoundCounts {
  const source = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return {
    upload: toCount(source.upload),
    modify: toCount(source.modify),
    delete: toCount(source.delete),
  };
}

/** 只从 SyncSummary JSON 中取允许的数值 / 布尔 / 枚举字段，其他字段全部丢弃 */
function parseRoundSummary(message: unknown, status: "success" | "warning" | "cancelled" | "error"): RoundSummary {
  let parsed: Record<string, unknown> = {};
  if (typeof message === "string") {
    try {
      const value = JSON.parse(message) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parsed = {};
    }
  }
  return {
    syncType: toSyncType(parsed.syncType),
    status,
    hasChanges: toFlag(parsed.hasChanges),
    stalled: toFlag(parsed.stalled),
    failed: toCount(parsed.failed),
    warned: toCount(parsed.warned),
    deferred: toCount(parsed.deferred),
    direction: parsed.direction === "push" || parsed.direction === "pull" ? parsed.direction : null,
    note: toRoundCounts(parsed.note),
    file: toRoundCounts(parsed.file),
    config: toRoundCounts(parsed.config),
  };
}

function classifyCategory(action: unknown): LogCategoryLabel {
  if (typeof action !== "string") return "other";
  if (action === "SyncSummary") return "summary";
  if (action.startsWith("Note")) return "note";
  if (action.startsWith("File")) return "attachment";
  if (action.startsWith("Setting") || action.startsWith("Config")) return "config";
  if (action.startsWith("Folder")) return "folder";
  return "other";
}

const conflictCauses = new Set(["modified", "deleted", "already_exists", "target_exists", "parent_missing",
  "folder_not_empty", "attachment_changed", "remote_deleted"]);
const operations = ["SyncTimeout", "ScanRetry", "ScanExcluded", "IndexRecovery", "TransferRetry", "Authorization"] as const;
const fixedOperations = new Set<string>(operations);

function classifyOperation(action: string) {
  if (fixedOperations.has(action)) return action;
  // Return only the matched verb. Never copy an arbitrary action or suffix.
  return /^(?:Note|File|Setting|Config|Folder)(?:Commit)?(Rename|Delete|Modify|Upload|Download|Commit|Sync)(?:Ack|Conflict)?$/.exec(action)?.[1];
}

function append(level: DiagLevel, kind: DiagKind, detail?: DiagDetail): void {
  const entry: DiagEntry = { time: Date.now(), level, kind };
  if (detail !== undefined) entry.detail = detail;
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) {
    // 超限时先淘汰最早的一条 info，没有 info 才淘汰最早的一条（warn / error 同等对待）
    const infoIndex = entries.findIndex(item => item.level === "info");
    entries.splice(infoIndex >= 0 ? infoIndex : 0, 1);
  }
}

/**
 * SyncLog 中 error / cancelled 条目只转存固定类别（不含 action 原文、message、path）；
 * SyncSummary 只转存白名单数字/开关摘要。诊断缓冲自身不回写 SyncLog。
 */
export function mirrorSyncLog(log: {
  action?: unknown; status?: unknown; message?: unknown; code?: unknown; cause?: unknown; type?: unknown;
} | null | undefined): void {
  if (!log) return;
  if (log.action === "SyncSummary") {
    if (log.status !== "success" && log.status !== "warning" && log.status !== "cancelled" && log.status !== "error") return;
    const summary = parseRoundSummary(log.message, log.status);
    const level: DiagLevel = summary.status === "error"
      ? "error"
      : summary.status === "warning" || summary.status === "cancelled" || summary.failed > 0
        ? "warn"
        : "info";
    append(level, "SyncRoundSummary", summary);
    roundSummaries.push(summary);
    if (roundSummaries.length > MAX_ROUND_SUMMARIES) {
      roundSummaries.splice(0, roundSummaries.length - MAX_ROUND_SUMMARIES);
    }
    return;
  }
  if (log.status !== "error" && log.status !== "warning" && log.status !== "cancelled") return;
  const level: DiagLevel = log.status === "error" ? "error" : "warn";
  const action = typeof log.action === "string" ? log.action : "";
  const detail: SyncLogEventDetail = {
    category: classifyCategory(action),
    conflict: /Conflict$/.test(action),
    operation: classifyOperation(action),
    source: log.type === "send" || log.type === "receive" || log.type === "info" || log.type === "error" ? log.type : undefined,
    code: typeof log.code === "number" && Number.isInteger(log.code) && log.code >= 100 && log.code <= 599 ? log.code : undefined,
    cause: typeof log.cause === "string" && conflictCauses.has(log.cause) ? log.cause : undefined,
  };
  append(level, log.status === "error" ? "SyncError" : log.status === "warning" ? "SyncWarning" : "SyncCancelled", detail);
}

/**
 * 启动状态快照：仅采集白名单数字/开关/版本摘要，不取库名、路径、地址或配置原文。
 */
export function recordStartupState(p: FastSync): void {
  try {
    const persisted = (k: Parameters<typeof p.localStorageManager.getMetadata>[0]) => p.localStorageManager.getMetadata(k);
    const hashStats = p.fileHashManager?.getStats?.() ?? { totalFiles: 0 };
    const pendingNoteCount = p.pendingNoteModifies?.size ?? p.syncState?.pendingNoteModifies?.size ?? 0;
    const state: StartupSnapshot = {
      pluginVersion: toVersion(p.manifest?.version),
      isInitSync: toFlag(persisted("isInitSync")),
      cursors: {
        note: toCount(persisted("lastNoteSyncTime")),
        file: toCount(persisted("lastFileSyncTime")),
        config: toCount(persisted("lastConfigSyncTime")),
        folder: toCount(persisted("lastFolderSyncTime")),
      },
      hashEntries: toCount(hashStats.totalFiles),
      conflictedPaths: toCount(p.syncState?.conflictedPaths?.size),
      pendingNoteModifies: toCount(pendingNoteCount),
      negotiated: {
        negotiated: toFlag(p.syncState?.negotiated),
        chunkUp: toCount(p.syncState?.syncUpChunkNum),
        chunkDown: toCount(p.syncState?.syncDownChunkNum),
        windowUp: toCount(p.syncState?.pipelineWindowUp),
        windowDown: toCount(p.syncState?.pipelineWindowDown),
        serverProtocolVersion: toCount(p.syncState?.serverProtocolVersion),
      },
      flags: {
        syncEnabled: toFlag(p.settings?.syncEnabled),
        manualSyncEnabled: toFlag(p.settings?.manualSyncEnabled),
        readonlySyncEnabled: toFlag(p.settings?.readonlySyncEnabled),
        configSyncEnabled: toFlag(p.settings?.configSyncEnabled),
        offlineDeleteSyncEnabled: toFlag(p.settings?.offlineDeleteSyncEnabled),
        cloudPreviewEnabled: toFlag(p.settings?.cloudPreviewEnabled),
        logEnabled: toLogLevel(p.settings?.logEnabled),
      },
    };
    startupState = state;
    append("info", "StartupState");
  } catch {
    append("warn", "StartupStateUnavailable");
  }
}

function read<T>(getter: () => T): T | null {
  try { return getter() ?? null; } catch { return null; }
}

function currentState(p: FastSync) {
  const s = p.syncState;
  const ws = p.websocket;
  const flag = (value: unknown) => typeof value === "boolean" ? value : null;
  const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? toCount(value) : null;
  const choices = read(() => p.conflictChoices?.diagnostics());
  const reasons = choices?.reasons;
  return {
    connected: flag(read(() => ws?.isConnected())),
    authenticated: flag(ws?.isAuth),
    idlePaused: flag(ws?.idlePaused),
    registered: flag(ws?.isRegister),
    syncing: flag(p.isSyncing),
    direction: s?.direction === "pull" || s?.direction === "push" ? s.direction : null,
    syncEnabled: flag(p.settings?.syncEnabled),
    manual: flag(p.settings?.manualSyncEnabled),
    readOnly: flag(p.settings?.readonlySyncEnabled),
    configEnabled: flag(p.settings?.configSyncEnabled),
    protocol: count(s?.serverProtocolVersion),
    noteConflicts: count(s?.conflictedPaths?.size),
    configConflicts: count(read(() => p.configConflictManager?.getCount())),
    choices: choices && { waiting: count(choices.waiting), sending: count(choices.sending),
      review: count(choices.review), sessionOnly: count(choices.sessionOnly), interrupted: count(choices.interrupted),
      reasons: reasons && { eligibility: count(reasons.eligibility), protocol: count(reasons.protocol),
        verification: count(reasons.verification), confirmation: count(reasons.confirmation),
        exception: count(reasons.exception), unknown: count(reasons.unknown) } },
    pending: {
      note: count(s?.pendingNoteModifies?.size), attachment: count(s?.pendingUploadHashes?.size),
      config: count(s?.pendingConfigModifies?.size), noteRename: count(s?.pendingNoteRenames?.size),
      fileRename: count(s?.pendingFileRenames?.length), noteDelete: count(s?.pendingNoteDeleteAcks?.size),
      fileDelete: count(s?.pendingFileDeleteAcks?.size), configDelete: count(s?.pendingConfigDeleteAcks?.size),
    },
  };
}

/** Compose the report only on request. No storage probes, network calls or sync actions. */
export function buildSyncReport(p: FastSync, feedback = false) {
  const current = read(() => currentState(p));
  const queue = read(() => p.syncOutbox?.diagnostics());
  const latest = roundSummaries[roundSummaries.length - 1];
  const explanation: string[] = [];
  if (!queue || queue.backend === "unknown") explanation.push($("diag.unavailable"));
  if (queue?.failures || queue?.writeFailed) explanation.push($("diag.storage"));
  else if (queue?.copyUnconfirmed) explanation.push($("diag.unconfirmed"));
  else if (queue?.copies && queue.backend === "indexedDB" && queue.pending === 0) explanation.push($("diag.legacy"));
  if (queue?.events?.some(event => event.error === "QuotaExceededError")) explanation.push($("diag.quota"));
  if (queue?.pending) explanation.push($("diag.pending", { count: queue.pending }));
  if (current?.idlePaused) explanation.push($("diag.idle"));
  else if (current?.connected === false) explanation.push($("diag.offline"));
  else if (current?.connected && current.authenticated === false) explanation.push($("diag.auth"));
  if (current?.syncEnabled === false) explanation.push($("diag.disabled"));
  if (current?.manual) explanation.push($("diag.manual"));
  if (current?.readOnly) explanation.push($("diag.readonly"));
  if (current?.choices?.waiting) explanation.push($("diag.waiting", { count: current.choices.waiting }));
  if (current?.choices?.review) explanation.push($("diag.review", { count: current.choices.review }));
  if (current?.choices?.sending) explanation.push($("diag.sending", { count: current.choices.sending }));
  if (current?.choices?.sessionOnly) explanation.push($("ui.conflict.session_hint", { count: current.choices.sessionOnly }));
  if (current?.choices?.interrupted) explanation.push($("diag.interrupted", { count: current.choices.interrupted }));
  const reasons = current?.choices?.reasons;
  if (reasons?.protocol) explanation.push($("diag.protocol"));
  if (reasons?.confirmation) explanation.push($("diag.confirmation"));
  if (reasons?.verification) explanation.push($("diag.verification"));
  if ((current?.noteConflicts || current?.configConflicts) && !current.choices?.waiting && !current.choices?.sending && !current.choices?.review) {
    explanation.push($("diag.conflicts"));
  }
  // An earlier warning may have cleared. Always identify it as a historical event.
  const lastEvent = entries.slice().reverse().find(e => e.detail && "operation" in e.detail && e.detail.operation);
  const detail = lastEvent?.detail;
  const action = detail && "operation" in detail && operations.find(name => name === detail.operation);
  if (lastEvent && action) {
    explanation.push($("diag.history", { time: new Date(lastEvent.time).toISOString(), action: $(`ui.log.action.${action}`) }));
  }
  if (latest?.stalled) explanation.push($("diag.stalled"));
  else if (latest && (latest.failed || latest.warned || latest.deferred || latest.status !== "success")) {
    const labels = { success: "ui.status.completed", warning: "ui.status.warning", error: "ui.status.failed", cancelled: "ui.status.cancelled" } as const;
    explanation.push($("diag.round", { status: $(labels[latest.status]), failed: latest.failed, warned: latest.warned, deferred: latest.deferred }));
  }
  if (!explanation.length) explanation.push($("diag.uncertain"));
  if (queue?.jobs) explanation.push($("diag.jobs", { count: queue.jobs }));
  const summary = explanation.join("\n");
  const prompts = feedback ? [$("diag.prompt"), ...[$("diag.expect"), $("diag.actual"), $("diag.steps")].map(line => "- " + line), ""] : [];
  const appVersion = toVersion((p.app as unknown as { version?: unknown })?.version);
  const platform = Platform.isMobile
    ? (Platform.isIosApp ? "iOS" : "Android")
    : Platform.isMacOS
      ? "macOS"
      : Platform.isWin
        ? "Windows"
        : Platform.isLinux
          ? "Linux"
          : "desktop";
  const lines = [
    ...prompts,
    feedback ? explanation.map(line => "- " + line).join("\n") : summary,
    ...(feedback ? ["", "```text"] : []),
    `Captured: ${new Date().toISOString()}`,
    `Plugin: ${toVersion(p.manifest?.version)}`,
    `Obsidian: ${appVersion} (${platform})`,
    `Current: ${JSON.stringify(current)}`,
    `Local queue: ${JSON.stringify(queue)}`,
    `Startup: ${startupState ? JSON.stringify(startupState) : "none"}`,
    `Rounds (last ${roundSummaries.length}):`,
    ...roundSummaries.map(summary => `- ${JSON.stringify(summary)}`),
    `Diagnostics (${entries.length}):`,
    ...entries.map(entry => {
      const time = new Date(entry.time).toISOString();
      const detail = entry.detail === undefined ? " n/a" : ` ${JSON.stringify(entry.detail)}`;
      return `${time} ${entry.level} ${entry.kind}${detail}`;
    }),
    ...(feedback ? ["```"] : []),
  ];
  return { summary, text: lines.join("\n") };
}

export function buildSyncDiagnosticsText(p: FastSync): string {
  return buildSyncReport(p).text;
}

/** 复制诊断文本；失败返回 false（不弹提示，交给调用方） */
export async function copySyncDiagnostics(p: FastSync): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(buildSyncDiagnosticsText(p));
    return true;
  } catch {
    dump("SyncDiagnostics: copy failed");
    return false;
  }
}

/** 仅用于测试重置内存缓冲 / Clear in-memory diagnostic buffers (tests) */
export function resetSyncDiagnostics(): void {
  entries = [];
  startupState = null;
  roundSummaries = [];
}
