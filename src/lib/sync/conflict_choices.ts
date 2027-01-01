import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { conflictScope, dumpError, isPathExcluded, showSyncNotice } from "../utils/helpers";
import { loadConflictData, resolveConflictWithContent, type ConflictData, type ConflictResolveOptions } from "../ui/conflict_resolution";
import type { ConfigConflictRecord, ConfigConflictResolveAction } from "./config_conflict_manager";
import { configShouldSyncFile } from "./operator_config";
import { computeRevisionAsync, hydrateResourceHeads, isLiveRevision, isTombstoneRevision, sha256Hex,
  supportsResourceHeads, useNoteCommit, useResourceCommit } from "./vnext_protocol";

type Attachment = { path: string; revision: string; manifest: string };
type Choice = {
  path: string;
  scope: number;
  kind: "note" | "setting" | "file";
  local: string;
  remote: string;
  revision?: string;
  deleted: boolean;
  oldPath?: string;
  content: string;
  remove: boolean;
  review?: boolean;
  missing?: boolean;
};
type ReviewReason = "eligibility" | "protocol" | "verification" | "confirmation" | "exception";
type Entry = {
  // Session diagnostics only. Never store these on Choice or use them to decide replay.
  reviewReason?: ReviewReason;
  interrupted?: boolean;
  choice: Choice;
  status: "waiting" | "sending" | "review";
  accepted?: () => void;
  durable: boolean;
  check?: number;
};
type Result = "sent" | "queued" | "session" | "locked";

// These are user decisions, not ordinary edits. Keep the original conflict locked
// until the existing resolver accepts the decision or the user withdraws it.
export class ConflictChoices {
  private entries = new Map<string, Entry>();
  private db?: IDBDatabase;
  private owner = "";
  private ownerScope = 0;
  private timer?: number;
  private active = new Set<string>();
  version = 0;

  constructor(private p: FastSync) {}

  private identity(scope = conflictScope(this.p)) {
    const { api, apiToken, vault } = this.p.settings;
    return sha256Hex(JSON.stringify([this.p.manifest.id, api, apiToken, vault, scope]));
  }

  private online() {
    return !!this.p.websocket?.isAuth && this.p.websocket.isConnected();
  }

  private current(entry: Entry) {
    return !this.p.unloaded && this.entries.get(entry.choice.path) === entry && this.owner === this.identity();
  }

  get(path: string) {
    const row = this.entries.get(path);
    return row && this.current(row) ? row : undefined;
  }

  has(path: string) { return !!this.get(path); }

  diagnostics() {
    // Reading metadata can migrate legacy keys. Use only the scope already loaded at initialization.
    if (this.p.unloaded || !this.owner || this.owner !== this.identity(this.ownerScope)) return null;
    const counts = { waiting: 0, sending: 0, review: 0, sessionOnly: 0, interrupted: 0,
      reasons: { eligibility: 0, protocol: 0, verification: 0, confirmation: 0, exception: 0, unknown: 0 } };
    for (const entry of this.entries.values()) {
      counts[entry.status]++;
      if (!entry.durable) counts.sessionOnly++;
      if (entry.interrupted) counts.interrupted++;
      if (entry.status === "review") counts.reasons[entry.reviewReason ?? "unknown"]++;
    }
    return counts;
  }

