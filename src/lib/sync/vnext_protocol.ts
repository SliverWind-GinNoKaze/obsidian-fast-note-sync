import type FastSync from "../../main";

export type ResourceKind = "note" | "file" | "setting" | "folder";

// NeedPush owns a page completion, live edits do not. Legacy transfers have
// no page number and page zero is valid. Consume both path aliases together.
type PushKind = Exclude<ResourceKind, "folder">;
const pushNames = { note: "Note", file: "File", setting: "Config" } as const;

function pushState(state: FastSync["syncState"], kind: PushKind) {
  return state[`pending${pushNames[kind]}PushPaths`];
}

export function registerSyncPush(state: FastSync["syncState"], kind: PushKind, path: string, page?: number) {
  pushState(state, kind).set(path, page);
}

export function takeSyncPush(state: FastSync["syncState"], kind: PushKind, path: string, raw?: string | null) {
  const paths = pushState(state, kind);
  const pushPageIndex = paths.get(path) ?? (raw ? paths.get(raw) : undefined);
  const direct = paths.delete(path);
  const alias = !!raw && raw !== path && paths.delete(raw);
  return { wasSyncPush: direct || alias, pushPageIndex };
}

export function clearSyncPushes(state: FastSync["syncState"]) {
  for (const kind of ["note", "file", "setting"] as const) pushState(state, kind)?.clear();
}

// Each resource owns separate write and structural deadlines. Replacing or
// cancelling a deadline also revokes callbacks already queued by the host.
type AckOwner = string | { clientOpId?: string };
type Retired = { at: number; id?: string };

// Keep the resource payload in its existing owner map. An ACK can resolve
// an alias only by exact operation ID, never by guessing a newer operation.
export function matchOperation(owners: ReadonlyMap<string, AckOwner> | undefined,
  path: string, id: string, pending?: { has(path: string): boolean }): string {
  if (!id || !owners) return "";
  const matches = (key: string, owner?: AckOwner) =>
    (typeof owner === "string" ? owner : owner?.clientOpId) === id && (!pending || pending.has(key));
  if (path && matches(path, owners.get(path))) return path;
  for (const [key, owner] of owners) if (matches(key, owner)) return key;
  return "";
}

class ResourceOperations {
  // Only callers that must verify a write before destructive cleanup wait
  // here. A streamed file can outlive the initial upload-check watchdog.
  private confirmations = new WeakMap<FastSync, Map<string, { id: string; finish: (ok: boolean) => void }>>();

  confirm(plugin: FastSync, path: string, id: string, send: () => Promise<boolean | void>): Promise<boolean> {
    let active = this.confirmations.get(plugin);
    if (!active) this.confirmations.set(plugin, active = new Map());
    if (!id || active.has(path)) return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
      const finish = (ok: boolean) => {
        if (active.get(path)?.finish !== finish) return;
        active.delete(path);
        window.clearTimeout(timer);
        resolve(ok);
      };
      const timer = window.setTimeout(() => finish(false), 120_000);
      active.set(path, { id, finish });
      try {
        void send().then(sent => { if (!sent) finish(false); }, () => finish(false));
      } catch { finish(false); }
    });
  }

  settle(plugin: FastSync, path: string, id: string, accepted: boolean) {
    const waiter = this.confirmations.get(plugin)?.get(path);
    if (waiter && waiter.id === id) waiter.finish(accepted);
  }

  // Kept for outstanding pre-upgrade attempts. Correlated sessions never
  // allocate tombstones. A path-only reply must not retire its successor.
  private removed = new WeakMap<FastSync, Map<string, Retired[]>>();

  retire(plugin: FastSync, path: string, id?: string) {
    if (id) this.settle(plugin, path, id, false);
    if (supportsClientOpId(plugin)) return;
    let paths = this.removed.get(plugin);
    if (!paths) this.removed.set(plugin, paths = new Map());
    const now = Date.now();
    const entries = (paths.get(path) ?? []).filter(item => item.at >= now - 30000);
    paths.set(path, [...entries.slice(-7), { at: now, id }]);
  }

  consumeRetired(plugin: FastSync, path: string, id?: string) {
    const paths = this.removed.get(plugin);
    if (!paths) return false;
    const cutoff = Date.now() - 30000;
    const take = (key: string) => {
      const entries = paths.get(key)?.filter(item => item.at >= cutoff) ?? [];
      const index = entries.findIndex(item => !id || item.id === id);
      if (index >= 0) entries.splice(index, 1);
      if (entries.length) paths.set(key, entries);
      else paths.delete(key);
      return index >= 0;
    };
    if (take(path)) return true;
    if (id) for (const key of paths.keys()) if (key !== path && take(key)) return true;
    return false;
  }

  resolve(plugin: FastSync, owners: ReadonlyMap<string, AckOwner> | undefined, path: string, id: string,
    mode?: "stream" | "activeDelete") {
    if (id) {
      const key = matchOperation(owners, path, id);
      if (!key && !supportsClientOpId(plugin)) this.consumeRetired(plugin, path, id);
      return key;
    }
    if (!supportsClientOpId(plugin)) {
      // A fresh delete owns a path-only ACK. For an upload the previous
      // snapshot must consume its stale ACK before a replacement can finish.
      if (mode === "activeDelete") return path;
      return this.consumeRetired(plugin, path) ? "" : path;
    }
    const owner = owners?.get(path);
    return mode === "stream" && owner && typeof owner !== "string" && !owner.clientOpId ? path : "";
  }

  private timers = new WeakMap<FastSync, Map<string, { id: number }>>();
  private decays = new WeakMap<FastSync, Map<string, number>>();

  schedule(plugin: FastSync, key: string, expire: () => void) {
    this.cancel(plugin, key);
    let timers = this.timers.get(plugin);
    if (!timers) this.timers.set(plugin, timers = new Map<string, { id: number }>());
    const custom = (plugin as FastSync & { liveAckTimeoutMs?: number }).liveAckTimeoutMs;
    const deadline = { id: window.setTimeout(() => {
      if (timers.get(key) !== deadline) return;
      timers.delete(key);
      if (!plugin.unloaded) expire();
    }, typeof custom === "number" && custom > 0 ? custom : 30000) };
    timers.set(key, deadline);
    return deadline.id;
  }

  cancel(plugin: FastSync, key: string, resetDecay = false) {
    const timers = this.timers.get(plugin);
    const deadline = timers?.get(key);
    if (deadline) {
      timers?.delete(key);
      window.clearTimeout(deadline.id);
    }
    if (resetDecay) this.decays.get(plugin)?.delete(key);
  }

  clear(plugin: FastSync) {
    for (const waiter of this.confirmations.get(plugin)?.values() ?? []) waiter.finish(false);
    const timers = this.timers.get(plugin);
    if (timers) {
      for (const { id } of timers.values()) window.clearTimeout(id);
      timers.clear();
    }
    this.decays.delete(plugin);
  }

  decay(plugin: FastSync, path: string) {
    return this.decays.get(plugin)?.get(path) ?? 0;
  }

  recordTimeout(plugin: FastSync, path: string) {
    let counts = this.decays.get(plugin);
    if (!counts) this.decays.set(plugin, counts = new Map<string, number>());
    const next = (counts.get(path) ?? 0) + 1;
    counts.set(path, next);
    return next;
  }
}

