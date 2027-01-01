import { normalizePath } from "obsidian";

import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import {
  conflictBackupStem,
  conflictScope,
  dump,
  dumpError,
  getPluginDir,
  fullContentDigest,
  hashArrayBuffer,
  isSyncRulesFilePath,
  hashContent,
  isPathInConfigSyncDirs,
  showSyncNotice,
} from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";

export type ConfigConflictReason = "modify" | "delete" | "localStorage";

export interface ConfigConflictRecord {
  scope: number;
  path: string;
  localContent: string;
  localHash: string;
  remoteContent: string;
  remoteHash: string;
  remoteRevision?: string;
  remoteMtime: number;
  remoteClientName?: string;
  remoteCtime: number;
  remoteDeleted: boolean;
  reason: ConfigConflictReason;
  detectedAt: number;
  updatedAt: number;
}

export interface ConfigConflictInput {
  path: string;
  localContent: string;
  remoteContent: string;
  remoteHash?: string;
  remoteRevision?: string;
  remoteMtime?: number;
  remoteClientName?: string;
  remoteCtime?: number;
  remoteDeleted?: boolean;
  reason?: ConfigConflictReason;
}

export type ConfigConflictResolveOutcome = "sent" | "offline" | "locked";
export type ConfigConflictResolveAction = "content" | "acceptRemoteDelete";

const RELEASE_IGNORE_DELAY_MS = 800;
const RESOLUTION_ACK_TIMEOUT_MS = 35000;
const INDEX_DELAY_MS = 350;
const NOTICE_DURATION_MS = 8000;

interface PendingResolution {
  onResolved?: () => void;
  method: "local" | "merged";
  record: ConfigConflictRecord;
  hash: string;
  wireHash: string;
  timer?: number;
}

/** Normalize a config path while preserving the virtual localStorage prefix. */
export function normalizeConfigConflictPath(plugin: FastSync, rawPath: string): string {
  const prefix = plugin.localStorageManager?.syncPathPrefix;
  if (prefix && rawPath.startsWith(prefix)) return rawPath;
  return normalizePath(rawPath);
}

function conflictRootDir(plugin: FastSync): string {
  return `${getPluginDir(plugin)}/conflict-configs`;
}

function conflictScopeDir(plugin: FastSync): string {
  const scope = conflictScope(plugin);
  return scope ? `${conflictRootDir(plugin)}/${scope}` : conflictRootDir(plugin);
}

function conflictRecordPath(plugin: FastSync, path: string): string {
  return `${conflictScopeDir(plugin)}/${conflictBackupStem(path)}.json`;
}

function clientName(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function cleanRevision(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function sameDisplayedSnapshot(a: ConfigConflictRecord, b: ConfigConflictRecord): boolean {
  return a === b || (
    a.scope === b.scope &&
    a.path === b.path &&
    a.localContent === b.localContent &&
    a.remoteContent === b.remoteContent &&
    a.remoteRevision === b.remoteRevision &&
    a.remoteDeleted === b.remoteDeleted
  );
}

async function ensureParentDirs(adapter: FastSync["app"]["vault"]["adapter"], filePath: string): Promise<void> {
  const slash = filePath.lastIndexOf("/");
  if (slash <= 0) return;
  const parent = filePath.slice(0, slash);
  if (await adapter.exists(parent)) return;
  const parts = parent.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!await adapter.exists(current)) {
      try {
        await adapter.mkdir(current);
      } catch (error) {
        if (!await adapter.exists(current)) throw error;
      }
    }
  }
}

function isConfigConflictRecord(value: unknown): value is ConfigConflictRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<ConfigConflictRecord>;
  return typeof record.path === "string" &&
    typeof record.scope === "number" &&
    typeof record.localContent === "string" &&
    typeof record.remoteContent === "string" &&
    typeof record.localHash === "string" &&
    typeof record.remoteHash === "string";
}

/**
 * Persistent manager for configuration conflicts.
 *
 * Config files use the SettingSync protocol (not NoteModify), so their conflict
 * records and resolution flow are kept separate from note conflicts while still
 * sharing the same conflict list entry point and status badge.
 *
 * 配置冲突独立于笔记冲突：配置文件走 SettingSync 而非 NoteModify，因此单独持久化
 * 快照与解决流程，但共用同一个冲突列表入口与状态栏角标。
 */
