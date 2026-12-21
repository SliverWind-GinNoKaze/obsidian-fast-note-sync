import { normalizePath } from "obsidian";

import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import {
  conflictBackupStem,
  conflictScope,
  dump,
  dumpError,
  getPluginDir,
  hashContent,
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
  remoteMtime: number;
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
  remoteMtime?: number;
  remoteCtime?: number;
  remoteDeleted?: boolean;
  reason?: ConfigConflictReason;
}

export type ConfigConflictResolveOutcome = "sent" | "offline" | "locked";
export type ConfigConflictResolveAction = "content" | "acceptRemoteDelete";

const RELEASE_IGNORE_DELAY_MS = 800;
const RESOLUTION_ACK_TIMEOUT_MS = 35000;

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
  private resolving = new Set<string>();
  private resolutionHashes = new Map<string, string>();
  private initialized = false;

  constructor(plugin: FastSync) {
    this.plugin = plugin;
  }

  /** Restore persisted config conflict paths and validate their snapshot files. */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    const stored = this.plugin.localStorageManager?.getConflictedConfigPaths?.() ?? new Set<string>();
    const scope = conflictScope(this.plugin);
    let changed = false;

    for (const rawPath of stored) {
      const path = normalizeConfigConflictPath(this.plugin, rawPath);
      const record = await this.readRecordFile(path);
      if (!record || record.scope !== scope || record.path !== path) {
        await this.removeRecordFile(path);
        changed = true;
        continue;
      }
      const localExists = path.startsWith(this.plugin.localStorageManager.syncPathPrefix)
        ? this.plugin.localStorageManager.getItemValue(this.plugin.localStorageManager.pathToKey(path) || "") !== null
        : await this.plugin.app.vault.adapter.exists(path).catch(() => false);
      if (!localExists) {
        await this.removeRecordFile(path);
        changed = true;
        continue;
      }
      this.conflicts.set(path, record);
    }

    if (changed || this.conflicts.size !== stored.size) this.persistPaths();
    this.plugin.statusBarManager?.updateConflictBadge();
  }

  /** Total number of unresolved config conflicts. */
  getCount(): number {
    return this.conflicts.size;
  }

  getPaths(): string[] {
    return Array.from(this.conflicts.keys());
  }

  has(path: string): boolean {
    return this.conflicts.has(normalizeConfigConflictPath(this.plugin, path));
  }

  /** True when local auto uploads must not bypass an unresolved config conflict. */
  isBlocked(path: string): boolean {
    const normalized = normalizeConfigConflictPath(this.plugin, path);
    return this.conflicts.has(normalized) && !this.resolving.has(normalized);
  }

  isResolving(path: string): boolean {
    return this.resolving.has(normalizeConfigConflictPath(this.plugin, path));
  }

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
      localHash: hashContent(localContent),
      remoteContent,
      remoteHash: input.remoteHash || hashContent(remoteContent),
      remoteMtime: input.remoteMtime ?? 0,
      remoteCtime: input.remoteCtime ?? 0,
      remoteDeleted: input.remoteDeleted === true,
      reason: input.reason ?? "modify",
      detectedAt: existing?.detectedAt ?? now,
      updatedAt: now,
    };

    if (existing &&
        existing.localContent === record.localContent &&
        existing.remoteContent === record.remoteContent &&
        existing.remoteDeleted === record.remoteDeleted &&
        existing.remoteHash === record.remoteHash) {
      return false;
    }

    this.conflicts.set(path, record);
    try {
      await this.writeRecordFile(record);
    } catch (error) {
      dumpError("[ConfigConflict] Failed to persist config conflict:", error);
    }
    this.persistPaths();

    const isNew = !existing;
    if (isNew) {
      this.plugin.syncState?.newConflictedPathsThisRound?.add(path);
      this.plugin.statusBarManager?.updateConflictBadge();
      showSyncNotice($("ui.status.config_conflict_protected", { path }), 8000, { tone: "warning" });
      SyncLogManager.getInstance().addLog(
        "receive",
        "ConfigModifyConflict",
        record.remoteDeleted
          ? `远端已删除配置，但本地存在未同步改动，已保留本地并标记为配置冲突: ${path}`
          : `本地配置存在未同步的改动，已保留本地版本并标记为配置冲突: ${path}`,
        "cancelled",
        path,
        this.plugin.settings?.vault
      );
    }
    return isNew;
  }

  /** Refresh the local snapshot from disk/localStorage before opening the resolver. */
  async refreshLocalSnapshot(path: string): Promise<ConfigConflictRecord | null> {
    const normalized = normalizeConfigConflictPath(this.plugin, path);
    const record = this.conflicts.get(normalized);
    if (!record) return null;
    const localContent = await this.readLocal(normalized);
    if (localContent === null) {
      await this.drop(normalized, false);
      return null;
    }
    if (localContent !== record.localContent) {
      record.localContent = localContent;
      record.localHash = hashContent(localContent);
      record.updatedAt = Date.now();
      this.conflicts.set(normalized, record);
      try {
        await this.writeRecordFile(record);
      } catch (error) {
        dumpError("[ConfigConflict] Failed to update local conflict snapshot:", error);
      }
      this.persistPaths();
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
    action: ConfigConflictResolveAction = "content"
  ): Promise<ConfigConflictResolveOutcome> {
    const plugin = this.plugin;
    const normalized = normalizeConfigConflictPath(plugin, path);
    const record = this.conflicts.get(normalized);
    if (!record) return "locked";

    const canResolve = () => !plugin.unloaded &&
      plugin.settings.configSyncEnabled &&
      !plugin.syncState.direction &&
      conflictScope(plugin) === record.scope &&
      this.conflicts.has(normalized) &&
      !this.resolutionHashes.has(normalized);

    if (!canResolve() || plugin.settings.readonlySyncEnabled) return "locked";
    if (!plugin.websocket?.isAuth || !plugin.websocket?.isConnected()) return "offline";

    return (await plugin.lockManager.withLock<ConfigConflictResolveOutcome>(normalized, async () => {
      if (!canResolve()) return "locked";
      if (!plugin.websocket?.isAuth || !plugin.websocket?.isConnected()) return "offline";

      if (action === "acceptRemoteDelete") {
        if (!record.remoteDeleted) return "locked";
        this.resolving.add(normalized);
        try {
          await this.applyRemoteToLocal(record);
          await this.drop(normalized, true);
          showSyncNotice($("ui.conflict.resolved_notice"), 3000, { tone: "success" });
          return "sent";
        } finally {
          this.resolving.delete(normalized);
        }
      }

      const currentLocal = await this.readLocal(normalized);
      if (currentLocal === null) return "locked";
      if (currentLocal !== record.localContent && currentLocal !== finalContent) return "locked";

      // Choosing the remote snapshot (or leaving it unchanged) needs no upload.
      if (!record.remoteDeleted &&
          finalContent === record.remoteContent &&
          record.remoteHash &&
          hashContent(finalContent) === record.remoteHash) {
        this.resolving.add(normalized);
        try {
          await this.applyRemoteToLocal(record);
          await this.drop(normalized, true);
          showSyncNotice($("ui.conflict.resolved_notice"), 3000, { tone: "success" });
          return "sent";
        } finally {
          this.resolving.delete(normalized);
        }
      }

      // Keep local / merged content: write it locally and upload through SettingModify.
      if (currentLocal !== finalContent) {
        await this.writeLocal(normalized, finalContent);
      }
      plugin.configHashManager?.removeFileHash?.(normalized);
      const finalHash = hashContent(finalContent);
      this.resolutionHashes.set(normalized, finalHash);
      this.resolving.add(normalized);
      try {
        const { configModify } = await import("./operator_config");
        const isVirtual = normalized.startsWith(plugin.localStorageManager.syncPathPrefix);
        const sent = isVirtual
          ? await configModify(normalized, plugin, false, finalContent) === true
          : await configModify(normalized, plugin, false) === true;
        if (!sent) {
          this.resolutionHashes.delete(normalized);
          return plugin.websocket?.isAuth ? "locked" : "offline";
        }
        window.setTimeout(() => {
          if (this.resolutionHashes.get(normalized) === finalHash) {
            this.resolutionHashes.delete(normalized);
          }
        }, RESOLUTION_ACK_TIMEOUT_MS);
        return "sent";
      } catch (error) {
        this.resolutionHashes.delete(normalized);
        throw error;
      } finally {
        this.resolving.delete(normalized);
      }
    }, { maxRetries: 5, retryInterval: 50 })) ?? "locked";
  }

  /** Called from receiveConfigModifyAck once the resolved content was accepted. */
  handleModifyAck(path: string, ackHash: string | undefined): void {
    if (!ackHash) return;
    const normalized = normalizeConfigConflictPath(this.plugin, path);
    const expected = this.resolutionHashes.get(normalized);
    if (!expected || expected !== ackHash || !this.conflicts.has(normalized)) return;
    this.resolutionHashes.delete(normalized);
    void this.drop(normalized, true);
  }

  /** Remove a conflict record and its backup snapshot. */
  async drop(path: string, logResolved = false): Promise<void> {
    const normalized = normalizeConfigConflictPath(this.plugin, path);
    const existed = this.conflicts.delete(normalized);
    this.resolutionHashes.delete(normalized);
    this.resolving.delete(normalized);
    if (!existed) return;
    this.persistPaths();
    await this.removeRecordFile(normalized);
    this.plugin.statusBarManager?.updateConflictBadge();
    this.plugin.smartSync?.resetPathRetry?.(normalized);
    if (logResolved) {
      SyncLogManager.getInstance().addLog(
        "receive",
        "ConfigModifyConflict",
        `配置冲突已解决: ${normalized}`,
        "success",
        normalized,
        this.plugin.settings?.vault
      );
      SyncLogManager.getInstance().resolveFailures?.(["ConfigModifyConflict", "ConfigModify"], normalized);
    }
  }

  /** Clear all config conflicts, e.g. when switching remote vault/account. */
  clearAll(): void {
    this.conflicts.clear();
    this.resolving.clear();
    this.resolutionHashes.clear();
    this.persistPaths();
    const adapter = this.plugin.app.vault.adapter;
    const root = conflictRootDir(this.plugin);
    void (async () => {
      try {
        if (await adapter.exists(root)) await adapter.rmdir(root, true);
      } catch (error) {
        dump("[ConfigConflict] Failed to remove config conflict directory:", error);
      }
    })();
    this.plugin.statusBarManager?.updateConflictBadge();
  }

  private persistPaths(): void {
    this.plugin.localStorageManager?.setConflictedConfigPaths?.(new Set(this.conflicts.keys()));
  }

  private async readRecordFile(path: string): Promise<ConfigConflictRecord | null> {
    try {
      const adapter = this.plugin.app.vault.adapter;
      const file = conflictRecordPath(this.plugin, path);
      if (!await adapter.exists(file)) return null;
      const parsed: unknown = JSON.parse(await adapter.read(file));
      if (!isConfigConflictRecord(parsed)) return null;
      return {
        ...parsed,
        remoteDeleted: parsed.remoteDeleted === true,
        detectedAt: typeof parsed.detectedAt === "number" ? parsed.detectedAt : Date.now(),
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      };
    } catch (error) {
      dumpError("[ConfigConflict] Failed to read config conflict record:", error);
      return null;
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
    await adapter.write(conflictRecordPath(this.plugin, record.path), JSON.stringify(record));
  }

  private async removeRecordFile(path: string): Promise<void> {
    try {
      const adapter = this.plugin.app.vault.adapter;
      const file = conflictRecordPath(this.plugin, path);
      if (await adapter.exists(file)) await adapter.remove(file);
      const dir = conflictScopeDir(this.plugin);
      if (await adapter.exists(dir)) {
        const listed = await adapter.list(dir);
        if (listed.files.length === 0 && listed.folders.length === 0) {
          await adapter.rmdir(dir, false).catch(() => {});
        }
      }
    } catch (error) {
      dump("[ConfigConflict] Failed to remove config conflict record:", error);
    }
  }

  private async readLocal(path: string): Promise<string | null> {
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
      return null;
    }
  }

  private async writeLocal(path: string, content: string): Promise<void> {
    const plugin = this.plugin;
    const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
    plugin.addIgnoredConfigFile(path);
    try {
      if (isVirtual) {
        await plugin.localStorageManager.handleReceivedUpdate(path, content);
      } else {
        await plugin.app.vault.adapter.write(path, content);
        if (plugin.configManager) plugin.configManager.updateFileState(path, Date.now());
        plugin.lastSyncMtime.set(path, Date.now());
        const { configReload } = await import("./operator_config");
        await configReload(path, plugin, false, content);
      }
    } finally {
      const { releaseIgnoredConfigFileDelayed } = await import("./operator_config").catch(() => ({
        releaseIgnoredConfigFileDelayed: null as null | ((p: FastSync, file: string, delay?: number) => void),
      }));
      if (releaseIgnoredConfigFileDelayed) releaseIgnoredConfigFileDelayed(plugin, path, RELEASE_IGNORE_DELAY_MS);
      else window.setTimeout(() => plugin.removeIgnoredConfigFile(path), RELEASE_IGNORE_DELAY_MS);
    }
  }

  private async applyRemoteToLocal(record: ConfigConflictRecord): Promise<void> {
    const plugin = this.plugin;
    const path = record.path;
    const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
    plugin.addIgnoredConfigFile(path);
    try {
      if (isVirtual) {
        if (!record.remoteDeleted) {
          await plugin.localStorageManager.handleReceivedUpdate(path, record.remoteContent);
          if (plugin.configHashManager?.isReady()) {
            plugin.configHashManager.setFileHash(path, record.remoteHash, record.remoteMtime || Date.now(), record.remoteContent.length);
            plugin.configHashManager.confirm?.(path, record.remoteHash);
          }
          plugin.lastSyncMtime.set(path, record.remoteMtime || Date.now());
        }
      } else {
        const adapter = plugin.app.vault.adapter;
        if (record.remoteDeleted) {
          if (await adapter.exists(path)) {
            plugin.lastSyncPathDeleted.add(path);
            try {
              await adapter.remove(path);
            } finally {
              window.setTimeout(() => plugin.lastSyncPathDeleted.delete(path), 500);
            }
          }
          plugin.configManager?.removeFileState(path);
          plugin.configHashManager?.removeFileHash?.(path);
        } else {
          await adapter.write(path, record.remoteContent, {
            ...(record.remoteCtime > 0 && { ctime: record.remoteCtime }),
            ...(record.remoteMtime > 0 && { mtime: record.remoteMtime }),
          });
          if (plugin.configManager) plugin.configManager.updateFileState(path, record.remoteMtime || Date.now());
          if (plugin.configHashManager?.isReady()) {
            const size = typeof TextEncoder !== "undefined"
              ? new TextEncoder().encode(record.remoteContent).byteLength
              : record.remoteContent.length;
            plugin.configHashManager.setFileHash(path, record.remoteHash, record.remoteMtime || Date.now(), size);
            plugin.configHashManager.confirm?.(path, record.remoteHash);
          }
          plugin.lastSyncMtime.set(path, record.remoteMtime || Date.now());
          const { configReload } = await import("./operator_config");
          await configReload(path, plugin, false, record.remoteContent);
        }
      }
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
  action: ConfigConflictResolveAction = "content"
): Promise<ConfigConflictResolveOutcome> {
  if (!plugin.configConflictManager) return "locked";
  return plugin.configConflictManager.resolve(path, finalContent, action);
}