export const noteAcks = new ResourceOperations(), noteOpAcks = new ResourceOperations();
export const fileAcks = new ResourceOperations(), fileOpAcks = new ResourceOperations();
export const configAcks = new ResourceOperations(), folderAcks = new ResourceOperations();

export interface ServerCommitProtocol {
  enabled: boolean;
  version: number;
  note: boolean;
  resource: boolean;
  requireNoteCommit: boolean;
  requireResourceCommit: boolean;
  tombstoneRevision: boolean;
  revisionFormat?: string;
}

export interface VersionBlockedState {
  reason: string;
  minClientVersion?: string;
  minProtocolVersion?: number;
  clientVersion?: string;
  clientProtocolVersion?: number;
  serverVersion?: string;
  upgradeRequired?: boolean;
}

export interface ServerCapabilities {
  protocolVersion: number;
  clientOpId: boolean;
  conflictSnapshot: boolean;
  resourceHeads: boolean;
  commitProtocol: ServerCommitProtocol | null;
}

export interface ResourceHeadItem {
  path: string;
  pathHash?: string;
  exists: boolean;
  deleted: boolean;
  revision: string;
  lastTime?: number;
  mtime?: number;
  ctime?: number;
  size?: number;
  contentHash?: string;
}

export type ConflictCause =
  | "modified"
  | "already_exists"
  | "deleted"
  | "not_found"
  | "target_exists"
  | "folder_not_empty"
  | "parent_missing"
  | "invalid_target"
  | "ambiguous_path"
  | "unknown";

export interface ConflictSnapshot {
  clientName?: string;
  cause: ConflictCause;
  kind: string;
  path: string;
  pathHash?: string;
  exists: boolean;
  deleted: boolean;
  revision: string;
  lastTime?: number;
  mtime?: number;
  ctime?: number;
  size?: number;
  contentHash?: string;
  content?: string;
  contentOmitted?: boolean;
}

export interface ConflictErrorPayload {
  path?: string;
  clientOpId?: string;
  reason?: string;
  conflict?: ConflictSnapshot;
}

export type ConflictResolutionKind =
  | "identical"
  | "deleted"
  | "not_found"
  | "modified"
  | "already_exists"
  | "target_exists"
  | "folder_not_empty"
  | "parent_missing"
  | "op_id_reused"
  | "other";

export interface ClassifiedConflict {
  kind: ConflictResolutionKind;
  conflict?: ConflictSnapshot;
  clientOpId?: string;
  path?: string;
  reason?: string;
}

export const CLIENT_PROTOCOL_VERSION = 3;
export const VNEXT_SERVER_MIN_VERSION = "3.10.0";
export const MIN_CLIENT_VERSION_FOR_VNEXT_SERVER = "3.3.0";
export const REVISION_ABSENT = "absent";
/** Valid live-revision format guaranteed never to match any real resource; forces server ConflictSnapshot on divergent delete/rename. */
export const STALE_BASE_REVISION = "sha256:" + "0".repeat(64);
export const CLIENT_VERSION_TOO_OLD_CODE = 316;
export const CLIENT_VERSION_TOO_OLD_CLOSE_CODE = 4426;
export const CLIENT_VERSION_TOO_OLD_CLOSE_REASON = "ClientVersionTooOld";
export const NOTE_CONFLICT_CODE = 441;
export const SYNC_CONFLICT_CODE = 530;

const LIVE_REVISION_RE = /^sha256:[0-9a-f]{64}$/;
const TOMBSTONE_REVISION_RE = /^deleted:[1-9][0-9]{0,18}$/;
const RESOURCE_HEADS_MAX_BATCH = 200;
const RESOURCE_HEADS_DEFAULT_TIMEOUT_MS = 8000;
const REVISION_PERSIST_DEBOUNCE_MS = 500;
const WEBCRYPTO_SHA256_MIN_BYTES = 64 * 1024;
const ALL_RESOURCE_KINDS: readonly ResourceKind[] = ["note", "file", "setting", "folder"];

// ─── Pure-JS SHA-256 (works identically in Electron, mobile WebView, and Node VM tests) ───

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function toUint8Array(input: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof input === "string") {
    return new TextEncoder().encode(input);
  }
  if (input instanceof Uint8Array) {
    return input;
  }
  return new Uint8Array(input);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Synchronous pure-JS SHA-256 returning lowercase 64-character hex string.
 */
export function sha256Hex(input: string | Uint8Array | ArrayBuffer): string {
  const data = toUint8Array(input);
  const len = data.length;
  // Message + 0x80 + zero padding + 8-byte big-endian bit length, multiple of 64 bytes
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data, 0);
  padded[len] = 0x80;

  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const w2 = w[i - 2];
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return bytesToHex(out);
}

/**
 * Async SHA-256 helper: uses native WebCrypto SubtleCrypto for large payloads (>= 64 KiB)
 * when available, falling back cleanly to pure-JS SHA-256.
 */
export async function sha256HexAsync(input: string | Uint8Array | ArrayBuffer): Promise<string> {
  const data = toUint8Array(input);
  if (
    data.byteLength >= WEBCRYPTO_SHA256_MIN_BYTES &&
    typeof crypto !== "undefined" &&
    typeof crypto.subtle?.digest === "function"
  ) {
    try {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
      return bytesToHex(new Uint8Array(digest));
    } catch {
      // Fallback to pure-JS SHA-256 in restricted/non-secure contexts
    }
  }
  return sha256Hex(data);
}

// ─── Canonical Revision & Manifest Helpers ────────────────────────────────────

export function isLiveRevision(rev: unknown): rev is string {
  return typeof rev === "string" && LIVE_REVISION_RE.test(rev);
}

export function isTombstoneRevision(rev: unknown): rev is string {
  return typeof rev === "string" && TOMBSTONE_REVISION_RE.test(rev);
}

export function isValidRevisionToken(rev: unknown): rev is string {
  return rev === REVISION_ABSENT || isLiveRevision(rev) || isTombstoneRevision(rev);
}

export function tombstoneRevision(lastTime: number): string {
  if (!Number.isSafeInteger(lastTime) || lastTime <= 0) {
    return "";
  }
  return `deleted:${lastTime}`;
}

function concatRevisionBytes(lastTime: number, mtime: number, contentOrBytes: string | Uint8Array | ArrayBuffer): Uint8Array {
  const prefix = new TextEncoder().encode(`${lastTime}:${mtime}:`);
  const body = toUint8Array(contentOrBytes);
  const combined = new Uint8Array(prefix.length + body.length);
  combined.set(prefix, 0);
  combined.set(body, prefix.length);
  return combined;
}

/**
 * Compute canonical live revision token: "sha256:" + hex(sha256("<lastTime>:<mtime>:" + bytes)).
 */
export function computeRevision(lastTime: number, mtime: number, contentOrBytes: string | Uint8Array | ArrayBuffer): string {
  return `sha256:${sha256Hex(concatRevisionBytes(lastTime, mtime, contentOrBytes))}`;
}

export async function computeRevisionAsync(
  lastTime: number,
  mtime: number,
  contentOrBytes: string | Uint8Array | ArrayBuffer
): Promise<string> {
  return `sha256:${await sha256HexAsync(concatRevisionBytes(lastTime, mtime, contentOrBytes))}`;
}

