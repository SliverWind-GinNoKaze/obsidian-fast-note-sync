import { Platform, type TFile } from "obsidian";
import { isCloudPreviewOnly, getPluginDir, hashQueue, hashContentAsync, dump, isExternalDocumentPath, isPathExcluded, readVaultNoteText, showSyncNotice, isLargeBinarySyncRisk, describeBinarySyncLimit, logMemorySnapshot, readFileSnapshot, debounce, LocalStateFileMirror } from "../utils/helpers";
import type FastSync from "../../main";

const isExternalPath = (path: string): boolean =>
  typeof isExternalDocumentPath === "function" && isExternalDocumentPath(path);

const safeReadNoteText = (app: FastSync["app"], file: TFile): Promise<string> =>
  typeof readVaultNoteText === "function" ? readVaultNoteText(app, file) : app.vault.read(file);

/** Persisted hash partition schema version; incompatible versions are discarded. */
const HASH_SCHEMA_VERSION = 2;

const LOCAL_STORAGE_QUOTA_NOTICE =
  "本地存储配额（localStorage）已满，可能导致同步索引写入失败；请清理其他插件的缓存或重建同步索引。";

/**
 * 判断错误是否为浏览器/Electron localStorage 配额耗尽错误
 * Check whether an error thrown by localStorage is a quota exhaustion error.
 */
export function isQuotaExceededError(error: unknown): boolean {
  if (typeof error === "string") {
    return /quota/i.test(error);
  }
  if (!error || typeof error !== "object") {
    return false;
  }
  const err = error as { name?: unknown; code?: unknown; message?: unknown };
  if (err.name === "QuotaExceededError" || err.name === "NS_ERROR_DOM_QUOTA_REACHED") {
    return true;
  }
  if (err.code === 22 || err.code === 1014) {
    return true;
  }
  if (typeof err.message === "string" && /quota/i.test(err.message)) {
    return true;
  }
  return false;
}


/**
 * 哈希缓存结构
 */
interface HashCache {
  // Local proof of acknowledged bytes, never sent as the protocol hash.
  confirmedDigest?: string;
  hash: string;
  mtime: number;
  size: number;
}

/**
 * 文件哈希管理器
 * 负责管理文件路径与哈希值的映射关系,存储在 localStorage 中
 */
export class FileHashManager {
  private plugin: FastSync;
  private hashMap: Map<string, HashCache> = new Map();
  private syncHashMap: Map<string, string> = new Map(); // path -> baseHash
  private storageKey: string;
  private syncStorageKey: string;
  private isInitialized: boolean = false;
  // 脏标记 + 防抖落盘：高频单条写入（下载/Ack 路径）不再逐条同步整表 JSON.stringify，
  // 避免高频写 localStorage 阻塞主线程导致界面白屏
  private isDirty: boolean = false;
  private debouncedFlush: (() => void) & { cancel: () => void };
  // 文件镜像：localStorage 被移动端系统清除后的兜底恢复
  private mirror: LocalStateFileMirror;
  private syncMirror: LocalStateFileMirror;

  // The legacy snapshots are the base. Each bucket replaces its whole subset of
  // BOTH maps, including deletions. Never derive an ACK from a scanned hash.
  private migratedLegacy = false;
  private buckets?: Set<string>[];
  private changed = new Set<number>();
  // Record the expected generation BEFORE the debounce window. A crash can
  // leave both copies parseable but one generation behind. No per-edit journal.
  private revisions: number[] = Array.from({ length: 64 }, () => 0);
  private quarantined = new Set<number>();
  // A torn partition has lost its membership. A single ACK (or an empty
  // set) cannot certify the rest. Keep that distinction across restarts.
  private lostMembership = new Set<number>();
  private static readonly REPAIR_CACHE_TTL_MS = 5 * 60_000;
  private repairFailures = new Map<number, number>();
  private repairPulls = new Set<string>();
  private storageFailures = new Set<string>();
  private repairCache?: {
    scope: string;
    buckets: Set<number>;
    at: number;
    remote: Map<string, { contentHash?: string; size?: number }>;
  };
  private lastRepairPaused = false;

  private pendingMirrors = new Map<number, string>();
  private storageChecks = 0;
  private lastStorageErrorWasQuota = false;
  private manualRepairBypass = new Set<string>();

  clearRepairCache() {
    this.repairCache = undefined;
    this.lastRepairPaused = false;
  }

  /**
   * 清理全部隔离/修复运行期状态（不触碰哈希表本身）
   * Reset all quarantine/repair runtime state without touching the hash maps.
   */
  private resetRepairState() {
    this.quarantined.clear();
    this.lostMembership.clear();
    this.repairFailures.clear();
    this.repairPulls.clear();
    this.manualRepairBypass.clear();
    this.storageFailures.clear();
    this.storageChecks = 0;
    this.lastStorageErrorWasQuota = false;
    this.pendingMirrors.clear();
    this.clearRepairCache();
  }

  wasRepairPaused() {
    return this.lastRepairPaused;
  }

  private storageResult(key: string, ok: boolean, error?: unknown) {
    if (ok) {
      this.storageFailures.delete(key);
      if (!this.storageFailures.size) {
        this.storageChecks = 0;
        this.lastStorageErrorWasQuota = false;
      }
      return;
    }
    this.storageFailures.add(key);
    if (error !== undefined) {
      this.lastStorageErrorWasQuota = isQuotaExceededError(error);
    }
  }

  repairDelay() {
    return this.storageChecks >= 3 || [...this.repairFailures.values()].some(n => n >= 3) ? 900_000 : 60_000;
  }
  repairCount() { return this.quarantined.size + this.storageFailures.size; }
  awaitingRepair(path: string) {
    if (this.manualRepairBypass?.has(path)) return false;
    return !!this.quarantined?.size && this.quarantined.has(this.bucket(path)) && !this.syncHashMap.has(path);
  }
  /** 仅在旧协议发起重试时短暂放行。 / Temporary guard for legacy dispatch only. */
  releaseRepairHold(path: string) {
    if (!this.manualRepairBypass) this.manualRepairBypass = new Set();
    this.manualRepairBypass.add(path);
    this.repairPulls?.delete(path);
  }
  hasRepairBypass(path: string) { return this.manualRepairBypass?.has(path); }
  restoreRepairHold(path: string) { this.manualRepairBypass?.delete(path); }
  recoveryPulls() { return [...(this.repairPulls ?? [])].filter(path => this.requiresVerification(path)); }

