import { TFile, TFolder, normalizePath } from "obsidian";
import type FastSync from "../../main";
import { dumpError, hashContent, hashContentAsync, isPathExcluded, isFolderSyncPathExcluded, isLargeBinarySyncRisk, COMPLETE_SAMPLE_LIMIT, showSyncNotice } from "../utils/helpers";
import { getCachedRevision, hydrateResourceHeads, isLiveRevision, setCachedRevision, deleteCachedRevision,
  STALE_BASE_REVISION, useNoteCommit, useResourceCommit, supportsResourceHeads, computeRevisionAsync, type ResourceHeadItem } from "./vnext_protocol";
import { noteDeleteByPath, noteModify, noteRename } from "./operator_note";

import { fileModify, fileDeleteByPath, fileRename, hasPendingDownloadCommit, movePartialDownload, replacedPartialDownload, partialDownloadNeedsReview, recoverInterruptedDownloads, shouldSkipForCloudPreview } from "./operator_file";
import { folderModify, folderDeleteByPath, folderRename, clearPendingFolderRenamePath, clearPendingFolderDeletePath } from "./operator_folder";

type Kind = "note" | "file" | "folder";
const fileKind = (path: string): Kind => /\.md$/i.test(path) ? "note" : "file";

// One intent per original path. Keep the last destination and any earlier leg
// already on the wire. The actual bytes always come from the vault.
type Intent = {
  kind: Kind; from: string; to: string; base?: string; sent?: string; revision?: string;
  via?: string; retireTo?: string; remove?: boolean; changed?: boolean; recreated?: boolean; blocked?: boolean;
};

function validPath(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && path === normalizePath(path) &&
    !path.split("/").some(part => !part || part === ".." || part === ".") && !/[\\:\0]/.test(path);
}

export class SyncOutbox {
  private key = "";
  private folderWait = new Map<string, number>();
  private jobs = new Map<string, Intent>();
  private timer?: number;
  private running = false;
  private delay = 1000;
  private warned = false;
  private cachedScope?: { api: string; token: string; vault: string; key: string };
  private recent = new Map<string, { revision: string; until: number }>();

  constructor(private p: FastSync) {}

  private scope() {
    const { api, apiToken, vault } = this.p.settings;
    const cached = this.cachedScope;
    if (cached && cached.api === api && cached.token === apiToken && cached.vault === vault) return cached.key;
    // Retain the original storage key so queued notes survive the upgrade.
    const key = "fns-note-outbox-v1-" + hashContent(JSON.stringify([api, apiToken, vault]));
    this.cachedScope = { api, token: apiToken, vault, key };
    return key;
  }

  private load() {
    const key = this.scope();
    if (this.key === key) return;
    this.key = key;
    this.jobs.clear();
    this.folderWait.clear();
    this.recent.clear();
    try {
      const saved: unknown = this.p.app.loadLocalStorage(key);
      if (!saved) return;
      if (typeof saved !== "string") throw Error("Invalid outbox");
      const rows = JSON.parse(saved) as Intent[];
      if (!Array.isArray(rows)) throw Error("Invalid outbox");
      for (const row of rows) {
        if (!row || !validPath(row.from) || !validPath(row.to) || (row.via !== undefined && !validPath(row.via)) ||
            [row.remove, row.changed, row.recreated].some(x => x !== undefined && typeof x !== "boolean") ||
            [row.base, row.sent, row.revision].some(x => x !== undefined && typeof x !== "string")) continue;
        row.kind ??= "note";
        if (!["note", "file", "folder"].includes(row.kind) ||
            (row.retireTo !== undefined && (row.kind !== "folder" || !row.remove || !validPath(row.retireTo) || row.retireTo === row.from)) ||
            (row.kind !== "folder" && [row.from, row.to, row.via ?? row.to].some(path => fileKind(path) !== row.kind))) continue;
        this.jobs.set(row.from, row);
      }
    } catch (e) { this.warn(e); }
  }

  private warn(error: unknown) {
    dumpError("Sync outbox storage failure", error);
    if (!this.warned) showSyncNotice("无法读写本地同步操作队列，请检查设备存储并保留本地笔记。", 8000, { tone: "warning" });
    this.warned = true;
  }