/**
 * Format FileCommit attachment manifest: "<decimalByteSize>:<64-hex-sha256>".
 */
export function formatAttachmentManifest(bytes: Uint8Array | ArrayBuffer): string {
  const view = toUint8Array(bytes);
  return `${view.byteLength}:${sha256Hex(view)}`;
}

export async function formatAttachmentManifestAsync(bytes: Uint8Array | ArrayBuffer): Promise<string> {
  const view = toUint8Array(bytes);
  return `${view.byteLength}:${await sha256HexAsync(view)}`;
}

// ─── Capability & Version Gate Parsing ────────────────────────────────────────

export function parseServerCapabilities(authData: unknown): ServerCapabilities {
  const obj = (authData && typeof authData === "object" ? authData : {}) as Record<string, unknown>;
  const protocolVersion = typeof obj.protocolVersion === "number" && Number.isFinite(obj.protocolVersion)
    ? obj.protocolVersion
    : 0;
  const clientOpId = obj.clientOpId === true;
  const conflictSnapshot = obj.conflictSnapshot === true;
  const resourceHeads = obj.resourceHeads === true;

  let commitProtocol: ServerCommitProtocol | null = null;
  if (obj.commitProtocol && typeof obj.commitProtocol === "object" && !Array.isArray(obj.commitProtocol)) {
    const cp = obj.commitProtocol as Record<string, unknown>;
    commitProtocol = {
      enabled: cp.enabled === true,
      version: typeof cp.version === "number" && Number.isFinite(cp.version) ? cp.version : 0,
      note: cp.note === true,
      resource: cp.resource === true,
      requireNoteCommit: cp.requireNoteCommit === true,
      requireResourceCommit: cp.requireResourceCommit === true,
      tombstoneRevision: cp.tombstoneRevision === true,
      ...(typeof cp.revisionFormat === "string" && cp.revisionFormat ? { revisionFormat: cp.revisionFormat } : {}),
    };
  }

  return {
    protocolVersion,
    clientOpId,
    conflictSnapshot,
    resourceHeads,
    commitProtocol,
  };
}

export function parseVersionGateError(data: unknown, details?: string): VersionBlockedState {
  const obj = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const reason =
    (typeof obj.reason === "string" && obj.reason) ||
    (typeof details === "string" && details) ||
    "CLIENT_VERSION_TOO_OLD";
  const result: VersionBlockedState = { reason, upgradeRequired: true };
  if (typeof obj.minClientVersion === "string" && obj.minClientVersion) {
    result.minClientVersion = obj.minClientVersion;
  }
  if (typeof obj.minProtocolVersion === "number" && obj.minProtocolVersion > 0) {
    result.minProtocolVersion = obj.minProtocolVersion;
  }
  if (typeof obj.clientVersion === "string" && obj.clientVersion) {
    result.clientVersion = obj.clientVersion;
  }
  if (typeof obj.clientProtocolVersion === "number" && obj.clientProtocolVersion > 0) {
    result.clientProtocolVersion = obj.clientProtocolVersion;
  }
  if (typeof obj.serverVersion === "string" && obj.serverVersion) {
    result.serverVersion = obj.serverVersion;
  }
  return result;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

function parseSemver(raw: unknown): ParsedSemver | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^v/i, "");
  if (!trimmed) return null;
  const [mainPart, ...preParts] = trimmed.split("-");
  const nums = mainPart.split(".");
  if (nums.length === 0 || nums.length > 3) return null;
  const parsed: number[] = [];
  for (const part of nums) {
    if (!/^\d+$/.test(part)) return null;
    parsed.push(parseInt(part, 10));
  }
  return {
    major: parsed[0] ?? 0,
    minor: parsed[1] ?? 0,
    patch: parsed[2] ?? 0,
    prerelease: preParts.join("-"),
  };
}

/**
 * Compare two semver strings: returns -1 if a < b, 0 if equal, 1 if a > b, or null if either is invalid.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  return pa.prerelease < pb.prerelease ? -1 : 1;
}

/**
 * Client-side compatibility gate evaluated on Authorization before starting any sync.
 * Enforces:
 * 1. Server-advertised minClientVersion / minProtocolVersion;
 * 2. Mandatory plugin upgrade (>= 3.3.0) whenever server version is >= 3.10.0.
 */
export function checkServerVersionRequirement(
  serverVersion: string | undefined,
  clientVersion: string | undefined,
  authData?: unknown
): VersionBlockedState | null {
  const obj = (authData && typeof authData === "object" ? authData : {}) as Record<string, unknown>;
  const minClient = typeof obj.minClientVersion === "string" ? obj.minClientVersion.trim() : "";
  const minProtocol = typeof obj.minProtocolVersion === "number" && Number.isFinite(obj.minProtocolVersion)
    ? obj.minProtocolVersion
    : 0;
  const cleanServerVer = typeof serverVersion === "string" ? serverVersion.trim() : "";
  const cleanClientVer = typeof clientVersion === "string" ? clientVersion.trim() : "";

  if (minClient && cleanClientVer) {
    const cmp = compareSemver(cleanClientVer, minClient);
    if (cmp !== null && cmp < 0) {
      return {
        reason: "CLIENT_VERSION_TOO_OLD",
        minClientVersion: minClient,
        ...(minProtocol > 0 ? { minProtocolVersion: minProtocol } : {}),
        clientVersion: cleanClientVer,
        clientProtocolVersion: CLIENT_PROTOCOL_VERSION,
        ...(cleanServerVer ? { serverVersion: cleanServerVer } : {}),
        upgradeRequired: true,
      };
    }
  }

  if (minProtocol > CLIENT_PROTOCOL_VERSION) {
    return {
      reason: "PROTOCOL_VERSION_TOO_OLD",
      ...(minClient ? { minClientVersion: minClient } : {}),
      minProtocolVersion: minProtocol,
      ...(cleanClientVer ? { clientVersion: cleanClientVer } : {}),
      clientProtocolVersion: CLIENT_PROTOCOL_VERSION,
      ...(cleanServerVer ? { serverVersion: cleanServerVer } : {}),
      upgradeRequired: true,
    };
  }

  if (cleanServerVer && cleanClientVer) {
    const serverCmp = compareSemver(cleanServerVer, VNEXT_SERVER_MIN_VERSION);
    const clientCmp = compareSemver(cleanClientVer, MIN_CLIENT_VERSION_FOR_VNEXT_SERVER);
    if (serverCmp !== null && serverCmp >= 0 && clientCmp !== null && clientCmp < 0) {
      return {
        reason: "SERVER_REQUIRES_VNEXT_CLIENT",
        minClientVersion: MIN_CLIENT_VERSION_FOR_VNEXT_SERVER,
        minProtocolVersion: CLIENT_PROTOCOL_VERSION,
        clientVersion: cleanClientVer,
        clientProtocolVersion: CLIENT_PROTOCOL_VERSION,
        serverVersion: cleanServerVer,
        upgradeRequired: true,
      };
    }
  }

  // This fork's 4.x transport never downgrades a conditional write.
  if ((compareSemver(cleanClientVer, "4.0.0") ?? -1) >= 0) {
    const caps = parseServerCapabilities(authData);
    const cp = caps.commitProtocol;
    if (caps.protocolVersion < CLIENT_PROTOCOL_VERSION || !caps.clientOpId || !caps.resourceHeads ||
        !cp?.enabled || cp.version !== 1 || !cp.note || !cp.resource || !cp.tombstoneRevision ||
        !cp.requireNoteCommit || !cp.requireResourceCommit) {
      return { reason: "SERVER_COMMIT_REQUIRED", clientVersion: cleanClientVer, serverVersion: cleanServerVer,
        clientProtocolVersion: CLIENT_PROTOCOL_VERSION, upgradeRequired: true };
    }
  }

  return null;
}

