import { normalizePath, TFile } from "obsidian";
import type FastSync from "../../main";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { isPathExcluded, isPathInConfigSyncDirs, isLargeBinarySyncRisk } from "../utils/helpers";
import type { MirrorItem } from "./mirror";
import { hasWaitingDownload } from "./operator_file";
import { pendingFolderRenameAffects } from "./operator_folder";

export type Candidate = Readonly<MirrorItem & { excluded: boolean }>;
const deleting = new WeakSet<FastSync>();

// 统计差值不代表文件清单。只处理用户已审阅的路径和版本。
// Never infer deletions from counts. Bind the preview to the account, path and revision.
export class RemoteCleanup {
  readonly vault: string;
  private readonly sameRemote: () => boolean;
  private readonly current: () => boolean;
  private readonly reviewed = new Set<Candidate>();

  constructor(private p: FastSync, open: () => boolean) {
    const { api, apiToken, vault } = p.settings;
    const endpoint = p.runApi;
    const socket = p.websocket.ws;
    this.vault = vault;
    this.sameRemote = () => p.settings.vault === vault && p.settings.api === api &&
      p.settings.apiToken === apiToken && p.runApi === endpoint;
    this.current = () => open() && p.settings.syncEnabled !== false && !p.unloaded && !p.isSyncing && !p.syncState.activeSyncContext &&
      !p.websocket.oneWayPending && p.websocket.isAuth && p.websocket.ws === socket && !p.settings.readonlySyncEnabled &&
      !!vault && !!apiToken && this.sameRemote();
  }

  private async inventory() {
    if (!this.current()) throw Error("Cleanup unavailable");
    const [notes, files] = await Promise.all([this.p.api.mirrorInventory("note"), this.p.api.mirrorInventory("file")]);
    if (!notes || !files || !this.current()) throw Error("Inventory unavailable");
    const items = new Map<string, MirrorItem>();
    for (const item of [...notes, ...files]) {
      if (items.has(item.path)) throw Error("Ambiguous path");
      items.set(item.path, item);
    }
    return items;
  }

  private eligible(item: MirrorItem) {
    const p = this.p, s = p.syncState, {path, kind, size} = item;
    if (kind === "folder" || !path || path !== normalizePath(path) || path.includes("\\") ||
        path.split("/").some(x => !x || x.startsWith(".")) || isPathInConfigSyncDirs(path, p) ||
        (kind === "note") !== path.toLowerCase().endsWith(".md") ||
        !Number.isSafeInteger(item.revision) || item.revision <= 0 || !item.contentHash ||
        size === undefined || size < 0 || !Number.isSafeInteger(size)) return false;
    if (kind === "file" && (isLargeBinarySyncRisk(size, p) || (p.settings.cloudPreviewEnabled &&
        (!p.settings.cloudPreviewTypeRestricted || FileCloudPreview.isRestrictedType(path.slice(path.lastIndexOf("."))))))) return false;
    if (kind === "note" && size > (p.settings.noteSyncLimit ?? 20) * 1048576) return false;
    // Both the preview and the final locked check must reject queued and unacknowledged moves.
    if (p.smartSync?.recovering?.(path) || hasWaitingDownload?.(p, path) || p.smartSync?.hasStructuralChange(path) || pendingFolderRenameAffects(p, path) ||
        s.conflictedPaths.has(path) || s.pendingUploadHashes.has(path) || s.pendingNoteModifies.has(path) ||
        s.pendingNoteSendSnapshots.has(path) || s.pendingFileSendSnapshots.has(path) ||
        s.pendingNoteDeleteAcks.has(path) || s.pendingFileDeleteAcks.has(path) ||
        p.fileHashManager?.requiresVerification(path) || p.fileHashManager?.awaitingRepair(path) ||
        [...s.pendingNoteRenames.values(), ...s.pendingFileRenames].some(x => x.oldPath === path || x.newPath === path) ||
        [...p.fileDownloadSessions.values()].some(x => x.path === path)) return false;
    const local = p.app.vault.getAbstractFileByPath(path);
    return !local || (local instanceof TFile && local.path === path && isPathExcluded(path, p));
  }

  async scan(): Promise<Candidate[]> {
    this.reviewed.clear();
    for (const item of (await this.inventory()).values()) {
      if (!this.eligible(item)) continue;
      const excluded = !!this.p.app.vault.getAbstractFileByPath(item.path);
      this.reviewed.add(Object.freeze({...item, excluded}));
    }
    return [...this.reviewed].sort((a,b) => a.path.localeCompare(b.path));
  }

  async remove(chosen: Candidate[]) {
    let deleted = 0;
    const p = this.p;
    if (!chosen.length || deleting.has(p) || chosen.some(x => !this.reviewed.has(x))) return {deleted};
    deleting.add(p);
    this.reviewed.clear();
    try {
      const latest = await this.inventory();
      for (const item of new Set(chosen)) {
        if (!this.current()) break;
        const now = latest.get(item.path);
        if (!now || now.kind !== item.kind || now.revision !== item.revision ||
            now.contentHash !== item.contentHash || now.size !== item.size) continue;
        await p.lockManager.withLock(item.path, async () => {
          const exists = await p.app.vault.adapter.exists(item.path);
          if (!this.current() || exists !== item.excluded || !this.eligible(item) ||
              !!p.app.vault.getAbstractFileByPath(item.path) !== item.excluded) return;
          await p.api.removeMirrorItem(now);
          deleted++;
          if (this.sameRemote()) {
            p.fileHashManager?.removeFileHash(item.path);
            p.lastSyncMtime?.delete(item.path);
          }
        });
      }
    } catch {
      // 首个异常后停止，已确认成功的数量仍可展示。 / Stop on error and preserve confirmed progress.
    } finally {
      deleting.delete(p);
    }
    return {deleted};
  }
}