export class ConfigConflictManager {
  private plugin: FastSync;
  private conflicts = new Map<string, ConfigConflictRecord>();
  private unreadable = new Set<string>();
  private resolving = new Set<string>();
  private pendingResolutions = new Map<string, PendingResolution>();
  private backupQueue = Promise.resolve();
  private initialized = false;
  private readonly missing = new WeakSet<ConfigConflictRecord>();
  private readonly unsaved = new WeakSet<ConfigConflictRecord>();
  private notice?: ReturnType<typeof showSyncNotice>;
  private noticeTimer?: number;
  private indexTimer?: number;
  private indexDirty = false;
  private generation = 0;

  constructor(plugin: FastSync) {
    this.plugin = plugin;
  }

  // 磁盘设置与上传使用相同的 UTF-8 / 大文件采样规则。虚拟项仍按字符串处理。
  // Match the actual SettingModify payload hash, including large-file sampling.
  private async contentHash(path: string, content: string): Promise<string> {
    return path.startsWith(this.plugin.localStorageManager.syncPathPrefix)
      ? hashContent(content)
      : hashArrayBuffer(new TextEncoder().encode(content).buffer);
  }

  // Serialize snapshot mutations so a delayed ACK cleanup cannot unlink a newer backup.
  private async confirmCopy(record: ConfigConflictRecord, current: () => boolean, knownHash?: string) {
    const plugin = this.plugin;
    const path = record.path;
    if (!plugin.configHashManager?.isReady()) return;
    const virtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const bytes = virtual ? undefined : new TextEncoder().encode(record.remoteContent);
    const hash = knownHash ?? (bytes ? await hashArrayBuffer(bytes.buffer) : hashContent(record.remoteContent));
    const digest = bytes ? await fullContentDigest(bytes.buffer) : undefined;
    const stat = virtual ? null : await plugin.app.vault.adapter.stat?.(path);
    if (!current()) return;
    // Only cache a timestamp when it identifies the confirmed bytes.
    const time = record.remoteMtime || 0;
    const cacheTime = knownHash && stat ? stat.mtime : -1;
    plugin.configHashManager.setFileHash(path, hash, cacheTime, bytes?.length ?? record.remoteContent.length);
    plugin.configHashManager.confirm?.(path, hash, digest);
    plugin.lastSyncMtime.set(path, time);
  }

  private enqueueBackup(task: () => Promise<void>): Promise<void> {
    const result = this.backupQueue.then(task);
    this.backupQueue = result.catch(error => dumpError("[ConfigConflict] Backup operation failed:", error));
    return result;
  }

  /** Recover files written just before a crash, without reading indexed backups twice. */
  private async recoverUnindexed(paths: Set<string>, scope: number): Promise<Map<string, ConfigConflictRecord>> {
    const recovered = new Map<string, ConfigConflictRecord>();
    const adapter = this.plugin.app.vault.adapter;
    const dir = conflictScopeDir(this.plugin);
    try {
      if (!await adapter.exists(dir)) return recovered;
      const indexed = new Set(Array.from(paths, path => conflictRecordPath(this.plugin, path)));
      for (const file of (await adapter.list(dir)).files) {
        if (this.plugin.unloaded || scope !== conflictScope(this.plugin)) break;
        if (!file.endsWith(".json") || indexed.has(file)) continue;
        const record = await this.readBackup(file);
        if (!record || record.scope !== scope || record.path.split(/[\\/]/).includes("..") ||
            !isPathInConfigSyncDirs(record.path, this.plugin) ||
            file !== conflictRecordPath(this.plugin, record.path)) continue;
        recovered.set(record.path, record);
      }
    } catch (error) {
      dumpError("[ConfigConflict] Failed to enumerate conflict backups:", error);
    }
    return recovered;
  }

  /** Restore persisted config conflict paths and validate their snapshot files. */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    const stored = this.plugin.localStorageManager?.getConflictedConfigPaths?.() ?? new Set<string>();
    const scope = conflictScope(this.plugin);
    const generation = this.generation;
    const current = () => !this.plugin.unloaded && scope === conflictScope(this.plugin) && generation === this.generation;
    const recovered = await this.recoverUnindexed(stored, scope);
    if (!current()) return;
    for (const path of recovered.keys()) stored.add(path);
    let changed = recovered.size > 0;

