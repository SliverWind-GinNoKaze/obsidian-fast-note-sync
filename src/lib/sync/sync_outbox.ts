import { Platform, TFile, TFolder, normalizePath } from "obsidian";
import type FastSync from "../../main";
import { dumpError, hashContent, hashContentAsync, isPathExcluded, isFolderSyncPathExcluded, isLargeBinarySyncRisk, COMPLETE_SAMPLE_LIMIT, trashVaultItem, showSyncNotice } from "../utils/helpers";
import { getCachedRevision, hydrateResourceHeads, isLiveRevision, isTombstoneRevision, formatAttachmentManifestAsync, tombstoneRevision, setCachedRevision, deleteCachedRevision,
  STALE_BASE_REVISION, useNoteCommit, useResourceCommit, supportsResourceHeads, computeRevisionAsync, type ResourceHeadItem } from "./vnext_protocol";
import { noteDeleteByPath, noteModify, noteRename, recordMissingRenameSource } from "./operator_note";

import { fileModify, fileDeleteByPath, fileRename, hasPendingDownloadCommit, movePartialDownload, replacedPartialDownload, partialDownloadNeedsReview, recoverInterruptedDownloads, shouldSkipForCloudPreview } from "./operator_file";
import { folderModify, folderDeleteByPath, folderRename, clearPendingFolderRenamePath, clearPendingFolderDeletePath } from "./operator_folder";

type Kind = "note" | "file" | "folder";
// Bound the lifetime of prefetched heads. Structural operations are barriers.
const REPLAY_WINDOW = 32;
const structural = (job: Intent) => job.from !== job.to || !!job.via || !!job.remove;
const simpleEdit = (job: Intent) => job.kind !== "folder" && !structural(job) &&
  !job.retireTo && !job.recreated && !job.blocked && !job.deletedRevision;

const fileKind = (path: string): Kind => /\.md$/i.test(path) ? "note" : "file";

// One intent per original path. Keep the last destination and any earlier leg
// already on the wire. The actual bytes always come from the vault.
type Intent = {
  kind: Kind; from: string; to: string; base?: string; sent?: string; revision?: string;
  via?: string; retireTo?: string; remove?: boolean; changed?: boolean; recreated?: boolean; blocked?: boolean; deletedRevision?: string; manifest?: string;
};

function validPath(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && path === normalizePath(path) &&
    !path.split("/").some(part => !part || part === ".." || part === ".") && !/[\\:\0]/.test(path);
}

// Chromium can lose several seconds of acknowledged localStorage writes on
// SIGKILL, including the final leg of a rename chain. Desktop snapshots live
// outside the vault. An atomic rename exposes either the old or the new plan.
function desktopSnapshot(p: FastSync) {
  // Other plugins can expose window.require in a mobile WebView.
  if (!Platform.isDesktopApp) return;
  const appId = (p.app as { appId?: string }).appId;
  const host = window as Window & { require?: (id: string) => unknown };
  if (!appId || !host.require) return;
  const electron = host.require("electron") as { remote?: { app?: { getPath(name: string): string } } };
  const profile = electron.remote?.app?.getPath("userData");
  if (!profile) return;
  const fs = host.require("fs") as typeof import("fs");
  const path = host.require("path") as typeof import("path");
  const crypto = host.require("crypto") as typeof import("crypto");
  const { api, apiToken, vault } = p.settings;
  const scope = crypto.createHash("sha256").update(JSON.stringify([appId, api, apiToken, vault])).digest("hex");
  const dir = path.join(profile, "fast-note-sync-outbox");
  const target = path.join(dir, scope + ".json");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    read: () => fs.existsSync(target) ? fs.readFileSync(target, "utf8") : undefined,
    append(data: string) { fs.appendFileSync(target, data, { mode: 0o600 }); },
    write(data: string) {
      const temp = target + ".tmp";
      fs.writeFileSync(temp, data, { mode: 0o600 });
      fs.renameSync(temp, target);
    },
  };
}

type StorageStage = "indexeddb-init" | "indexeddb-write" | "legacy-copy" | "legacy-copy-pending" |
  "desktop-read" | "desktop-append" | "snapshot-write" | "restore";
type StorageEvent = {
  stage: StorageStage;
  error: string;
  time: number;
  jobs: number | null;
  pending: number | null;
};

// Never retain an exception, message, path or database name in a shareable report.
function storageErrorName(error: unknown): string {
  try {
    const name = (error as { name?: unknown } | null)?.name;
    switch (name) {
      case "QuotaExceededError": case "AbortError": case "InvalidStateError":
      case "SecurityError": case "NotAllowedError": case "UnknownError":
      case "DataCloneError": case "DataError": case "VersionError":
      case "TransactionInactiveError": case "NotFoundError": case "SyntaxError": return name;
    }
  } catch { /* A host exception may have an inaccessible name. */ }
  return "other";
}

export class SyncOutbox {
  private snapshot?: ReturnType<typeof desktopSnapshot>;
  private journalSize = 0;
  private checkpoint = false;
  private segment = 0;
  private tail = "";
  private epoch = "";
  private readonly resolving = new Set<string>();
  private key = "";
  private folderWait = new Map<string, number>();
  private readonly jobs = new Map<string, Intent>();
  private readonly moves = new Map<string, Set<Intent>>();
  // Derived lazily for scans. Never persist or cache the negotiated capabilities.
  private protection?: { notes: Set<string>; resources: Set<string> };
  private readingHeads?: Set<string>;
  private timer?: number;
  private running = false;
  private delay = 1000;
  private readonly warned = new Set<string>();
  private cachedScope?: { api: string; token: string; vault: string; key: string };
  private recent = new Map<string, { revision: string; until: number }>();

  constructor(private p: FastSync) {}

  // Android may kill the WebView before its localStorage batch reaches disk.
  // Commit each mutation to IndexedDB as a single transaction, including both
  // ends of a rename. Keep a debounced v1 snapshot for older plugin versions.
  private mobile?: { db: IDBDatabase; key: string; pending: number; failed: boolean; copyFailure?: { error: unknown } };
  private legacyTimer?: number;
  private restoring = 0;
  private writes = 0;
  private observations?: { key: string; events: StorageEvent[]; failures: number; copies: number };

  private observe(stage: StorageStage, error: unknown) {
    // Diagnostics must never interrupt fallback writes or queue recovery.
    try {
      const key = this.scope();
      if (stage !== "indexeddb-init" && this.key !== key) return;
      if (this.observations?.key !== key) this.observations = { key, events: [], failures: 0, copies: 0 };
      const history = this.observations;
      if (stage === "legacy-copy") history.copies++;
      else history.failures++;
      const active = this.mobile?.key === key ? this.mobile : undefined;
      history.events.push({ stage, error: storageErrorName(error), time: Date.now(),
        jobs: this.key === key ? this.jobs.size : null, pending: active?.pending ?? null });
      if (history.events.length > 12) history.events.shift();
    } catch { /* Best effort only. */ }
  }