  // Only read server inventory. Never infer a deletion or select a winner
  // from a damaged local baseline. Matching paths are independently reusable.
  async repairPartitions(current: () => boolean, pause: () => Promise<boolean>): Promise<boolean> {
    this.lastRepairPaused = false;
    const p = this.plugin;
    if (this.storageFailures.size && current()) {
      for (const [id, data] of this.pendingMirrors) {
        const saved = await this.bucketMirror(id).read();
        if (!current()) return false;
        if (saved === data && this.pendingMirrors.get(id) === data) {
          this.pendingMirrors.delete(id);
          this.changed.delete(id);
          this.storageResult("fns-hash-part-v1-" + id, true);
        }
      }
      if (this.storageFailures.has("revision")) {
        try {
          p.app.saveLocalStorage(this.revisionKey, JSON.stringify(this.revisions));
          this.storageResult("revision", true);
        } catch (error) { this.storageResult("revision", false, error); }
      }
      if (this.storageFailures.size && this.changed.size) this.saveBuckets();
      if (!this.storageFailures.size) {
        this.storageChecks = 0;
        this.lastStorageErrorWasQuota = false;
      } else if (++this.storageChecks === 3) {
        if (this.lastStorageErrorWasQuota) {
          dump("[IndexRecovery] localStorage quota exceeded while persisting sync hash index");
          showSyncNotice(LOCAL_STORAGE_QUOTA_NOTICE, 6000, { tone: "warning" });
        } else {
          showSyncNotice("多次保存同步记录失败，请检查本机存储空间和权限。", 6000, { tone: "warning" });
        }
      }
    }
    if (!this.quarantined.size || !this.buckets || !current()) return false;
    const ids = new Set(this.quarantined);
    const sortedIds = [...ids].sort((a, b) => a - b);
    const s = p.settings;
    const cacheScope = JSON.stringify([
      s.api ?? "", s.apiToken ?? "", s.vault ?? "",
      s.cloudPreviewEnabled ?? false, s.cloudPreviewTypeRestricted ?? false, s.noteSyncLimit ?? 20,
      s.binarySyncLimitEnabled ?? false, s.attachmentSyncLimit ?? 0,
      s.syncExcludeFolders ?? "", s.syncExcludeExtensions ?? "", s.syncExcludeWhitelist ?? "",
      s.syncListMode ?? "blacklist",
    ]);
    const blocked = new Map<number, Set<string>>();
    const block = (id: number, path: string) => {
      if (!blocked.has(id)) blocked.set(id, new Set());
      blocked.get(id)!.add(path);
    };
    const requests = new Set<string>();
    const remote = new Map<string, {contentHash?: string; size?: number}>();
    let count = 0;
    try {
      const cached = this.repairCache &&
        this.repairCache.scope === cacheScope &&
        Date.now() - this.repairCache.at < FileHashManager.REPAIR_CACHE_TTL_MS &&
        sortedIds.every(id => this.repairCache!.buckets.has(id))
        ? this.repairCache : undefined;
      if (cached) {
        for (const [path, item] of cached.remote) {
          if (ids.has(this.bucket(path))) remote.set(path, item);
        }
      } else {
        this.repairCache = undefined;
        for (const kind of ["note", "file"] as const) {
          if (!current()) return false;
          const list = await p.api.mirrorInventory(kind, sortedIds);
          if (!current()) return false;
          if (!list) throw Error("远端清单不可用");
          for (const item of list) {
            if (++count % 100 === 0 && await pause()) {
              this.lastRepairPaused = true;
              return false;
            }
            if (!ids.has(this.bucket(item.path)) || isPathExcluded(item.path, p)) continue;
            if (remote.has(item.path) || !item.contentHash || item.path.startsWith("/") ||
                item.path.split("/").some(part => !part || part === "." || part === "..") ||
                item.path.includes("\\") || (kind === "note") !== item.path.toLowerCase().endsWith(".md"))
              throw Error("远端清单不完整");
            if (kind === "file" && ((p.settings.cloudPreviewEnabled && isCloudPreviewOnly(item.path, p)) || isLargeBinarySyncRisk(item.size ?? 0, p))) continue;
            if (kind === "note" && (item.size ?? 0) > (p.settings.noteSyncLimit ?? 20) * 1048576) continue;
            remote.set(item.path, item);
          }
        }
        this.repairCache = {
          scope: cacheScope,
          buckets: new Set(sortedIds),
          at: Date.now(),
          remote: new Map(remote),
        };
      }
      for (const file of p.app.vault.getFiles()) {
        if (++count % 100 === 0 && await pause()) {
          this.lastRepairPaused = true;
          return false;
        }
        const path = file.path, id = this.bucket(path);
        if (!ids.has(id) || isPathExcluded(path, p)) continue;
        const item = remote.get(path);
        remote.delete(path);
        if (this.syncHashMap.has(path)) continue;
        const note = file.extension.toLowerCase() === "md";
        if (note ? file.stat.size > (p.settings.noteSyncLimit ?? 20) * 1048576 :
            (p.settings.cloudPreviewEnabled && isCloudPreviewOnly(path, p)) || isLargeBinarySyncRisk(file.stat.size, p)) continue;
        if (!item || p.syncState.conflictedPaths.has(path)) { block(id, path); continue; }
        if (!current()) return false;
        const {mtime, size} = file.stat;
        try {
          const snapshot = note ? {hash: await hashContentAsync(await p.app.vault.read(file)), size}
            : await readFileSnapshot(p.app, path, {expectedHash:item.contentHash});
          if (!current()) return false;
          if (file.path !== path || file.stat.mtime !== mtime || file.stat.size !== size ||
              p.app.vault.getFileByPath(path) !== file || this.syncHashMap.has(path)) {
            this.lastRepairPaused = true;
            return false;
          }
          if (!snapshot || snapshot.hash !== item.contentHash || (!note && snapshot.size !== item.size)) block(id, path);
          else this.setFileHash(path, snapshot.hash, mtime, snapshot.size);
        } catch { block(id, path); }
        if (await pause()) {
          this.lastRepairPaused = true;
          return false;
        }
      }
      if (!current()) return false;
      for (const path of remote.keys()) {
        // A directory/file collision must not stall unrelated repairs.
        if (!p.app.vault.getAbstractFileByPath(path)) requests.add(path);
        block(this.bucket(path), path);
      }
    } catch {
      this.repairCache = undefined;
      if (!current()) return false;
      for (const id of ids) block(id, "远端清单不可用");
      requests.clear();
    }
    if (!current()) return false;
    this.repairCache = undefined;
    this.repairPulls = requests;
    const failed = new Set<string>();
    for (const id of ids) {
      if (!this.quarantined.has(id)) continue;
      if (!blocked.has(id)) {
        this.lostMembership.delete(id);
        this.reserve(id);
        if (this.resolveQuarantine(id)) {
          this.repairFailures.delete(id);
          continue;
        }
      }
      const attempts = (this.repairFailures.get(id) ?? 0) + 1;
      this.repairFailures.set(id, attempts);
      if (attempts === 3) {
        for (const path of blocked.get(id) ?? ["分片 " + id]) failed.add(path);
      }
    }
    if (failed.size) {
      p.reportRepairFailure?.([...failed]);
      showSyncNotice("多次核对后仍有文件未能确认，已保留现有版本。请先备份，再查看失败日志。", 8000, {tone:"warning"});
    }
    this.saveBuckets();
    return [...requests].some(path => (this.repairFailures.get(this.bucket(path)) ?? 0) < 3);
  }