export function supportsClientOpId(plugin: FastSync | undefined | null): boolean {
  return plugin?.syncState?.serverSupportsClientOpId === true;
}

export function supportsResourceHeads(plugin: FastSync | undefined | null): boolean {
  return plugin?.syncState?.serverSupportsResourceHeads === true;
}

export function useNoteCommit(plugin: FastSync | undefined | null): boolean {
  const cp = plugin?.syncState?.serverCommitProtocol;
  return Boolean(cp?.enabled && cp.note);
}

export function useResourceCommit(plugin: FastSync | undefined | null): boolean {
  const cp = plugin?.syncState?.serverCommitProtocol;
  return Boolean(cp?.enabled && cp.resource);
}

export function requiresNoteCommit(plugin: FastSync | undefined | null): boolean {
  return plugin?.syncState?.serverCommitProtocol?.requireNoteCommit === true;
}

export function requiresResourceCommit(plugin: FastSync | undefined | null): boolean {
  return plugin?.syncState?.serverCommitProtocol?.requireResourceCommit === true;
}

// ─── Structured ConflictSnapshot Parser & Classifier ──────────────────────────

const KNOWN_CONFLICT_CAUSES = new Set<string>([
  "modified",
  "already_exists",
  "deleted",
  "not_found",
  "target_exists",
  "folder_not_empty",
  "parent_missing",
  "invalid_target",
  "ambiguous_path",
]);

export function parseConflictPayload(data: unknown, details?: string): ConflictErrorPayload | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    if (details === "OP_ID_REUSED" || details === "REVISION_CHANGED") {
      return { reason: details };
    }
    return null;
  }
  const obj = data as Record<string, unknown>;
  const reason = (typeof obj.reason === "string" && obj.reason) || (typeof details === "string" && details) || undefined;
  const path = typeof obj.path === "string" ? obj.path : undefined;
  const clientOpId = typeof obj.clientOpId === "string" ? obj.clientOpId : undefined;

  let conflict: ConflictSnapshot | undefined;
  const rawConflict = obj.conflict;
  if (rawConflict && typeof rawConflict === "object" && !Array.isArray(rawConflict)) {
    const c = rawConflict as Record<string, unknown>;
    const rawCause = typeof c.cause === "string" ? c.cause : "";
    const cause: ConflictCause = KNOWN_CONFLICT_CAUSES.has(rawCause) ? (rawCause as ConflictCause) : "unknown";
    conflict = {
      cause,
      kind: typeof c.kind === "string" ? c.kind : "",
      path: typeof c.path === "string" ? c.path : (path ?? ""),
      ...(typeof c.pathHash === "string" ? { pathHash: c.pathHash } : {}),
      exists: c.exists === true,
      deleted: c.deleted === true,
      revision: typeof c.revision === "string" ? c.revision : "",
      ...(typeof c.lastTime === "number" ? { lastTime: c.lastTime } : {}),
      ...(typeof c.mtime === "number" ? { mtime: c.mtime } : {}),
      ...(typeof c.ctime === "number" ? { ctime: c.ctime } : {}),
      ...(typeof c.size === "number" ? { size: c.size } : {}),
      ...(typeof c.contentHash === "string" ? { contentHash: c.contentHash } : {}),
      ...(typeof c.content === "string" ? { content: c.content } : {}),
      ...(typeof c.clientName === "string" && c.clientName.trim() ? { clientName: c.clientName.trim() } : {}),
      ...(typeof c.contentOmitted === "boolean" ? { contentOmitted: c.contentOmitted } : {}),
    };
  }

  if (!conflict && !reason) {
    return null;
  }
  return {
    ...(path !== undefined ? { path } : {}),
    ...(clientOpId !== undefined ? { clientOpId } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(conflict !== undefined ? { conflict } : {}),
  };
}

export function classifyConflict(
  payload: ConflictErrorPayload | null,
  details?: string,
  local?: { content?: string; contentHash?: string; size?: number }
): ClassifiedConflict {
  const reason = payload?.reason || details || "";
  if (reason === "OP_ID_REUSED") {
    return {
      kind: "op_id_reused",
      clientOpId: payload?.clientOpId,
      path: payload?.path,
      reason,
    };
  }
  const conflict = payload?.conflict;
  if (!conflict) {
    return {
      kind: "other",
      clientOpId: payload?.clientOpId,
      path: payload?.path,
      reason: reason || undefined,
    };
  }

  if (conflict.cause === "modified" || conflict.cause === "already_exists") {
    if (
      local?.content !== undefined &&
      !conflict.contentOmitted &&
      typeof conflict.content === "string" &&
      conflict.content === local.content
    ) {
      return {
        kind: "identical",
        conflict,
        clientOpId: payload?.clientOpId,
        path: payload?.path || conflict.path,
        reason: reason || undefined,
      };
    }
    if (
      conflict.kind === "file" &&
      local?.contentHash &&
      local?.size !== undefined &&
      conflict.contentHash === local.contentHash &&
      conflict.size === local.size
    ) {
      return {
        kind: "identical",
        conflict,
        clientOpId: payload?.clientOpId,
        path: payload?.path || conflict.path,
        reason: reason || undefined,
      };
    }
    return {
      kind: conflict.cause,
      conflict,
      clientOpId: payload?.clientOpId,
      path: payload?.path || conflict.path,
      reason: reason || undefined,
    };
  }

  switch (conflict.cause) {
    case "deleted":
    case "not_found":
    case "target_exists":
    case "folder_not_empty":
    case "parent_missing":
      return {
        kind: conflict.cause,
        conflict,
        clientOpId: payload?.clientOpId,
        path: payload?.path || conflict.path,
        reason: reason || undefined,
      };
    default:
      return {
        kind: "other",
        conflict,
        clientOpId: payload?.clientOpId,
        path: payload?.path || conflict.path,
        reason: reason || undefined,
      };
  }
}

// ─── Per-Plugin Lightweight Authoritative Revision Store ──────────────────────

function normalizeRevisionPath(path: string, plugin?: FastSync | null): string {
  if (!path) return "";
  const virtualPrefix = plugin?.localStorageManager?.syncPathPrefix;
  if (virtualPrefix && path.startsWith(virtualPrefix)) {
    return path;
  }
  return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
}

interface PersistedRevisionBlob {
  vault: string;
  revs: Record<string, string>;
}

interface PluginRevisionState {
  vault: string;
  loadedKinds: Set<ResourceKind>;
  maps: Record<ResourceKind, Map<string, string>>;
  dirtyKinds: Set<ResourceKind>;
  flushTimer: number | null;
}

const pluginRevisions = new WeakMap<FastSync, PluginRevisionState>();

function revisionStorageKey(kind: ResourceKind): string {
  return `fns-vnext-revs-${kind}`;
}

