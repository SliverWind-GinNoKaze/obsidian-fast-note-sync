import { TFile, TFolder, normalizePath } from "obsidian";
import type FastSync from "../../main";
import { generateClientOpId, hashContentAsync, hashFileAsync, hashQueue, readFileSnapshot, isFolderSyncPathExcluded, isLargeBinarySyncRisk, isPathExcluded } from "../utils/helpers";
import type { SnapFile, SnapFolder } from "../utils/types";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { SyncLogManager } from "./sync_log_manager";
import { clearRenameConflictSourceByNewPath, noteModify } from "./operator_note";
import { fileModify } from "./operator_file";
import { sendFolderModifyCore } from "./operator_folder";
import { hydrateResourceHeads, isLiveRevision, REVISION_ABSENT, noteAcks, fileAcks, folderAcks } from "./vnext_protocol";

export type MirrorKind = "note" | "file" | "folder";
export interface MirrorItem { path: string; kind: MirrorKind; contentHash?: string; revision: number; size?: number }
type Snapshot = Map<string, MirrorItem>;

function inScope(p: FastSync, item: MirrorItem) {
  const { path, kind, size } = item;
  if (!path || path !== normalizePath(path) || path.split("/").some(part => !part || part.startsWith(".")) ||
      isFolderSyncPathExcluded(path, p)) return false;
  // 允许遍历祖先目录不代表允许镜像或删除它。 / Traversal permission never grants mirror ownership.
  if (p.settings.syncListMode === "whitelist" && isPathExcluded(path, p)) return false;
  if (kind === "folder") return true;
  if (kind === "note") return path.toLowerCase().endsWith(".md") && (size ?? 0) <= (p.settings.noteSyncLimit ?? 20) * 1048576;
  if (size === undefined || !Number.isSafeInteger(size) || size < 0) throw Error("Invalid attachment size");
  return !path.toLowerCase().endsWith(".md") && !isLargeBinarySyncRisk(size, p) &&
    !(p.settings.cloudPreviewEnabled && (!p.settings.cloudPreviewTypeRestricted ||
      FileCloudPreview.isRestrictedType(path.lastIndexOf(".") > path.lastIndexOf("/") ? path.slice(path.lastIndexOf(".")) : "")));
}

function local(p: FastSync): Snapshot {
  const result: Snapshot = new Map();
  for (const f of p.app.vault.getAllLoadedFiles()) {
    if (!(f instanceof TFile || f instanceof TFolder) || f.path === "/") continue;
    const item: MirrorItem = f instanceof TFolder ? { path:f.path, kind:"folder", revision:0 } :
      { path:f.path, kind:f.extension.toLowerCase() === "md" ? "note" : "file", revision:f.stat.mtime, size:f.stat.size };
    if (inScope(p, item)) result.set(item.path, item);
  }
  return result;
}

async function remote(p: FastSync, excluded = new Set<string>(), allowNewVault = false): Promise<Snapshot> {
  const rows = await Promise.all((["note","file","folder"] as const).map(kind => p.api.mirrorInventory(kind)));
  const result: Snapshot = new Map();
  if (allowNewVault && rows.every(row => row === null)) return result;
  for (const row of rows) {
    if (row === null) throw Error("Missing or inconsistent remote vault inventory");
  }
  for (const item of rows.flat()) {
    if (!item) throw Error("Invalid mirror inventory");
    if (!inScope(p, item)) { excluded.add(item.path); continue; }
    if (result.has(item.path)) throw Error("Duplicate mirror path: " + item.path);
    result.set(item.path, item);
  }
  return result;
}

export function mirrorExtras(source: Snapshot, target: Snapshot) {
  return [...target.values()].filter(item => !source.has(item.path))
    .sort((a,b) => Number(a.kind === "folder") - Number(b.kind === "folder") || b.path.length - a.path.length);
}

function sameItem(item: MirrorItem, now?: MirrorItem) {
  return !!now && item.kind === now.kind && item.revision === now.revision &&
    item.size === now.size && item.contentHash === now.contentHash;
}

function unchanged(before: Snapshot, after: Snapshot) {
  if (before.size !== after.size) return false;
  for (const [path, item] of before) {
    if (!sameItem(item, after.get(path))) return false;
  }
  return true;
}

interface MirrorScan {
  missed?: ReadonlySet<string>;
  report?: (path: string, reason: string) => void;
  verifiedZero?: ReadonlyMap<string, { revision: number; digest?: string }>;
}