  async initialize() {
    this.ownerScope = conflictScope(this.p);
    const owner = this.owner = this.identity(this.ownerScope);
    const id = (this.p.app as { appId?: string }).appId;
    try {
      if (!id || !window.indexedDB) return;
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        let blocked = false;
        const request = window.indexedDB.open("fns-conflict-choices-" + id + "-" + owner, 1);
        request.onupgradeneeded = () => request.result.createObjectStore("choices");
        request.onblocked = () => { blocked = true; reject(new Error("Conflict choice storage is busy")); };
        request.onsuccess = () => blocked ? request.result.close() : resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("Conflict choice storage unavailable"));
      });
      if (this.p.unloaded || this.owner !== owner) { db.close(); return; }
      this.db = db;
      const rows = await new Promise<Choice[]>((resolve, reject) => {
        const request = db.transaction("choices").objectStore("choices").getAll();
        request.onsuccess = () => resolve(request.result as Choice[]);
        request.onerror = () => reject(request.error ?? new Error("Conflict choice storage unavailable"));
      });
      if (this.p.unloaded || this.db !== db || owner !== this.identity()) return;
      for (const row of rows) {
        if (!row || row.scope !== conflictScope(this.p) || typeof row.path !== "string" ||
            !["note", "setting", "file"].includes(row.kind) || typeof row.content !== "string" ||
            typeof row.remove !== "boolean" || typeof row.local !== "string" || typeof row.remote !== "string" ||
            typeof row.deleted !== "boolean" || this.entries.has(row.path)) continue;
        this.entries.set(row.path, { choice: row, durable: true, status: row.review ? "review" : "waiting" });
      }
      this.version++;
    } catch (error) { dumpError("Conflict choice restore", error); }
  }

  private async store(path: string, choice?: Choice) {
    if (!this.db) return false;
    try {
      const tx = this.db.transaction("choices", "readwrite");
      const store = tx.objectStore("choices");
      if (choice) store.put(choice, path);
      else store.delete(path);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("Conflict choice storage aborted"));
      });
      return true;
    } catch (error) {
      dumpError("Conflict choice storage", error);
      return false;
    }
  }

  dispose() {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
    this.db?.close();
    this.db = undefined;
    for (const entry of this.entries.values()) window.clearTimeout(entry.check);
    this.entries.clear();
    this.owner = "";
    this.version++;
  }

  private finish(entry: Entry, accepted: boolean) {
    if (!this.current(entry)) return;
    window.clearTimeout(entry.check);
    this.entries.delete(entry.choice.path);
    this.version++;
    if (accepted) void this.store(entry.choice.path);
    if (accepted) entry.accepted?.();
  }

  async cancel(path: string) {
    const entry = this.get(path);
    if (!entry || this.active.has(path) || entry.status === "sending") return;
    this.active.add(path);
    try {
      if (entry.durable && !await this.store(path)) {
        if (this.current(entry)) showSyncNotice($("ui.conflict.action_failed"), 5000, {tone: "warning"});
        return;
      }
      this.finish(entry, false);
    } finally { this.active.delete(path); }
  }

  attachmentAccepted(path: string, manifest?: string) {
    const entry = this.get(path);
    if (entry?.choice.kind === "file" && !entry.choice.remove && entry.choice.local === manifest) this.finish(entry, true);
  }

  private review(entry: Entry, reason: ReviewReason) {
    if (!this.current(entry) || entry.status === "review") return;
    window.clearTimeout(entry.check);
    entry.reviewReason = reason;
    entry.status = "review";
    entry.choice.review = true;
    void this.store(entry.choice.path, entry.choice);
    this.version++;
    showSyncNotice($("ui.conflict.choice_review", { path: entry.choice.path }), 5000, {tone: "warning"});
  }

  disconnected() {
    for (const entry of this.entries.values()) {
      window.clearTimeout(entry.check);
      if (entry.status === "sending") {
        entry.interrupted = true;
        entry.status = "waiting";
      }
    }
    this.version++;
  }

  // Existing ACK watchdogs release slots on timeout. Make the choice editable
  // again if the underlying operation has ended without a matching ACK.
  private watch(entry: Entry) {
    const { path, kind } = entry.choice;
    entry.check = window.setTimeout(() => {
      if (!this.current(entry) || entry.status !== "sending") return;
      const pending = kind === "note" ? this.p.syncState.pendingNoteSendSnapshots.has(path) :
        kind === "setting" ? this.p.configConflictManager.isResolving(path) :
        this.p.syncState.pendingFileSendSnapshots.has(path);
      if (pending) this.watch(entry);
      else this.review(entry, "confirmation");
    }, 5000);
  }

  note(data: ConflictData, content: string, options: ConflictResolveOptions) {
    const remove = !!data.remoteDeleted && (options.acceptRemoteDelete === true || options.intent === "remote");
    if (data.file.path !== data.path || data.localUnreadable || (data.remoteUnavailable && (remove || options.intent === "remote"))) return Promise.resolve("locked" as const);
    return this.submit({ kind: "note", scope: data.scope, path: data.path, local: data.localContent,
      remote: data.serverContent, revision: data.serverRevision, deleted: !!data.remoteDeleted,
      oldPath: data.oldPath, content, remove }, options.onResolved, data);
  }

  config(record: ConfigConflictRecord, content: string, action: ConfigConflictResolveAction, accepted?: () => void) {
    return this.submit({ kind: "setting", scope: record.scope, path: record.path, local: record.localContent,
      remote: record.remoteContent, revision: record.remoteRevision, deleted: record.remoteDeleted,
      missing: this.p.configConflictManager.wasMissing(record), content, remove: action === "acceptRemoteDelete" }, accepted, record);
  }

  attachment(item: Attachment, choice: "local" | "delete") {
    return this.submit({ kind: "file", scope: conflictScope(this.p), path: item.path, local: item.manifest,
      remote: "", revision: item.revision, deleted: true, content: "", remove: choice === "delete" });
  }

  private permitted(c: Choice) {
    const p = this.p;
    if (p.unloaded || c.scope !== conflictScope(p) || p.syncState.direction || p.websocket?.oneWayPending ||
        (c.remove && !c.deleted)) return false;
    if (c.kind === "setting") return p.settings.configSyncEnabled && p.configConflictManager.has(c.path) &&
      (!p.settings.readonlySyncEnabled || c.remove || (!c.deleted && c.content === c.remote));
    if (!p.settings.syncEnabled || p.settings.readonlySyncEnabled || isPathExcluded(c.path, p)) return false;
    return c.kind === "note" ? p.syncState.conflictedPaths.has(c.path) && !p.syncState.pendingNoteSendSnapshots.has(c.path)
      : p.syncOutbox.attachmentConflicts().some(i => i.path === c.path && i.revision === c.revision && i.manifest === c.local);
  }

  private async submit(choice: Choice, accepted?: () => void, displayed?: ConflictData | ConfigConflictRecord): Promise<Result> {
    const { path } = choice;
    if (this.active.has(path) || !this.permitted(choice)) return "locked";
    if (this.owner !== this.identity()) {
      this.dispose();
      await this.initialize();
      if (this.active.has(path) || !this.permitted(choice)) return "locked";
    }
    const previous = this.get(path);
    if (previous?.status === "sending") return "locked";
    const entry: Entry = { choice, accepted, status: "waiting", durable: false };
    const socket = this.p.websocket.ws;
    const online = this.online();
    this.active.add(path);
    this.entries.set(path, entry);
    this.version++;
    try {
      // Do not silently apply an exclusion after a restart without its UI callback.
      entry.durable = await this.store(path, accepted ? { ...choice, review: true } : choice);
      if (!this.current(entry)) return "locked";
      if (!entry.durable && previous?.durable) {
        this.entries.set(path, previous);
        this.version++;
        return "locked";
      }
      if (online && this.online() && socket === this.p.websocket.ws) {
        const result = await this.apply(entry, socket, displayed);
        if (result === "sent" && (!this.current(entry) || entry.status === "sending")) return result;
        if (result === "locked" && this.online() && socket === this.p.websocket.ws) {
          this.review(entry, "verification");
          return "locked";
        }
      }
      if (this.online()) this.wake();
      return entry.durable ? "queued" : "session";
    } catch (error) {
      if (!this.current(entry)) return "locked";
      if (!this.online() || socket !== this.p.websocket.ws) {
        if (this.online()) this.wake();
        return entry.durable ? "queued" : "session";
      }
      this.review(entry, "exception");
      throw error;
    } finally { this.active.delete(path); }
  }

  wake() {
    if (this.p.unloaded || this.timer !== undefined || !this.entries.size) return;
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      void this.replay().catch(error => dumpError("Conflict choice replay", error));
    }, 500);
  }

  async replay() {
    const p = this.p, socket = p.websocket.ws;
    for (const entry of [...this.entries.values()]) {
      if (!this.online() || p.websocket.ws !== socket || p.unloaded) return;
      if (!this.current(entry) || entry.status !== "waiting") continue;
      const { path, kind } = entry.choice;
      if (p.isSyncing || p.syncState.activeSyncContext || p.websocket.oneWayPending || this.active.has(path)) {
        this.wake();
        return;
      }
      if (!this.permitted(entry.choice)) { this.review(entry, "eligibility"); continue; }
      this.active.add(path);
      try {
        if (!supportsResourceHeads(p) || (kind === "note" ? !useNoteCommit(p) : !useResourceCommit(p))) {
          this.review(entry, "protocol");
          continue;
        }
        const result = await this.apply(entry, socket);
        if (this.current(entry) && this.online() && socket === p.websocket.ws && result !== "sent") this.review(entry, "verification");
      } catch (error) {
        dumpError("Conflict choice recheck", error);
        if (this.online() && socket === p.websocket.ws) this.review(entry, "exception");
      } finally { this.active.delete(path); }
    }
  }

  private async apply(entry: Entry, socket: WebSocket | null, displayed?: ConflictData | ConfigConflictRecord) {
    const p = this.p, c = entry.choice;
    const valid = () => this.current(entry) && this.online() && p.websocket.ws === socket &&
      !p.syncState.direction && !p.websocket.oneWayPending;
    const accepted = () => this.finish(entry, true);
    if (!valid() || !this.permitted(c)) return "locked";
    let result: string;
    if (c.kind === "file") {
      const ok = await p.syncOutbox.resolveAttachment({path: c.path, manifest: c.local, revision: c.revision!}, c.remove ? "delete" : "local");
      if (ok && c.remove) accepted();
      result = ok ? "sent" : "locked";
    } else {
      let revision = c.revision;
      if (!displayed) {
        if (c.kind === "setting" && !configShouldSyncFile(c.path, p)) return "locked";
        const head = (await hydrateResourceHeads(p, c.kind, [c.path])).get(c.path);
        if (!valid() || !head || head.deleted !== c.deleted || head.exists === c.deleted) return "locked";
        if (c.deleted ? !isTombstoneRevision(head.revision) : !isLiveRevision(head.revision)) return "locked";
        if (!revision && !c.deleted && head.lastTime && head.mtime) {
          revision = await computeRevisionAsync(head.lastTime, head.mtime, c.remote);
        }
        if (revision !== head.revision || !valid()) return "locked";
      }
      if (c.kind === "note") {
        const data = (displayed as ConflictData | undefined) ?? await loadConflictData(p, c.path);
        if (!data || !valid() || data.localUnreadable || data.oldPath !== c.oldPath ||
            (!displayed && (data.remoteUnavailable || !!data.remoteDeleted !== c.deleted || data.serverContent !== c.remote ||
              (data.serverRevision && data.serverRevision !== revision) ||
              (data.localContent !== c.local && (c.remove || data.localContent !== c.content))))) return "locked";
        result = await resolveConflictWithContent(p, { ...data, serverRevision: revision }, c.content,
          { intent: c.remove ? "remote" : "merged", acceptRemoteDelete: c.remove, onResolved: accepted, current: valid });
      } else {
        const record = (displayed as ConfigConflictRecord | undefined) ?? p.configConflictManager.getLoaded(c.path);
        if (!record || !valid() || p.configConflictManager.wasMissing(record) !== c.missing || record.remoteDeleted !== c.deleted || record.remoteContent !== c.remote ||
            (record.remoteRevision && record.remoteRevision !== revision) ||
            (record.localContent !== c.local && (c.remove || record.localContent !== c.content))) return "locked";
        result = await p.configConflictManager.resolve(c.path, c.content, c.remove ? "acceptRemoteDelete" : "content", record, accepted, revision);
      }
    }
    if (result === "sent" && valid()) {
      this.watch(entry);
      entry.status = "sending";
      this.version++;
    }
    return result;
  }
}