function getVaultScope(plugin: FastSync): string {
  const api = plugin.settings?.api || "";
  const vault = plugin.settings?.vault || "";
  return `${api}::${vault}`;
}

function getOrCreateRevisionState(plugin: FastSync): PluginRevisionState {
  const scope = getVaultScope(plugin);
  let state = pluginRevisions.get(plugin);
  if (state && state.vault !== scope) {
    if (state.flushTimer !== null) {
      window.clearTimeout(state.flushTimer);
      state.flushTimer = null;
    }
    state = undefined;
  }
  if (!state) {
    state = {
      vault: scope,
      loadedKinds: new Set(),
      maps: {
        note: new Map(),
        file: new Map(),
        setting: new Map(),
        folder: new Map(),
      },
      dirtyKinds: new Set(),
      flushTimer: null,
    };
    pluginRevisions.set(plugin, state);
  }
  return state;
}

function ensureKindLoaded(plugin: FastSync, state: PluginRevisionState, kind: ResourceKind): Map<string, string> {
  const map = state.maps[kind];
  if (state.loadedKinds.has(kind)) {
    return map;
  }
  state.loadedKinds.add(kind);
  if (!plugin.app || typeof plugin.app.loadLocalStorage !== "function") {
    return map;
  }
  try {
    const raw: unknown = plugin.app.loadLocalStorage(revisionStorageKey(kind));
    if (typeof raw !== "string" || !raw) {
      return map;
    }
    const parsed = JSON.parse(raw) as Partial<PersistedRevisionBlob>;
    if (!parsed || typeof parsed !== "object" || parsed.vault !== state.vault || !parsed.revs || typeof parsed.revs !== "object") {
      return map;
    }
    for (const [k, v] of Object.entries(parsed.revs)) {
      if (isLiveRevision(v) || isTombstoneRevision(v)) {
        map.set(k, v);
      }
    }
  } catch {
    // Corrupt/unreadable localStorage cache: safely rebuild lazily via ResourceHeads
  }
  return map;
}

function scheduleRevisionFlush(plugin: FastSync, state: PluginRevisionState, kind: ResourceKind): void {
  if (!plugin.app || typeof plugin.app.saveLocalStorage !== "function") {
    return;
  }
  state.dirtyKinds.add(kind);
  if (state.flushTimer !== null) {
    return;
  }
  state.flushTimer = window.setTimeout(() => {
    state.flushTimer = null;
    flushCachedRevisions(plugin);
  }, REVISION_PERSIST_DEBOUNCE_MS);
}

export function flushCachedRevisions(plugin: FastSync | undefined | null): void {
  if (!plugin) return;
  const state = pluginRevisions.get(plugin);
  if (!state) return;
  if (state.flushTimer !== null) {
    window.clearTimeout(state.flushTimer);
    state.flushTimer = null;
  }
  if (!plugin.app || typeof plugin.app.saveLocalStorage !== "function") {
    state.dirtyKinds.clear();
    return;
  }
  for (const kind of Array.from(state.dirtyKinds)) {
    state.dirtyKinds.delete(kind);
    try {
      const payload: PersistedRevisionBlob = {
        vault: state.vault,
        revs: Object.fromEntries(state.maps[kind]),
      };
      plugin.app.saveLocalStorage(revisionStorageKey(kind), JSON.stringify(payload));
    } catch {
      // Ignore quota/storage errors; cache can always hydrate lazily via ResourceHeads
    }
  }
}

export function getCachedRevision(plugin: FastSync | undefined | null, kind: ResourceKind, path: string): string | undefined {
  if (!plugin || !path) return undefined;
  const normalized = normalizeRevisionPath(path, plugin);
  if (!normalized) return undefined;
  const state = getOrCreateRevisionState(plugin);
  const map = ensureKindLoaded(plugin, state, kind);
  return map.get(normalized);
}

export function setCachedRevision(plugin: FastSync | undefined | null, kind: ResourceKind, path: string, revision: unknown): void {
  if (!plugin || !path || typeof revision !== "string" || !revision) return;
  const normalized = normalizeRevisionPath(path, plugin);
  if (!normalized) return;
  const state = getOrCreateRevisionState(plugin);
  const map = ensureKindLoaded(plugin, state, kind);
  if (revision === REVISION_ABSENT) {
    if (map.delete(normalized)) {
      scheduleRevisionFlush(plugin, state, kind);
    }
    return;
  }
  if (!isLiveRevision(revision) && !isTombstoneRevision(revision)) {
    return;
  }
  if (map.get(normalized) === revision) {
    return;
  }
  map.set(normalized, revision);
  scheduleRevisionFlush(plugin, state, kind);
}

export function applyOrInvalidateRevision(
  plugin: FastSync | undefined | null,
  kind: ResourceKind,
  path: string,
  revision: unknown
): void {
  if (!plugin || !path) return;
  if (typeof revision === "string" && (isLiveRevision(revision) || isTombstoneRevision(revision))) {
    setCachedRevision(plugin, kind, path, revision);
    return;
  }
  deleteCachedRevision(plugin, kind, path);
}

export function recordTombstoneRevision(
  plugin: FastSync | undefined | null,
  kind: ResourceKind,
  path: string,
  lastTime?: number
): string {
  if (!plugin || !path || !lastTime || !Number.isSafeInteger(lastTime) || lastTime <= 0) {
    return "";
  }
  const rev = tombstoneRevision(lastTime);
  if (rev) {
    setCachedRevision(plugin, kind, path, rev);
  }
  return rev;
}

export function recordTombstoneOrInvalidate(
  plugin: FastSync | undefined | null,
  kind: ResourceKind,
  path: string,
  lastTime?: number
): string {
  const rev = recordTombstoneRevision(plugin, kind, path, lastTime);
  if (!rev) {
    deleteCachedRevision(plugin, kind, path);
  }
  return rev;
}

export function moveCachedRevision(
  plugin: FastSync | undefined | null,
  kind: ResourceKind,
  oldPath: string,
  newPath: string,
  newRevision?: string,
  oldTombstoneLastTime?: number
): void {
  if (!plugin) return;
  const state = getOrCreateRevisionState(plugin);
  const map = ensureKindLoaded(plugin, state, kind);
  const oldNorm = normalizeRevisionPath(oldPath, plugin);
  const newNorm = normalizeRevisionPath(newPath, plugin);
  let changed = false;
  if (oldNorm && oldNorm !== newNorm) {
    const oldTomb =
      oldTombstoneLastTime && Number.isSafeInteger(oldTombstoneLastTime) && oldTombstoneLastTime > 0
        ? tombstoneRevision(oldTombstoneLastTime)
        : "";
    if (oldTomb) {
      if (map.get(oldNorm) !== oldTomb) {
        map.set(oldNorm, oldTomb);
        changed = true;
      }
    } else if (map.delete(oldNorm)) {
      changed = true;
    }
  }
  if (newNorm) {
    if (newRevision && (isLiveRevision(newRevision) || isTombstoneRevision(newRevision))) {
      if (map.get(newNorm) !== newRevision) {
        map.set(newNorm, newRevision);
        changed = true;
      }
    } else if (map.delete(newNorm)) {
      changed = true;
    }
  }
  if (changed) {
    scheduleRevisionFlush(plugin, state, kind);
  }
}

