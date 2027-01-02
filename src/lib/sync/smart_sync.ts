import { TFile, TFolder, normalizePath, type TAbstractFile } from "obsidian";
import type FastSync from "../../main";
import { isCloudPreviewOnly, COMPLETE_SAMPLE_LIMIT, attachmentVersionHash, hashArrayBuffer, dumpError, hashContent, hashContentAsync, hashFileWithSize, isFolderSyncPathExcluded, isPathExcluded, isLargeBinarySyncRisk } from "../utils/helpers";
import { isPendingRenameConflictSource } from "./operator_note";

const MAX_DIRTY = 4096;
const AUDIT_MS = 5 * 60_000;
const STARTUP_QUIET_MS = 30_000;
const REPAIR_RESUME_MS = 20_000;
const FRAME_DELAY_LIMIT_MS = 36;
const STATE_SCHEMA = 2;
type Head = { epoch: string; seq: number };
type Kind = "note" | "file" | "folder" | "setting";
type Replay = Partial<Record<Kind, number>>;
type FinishOutcome = boolean | { vault: boolean; config: boolean };
type Round = {
  vaultRetries: Map<string, number>;
  configRetries: Map<string, number>;
  vaultRetryAdded: boolean;
  configRetryAdded: boolean;
  missingRetries: string[];
  rewind?: Replay;
  live?: Map<string, number>;
  overlap?: Replay;
  configs?: Map<string, number>;
  configInventory?: boolean;
  context: string;
  vaultGeneration: number;
  configGeneration: number;
  scope: string;
  indexed: boolean;
  paths: Map<string, number>;
  head?: Head;
  headKinds?: Set<Kind>;
  headKindsKnown: boolean;
  headKindsComplete: boolean;
  completeScope: boolean;
  configComplete: boolean;
  structuralPaths: Map<string, number>;
  structuralOverflow: boolean;
  deferredRenameSources: Set<string>;
};

// One owner for transfer retries. No timers, disk access, or authority over
// scan generations. Retry versions are scoped to this queue and never serve
// as inventory versions or proof that a remote write has committed.
class TransferRecovery {
  private version = 0;
  readonly held = new Set<string>();
  readonly configRetries = new Set<string>();
  readonly retries = new Map<string, number>();
  readonly budgets = new Map<string, { attempts: number; next: number }>();
  readonly delayed = new Map<string, { at: number; config: boolean }>();
  rateLimitUntil = 0;
  readonly announced = new Set<string>();

  key(path: string) {
    return this.retries.size >= MAX_DIRTY && !this.retries.has(path) ? "" : path;
  }

  hold(path: string) {
    if (this.held.has(path)) return false;
    this.held.add(path);
    return true;
  }

  resume(path: string) {
    this.held.delete(path);
    this.budgets.delete(path);
    this.announced.delete(path);
  }

  announce(path: string) {
    if (this.budgets.get(path)?.attempts !== 6 || this.announced.has(path)) return false;
    this.announced.add(path);
    return true;
  }

  limit(delayMs: number) {
    this.rateLimitUntil = Math.max(this.rateLimitUntil, Date.now() + Math.min(900000, delayMs));
  }

  restore(state: Record<string, unknown>) {
    if (Array.isArray(state.held)) for (const path of state.held) if (typeof path === "string") this.hold(path);
    if (Array.isArray(state.downloads)) {
      for (const path of state.downloads) if (typeof path === "string") this.retries.set(path, ++this.version);
    }
    if (Array.isArray(state.configRetries)) {
      for (const path of state.configRetries) if (typeof path === "string") this.configRetries.add(path);
    }
    if (Array.isArray(state.retries)) {
      for (const path of state.retries) if (typeof path === "string") this.retries.set(path, ++this.version);
      // Migrate old shared budgets without applying them to future failures.
      const budgetsObj = state.budgets && typeof state.budgets === "object" && !Array.isArray(state.budgets)
        ? state.budgets as Record<string, unknown>
        : undefined;
      for (const path of this.retries.keys()) {
        const entryRaw = budgetsObj && Object.prototype.hasOwnProperty.call(budgetsObj, path)
          ? budgetsObj[path] : undefined;
        const entry = entryRaw && typeof entryRaw === "object" && !Array.isArray(entryRaw)
          ? entryRaw as Record<string, unknown>
          : undefined;
        const count = entry?.attempts ?? state.attempts;
        this.budgets.set(path, {
          attempts: typeof count === "number" && Number.isSafeInteger(count) ? Math.max(0, Math.min(6, count)) : 0,
          next: Math.min(Date.now() + 900000, Number(entry?.next ?? state.nextAttempt) || 0),
        });
      }
    }
    if (Array.isArray(state.delayed)) {
      for (const rawItem of state.delayed) {
        if (rawItem && typeof rawItem === "object" && !Array.isArray(rawItem)) {
          const item = rawItem as Record<string, unknown>;
          if (typeof item.path === "string" && typeof item.at === "number" && Number.isFinite(item.at)) {
            this.delayed.set(item.path, { at: item.at, config: !!item.config });
          }
        }
      }
    }
    if (typeof state.rateLimitUntil === "number" && Number.isFinite(state.rateLimitUntil)) {
      this.rateLimitUntil = Math.max(0, state.rateLimitUntil);
    }
  }

  snapshot() {
    return {
      held: [...this.held], configRetries: [...this.configRetries], retries: [...this.retries.keys()], budgets: Object.fromEntries(this.budgets),
      delayed: [...this.delayed].map(([path, item]) => ({ path, at: item.at, config: item.config })),
      rateLimitUntil: this.rateLimitUntil
    };
  }

  enqueue(key: string, path: string, config: boolean, errorCode: number | undefined, immediate: boolean) {
    if (errorCode === 303) {
      const previous = this.budgets.get(key);
      const attempts = Math.min(5, (previous?.attempts ?? 0) + 1);
      const base = Math.min(900000, 30000 * 2 ** Math.max(0, attempts - 1));
      let hash = 0;
      for (const ch of path) hash = ((hash * 31) + ch.charCodeAt(0)) >>> 0;
      const at = Date.now() + Math.min(900000, base + (hash % 3000));
      this.budgets.set(key, { attempts, next: at });
      this.retries.delete(key);
      this.configRetries.delete(key);
      this.delayed.set(path, { at, config });
      return;
    }
    const budget = this.budgets.get(key);
    if (!budget) this.budgets.set(key, { attempts: 0, next: Date.now() + (immediate ? 0 : 30000) });
    else if (immediate && budget.attempts === 0) budget.next = Date.now();
    this.retries.set(key, ++this.version);
    if (config) this.configRetries.add(key);
  }

  beginAttempt(path: string) {
    const budget = this.budgets.get(path);
    if (budget && (budget.attempts >= 6 || budget.next > Date.now())) return false;
    const attempts = (budget?.attempts ?? 0) + 1;
    this.budgets.set(path, { attempts, next: Date.now() + Math.min(900000, 30000 * 2 ** attempts) });
    return true;
  }

  settle(path: string, version: number) {
    if (this.retries.get(path) !== version) return;
    this.budgets.delete(path);
    this.announced.delete(path);
    this.retries.delete(path);
    this.configRetries.delete(path);
  }

  reset(path: string) {
    let touched = false;
    for (const entries of [this.budgets, this.delayed, this.announced, this.retries, this.configRetries, this.held]) {
      if (entries.delete(path)) touched = true;
    }
    return touched;
  }

  promoteDelayed(held: (path: string) => boolean): boolean {
    if (!this.delayed.size) return false;
    const now = Date.now();
    let promoted = false;
    for (const [path, item] of Array.from(this.delayed)) {
      if (item.at > now || (!item.config && held(path))) continue;
      this.delayed.delete(path);
      const key = this.key(path);
      this.retries.set(key, ++this.version);
      if (item.config) this.configRetries.add(key);
      promoted = true;
    }
    return promoted;
  }
}

// Rotating background verification may request a re-read. It must never
// upload, infer deletion, or change an operation's completion state.
class ContentAudit {
  contentOffset = 0;
  contentCheckedAt = 0;
  private contentPaths?: string[];

