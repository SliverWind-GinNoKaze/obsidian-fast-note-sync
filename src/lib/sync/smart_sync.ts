import { TFile, type TAbstractFile } from "obsidian";
import type FastSync from "../../main";
import { dumpError, hashContent, isPathExcluded, isLargeBinarySyncRisk } from "../utils/helpers";

const MAX_DIRTY = 4096;
const AUDIT_MS = 5 * 60_000;
type Head = { epoch: string; seq: number };
type Round = {
  context: string; generation: number; scope: string; indexed: boolean;
  paths: Map<string, number>; head?: Head; completeScope: boolean;
};

// A path is a hint to read local state, never a delete instruction or proof of delivery.
export class SmartSync {
  private plugin: FastSync;
  private scope = "";
  private paths = new Map<string, number>();
  private generation = 0;
  private version = 0;
  private trusted = false;
  private started = false;
  private round?: Round;
  private timer?: number;
  private lastEdit = Date.now();
  private lastAudit = Date.now();
  private auditing = false;
  private observed?: Head;
  private applied?: Head;
  private checkRemote?: () => void;
  private reconcile: (full: boolean) => void;

  constructor(plugin: FastSync, reconcile: (full: boolean) => void) {
    this.plugin = plugin;
    this.reconcile = reconcile;
  }

  private ensureScope() {
    const s = this.plugin.settings;
    const key = "fns-smart-v1-" + hashContent(JSON.stringify([s.api, s.apiToken, s.vault]));
    if (key === this.scope) return;
    this.invalidate();
    this.paths.clear();
    this.applied = this.observed = undefined;
    this.scope = key;
    try {
      const saved = this.plugin.app.loadLocalStorage(key);
      const state = typeof saved === "string" ? JSON.parse(saved) : null;
      if (Array.isArray(state?.paths) && state.paths.length <= MAX_DIRTY) {
        for (const path of state.paths) if (typeof path === "string") this.paths.set(path, ++this.version);
      }
      if (validHead(state?.head)) this.applied = state.head;
    } catch (e) { dumpError("Smart sync: cold inventory required", e); }
  }