export function deleteCachedRevision(plugin: FastSync | undefined | null, kind: ResourceKind, path: string): void {
  if (!plugin || !path) return;
  const normalized = normalizeRevisionPath(path, plugin);
  if (!normalized) return;
  const state = getOrCreateRevisionState(plugin);
  const map = ensureKindLoaded(plugin, state, kind);
  if (map.delete(normalized)) {
    scheduleRevisionFlush(plugin, state, kind);
  }
}

export function clearAllCachedRevisions(plugin: FastSync | undefined | null): void {
  if (!plugin) return;
  const state = pluginRevisions.get(plugin);
  if (state) {
    if (state.flushTimer !== null) {
      window.clearTimeout(state.flushTimer);
      state.flushTimer = null;
    }
    state.dirtyKinds.clear();
    for (const kind of ALL_RESOURCE_KINDS) {
      state.maps[kind].clear();
      state.loadedKinds.add(kind);
    }
  }
  if (plugin.app && typeof plugin.app.saveLocalStorage === "function") {
    for (const kind of ALL_RESOURCE_KINDS) {
      try {
        plugin.app.saveLocalStorage(revisionStorageKey(kind), null);
      } catch {
        // Ignore storage errors
      }
    }
  }
}

// ─── ResourceHeads Lazy Batch Query & In-Flight Deduplication ─────────────────

interface PendingHeadsBatch {
  kind: ResourceKind;
  paths: string[];
  resolve: (result: Map<string, ResourceHeadItem>) => void;
  timer: number;
}

interface PluginHeadsState {
  byContext: Map<string, PendingHeadsBatch>;
  inFlightByPath: Map<string, Promise<ResourceHeadItem | undefined>>;
}

const pluginHeads = new WeakMap<FastSync, PluginHeadsState>();
let headsRequestSeq = 0;

function getHeadsState(plugin: FastSync): PluginHeadsState {
  let state = pluginHeads.get(plugin);
  if (!state) {
    state = {
      byContext: new Map(),
      inFlightByPath: new Map(),
    };
    pluginHeads.set(plugin, state);
  }
  return state;
}

function inFlightKey(kind: ResourceKind, path: string): string {
  return `${kind}\0${path}`;
}

export function clearPendingResourceHeads(plugin: FastSync | undefined | null): void {
  if (!plugin) return;
  const state = pluginHeads.get(plugin);
  if (!state) return;
  // Late sends close over this state. Detach it before another socket
  // registers the same path so old cleanup cannot remove its request.
  pluginHeads.delete(plugin);
  for (const [ctx, pending] of Array.from(state.byContext)) {
    window.clearTimeout(pending.timer);
    state.byContext.delete(ctx);
    pending.resolve(new Map());
  }
  state.inFlightByPath.clear();
}

export function handleResourceHeadsAck(
  plugin: FastSync,
  envelope: { status?: boolean; context?: string; data?: unknown }
): boolean {
  const state = pluginHeads.get(plugin);
  if (!state) return false;
  const ctx = typeof envelope.context === "string" ? envelope.context : "";
  const pending = ctx ? state.byContext.get(ctx) : undefined;
  if (!pending) return false;

  window.clearTimeout(pending.timer);
  state.byContext.delete(ctx);

  const result = new Map<string, ResourceHeadItem>();
  if (envelope.status !== false && envelope.data && typeof envelope.data === "object") {
    const payload = envelope.data as { items?: unknown };
    if (Array.isArray(payload.items)) {
      for (const raw of payload.items) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        const path = typeof item.path === "string" ? normalizeRevisionPath(item.path, plugin) : "";
        // Only an explicit "absent" proves absence. Ambiguous matches have
        // an empty revision and must not acknowledge a queued delete.
        if (!path || typeof item.revision !== "string" || !item.revision) continue;
        result.set(path, {
          path,
          ...(typeof item.pathHash === "string" ? { pathHash: item.pathHash } : {}),
          exists: item.exists === true,
          deleted: item.deleted === true,
          revision: item.revision,
          ...(typeof item.lastTime === "number" ? { lastTime: item.lastTime } : {}),
          ...(typeof item.mtime === "number" ? { mtime: item.mtime } : {}),
          ...(typeof item.ctime === "number" ? { ctime: item.ctime } : {}),
          ...(typeof item.size === "number" ? { size: item.size } : {}),
          ...(typeof item.contentHash === "string" ? { contentHash: item.contentHash } : {}),
        });
      }
    }
  }
  pending.resolve(result);
  return true;
}

/**
 * Lazily query authoritative server ResourceHeads for specific paths missing cached revisions.
 * Deduplicates concurrent in-flight requests per (kind, path) and handles chunking (max 200) and timeouts.
 */
export async function hydrateResourceHeads(
  plugin: FastSync,
  kind: ResourceKind,
  paths: readonly string[],
  timeoutMs = RESOURCE_HEADS_DEFAULT_TIMEOUT_MS
): Promise<Map<string, ResourceHeadItem>> {
  const result = new Map<string, ResourceHeadItem>();
  if (!supportsResourceHeads(plugin) || !plugin.websocket?.isConnected?.() || !plugin.websocket?.isAuth) {
    return result;
  }

  const uniqueNormalized: string[] = [];
  const seen = new Set<string>();
  for (const rawPath of paths) {
    const norm = normalizeRevisionPath(rawPath, plugin);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    uniqueNormalized.push(norm);
  }
  if (uniqueNormalized.length === 0) {
    return result;
  }

  const state = getHeadsState(plugin);
  const toFetch: string[] = [];
  const waitPromises: Array<{ path: string; promise: Promise<ResourceHeadItem | undefined> }> = [];

  for (const path of uniqueNormalized) {
    const existing = state.inFlightByPath.get(inFlightKey(kind, path));
    if (existing) {
      waitPromises.push({ path, promise: existing });
    } else {
      toFetch.push(path);
    }
  }

  for (let i = 0; i < toFetch.length; i += RESOURCE_HEADS_MAX_BATCH) {
    const chunk = toFetch.slice(i, i + RESOURCE_HEADS_MAX_BATCH);
    const context = `rh-${Date.now().toString(36)}-${++headsRequestSeq}`;
    let resolveBatch!: (map: Map<string, ResourceHeadItem>) => void;
    const batchResultPromise = new Promise<Map<string, ResourceHeadItem>>((resolve) => {
      resolveBatch = resolve;
    });

    const fail = () => {
      if (!state.byContext.delete(context)) return;
      window.clearTimeout(timer);
      resolveBatch(new Map());
    };
    const timer = window.setTimeout(fail, timeoutMs);

    state.byContext.set(context, {
      kind,
      paths: chunk,
      resolve: resolveBatch,
      timer,
    });

    for (const path of chunk) {
      const key = inFlightKey(kind, path);
      const itemPromise = batchResultPromise.then((map) => map.get(path));
      state.inFlightByPath.set(key, itemPromise);
      waitPromises.push({ path, promise: itemPromise });
    }

    // The ACK, timeout or disconnect settles the read even if the transport
    // never finishes sending. A late send failure cannot settle it twice.
    void batchResultPromise.then(() => {
      for (const path of chunk) state.inFlightByPath.delete(inFlightKey(kind, path));
    });

    try {
      const send = plugin.websocket.SendMessage(
        "ResourceHeads",
        { vault: plugin.settings.vault, kind, paths: chunk, context },
        undefined,
        undefined,
        context
      );
      void Promise.resolve(send).then(sent => { if (!sent) fail(); }, fail);
    } catch {
      fail();
    }
  }

  const settled = await Promise.all(
    waitPromises.map(async ({ path, promise }) => ({ path, item: await promise }))
  );

  for (const { path, item } of settled) {
    if (item) {
      result.set(path, item);
    }
  }
  return result;
}