  async verify(p: FastSync, current: () => boolean, pause: () => Promise<boolean>,
    skip: (path: string) => boolean, save: () => void, changed: (path: string) => void) {
    const s = p.settings;
    if (!s.syncEnabled ||
        (this.contentCheckedAt && Date.now() - this.contentCheckedAt < 6 * 3600000)) return;
    const paths = this.contentPaths ??= p.fileHashManager.getAllPaths();
    const startOffset = this.contentOffset;
    const startCheckedAt = this.contentCheckedAt;
    const saveProgress = () => {
      if (this.contentOffset !== startOffset) save();
    };
    let bytes = 0;
    for (let i = 0; i < 8 && this.contentOffset < paths.length && bytes < 2097152; i++) {
      if (!current()) { saveProgress(); return; }
      const path = paths[this.contentOffset];
      const file = p.app.vault.getFileByPath(path);
      const base = p.fileHashManager.getPathHash(path);
      const note = path.toLowerCase().endsWith(".md");
      if (!file || !base || skip(path) ||
          p.syncState.conflictedPaths.has(path) || isPendingRenameConflictSource?.(p, path) || isPathExcluded(path, p) || (note ? file.stat.size > s.noteSyncLimit * 1048576 :
          (s.cloudPreviewEnabled && isCloudPreviewOnly(file.path, p)) || isLargeBinarySyncRisk(file.stat.size, p))) {
        this.contentOffset++;
        continue;
      }
      const {size, mtime} = file.stat;
      bytes += size;
      let hash: string;
      try {
        if (note) hash = await hashContentAsync(await p.app.vault.read(file));
        else if (size > COMPLETE_SAMPLE_LIMIT) {
          const bytes = await p.app.vault.readBinary(file);
          hash = await attachmentVersionHash(p, path, bytes, await hashArrayBuffer(bytes, base));
        } else hash = (await hashFileWithSize(p.app, path, base)).hash;
      } catch {
        if (!current()) { saveProgress(); return; }
        // Let the ordinary per-file retry path diagnose persistent read errors.
        hash = "";
      }
      if (!current()) { saveProgress(); return; }
      this.contentOffset++;
      if (file === p.app.vault.getFileByPath(path) && file.stat.mtime === mtime && file.stat.size === size &&
          base === p.fileHashManager.getPathHash(path) && hash !== base) {
        changed(path);
        return;
      }
      if (await pause()) return;
    }
    let completed = false;
    if (this.contentOffset >= paths.length) {
      this.contentOffset = 0;
      this.contentPaths = undefined;
      this.contentCheckedAt = Date.now();
      completed = true;
    }
    if (this.contentOffset !== startOffset || this.contentCheckedAt !== startCheckedAt || completed) save();
  }
}

// A path is a hint to read local state, never a delete instruction or proof of delivery.
export class SmartSync {
  private plugin: FastSync;
  private scope = "";
  private paths = new Map<string, number>();
  private structuralPaths = new Map<string, number>();
  private structuralOverflow = false;
  private vaultGeneration = 0;
  private configGeneration = 0;
  private configPaths = new Map<string, number>();
  private configVerifiedAt?: number;
  private idleProbe = false;
  private version = 0;
  private trusted = false;
  private started = false;
  private startedAt?: number;
  private round?: Round;
  private timer?: number;
  private lastEdit = Date.now();
  private editingUntil = 0;
  private interrupted = new Set<string>();
  // Cursor is a scheduling hint only. Never use it to infer a deletion.
  private auditOffset = 0;
  private auditPhase: "files" | "tracked" | "folders" = "files";
  private configOffset = 0;
  private audit = new ContentAudit();
  private checking = false;
  private auditFound = false;

  hasConfigBaseline() {
    return this.canResumeConfig();
  }
  private baseline?: string;
  private configBaseline = false;
  private configPolicy?: string;
  private auditDue = false;
  private configsDue = false;
  private nextRepair = 0;
  private recovery = new TransferRecovery();
  private replayAfterRepair = false;

  // Keep the affected cursor behind. A page may complete transport while
  // its local target remains untouched until we have recovered a baseline.
  holdRepair(path: string) {
    if (!this.plugin.settings.syncEnabled || this.plugin.syncState.direction ||
        !this.plugin.fileHashManager?.awaitingRepair?.(path) || isPathExcluded(path, this.plugin)) return false;
    this.ensureScope();
    if (this.recovery.hold(path)) {
      if (this.timer === undefined) this.timer = window.setTimeout(() => this.save(), 300);
    }
    return true;
  }

  heldDomain(kind: "note" | "file") {
    for (const path of this.recovery.held) if (path.toLowerCase().endsWith(".md") === (kind === "note")) return true;
    return false;
  }

  private isPathHeldForRepair(path: string): boolean {
    if (!path) return false;
    return this.recovery.held.has(path) || (!this.recovery.configRetries.has(path) && !!this.plugin.fileHashManager?.awaitingRepair?.(path));
  }

  private resumeRepaired(): boolean {
    let resumed = false;
    for (const path of Array.from(this.recovery.held)) {
      if (this.plugin.fileHashManager?.awaitingRepair?.(path)) continue;
      this.recovery.resume(path);
      this.replayAfterRepair = true;
      if (this.plugin.app.vault.getFileByPath(path)) this.paths.set(path, ++this.version);
      resumed = true;
    }
    return resumed;
  }

  private lastChecked = 0;
  private checked = 0;
  private configFailures = 0;

  // A previously completed inventory authorizes a partial *request*, never
  // a deletion. A change of scope or filtering rules needs a new baseline.
  private policy() {
    const s = this.plugin.settings;
    return hashContent(JSON.stringify([s.syncEnabled, s.configSyncEnabled, s.syncExcludeFolders,
      s.syncExcludeExtensions, s.syncExcludeWhitelist, s.configSyncOtherDirs, s.cloudPreviewEnabled, s.cloudPreviewTypeRestricted, s.pdfSyncEnabled,
      s.offlineDeleteSyncEnabled, s.readonlySyncEnabled, s.binarySyncLimitEnabled, s.attachmentSyncLimit,
      s.noteSyncLimit, s.syncListMode ?? "blacklist", this.plugin.app.vault.configDir]));
  }

  private canResumeBase() {
    const p = this.plugin, s = p.settings;
    return !!(this.scope === this.scopeKey() && s.smartSync && s.backgroundAudit && !s.manualSyncEnabled &&
      p.localStorageManager?.getMetadata("isInitSync") === true);
  }

  private canResume() {
    return !!(this.baseline && this.baseline === this.policy() && this.canResumeBase());
  }

  private canResumeConfig() {
    return !!(this.configBaseline && this.configPolicy === this.policy() && this.canResumeBase());
  }

  protectLocal() {
    return !this.plugin.syncState.direction && (this.auditDue || this.configsDue ||
      this.round?.indexed || this.canResume() || this.canResumeConfig() || this.plugin.fileHashManager?.repairCount?.() > 0);
  }

  auditStatus() {
    return {running: this.checking, checked: this.checked, lastChecked: this.lastChecked,
      pending: this.auditDue || this.configsDue, repairs: this.plugin.fileHashManager?.repairCount?.() ?? 0};
  }
  private lastAudit = Date.now();
  private auditing = false;
  private observed?: Head;
  private rewind?: Replay;
  private inventory = false;
  private lastProbeRepair?: Head;
  private applied?: Head;
  private observedKinds?: { epoch: string; seq: number; from: number; kinds: Set<Kind>; known: boolean; complete: boolean };
  private configDeferred = false;
  private idleKick: number | null = null;
  private catchUpTimer?: number;
  private pageFailures = 0;
  private checkRemote?: () => void;
  private reconcile: (full: boolean) => void;

  constructor(plugin: FastSync, reconcile: (full: boolean) => void) {
    this.plugin = plugin;
    this.reconcile = reconcile;
  }

  private scopeKey() {
    const s = this.plugin.settings;
    return "fns-smart-v1-" + hashContent(JSON.stringify([s.api, s.apiToken, s.vault]));
  }