  private readonly revisionKey = "fns-hash-revisions-v2";
  private readonly schemaKey = "fns-hash-schema";
  private ensureSchemaVersion(): boolean {
    try {
      const saved: unknown = this.plugin.app.loadLocalStorage(this.schemaKey);
      if (saved == null) {
        this.plugin.app.saveLocalStorage(this.schemaKey, String(HASH_SCHEMA_VERSION));
        return true;
      }
      return Number(saved) === HASH_SCHEMA_VERSION;
    } catch {
      return false;
    }
  }
  private discardIncompatibleState(): void {
    this.hashMap.clear();
    this.syncHashMap.clear();
    this.partIds.clear();
    this.buckets = undefined;
    this.changed.clear();
    this.revisions.fill(-1);
    this.resetRepairState();
    this.migratedLegacy = false;
    try {
      for (let i = 0; i < 64; i++) this.plugin.app.saveLocalStorage("fns-hash-part-v1-" + i, null);
      this.plugin.app.saveLocalStorage("fns-hash-parts-v1", null);
      this.plugin.app.saveLocalStorage(this.storageKey, null);
      this.plugin.app.saveLocalStorage(this.syncStorageKey, null);
      this.plugin.app.saveLocalStorage(this.revisionKey, null);
      this.plugin.app.saveLocalStorage(this.schemaKey, String(HASH_SCHEMA_VERSION));
    } catch { /* schema marker will make the next start reject stale data again */ }
    this.mirror.scheduleWrite("{}");
    this.mirror.flush();
    this.syncMirror.scheduleWrite("{}");
    this.syncMirror.flush();
  }
  requiresVerification(path: string) {
    if (this.plugin?.syncState?.direction === "pull") return false;
    if (this.plugin?.smartSync?.interruptedPath?.(path)) return true;
    return this.awaitingRepair(path);
  }
  private reserve(id: number) {
    if (this.pendingMirrors.delete(id)) this.changed.delete(id);
    if (this.changed.has(id)) return;
    this.changed.add(id);
    // -1 means the revision index itself was unreadable. Do not turn
    // unrelated buckets back into trusted legacy data on the first repair.
    this.revisions[id] = this.revisions[id] < 0 ? Date.now() : this.revisions[id] + 1;
    try { this.plugin.app.saveLocalStorage(this.revisionKey, JSON.stringify(this.revisions)); this.storageResult("revision", true); }
    catch (error) {
      dump("Cannot mark pending hash partition", error);
      this.storageResult("revision", false, error);
    }
  }
  // FNV-1a over the header and the exact serialized rows (accidental damage).
  private checksum(data: string) {
    let h = 2166136261;
    for (let i=0; i<data.length; i++) h = Math.imul(h ^ data.charCodeAt(i), 16777619);
    return (h >>> 0).toString(16);
  }
  private partIds = new Set<number>();
  private bucketMirrors = new Map<number, LocalStateFileMirror>();
  private bucket(path: string) {
    let n = 2166136261;
    for (let i = 0; i < path.length; i++) n = Math.imul(n ^ path.charCodeAt(i), 16777619);
    return (n ^ (n >>> 16)) & 63;
  }
  private indexBuckets() {
    const sets = Array.from({ length: 64 }, () => new Set<string>());
    for (const map of [this.hashMap, this.syncHashMap]) {
      for (const path of map.keys()) sets[this.bucket(path)].add(path);
    }
    return this.buckets = sets;
  }
  private touch(path: string) {
    if (!this.buckets) return;
    const buckets = this.buckets;
    const id = this.bucket(path);
    if (this.hashMap.has(path) || this.syncHashMap.has(path)) buckets[id].add(path);
    else buckets[id].delete(path);
    this.reserve(id);
  }
  private bucketMirror(id: number) {
    let mirror = this.bucketMirrors.get(id);
    if (!mirror) {
      mirror = new LocalStateFileMirror(this.plugin, `hash-part-${id}.json`);
      this.bucketMirrors.set(id, mirror);
    }
    return mirror;
  }
  /**
   * Clear a quarantine once every known path in the bucket has a confirmed sync base.
   * 当分片内所有已知路径都有同步基准后，清除残留隔离标记。
   */
  private resolveQuarantine(id: number): boolean {
    if (!this.quarantined?.has(id) || this.lostMembership?.has(id) || !this.buckets) return false;
    const paths = this.buckets[id];
    if (!paths) return false;
    for (const path of paths) {
      if (!this.syncHashMap.has(path)) return false;
    }
    this.quarantined.delete(id);
    this.changed.add(id);
    return true;
  }
  private async restoreBuckets() {
    const app = this.plugin.app;
    let indexed = false;
    let invalidIndex = false;
    try {
      const saved: unknown = app.loadLocalStorage(this.revisionKey);
      if (typeof saved === "string") {
        const revisions: unknown = JSON.parse(saved);
        if (!Array.isArray(revisions) || revisions.length !== 64 ||
            !revisions.every((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= -1 && n < Number.MAX_SAFE_INTEGER)) {
          throw new Error("Invalid revision index");
        }
        this.revisions = revisions;
      } else if (saved != null) {
        throw new Error("Invalid revision index");
      }
    } catch (error) { invalidIndex = true; dump("Invalid hash revisions", error); }
    try {
      const saved: unknown = app.loadLocalStorage("fns-hash-parts-v1");
      if (Array.isArray(saved) && saved.length <= 64 &&
          saved.every((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n < 64)) {
        this.partIds = new Set<number>(saved);
        indexed = true;
      }
    } catch (error) { dump("Hash part index unavailable", error); }
    // Only enumerate disk on migration / local storage eviction. Never wait
    // indefinitely for a config directory just to start note sync.
    if ((!indexed || invalidIndex) && app.vault.adapter.list) {
      let timer: number | undefined;
      try {
        const listing = await Promise.race([app.vault.adapter.list(getPluginDir(this.plugin)),
          new Promise<never>((_, reject) => { timer = window.setTimeout(reject, 3000); })]);
        for (const file of listing.files) {
          const n = /(?:^|\/)hash-part-(\d{1,2})\.json$/.exec(file);
          if (n && Number(n[1]) < 64) this.partIds.add(Number(n[1]));
        }
      } catch (error) {
        // Unverified old snapshots cannot authorize an offline deletion.
        this.syncHashMap.clear();
        this.hashMap.clear();
        invalidIndex = true;
        dump("Hash mirrors unavailable, scheduling background verification");
        dump("Hash part listing failed", error);
      } finally { if (timer !== undefined) window.clearTimeout(timer); }
    }
    if (invalidIndex) this.revisions.fill(-1);
    const damaged: number[] = [];
    for (let id = 0; id < 64; id++) {
      const key = "fns-hash-part-v1-" + id;
      let local: unknown;
      try { local = app.loadLocalStorage(key); } catch (e) { dump("Hash cache read failed", e); }
      const apply = (value: unknown) => {
        if (typeof value !== "string") return false;
        try {
          const expected = this.revisions[id];
          let revision = 0, guarded = false, incomplete = false;
          let payload = value;
          if (value.startsWith("v2:")) {
            const match = /^v2:([0-9a-f]+):(\d+):(\d+):([012]):/.exec(value);
            if (!match || Number(match[2]) !== id ||
                this.checksum(value.slice(4 + match[1].length)) !== match[1]) return false;
            revision = Number(match[3]);
            if (!Number.isSafeInteger(revision) || revision <= 0) return false;
            guarded = match[4] !== "0";
            incomplete = match[4] === "2";
            payload = value.slice(match[0].length);
          }
          if (expected < 0 || revision < expected) return false;
          const isValidCache = (v: unknown): v is HashCache => {
            if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
            const rec = v as Record<string, unknown>;
            return typeof rec.hash === "string" && typeof rec.mtime === "number" && Number.isFinite(rec.mtime) && typeof rec.size === "number" && Number.isFinite(rec.size);
          };
          const isBucketRow = (row: unknown): row is [string, HashCache | null, string | null] =>
            Array.isArray(row) && row.length === 3 &&
            typeof row[0] === "string" && this.bucket(row[0]) === id &&
            (row[1] === null || isValidCache(row[1])) &&
            (row[2] === null || typeof row[2] === "string");
          const parsedRows: unknown = JSON.parse(payload);
          if (!Array.isArray(parsedRows) || !parsedRows.every(isBucketRow)) return false;
          if (new Set(parsedRows.map(row => row[0])).size !== parsedRows.length) return false;
          this.revisions[id] = revision;
          if (guarded) this.quarantined.add(id);
          if (incomplete) this.lostMembership.add(id);
          const set = (this.buckets ?? this.indexBuckets())[id];
          for (const path of set) { this.hashMap.delete(path); this.syncHashMap.delete(path); }
          set.clear();
          let prunedBucket = false;
          for (const [path, cache, base] of parsedRows) {
            if (isExternalPath(path)) {
              prunedBucket = true;
              continue;
            }
            set.add(path);
            if (cache) this.hashMap.set(path, cache);
            if (base !== null) this.syncHashMap.set(path, base);
          }
          if (prunedBucket) this.changed.add(id);
          return true;
        } catch { return false; }
      };
      if (apply(local)) { this.partIds.add(id); continue; }
      if (this.revisions[id] || this.partIds.has(id) || local != null) {
        this.partIds.add(id);
        const mirror = this.revisions[id] < 0 ? null : await this.bucketMirror(id).read();
        if (!apply(mirror)) {
          const set = (this.buckets ?? this.indexBuckets())[id];
          for (const path of set) { this.hashMap.delete(path); this.syncHashMap.delete(path); }
          set.clear();
          this.quarantined.add(id);
          this.lostMembership.add(id);
          damaged.push(id);
          continue;
        }
        try { app.saveLocalStorage(key, mirror); } catch (e) { dump("Hash cache restore failed", e); }
      }
    }
    if (damaged.length) {
      dump("Hash partitions queued for silent repair", damaged);
      // Leave the originals untouched until the scan produces replacement
      // data. A transient read failure must not overwrite a healthy mirror.
    }
    if (!this.buckets && this.hashMap.size >= 1024) this.indexBuckets();
    // A previously guarded shard whose paths are all verified no longer needs isolation.
    let cleared = false;
    for (const id of Array.from(this.quarantined)) {
      if (damaged.includes(id)) continue;
      if (this.resolveQuarantine(id)) cleared = true;
    }
    if (cleared || this.changed.size > 0) this.saveBuckets();
  }
  private saveBuckets() {
    if (!this.buckets) return;
    const previousCount = this.partIds.size;
    for (const id of this.changed) {
      this.partIds.add(id);
      const rows = JSON.stringify(Array.from(this.buckets[id], path =>
        [path, this.hashMap.get(path) ?? null, this.syncHashMap.get(path) ?? null]));
      const payload = id + ":" + this.revisions[id] + ":" + (this.lostMembership.has(id) ? 2 : Number(this.quarantined.has(id))) + ":" + rows;
      const data = "v2:" + this.checksum(payload) + ":" + payload;
      const key = "fns-hash-part-v1-" + id;
      try {
        this.plugin.app.saveLocalStorage(key, data);
        this.changed.delete(id);
        this.pendingMirrors.delete(id);
        this.storageResult(key, true);
      } catch (e) {
        try { this.plugin.app.saveLocalStorage(key, null); } catch { /* quota */ }
        this.pendingMirrors.set(id, data);
        this.storageResult(key, false, e);
        this.isDirty = true;
        dump("Hash cache write failed", e);
      }
      const mirror = this.bucketMirror(id);
      mirror.scheduleWrite(data);
      mirror.flush();
    }
    if (this.partIds.size !== previousCount) {
      try { this.plugin.app.saveLocalStorage("fns-hash-parts-v1", [...this.partIds]); }
      catch (error) {
        try { this.plugin.app.saveLocalStorage("fns-hash-parts-v1", null); } catch { /* use disk */ }
        if (isQuotaExceededError(error)) {
          this.lastStorageErrorWasQuota = true;
          dump("[IndexRecovery] localStorage quota exceeded while saving hash part index", error);
        } else {
          dump("Hash index write failed", error);
        }
      }
    }
  }

  constructor(plugin: FastSync) {
    this.plugin = plugin;
    // 与 vault 名无关的稳定存储键：iCloud 手机端会把库文件夹改名，绑定 vault 名的旧 key 会失效
    // (与 local_storage_manager.ts getInternalKey 的修复同理)，历史键迁移见 loadLegacyMap
    this.storageKey = `fns-fileHashMap`;
    this.syncStorageKey = `fns-syncHashMap`;
    this.debouncedFlush = debounce(() => this.flush(), 500);
    this.mirror = new LocalStateFileMirror(plugin, "fileHashMap.json");
    this.syncMirror = new LocalStateFileMirror(plugin, "syncHashMap.json");
  }

  /**
   * 标记为脏并安排一次防抖落盘（用于高频单条写入路径）
   */
  private scheduleSave(): void {
    this.isDirty = true;
    this.debouncedFlush();
  }

  /**
   * 立即将脏数据落盘（用于同步结束、插件卸载等需要保证持久化的时机）
   */
  flush(): void {
    this.debouncedFlush.cancel();
    if (this.isDirty) {
      this.isDirty = false;
      if (this.buckets) this.saveBuckets();
      else this.saveToStorage();
    }
    // 最后冲镜像：既包含 saveToStorage 刚安排的一份，也包含与 isDirty 无关的防抖中镜像写
    this.mirror.flush();
    this.syncMirror.flush();
  }

  /**
   * 初始化哈希表
   * 只在 localStorage 不存在时执行完整的文件遍历；localStorage 未命中时先尝试文件镜像恢复，
   * 镜像也没有才真正重建 (移动端 localStorage 被系统清除时避免每次启动全量重建 + 弹通知)
   */
  async initialize(): Promise<void> {
    dump("FileHashManager: 开始初始化");

    if (!this.ensureSchemaVersion()) {
      dump(`FileHashManager: 不兼容的缓存 schema，已丢弃旧状态并重建 (expected ${HASH_SCHEMA_VERSION})`);
      this.discardIncompatibleState();
      await this.buildFileHashMap();
      this.saveSyncToStorage();
      if (this.hashMap.size >= 1024) this.indexBuckets();
      this.isInitialized = true;
      return;
    }

    // 1. 先恢复云端确认同步基准表 (syncHashMap)，防止后续保存 hashMap 时把空的 syncHashMap 写覆盖掉
    const hasRestoredSync = await this.restoreSnapshot(
      this.syncStorageKey, this.syncMirror, raw => this.parseAndLoadSync(raw)
    );
    const hasRestoredMap = await this.restoreSnapshot(
      this.storageKey, this.mirror, raw => this.parseAndLoad(raw)
    ) || this.loadLegacyMap();

    if (!hasRestoredMap) {
      dump("FileHashManager: localStorage 与文件镜像均无本地缓存,开始构建哈希映射");
      await this.buildFileHashMap();
    }

    // Only the legacy single-map format contained an implicit remote baseline.
    if (!hasRestoredSync) {
      if (this.migratedLegacy) {
        for (const [path, cache] of this.hashMap) {
          // #326: 0-byte empty files have no trusted sync baseline; skip them during migration
          // so a fabricated baseline never bypasses empty-note protection.
          if (cache.size === 0) continue;
          this.syncHashMap.set(path, cache.hash);
        }
      }
      this.saveSyncToStorage();
    }

    await this.restoreBuckets();
    this.isInitialized = true;
  }

  // For single-map stores a quota failure may leave a valid but stale local copy.
  // 单表写入遇到配额时，按校验后的版本选取更新副本。分片仍由 restoreBuckets 仲裁。
  private generation = 0;

  private encodeSnapshot(key: string, rows: string): string {
    this.generation = Math.max(this.generation + 1, Date.now());
    const generation = this.generation;
    return JSON.stringify({ format: "fns-map-1", generation, rows,
      checksum: this.checksum(key + ":" + generation + ":" + rows) });
  }

  private decodeSnapshot(key: string, data: unknown) {
    if (typeof data !== "string" || !data) return null;
    try {
      const parsed: unknown = JSON.parse(data);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const obj = parsed as Record<string, unknown>;
      if (obj.format !== "fns-map-1") return { generation: 0, rows: data };
      const { generation, rows, checksum } = obj;
      if (typeof generation !== "number" || !Number.isSafeInteger(generation) ||
          generation <= 0 || generation >= Number.MAX_SAFE_INTEGER || typeof rows !== "string" ||
          this.checksum(key + ":" + generation + ":" + rows) !== checksum) return null;
      return { generation, rows };
    } catch { return null; }
  }

  private async restoreSnapshot(key: string, mirror: LocalStateFileMirror, accept: (rows: string) => boolean) {
    let local: unknown;
    try { local = this.plugin.app.loadLocalStorage(key); }
    catch (error) { dump("Cannot read local hash snapshot", error); }
    const disk = await mirror.read().catch(() => null);
    const copies = [local, disk].map(raw => ({ raw, snapshot: this.decodeSnapshot(key, raw) }));
    copies.sort((a, b) => (b.snapshot?.generation ?? -1) - (a.snapshot?.generation ?? -1));
    for (const { raw, snapshot } of copies) {
      if (!snapshot) continue;
      this.generation = Math.max(this.generation, snapshot.generation);
      const previousGeneration = this.generation;
      if (!accept(snapshot.rows)) continue;
      if (raw !== local && typeof raw === "string" && this.generation === previousGeneration) {
        try { this.plugin.app.saveLocalStorage(key, raw); }
        catch (error) { dump("Unable to refresh local hash snapshot", error); }
      }
      return true;
    }
    return false;
  }

  private parseSyncData(data: string): Map<string, string> | null {
    try {
      const parsed: unknown = JSON.parse(data);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        dump("FileHashManager: 同步基准哈希数据格式非法（非对象）");
        return null;
      }
      const nextMap = new Map<string, string>();
      for (const [path, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (isExternalPath(path)) continue;
        if (typeof value !== "string") {
          dump("FileHashManager: 同步基准哈希条目格式非法", path);
          return null;
        }
        nextMap.set(path, value);
      }
      return nextMap;
    } catch (error) {
      dump("FileHashManager: 解析同步基准哈希数据失败", error);
      return null;
    }
  }

  private parseAndLoadSync(data: string): boolean {
    const parsedMap = this.parseSyncData(data);
    if (!parsedMap) return false;
    this.syncHashMap = parsedMap;
    return true;
  }

  /**
   * 检查是否已初始化
   */
  isReady(): boolean {
    return this.isInitialized;
  }

  private async buildFileHashMap(targetMap?: Map<string, HashCache>, persist: boolean = true): Promise<Map<string, HashCache>> {
    const notice = showSyncNotice("正在初始化文件哈希映射...", 0, { tone: "info" });
    const buildTarget = targetMap ?? new Map<string, HashCache>();

    try {
      const files = this.plugin.app.vault.getFiles();

      const totalFiles = files.length;
      let processedFiles = 0;

      dump(`FileHashManager: 开始遍历 ${totalFiles} 个文件`);

      const hashes = hashQueue(this.plugin);

      for (const file of files) {
        // 跳过已排除的文件
        if (isPathExcluded(file.path, this.plugin)) {
          processedFiles++;
          continue;
        }

        if (file.extension.toLowerCase() !== "md" && isLargeBinarySyncRisk(file.stat.size, this.plugin)) {
          dump(`FileHashManager: skip large binary hash (${describeBinarySyncLimit(this.plugin)} limit): ${file.path}`, file.stat.size);
          processedFiles++;
          continue;
        }

        await hashes.schedule(file.stat.size, async () => {
          try {
            let contentHash: string;

            // 根据文件类型选择不同的哈希计算方式
            if (file.extension.toLowerCase() === "md") {
              // md 文件使用文本内容计算哈希（非空但不可读的文件不得按空文本入库缓存）
              let content: string | null = await safeReadNoteText(this.plugin.app, file);
              contentHash = await hashContentAsync(content);
              content = null; // 显式释放引用 (Explicitly release reference)
              buildTarget.set(file.path, {
                hash: contentHash,
                mtime: file.stat.mtime,
                size: file.stat.size
              });
            } else {
              const snapshot = await readFileSnapshot(this.plugin.app, file.path);
              if (!snapshot) return;
              contentHash = snapshot.hash;
              logMemorySnapshot(`after hash ${file.path}`);
              buildTarget.set(file.path, {
                hash: contentHash,
                mtime: snapshot.mtime,
                size: snapshot.size
              });
            }
          } catch (error) {
            // 单个文件哈希计算失败不应中断整个构建过程
            const msg = error instanceof Error ? error.message : String(error);
            dump(`FileHashManager: 计算哈希失败，跳过文件: ${file.path}`, error);
            console.warn(`[FastNoteSync] 跳过文件 ${file.path}: ${msg}`);
          }
        });

        processedFiles++;

        // 每处理 50 个文件更新一次进度 (Update progress every 50 files)
        if (processedFiles % 50 === 0) {
          notice.setMessage(`正在初始化文件哈希映射... (${processedFiles}/${totalFiles})`);
          // 让出主线程,避免阻塞 UI
          await new Promise(resolve => window.setTimeout(resolve, 0));
        }
      }

      // 等待所有并发哈希任务收尾，确保后续落盘基于完整结果
      await hashes.drain();

      if (persist) {
        this.hashMap = buildTarget;
        // 仅保存本地缓存表，避免覆盖 syncHashMap
        this.saveHashMapOnlyToStorage();
      }

      notice.setMessage(`文件哈希映射初始化完成! 共处理 ${totalFiles} 个文件`);
      window.setTimeout(() => notice.hide(), 3000);

      dump(`FileHashManager: 构建完成,共 ${totalFiles} 个文件`);
      return buildTarget;
    } catch (error) {
      notice.hide();
      const msg = error instanceof Error ? error.message : String(error);
      showSyncNotice(`文件哈希映射初始化失败: ${msg}`, 2500, { tone: "error" });
      dump("FileHashManager: 构建失败", error);
      throw error;
    }
  }

  /**
   * 获取有效的哈希值
   * 如果缓存存在且 mtime/size 匹配，则返回缓存的哈希，否则返回 null
   */
  getValidHash(path: string, mtime: number, size: number): string | null {
    return this.getValidHashEntry(path, mtime, size)?.hash ?? null;
  }

  // 部分 Android 文件系统对个别文件报 stat.size=0 但内容可读；仅在 Android 平台下同一 mtime 且缓存记录了真实大小时视为有效，避免桌面/iOS 同毫秒真实清空为 0 字节时误命中旧缓存
  getValidHashEntry(path: string, mtime: number, size: number): HashCache | null {
    if (isExternalPath(path)) return null;
    const cache = this.hashMap.get(path);
    if (cache && cache.mtime === mtime && (cache.size === size || (Boolean(Platform?.isAndroidApp) && size === 0 && cache.size > 0))) {
      return cache;
    }
    return null;
  }

  /**
   * 获取指定路径的同步基准哈希值 (提供给同步作为 baseHash 的唯一来源)
   */
  getPathHash(path: string): string | null {
    if (isExternalPath(path)) return null;
    return this.syncHashMap.get(path) || null;
  }

  /**
   * 获取已成功同步的所有文件路径 (用于检测离线删除与拉取缺失文件)
   */
  getAllPaths(): string[] {
    return Array.from(this.syncHashMap.keys()).filter(path => !isExternalPath(path));
  }

  /**
   * 添加或更新单个文件的对齐基准哈希值 (在 Ack 确认或收到推送时调用)
   */
  setFileHash(path: string, hash: string, mtime: number = 0, size: number = 0, digest?: string): void {
    if (isExternalPath(path)) return;
    this.manualRepairBypass?.delete(path);
    if (this.syncHashMap.get(path) === hash && this.getValidHash(path, mtime, size) === hash &&
        (!digest || digest === this.getConfirmedDigest(path))) return;
    this.cacheHash(path, hash, mtime, size, digest);
    this.syncHashMap.set(path, hash);
    this.touch(path);
    this.resolveQuarantine(this.bucket(path));
    this.scheduleSave();
  }

  getConfirmedDigest(path: string): string | undefined {
    const cache = this.hashMap.get(path);
    return cache && cache.hash === this.syncHashMap.get(path) ? cache.confirmedDigest : undefined;
  }

  private cacheHash(path: string, hash: string, mtime: number, size: number, digest?: string) {
    if (isExternalPath(path)) return;
    const previous = this.hashMap.get(path);
    const confirmedDigest = digest ?? (previous?.hash === hash && previous.size === size ? previous.confirmedDigest : undefined);
    this.hashMap.set(path, confirmedDigest ? { hash, mtime, size, confirmedDigest } : { hash, mtime, size });
  }

  /**
   * 仅更新本地哈希缓存表 (不触碰同步基准表 syncHashMap)
   * Update only the local hash cache (hashMap) without touching syncHashMap
   */
  setLocalHashCache(path: string, hash: string, mtime: number, size: number): void {
    if (isExternalPath(path)) return;
    if (this.getValidHash(path, mtime, size) === hash) return;
    this.cacheHash(path, hash, mtime, size);
    this.touch(path);
    this.scheduleSave();
  }

  /**
   * SyncEnd 兜底补偿写入 (仅更新本地缓存, 绝不更新同步基准表)
   * SyncEnd fallback cannot prove server confirmed the write; only Ack path may update syncHashMap
   */
  setFileHashes(entries: Iterable<[string, string]>, getStat?: (path: string) => { mtime?: number; size?: number } | null | undefined): void {
    let changed = false;
    for (const [path, hash] of entries) {
      if (isExternalPath(path)) continue;
      const stat = getStat?.(path);
      this.cacheHash(path, hash, stat?.mtime || 0, stat?.size || 0);
      this.touch(path);
      changed = true;
    }
    if (changed) this.scheduleSave();
  }

  /**
   * 删除指定路径的哈希
   */
  removeFileHash(path: string): void {
    const deleted1 = this.hashMap.delete(path);
    const deleted2 = this.syncHashMap.delete(path);
    if (deleted1 || deleted2) {
      this.touch(path);
      this.resolveQuarantine(this.bucket(path));
      this.scheduleSave();
    }
  }

  removeFileHashes(paths: Iterable<string>): void {
    let changed = false;
    const touched = new Set<number>();
    for (const path of paths) {
      const local = this.hashMap.delete(path);
      const remote = this.syncHashMap.delete(path);
      if (!local && !remote) continue;
      changed = true;
      this.touch(path);
      touched.add(this.bucket(path));
    }
    if (changed) {
      for (const id of touched) this.resolveQuarantine(id);
      this.scheduleSave();
    }
  }

  /**
   * 从 localStorage 加载哈希映射
   */
  private loadLegacyMap(): boolean {
    try {
      let data: string | null = null;
      const vaultName = this.plugin.app.vault.getName();
      const legacyKeys = [
        `fns-${vaultName}-fileHashMap`,                      // 上一版：绑定本地库名的稳定前缀
        `fast-note-sync-${vaultName}-fileHashMap`,           // 更早版
        `fast-note-sync-${vaultName}-file-hash-map`,         // 更更早版
        `fast-note-sync-file-hash-map-${vaultName}`,         // 最原始格式
      ];
      for (const legacyKey of legacyKeys) {
        data = this.plugin.app.loadLocalStorage(legacyKey) as string | null;
        if (data) break;
      }

      if (!data) return false;
      const ok = this.parseAndLoad(data);
      if (ok) {
        this.migratedLegacy = true;
        this.saveHashMapOnlyToStorage();
      }
      return ok;
    } catch (error) {
      dump("FileHashManager: 从 localStorage 加载失败", error);
      return false;
    }
  }

  private parseHashMapData(data: string): { map: Map<string, HashCache>; needsSave: boolean } | null {
    try {
      const parsed: unknown = JSON.parse(data);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        dump("FileHashManager: 哈希表数据格式非法（非对象）");
        return null;
      }
      // 数据迁移逻辑：如果值是字符串，说明是旧版数据，需要重新构建或设为默认值
      // Data migration: if value is string, it's old version data; need to migrate or default
      const migratedMap = new Map<string, HashCache>();
      let needsSave = false;

      for (const [path, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (isExternalPath(path)) {
          needsSave = true;
          continue;
        }
        if (typeof value === "string") {
          // 旧版数据：只有哈希。由于缺失 mtime/size，我们将它们设为 0，
          // 这样下次同步时会重新触发计算并更新为新格式。
          // Old data: hash only. Set mtime/size to 0 so next sync triggers recalculation and updates to new format.
          migratedMap.set(path, { hash: value, mtime: 0, size: 0 });
          needsSave = true;
        } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
          const entry = value as Record<string, unknown>;
          if (
            typeof entry.hash !== "string" ||
            typeof entry.mtime !== "number" ||
            !Number.isFinite(entry.mtime) ||
            typeof entry.size !== "number" ||
            !Number.isFinite(entry.size)
          ) {
            dump("FileHashManager: 哈希表条目格式非法", path);
            return null;
          }
          migratedMap.set(path, { hash: entry.hash, mtime: entry.mtime, size: entry.size,
            ...(typeof entry.confirmedDigest === "string" ? { confirmedDigest: entry.confirmedDigest } : {}) });
        } else {
          dump("FileHashManager: 哈希表条目值类型非法", path);
          return null;
        }
      }

      return { map: migratedMap, needsSave };
    } catch (error) {
      dump("FileHashManager: 解析哈希表数据失败", error);
      return null;
    }
  }

  /**
   * 解析哈希表数据并装入 this.hashMap，兼容旧版仅存哈希字符串的格式
   * Parse hash map data and load it into this.hashMap, compatible with the old hash-only string format
   */
  private parseAndLoad(data: string): boolean {
    const result = this.parseHashMapData(data);
    if (!result) return false;
    this.hashMap = result.map;
    if (result.needsSave) this.saveHashMapOnlyToStorage();
    return true;
  }

  /**
   * 仅保存本地哈希缓存表 (hashMap) 到 localStorage 与文件镜像，绝不触碰 syncHashMap
   */
  private saveHashMapOnlyToStorage(): void {
    let data: string;
    try {
      const obj = Object.fromEntries(this.hashMap);
      data = this.encodeSnapshot(this.storageKey, JSON.stringify(obj));
    } catch (error) {
      dump("FileHashManager: 序列化哈希表失败", error);
      return;
    }

    try {
      this.plugin.app.saveLocalStorage(this.storageKey, data);
      if (!this.storageFailures.size) this.lastStorageErrorWasQuota = false;
    } catch (error) {
      this.lastStorageErrorWasQuota = isQuotaExceededError(error);
      dump("FileHashManager: 保存到 localStorage 失败", error);
      if (this.lastStorageErrorWasQuota) {
        dump("[IndexRecovery] localStorage quota exceeded while saving fileHashMap");
        showSyncNotice(LOCAL_STORAGE_QUOTA_NOTICE, 6000, { tone: "warning" });
      } else {
        const msg = error instanceof Error ? error.message : String(error);
        showSyncNotice(`保存文件哈希映射失败: ${msg}`, 2500, { tone: "error" });
      }
    }

    // 即使 localStorage 写入失败 (如配额)，镜像写入也照常进行
    this.mirror.scheduleWrite(data);
  }

  /**
   * 保存本地哈希映射及同步基准表到 localStorage，同时镜像写入文件 (兜底移动端 localStorage 被清除)
   */
  private replaceSnapshot() {
    if (!this.buckets) { this.saveToStorage(); return; }
    this.indexBuckets();
    for (let i = 0; i < 64; i++) this.reserve(i);
    this.isDirty = true;
    this.flush();
  }

  private saveToStorage(): void {
    this.isDirty = false;
    this.debouncedFlush.cancel();
    this.saveHashMapOnlyToStorage();
    this.saveSyncToStorage();
    if (!this.buckets && this.hashMap.size >= 1024) this.indexBuckets();
  }

  private saveSyncToStorage(): void {
    let data: string;
    try {
      const obj = Object.fromEntries(this.syncHashMap);
      data = this.encodeSnapshot(this.syncStorageKey, JSON.stringify(obj));
    } catch (error) {
      dump("FileHashManager: 序列化同步基准哈希表失败", error);
      return;
    }

    try {
      this.plugin.app.saveLocalStorage(this.syncStorageKey, data);
      if (!this.storageFailures.size) this.lastStorageErrorWasQuota = false;
    } catch (error) {
      this.lastStorageErrorWasQuota = isQuotaExceededError(error);
      dump("FileHashManager: 保存同步基准哈希表到 localStorage 失败", error);
      if (this.lastStorageErrorWasQuota) {
        dump("[IndexRecovery] localStorage quota exceeded while saving syncHashMap");
      }
    }

    this.syncMirror.scheduleWrite(data);
  }

  /**
   * 手动重建哈希表 (先构建临时表，完成后原子替换并持久化，避免中途失败清空已有数据)
   * 用于命令面板
   */
  async rebuildHashMap(): Promise<void> {
    dump("FileHashManager: 手动重建哈希映射");
    const nextHashMap = new Map<string, HashCache>();
    await this.buildFileHashMap(nextHashMap, false);
    // Re-reading local bytes cannot acknowledge a pending upload or deletion.
    this.hashMap = nextHashMap;
    this.replaceSnapshot();
  }

  /**
   * 清理所有哈希表内容
   */
  clearAll(): void {
    this.hashMap.clear();
    this.syncHashMap.clear();
    this.changed.clear();
    // 完整重置（切库/清缓存）必须同时解除隔离、丢失成员与修复失败标记，
    // 否则空 syncHashMap 会让旧分片路径一直处于 awaitingRepair 并永久跳过同步。
    // A full reset must also drop quarantine/lost-membership/repair-failure state;
    // otherwise an empty syncHashMap keeps old shard paths awaitingRepair forever.
    this.resetRepairState();
    // 写空旧版缓存与文件镜像，避免重启或镜像恢复时回落旧数据。
    // Persist empty legacy caches and file mirrors so no stale snapshot can return.
    this.saveToStorage();
    if (this.buckets) {
      // 重写全部 64 个分片，覆盖旧的 guarded/incomplete 分片头。
      // Rewrite all 64 shards so stale guarded/incomplete headers are overwritten.
      this.replaceSnapshot();
    }
    this.flush();
  }

  /**
   * 批量更新扫描得出的哈希值 (仅写入本地缓存以优化性能，绝不更新同步基准表)
   */
  bulkSetFromScanned(scanned: Map<string, { hash: string; mtime: number; size: number }>): void {
    if (scanned.size === 0) return;
    let changed = false;
    for (const [path, cache] of scanned) {
      const existing = this.hashMap.get(path);
      if (existing && existing.mtime === cache.mtime && existing.size === cache.size && existing.hash === cache.hash) continue;
      if (!existing || existing.mtime <= cache.mtime) {
        this.cacheHash(path, cache.hash, cache.mtime, cache.size);
        this.touch(path);
        changed = true;
      }
    }
    if (changed) {
      this.scheduleSave();
    }
  }

  /**
   * 清理已排除文件的哈希
   * 当同步排除设置变更时调用
   */
  cleanupExcludedHashes(): void {
    let deletedCount = 0;
    const allPaths = new Set<string>([...this.hashMap.keys(), ...this.syncHashMap.keys()]);
    for (const path of allPaths) {
      if (isPathExcluded(path, this.plugin)) {
        const removedLocal = this.hashMap.delete(path);
        const removedSync = this.syncHashMap.delete(path);
        if (removedLocal || removedSync) {
          this.touch(path);
          deletedCount++;
        }
      }
    }

    if (deletedCount > 0) {
      dump(`FileHashManager: 清理了 ${deletedCount} 个已排除文件的哈希`);
      this.scheduleSave();
    }
  }

  /**
   * 获取统计信息
   */
  getStats(): { totalFiles: number; storageKey: string } {
    return {
      totalFiles: this.hashMap.size,
      storageKey: this.storageKey,
    };
  }
}