  private save() {
    if (this.batching || this.key !== this.scope() || this.p.unloaded) return;
    try {
      this.p.app.saveLocalStorage(this.key, this.jobs.size ? JSON.stringify([...this.jobs.values()]) : null);
    } catch (e) { this.warn(e); }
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

  private target(path: string) {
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
        this.save();
      }
      return;
    }
    if (sent && job.remove) { job.sent = sent; this.save(); return; }
    if (sent) { job.sent = sent; job.changed = false; }
    else job.changed = true;
    job.blocked = false;
    job.remove = false;
    job.retireTo = undefined;
    this.jobs.set(job.from, job);
    this.save();
  }

  move(from: string, to: string, kind: Kind = fileKind(to)) {
    if (!this.writable(kind) || !this.allowed(from, kind) || !this.allowed(to, kind) || from === to) return;
    this.load();
    const job = this.target(from) ?? this.jobs.get(from) ?? this.create(from, kind);
    if (job.kind !== kind) return;
    if (job.to !== from && job.to !== to) return;
    if (kind === "file") {
      const partial = movePartialDownload(this.p, from, to);
      if (partial) {
        job.base = partial.contentHash;
        job.revision = partial.revision;
      }
    }
    job.to = to;
    job.blocked = false;
    job.remove = false;
    job.retireTo = undefined;
    this.jobs.set(job.from, job);
    this.save();
  }

  sending(from: string, to: string) {
    this.load();
    const job = this.jobs.get(from);
    if (job) { job.via = to; this.save(); }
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
      this.jobs.delete(path);
      this.save();
      return;
    }
    job.blocked = false;
    job.remove = true;
    job.retireTo = retireTo ?? job.retireTo;
    this.jobs.set(job.from, job);
    this.save();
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
    for (const job of this.jobs.values()) {
      if (this.enabled(job.kind) && (job.from !== job.to || job.via || job.remove) &&
          (job.from === path || job.to === path || job.via === path)) return true;
    }
    return false;
  }

  deferPush(path: string, revision?: string, kind: Kind = "note") {
    if (this.protected(path)) { this.wake(); return true; }
    if (!this.writable(kind) || !this.enabled(kind)) return false;
    const known = this.recent.get(path);
    return !!known && known.until > Date.now() && known.revision === revision;
  }

  ackEdit(path: string, hash: string) {
    this.load();
    const job = this.jobs.get(path);
    if (!job || (job.sent && job.sent !== hash)) return;
    job.base = hash;
    job.revision = getCachedRevision(this.p, job.kind, path) ?? undefined;
    job.sent = undefined;
    if (job.from === job.to && !job.via && !job.remove && !job.changed) this.jobs.delete(path);
    this.save();
  }

  ackDelete(path: string) {
    this.load();
    const job = this.jobs.get(path);
    this.folderWait.delete(path);
    if (job?.remove) { this.retireSent(job); this.jobs.delete(path); this.save(); }
  }

  ackMove(from: string, to: string, hash?: string | null, revisionAfterMove?: string) {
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
    this.jobs.delete(from);
    this.retireSent(job);
    if (job.recreated && this.p.app.vault.getFileByPath(from)?.stat && job.to !== from) {
      this.jobs.set(from, { kind: job.kind, from, to: from, changed: true });
      this.wake();
    }
    job.recreated = undefined;
    job.from = to;
    // A subsequent edit of a sampled attachment must use the accepted
    // destination revision, not the old path's revision or its sample hash.
    job.revision = isLiveRevision(revisionAfterMove) ? revisionAfterMove : undefined;
    job.base = hash ?? job.base;
    job.via = job.sent = undefined;
    if (job.kind !== "folder" || job.remove || job.to !== to) this.jobs.set(to, job);
    this.save();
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
      this.jobs.delete(path);
      this.save();
    }
  }

  // A recorded conflict takes ownership of both versions and the decision to retry.
  conflict(path: string) {
    this.load();
    const job = this.target(path) ?? this.jobs.get(path);
    if (job) { this.retireSent(job); this.jobs.delete(job.from); this.save(); }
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
    const socket = p.websocket.ws, key = this.key;
    const active = () => !p.isSyncing && this.writable() && p.websocket.isAuth && socket === p.websocket.ws && key === this.scope();
    const count = this.jobs.size;
    try {
      const rank = (job: Intent) => job.kind !== "folder" ? 0 :
        (job.remove ? 1 : -1) * (10000 - job.from.split("/").length);
      for (const job of [...this.jobs.values()].sort((a, b) => rank(a) - rank(b))) {
        if (!active()) break;
        try {
          await this.replay(job, active);
        } catch (error) {
          dumpError("Failed to reconcile a pending sync operation", error);
        }
      }
    } finally {
      this.running = false;
      this.delay = this.jobs.size < count ? 1000 : Math.min(60000, this.delay * 2);
      if (this.jobs.size && p.websocket?.isAuth) this.wake(this.delay);
    }
  }

  private async replay(job: Intent, active: () => boolean) {
    const p = this.p;
    const { from, to, via, sent, remove, kind, retireTo } = job;
    if (!this.enabled(kind)) return;
    const paths = [from, to, ...(via ? [via] : []), ...(retireTo ? [retireTo] : [])];
    const destinationReady = () => !retireTo || (!this.jobs.has(retireTo) &&
      p.app.vault.getAbstractFileByPath(retireTo) instanceof TFolder);
    const ready = () => active() && this.jobs.get(from) === job && job.to === to && job.via === via &&
      job.sent === sent && job.remove === remove && job.retireTo === retireTo && destinationReady() && paths.every(path => this.allowed(path, kind) &&
      !p.syncState.conflictedPaths.has(path) && !p.syncState.pendingNoteSendSnapshots.has(path) &&
      !p.pendingNoteRenames.has(path) && !p.pendingNoteDeleteAcks.has(path) &&
      !p.syncState.pendingFileSendSnapshots.has(path) && !p.pendingFileDeleteAcks.has(path) &&
      !p.pendingFileRenames.some(item => item.oldPath === path || item.newPath === path));
    if (!ready()) return;
    if (kind === "folder" && (this.folderWait.get(via ?? to) ?? 0) > Date.now()) return;
    const heads = await hydrateResourceHeads(p, kind, paths);
    const source = heads.get(from), target = heads.get(via ?? to);
    if (!ready() || !source || !target || (retireTo && !heads.get(retireTo)?.exists)) return;
    if (kind === "folder") return this.replayFolder(job, source, target, ready);
    if (kind === "file") return this.replayFile(job, source, target, ready);
    const file = p.app.vault.getFileByPath(to);
    const matches = (hash?: string) => !!hash && (hash === job.base || hash === sent);
    if (via && !source.exists && target.exists && matches(target.contentHash)) {
      // The rename committed but its ACK was lost.
      this.ackMove(from, via, target.contentHash, target.revision);
      if (!p.app.vault.getFileByPath(from)?.stat) p.fileHashManager.removeFileHash(from);
      deleteCachedRevision(p, "note", from);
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
    const local = await hashContentAsync(await p.app.vault.read(file));
    if (!ready() || file !== p.app.vault.getFileByPath(to) || mtime !== file.stat?.mtime || size !== file.stat.size) return;
    if (from !== to) {
      const entry = p.app.vault.getFileByPath(from);
      const replacement = job.recreated && entry?.stat && entry !== file && source.exists &&
        matches(source.contentHash) ? entry : undefined;
      if (!replacement && (entry?.stat || await p.app.vault.adapter.exists(from))) return;
      if (!ready() || file !== p.app.vault.getFileByPath(to)) return;
      if (!source.exists && !source.deleted && !job.base && !target.exists) {
        this.ackMove(from, via ?? to);
        this.wake();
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
      this.jobs.delete(from);
      this.save();
    } else {
      if (source.exists) setCachedRevision(p, "note", from, matches(source.contentHash) ? source.revision : STALE_BASE_REVISION);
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
          this.jobs.delete(old);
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
    for (const job of this.jobs.values()) {
      if (job.kind !== "folder" || !job.remove || (path !== job.from && !path.startsWith(job.from + "/"))) continue;
      this.folderWait.delete(job.from);
      this.jobs.delete(job.from);
      this.p.smartSync?.retryTransfer?.(job.from);
    }
    this.save();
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
    if (job.to === path && !job.remove && !job.via) this.jobs.delete(path);
    else job.revision = getCachedRevision(this.p, "folder", path) ?? undefined;
    this.save();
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
      this.jobs.delete(from);
      job.from = to;
      job.via = undefined;
      job.revision = undefined;
      this.jobs.set(to, job);
      this.save();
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

  private block(job: Intent) {
    if (job.blocked) return;
    job.blocked = true;
    this.save();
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
      this.jobs.delete(from);
      this.save();
      p.smartSync?.ackStructural?.(from);
    } else {
      if ((source.exists && !known(source)) || (source.deleted && source.revision !== job.revision)) return this.block(job);
      if (source.exists || source.deleted) setCachedRevision(p, "file", from, source.revision);
      else deleteCachedRevision(p, "file", from);
      await fileModify(file, p, false, "force");
    }
  }
}