  private save() {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.scope) return;
    try {
      this.plugin.app.saveLocalStorage(this.scope, JSON.stringify({ paths: [...this.paths.keys()], head: this.applied }));
    } catch (e) {
      this.invalidate();
      dumpError("Smart sync: index storage unavailable, using inventory", e);
    }
  }

  invalidate() {
    this.trusted = false;
    this.generation++;
  }

  private changed(file: TAbstractFile, structural = false) {
    this.lastEdit = Date.now();
    if (!this.plugin.settings.smartSync) { this.invalidate(); return; }
    this.ensureScope();
    if (structural || !(file instanceof TFile)) this.invalidate();
    if (this.paths.size >= MAX_DIRTY) {
      this.paths.clear();
      this.invalidate();
    }
    this.paths.set(file.path, ++this.version);
    if (this.timer === undefined) this.timer = window.setTimeout(() => this.save(), 300);
  }

  start() {
    if (this.started) return;
    const p = this.plugin, vault = p.app.vault;
    this.ensureScope();
    p.registerEvent(vault.on("create", f => this.changed(f)));
    p.registerEvent(vault.on("modify", f => this.changed(f)));
    p.registerEvent(vault.on("delete", f => this.changed(f, true)));
    p.registerEvent(vault.on("rename", f => this.changed(f, true)));
    p.registerEvent(p.app.workspace.on("editor-change", () => { this.lastEdit = Date.now(); }));
    p.registerInterval(window.setInterval(() => { void this.idle(); }, 30_000));
    this.started = true;
  }

  stop() {
    this.started = false;
    this.disconnect();
    this.save();
  }

  disconnect() {
    this.invalidate();
    this.round = undefined;
    this.checkRemote = undefined;
    this.observed = undefined;
  }

  connect(probe?: () => void) {
    this.disconnect();
    this.ensureScope();
    this.checkRemote = probe;
    if (this.plugin.settings.changeSequence) probe?.();
  }

  observe(head: unknown) {
    if (!validHead(head) || !this.checkRemote || !this.plugin.settings.changeSequence) return;
    this.ensureScope();
    if (head.epoch === this.observed?.epoch && head.seq < this.observed.seq) {
      this.invalidate();
    }
    this.observed = { epoch: head.epoch, seq: head.seq };
  }

  needsInventory() {
    const head = this.observed;
    return !!(this.plugin.settings.changeSequence && head && this.applied &&
      (head.epoch !== this.applied.epoch || head.seq < this.applied.seq));
  }

  begin(context: string, quick: boolean, completeScope: boolean, retry: boolean) {
    this.ensureScope();
    const p = this.plugin;
    if (this.round) this.invalidate(); // previous scan was cancelled or superseded
    const paths = new Map(this.paths);
    const candidates: TFile[] = [];
    let indexed = completeScope && quick && !this.needsInventory() && p.settings.smartSync && this.started && this.trusted && !retry &&
      !p.settings.cloudPreviewEnabled && !p.syncState.conflictedPaths.size && !p.pendingNoteModifies.size && !p.pendingUploadHashes.size &&
      !p.pendingNoteDeleteAcks.size && !p.pendingFileDeleteAcks.size &&
      p.fileHashManager.isReady() && p.folderSnapshotManager.isReady();
    if (indexed) {
      for (const path of paths.keys()) {
        const file = p.app.vault.getFileByPath(path);
        if (!(file instanceof TFile)) { indexed = false; break; }
        candidates.push(file);
      }
    }
    this.trusted = false;
    this.round = { context, scope: this.scope, paths, generation: this.generation, indexed,
      head: p.settings.changeSequence && !(quick && this.needsInventory()) ? this.observed : undefined, completeScope };
    return indexed ? candidates : null;
  }

  // Dirty paths must bypass mtime/size even on a cold scan.
  dirty(context: string, path: string) {
    return this.round?.context === context && this.round.paths.has(path);
  }

  finish(context: string, success: boolean) {
    const round = this.round;
    if (!round || round.context !== context) return false;
    this.round = undefined;
    this.ensureScope();
    if (success && round.scope === this.scope && round.generation === this.generation) {
      for (const [path, version] of round.paths) {
        if (this.paths.get(path) === version) this.paths.delete(path);
      }
      if (round.completeScope && round.head) this.applied = round.head;
      this.trusted = round.completeScope && this.started && this.plugin.settings.smartSync;
      if (round.paths.size || round.head) this.save();
    }
    return round.indexed;
  }

  private available() {
    const p = this.plugin;
    return this.started && !p.unloaded && !p.isSyncing && !p.settings.manualSyncEnabled &&
      p.settings.syncEnabled && p.fileHashManager?.isReady() && p.websocket?.isRegister && p.websocket.isAuth &&
      !p.websocket.oneWayPending && !p.syncState.direction && !document.hidden &&
      !p.fileDownloadSessions.size && !p.syncState.pendingFileSendSnapshots.size &&
      Date.now() - this.lastEdit > 15_000;
  }

  private async idle() {
    if (this.auditing || !this.available()) return;
    this.auditing = true;
    try {
      this.ensureScope();
      const p = this.plugin, s = p.settings;
      if (s.changeSequence && this.checkRemote) {
        this.checkRemote();
        const head = this.observed;
        if (head && (head.epoch !== this.applied?.epoch || head.seq !== this.applied.seq)) {
          this.reconcile(this.needsInventory());
          return;
        }
      }
      if (!s.smartSync || !s.backgroundAudit || Date.now() - this.lastAudit < AUDIT_MS) return;
      const generation = this.generation;
      const vault = p.app.vault;
      const current = () => this.available() && generation === this.generation && s === p.settings &&
        s.backgroundAudit && s.smartSync;
      let count = 0;
      const yieldSlice = () => new Promise<void>(resolve => window.setTimeout(resolve, 16));
      const repair = () => {
        if (current()) {
          this.invalidate();
          this.lastAudit = Date.now();
          this.reconcile(false);
        }
      };
      for (const file of vault.getAllLoadedFiles()) {
        if (++count % 100 === 0) { await yieldSlice(); if (!current()) return; }
        if (!(file instanceof TFile) || p.syncState.conflictedPaths.has(file.path) || isPathExcluded(file.path, p)) continue;
        const note = file.extension.toLowerCase() === "md";
        if (note ? file.stat.size > s.noteSyncLimit * 1048576 :
            (s.cloudPreviewEnabled || isLargeBinarySyncRisk(file.stat.size, p))) continue;
        const hash = p.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);
        if (!hash || (!s.readonlySyncEnabled && hash !== p.fileHashManager.getPathHash(file.path))) return repair();
      }
      for (const path of p.fileHashManager.getAllPaths()) {
        if (++count % 100 === 0) { await yieldSlice(); if (!current()) return; }
        if (!vault.getFileByPath(path) && !isPathExcluded(path, p) &&
            (!s.cloudPreviewEnabled || path.toLowerCase().endsWith(".md"))) return repair();
      }
      this.lastAudit = Date.now();
    } catch (e) {
      this.invalidate();
      dumpError("Smart sync: idle audit failed", e);
    } finally { this.auditing = false; }
  }
}

function validHead(value: unknown): value is Head {
  const head = value as Partial<Head> | undefined;
  return typeof head?.epoch === "string" && !!head.epoch && typeof head.seq === "number" &&
    Number.isSafeInteger(head.seq) && head.seq >= 0;
}