    for (const rawPath of stored) {
      const path = normalizeConfigConflictPath(this.plugin, rawPath);
      const record = recovered.get(path) ?? await this.readRecordFile(path);
      if (!current()) return;
      if (this.conflicts.has(path)) continue;
      if (record === undefined) {
        // A busy backup must remain protected until we can read it.
        this.unreadable.add(path);
        continue;
      }
      if (!record || record.scope !== scope || record.path !== path) {
        changed = true;
        continue;
      }
      const local = await this.readLocal(path);
      if (!current()) return;
      if (this.conflicts.has(path)) continue;
      if (!this.plugin.conflictChoices?.has(path) && !record.remoteDeleted && local === record.remoteContent) {
        // Never drop the only snapshot while the hash baseline cannot be
        // confirmed yet; keep the conflict visible and retry after readiness.
        if (!this.plugin.configHashManager?.isReady?.()) {
          this.conflicts.set(path, record);
          continue;
        }
        await this.confirmCopy(record, () => current() && !this.has(path));
        if (!current()) return;
        await this.enqueueBackup(async () => {
          if (current() && !this.has(path)) await this.removeRecordFile(path);
        });
        if (!current()) return;
        changed = true;
        continue;
      }
      if (local === null) this.missing.add(record);
      this.conflicts.set(path, record);
    }