  // A read-only snapshot. Do not call load(), probe storage or start a replay here.
  diagnostics() {
    const key = this.scope();
    const history = this.observations?.key === key ? this.observations : undefined;
    const active = this.mobile?.key === key ? this.mobile : undefined;
    const loaded = this.key === key;
    return {
      backend: active ? "indexedDB" : !loaded ? "unknown" : this.snapshot ? "desktop" : "localStorage",
      jobs: loaded ? this.jobs.size : null,
      pending: active?.pending ?? null,
      writeFailed: active?.failed ?? null,
      copyUnconfirmed: !!active?.copyFailure,
      failures: history?.failures ?? 0,
      copies: history?.copies ?? 0,
      events: history?.events.map(event => ({ ...event })) ?? [],
    };
  }

  async prepareMobile() {
    const host = window as Window & { Capacitor?: { isNativePlatform?(): boolean } };
    const id = (this.p.app as { appId?: string }).appId;
    if (!id || !host.Capacitor?.isNativePlatform?.() || !host.indexedDB) return;
    const key = this.scope();
    if (this.mobile?.key === key) return;
    const turn = ++this.restoring;
    this.closeMobile();
    if (!this.p.settings.api || !this.p.settings.apiToken || !this.p.settings.vault) return;
    const baseline = this.writes;
    let db: IDBDatabase | undefined;
    try {
      const request = host.indexedDB.open("fns-queue-" + id + "-" + key, 1);
      db = await new Promise<IDBDatabase>((resolve, reject) => {
        request.onupgradeneeded = () => request.result.createObjectStore("operations");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("Cannot open mobile outbox"));
      });
      const read = db.transaction("operations").objectStore("operations").getAll();
      const rows = await new Promise<(Intent | null)[]>((resolve, reject) => {
        read.onsuccess = () => resolve(read.result as (Intent | null)[]);
        read.onerror = () => reject(read.error ?? new Error("Cannot load mobile outbox"));
      });
      if (turn !== this.restoring || key !== this.scope() || this.p.unloaded) return;
      if (rows.length && baseline === this.writes) {
        this.key = "";
        this.load(JSON.stringify(rows.filter(Boolean)));
      } else this.load();
      this.mobile = { key, db, pending: 0, failed: false };
      db = undefined;
      if (!rows.length || baseline !== this.writes) this.writeMobile([]);
    } catch (e) {
      if (turn === this.restoring && key === this.scope()) this.warn("indexeddb-init", e);
      else dumpError("Sync outbox storage failure (stale indexeddb-init)", e);
    } finally { db?.close(); }
  }

  private legacyCopy() {
    if (this.legacyTimer !== undefined) window.clearTimeout(this.legacyTimer);
    this.legacyTimer = undefined;
    if (!this.mobile || this.key !== this.mobile.key) return;
    try {
      this.p.app.saveLocalStorage(this.key, this.jobs.size ? JSON.stringify([...this.jobs.values()]) : null);
      this.mobile.copyFailure = undefined;
    } catch (error) {
      this.observe("legacy-copy", error);
      // A later successful delta cannot prove that a previously failed write is safe.
      if (!this.mobile.failed && this.mobile.pending === 0) {
        dumpError("Sync outbox legacy copy failed (IndexedDB committed)", error);
      } else if (!this.mobile.failed) {
        // Wait for the outstanding transactions. An abort already raises the primary warning.
        this.mobile.copyFailure = { error };
      } else {
        dumpError("Sync outbox legacy copy failed after IndexedDB failure", error);
      }
    }
  }

  closeMobile() {
    if (this.legacyTimer !== undefined) this.legacyCopy();
    const active = this.mobile;
    if (active?.copyFailure && !active.failed) this.warn("legacy-copy-pending", active.copyFailure.error);
    active?.db.close();
    this.mobile = undefined;
  }

  private writeMobile(paths: string[]) {
    const active = this.mobile;
    if (!active || active.key !== this.key) return;
    let tx: IDBTransaction;
    try {
      tx = active.db.transaction("operations", "readwrite", { durability: "strict" });
    } catch (error) {
      active.failed = true;
      throw error;
    }
    active.pending++;
    tx.oncomplete = () => {
      active.pending--;
      if (this.mobile !== active || active.pending || active.failed || !active.copyFailure) return;
      dumpError("Sync outbox legacy copy failed (IndexedDB committed)", active.copyFailure.error);
      active.copyFailure = undefined;
    };
    tx.onabort = () => {
      if (this.mobile !== active) return;
      active.pending--;
      active.failed = true;
      active.copyFailure = undefined;
      this.warn("indexeddb-write", tx.error);
      this.legacyCopy();
    };
    try {
      const store = tx.objectStore("operations");
      if (!paths.length || !this.jobs.size) {
        store.clear();
        // An empty committed queue supersedes stale browser data.
        store.put(null, "");
        for (const job of this.jobs.values()) store.put(job, job.from);
      } else for (const path of paths) {
        const job = this.jobs.get(path);
        if (job) store.put(job, path);
        else store.delete(path);
      }
    } catch (error) {
      active.failed = true;
      tx.abort();
      throw error;
    }
    if (this.legacyTimer === undefined) this.legacyTimer = window.setTimeout(() => this.legacyCopy(), 500);
  }

  private scope() {
    const { api, apiToken, vault } = this.p.settings;
    const cached = this.cachedScope;
    if (cached && cached.api === api && cached.token === apiToken && cached.vault === vault) return cached.key;
    // Retain the original storage key so queued notes survive the upgrade.
    const key = "fns-note-outbox-v1-" + hashContent(JSON.stringify([api, apiToken, vault]));
    this.cachedScope = { api, token: apiToken, vault, key };
    return key;
  }

  private load(restored?: string) {
    const key = this.scope();
    if (this.key === key) return;
    if (this.mobile && this.mobile.key !== key) this.closeMobile();
    this.warned.clear();
    this.key = key;
    this.protection = undefined;
    this.readingHeads?.clear();
    this.jobs.clear();
    this.moves.clear();
    this.folderWait.clear();
    this.recent.clear();
    try {
      this.snapshot = undefined;
      this.journalSize = this.segment = 0;
      this.checkpoint = false;
      this.epoch = this.tail = "";
      let disk: string | undefined;
      try {
        this.snapshot = desktopSnapshot(this.p);
        disk = this.snapshot?.read();
      } catch (error) { this.warn("desktop-read", error); }
      const saved: unknown = restored ?? disk ?? this.p.app.loadLocalStorage(key);
      if (!saved) return;
      if (typeof saved !== "string") throw Error("Invalid outbox");
      // Old snapshots contain one JSON array. New ones add newline-terminated
      // transactions. A crash before the final newline cannot publish half a move.
      const lines = saved.split("\n");
      const first = JSON.parse(lines.shift()!) as Intent[] | { epoch: string; rows: Intent[] };
      const rows = Array.isArray(first) ? first : first.rows;
      if (!Array.isArray(rows)) throw Error("Invalid outbox");
      if (!Array.isArray(first)) {
        if (typeof first.epoch !== "string" || !/^[a-z0-9-]+$/.test(first.epoch)) throw Error("Invalid outbox epoch");
        this.epoch = first.epoch;
        for (let i = 0; ; i++) {
          const chunk: unknown = this.p.app.loadLocalStorage(this.segmentKey(i));
          if (typeof chunk !== "string") break;
          this.segment = i;
          this.tail = chunk;
          this.journalSize += chunk.length;
          lines.push(...chunk.trimEnd().split("\n"));
        }
      } else if (disk !== undefined && lines.length) {
        this.journalSize = saved.length - saved.indexOf("\n");
        this.checkpoint = !lines.pop();
      }
      const apply = (batch: (Intent | string)[]) => {
        for (const row of batch) {
          if (typeof row === "string") { this.drop(row); continue; }
          if (!row || !validPath(row.from) || !validPath(row.to) || (row.via !== undefined && !validPath(row.via)) ||
              [row.remove, row.changed, row.recreated].some(x => x !== undefined && typeof x !== "boolean") ||
              [row.base, row.sent, row.revision, row.deletedRevision, row.manifest].some(x => x !== undefined && typeof x !== "string")) continue;
          row.kind ??= "note";
          if (!["note", "file", "folder"].includes(row.kind) ||
              (row.retireTo !== undefined && (row.kind !== "folder" || !row.remove || !validPath(row.retireTo) || row.retireTo === row.from)) ||
              (row.kind !== "folder" && [row.from, row.to, row.via ?? row.to].some(path => fileKind(path) !== row.kind))) continue;
          this.put(row);
        }
      };
      apply(rows);
      for (const line of lines) {
        const changes = JSON.parse(line) as (Intent | string)[];
        if (!Array.isArray(changes)) throw Error("Invalid outbox delta");
        apply(changes);
      }
    } catch (e) { this.warn("restore", e); }
  }

  private warn(stage: Exclude<StorageStage, "legacy-copy">, error: unknown) {
    this.observe(stage, error);
    dumpError(`Sync outbox storage failure (${stage})`, error);
    if (this.warned.has(stage)) return;
    this.warned.add(stage);
    showSyncNotice("无法读写本地同步操作队列，请检查设备存储并保留本地笔记。", 8000, { tone: "warning" });
  }

  private segmentKey(index: number) {
    return this.key + "-" + this.epoch + "-" + index;
  }

  // Small mobile queues keep the original representation. Larger queues
  // append bounded chunks and switch generations only after a full checkpoint.
  private store(changes: string[]) {
    const app = this.p.app;
    if (changes.length && this.jobs.size && this.journalSize < 512 * 1024 &&
        (this.snapshot ? this.checkpoint : !!this.epoch)) {
      const delta = JSON.stringify(changes.map(path => this.jobs.get(path) ?? path)) + "\n";
      if (this.snapshot) {
        try { this.snapshot.append(delta); }
        catch (error) {
          this.checkpoint = false;
          this.warn("desktop-append", error);
          this.store([]);
          return;
        }
      } else {
        const rotate = this.tail.length + delta.length > 4096;
        const index = this.segment + Number(rotate);
        const next = (rotate ? "" : this.tail) + delta;
        app.saveLocalStorage(this.segmentKey(index), next);
        this.segment = index;
        this.tail = next;
      }
      this.journalSize += delta.length;
      return;
    }
    const rows = [...this.jobs.values()];
    const oldEpoch = this.epoch;
    if (this.snapshot) {
      this.snapshot.write(JSON.stringify(rows) + "\n");
      this.checkpoint = true;
      if (oldEpoch || app.loadLocalStorage(this.key)) app.saveLocalStorage(this.key, null);
    } else {
      const epoch = rows.length > 32 ? Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) : "";
      app.saveLocalStorage(this.key, rows.length ? JSON.stringify(epoch ? { epoch, rows } : rows) : null);
      this.epoch = epoch;
    }
    const last = this.segment;
    this.segment = this.journalSize = 0;
    this.tail = "";
    if (oldEpoch) {
      if (this.snapshot) this.epoch = "";
      for (let i = 0; i <= last; i++) app.saveLocalStorage(this.key + "-" + oldEpoch + "-" + i, null);
    }
  }

  private save(...changes: string[]) {
    // Invalidate even during a folder batch or if persistence fails. An edit may
    // keep the same Intent, file size and mtime while its head is in flight.
    // Check the old index too, since a completed move may already be gone.
    const index = this.protection;
    if (index && (!changes.length || changes.some(from => {
      const job = this.jobs.get(from);
      return index.notes.has(from) || index.resources.has(from) || (job && structural(job));
    }))) this.protection = undefined;
    if (this.readingHeads) {
      if (!changes.length) this.readingHeads.clear();
      else for (const path of changes) this.readingHeads.delete(path);
    }
    if (this.batching || this.key !== this.scope() || this.p.unloaded) return;
    try {
      this.writes++;
      if (this.mobile?.key === this.key) {
        try { this.writeMobile(changes); }
        catch (error) { this.warn("indexeddb-write", error); this.legacyCopy(); }
      } else this.store(changes);
    } catch (e) { this.warn("snapshot-write", e); }
    if (this.jobs.size) this.wake(Math.max(2000, (this.p.settings.syncUpdateDelay || 0) + 1000));
  }

  private writable(kind?: Kind) {
    const p = this.p, s = p.settings;
    return !p.unloaded && s.syncEnabled && !s.readonlySyncEnabled && !s.manualSyncEnabled &&
      !p.syncState.direction && !p.websocket?.oneWayPending && (!p.websocket?.isAuth || !kind || this.enabled(kind));
  }

  private enabled(kind: Kind) {
    return kind === "note" ? useNoteCommit(this.p) : useResourceCommit(this.p);
  }

  private allowed(path: string, kind: Kind = "note") {
    if (!validPath(path)) return false;
    if (kind === "folder") return !isFolderSyncPathExcluded(path, this.p);
    return fileKind(path) === kind && !isPathExcluded(path, this.p);
  }

  // Only moves need a second lookup. Keep both indexes in sync when an ACK
  // rekeys a job or a restored journal replaces an earlier destination.
  private unindex(job?: Intent) {
    if (!job || job.from === job.to) return;
    const owners = this.moves.get(job.to);
    if (owners?.delete(job) && !owners.size) this.moves.delete(job.to);
  }

  private drop(from: string) {
    this.unindex(this.jobs.get(from));
    this.jobs.delete(from);
  }

  private put(job: Intent, to = job.to) {
    const previous = this.jobs.get(job.from);
    if (previous === job && job.to === to) return;
    this.unindex(previous);
    job.to = to;
    this.jobs.set(job.from, job);
    if (job.from !== to) {
      let owners = this.moves.get(to);
      if (!owners) this.moves.set(to, owners = new Set());
      owners.add(job);
    }
  }

  private target(path: string): Intent | undefined {
    const direct = this.jobs.get(path);
    const owners = this.moves.get(path);
    if (!owners) return direct?.to === path ? direct : undefined;
    if (owners.size === 1 && direct?.to !== path) {
      for (const owner of owners) return owner;
    }
    // A destination collision must preserve the original source insertion order.
    for (const job of this.jobs.values()) if (job.to === path) return job;
    return undefined;
  }

  private create(path: string, kind: Kind): Intent {
    const p = this.p;
    const revision = getCachedRevision(p, kind, path) ?? undefined;
    if (kind === "folder") return { kind, from: path, to: path, revision };
    const base = p.fileHashManager.getPathHash(path) ?? undefined;
    const snapshots = kind === "note" ? p.syncState.pendingNoteSendSnapshots : p.syncState.pendingFileSendSnapshots;
    return { kind, from: path, to: path, base, sent: snapshots.get(path)?.hash, revision };
  }

  edit(path: string, sent?: string, kind: Kind = fileKind(path)) {
    if (!this.writable(kind) || !this.allowed(path, kind)) return;
    if (kind === "file" && hasPendingDownloadCommit(this.p, path) && (sent || !replacedPartialDownload(this.p, path))) return;
    this.load();
    const job = this.target(path) ?? this.jobs.get(path) ?? this.create(path, kind);
    if (job.kind !== kind) return;
    if (job.to !== path) {
      if (!sent && this.p.app.vault.getFileByPath(path)?.stat) {
        job.recreated = true;
        this.save(job.from);
      }
      return;
    }
    if (sent && job.remove) { job.sent = sent; this.save(job.from); return; }
    if (sent) { job.sent = sent; job.changed = false; }
    else job.changed = true;
    job.blocked = false;
    job.remove = false;
    job.retireTo = undefined;
    this.put(job);
    this.save(job.from);
  }

  move(from: string, to: string, kind: Kind = fileKind(to)) {
    if (!this.writable(kind) || !this.allowed(from, kind) || !this.allowed(to, kind) || from === to) return;
    this.load();
    const pending = this.target(from) ?? this.jobs.get(from);
    // A parent move already retargeted the child. Obsidian subsequently
    // reports the same move from its intermediate (never uploaded) name.
    const owner = !pending && this.target(to);
    if (owner && owner.kind === kind && owner.from !== to && !owner.remove &&
        !getCachedRevision(this.p, kind, from) &&
        (kind === "folder" ? this.p.folderSnapshotManager.getMtime(from) == null : !this.p.fileHashManager.getPathHash(from))) return;
    const job = pending ?? this.create(from, kind);
    if (job.kind !== kind) return;
    if (job.to !== from && job.to !== to) return;
    if (kind === "file") {
      const partial = movePartialDownload(this.p, from, to);
      if (partial) {
        job.base = partial.contentHash;
        job.revision = partial.revision;
      }
    }
    job.blocked = false;
    job.remove = false;
    job.retireTo = undefined;
    this.put(job, to);
    this.save(job.from);
  }

  sending(from: string, to: string) {
    this.load();
    const job = this.jobs.get(from);
    if (job) { job.via = to; this.save(from); }
  }

  remove(path: string, kind: Kind = fileKind(path), retireTo?: string) {
    if (retireTo !== undefined && (kind !== "folder" || !this.allowed(retireTo, kind) || path === retireTo)) return;
    if (!this.writable(kind) || !this.allowed(path, kind) ||
        (kind === "file" && shouldSkipForCloudPreview(path, this.p)) ||
        (!retireTo && !this.p.websocket?.isAuth && !this.p.settings.offlineDeleteSyncEnabled)) return;
    this.load();
    const job = this.target(path) ?? this.jobs.get(path) ?? this.create(path, kind);
    if (job.kind !== kind) return;
    if (job.to !== path) return;
    if (kind !== "folder" && job.from === path && !job.via && !job.base && !job.sent && !job.revision) {
      // A never-sent draft cannot authorize deleting an unseen remote note.
      this.drop(path);
      this.save(job.from);
      return;
    }
    job.blocked = false;
    job.remove = true;
    job.retireTo = retireTo ?? job.retireTo;
    this.put(job);
    this.save(job.from);
  }

  movingFile(from: string, to: string) {
    if (!this.writable("file")) return false;
    this.load();
    const job = this.jobs.get(from);
    return job?.kind === "file" && job.to === to && from !== to && !job.remove;
  }

  destination(path: string) {
    this.load();
    const job = this.jobs.get(path);
    if (!job || job.kind !== "note" || job.to === path || job.remove || !this.allowed(job.to)) return;
    const vault = this.p.app.vault;
    if (!vault.getFileByPath(path)?.stat && vault.getFileByPath(job.to)?.stat) return job.to;
  }

  protected(path: string) {
    if (!this.writable()) return false;
    this.load();
    if (!this.jobs.size) return false;
    if (!this.protection) {
      const notes = new Set<string>(), resources = new Set<string>();
      for (const job of this.jobs.values()) {
        if (!structural(job)) continue;
        const paths = job.kind === "note" ? notes : resources;
        paths.add(job.from);
        paths.add(job.to);
        if (job.via) paths.add(job.via);
      }
      this.protection = { notes, resources };
    }
    return (this.protection.notes.has(path) && this.enabled("note")) ||
      (this.protection.resources.has(path) && this.enabled("file"));
  }

  deferPush(path: string, revision?: string, kind: Kind = "note") {
    if (this.protected(path)) { this.wake(); return true; }
    if (!this.writable(kind) || !this.enabled(kind)) return false;
    const known = this.recent.get(path);
    return !!known && known.until > Date.now() && known.revision === revision;
  }

  // A page can report the source tombstone before our rename ACK arrives.
  // The replacement belongs to a separate operation. Let replay verify both
  // heads first; only the matching tombstone authorizes the new create.
  deferRecreatedDelete(path: string, lastTime?: number) {
    if (!this.writable("note") || !this.enabled("note")) return false;
    this.load();
    const job = this.jobs.get(path);
    if (!job || job.kind !== "note" || job.remove) return false;
    if (job.recreated && job.via && job.to !== path) { this.wake(); return true; }
    return !!lastTime && job.to === path && !!job.revision && job.revision === tombstoneRevision(lastTime);
  }

  ackEdit(path: string, hash: string, confirmedManifest?: string) {
    this.load();
    const job = this.jobs.get(path);
    if (!job || (job.sent && job.sent !== hash)) return;
    if (job.deletedRevision) {
      this.p.conflictChoices?.attachmentAccepted(path, confirmedManifest);
      if (job.blocked && confirmedManifest && confirmedManifest === job.manifest) job.changed = false;
      job.deletedRevision = job.manifest = undefined;
      job.blocked = false;
      this.p.statusBarManager?.updateConflictBadge?.();
    }
    job.base = hash;
    job.revision = getCachedRevision(this.p, job.kind, path) ?? undefined;
    job.sent = undefined;
    if (job.from === job.to && !job.via && !job.remove && !job.changed) this.drop(path);
    this.save(path);
  }

  ackDelete(path: string) {
    this.load();
    const job = this.jobs.get(path);
    this.folderWait.delete(path);
    if (job?.remove) { this.retireSent(job); this.drop(path); this.save(path); }
  }

  ackMove(from: string, to: string, hash?: string | null, revisionAfterMove?: string, retiredRevision?: string) {
    this.load();
    const job = this.jobs.get(from);
    if (!job || (job.via ?? job.to) !== to) return;
    this.folderWait.delete(to);
    const revision = getCachedRevision(this.p, job.kind, from);
    if (isLiveRevision(revision)) {
      if (this.recent.size >= 512) {
        const first = this.recent.keys().next();
        if (!first.done) this.recent.delete(first.value);
      }
      this.recent.set(from, { revision, until: Date.now() + 60000 });
    }
    this.drop(from);
    this.protection = undefined;
    this.retireSent(job);
    if (job.recreated && this.p.app.vault.getFileByPath(from)?.stat && job.to !== from) {
      this.put({ kind: job.kind, from, to: from, changed: true, revision: retiredRevision });
      this.wake();
    }
    job.recreated = undefined;
    job.from = to;
    // A subsequent edit of a sampled attachment must use the accepted
    // destination revision, not the old path's revision or its sample hash.
    job.revision = isLiveRevision(revisionAfterMove) ? revisionAfterMove : undefined;
    job.base = hash ?? job.base;
    job.via = job.sent = undefined;
    if (job.kind !== "folder" || job.remove || job.to !== to) this.put(job);
    this.save(from, to);
    if (job.kind !== "note" || job.remove || job.to !== to) this.wake();
  }

  private retireSent(job: Intent) {
    const p = this.p;
    const field = job.kind === "file" ? "pendingUploadHashes" : "pendingNoteModifies";
    const pending = p[field];
    if (job.sent && pending.get(job.from) === job.sent &&
        !p.syncState.pendingNoteSendSnapshots.has(job.from) && !p.syncState.pendingFileSendSnapshots.has(job.from) && !p.app.vault.getFileByPath(job.from)?.stat) {
      pending.delete(job.from);
      p.localStorageManager.savePending(field, pending);
    }
  }

  verified(path: string, hash: string) {
    this.load();
    const job = this.jobs.get(path);
    if (job && job.to === path && !job.remove && !job.via && !job.sent && job.base === hash) {
      this.drop(path);
      this.save(path);
    }
  }

  // A recorded conflict takes ownership of both versions and the decision to retry.
  conflict(path: string) {
    this.load();
    const job = this.target(path) ?? this.jobs.get(path);
    if (job) { this.retireSent(job); this.drop(job.from); this.save(job.from); }
  }

  stop() {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
  }

  wake(ms = 100) {
    if (this.p.unloaded) return;
    if (this.timer !== undefined && ms >= 1000) return;
    this.stop();
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      void this.recover().catch(e => dumpError("Sync outbox replay", e));
    }, ms);
  }

  async recover() {
    const p = this.p;
    if (this.running || !this.writable() || !p.websocket?.isAuth || !supportsResourceHeads(p)) return;
    this.load();
    if (!this.jobs.size) return;
    if (p.isSyncing) { this.wake(2000); return; }
    this.running = true;
    const transport = p.websocket, socket = transport.ws, key = this.key;
    const active = () => !p.isSyncing && this.writable() && p.websocket === transport && transport.isAuth &&
      socket === transport.ws && key === this.key && key === this.scope();
    const count = this.jobs.size;
    try {
      const rank = (job: Intent) => job.kind !== "folder" ? 0 :
        (job.remove ? 1 : -1) * (10000 - job.from.split("/").length);
      const jobs = [...this.jobs.values()].sort((a, b) => rank(a) - rank(b));
      for (let i = 0; i < jobs.length && active();) {
        const start = i, first = jobs[i++];
        // After a stalled pass isolate invalid paths on retry.
        if (this.delay === 1000 && simpleEdit(first)) {
          while (i < jobs.length && i - start < REPLAY_WINDOW &&
              simpleEdit(jobs[i])) i++;
        }
        const plans = [];
        for (let k = start; k < i; k++) {
          try {
            const plan = this.prepareReplay(jobs[k], active);
            if (plan) plans.push(plan);
          } catch (error) { dumpError("Failed to prepare a pending sync operation", error); }
        }
        if (!plans.length) continue;
        // One shared window (32 operations total). Only reads may overlap.
        // A move, delete or conflict is always reconciled on its own.
        const groups = new Map<Kind, Set<string>>();
        for (const { job, paths } of plans) {
          let group = groups.get(job.kind);
          if (!group) groups.set(job.kind, group = new Set<string>());
          for (const path of paths) group.add(path);
        }
        this.readingHeads = new Set(plans.flatMap(plan => plan.paths));
        try {
          const results = new Map<Kind, Map<string, ResourceHeadItem>>();
          await Promise.all(Array.from(groups, async ([kind, paths]) => {
            if (!active()) return;
            try { results.set(kind, await hydrateResourceHeads(p, kind, [...paths])); }
            catch (error) { dumpError("Failed to query pending sync operations", error); }
          }));
          for (const plan of plans) {
            if (!active()) break;
            const heads = results.get(plan.job.kind);
            if (!heads) continue;
            try { await this.replay(plan.job, plan.ready, heads); }
            catch (error) { dumpError("Failed to reconcile a pending sync operation", error); }
          }
        } finally { this.readingHeads = undefined; }
      }
    } finally {
      this.running = false;
      this.delay = this.jobs.size < count ? 1000 : Math.min(60000, this.delay * 2);
      if (this.jobs.size && p.websocket?.isAuth) this.wake(this.delay);
    }
  }

  private prepareReplay(job: Intent, active: () => boolean) {
    const p = this.p;
    const { from, to, via, sent, remove, kind, retireTo } = job;
    if (!this.enabled(kind)) return;
    const paths = from === to && !via && !retireTo ? [from] : [from, to, ...(via ? [via] : []), ...(retireTo ? [retireTo] : [])];
    const destinationReady = () => !retireTo || (!this.jobs.has(retireTo) &&
      p.app.vault.getAbstractFileByPath(retireTo) instanceof TFolder);
    const ready = () => active() && this.enabled(kind) && !this.resolving.has(from) && this.jobs.get(from) === job && job.to === to && job.via === via &&
      job.sent === sent && job.remove === remove && job.retireTo === retireTo && destinationReady() && paths.every(path => this.allowed(path, kind) &&
      !p.syncState.conflictedPaths.has(path) && !p.syncState.pendingNoteSendSnapshots.has(path) &&
      !p.pendingNoteRenames.has(path) && !p.pendingNoteDeleteAcks.has(path) &&
      !p.syncState.pendingFileSendSnapshots.has(path) && !p.pendingFileDeleteAcks.has(path) &&
      !p.pendingFileRenames.some(item => item.oldPath === path || item.newPath === path));
    if (!ready()) return;
    if (kind === "folder" && (this.folderWait.get(via ?? to) ?? 0) > Date.now()) return;
    if (!simpleEdit(job)) return { job, paths, ready };
    // A retry with one path can race an edit just like a full window.
    const file = p.app.vault.getFileByPath(from), mtime = file?.stat?.mtime, size = file?.stat?.size;
    const revision = getCachedRevision(p, kind, from), base = p.fileHashManager.getPathHash(from);
    const current = () => ready() && this.readingHeads?.has(from) === true &&
      file === p.app.vault.getFileByPath(from) && mtime === file?.stat?.mtime && size === file?.stat?.size &&
      revision === getCachedRevision(p, kind, from) && base === p.fileHashManager.getPathHash(from);
    return { job, paths, ready: current };
  }

  private async replay(job: Intent, ready: () => boolean, heads: Map<string, ResourceHeadItem>) {
    const p = this.p;
    const { from, to, via, sent, remove, kind, retireTo } = job;
    const source = heads.get(from), target = heads.get(via ?? to);
    if (!ready() || !source || !target || (retireTo && !heads.get(retireTo)?.exists)) return;
    if (kind === "folder") return this.replayFolder(job, source, target, ready);
    // Older clients sometimes enqueued the same child once per intermediate
    // directory. Only discard a leg with no local or remote origin and no
    // evidence it was ever submitted. A real move/delete or a tombstone wins.
    const draftMove = from !== to && !via && !sent && !remove && !job.recreated && !job.base && !job.revision &&
        !source.exists && !source.deleted && source.revision === "absent";
    if (draftMove && !p.app.vault.getAbstractFileByPath(from) && !await p.app.vault.adapter.exists(from) && ready()) {
      const owner = this.jobs.get(to);
      const duplicate = owner && owner.kind === kind && owner.to === to && owner.changed &&
        !owner.remove && !owner.via && owner.revision === target.revision && target.exists &&
        p.app.vault.getFileByPath(to)?.stat;
      const file = p.app.vault.getFileByPath(to);
      const mtime = file?.stat.mtime, size = file?.stat.size;
      const settled = !duplicate && !owner && job.blocked && target.exists && target.lastTime !== undefined &&
        target.mtime !== undefined && file instanceof TFile && !isLargeBinarySyncRisk(file.stat.size, p) &&
        target.revision === await computeRevisionAsync(target.lastTime, target.mtime, await p.app.vault.readBinary(file)) &&
        file === p.app.vault.getFileByPath(to) && mtime === file.stat.mtime && size === file.stat.size;
      const vanished = !job.changed && !target.exists && !target.deleted && target.revision === "absent" &&
        !p.app.vault.getAbstractFileByPath(to) && !await p.app.vault.adapter.exists(to);
      if ((duplicate || settled || vanished) && ready() && !p.app.vault.getAbstractFileByPath(from) &&
          !job.recreated && !job.base && !job.revision &&
          (duplicate || settled || (!job.changed && !p.app.vault.getAbstractFileByPath(to)))) {
        this.drop(from);
        this.save(from);
        this.wake();
        return;
      }
    }
    if (!ready()) return;
    if (kind === "file") return this.replayFile(job, source, target, ready);
    const file = p.app.vault.getFileByPath(to);
    const matches = (hash?: string) => !!hash && (hash === job.base || hash === sent);
    if (via && !source.exists && target.exists && matches(target.contentHash)) {
      // The rename committed but its ACK was lost.
      const retired = job.recreated && target.lastTime && source.deleted &&
        source.revision === tombstoneRevision(target.lastTime) ? source.revision : undefined;
      this.ackMove(from, via, target.contentHash, target.revision, retired);
      if (!p.app.vault.getFileByPath(from)?.stat) p.fileHashManager.removeFileHash(from);
      if (retired) setCachedRevision(p, "note", from, retired);
      else deleteCachedRevision(p, "note", from);
      setCachedRevision(p, "note", via, target.revision);
      p.fileHashManager.setFileHash(via, target.contentHash!, -1, 0);
      this.wake();
      return;
    }
    if (remove) {
      if (file?.stat || p.app.vault.getFileByPath(from)?.stat || await p.app.vault.adapter.exists(from) || !ready()) return;
      if (!source.exists) { this.ackDelete(from); p.fileHashManager.removeFileHash(from); return; }
      setCachedRevision(p, "note", from, matches(source.contentHash) ? source.revision : STALE_BASE_REVISION);
      await noteDeleteByPath(from, p);
      return;
    }
    if (!(file instanceof TFile) || !file.stat || file.stat.size > (p.settings.noteSyncLimit ?? 20) * 1048576) return;
    const { mtime, size } = file.stat;
    const body = await p.app.vault.read(file);
    const local = await hashContentAsync(body);
    if (!ready() || file !== p.app.vault.getFileByPath(to) || mtime !== file.stat?.mtime || size !== file.stat.size) return;
    if (from !== to) {
      const entry = p.app.vault.getFileByPath(from);
      // A previous client may have resolved the replacement manually after
      // losing the rename ACK. Retire only if both current files are confirmed.
      if (job.recreated && via === to && entry?.stat && source.exists && target.exists &&
          target.contentHash === local && source.contentHash) {
        const { mtime: modified, size: length } = entry.stat;
        const original = await hashContentAsync(await p.app.vault.read(entry));
        if (!ready() || entry !== p.app.vault.getFileByPath(from) || entry.stat?.mtime !== modified ||
            entry.stat.size !== length || file !== p.app.vault.getFileByPath(to) ||
            file.stat?.mtime !== mtime || file.stat.size !== size) return;
        if (source.contentHash === original) {
          this.drop(from);
          this.save(from);
          return;
        }
      }
      const replacement = job.recreated && entry?.stat && entry !== file && source.exists &&
        matches(source.contentHash) ? entry : undefined;
      if (!replacement && (entry?.stat || await p.app.vault.adapter.exists(from))) return;
      if (!ready() || file !== p.app.vault.getFileByPath(to)) return;
      if (!source.exists && !source.deleted && !job.base && !target.exists) {
        this.ackMove(from, via ?? to);
        this.wake();
        return;
      }
      // A peer already removed/moved the source. Never submit a tombstone
      // as the base of a rename, or silently recreate it as a second note.
      if (!source.exists) {
        if (target.exists || (via && via !== to)) return this.block(job);
        const current = () => ready() && !job.remove && file === p.app.vault.getFileByPath(to) &&
          file.stat?.mtime === mtime && file.stat.size === size;
        if (current()) await recordMissingRenameSource(p, to, body, target.revision, current);
        return;
      }
      const known = matches(source.contentHash) || local === source.contentHash;
      if (known && source.contentHash) p.fileHashManager.setFileHash(from, source.contentHash, -1, 0);
      setCachedRevision(p, "note", from, known ? source.revision : STALE_BASE_REVISION);
      await noteRename(file, from, p, false, replacement);
    } else if (local === source.contentHash && source.exists) {
      setCachedRevision(p, "note", from, source.revision);
      p.fileHashManager.setFileHash(from, local, -1, 0);
      if (p.pendingNoteModifies.get(from) === local) {
        p.pendingNoteModifies.delete(from);
        p.localStorageManager.savePending("pendingNoteModifies", p.pendingNoteModifies);
      }
      this.drop(from);
      this.save(from);
    } else {
      if (source.exists) setCachedRevision(p, "note", from, matches(source.contentHash) ? source.revision : STALE_BASE_REVISION);
      else if (source.deleted && job.revision === source.revision) setCachedRevision(p, "note", from, source.revision);
      else if (!source.deleted || getCachedRevision(p, "note", from) !== source.revision) deleteCachedRevision(p, "note", from);
      await noteModify(file, p);
    }
  }

  private batching = false;

  // The server only retires empty folders. Persist all legs of a populated
  // folder move together before handing the individual events to Obsidian.
  moveFolder(folder: TFolder, from: string) {
    const to = folder.path;
    if (!this.writable("folder") || !this.allowed(from, "folder") || !this.allowed(to, "folder") || from === to) return false;
    this.load();
    // Obsidian emits a separate rename for every descendant. The parent
    // already owns both legs, including empty leaves. Do not convert its
    // deferred cleanup into a rename against a newly created target.
    const planned = this.jobs.get(from);
    if (planned?.kind === "folder" && planned.remove && planned.retireTo === to) return true;
    if (!folder.children.length) {
      this.move(from, to, "folder");
      return false;
    }
    const previous = new Map<string, Intent[]>();
    for (const job of this.jobs.values()) {
      if (!job.retireTo) continue;
      const jobs = previous.get(job.retireTo) ?? [];
      jobs.push(job);
      previous.set(job.retireTo, jobs);
    }
    this.batching = true;
    try {
      const visit = (dir: TFolder, old: string, dest: string) => {
        if (!this.allowed(old, "folder") || !this.allowed(dest, "folder")) return;
        this.edit(dest, undefined, "folder");
        // Moving a tree is a structural operation even when standalone
        // offline deletes are disabled. Follow subsequent moves of the tree.
        for (const job of previous.get(old) ?? []) job.retireTo = dest;
        const origin = this.jobs.get(old);
        if (origin?.kind === "folder" && origin.changed && !origin.revision && !this.folderWait.has(old) &&
            this.p.folderSnapshotManager.getMtime(old) == null) {
          // An unsent intermediate path cannot authorize a remote delete.
          this.drop(old);
          this.protection = undefined;
        } else this.remove(old, "folder", dest);
        for (const child of dir.children) {
          if (child instanceof TFolder) visit(child, old + "/" + child.name, dest + "/" + child.name);
          else this.move(old + "/" + child.name, dest + "/" + child.name);
        }
      };
      visit(folder, from, to);
    } finally {
      this.batching = false;
      this.save();
      this.wake();
    }
    return true;
  }

  keepPopulatedFolder(path: string) {
    this.load();
    let removed = false;
    for (const job of this.jobs.values()) {
      if (job.kind !== "folder" || !job.remove || (path !== job.from && !path.startsWith(job.from + "/"))) continue;
      this.folderWait.delete(job.from);
      this.drop(job.from);
      this.protection = undefined;
      removed = true;
      this.p.smartSync?.retryTransfer?.(job.from);
    }
    if (removed) this.save();
  }

  folderSent(path: string) {
    this.load();
    if (this.target(path) || this.jobs.has(path)) this.folderWait.set(path, Date.now() + 30000);
  }

  folderCreated(path: string) {
    this.load();
    this.folderWait.delete(path);
    const job = this.jobs.get(path);
    if (job?.kind !== "folder") return;
    if (job.to === path && !job.remove && !job.via) this.drop(path);
    else job.revision = getCachedRevision(this.p, "folder", path) ?? undefined;
    this.save(path);
    this.wake();
  }

  private async replayFolder(job: Intent, source: ResourceHeadItem, target: ResourceHeadItem, ready: () => boolean) {
    const p = this.p, vault = p.app.vault;
    const { from, to, via } = job;
    const folder = vault.getAbstractFileByPath(to);
    // Old op IDs no longer own a path after a timeout or reload.
    clearPendingFolderRenamePath(p, via ?? to);
    clearPendingFolderDeletePath(p, from);
    if (via && !source.exists && target.exists) {
      this.ackMove(from, via);
      p.folderSnapshotManager.removeFolder(from);
      p.folderSnapshotManager.setFolderMtime(via, target.mtime || 1);
      deleteCachedRevision(p, "folder", from);
      setCachedRevision(p, "folder", via, target.revision);
      return;
    }
    if (job.remove) {
      if (vault.getAbstractFileByPath(from) || folder || await vault.adapter.exists(from) || !ready()) return;
      if (!source.exists) {
        this.ackDelete(from);
        p.folderSnapshotManager.removeFolder(from);
        p.smartSync?.ackStructural?.(from);
        return;
      }
      for (const other of this.jobs.values()) {
        if (other !== job && (other.from.startsWith(from + "/") || other.to.startsWith(from + "/"))) return;
      }
      if (job.revision && job.revision !== source.revision) return this.block(job);
      setCachedRevision(p, "folder", from, source.revision);
      await folderDeleteByPath(from, p);
      return;
    }
    if (!(folder instanceof TFolder)) return;
    if (from !== to) {
      if (vault.getAbstractFileByPath(from) || await vault.adapter.exists(from) || !ready()) return;
      if (source.exists) {
        if (target.exists || (job.revision && job.revision !== source.revision)) return this.block(job);
        setCachedRevision(p, "folder", from, source.revision);
        await folderRename(folder, from, p);
        return;
      }
      if (source.deleted || target.exists) return this.block(job);
      this.drop(from);
      job.from = to;
      job.via = undefined;
      job.revision = undefined;
      this.put(job);
      this.save(from, to);
    } else if (source.exists) {
      setCachedRevision(p, "folder", from, source.revision);
      p.folderSnapshotManager.setFolderMtime(from, source.mtime || 1);
      this.folderCreated(from);
      p.smartSync?.ackStructural?.(from);
      return;
    }
    if (target.deleted && target.revision !== job.revision) return this.block(job);
    if (!target.deleted) deleteCachedRevision(p, "folder", to);
    await folderModify(folder, p);
  }

  attachmentConflicts() {
    this.load();
    return [...this.jobs.values()].filter(job => job.kind === "file" && job.from === job.to &&
      !job.remove && !job.via && job.blocked && isTombstoneRevision(job.deletedRevision) && !!job.manifest)
      .map(job => ({ path: job.from, revision: job.deletedRevision!, manifest: job.manifest! }));
  }

  // A choice is valid for this exact conflict only. Do not authorize a
  // later upload or apply an old delete to a replacement at the same path.
  async resolveAttachment(item: { path: string; revision: string; manifest: string }, choice: "local" | "delete") {
    this.load();
    const { path, revision, manifest } = item;
    const job = this.jobs.get(path), p = this.p, key = this.key;
    const file = p.app.vault.getFileByPath(path);
    if (!job || !(file instanceof TFile) || this.resolving.has(path) || !isTombstoneRevision(revision) ||
        !manifest || isLargeBinarySyncRisk(file.stat.size, p)) return false;
    const { size, mtime } = file.stat, socket = p.websocket.ws;
    const current = () => key === this.scope() && this.jobs.get(path) === job && job.kind === "file" &&
      job.to === path && !job.via && !job.remove && job.blocked === true && job.deletedRevision === revision &&
      job.manifest === manifest && this.writable("file") && this.allowed(path, "file") && !p.isSyncing &&
      p.websocket.isAuth && socket === p.websocket.ws && !hasPendingDownloadCommit(p, path) &&
      p.app.vault.getFileByPath(path) === file && file.path === path && file.stat.mtime === mtime && file.stat.size === size;
    if (!current() || p.syncState.pendingFileSendSnapshots.has(path)) return false;
    this.resolving.add(path);
    try {
      const head = (await hydrateResourceHeads(p, "file", [path])).get(path);
      if (!current() || !head?.deleted || head.exists || head.revision !== revision) return false;
      if (choice === "local") {
        return !!await fileModify(file, p, false, { baseHash: revision, manifest, current });
      }
      if (choice !== "delete") return false;
      return await p.lockManager.withLock(path, async () => {
        if (!current() || await formatAttachmentManifestAsync(await p.app.vault.readBinary(file)) !== manifest ||
            !current() || p.syncState.pendingFileSendSnapshots.has(path)) return false;
        p.addIgnoredFile(path);
        try {
          await trashVaultItem(p.app, file);
          if (key !== this.scope() || this.jobs.get(path) !== job || p.app.vault.getAbstractFileByPath(path) ||
              await p.app.vault.adapter.exists(path) || key !== this.scope() || this.jobs.get(path) !== job ||
              p.app.vault.getAbstractFileByPath(path)) return false;
          this.drop(path);
          this.save(path);
          p.fileHashManager.removeFileHash(path);
          p.lastSyncMtime.delete(path);
          setCachedRevision(p, "file", path, revision);
          if (p.pendingUploadHashes.delete(path)) p.localStorageManager.savePending("pendingUploadHashes", p.pendingUploadHashes);
          p.smartSync?.ackStructural?.(path);
          return true;
        } finally { p.removeIgnoredFile(path); }
      });
    } finally {
      this.resolving.delete(path);
      this.wake();
      p.statusBarManager?.updateConflictBadge?.();
    }
  }

  private block(job: Intent) {
    if (job.blocked) return;
    job.blocked = true;
    this.save(job.from);
    showSyncNotice("云端路径已变化，已保留本地操作，请核对同步冲突：" + job.to, 8000, { tone: "warning" });
  }

  private async replayFile(job: Intent, source: ResourceHeadItem, target: ResourceHeadItem, ready: () => boolean) {
    const p = this.p, vault = p.app.vault;
    const { from, to, via } = job;
    if (hasPendingDownloadCommit(p, from) && from !== to) return;
    const partial = hasPendingDownloadCommit(p, to);
    if (partial && partialDownloadNeedsReview(p, to)) return;
    const file = vault.getFileByPath(to);
    const known = (head: ResourceHeadItem) => head.exists && (head.revision === job.revision ||
      (head.size !== undefined && head.size <= COMPLETE_SAMPLE_LIMIT && !!head.contentHash &&
        (head.contentHash === job.base || head.contentHash === job.sent)));
    if (via && !source.exists && target.exists && (known(target) ||
        (source.deleted && source.lastTime && source.lastTime === target.lastTime && target.contentHash === job.base))) {
      this.ackMove(from, via, target.contentHash, target.revision);
      if (!vault.getFileByPath(from)?.stat) p.fileHashManager.removeFileHash(from);
      deleteCachedRevision(p, "file", from);
      setCachedRevision(p, "file", via, target.revision);
      if (target.contentHash) p.fileHashManager.setFileHash(via, target.contentHash, -1, target.size ?? 0);
      return;
    }
    if (partial) {
      if (job.remove || !(file instanceof TFile)) return;
      if (from === to) {
        // Only the existing crash recovery mechanism may replace partial bytes.
        await recoverInterruptedDownloads(p, to);
        return;
      }
      if (!known(source) || target.exists) return this.block(job);
      if (vault.getAbstractFileByPath(from) || await vault.adapter.exists(from) || !ready()) return;
      setCachedRevision(p, "file", from, source.revision);
      await fileRename(file, from, p);
      return;
    }
    if (job.remove) {
      if (file?.stat || vault.getAbstractFileByPath(from) || shouldSkipForCloudPreview(from, p) ||
          await vault.adapter.exists(from) || !ready()) return;
      if (!source.exists) {
        this.ackDelete(from);
        p.fileHashManager.removeFileHash(from);
        p.smartSync?.ackStructural?.(from);
        return;
      }
      if (!known(source)) return this.block(job);
      setCachedRevision(p, "file", from, source.revision);
      await fileDeleteByPath(from, p);
      return;
    }
    if (!(file instanceof TFile) || !file.stat || isLargeBinarySyncRisk(file.stat.size, p)) return;
    const { mtime, size } = file.stat;
    const stable = () => ready() && vault.getFileByPath(to) === file && file.stat?.mtime === mtime && file.stat.size === size;
    const bytes = await vault.readBinary(file);
    if (bytes.byteLength !== size || !stable()) return;
    const identical = source.exists && source.lastTime !== undefined && source.mtime !== undefined &&
      source.revision === await computeRevisionAsync(source.lastTime, source.mtime, bytes);
    if (!stable()) return;
    if (from === to && !via && source.deleted && !source.exists && isTombstoneRevision(source.revision) &&
        source.revision !== job.revision) {
      const manifest = await formatAttachmentManifestAsync(bytes);
      if (!stable()) return;
      if (job.blocked && job.deletedRevision === source.revision && job.manifest === manifest) return;
      job.deletedRevision = source.revision;
      job.manifest = manifest;
      job.blocked = false;
      this.block(job);
      p.statusBarManager?.updateConflictBadge?.();
      return;
    }
    if (job.deletedRevision) {
      job.deletedRevision = job.manifest = undefined;
      job.blocked = false;
      this.save(from);
      p.statusBarManager?.updateConflictBadge?.();
    }
    if (from !== to) {
      if (vault.getAbstractFileByPath(from) || await vault.adapter.exists(from) || !stable()) return;
      if (!source.exists && !source.deleted && !job.base && !target.exists) {
        this.ackMove(from, via ?? to);
        return;
      }
      if (target.exists || !source.exists || (!known(source) && !identical)) return this.block(job);
      if (source.contentHash) p.fileHashManager.setFileHash(from, source.contentHash, -1, size);
      setCachedRevision(p, "file", from, source.revision);
      await fileRename(file, from, p);
    } else if (identical && source.contentHash) {
      setCachedRevision(p, "file", from, source.revision);
      p.fileHashManager.setFileHash(from, source.contentHash, mtime, size);
      if (p.pendingUploadHashes.get(from) === source.contentHash) {
        p.pendingUploadHashes.delete(from);
        p.localStorageManager.savePending("pendingUploadHashes", p.pendingUploadHashes);
      }
      this.drop(from);
      this.save(from);
      p.smartSync?.ackStructural?.(from);
    } else {
      if ((source.exists && !known(source)) || (source.deleted && source.revision !== job.revision)) return this.block(job);
      if (source.exists || source.deleted) setCachedRevision(p, "file", from, source.revision);
      else deleteCachedRevision(p, "file", from);
      await fileModify(file, p, false, "force");
    }
  }
}