  private ensureScope() {
    const key = this.scopeKey();
    if (key === this.scope) return;
    this.structuralPaths.clear();
    this.structuralOverflow = false;
    this.mergeRequested = false;
    this.invalidate();
    this.paths.clear();
    this.configPaths.clear();
    this.recovery = new TransferRecovery();
    this.lastProbeRepair = undefined;
    this.inventory = false;
    this.rewind = undefined;
    this.applied = this.observed = undefined;
    this.observedKinds = undefined;
    this.configDeferred = false;
    this.scope = key;
    this.audit = new ContentAudit();
    this.auditFound = false;
    this.configOffset = this.checked = this.nextRepair = this.lastChecked = this.configFailures = 0;
    this.lastAudit = Date.now();
    this.configsDue = this.auditDue = false;
    this.interrupted.clear();
    this.replayAfterRepair = false;
    this.auditOffset = 0;
    this.auditPhase = "files";
    this.plugin.configManager?.clearAuditSnapshot?.();
    this.plugin.fileHashManager?.clearRepairCache?.();
    try {
      const saved: unknown = this.plugin.app.loadLocalStorage(key);
      const parsed: unknown = typeof saved === "string" ? JSON.parse(saved) : null;
      // Old/unversioned state may contain stale retries/dirty flags from older builds.
      // Discard it so the first round does a clean inventory instead of inheriting it.
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const state = parsed as Record<string, unknown>;
      if (state.schema !== STATE_SCHEMA) return;
      const abnormal = !!(state.running || state.interrupted);
      this.replayAfterRepair = state.replayAfterRepair === true;
      const policy = this.policy();
      const validPaths = Array.isArray(state.paths) && state.paths.length <= MAX_DIRTY &&
        state.paths.every((x: unknown): x is string => typeof x === "string");
      const validConfigs = Array.isArray(state.configs) && state.configs.length <= MAX_DIRTY &&
        state.configs.every((x: unknown): x is string => typeof x === "string");
      if (typeof state.baseline === "string" && state.baseline === policy && validPaths) {
        this.baseline = state.baseline;
      }
      const savedConfigPolicy = typeof state.configPolicy === "string"
        ? state.configPolicy
        : state.configBaseline === true && typeof state.baseline === "string" ? state.baseline : undefined;
      if (state.configBaseline === true && savedConfigPolicy === policy && validConfigs) {
        this.configBaseline = true;
        this.configPolicy = savedConfigPolicy;
      }
      if (this.baseline) {
        if (typeof state.contentOffset === "number" && Number.isSafeInteger(state.contentOffset) && state.contentOffset > 0) this.audit.contentOffset = state.contentOffset;
        if (typeof state.contentCheckedAt === "number" && Number.isFinite(state.contentCheckedAt)) this.audit.contentCheckedAt = Math.min(state.contentCheckedAt, Date.now());
      }
      if (typeof state.configOffset === "number" && Number.isSafeInteger(state.configOffset) && state.configOffset > 0) this.configOffset = state.configOffset;
      if (typeof state.lastChecked === "number" && Number.isFinite(state.lastChecked)) this.lastChecked = state.lastChecked;
      if (!abnormal) {
        if (typeof state.lastAudit === "number" && Number.isFinite(state.lastAudit)) this.lastAudit = Math.min(state.lastAudit, Date.now());
        if (this.configBaseline) {
          this.configVerifiedAt = typeof state.configVerifiedAt === "number" && Number.isFinite(state.configVerifiedAt)
            ? Math.min(state.configVerifiedAt, Date.now())
            : this.lastAudit;
        }
      }
      if (Array.isArray(state.paths) && state.paths.length <= MAX_DIRTY) {
        for (const path of state.paths) if (typeof path === "string") this.paths.set(path, ++this.version);
      }
      this.mergeRequested = state.mergeRequested === true && this.paths.size > 0;
      if (state.structuralOverflow === true) this.structuralOverflow = true;
      if (Array.isArray(state.structuralPaths)) {
        if (state.structuralPaths.length > MAX_DIRTY || !state.structuralPaths.every((x: unknown): x is string => typeof x === "string")) {
          this.structuralOverflow = true;
        } else {
          for (const path of state.structuralPaths) this.structuralPaths.set(path, ++this.version);
        }
      }
      if (abnormal) {
        for (const path of this.paths.keys()) this.interrupted.add(path);
        this.lastAudit = 0;
        this.auditDue = true;
        if (this.configBaseline) this.configsDue = true;
      }
      if (typeof state.offset === "number" && Number.isSafeInteger(state.offset) && state.offset > 0) {
        this.auditOffset = state.offset;
        this.auditPhase = state.phase === "folders" ? "folders" : state.phase === "tracked" ? "tracked" : "files";
      }
      if (this.auditOffset > 0 || this.auditPhase !== "files") this.auditDue = true;
      if (this.configOffset > 0 && this.configBaseline) this.configsDue = true;
      if (Array.isArray(state.configs) && state.configs.length <= MAX_DIRTY) {
        for (const path of state.configs) if (typeof path === "string") this.configPaths.set(path, ++this.version);
      }
      if (validHead(state.head)) this.applied = state.head;
      this.recovery.restore(state);
    } catch (e) { dumpError("Smart sync: cold inventory required", e); }
  }