    if (changed || this.getCount() !== stored.size) this.persistPaths();
    this.plugin.statusBarManager?.updateConflictBadge();
  }

  /** Total number of unresolved config conflicts. */
  getCount(): number {
    return this.conflicts.size + this.unreadable.size;
  }

  getPaths(): string[] {
    return [...this.conflicts.keys(), ...this.unreadable];
  }

  has(path: string): boolean {
    const normalized = normalizeConfigConflictPath(this.plugin, path);
    return this.conflicts.has(normalized) || this.unreadable.has(normalized);
  }

  /** True when local auto uploads must not bypass an unresolved config conflict. */
  isBlocked(path: string): boolean {
    return this.has(path);
  }

  isResolving(path: string): boolean {
    const normalized = normalizeConfigConflictPath(this.plugin, path);
    return this.resolving.has(normalized) || this.pendingResolutions.has(normalized);
  }

  wasMissing(record: ConfigConflictRecord) { return this.missing.has(record); }

  getLoaded(path: string): ConfigConflictRecord | null {
    const normalized = normalizeConfigConflictPath(this.plugin, path);
    return this.conflicts.get(normalized) ?? null;
  }

  async getConflict(path: string): Promise<ConfigConflictRecord | null> {
    const normalized = normalizeConfigConflictPath(this.plugin, path);
    const cached = this.conflicts.get(normalized);
    if (cached) return cached;
    const record = await this.readRecordFile(normalized);
    if (!record || record.path !== normalized || record.scope !== conflictScope(this.plugin)) return null;
    return record;
  }

  /**
   * Record or refresh a config conflict snapshot and surface it in the conflict UI.
   * Returns true when this is a newly discovered conflict.
   */
  async recordConflict(input: ConfigConflictInput): Promise<boolean> {
    const path = normalizeConfigConflictPath(this.plugin, input.path);
    const now = Date.now();
    const scope = conflictScope(this.plugin);
    const existing = this.conflicts.get(path);
    const remoteContent = input.remoteContent ?? "";
    const localContent = input.localContent ?? "";
    const record: ConfigConflictRecord = {
      scope,
      path,
      localContent,
      localHash: "",
      remoteContent,
      remoteHash: input.remoteHash || "",
      remoteRevision: cleanRevision(input.remoteRevision),
      remoteMtime: input.remoteMtime ?? 0,
      remoteClientName: clientName(input.remoteClientName),
      remoteCtime: input.remoteCtime ?? 0,
      remoteDeleted: input.remoteDeleted === true,
      reason: input.reason ?? "modify",
      detectedAt: existing?.detectedAt ?? now,
      updatedAt: now,
    };

    if (existing && !this.unsaved.has(existing) && existing.scope === scope &&
        existing.localContent === record.localContent &&
        existing.remoteContent === record.remoteContent &&
        existing.remoteDeleted === record.remoteDeleted &&
        existing.remoteClientName === record.remoteClientName &&
        (!record.remoteRevision || existing.remoteRevision === record.remoteRevision) &&
        (!record.remoteMtime || existing.remoteMtime === record.remoteMtime) &&
        (!record.remoteHash || existing.remoteHash === record.remoteHash)) {
      return false;
    }

    // Install the new identity before yielding, fencing ACKs for older snapshots.
    this.unreadable.delete(path);
    this.conflicts.set(path, record);
    this.unsaved.add(record);
    record.localHash = await this.contentHash(path, localContent);
    if (!record.remoteHash) record.remoteHash = await this.contentHash(path, remoteContent);
    const current = () => this.conflicts.get(path) === record && scope === conflictScope(this.plugin);
    if (!current()) return false;
    try {
      await this.enqueueBackup(async () => {
        if (!current()) return;
        await this.writeRecordFile(record);
        this.unsaved.delete(record);
      });
    } finally {
      // Keep failed snapshots blocked and retryable. The caller must not count
      // an undurable backup as a completed incoming operation.
      if (current() && !this.plugin.unloaded && !existing) this.changed(path);
    }
    if (!current()) return false;

    const isNew = !existing;
    if (isNew) {
      SyncLogManager.getInstance().addLog(
        "receive",
        "ConfigModifyConflict",
        record.remoteDeleted
          ? `远端已删除配置，已保留本地版本，等待确认删除：${path}`
          : `无法安全判定配置版本，已保留双方内容，等待处理：${path}`,
        "warning",
        path,
        this.plugin.settings?.vault
      );
    }
    return isNew;
  }

  /** Clear only exact matches. A sampled hash cannot establish equality on its own. */
  async reconcileLocalCopy(path: string): Promise<boolean> {
    const record = this.getLoaded(path);
    const canReconcile = () => !this.plugin.conflictChoices?.has(path) && !this.isResolving(path) && !this.plugin.pendingConfigModifies.has(path) &&
      !this.plugin.pendingConfigDeleteAcks.has(path) && !this.plugin.syncState.pendingConfigPushPaths?.has(path);
    if (!record || record.remoteDeleted || !canReconcile()) return false;
    const local = await this.readLocal(record.path);
    if (local !== record.remoteContent || this.getLoaded(path) !== record || !canReconcile() ||
        this.plugin.unloaded || conflictScope(this.plugin) !== record.scope) return false;
    const current = () => this.getLoaded(path) === record && canReconcile() &&
      !this.plugin.unloaded && conflictScope(this.plugin) === record.scope;
    await this.confirmCopy(record, current);
    if (!current()) return false;
    await this.drop(path, true, "same");
    return true;
  }

  /** Refresh the local snapshot from disk/localStorage before opening the resolver. */
  async refreshLocalSnapshot(path: string): Promise<ConfigConflictRecord | null> {
    const normalized = normalizeConfigConflictPath(this.plugin, path);
    if (this.unreadable.has(normalized)) {
      const recovered = await this.getConflict(normalized);
      if (recovered && this.unreadable.delete(normalized)) this.conflicts.set(normalized, recovered);
    }
    const record = this.conflicts.get(normalized);
    if (!record) return null;
    const localContent = await this.readLocal(normalized);
    if (localContent === undefined || this.conflicts.get(normalized) !== record) return null;
    if ((localContent === null) !== this.missing.has(record)) {
      if (this.isResolving(normalized)) return null;
      // A deletion or recreation invalidates any previously displayed decision.
      const refreshed = { ...record };
      if (localContent === null) this.missing.add(refreshed);
      if (this.unsaved.has(record)) this.unsaved.add(refreshed);
      this.conflicts.set(normalized, refreshed);
      if (localContent === null || localContent === record.localContent) return refreshed;
    }
    if (localContent === null) return record;
    if (localContent !== record.localContent) {
      if (this.pendingResolutions.has(normalized)) return record;
      await this.recordConflict({ ...record, localContent });
      return this.getLoaded(normalized);
    }
    return record;
  }

  /**
   * Resolve one config conflict with explicit final content, or accept a remote delete.
   * Keeps the conflict record until SettingModifyAck confirms content uploads.
   */
  async resolve(
    path: string,
    finalContent: string,
    action: ConfigConflictResolveAction = "content",
    displayed?: ConfigConflictRecord,
    onResolved?: () => void,
    verifiedRevision?: string
  ): Promise<ConfigConflictResolveOutcome> {
    const plugin = this.plugin;
    const normalized = normalizeConfigConflictPath(plugin, path);
    const record = this.conflicts.get(normalized);
    if (!record || (displayed && !sameDisplayedSnapshot(displayed, record))) {
      dumpError("[ConfigConflict] resolve locked (snapshot missing or superseded):", normalized);
      return "locked";
    }

    const { api, apiToken, vault, readonlySyncEnabled } = plugin.settings;
    const localOnly = action === "acceptRemoteDelete" ? record.remoteDeleted :
      !record.remoteDeleted && finalContent === record.remoteContent;
    if (readonlySyncEnabled && !localOnly) {
      dumpError("[ConfigConflict] resolve locked (readonlySyncEnabled):", normalized);
      return "locked";
    }
    const socket = plugin.websocket?.ws;
    const current = () => !plugin.unloaded && plugin.settings.configSyncEnabled &&
      plugin.settings.readonlySyncEnabled === readonlySyncEnabled && !plugin.syncState.direction &&
      plugin.settings.api === api && plugin.settings.apiToken === apiToken &&
      plugin.settings.vault === vault && plugin.websocket?.ws === socket &&
      conflictScope(plugin) === record.scope &&
      (() => {
        const latest = this.conflicts.get(normalized);
        return !!latest && sameDisplayedSnapshot(record, latest);
      })();
    const online = () => plugin.websocket?.isAuth && plugin.websocket.isConnected();
    const available = () => current() && !this.pendingResolutions.has(normalized);
    if (!available()) {
      dumpError("[ConfigConflict] resolve locked (unavailable or pending ACK):", normalized, {
        configSyncEnabled: plugin.settings.configSyncEnabled,
        direction: plugin.syncState.direction,
        pending: this.pendingResolutions.has(normalized),
      });
      return "locked";
    }
    if (!online()) return "offline";

    return (await plugin.lockManager.withLock<ConfigConflictResolveOutcome>(normalized, async () => {
      if (!available()) {
        dumpError("[ConfigConflict] resolve locked after lock acquisition:", normalized);
        return "locked";
      }
      const latestRecord = this.conflicts.get(normalized) ?? record;
      const deleting = action === "acceptRemoteDelete";
      if (deleting && !latestRecord.remoteDeleted) return "locked";
      // 按完整内容判断，避免换行、非 ASCII、采样哈希与旧版本哈希导致误回传。
      // Choosing an exact remote copy never needs a round trip.
      const takingRemote = !latestRecord.remoteDeleted && finalContent === latestRecord.remoteContent;
      const finalHash = deleting ? "" : await this.contentHash(normalized, finalContent);
      const wireHash = deleting ? "" : hashContent(finalContent);
      const missing = this.missing.has(latestRecord) || this.missing.has(record);
      if (missing && !deleting && !normalized.startsWith(plugin.localStorageManager.syncPathPrefix)) {
        if (available()) await ensureParentDirs(plugin.app.vault.adapter, normalized);
      }
      const local = await this.readLocal(normalized);
      if (!available() || local === undefined || (local === null) !== missing) {
        dumpError("[ConfigConflict] resolve locked (local read or missing state mismatch):", normalized, {
          available: available(),
          localUndefined: local === undefined,
          localNull: local === null,
          missing,
        });
        return "locked";
      }
      if (!online()) return "offline";
      if (!missing && local !== latestRecord.localContent && (deleting || local !== finalContent)) {
        dumpError("[ConfigConflict] resolve locked (local config changed while dialog open):", normalized);
        return "locked";
      }

      this.resolving.add(normalized);
      try {
        if (deleting || takingRemote) {
          await this.applyRemoteToLocal(latestRecord, finalHash, current);
          if (!current()) return "locked";
          await this.drop(normalized, true, deleting ? "deleted" : "remote", onResolved);
          if (isSyncRulesFilePath(plugin, normalized)) await plugin.reloadSyncRulesFromFile();
          showSyncNotice($("ui.conflict.resolved_notice"), 3000, { tone: "success" });
          return "sent";
        }
        const wroteDisk = local !== finalContent;
        if (wroteDisk) {
          await this.writeLocal(normalized, finalContent, false);
          if (missing) {
            this.missing.delete(latestRecord);
            this.missing.delete(record);
          }
        }
        if (isSyncRulesFilePath(plugin, normalized)) await plugin.reloadSyncRulesFromFile();
        const { configModify, configReload } = await import("./operator_config");
        if (!available()) return "locked";
        if (!online()) return "offline";
        const pending: PendingResolution = {
          record: latestRecord,
          hash: finalHash,
          wireHash,
          onResolved,
          method: finalContent === latestRecord.localContent ? "local" : "merged",
        };
        this.pendingResolutions.set(normalized, pending);
        const valid = (content: string) => content === finalContent && current() &&
          this.pendingResolutions.get(normalized) === pending;
        let sent = false;
        try {
          const virtual = normalized.startsWith(plugin.localStorageManager.syncPathPrefix);
          sent = await configModify(
            normalized,
            plugin,
            false,
            virtual ? finalContent : undefined,
            valid,
            {
              remoteRevision: verifiedRevision ?? latestRecord.remoteRevision,
              remoteHash: latestRecord.remoteHash,
              remoteContent: latestRecord.remoteContent,
              remoteDeleted: latestRecord.remoteDeleted,
            }
          ) === true;
          if (!sent) {
            dumpError("[ConfigConflict] resolve failed: configModify returned false:", normalized);
            return online() ? "locked" : "offline";
          }
          if (wroteDisk && !virtual && typeof configReload === "function") {
            void configReload(normalized, plugin, false, finalContent).catch((err) => {
              dumpError("[ConfigConflict] post-send configReload failed:", err);
            });
          }
          if (this.pendingResolutions.get(normalized) === pending) {
            pending.timer = window.setTimeout(() => this.releaseResolution(normalized, pending), RESOLUTION_ACK_TIMEOUT_MS);
          }
          return "sent";
        } finally {
          if (!sent) this.releaseResolution(normalized, pending);
        }
      } finally {
        this.resolving.delete(normalized);
      }
    }, { maxRetries: 5, retryInterval: 50 })) ?? "locked";
  }

  private releaseResolution(path: string, pending: PendingResolution): void {
    if (this.pendingResolutions.get(path) !== pending) return;
    if (pending.timer !== undefined) window.clearTimeout(pending.timer);
    this.pendingResolutions.delete(path);
  }

  /** ACKs are path-only on the wire. Never transfer an old ACK to a new conflict. */
  cancelResolution(path?: string): void {
    for (const [key, pending] of this.pendingResolutions) {
      if (path === undefined || key === path) this.releaseResolution(key, pending);
    }
  }

  handleModifyAck(path: string, ackHash: string | undefined): void {
    const normalized = normalizeConfigConflictPath(this.plugin, path);
    const pending = this.pendingResolutions.get(normalized);
    if (!pending || !ackHash || (pending.hash !== ackHash && pending.wireHash !== ackHash)) return;
    this.releaseResolution(normalized, pending);
    const latest = this.conflicts.get(normalized);
    if (!latest || !sameDisplayedSnapshot(pending.record, latest) || this.plugin.unloaded ||
        conflictScope(this.plugin) !== pending.record.scope) return;
    void this.drop(normalized, true, pending.method, pending.onResolved);
  }

  /** Remove a conflict record and its backup snapshot. */
  async drop(path: string, logResolved = false,
    method: "same" | "deleted" | "remote" | "local" | "merged" | "done" = "done", onResolved?: () => void): Promise<void> {
    const normalized = normalizeConfigConflictPath(this.plugin, path);
    const clientName = this.conflicts.get(normalized)?.remoteClientName;
    const existed = this.conflicts.delete(normalized) || this.unreadable.delete(normalized);
    const pending = this.pendingResolutions.get(normalized);
    if (pending) this.releaseResolution(normalized, pending);
    this.resolving.delete(normalized);
    if (!existed) return;
    this.changed();
    const scope = conflictScope(this.plugin);
    await this.enqueueBackup(async () => {
      if (scope === conflictScope(this.plugin) && !this.has(normalized)) await this.removeRecordFile(normalized);
    });
    if (this.conflicts.has(normalized) || this.plugin.unloaded || scope !== conflictScope(this.plugin)) return;
    this.plugin.smartSync?.resetPathRetry?.(normalized);
    if (logResolved) {
      SyncLogManager.getInstance().addLog(
        "receive",
        "ConfigModifyConflict",
        $(`ui.log.config_${method}` as const),
        "success",
        normalized,
        this.plugin.settings?.vault,
        {clientName}
      );
      onResolved?.();
      SyncLogManager.getInstance().resolveFailures?.(
        ["ConfigModifyConflict", "ConfigModify", "SettingCommit", "SettingCommitAck"],
        normalized
      );
    }
  }

  /** Clear all config conflicts, e.g. when switching remote vault/account. */
  clearAll(): void {
    this.generation++;
    this.cancelBatch();
    this.conflicts.clear();
    this.unreadable.clear();
    this.resolving.clear();
    for (const [path, pending] of this.pendingResolutions) this.releaseResolution(path, pending);
    this.persistPaths();
    const adapter = this.plugin.app.vault.adapter;
    const root = conflictRootDir(this.plugin);
    void this.enqueueBackup(async () => {
      try {
        if (await adapter.exists(root)) await adapter.rmdir(root, true);
      } catch (error) {
        dump("[ConfigConflict] Failed to remove config conflict directory:", error);
      }
    });
    this.plugin.statusBarManager?.updateConflictBadge();
  }

  private cancelBatch(): void {
    if (this.noticeTimer !== undefined) window.clearTimeout(this.noticeTimer);
    if (this.indexTimer !== undefined) window.clearTimeout(this.indexTimer);
    this.noticeTimer = this.indexTimer = undefined;
    this.notice?.hide();
    this.notice = undefined;
    this.indexDirty = false;
  }

  dispose(): void {
    this.generation++;
    if (this.indexDirty) this.persistPaths();
    this.cancelBatch();
    for (const [path, pending] of this.pendingResolutions) this.releaseResolution(path, pending);
  }

  /** Keep file backups immediate, but share the index, badge and notice across a burst. */
  private changed(newPath?: string): void {
    if (!this.getCount()) {
      this.cancelBatch();
      this.persistPaths();
      this.plugin.statusBarManager?.updateConflictBadge();
      return;
    }
    if (newPath && !this.notice) {
      this.notice = showSyncNotice($("ui.status.config_conflict_protected", { path: newPath }),
        NOTICE_DURATION_MS, { tone: "warning" });
      this.noticeTimer = window.setTimeout(() => {
        this.notice = undefined;
        this.noticeTimer = undefined;
      }, NOTICE_DURATION_MS);
    }
    if (this.indexTimer === undefined) {
      this.persistPaths();
      this.plugin.statusBarManager?.updateConflictBadge();
    } else {
      this.indexDirty = true;
      window.clearTimeout(this.indexTimer);
    }
    const scope = conflictScope(this.plugin);
    this.indexTimer = window.setTimeout(() => {
      this.indexTimer = undefined;
      if (this.plugin.unloaded || scope !== conflictScope(this.plugin)) return;
      if (this.indexDirty) {
        this.persistPaths();
        this.plugin.statusBarManager?.updateConflictBadge();
      }
      this.notice?.setMessage($("ui.status.config_conflict_summary", { count: this.getCount() }));
    }, INDEX_DELAY_MS);
  }

  private persistPaths(): void {
    this.indexDirty = false;
    this.plugin.localStorageManager?.setConflictedConfigPaths?.(new Set(this.getPaths()));
  }

  private async readRecordFile(path: string): Promise<ConfigConflictRecord | null | undefined> {
    return this.readBackup(conflictRecordPath(this.plugin, path));
  }

  private async readBackup(file: string): Promise<ConfigConflictRecord | null | undefined> {
    try {
      const adapter = this.plugin.app.vault.adapter;
      if (!await adapter.exists(file)) return null;
      const parsed: unknown = JSON.parse(await adapter.read(file));
      if (!isConfigConflictRecord(parsed)) return null;
      return {
        ...parsed,
        remoteDeleted: parsed.remoteDeleted === true,
        remoteRevision: cleanRevision(parsed.remoteRevision),
        remoteClientName: clientName(parsed.remoteClientName),
        detectedAt: typeof parsed.detectedAt === "number" ? parsed.detectedAt : Date.now(),
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      };
    } catch (error) {
      dumpError("[ConfigConflict] Failed to read config conflict record:", error);
      return undefined;
    }
  }

  private async writeRecordFile(record: ConfigConflictRecord): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    const root = conflictRootDir(this.plugin);
    const dir = conflictScopeDir(this.plugin);
    for (const folder of new Set([root, dir])) {
      if (!await adapter.exists(folder)) {
        try {
          await adapter.mkdir(folder);
        } catch (error) {
          if (!await adapter.exists(folder)) throw error;
        }
      }
    }
    if (record.scope !== conflictScope(this.plugin)) return;
    await adapter.write(conflictRecordPath(this.plugin, record.path), JSON.stringify(record));
  }

  private async removeRecordFile(path: string): Promise<void> {
    try {
      const adapter = this.plugin.app.vault.adapter;
      const file = conflictRecordPath(this.plugin, path);
      if (await adapter.exists(file)) await adapter.remove(file);
      // Keep the private directory. Listing its remaining files on every
      // resolution turns startup reconciliation of a large batch quadratic.
    } catch (error) {
      dump("[ConfigConflict] Failed to remove config conflict record:", error);
    }
  }

  private async readLocal(path: string): Promise<string | null | undefined> {
    try {
      if (path.startsWith(this.plugin.localStorageManager.syncPathPrefix)) {
        const key = this.plugin.localStorageManager.pathToKey(path);
        if (!key) return null;
        return this.plugin.localStorageManager.getItemValue(key);
      }
      const adapter = this.plugin.app.vault.adapter;
      if (!await adapter.exists(path)) return null;
      return await adapter.read(path);
    } catch (error) {
      dumpError("[ConfigConflict] Failed to read local config:", error);
      return undefined;
    }
  }

  private async writeLocal(path: string, content: string, reloadNow = true): Promise<void> {
    const plugin = this.plugin;
    const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
    plugin.addIgnoredConfigFile(path);
    try {
      if (isVirtual) {
        const updated = await plugin.localStorageManager.handleReceivedUpdate(path, content);
        if (!updated) throw Error("虚拟配置写入本地存储失败：" + path);
      } else {
        await ensureParentDirs(plugin.app.vault.adapter, path);
        await plugin.app.vault.adapter.write(path, content);
        if (plugin.configManager) plugin.configManager.updateFileState(path, Date.now());
        plugin.lastSyncMtime.set(path, Date.now());
        if (reloadNow) {
          const { configReload } = await import("./operator_config");
          await configReload(path, plugin, false, content);
        }
      }
    } finally {
      const { releaseIgnoredConfigFileDelayed } = await import("./operator_config").catch(() => ({
        releaseIgnoredConfigFileDelayed: null as null | ((p: FastSync, file: string, delay?: number) => void),
      }));
      if (releaseIgnoredConfigFileDelayed) releaseIgnoredConfigFileDelayed(plugin, path, RELEASE_IGNORE_DELAY_MS);
      else window.setTimeout(() => plugin.removeIgnoredConfigFile(path), RELEASE_IGNORE_DELAY_MS);
    }
  }

  private async applyRemoteToLocal(record: ConfigConflictRecord, remoteHash: string, current: () => boolean): Promise<void> {
    const plugin = this.plugin;
    const path = record.path;
    const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
    plugin.addIgnoredConfigFile(path);
    try {
      if (isVirtual) {
        if (record.remoteDeleted) {
          if (!this.missing.has(record) && !plugin.localStorageManager.handleReceivedDelete(path)) {
            throw new Error("虚拟配置删除本地存储失败：" + path);
          }
          plugin.configHashManager?.removeFileHash?.(path);
          plugin.lastSyncMtime.delete(path);
        } else {
          const updated = await plugin.localStorageManager.handleReceivedUpdate(path, record.remoteContent);
          if (!updated) throw Error("虚拟配置写入本地存储失败：" + path);
          if (!current()) return;
          if (plugin.configHashManager?.isReady()) {
            plugin.configHashManager.setFileHash(path, remoteHash, record.remoteMtime || Date.now(), record.remoteContent.length);
            plugin.configHashManager.confirm?.(path, remoteHash);
          }
          plugin.lastSyncMtime.set(path, record.remoteMtime || Date.now());
        }
      } else {
        const adapter = plugin.app.vault.adapter;
        if (record.remoteDeleted) {
          plugin.lastSyncPathDeleted.add(path);
          try {
            if (!this.missing.has(record)) await adapter.remove(path);
          } finally {
            window.setTimeout(() => plugin.lastSyncPathDeleted.delete(path), 500);
          }
          if (!current()) return;
          plugin.configManager?.removeFileState(path);
          plugin.configHashManager?.removeFileHash?.(path);
          plugin.lastSyncMtime.delete(path);
        } else {
          await ensureParentDirs(adapter, path);
          await adapter.write(path, record.remoteContent, {
            ...(record.remoteCtime > 0 && { ctime: record.remoteCtime }),
            ...(record.remoteMtime > 0 && { mtime: record.remoteMtime }),
          });
          if (!current()) return;
          if (plugin.configManager) plugin.configManager.updateFileState(path, record.remoteMtime || Date.now());
          await this.confirmCopy(record, current, remoteHash);
          if (!current()) return;
          const { configReload } = await import("./operator_config");
          await configReload(path, plugin, false, record.remoteContent);
        }
      }
      if (!current()) return;
      plugin.pendingConfigModifies.delete(path);
      plugin.localStorageManager.savePending("pendingConfigModifies", plugin.pendingConfigModifies);
      plugin.pendingConfigDeleteAcks.delete(path);
    } finally {
      const { releaseIgnoredConfigFileDelayed } = await import("./operator_config").catch(() => ({
        releaseIgnoredConfigFileDelayed: null as null | ((p: FastSync, file: string, delay?: number) => void),
      }));
      if (releaseIgnoredConfigFileDelayed) releaseIgnoredConfigFileDelayed(plugin, path, RELEASE_IGNORE_DELAY_MS);
      else window.setTimeout(() => plugin.removeIgnoredConfigFile(path), RELEASE_IGNORE_DELAY_MS);
    }
  }
}


/** Resolve a config conflict through the plugin's config conflict manager. */
export async function resolveConfigConflict(
  plugin: FastSync,
  path: string,
  finalContent: string,
  action: ConfigConflictResolveAction = "content",
  displayed?: ConfigConflictRecord,
  onResolved?: () => void
): Promise<ConfigConflictResolveOutcome> {
  if (!plugin.configConflictManager) return "locked";
  return plugin.configConflictManager.resolve(path, finalContent, action, displayed, onResolved);
}