export interface ResolvedCommitBase {
  baseHash: string;
  alreadyDeleted?: boolean;
  alreadyExists?: boolean;
  head?: ResourceHeadItem;
}

/**
 * Resolve the authoritative baseHash for a vNext conditional commit.
 * Uses cached revision first (zero extra RPCs in steady state), and lazily hydrates
 * via ResourceHeads only for paths missing a cached revision while preventing silent
 * overwrites or tombstone resurrections.
 */
export async function resolveCommitBaseHash(
  plugin: FastSync,
  kind: ResourceKind,
  path: string,
  operation: "modify" | "delete" | "rename" | "folder_create",
  knownBaseHash?: string | null
): Promise<ResolvedCommitBase> {
  const cached = getCachedRevision(plugin, kind, path);
  // Older clients cached live revisions from rejected uploads. Without an
  // acknowledged hash those revisions cannot authorize an overwrite.
  if (kind === "file" && operation === "modify" && !knownBaseHash && isLiveRevision(cached)) {
    deleteCachedRevision(plugin, kind, path);
    return { baseHash: REVISION_ABSENT };
  }
  if (cached) {
    if (operation === "folder_create" && isLiveRevision(cached)) {
      return { baseHash: cached, alreadyExists: true };
    }
    if (operation === "delete" && isTombstoneRevision(cached)) {
      return { baseHash: cached, alreadyDeleted: true };
    }
    return { baseHash: cached };
  }

  // Brand-new creates (no cached revision and no prior synced baseline) always commit
  // against "absent" (never silently overwriting or resurrecting unseen remote state),
  // so skip an unnecessary ResourceHeads roundtrip.
  if (operation === "folder_create" || (operation === "modify" && !knownBaseHash)) {
    return { baseHash: REVISION_ABSENT };
  }

  const normalized = normalizeRevisionPath(path, plugin);
  if (!supportsResourceHeads(plugin)) {
    return {
      baseHash: operation === "modify" ? REVISION_ABSENT : STALE_BASE_REVISION,
    };
  }

  const heads = await hydrateResourceHeads(plugin, kind, [normalized]);
  const head = heads.get(normalized);
  if (!head) {
    return {
      baseHash: operation === "modify" ? REVISION_ABSENT : STALE_BASE_REVISION,
    };
  }

  if (!head.exists && !head.deleted) {
    if (operation === "delete") {
      return { baseHash: REVISION_ABSENT, alreadyDeleted: true, head };
    }
    return { baseHash: REVISION_ABSENT, head };
  }

  if (head.deleted) {
    if (operation === "delete") {
      if (isTombstoneRevision(head.revision)) {
        setCachedRevision(plugin, kind, normalized, head.revision);
      }
      return { baseHash: head.revision, alreadyDeleted: true, head };
    }
    // Never silently resurrect an unacknowledged tombstone on create/modify/rename:
    // send "absent" (or STALE_BASE_REVISION for rename) so the server returns a
    // structured REVISION_CHANGED (cause: "deleted") snapshot.
    return {
      baseHash: operation === "rename" ? STALE_BASE_REVISION : REVISION_ABSENT,
      head,
    };
  }

  // Live resource exists on server (head.exists && !head.deleted)
  if (kind === "folder") {
    if (isLiveRevision(head.revision)) {
      setCachedRevision(plugin, kind, normalized, head.revision);
      return { baseHash: head.revision, head };
    }
    return { baseHash: STALE_BASE_REVISION, head };
  }

  // For note / file / setting: only adopt the hydrated server revision as our baseHash
  // when the remote contentHash still matches our previously synced local baseline!
  if (knownBaseHash && head.contentHash && head.contentHash === knownBaseHash && isLiveRevision(head.revision)) {
    setCachedRevision(plugin, kind, normalized, head.revision);
    return { baseHash: head.revision, head };
  }

  // Remote diverged (or we never had a synced baseline): force deterministic ConflictSnapshot
  // instead of silently overwriting or deleting an unseen remote version.
  return {
    baseHash: operation === "modify" ? REVISION_ABSENT : STALE_BASE_REVISION,
    head,
  };
}

/**
 * Resolve optional targetBaseHash for a vNext rename commit.
 * Only populates "deleted:<ts>" if destination is an explicitly acknowledged tombstone in cache.
 */
export function resolveRenameTargetBaseHash(
  plugin: FastSync,
  kind: ResourceKind,
  newPath: string
): string | undefined {
  const destCached = getCachedRevision(plugin, kind, newPath);
  if (isTombstoneRevision(destCached)) {
    return destCached;
  }
  return undefined;
}

// --- Nested folder bottom-up delete coordination ---
// Tracks in-flight note/file/subfolder deletes per plugin so parent FolderCommitDelete
// waits for strict descendants to settle on the server before retiring the parent directory.
const RECENT_DESCENDANT_DELETE_TTL_MS = 15000;
const RECENT_DESCENDANT_DELETE_MAX_ENTRIES = 512;
const DEFAULT_DESCENDANT_WAIT_IDLE_MS = 5000;
const DEFAULT_DESCENDANT_WAIT_MAX_MS = 30000;
const DESCENDANT_WAIT_POLL_MS = 50;

interface DescendantDeleteTrackerState {
  activeRefs: Map<string, number>;
  pendingFolderDeletes: Set<string>;
  recentAncestorAt: Map<string, number>;
  waiters: Set<() => void>;
}

const descendantDeleteTrackers = new WeakMap<FastSync, DescendantDeleteTrackerState>();

function getDescendantDeleteTracker(plugin: FastSync): DescendantDeleteTrackerState {
  let state = descendantDeleteTrackers.get(plugin);
  if (!state) {
    state = {
      activeRefs: new Map<string, number>(),
      pendingFolderDeletes: new Set<string>(),
      recentAncestorAt: new Map<string, number>(),
      waiters: new Set<() => void>(),
    };
    descendantDeleteTrackers.set(plugin, state);
  }
  return state;
}

function markAncestorsRecentDelete(state: DescendantDeleteTrackerState, normalizedPath: string): void {
  if (!normalizedPath || !normalizedPath.includes("/")) return;
  const now = Date.now();
  const parts = normalizedPath.split("/").filter(Boolean);
  for (let i = 1; i < parts.length; i++) {
    state.recentAncestorAt.set(parts.slice(0, i).join("/"), now);
  }
  if (state.recentAncestorAt.size > RECENT_DESCENDANT_DELETE_MAX_ENTRIES) {
    const cutoff = now - RECENT_DESCENDANT_DELETE_TTL_MS;
    for (const [key, ts] of state.recentAncestorAt) {
      if (ts < cutoff) state.recentAncestorAt.delete(key);
    }
    while (state.recentAncestorAt.size > RECENT_DESCENDANT_DELETE_MAX_ENTRIES) {
      const oldest = state.recentAncestorAt.keys().next();
      if (oldest.done) break;
      state.recentAncestorAt.delete(oldest.value);
    }
  }
}