  private save() {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.scope || this.scope !== this.scopeKey()) return;
    try {
      this.plugin.app.saveLocalStorage(this.scope, JSON.stringify({
        replayAfterRepair: this.replayAfterRepair,
        schema: STATE_SCHEMA, baseline: this.baseline, configBaseline: this.configBaseline, configPolicy: this.configPolicy,
        contentOffset: this.audit.contentOffset, contentCheckedAt: this.audit.contentCheckedAt,
        configOffset: this.configOffset, lastChecked: this.lastChecked,
        lastAudit: this.lastAudit, configVerifiedAt: this.configVerifiedAt,
        mergeRequested: this.mergeRequested, running: this.started, interrupted: this.interrupted.size > 0,
        offset: this.auditOffset, phase: this.auditPhase,
        paths: [...this.paths.keys()], configs: [...this.configPaths.keys()], head: this.applied,
        structuralPaths: [...this.structuralPaths.keys()], structuralOverflow: this.structuralOverflow,
        downloads: this.plugin.syncState.direction || this.plugin.websocket?.oneWayPending ? [] :
          Array.from(this.plugin.fileDownloadSessions.values(), session => session.path),
        ...this.recovery.snapshot() }));
    } catch (e) {
      this.invalidate();
      dumpError("Smart sync: index storage unavailable, using inventory", e);
    }
  }

  // Persist only the need for reconciliation. Replaying old bytes or deletes
  // after a rename, a conflict, or a change of server would be unsafe.
  checkpointDownloads() {
    if (this.plugin.syncState.direction || this.plugin.websocket?.oneWayPending || this.scope !== this.scopeKey()) return;
    this.ensureScope();
    this.save();
  }

  private enabledRetries() {
    const s = this.plugin.settings;
    return new Map([...this.recovery.retries].filter(([path]) =>
      this.recovery.configRetries.has(path) ? s.configSyncEnabled : s.syncEnabled));
  }

  retryTransfer(path: string, config = false, errorCode?: number, immediate = false) {
    const p = this.plugin;
    if (!path || p.syncState.direction || p.websocket?.oneWayPending || (this.scope && this.scope !== this.scopeKey())) return;
    this.ensureScope();
    const key = this.recovery.key(path);
    if (this.round) {
      if (config) this.round.configRetryAdded = true;
      else this.round.vaultRetryAdded = true;
    }
    // A failed transfer is domain-local: never let a config failure invalidate
    // vault inventory (or vice versa), and when a domain can resume, avoid bumping
    // its generation so completed unrelated paths still settle in finish().
    const interrupt = () => {
      if (config) {
        if (!key || !this.canResumeConfig()) this.invalidateConfig();
      } else {
        if (!key || !this.canResume()) this.invalidateVault();
        else this.trusted = false;
      }
    };
    this.recovery.enqueue(key, path, config, errorCode, immediate);
    interrupt();
    if (errorCode === 303) { this.save(); return; }
    if (this.recovery.retries.size === 1 || !this.started) this.save();
    else if (this.timer === undefined) this.timer = window.setTimeout(() => this.save(), 300);
    if (immediate && this.started && !this.round && this.idleKick === null) {
      this.idleKick = window.setTimeout(() => {
        this.idleKick = null;
        void this.idle();
      }, 0);
    }
  }

  /** Apply a global cooldown for an error such as HTTP 303 without a path. */
  noteRateLimit(delayMs = 30000) {
    this.ensureScope();
    this.recovery.limit(delayMs);
    this.invalidate();
    this.save();
  }

  private promoteDelayed() {
    const promoted = this.recovery.promoteDelayed(path => this.isPathHeldForRepair(path));
    if (promoted) this.save();
    return promoted;
  }

  interruptedUnder(folder: string) {
    for (const path of this.interrupted) {
      if (path === folder || path.startsWith(folder + "/")) return true;
    }
    return false;
  }

  interruptedPath(path: string) {
    return this.interrupted.has(path);
  }

  recovering(path: string) {
    return this.recovery.retries.has("") || this.recovery.retries.has(path);
  }

  pausedTransfers() {
    return [...this.enabledRetries().keys()].filter(path =>
      !this.isPathHeldForRepair(path) && this.recovery.announce(path));
  }

  /** 清除单个文件的重试退避/暂停/隔离计数，供单文件手动重试立即执行。 */
  recheckRepair() { this.nextRepair = 0; }

  resetPathRetry(path: string) {
    if (!path) return;
    this.ensureScope();
    if (this.recovery.reset(path)) this.save();
  }

  watchCursor() {
    this.ensureScope();
    return { replay: true, epoch: this.applied?.epoch ?? "", after: this.applied?.seq ?? 0 };
  }

  // A live rename can arrive after SyncEnd but before an older inventory
  // page. Fence both names for this round, without retaining the payload.
  liveChange(kind: Kind, path: string, oldPath: unknown, stamp: unknown) {
    const r = this.round;
    if (!r?.completeScope || r.context !== this.plugin.syncState.activeSyncContext ||
        r.scope !== this.scope || this.plugin.syncState.direction || kind === "setting") return;
    const time = typeof stamp === "number" && Number.isSafeInteger(stamp) && stamp > 0 ? stamp : 0;
    const overlap = r.overlap ??= {};
    overlap[kind] = Math.min(overlap[kind] ?? Infinity, Math.max(0, time - 1));
    if (!time) return;
    const live = r.live ??= new Map<string, number>();
    for (const name of [path, oldPath]) {
      if (typeof name !== "string" || !name || live.size >= MAX_DIRTY) continue;
      const key = kind + ":" + normalizePath(name);
      live.set(key, Math.max(time, live.get(key) ?? 0));
    }
  }

  stalePage(context: string, kind: Kind, path: string, stamp: unknown) {
    const r = this.round;
    return !!r?.live && r.context === context && typeof stamp === "number" && stamp > 0 &&
      (r.live.get(kind + ":" + normalizePath(path)) ?? 0) > stamp;
  }

  // Do not advance past a concurrent delivery until the next scan verifies
  // it. A crash before the follow-up must also leave a safe checkpoint.
  checkpoint(context: string, kind: Kind, end: number) {
    const floor = this.round?.context === context ? this.round.overlap?.[kind] : undefined;
    return floor === undefined ? end : Math.min(end, floor);
  }

  // A note moved while the server was filling a page. The server rejects
  // that incomplete inventory (439); retry from the last committed cursor.
  retryIncompletePage(context: string) {
    const r = this.round;
    if (!r?.completeScope || r.context !== context || this.plugin.manualLogRound ||
        this.pageFailures >= 3) return;
    this.scheduleCatchUp(750 * 2 ** this.pageFailures++);
  }

  scheduleCatchUp(delay = 750) {
    const p = this.plugin;
    if (this.catchUpTimer !== undefined || p.settings.manualSyncEnabled || !p.settings.syncEnabled) return;
    const socket = p.websocket.ws, scope = this.scopeKey();
    const check = () => {
      this.catchUpTimer = undefined;
      if (!this.started || p.unloaded || scope !== this.scopeKey() || socket !== p.websocket.ws ||
          !p.websocket.isAuth || !p.settings.syncEnabled || p.settings.manualSyncEnabled ||
          p.websocket.oneWayPending || p.syncState.direction) return;
      if (p.isSyncing || p.syncState.hasLiveNoteMove?.() || p.pendingFileRenames?.length ||
          p.fileDownloadSessions.size || p.syncState.pendingFileSendSnapshots.size ||
          p.syncState.pendingNoteSendSnapshots?.size || Date.now() < this.recovery.rateLimitUntil) {
        this.catchUpTimer = window.setTimeout(check, 1000);
        return;
      }
      this.reconcile(false);
    };
    this.catchUpTimer = window.setTimeout(check, delay);
  }

  cursor(context: string, kind: Kind, value: number) {
    const floor = this.round?.context === context ? this.round.rewind?.[kind] : undefined;
    return floor === undefined ? value : Math.min(value, floor);
  }

  /**
   * Scoped vault invalidation: forces the next vault round onto a verified full
   * inventory without disturbing unrelated `.obsidian` config baseline state.
   */
  invalidateVault() {
    this.audit = new ContentAudit();
    this.structuralOverflow = true;
    this.trusted = false;
    this.vaultGeneration++;
  }

  private invalidateConfig() {
    this.configBaseline = false;
    this.configPolicy = undefined;
    this.configsDue = false;
    this.configVerifiedAt = undefined;
    this.configOffset = 0;
    this.plugin.configManager?.clearAuditSnapshot?.();
    this.configGeneration++;
  }

  invalidate() {
    this.invalidateBaselines();
  }

  private invalidateBaselines() {
    this.audit = new ContentAudit();
    this.baseline = undefined;
    this.auditDue = false;
    this.trusted = false;
    this.vaultGeneration++;
    this.invalidateConfig();
  }

  invalidateIfPolicyChanged() {
    if (!this.scope) return;
    if (this.scope !== this.scopeKey()) {
      this.invalidate();
      return;
    }
    const policy = this.policy();
    if (this.baseline && this.baseline !== policy) this.invalidateVault();
    if (this.configPolicy && this.configPolicy !== policy) this.invalidateConfig();
  }

  private normalize(path: string) {
    if (!path) return "";
    return typeof normalizePath === "function" ? normalizePath(path) : path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  }

  private isStructuralExcluded(path: string, isFolder: boolean) {
    if (!path || path === "/") return true;
    if (isFolder) {
      return typeof isFolderSyncPathExcluded === "function" ? isFolderSyncPathExcluded(path, this.plugin) : false;
    }
    return isPathExcluded(path, this.plugin);
  }

  private hasPendingStructural() {
    return this.structuralOverflow || this.structuralPaths.size > 0;
  }

  // A path can disappear locally while its folder rename is delayed, offline or awaiting an ACK.
  // Check exact ancestors, not string prefixes (e.g. "docs" must not match "docs-old").
  hasStructuralChange(path: string): boolean {
    if (this.structuralOverflow) return true;
    if (!this.structuralPaths.size) return false;
    for (let key = path; key; key = key.substring(0, key.lastIndexOf("/"))) {
      if (this.structuralPaths.has(key)) return true;
    }
    return false;
  }

  private scheduleSave() {
    if (this.timer === undefined) this.timer = window.setTimeout(() => this.save(), 300);
  }

  private noteStructural(...rawPaths: Array<string | undefined>) {
    let touched = false;
    for (const raw of rawPaths) {
      if (!raw) continue;
      const path = this.normalize(raw);
      if (!path || path === "/") continue;
      if (this.structuralPaths.size >= MAX_DIRTY && !this.structuralPaths.has(path)) {
        this.structuralOverflow = true;
      } else {
        this.structuralPaths.set(path, ++this.version);
      }
      touched = true;
    }
    if (touched) {
      this.vaultGeneration++;
      this.scheduleSave();
    }
  }

  ackStructural(...rawPaths: Array<string | undefined>) {
    if (this.scope && this.scope !== this.scopeKey()) return;
    this.ensureScope();
    if (!this.structuralPaths.size && !this.interrupted.size) return;
    let changed = false;
    for (const raw of rawPaths) {
      if (!raw) continue;
      const path = this.normalize(raw);
      if (!path) continue;
      if (this.plugin.pendingNoteDeleteAcks?.has(path) || this.plugin.pendingFileDeleteAcks?.has(path)) continue;
      if (this.structuralPaths.delete(path)) changed = true;
      if (this.interrupted.delete(path)) changed = true;
    }
    if (changed) this.scheduleSave();
  }

  private changed(file: TAbstractFile, structural = false, oldPath?: string) {
    if (!structural && file instanceof TFile &&
        (this.plugin.isIgnoredFile?.(file.path) || isPathExcluded(file.path, this.plugin))) return;
    this.lastEdit = Date.now();
    if (!this.plugin.settings.smartSync) {
      // Even full-inventory mode needs the rename journal to protect selective remote cleanup.
      this.invalidateBaselines();
      if (!oldPath) return;
    }
    this.ensureScope();
    const isFolder = !(file instanceof TFile);
    const path = this.normalize(file.path);
    if (structural || isFolder) {
      const prev = typeof oldPath === "string" && oldPath ? this.normalize(oldPath) : "";
      if (prev) {
        if (this.plugin.lastSyncPathRenamed?.has(path) ||
            (this.plugin.isIgnoredFile?.(path) && this.plugin.isIgnoredFile?.(prev))) {
          // A remote move may retire empty parents without broadcasting a
          // separate folder deletion. Let the server confirm each tombstone.
          const slash = prev.lastIndexOf("/");
          if (slash > 0 && !this.plugin.syncState.direction && !this.plugin.websocket?.oneWayPending) {
            const parent = this.plugin.app.vault.getAbstractFileByPath?.(prev.slice(0, slash));
            if (parent instanceof TFolder && parent.children.length === 0) this.scheduleCatchUp();
          }
          return;
        }
        const trackNew = !!path && !this.isStructuralExcluded(path, isFolder);
        const trackOld = prev !== path && !this.isStructuralExcluded(prev, isFolder);
        if (!trackNew && !trackOld) return;
        if (this.paths.has(prev)) {
          this.paths.delete(prev);
          if (!isFolder && trackNew) {
            if (this.paths.size >= MAX_DIRTY) {
              this.paths.clear();
              this.invalidateVault();
            }
            this.paths.set(path, ++this.version);
          }
        }
        this.noteStructural(trackOld ? prev : undefined, trackNew ? path : undefined);
        return;
      }
      if (this.isStructuralExcluded(path, isFolder)) return;
      if (structural
          ? (this.plugin.lastSyncPathDeleted?.has(path) || this.plugin.lastSyncPathRenamed?.has(path) || this.plugin.isIgnoredFile?.(path))
          : this.plugin.isIgnoredFile?.(path)) {
        return;
      }
      this.paths.delete(path);
      this.noteStructural(path);
      return;
    }
    if (this.paths.size >= MAX_DIRTY) {
      this.paths.clear();
      this.invalidateVault();
    }
    this.paths.set(file.path, ++this.version);
    this.scheduleSave();
  }

  auditConfigChanged(path: string) {
    this.auditFound = true;
    this.configChanged(path);
  }

  configChanged(path: string) {
    if (!this.started || !this.plugin.settings.configSyncEnabled) return;
    this.ensureScope();
    // A config edit deferred by an active/mirror round must still reach a
    // reconciliation if the post-round flush cannot run immediately.
    if (this.plugin.isSyncing || this.plugin.syncState.direction || this.plugin.websocket?.oneWayPending) {
      this.configDeferred = true;
    }
    if (this.configPaths.size >= MAX_DIRTY) {
      this.invalidateConfig();
      this.configPaths.clear();
    }
    this.configPaths.set(path, ++this.version);
    if (this.timer === undefined) this.timer = window.setTimeout(() => this.save(), 300);
  }

  private mergeRequested = false;

  requestMerge(path: string) {
    if (!path || this.plugin.syncState.direction || this.plugin.websocket?.oneWayPending) return;
    this.ensureScope();
    this.paths.set(path, ++this.version);
    // 同步中或刚输入时无法立即合并：登记待办，由 idle() 在空闲后重放，避免远端修改被 lastNoteSyncTime 越过而静默丢失
    this.mergeRequested = true;
    this.save();
    if (!this.round && this.available()) {
      this.mergeRequested = false;
      this.reconcile(false);
    }
  }

  configCandidates(context: string, quick: boolean) {
    const round = this.round;
    if (!round || round.context !== context || !round.configComplete) return null;
    round.configs = new Map(this.configPaths);
    const s = this.plugin.settings;
    const configResume = this.canResumeConfig();
    const configFresh = this.configVerifiedAt !== undefined && Date.now() - this.configVerifiedAt < AUDIT_MS;
    if (configResume || configFresh) for (const path of this.recovery.configRetries) {
      if (path && !round.configs.has(path)) round.configs.set(path, -1);
    }
    for (const path of this.missingStoragePaths()) if (!round.configs.has(path)) round.configs.set(path, -1);
    const virtualPrefix = this.plugin.localStorageManager?.syncPathPrefix;
    for (const path of this.plugin.pendingConfigModifies?.keys?.() ?? []) {
      if (path && (!virtualPrefix || !path.startsWith(virtualPrefix)) && !round.configs.has(path)) {
        round.configs.set(path, -1);
      }
    }
    const indexed = quick && s.smartSync && !s.manualSyncEnabled && this.started &&
      (configResume || configFresh) &&
      !this.plugin.pendingConfigDeleteAcks?.size &&
      (!this.recovery.configRetries.size || ((configResume || configFresh) && !this.recovery.configRetries.has(""))) &&
      round.configs.size <= MAX_DIRTY && !round.rewind?.setting;
    round.configInventory = !indexed;
    return indexed ? [...round.configs.keys()] : null;
  }

  configDirty(context: string, path: string) {
    return this.round?.context === context && !!this.round.configs?.has(path);
  }

  editing() { return Date.now() < this.editingUntil; }

  start() {
    if (this.started) return;
    const p = this.plugin, vault = p.app.vault;
    this.ensureScope();
    p.registerEvent(vault.on("create", f => this.changed(f)));
    p.registerEvent(vault.on("modify", f => this.changed(f)));
    p.registerEvent(vault.on("delete", f => this.changed(f, true)));
    p.registerEvent(vault.on("rename", (f, oldPath) => this.changed(f, true, oldPath)));
    p.registerEvent(p.app.workspace.on("editor-change", () => {
      this.lastEdit = Date.now();
      this.editingUntil = this.lastEdit + 1200;
    }));
    const input = () => {
      this.lastEdit = Date.now();
      this.editingUntil = this.lastEdit + 1200;
    };
    if (typeof activeDocument !== "undefined") {
      p.registerDomEvent?.(activeDocument, "pointerdown", input, {passive:true});
      p.registerDomEvent?.(activeDocument, "wheel", input, {passive:true});
      p.registerDomEvent?.(activeDocument, "keydown", input);
    }
    p.registerInterval(window.setInterval(() => { void this.idle(); }, 30_000));
    this.startedAt = Date.now();
    this.lastEdit = 0;
    this.started = true;
    this.save();
  }

  stop() {
    this.started = false;
    this.startedAt = undefined;
    this.disconnect();
    this.save();
  }

  disconnect() {
    this.pageFailures = 0;
    if (this.catchUpTimer !== undefined) window.clearTimeout(this.catchUpTimer);
    this.catchUpTimer = undefined;
    this.vaultGeneration++;
    this.configGeneration++;
    this.trusted = false;
    if (!this.hasConfigBaseline()) {
      this.configVerifiedAt = undefined;
    }
    this.round = undefined;
    this.checkRemote = undefined;
    this.idleProbe = false;
    this.lastProbeRepair = undefined;
    this.observed = undefined;
    this.inventory = false;
    this.rewind = undefined;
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
    this.rewind = undefined;
    this.inventory = false;
    const packet = head as Head & { inventory?: boolean; changes?: Array<{seq:number; kind:Kind; stamp:number}> };
    const checkpoint = this.applied;
    const kinds = new Set<Kind>();
    let kindsKnown = false;
    let kindsComplete = false;
    if (head.epoch === checkpoint?.epoch && head.seq === checkpoint.seq) {
      // Nothing new since the committed cursor: no pending change kinds.
      kindsKnown = true;
      kindsComplete = true;
    } else if (head.epoch !== checkpoint?.epoch || head.seq !== checkpoint.seq) {
      this.inventory = packet.inventory === true;
      if (packet.changes !== undefined) {
        const floors: Replay = {};
        let n = checkpoint?.seq ?? 0;
        let valid = Array.isArray(packet.changes) && packet.changes.length <= 256;
        if (!valid) this.inventory = true;
        else for (const r of packet.changes) {
          if (!r || !Number.isSafeInteger(r.seq) || r.seq > n + 1 ||
              !["note","file","folder","setting"].includes(r.kind) ||
              !Number.isSafeInteger(r.stamp) || r.stamp <= 1) {
            valid = false;
            this.inventory = true;
            break;
          }
          if (r.seq <= n) continue; // an older probe can overlap a completed round
          n = r.seq;
          kinds.add(r.kind);
          floors[r.kind] = Math.min(floors[r.kind] ?? Infinity, r.stamp - 1);
        }
        if (valid && n !== head.seq) {
          valid = false;
          this.inventory = true;
        }
        kindsKnown = valid;
        kindsComplete = valid && !this.inventory;
        if (!this.inventory) this.rewind = floors;
      }
    }
    this.observedKinds = {
      epoch: head.epoch, seq: head.seq, from: checkpoint?.seq ?? 0,
      kinds, known: kindsKnown, complete: kindsComplete,
    };
    this.observed = { epoch: head.epoch, seq: head.seq };
    if (this.idleProbe) {
      this.idleProbe = false;
      if (!this.auditing && this.available() && !this.recovery.held.size && !this.round) this.repairRemote(this.enabledRetries());
    }
  }

  // 协议级全量条件（冷启动缺基准、服务端序号/epoch 变化）；普通失败重试只走快速轮次。
  requiresFullScan() {
    this.ensureScope();
    const head = this.observed;
    return !!(this.plugin.settings.changeSequence && this.inventory) ||
      !!(this.plugin.settings.changeSequence && head && this.applied &&
      (head.epoch !== this.applied.epoch || head.seq < this.applied.seq));
  }

  // 兼容语义：仍需核对时要求 inventory（含失败重试），供审计/跳过索引使用。
  needsInventory() {
    this.ensureScope();
    return [...this.enabledRetries().keys()].some(path =>
      !this.isPathHeldForRepair(path) && (this.recovery.budgets.get(path)?.attempts ?? 0) < 6) ||
      this.requiresFullScan();
  }

  begin(context: string, quick: boolean, completeScope: boolean, retry: boolean, configComplete: boolean = completeScope) {
    this.ensureScope();
    const p = this.plugin;
    if (this.round) this.invalidate(); // previous scan was cancelled or superseded
    const policy = this.policy();
    if (this.baseline && this.baseline !== policy) this.invalidateVault();
    if (this.configPolicy && this.configPolicy !== policy) this.invalidateConfig();
    if (completeScope && p.settings.syncEnabled) this.resumeRepaired();
    const resume = this.canResume();
    const paths = completeScope && p.settings.syncEnabled ? new Map(this.paths) : new Map<string, number>();
    const candidates: TFile[] = [];
    const missingRetries: string[] = [];
    const vaultRetries = new Map<string, number>();
    const configRetries = new Map<string, number>();
    if (completeScope || configComplete) {
      for (const [path, version] of this.enabledRetries()) {
        if (this.recovery.configRetries.has(path)) {
          if (!configComplete || this.isPathHeldForRepair(path)) continue;
          configRetries.set(path, version);
          continue;
        }
        if (!completeScope) continue;
        if (this.isPathHeldForRepair(path)) {
          if (p.settings.syncEnabled) this.holdRepair(path);
          continue;
        }
        vaultRetries.set(path, version);
      }
    }
    if (p.settings.syncEnabled) {
      if (resume) {
        for (const path of vaultRetries.keys()) {
          if (path && !paths.has(path)) paths.set(path, -1);
        }
      }
      for (const path of p.pendingNoteModifies?.keys?.() ?? []) {
        if (path && !paths.has(path)) paths.set(path, -1);
      }
      for (const path of p.pendingUploadHashes?.keys?.() ?? []) {
        if (path && !paths.has(path)) paths.set(path, -1);
      }
    }
    const deferredRenameSources = new Set<string>();
    for (const path of paths.keys()) {
      if (isPendingRenameConflictSource?.(p, path)) deferredRenameSources.add(path);
    }
    const hasStructural = this.hasPendingStructural();
    let indexed = p.settings.syncEnabled && completeScope && quick && !hasStructural &&
      (!vaultRetries.size || (resume && !vaultRetries.has(""))) &&
      !this.requiresFullScan() && p.settings.smartSync && this.started && (this.trusted || resume) && !retry &&
      paths.size <= MAX_DIRTY &&
      !p.pendingNoteDeleteAcks.size && !p.pendingFileDeleteAcks.size &&
      p.fileHashManager.isReady() && p.folderSnapshotManager.isReady();
    if (indexed) {
      for (const path of paths.keys()) {
        if (p.syncState.conflictedPaths.has(path) || isPendingRenameConflictSource?.(p, path)) continue;
        if (this.isPathHeldForRepair(path)) {
          this.holdRepair(path);
          continue;
        }
        const file = p.app.vault.getFileByPath(path);
        if (file instanceof TFile) {
          candidates.push(file);
          continue;
        }
        const isLocalDirty = this.paths.has(path) || !!p.pendingNoteModifies?.has?.(path) || !!p.pendingUploadHashes?.has?.(path);
        if (resume && vaultRetries.has(path) && !isLocalDirty) {
          missingRetries.push(path);
          continue;
        }
        indexed = false;
        missingRetries.length = 0;
        break;
      }
    }
    this.trusted = false;
    if (vaultRetries.size || configRetries.size) {
      let budgetUpdated = false;
      for (const path of [...vaultRetries.keys(), ...configRetries.keys()]) {
        if (this.isPathHeldForRepair(path)) continue;
        if (this.recovery.beginAttempt(path)) budgetUpdated = true;
      }
      if (budgetUpdated) this.save();
    }
    const head = p.settings.changeSequence && !(quick && this.requiresFullScan()) ? this.observed : undefined;
    const observedKinds = head && this.observedKinds &&
      this.observedKinds.epoch === head.epoch && this.observedKinds.seq === head.seq ? this.observedKinds : undefined;
    const kindsMatch = !!observedKinds && observedKinds.known && observedKinds.from === (this.applied?.seq ?? 0) &&
      (!this.applied || this.applied.epoch === head?.epoch);
    this.round = {
      vaultRetries,
      configRetries,
      vaultRetryAdded: false,
      configRetryAdded: false,
      missingRetries,
      rewind: p.settings.changeSequence ? this.rewind : undefined,
      context,
      scope: this.scope,
      paths,
      vaultGeneration: this.vaultGeneration,
      configGeneration: this.configGeneration,
      indexed,
      head,
      headKinds: kindsMatch ? new Set(observedKinds?.kinds ?? []) : undefined,
      headKindsKnown: kindsMatch,
      headKindsComplete: kindsMatch && observedKinds?.complete === true,
      completeScope,
      configComplete,
      structuralPaths: new Map(this.structuralPaths),
      structuralOverflow: this.structuralOverflow,
      deferredRenameSources,
    };
    return indexed ? candidates : null;
  }

  abortRound(context?: string) {
    if (!this.round) return;
    if (context && this.round.context !== context) return;
    this.round = undefined;
  }

  missingRetries(context: string) {
    return this.round?.context === context ? [...this.round.missingRetries] : [];
  }

  // Dirty paths must bypass mtime/size even on a cold scan.
  dirty(context: string, path: string) {
    return this.round?.context === context && (this.round.paths.has(path) || this.recovering(path));
  }

  finish(context: string, outcome: FinishOutcome) {
    const round = this.round;
    if (!round || round.context !== context) return false;
    this.round = undefined;
    this.ensureScope();
    if (round.scope !== this.scope) return round.indexed;

    const vaultOk = typeof outcome === "boolean" ? outcome : outcome.vault;
    const configOk = typeof outcome === "boolean" ? outcome : outcome.config;
    if (round.completeScope && vaultOk) this.pageFailures = 0;
    if (round.overlap && vaultOk) this.scheduleCatchUp();
    const vaultSettled = vaultOk && round.vaultGeneration === this.vaultGeneration;
    const configSettled = configOk && round.configGeneration === this.configGeneration;
    let shouldSave = false;

    if (configSettled && round.configComplete) {
      if (round.configs) {
        for (const [path, version] of round.configs) {
          if (this.configPaths.get(path) === version) this.configPaths.delete(path);
        }
        if (round.configInventory) {
          this.configVerifiedAt = Date.now();
          this.configBaseline = true;
          this.configPolicy = this.policy();
          this.configsDue = false;
          this.configOffset = 0;
        }
      }
      for (const [path, version] of round.configRetries) {
        if (!this.isPathHeldForRepair(path) &&  !this.plugin.syncState.conflictedPaths.has(path)) {
          this.recovery.settle(path, version);
        }
      }
      if (round.configInventory || (round.configs?.size ?? 0) > 0 || round.configRetries.size > 0) {
        shouldSave = true;
      }
    }

    if (vaultSettled) {
      for (const [path, version] of round.paths) {
        if (!this.isPathHeldForRepair(path) && round.completeScope && this.paths.get(path) === version &&
            !this.plugin.syncState.conflictedPaths.has(path) &&
            !round.deferredRenameSources.has(path) &&
            !isPendingRenameConflictSource?.(this.plugin, path)) {
          this.paths.delete(path);
          if (!this.recovery.retries.has(path) && !this.recovery.delayed.has(path)) this.interrupted.delete(path);
        }
      }
      let clearedStructural = false;
      if (round.completeScope && !round.indexed && this.plugin.settings.syncEnabled) {
        for (const [path, version] of round.structuralPaths) {
          if (!this.isPathHeldForRepair(path) && this.structuralPaths.get(path) === version) {
            this.structuralPaths.delete(path);
            clearedStructural = true;
          }
        }
        if (round.structuralOverflow && this.structuralOverflow) {
          this.structuralOverflow = false;
          clearedStructural = true;
        }
      }
      for (const [path, version] of round.vaultRetries) {
        if (!this.isPathHeldForRepair(path) &&
            !this.plugin.syncState.conflictedPaths.has(path) &&
            !round.deferredRenameSources.has(path) &&
            !isPendingRenameConflictSource?.(this.plugin, path)) {
          this.recovery.settle(path, version);
        }
      }
      const hasUnconflictedPaths = [...this.paths.keys()].some(path =>
        !this.plugin.syncState.conflictedPaths.has(path) && !round.deferredRenameSources.has(path) &&
        !isPendingRenameConflictSource?.(this.plugin, path));
      const hasVaultRetries = [...this.recovery.retries.keys()].some(path =>
        !this.recovery.configRetries.has(path) && !this.plugin.syncState.conflictedPaths.has(path) &&
        !round.deferredRenameSources.has(path) && !isPendingRenameConflictSource?.(this.plugin, path));
      const hasVaultDelayed = [...this.recovery.delayed.values()].some(item => !item.config);
      let auditCleared = false;
      // Only a successful complete inventory covers an overdue local audit.
      // Changes arriving mid-scan, failures and sequence gaps stay actionable.
      if (round.completeScope && !round.indexed && this.plugin.settings.syncEnabled &&
          !this.hasPendingStructural() && !this.interrupted.size && !hasUnconflictedPaths && !hasVaultRetries && !hasVaultDelayed) {
        this.lastAudit = Date.now();
        auditCleared = this.auditDue;
        this.auditDue = false;
        this.auditOffset = 0;
        this.auditPhase = "files";
      }
      const replayed = round.completeScope && this.plugin.settings.syncEnabled && this.replayAfterRepair;
      if (replayed) this.replayAfterRepair = false;
      this.trusted = this.plugin.settings.syncEnabled && round.completeScope && this.started &&
        this.plugin.settings.smartSync && !round.vaultRetryAdded && !this.hasPendingStructural();
      const established = !round.indexed && this.trusted && !this.plugin.settings.manualSyncEnabled && !this.hasPendingStructural();
      if (established) this.baseline = this.policy();
      if (established || clearedStructural || auditCleared || replayed || this.recovery.held.size || round.vaultRetries.size ||
          round.paths.size || this.recovery.delayed.size) {
        shouldSave = true;
      }
    }

    if (round.configComplete && configSettled && !round.configRetryAdded && this.configPaths.size === 0) {
      this.configDeferred = false;
    }

    const vaultEnabled = !!this.plugin.settings.syncEnabled;
    const configEnabled = !!this.plugin.settings.configSyncEnabled;
    const vaultCovered = round.completeScope && vaultSettled && !round.vaultRetryAdded;
    const configCovered = round.configComplete && configSettled && !round.configRetryAdded;
    let canSettleHead = false;
    if (round.head && !this.recovery.held.size && (vaultEnabled || configEnabled)) {
      // A participating domain that failed blocks its head commitment.
      // A non-participating enabled domain only blocks changes of its own kinds,
      // so a completed config-only round can settle a config-only head without
      // skipping unscanned vault changes.
      if (!(vaultEnabled && round.completeScope && !vaultCovered) &&
          !(configEnabled && round.configComplete && !configCovered)) {
        if (round.headKindsKnown && round.headKindsComplete) {
          const kinds = round.headKinds ?? new Set<Kind>();
          const hasVaultKind = kinds.has("note") || kinds.has("file") || kinds.has("folder");
          const hasConfigKind = kinds.has("setting");
          canSettleHead =
            !(vaultEnabled && !round.completeScope && hasVaultKind) &&
            !(configEnabled && !round.configComplete && hasConfigKind);
        } else if (round.headKindsKnown && !round.headKindsComplete) {
          // An inventory-required head needs every enabled domain in this round.
          canSettleHead = (!vaultEnabled || round.completeScope) && (!configEnabled || round.configComplete);
        } else {
          // Unknown change kinds: only a round covering every enabled domain may commit.
          canSettleHead = (!vaultEnabled || round.completeScope) && (!configEnabled || round.configComplete);
        }
      }
    }
    if (canSettleHead && round.head) {
      this.applied = round.head;
      if (this.observed?.epoch === round.head.epoch && this.observed.seq === round.head.seq) {
        this.inventory = false;
        this.rewind = undefined;
        this.observedKinds = {
          epoch: round.head.epoch, seq: round.head.seq, from: round.head.seq,
          kinds: new Set(), known: true, complete: true,
        };
      }
      shouldSave = true;
    }

    if (shouldSave) this.save();
    return round.indexed;
  }

  private available() {
    const p = this.plugin;
    return this.started && !p.unloaded && !p.isSyncing && !p.settings.manualSyncEnabled &&
      (p.settings.syncEnabled || p.settings.configSyncEnabled) && p.fileHashManager?.isReady() && p.websocket?.isRegister && p.websocket.isAuth &&
      !p.websocket.oneWayPending && !p.syncState.direction && !activeDocument.hidden &&
      !p.fileDownloadSessions.size && !p.syncState.pendingFileSendSnapshots.size &&
      !p.syncState.hasLiveNoteMove?.() && !p.pendingNoteRenames?.size && !p.pendingFileRenames?.length &&
      Date.now() >= this.recovery.rateLimitUntil && Date.now() - this.lastEdit > 15_000;
  }

  private repairRemote(pending: Map<string, number>) {
    const head = this.observed;
    if (!head || (head.epoch === this.applied?.epoch && head.seq === this.applied.seq)) return false;
    if (pending.size && this.lastProbeRepair?.epoch === head.epoch && this.lastProbeRepair.seq === head.seq) return false;
    this.lastProbeRepair = head;
    this.reconcile(this.requiresFullScan());
    return true;
  }

  // Rotate through previously confirmed content independently of metadata
  // scans. The cursor is only a hint; no disappearance here authorizes removal.
  private missingStoragePaths() {
    const p = this.plugin;
    const missing: string[] = [];
    if (!p.settings.configSyncEnabled || !p.settings.pdfSyncEnabled || !p.configHashManager?.isReady?.()) return missing;
    const storage = p.localStorageManager;
    for (const key of storage?.getKeys?.() ?? []) {
      const path = storage.keyToPath(key);
      if (p.configHashManager.getPathHash(path) && !p.configConflictManager?.has(path) &&
          !p.pendingConfigDeleteAcks.has(path) && storage.getItemValue(key) === null) missing.push(path);
    }
    return missing;
  }

  private async idle() {
    if (this.auditing || !this.available()) return;
    this.auditing = true;
    try {
      this.ensureScope();
      if (this.promoteDelayed()) {
        this.reconcile(false);
        return;
      }
      const p = this.plugin, s = p.settings;
      const pending = this.enabledRetries();
      if (s.changeSequence && this.checkRemote) { this.idleProbe = true; this.checkRemote(); }
      for (const path of pending.keys()) {
        if (this.isPathHeldForRepair(path)) continue;
        const budget = this.recovery.budgets.get(path);
        if (!budget || (budget.attempts < 6 && Date.now() >= budget.next)) {
          this.lastProbeRepair = this.observed;
          this.reconcile(false);
          return;
        }
      }
      if (s.changeSequence && this.checkRemote && !this.recovery.held.size && this.repairRemote(pending)) return;
      const vaultGen = this.vaultGeneration;
      const configGen = this.configGeneration;
      const vault = p.app.vault;
      const owner = () => this.available() && vaultGen === this.vaultGeneration && configGen === this.configGeneration &&
        s === p.settings && this.scope === this.scopeKey();
      let slice = Date.now(), count = 0;
      const pause = async () => {
        if (this.editing()) {
          if (this.started && vaultGen === this.vaultGeneration && configGen === this.configGeneration) this.save();
          return true;
        }
        const start = Date.now();
        await new Promise<void>(resolve => window.setTimeout(resolve, 16));
        slice = Date.now();
        // A long scheduling delay indicates a busy renderer. Let the next
        // idle tick resume, even when no explicit input event was delivered.
        if (slice - start < FRAME_DELAY_LIMIT_MS && !this.editing() && owner()) return false;
        if (this.started && vaultGen === this.vaultGeneration && configGen === this.configGeneration) this.save();
        return true;
      };
      // Recovery of known damage is still necessary if optional routine
      // verification is disabled. It never runs in manual mode.
      let resumed = false;
      if (s.syncEnabled && p.fileHashManager.repairCount?.() && Date.now() >= this.nextRepair) {
        const pull = await p.fileHashManager.repairPartitions(owner, pause);
        const paused = !!p.fileHashManager.wasRepairPaused?.();
        if (paused || !owner()) {
          this.nextRepair = Date.now() + REPAIR_RESUME_MS;
          if (this.resumeRepaired()) this.save();
          return;
        }
        this.nextRepair = Date.now() + p.fileHashManager.repairDelay();
        resumed = this.resumeRepaired();
        if (pull) {
          if (resumed) this.save();
          this.reconcile(false);
          return;
        }
      }
      if (s.syncEnabled && this.recovery.held.size && !p.fileHashManager.repairCount?.()) {
        resumed = this.resumeRepaired() || resumed;
      }
      const hasBackingOffRetry = [...pending.keys()].some(path => {
        if (this.isPathHeldForRepair(path)) return false;
        const budget = this.recovery.budgets.get(path);
        return !!budget && budget.attempts < 6 && Date.now() < budget.next;
      });
      if (s.syncEnabled && (resumed || (this.replayAfterRepair && !hasBackingOffRetry)) && !this.round) {
        this.save();
        this.reconcile(false);
        return;
      }
      if (!this.round && this.missingStoragePaths().length) {
        this.reconcile(false);
        return;
      }
      if (s.syncEnabled && this.mergeRequested && this.paths.size && !this.round) {
        this.mergeRequested = false;
        this.reconcile(false);
        return;
      }
      if (!s.smartSync || !s.backgroundAudit || this.editing() || !owner()) return;
      if (this.startedAt !== undefined && Date.now() - this.startedAt < STARTUP_QUIET_MS) return;
      if (s.configSyncEnabled && this.configDeferred) {
        if (this.configPaths.size && !this.round) {
          this.configDeferred = false;
          this.reconcile(false);
          return;
        }
        if (!this.configPaths.size) this.configDeferred = false;
      }
      if (this.auditFound) {
        this.auditFound = false;
        if (this.paths.size || this.configPaths.size) { this.reconcile(false); return; }
      }
      const current = () => owner() && !this.editing() && s.backgroundAudit && s.smartSync;
      const due = () => count > 0 && (count % 100 === 0 || Date.now() - slice >= 3);
      const interval = this.canResume() && !this.hasPendingStructural() ? 6 * 60 * 60_000 : AUDIT_MS;
      if (s.syncEnabled && (this.auditDue || Date.now() - this.lastAudit >= interval)) {
        this.checking = this.auditDue = true;
        const changed: string[] = [];
        let structural = false;
        const files = this.auditPhase === "files" ? vault.getAllLoadedFiles() : [];
        if (this.auditPhase === "files" && this.auditOffset > files.length) this.auditOffset = 0;
        if (!this.auditOffset && this.auditPhase === "files") this.checked = 0;
        while (this.auditPhase === "files" && this.auditOffset < files.length) {
          if (due() && (await pause() || !current())) return;
          count++; this.checked++;
          const file = files[this.auditOffset++];
          if (typeof TFolder !== "undefined" && file instanceof TFolder && file.path !== "/" &&
              p.folderSnapshotManager?.getMtime?.(file.path) === null && !isFolderSyncPathExcluded(file.path, p)) {
            structural = true; break;
          }
          if (!(file instanceof TFile) || pending.has(file.path) || p.syncState.conflictedPaths.has(file.path) || isPendingRenameConflictSource?.(p, file.path) ||
              p.fileHashManager.awaitingRepair?.(file.path) || isPathExcluded(file.path, p)) continue;
          const note = file.extension.toLowerCase() === "md";
          if (note ? file.stat.size > s.noteSyncLimit * 1048576 :
              ((s.cloudPreviewEnabled && isCloudPreviewOnly(file.path, p)) || isLargeBinarySyncRisk(file.stat.size, p))) continue;
          const hash = p.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);
          if (!hash || (!s.readonlySyncEnabled && hash !== p.fileHashManager.getPathHash(file.path))) {
            this.paths.set(file.path, ++this.version);
            this.auditFound = true;
            changed.push(file.path);
            if (changed.length >= 32 || interval === AUDIT_MS) break;
          }
        }
        if (changed.length) {
          if (!current()) return;
          this.auditFound = false;
          this.save();
          if (current()) this.reconcile(false);
          return;
        }
        if (this.auditPhase === "files") { this.auditPhase = "tracked"; this.auditOffset = 0; }
        while (!structural) {
          const folders = this.auditPhase === "folders";
          const tracked = folders ? p.folderSnapshotManager?.getAllPaths?.() ?? [] : p.fileHashManager.getAllPaths();
          if (this.auditOffset > tracked.length) this.auditOffset = 0;
          while (this.auditOffset < tracked.length) {
            if (due() && (await pause() || !current())) return;
            count++; this.checked++;
            const path = tracked[this.auditOffset++];
            if (folders ? !vault.getAbstractFileByPath(path) && !isFolderSyncPathExcluded(path, p) :
                !pending.has(path) && !isPendingRenameConflictSource?.(p, path) && !vault.getFileByPath(path) && !isPathExcluded(path, p) &&
                (!s.cloudPreviewEnabled || !isCloudPreviewOnly(path, p))) { structural = true; break; }
          }
          if (folders || structural) break;
          this.auditPhase = "folders"; this.auditOffset = 0;
        }
        this.auditPhase = "files";
        this.auditOffset = 0;
        if (structural) {
          // An incomplete walk is never authority to delete. Only the
          // verified inventory path can decide whether this is an absence.
          // Preserve config baseline when only the vault has a structural change.
          this.invalidateVault();
          this.save();
          if (this.available()) this.reconcile(false);
          return;
        }
        this.auditDue = false;
        this.lastChecked = this.lastAudit = Date.now();
        this.save();
      }
      const configInterval = this.canResumeConfig() ? 6 * 60 * 60_000 : AUDIT_MS;
      const auditConfigs = s.configSyncEnabled && (this.configsDue ||
        (this.configVerifiedAt !== undefined && Date.now() - this.configVerifiedAt >= configInterval));
      if (auditConfigs && current()) {
        if (!p.configManager?.auditInventory) { this.configVerifiedAt = undefined; return; }
        this.checking = this.configsDue = true;
        const result = await p.configManager.auditInventory(this.configOffset, current, pause, offset => {
          this.configOffset = offset;
          if (offset % 128 === 0) this.save();
        });
        if (!current() || !result) return;
        this.auditFound = false;
        this.configFailures = 0;
        if (result.missing) {
          this.configBaseline = false;
          this.configPolicy = undefined;
          this.configVerifiedAt = undefined;
          this.configOffset = 0;
          p.configManager?.clearAuditSnapshot?.();
        }
        if (result.complete && !result.missing) {
          this.configsDue = false;
          this.configOffset = 0;
          this.configVerifiedAt = Date.now();
          p.configManager?.clearAuditSnapshot?.();
        }
        this.save();
        if (result.missing || result.changed.length) { this.reconcile(false); return; }
      }
      if (current() && this.canResume()) {
        const audit = this.audit;
        const active = () => audit === this.audit && current();
        await audit.verify(p, active, pause,
          path => this.paths.has(path) || this.recovering(path) || this.isPathHeldForRepair(path),
          () => { if (audit === this.audit && this.canResume() && this.started) this.save(); },
          path => {
            if (!active()) return;
            this.paths.set(path, ++this.version);
            this.save();
            this.reconcile(false);
          });
      }
    } catch (e) {
      if (this.configsDue && this.available() && ++this.configFailures === 3) {
        this.configVerifiedAt = undefined;
        this.configBaseline = false;
        this.configPolicy = undefined;
        this.configOffset = 0;
        this.plugin.configManager?.clearAuditSnapshot?.();
        this.reconcile(false);
      }
      dumpError("Smart sync: idle audit failed", e);
    } finally { this.checking = this.auditing = false; }
  }
}

function validHead(value: unknown): value is Head {
  const head = value as Partial<Head> | undefined;
  return typeof head?.epoch === "string" && !!head.epoch && typeof head.seq === "number" &&
    Number.isSafeInteger(head.seq) && head.seq >= 0;
}