// Pull inventories cannot ask the peer to upload a local-only file. Both a
// manual mirror and a cold two-way scan must confirm their own writes.
async function commitScanned(p: FastSync, item: MirrorItem, expectedHash: string | undefined,
    baseHash: string, clientOpId: string, guard: () => void) {
  const { path, kind } = item;
  const file = p.app.vault.getAbstractFileByPath(path);
  const current = () => {
    guard();
    return file === p.app.vault.getAbstractFileByPath(path) && !p.syncState.conflictedPaths.has(path) &&
      !p.syncOutbox?.protected(path) && (kind === "folder" ? file instanceof TFolder :
        file instanceof TFile && file.stat.mtime === item.revision && file.stat.size === item.size);
  };
  if (!file || !current()) throw Error("Local change pending: " + path);
  const options = { baseHash, clientOpId, current };
  const ops = kind === "folder" ? folderAcks : kind === "note" ? noteAcks : fileAcks;
  const ok = await ops.confirm(p, path, clientOpId, async () => {
    if (file instanceof TFolder) return await sendFolderModifyCore(file, p, options) === "sent";
    if (!expectedHash) return false;
    if (kind === "note") return noteModify(file, p, false, { ...options, current: (_, hash) => current() && hash === expectedHash });
    return fileModify(file, p, false, { ...options, expectedHash });
  });
  if (!ok || !current()) throw Error("Write not confirmed: " + path);
}

export async function commitLocalChanges(p: FastSync, ctx: string, folders: SnapFolder[], notes: SnapFile[], files: SnapFile[]) {
  const vault = p.settings.vault, api = p.runApi, token = p.settings.apiToken, socket = p.websocket.ws;
  function guard() {
    if (p.unloaded || p.syncState.activeSyncContext !== ctx || p.syncState.direction ||
        !p.settings.syncEnabled || p.settings.readonlySyncEnabled || api !== p.runApi || vault !== p.settings.vault ||
        token !== p.settings.apiToken || !p.websocket.isAuth || socket !== p.websocket.ws) throw Error("Inventory cancelled");
  }
  for (const kind of ["folder", "note", "file"] as const) {
    const rows = kind === "folder"
      ? [...folders].sort((a, b) => a.path.length - b.path.length)
      : (kind === "note" ? notes : files).filter(row => row.baseHash !== row.contentHash);
    if (!rows.length) continue;
    guard();
    const heads = await hydrateResourceHeads(p, kind, rows.map(row => row.path));
    for (const row of rows) {
      guard();
      const {path} = row;
      const h = heads.get(path);
      if (!h || (!h.exists && !h.deleted && h.revision !== REVISION_ABSENT) ||
          (h.exists && !h.deleted && !isLiveRevision(h.revision))) throw Error("Unverified remote path: " + path);
      const local = kind === "folder" ? undefined : row as SnapFile;
      // Never turn a missing index entry into a delete or a remote tombstone
      // into a create. A divergent remote must pass through conflict handling.
      if (h.deleted || (h.exists && (!local || h.contentHash === local.contentHash))) continue;
      const base = h.exists && local?.baseHash && local.baseHash === h.contentHash ? h.revision : REVISION_ABSENT;
      if (!h.exists && local?.baseHash) continue;
      if (p.syncState.conflictedPaths.has(path) || p.syncOutbox?.protected(path)) continue;
      const item = {path, kind, revision: local?.mtime ?? 0, size: local?.size};
      await commitScanned(p, item, local?.contentHash, base, generateClientOpId(), guard);
    }
  }
}