function wakeDescendantDeleteWaiters(state: DescendantDeleteTrackerState): void {
  if (state.waiters.size === 0) return;
  for (const wake of Array.from(state.waiters)) {
    try {
      wake();
    } catch {
      // Ignore waiter errors so remaining waiters still wake.
    }
  }
}

/**
 * Acquire a reference-counted lease marking `path` as having an active local delete
 * (debounced, deferred, waiting on lock/concurrency slot, or auto-healing).
 * Returns an idempotent release function.
 */
export function beginPendingDeleteTrack(plugin: FastSync | undefined | null, path: string): () => void {
  if (!plugin || !path) return () => {};
  const normalized = normalizeRevisionPath(path, plugin);
  if (!normalized) return () => {};
  const state = getDescendantDeleteTracker(plugin);
  state.activeRefs.set(normalized, (state.activeRefs.get(normalized) ?? 0) + 1);
  markAncestorsRecentDelete(state, normalized);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = state.activeRefs.get(normalized) ?? 0;
    if (current <= 1) state.activeRefs.delete(normalized);
    else state.activeRefs.set(normalized, current - 1);
    markAncestorsRecentDelete(state, normalized);
    wakeDescendantDeleteWaiters(state);
  };
}

/**
 * Mirror pendingFolderDeletes membership into the shared delete tracker so
 * ancestor folders wait for deeper child folders to receive their delete ACK.
 */
export function trackPendingFolderDelete(plugin: FastSync | undefined | null, path: string, active: boolean): void {
  if (!plugin || !path) return;
  const normalized = normalizeRevisionPath(path, plugin);
  if (!normalized) return;
  const state = getDescendantDeleteTracker(plugin);
  markAncestorsRecentDelete(state, normalized);
  if (active) {
    state.pendingFolderDeletes.add(normalized);
  } else {
    state.pendingFolderDeletes.delete(normalized);
    wakeDescendantDeleteWaiters(state);
  }
}

/**
 * Wake ancestor folder delete waiters after a descendant delete settles (ACK, error, timeout, or convergence).
 */
export function notifyPendingDeleteSettled(plugin: FastSync | undefined | null, path?: string): void {
  if (!plugin) return;
  const state = descendantDeleteTrackers.get(plugin);
  if (!state) return;
  if (path) {
    const normalized = normalizeRevisionPath(path, plugin);
    if (normalized) markAncestorsRecentDelete(state, normalized);
  }
  wakeDescendantDeleteWaiters(state);
}

/**
 * Clear all tracked pending deletes on disconnect/reset and wake any waiters immediately.
 */
export function clearPendingDeleteTracks(plugin: FastSync | undefined | null): void {
  if (!plugin) return;
  const state = descendantDeleteTrackers.get(plugin);
  if (!state) return;
  state.activeRefs.clear();
  state.pendingFolderDeletes.clear();
  state.recentAncestorAt.clear();
  wakeDescendantDeleteWaiters(state);
}

/**
 * Count distinct strict descendant paths under `folderPath` that currently have
 * a queued, in-flight, or awaiting-ACK delete.
 */
export function countPendingDescendantDeletes(plugin: FastSync | undefined | null, folderPath: string): number {
  if (!plugin || !folderPath) return 0;
  const normalized = normalizeRevisionPath(folderPath, plugin);
  if (!normalized) return 0;
  const prefix = normalized + "/";
  const matched = new Set<string>();
  const addMatching = (iter: Iterable<string> | undefined | null) => {
    if (!iter) return;
    for (const raw of iter) {
      if (!raw) continue;
      const candidate = normalizeRevisionPath(raw, plugin);
      if (candidate.startsWith(prefix)) matched.add(candidate);
    }
  };
  const state = descendantDeleteTrackers.get(plugin);
  if (state) {
    for (const [p, count] of state.activeRefs) {
      if (count > 0 && p.startsWith(prefix)) matched.add(p);
    }
    addMatching(state.pendingFolderDeletes);
  }
  addMatching(plugin.pendingNoteDeleteAcks);
  addMatching(plugin.pendingFileDeleteAcks);
  addMatching(plugin.pendingDeleteNotePaths);
  addMatching(plugin.pendingDeleteFilePaths);
  addMatching(plugin.pendingDeleteFolderPaths);
  return matched.size;
}

/**
 * Returns true if any strict descendant under `folderPath` had delete activity recently.
 * Used to distinguish nested-folder delete races from genuinely non-empty remote folders.
 */
export function hadRecentDescendantDelete(
  plugin: FastSync | undefined | null,
  folderPath: string,
  withinMs = RECENT_DESCENDANT_DELETE_TTL_MS
): boolean {
  if (!plugin || !folderPath) return false;
  const normalized = normalizeRevisionPath(folderPath, plugin);
  if (!normalized) return false;
  const state = descendantDeleteTrackers.get(plugin);
  const ts = state?.recentAncestorAt.get(normalized);
  if (typeof ts !== "number") return false;
  return Date.now() - ts <= withinMs;
}

/**
 * Wait until all strict descendant deletes under `folderPath` have settled.
 * Returns immediately with zero timer overhead when no descendant deletes are pending.
 * Progress-aware idle timeout resets whenever pending descendant count changes so large
 * folder trees drain completely without premature timeouts.
 */
export async function waitForDescendantDeletesSettled(
  plugin: FastSync,
  folderPath: string,
  opts?: { idleTimeoutMs?: number; maxWaitMs?: number; pollIntervalMs?: number }
): Promise<boolean> {
  let lastCount = countPendingDescendantDeletes(plugin, folderPath);
  if (lastCount === 0) return true;

  const idleTimeoutMs = opts?.idleTimeoutMs ?? DEFAULT_DESCENDANT_WAIT_IDLE_MS;
  const maxWaitMs = opts?.maxWaitMs ?? DEFAULT_DESCENDANT_WAIT_MAX_MS;
  const pollIntervalMs = opts?.pollIntervalMs ?? DESCENDANT_WAIT_POLL_MS;
  const state = getDescendantDeleteTracker(plugin);
  const startedAt = Date.now();
  let lastProgressAt = startedAt;

  while (lastCount > 0) {
    if (
      plugin.unloaded ||
      plugin.settings?.syncEnabled === false ||
      plugin.settings?.readonlySyncEnabled ||
      (plugin.websocket && !plugin.websocket.isAuth)
    ) {
      return false;
    }
    const now = Date.now();
    const remainingIdle = idleTimeoutMs - (now - lastProgressAt);
    const remainingMax = maxWaitMs - (now - startedAt);
    if (remainingIdle <= 0 || remainingMax <= 0) {
      return false;
    }
    const waitMs = Math.max(1, Math.min(pollIntervalMs, remainingIdle, remainingMax));
    await new Promise<void>((resolve) => {
      let done = false;
      let timer: number | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        state.waiters.delete(finish);
        if (timer !== null) {
          window.clearTimeout(timer);
          timer = null;
        }
        resolve();
      };
      state.waiters.add(finish);
      timer = window.setTimeout(finish, waitMs);
    });
    const currentCount = countPendingDescendantDeletes(plugin, folderPath);
    if (currentCount === 0) return true;
    if (currentCount !== lastCount) {
      lastCount = currentCount;
      lastProgressAt = Date.now();
    }
  }
  return true;
}