export async function prepareMirror(p: FastSync, ctx: string, direction: "push"|"pull",
    scanned: (SnapFile | SnapFolder)[], { missed, report, verifiedZero }: MirrorScan = {}) {
  const vault = p.settings.vault, api = p.runApi, token = p.settings.apiToken;
  const push = direction === "push";
  function guard() {
    if (p.syncState.activeSyncContext !== ctx || !p.settings.syncEnabled || vault !== p.settings.vault ||
        api !== p.runApi || token !== p.settings.apiToken || (push && p.settings.readonlySyncEnabled)) throw Error("Mirror cancelled");
  }
  const excluded = new Set<string>();
  const left = local(p);
  // 仅拉取可以隔离不确定路径。推送必须证明本地清单完整才能删除远端内容。
  // Keep the full remote snapshot for source verification, even for deferred paths.
  const deferred = new Set<string>();
  const protectedParents = new Set<string>();
  function defer(path: string, reason: string, reportFailure = true) {
    if (push) throw Error(reason + ": " + path);
    if (deferred.has(path)) return;
    deferred.add(path);
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
      protectedParents.add(path.slice(0, i));
    }
    if (reportFailure) report?.(path, reason);
  }
  for (const path of missed ?? []) defer(path, "Incomplete scan");
  // 扫描结束后发生的编辑不能沿用旧哈希。 / Bind hashes to the exact versions that were scanned.
  const hashes = new Map<string, string>();
  const folders = new Set<string>();
  for (const row of scanned) {
    if (!("contentHash" in row)) {
      folders.add(row.path);
      continue;
    }
    const item = left.get(row.path);
    const cacheRevision = !push && item?.kind === "file" && item.size === 0 ? verifiedZero?.get(row.path)?.revision : undefined;
    if (!item || item.kind === "folder" || (cacheRevision ?? row.mtime) !== item.revision) {
      defer(row.path, "Local file changed after scan");
      continue;
    }
    if (row.size !== item.size && cacheRevision === undefined) {
      try {
        if (item.kind !== "file" || item.size !== 0 ||
            await hashFileAsync(p.app, row.path, row.contentHash) !== row.contentHash) {
          defer(row.path, "Local file changed after scan");
          continue;
        }
      } catch (error) {
        if (push) throw error;
        defer(row.path, "Local file could not be verified");
        continue;
      }
    }
    hashes.set(row.path, row.contentHash);
  }
  guard();
  const right = await remote(p, excluded, push && left.size > 0);
  for (const path of left.keys()) {
    if (excluded.has(path)) throw Error("Remote path outside sync scope: " + path);
  }
  const leftByLower = new Map<string, string[]>();
  if (!push) {
    for (const path of left.keys()) {
      const key = path.toLowerCase();
      const list = leftByLower.get(key);
      if (list) list.push(path);
      else leftByLower.set(key, [path]);
    }
  }
  for (const path of right.keys()) {
    if (!left.has(path) && !deferred.has(path) && await p.app.vault.adapter.exists(path)) {
      defer(path, "Local path outside sync scope");
      if (!push) {
        for (const localPath of leftByLower.get(path.toLowerCase()) ?? []) {
          defer(localPath, "Case-only conflict with remote path");
        }
      }
    }
  }
  guard();
  const source = push ? left : right, target = push ? right : left;
  for (const [path, item] of left) {
    if (item.kind === "folder" ? !folders.has(path) : !hashes.get(path)) defer(path, "Incomplete scan");
    if (right.has(path) && right.get(path)?.kind !== item.kind) throw Error("Path type conflict: " + path);
  }
  const planned = local(p);
  if (push) {
    if (!unchanged(left, planned)) throw Error("Local files changed during mirror planning");
  } else {
    for (const [path,item] of left) {
      if (!sameItem(item, planned.get(path))) defer(path, "Local file changed during mirror planning");
    }
    for (const path of planned.keys()) {
      if (!left.has(path)) defer(path, "Local file created during mirror planning");
    }
    // A deferred folder or file cannot safely serve as a parent for a remote write.
    if (deferred.size) {
      for (const path of right.keys()) {
        for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
          if (deferred.has(path.slice(0, i))) {
            defer(path, "Parent path not verified");
            break;
          }
        }
      }
    }
  }
  const extras = mirrorExtras(source,target);
  guard();
  const allowed = new Set<string>();
  const changes = new Map<string, MirrorKind>();
  for (const [path,item] of source) {
    if (deferred.has(path)) continue;
    allowed.add(path);
    if (!target.has(path) || (item.kind !== "folder" && hashes.get(path) !== right.get(path)?.contentHash))
      changes.set(path,item.kind);
  }
  const revisions = {note:1, file:1, folder:1};
  for (const item of right.values()) revisions[item.kind] = Math.max(revisions[item.kind], item.revision);
  // A one-way push never grants unrelated live edits access to the temporary socket.
  let write: { action: string; path: string; id: string } | undefined;
  function permits(action: string, path: string, id?: string) {
    return !!write && write.action === action && write.path === path && write.id === id &&
      p.syncState.activeSyncContext === ctx;
  }

  async function pushChanges() {
    guard();
    if (!push || write) throw Error("Invalid mirror push");
    // Create parents first. Fetch heads in bounded batches and bind each
    // commit to the inventory the user actually reviewed, never a newer head.
    for (const kind of ["folder", "note", "file"] as const) {
      const paths = [...changes].filter(([, k]) => k === kind).map(([path]) => path);
      if (!paths.length) continue;
      if (kind === "folder") paths.sort((a, b) => a.length - b.length);
      const heads = await hydrateResourceHeads(p, kind, paths);
      for (const path of paths) {
        guard();
        const h = heads.get(path), expected = right.get(path);
        if (!h || h.deleted || (expected
          ? !h.exists || !isLiveRevision(h.revision) || h.lastTime !== expected.revision || h.contentHash !== expected.contentHash
          : h.exists || h.revision !== REVISION_ABSENT)) throw Error("Remote changed during mirror: " + path);

        const clientOpId = generateClientOpId();
        write = { path, id: clientOpId, action: kind === "folder" ? "FolderCommit" : kind === "note" ? "NoteCommit" : "FileCommit" };
        try {
          await commitScanned(p, left.get(path)!, hashes.get(path), h.revision, clientOpId, guard);
        } finally {
          write = undefined;
        }
      }
    }
  }

  return { revisions, changes, allowed, deferred, permits, pushChanges, async finish() {
    guard();
    const skipped = new Set<string>();
    const latest = await remote(p, skipped);
    if (extras.some(item => skipped.has(item.path))) throw Error("Mirror scope changed");
    const current = local(p);
    guard();
    if (push) {
      if (!unchanged(source, current)) throw Error("Source changed during mirror");
    } else {
      // A remote edit during a pull is a concurrent change, not a reason to
      // abort the whole mirror. Protect those paths and hand them to the
      // ordinary sync/conflict flow after this round finishes.
      const changedRemote = new Set<string>();
      for (const [path, item] of source) {
        if (!sameItem(item, latest.get(path))) changedRemote.add(path);
      }
      for (const path of latest.keys()) {
        if (!source.has(path)) changedRemote.add(path);
      }
      for (const path of changedRemote) {
        defer(path, "Remote changed during mirror", false);
        p.syncState.pullChanges?.add(path);
      }
    }
    // Use the scan's mobile concurrency and byte limits. Drain all workers before any cleanup.
    const queue = !push && typeof hashQueue === "function" ? hashQueue(p) : undefined;
    let failure: Error | undefined;
    const verify = async (item: MirrorItem) => {
      const {path} = item;
      guard();
      const file = p.app.vault.getFileByPath(path);
      if (!file) throw Error("Missing file: " + path);
      const hash = push ? hashes.get(path) : item.kind === "note" ?
        await hashContentAsync(await p.app.vault.read(file)) :
        await hashFileAsync(p.app, path, file.stat.size === item.size ? item.contentHash : undefined);
      if (!hash || hash !== latest.get(path)?.contentHash) throw Error("Mirror hash mismatch: " + path);
    };
    const skippedVerify = new Set<string>();
    for (const [path,item] of source) {
      if (failure) break;
      if (!allowed.has(path) || deferred.has(path)) continue;
      const copy = (push ? latest : current).get(path);
      if (!copy || copy.kind !== item.kind) {
        failure = Error("Missing mirror item: " + path);
        break;
      }
      if (item.kind === "folder") continue;
      if (!push) {
        const localBefore = left.get(path);
        const localNow = current.get(path);
        const remoteHash = latest.get(path)?.contentHash;
        const scannedHash = hashes.get(path);
        // Unchanged pull files were already hashed during the scan; reuse that
        // result instead of reading the whole vault a second time. Local edits
        // are tracked by the event hint set and still force a fresh verification.
        if (localBefore && localNow && sameItem(localBefore, localNow) &&
            localBefore.size === item.size && !changes.has(path) &&
            scannedHash !== undefined && scannedHash === remoteHash &&
            latest.get(path)?.kind === item.kind &&
            !p.syncState.pullChanges?.has(path)) {
          skippedVerify.add(path);
          continue;
        }
      }
      if (!queue) await verify(item);
      else await queue.schedule(Math.max(copy.size ?? 0, item.size ?? 0), async () => {
        if (failure) return;
        try { await verify(item); }
        catch (error) { failure ??= error instanceof Error ? error : Error(String(error)); }
      });
    }
    await queue?.drain();
    guard();
    if (failure) throw failure;
    if (!push && skippedVerify.size && p.syncState.pullChanges?.size) {
      for (const path of skippedVerify) {
        if (!p.syncState.pullChanges.has(path)) continue;
        const item = latest.get(path);
        if (!item) throw Error("Missing mirror item: " + path);
        await verify(item);
      }
    }
    // Include local changes made while the verification queue was reading files.
    const dest = push ? latest : local(p);
    if (!push) {
      for (const path of allowed) {
        if (deferred.has(path)) continue;
        const before = current.get(path);
        if (before && !sameItem(before, dest.get(path))) throw Error("Target changed during verification: " + path);
      }
    }
    const pending = mirrorExtras(source,dest);
    const original = new Map(extras.map(x => [x.path,x]));
    if (push) {
      if (!unchanged(original, new Map(pending.map(x => [x.path,x])))) throw Error("Target changed during mirror");
    } else {
      // Never promote a new or edited local file into a deletion candidate.
      for (const item of pending) {
        const before = original.get(item.path);
        if (!before || !sameItem(before, item)) defer(item.path, "Target changed during mirror");
        if (deferred.has(item.path) && item.kind !== "folder" && !right.has(item.path) &&
            !excluded.has(item.path) && !skipped.has(item.path)) p.syncState.pullChanges?.add(item.path);
      }
      for (const item of extras) {
        if (!dest.has(item.path)) defer(item.path, "Target removed during mirror");
      }
    }
    const removed = { note:0, file:0, folder:0 };
    // 不删除仍包含排除项或保留项的远端目录。 / Preserve parents of skipped or retained remote entries.
    const protectedFolders = new Set<string>();
    if (push) {
      for (const path of [...skipped, ...source.keys()]) {
        for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
          protectedFolders.add(path.slice(0, i));
        }
      }
    }
    const deleted: MirrorItem[] = [];
    for (const item of pending) {
      guard();
      const {path,kind} = item;
      if (deferred.has(path) || protectedParents.has(path)) continue;
      if (!inScope(p,item)) throw Error("Scope changed");
      if (push) {
        if (kind === "folder" && protectedFolders.has(path)) continue;
        if (await p.app.vault.adapter.exists(path)) throw Error("New source file: " + path);
        guard();
        await p.api.removeMirrorItem(item);
        deleted.push(item);
      } else {
        const f = p.app.vault.getAbstractFileByPath(path);
        if (f instanceof TFolder && kind === "folder") {
          const children = await p.app.vault.adapter.list(path);
          if (children.files.length || children.folders.length) continue;
          guard();
        } else if (!(f instanceof TFile) || kind === "folder" || f.stat.mtime !== item.revision || f.stat.size !== item.size) {
          defer(path, "Target modified");
          continue;
        } else if (kind === "file" && item.size === 0) {
          // A zero size cannot establish that the same bytes are still safe to trash.
          try {
            const digest = verifiedZero?.get(path)?.digest;
            const copy = await readFileSnapshot(p.app, path, {expectedHash: hashes.get(path), includeDigest: !!digest});
            if (!copy || copy.hash !== hashes.get(path) || (digest && copy.digest !== digest)) {
              defer(path, "Target modified");
              continue;
            }
          } catch {
            defer(path, "Target could not be verified");
            continue;
          }
          guard();
        }
        // Keep mirror removals recoverable even on systems without a desktop trash service.
        // Suppress asynchronous watcher delete events so One-Way Pull never emits server deletes after direction clears.
        const releaseDelay = Math.max(1500, (p.settings.syncUpdateDelay || 0) + 1000);
        p.addIgnoredFile?.(path);
        p.lastSyncPathDeleted?.add(path);
        try {
          await p.app.vault.adapter.trashLocal(f.path);
        } finally {
          window.setTimeout(() => {
            p.removeIgnoredFile?.(path);
            p.lastSyncPathDeleted?.delete(path);
          }, releaseDelay);
        }
      }
      if (!push && await p.app.vault.adapter.exists(path)) throw Error("Mirror cleanup failed: " + path);
      if (kind === "folder") p.folderSnapshotManager?.removeFolder?.(path);
      else p.fileHashManager.removeFileHash(path);
      removed[kind]++;
      SyncLogManager.getInstance().addLog(push ? "send" : "receive",kind === "note" ? "NoteDelete" : kind === "file" ? "FileDelete" : "FolderDelete", "", "success", path);
    }
    guard();
    if (push && deleted.length && !unchanged(latestWithoutExtras(dest,deleted),await remote(p))) throw Error("Mirror cleanup verification failed");
    guard();
    if (push && !unchanged(source, local(p))) throw Error("Source changed during mirror cleanup");
    for (const path of [...p.syncState.conflictedPaths]) {
      if (deferred.has(path) || protectedParents.has(path)) continue;
      if (source.get(path)?.kind === "note" || target.get(path)?.kind === "note") {
        p.syncState.dropConflict(path, () => p.localStorageManager.setConflictedPaths(p.syncState.conflictedPaths),
          () => p.statusBarManager.updateConflictBadge());
        if (typeof clearRenameConflictSourceByNewPath === "function") {
          clearRenameConflictSourceByNewPath(p, path);
        }
      }
    }
    return removed;
  }};
}

function latestWithoutExtras(dest: Snapshot, pending: MirrorItem[]) {
  const kept = new Map(dest);
  for (const item of pending) kept.delete(item.path);
  return kept;
}
