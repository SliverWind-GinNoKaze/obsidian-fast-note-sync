interface ClearableCollection {
  clear(): void
}

// Metadata fields touched by connection/reset flows / 连接与重置流程涉及的元数据字段
type TrackedMetadataField =
  | "conflictScopeTime"
  | "lastSyncSuccessTime"
  | "lastNoteSyncSuccessTime"
  | "lastFileSyncSuccessTime"
  | "apiUrl"
  | "apiToken"
  | "vault"
  | "internalExcludes"
  | "autoRedirectEnabled"
  | "wsPreProbeEnabled"
  | "clientName"

interface VaultNameSettingsOwner {
  settings: { vault: string; api?: string; apiToken?: string; manualSyncEnabled?: boolean }
  wsSettingChange: boolean
  unloaded?: boolean
  settingTab?: { cancelRemoteSave?(restoreConnection?: boolean): void; refresh?(): void }
  websocket?: { unRegister(): void; sendClientInfo?(): void }
  eventManager?: { clearPendingEvents(): void }
  configManager?: { clearPendingChanges(): void }
  syncState?: {
    conflictedPaths: ClearableCollection
    newConflictedPathsThisRound: ClearableCollection
    direction?: "pull" | "push"
    activeSyncContext?: string | null
    versionBlocked?: unknown
  }
  // Implemented by the plugin to cancel an active directional round before destination reset.
  // 由插件实现：目标重置前取消活跃的单向同步轮次。
  cancelActiveSyncRoundForDestinationChange?(): void
  clearDownloadCommits?(): void
  statusBarManager?: { updateConflictBadge(): void }
  configConflictManager?: { clearAll(): void }
  conflictChoices?: { dispose(): void }
  localStorageManager: {
    clearSyncTime(options?: { overrideDirectionGuard?: boolean }): void
    getMetadata?(field: TrackedMetadataField): unknown
    setMetadata?(field: TrackedMetadataField, value: unknown, options?: { overrideDirectionGuard?: boolean }): void
    clearPending?(field: "pendingNoteModifies" | "pendingUploadHashes" | "pendingConfigModifies" | "pendingDownloadCommits"): void
  }
  fileHashManager?: { clearAll(): void }
  configHashManager?: { clearAll(): void }
  folderSnapshotManager?: { clearAll(): void }
  pendingFileRenames?: { length: number } | ClearableCollection
  pendingNoteRenames?: ClearableCollection
  pendingUploadHashes?: ClearableCollection
  pendingNoteModifies?: ClearableCollection
  pendingConfigModifies?: ClearableCollection
  pendingNoteDeleteAcks?: ClearableCollection
  pendingFileDeleteAcks?: ClearableCollection
  pendingConfigDeleteAcks?: ClearableCollection
  pendingDeleteNotePaths?: ClearableCollection
  pendingDeleteFilePaths?: ClearableCollection
  pendingDeleteFolderPaths?: ClearableCollection
  pendingDeleteConfigPaths?: ClearableCollection
  scannedNoteHashes?: ClearableCollection
  scannedFileHashes?: ClearableCollection
  scannedConfigHashes?: ClearableCollection
  saveAndReloadServices(setItem?: string, beforeReload?: () => void): Promise<void>
  saveSettings?(options?: { clearEmptyToken?: boolean; clearEmptyApi?: boolean; clearEmptyVault?: boolean }): Promise<void>
  reloadServices?(forceRegister?: boolean, setItem?: string): void
  setSetupHold?(enabled: boolean): void
  app?: {
    loadLocalStorage?(key: string): unknown
    saveLocalStorage?(key: string, value: unknown): void
  }
}

export interface RemoteDestinationChangeOptions {
  // Mutates in-memory settings / local metadata for the new destination before persistence.
  // 在持久化前把内存设置与本地元数据改为新目标。
  apply: () => void
  // Whether the remote scope changed and stale sync state must be cleared after a durable save.
  // 远端范围是否变化，只有持久化成功后才清空旧同步状态。
  shouldReset: boolean
  setItem?: string
  // Explicitly clears an empty API token during durable persistence instead of keeping the
  // stored fallback token (used by intentional token clears such as high-risk SSO imports).
  // 持久化时显式清空空令牌，而不沿用存储兜底（用于 SSO 高危导入等有意清空令牌场景）。
  clearEmptyToken?: boolean
  // Same explicit-clear semantics for API URL and vault name; an explicit empty value must
  // overwrite the old stored fallback instead of reviving it on restart.
  // API 地址与库名采用同样的显式清除语义：显式空值必须覆盖旧存储兜底，避免重启后旧值复活。
  clearEmptyApi?: boolean
  clearEmptyVault?: boolean
  // Optional custom persistence path (e.g. imported-device acceptance) that must invoke
  // afterSave after the durable write succeeds and before reloading services.
  // 可选自定义持久化路径（例如导入设备确认），必须在落盘成功后、重载服务前调用 afterSave。
  persist?: (afterSave: () => void) => Promise<void>
}

export interface RemoteDestinationSnapshot {
  settings: Record<string, unknown>
  metadata: Map<TrackedMetadataField, unknown>
  setupHold: SetupHoldSnapshot
  wsSettingChange: boolean
}

export interface PastedConnectionConfig {
  api: string
  apiToken: string
  vault: string
}

const TRACKED_METADATA_KEYS: TrackedMetadataField[] = [
  "apiUrl",
  "apiToken",
  "vault",
  "internalExcludes",
  "autoRedirectEnabled",
  "wsPreProbeEnabled",
  "clientName",
]

type SetupHoldSnapshot =
  | { kind: "storage"; raw: unknown }
  | { kind: "getter"; value: boolean }
  | { kind: "none" }

const SETUP_HOLD_KEY = "fns-local-setup-hold"

function captureSetupHold(plugin: VaultNameSettingsOwner): SetupHoldSnapshot {
  const app = plugin.app
  if (app && typeof app.loadLocalStorage === "function" && typeof app.saveLocalStorage === "function") {
    return { kind: "storage", raw: app.loadLocalStorage(SETUP_HOLD_KEY) ?? null }
  }
  if (typeof plugin.setSetupHold === "function") {
    const owner = plugin as VaultNameSettingsOwner & { setupHold?: unknown; hold?: unknown }
    const value = typeof owner.setupHold === "boolean"
      ? owner.setupHold
      : typeof owner.hold === "boolean"
        ? owner.hold
        : false
    return { kind: "getter", value }
  }
  return { kind: "none" }
}

function restoreSetupHold(plugin: VaultNameSettingsOwner, snapshot: SetupHoldSnapshot): void {
  if (snapshot.kind === "storage") {
    const app = plugin.app
    if (!app || typeof app.loadLocalStorage !== "function" || typeof app.saveLocalStorage !== "function") return
    if ((app.loadLocalStorage(SETUP_HOLD_KEY) ?? null) !== snapshot.raw) {
      app.saveLocalStorage(SETUP_HOLD_KEY, snapshot.raw)
    }
    return
  }
  if (snapshot.kind === "getter" && typeof plugin.setSetupHold === "function") {
    const owner = plugin as VaultNameSettingsOwner & { setupHold?: unknown; hold?: unknown }
    const current = typeof owner.setupHold === "boolean"
      ? owner.setupHold
      : typeof owner.hold === "boolean"
        ? owner.hold
        : undefined
    if (current !== snapshot.value) plugin.setSetupHold(snapshot.value)
  }
}

function snapshotMetadata(plugin: VaultNameSettingsOwner): Map<TrackedMetadataField, unknown> {
  const snapshot = new Map<TrackedMetadataField, unknown>()
  const storage = plugin.localStorageManager
  if (typeof storage?.getMetadata !== "function") return snapshot
  for (const field of TRACKED_METADATA_KEYS) {
    try {
      snapshot.set(field, storage.getMetadata(field))
    } catch {
      // Ignore unreadable optional metadata; the original write path would fail too.
      // 忽略不可读的可选元数据；原写入路径同样会失败。
    }
  }
  return snapshot
}

function restoreMetadata(plugin: VaultNameSettingsOwner, snapshot: Map<TrackedMetadataField, unknown>): void {
  const storage = plugin.localStorageManager
  if (typeof storage?.setMetadata !== "function") return
  for (const [field, value] of snapshot) {
    let current: unknown
    try {
      current = typeof storage.getMetadata === "function" ? storage.getMetadata(field) : undefined
    } catch {
      current = undefined
    }
    if (current !== value) {
      try {
        storage.setMetadata(field, value)
      } catch {
        // Best-effort rollback; keep restoring the remaining in-memory state.
        // 尽力回滚；继续恢复其余内存状态。
      }
    }
  }
}

export function captureRemoteDestinationSnapshot(plugin: VaultNameSettingsOwner): RemoteDestinationSnapshot {
  return {
    settings: { ...(plugin.settings as unknown as Record<string, unknown>) },
    metadata: snapshotMetadata(plugin),
    setupHold: captureSetupHold(plugin),
    wsSettingChange: plugin.wsSettingChange,
  }
}

export function restoreRemoteDestinationSnapshot(
  plugin: VaultNameSettingsOwner,
  snapshot: RemoteDestinationSnapshot,
): void {
  const settingsRecord = plugin.settings as unknown as Record<string, unknown>
  for (const key of Object.keys(settingsRecord)) {
    if (!(key in snapshot.settings)) delete settingsRecord[key]
  }
  Object.assign(settingsRecord, snapshot.settings)
  restoreMetadata(plugin, snapshot.metadata)
  restoreSetupHold(plugin, snapshot.setupHold)
  plugin.wsSettingChange = snapshot.wsSettingChange
}

/**
 * Persist a remote-destination change transactionally: mutate, save durably, only then
 * clear remote sync state and reload services. Any failure before persistence restores
 * in-memory settings, tracked local metadata, setup hold and wsSettingChange.
 * 以事务方式提交远端目标变更：先修改并落盘，成功后才清空远端同步状态并重载服务；
 * 落盘前任何失败都会恢复内存设置、本地元数据、setup-hold 与 wsSettingChange。
 */
export async function commitRemoteDestinationChange(
  plugin: VaultNameSettingsOwner,
  options: RemoteDestinationChangeOptions,
): Promise<void> {
  const settingsRecord = plugin.settings as unknown as Record<string, unknown>
  const settingsSnapshot = { ...settingsRecord }
  const metadataSnapshot = snapshotMetadata(plugin)
  const setupHoldSnapshot = captureSetupHold(plugin)
  const wsSettingChangeBefore = plugin.wsSettingChange
  const saveOptions = options.clearEmptyToken || options.clearEmptyApi || options.clearEmptyVault
    ? {
        ...(options.clearEmptyToken ? { clearEmptyToken: true } : {}),
        ...(options.clearEmptyApi ? { clearEmptyApi: true } : {}),
        ...(options.clearEmptyVault ? { clearEmptyVault: true } : {}),
      }
    : undefined
  let persisted = false
  let resetDone = false

  const afterSave = () => {
    if (persisted) return
    persisted = true
    if (options.shouldReset && !resetDone) {
      resetDone = true
      resetRemoteSyncState(plugin)
    }
  }

  const rollback = () => {
    for (const key of Object.keys(settingsRecord)) {
      if (!(key in settingsSnapshot)) delete settingsRecord[key]
    }
    Object.assign(settingsRecord, settingsSnapshot)
    restoreMetadata(plugin, metadataSnapshot)
    restoreSetupHold(plugin, setupHoldSnapshot)
    plugin.wsSettingChange = wsSettingChangeBefore
  }

  try {
    options.apply()
    const setItem = options.setItem ?? ""
    if (options.persist) {
      await options.persist(afterSave)
    } else if (typeof plugin.saveSettings === "function" && typeof plugin.reloadServices === "function") {
      await plugin.saveSettings(saveOptions)
      afterSave()
      plugin.reloadServices(true, setItem)
    } else if (typeof plugin.saveAndReloadServices === "function") {
      await plugin.saveAndReloadServices(setItem, afterSave)
    } else if (typeof plugin.saveSettings === "function") {
      await plugin.saveSettings(saveOptions)
      afterSave()
    } else {
      throw new Error("Remote destination persistence unavailable")
    }
    // Stubs/custom paths that do not invoke the hook still represent a completed save.
    // 未调用 hook 的桩/自定义路径在 Promise 完成后同样视为保存成功。
    if (!persisted) afterSave()
  } catch (error) {
    if (!persisted) rollback()
    throw error
  }
}

// Cancel a debounced connection edit before an explicit connection action supersedes it.
// 显式连接操作前取消防抖中的连接编辑，避免旧输入稍后覆盖新配置。
function cancelPendingRemoteEdit(plugin: VaultNameSettingsOwner): void {
  plugin.settingTab?.cancelRemoteSave?.(true)
}

export async function updateVaultName(plugin: VaultNameSettingsOwner, value: string): Promise<void> {
  if (value === plugin.settings.vault) return
  cancelPendingRemoteEdit(plugin)

  await commitRemoteDestinationChange(plugin, {
    shouldReset: true,
    clearEmptyVault: value === "",
    apply: () => {
      plugin.settings.vault = value
    },
  })
}

export function parseConnectionConfig(text: string): PastedConnectionConfig | null {
  try {
    const parsedData: unknown = JSON.parse(text)
    if (typeof parsedData === "object" && parsedData !== null) {
      const record = parsedData as Record<string, unknown>
      if (
        typeof record.api === "string" &&
        typeof record.apiToken === "string" &&
        typeof record.vault === "string"
      ) {
        return { api: record.api, apiToken: record.apiToken, vault: record.vault }
      }
    }
  } catch {
    // Invalid JSON is treated as "no configuration info".
    // 非法 JSON 按“未检测到配置信息”处理。
  }
  return null
}

export async function applyPastedConnectionConfig(
  plugin: VaultNameSettingsOwner,
  config: PastedConnectionConfig,
): Promise<void> {
  cancelPendingRemoteEdit(plugin)
  const changed = plugin.settings.api !== config.api ||
    plugin.settings.apiToken !== config.apiToken ||
    plugin.settings.vault !== config.vault
  await commitRemoteDestinationChange(plugin, {
    shouldReset: changed,
    setItem: "api",
    // Pasted configs carry all three fields explicitly, so empty strings must clear old storage.
    // 粘贴配置显式携带全部三个字段，空字符串须清除旧存储值。
    clearEmptyToken: config.apiToken === "",
    clearEmptyApi: config.api === "",
    clearEmptyVault: config.vault === "",
    apply: () => {
      plugin.settings.api = config.api
      plugin.settings.apiToken = config.apiToken
      plugin.settings.vault = config.vault
    },
  })
}

// A different account on the same host can have a vault with the same name.
// Never send pending deletes or use comparison hashes from the previous destination.
export function resetRemoteSyncState(plugin: VaultNameSettingsOwner): void {
  // Cancel any active directional round before clearing destination watermarks/queues.
  // 在清空目标水位线与队列前，先取消可能仍活跃的单向同步轮次。
  const syncState = plugin.syncState
  if (syncState && (syncState.direction || syncState.activeSyncContext)) {
    if (typeof plugin.cancelActiveSyncRoundForDestinationChange === "function") {
      plugin.cancelActiveSyncRoundForDestinationChange()
    }
    // Defensive fallback for partial/mock owners: never leave a stale direction guard.
    // 对部分桩/模拟对象兜底：不得遗留旧的 direction 守卫。
    if (syncState.direction !== undefined) syncState.direction = undefined
    if (syncState.activeSyncContext) {
      try {
        syncState.activeSyncContext = null
      } catch {
        // Ignore read-only mock state; the reset below still overrides the metadata guard.
        // 忽略只读模拟状态；下方重置仍会显式绕过元数据守卫。
      }
    }
  }
  plugin.wsSettingChange = true
  plugin.websocket?.unRegister()
  plugin.eventManager?.clearPendingEvents()
  plugin.configManager?.clearPendingChanges()

  // 切换远端仓库名后清空本地同步基准、快照和待确认队列，防止旧仓库状态污染新仓库
  plugin.fileHashManager?.clearAll()
  plugin.configHashManager?.clearAll()
  plugin.folderSnapshotManager?.clearAll()

  const overrideGuard = { overrideDirectionGuard: true }
  const previous = Number(plugin.localStorageManager.getMetadata?.("conflictScopeTime"))
  const scope = Number.isSafeInteger(previous) ? Math.max(Date.now(), previous + 1) : Date.now()
  plugin.localStorageManager.setMetadata?.("conflictScopeTime", scope, overrideGuard)
  plugin.localStorageManager.setMetadata?.("lastSyncSuccessTime", 0, overrideGuard)
  plugin.localStorageManager.setMetadata?.("lastNoteSyncSuccessTime", 0, overrideGuard)
  plugin.localStorageManager.setMetadata?.("lastFileSyncSuccessTime", 0, overrideGuard)
  plugin.conflictChoices?.dispose()
  plugin.syncState?.conflictedPaths.clear()
  plugin.syncState?.newConflictedPathsThisRound.clear()
  if (plugin.syncState && "versionBlocked" in plugin.syncState) {
    plugin.syncState.versionBlocked = null
  }
  if (typeof plugin.app?.saveLocalStorage === "function") {
    for (const kind of ["note", "file", "setting", "folder"]) {
      try {
        plugin.app.saveLocalStorage(`fns-vnext-revs-${kind}`, null)
      } catch {
        // Ignore storage errors during destination reset
      }
    }
  }
  plugin.configConflictManager?.clearAll()
  plugin.statusBarManager?.updateConflictBadge()
  plugin.localStorageManager.clearSyncTime(overrideGuard)
  plugin.clearDownloadCommits?.()
  plugin.localStorageManager.clearPending?.("pendingNoteModifies")
  plugin.localStorageManager.clearPending?.("pendingUploadHashes")
  plugin.localStorageManager.clearPending?.("pendingConfigModifies")
  plugin.localStorageManager.clearPending?.("pendingDownloadCommits")

  if (plugin.pendingFileRenames) {
    if ("clear" in plugin.pendingFileRenames && typeof plugin.pendingFileRenames.clear === "function") {
      plugin.pendingFileRenames.clear()
    } else if ("length" in plugin.pendingFileRenames) {
      plugin.pendingFileRenames.length = 0
    }
  }
  plugin.pendingNoteRenames?.clear()
  plugin.pendingUploadHashes?.clear()
  plugin.pendingNoteModifies?.clear()
  plugin.pendingConfigModifies?.clear()
  plugin.pendingNoteDeleteAcks?.clear()
  plugin.pendingFileDeleteAcks?.clear()
  plugin.pendingConfigDeleteAcks?.clear()
  plugin.pendingDeleteNotePaths?.clear()
  plugin.pendingDeleteFilePaths?.clear()
  plugin.pendingDeleteFolderPaths?.clear()
  plugin.pendingDeleteConfigPaths?.clear()
  plugin.scannedNoteHashes?.clear()
  plugin.scannedFileHashes?.clear()
  plugin.scannedConfigHashes?.clear()
}

export interface RemoteConnectionPatch {
  api?: string
  apiToken?: string
}

/**
 * Debounced transactional scheduler for editing the API URL / token in settings.
 * Input mutations are coalesced, persisted durably via commitRemoteDestinationChange,
 * and rolled back with the old connection restored and an error callback on failure.
 * 设置中 API 地址/令牌编辑的防抖事务调度器：合并输入并通过 commitRemoteDestinationChange
 * 事务化落盘；失败时回滚并恢复旧连接，同时触发错误回调。
 */
export class RemoteConnectionSaveScheduler {
  private timer: number | null = null
  private pendingType: string | null = null
  // Only fields explicitly edited are stored, so an omitted field is never cleared or merged
  // with a stale fallback value. / 仅记录显式编辑字段，未提供字段不参与覆盖或拼接。
  private pending: RemoteConnectionPatch | null = null
  private chain: Promise<void> = Promise.resolve()
  private unregistered = false

  constructor(
    private plugin: VaultNameSettingsOwner,
    private onError?: (error: unknown) => void,
    private delayMs: number = 500,
  ) {}

  private isUnloaded(): boolean {
    return this.plugin.unloaded === true
  }

  /** Current effective value including unsaved pending edits. / 含未保存编辑的当前有效值 */
  pendingValue(field: "api" | "apiToken"): string {
    const value = this.pending?.[field]
    if (value !== undefined) return value
    return this.plugin.settings[field] ?? ""
  }

  schedule(patch: RemoteConnectionPatch, setItem: string): void {
    if (this.isUnloaded()) return
    // Stop sending to the previous destination during the debounce interval.
    // 防抖期间停止向旧目标发送消息。
    if (this.timer === null) {
      this.plugin.websocket?.unRegister()
      this.unregistered = true
    }
    const next: RemoteConnectionPatch = { ...(this.pending ?? {}) }
    if (patch.api !== undefined) next.api = patch.api
    if (patch.apiToken !== undefined) next.apiToken = patch.apiToken
    this.pending = next
    // 若待保存队列已包含 "api"，保留 "api" 以确保 runApi 同步刷新
    if (this.pendingType !== "api") this.pendingType = setItem
    if (this.timer !== null) window.clearTimeout(this.timer)
    this.timer = window.setTimeout(() => {
      this.timer = null
      void this.flush()
    }, this.delayMs)
  }

  async flush(): Promise<void> {
    if (this.timer !== null) {
      window.clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.pending) return this.chain
    // performFlush reports failures via onError; keep the returned promise settled so callers
    // can never trigger an unhandled rejection (e.g. hide/flush during unload).
    // performFlush 通过 onError 报告失败；返回的 Promise 始终保持已结算，避免未处理拒绝。
    const run = this.chain.then(() => this.performFlush()).catch(() => undefined)
    this.chain = run
    return run
  }

  private refreshView(): void {
    if (this.isUnloaded()) return
    try {
      this.plugin.settingTab?.refresh?.()
    } catch {
      // Best-effort UI refresh; persistence outcome is already reported.
      // 尽力刷新界面；持久化结果已另行报告。
    }
  }

  private async performFlush(): Promise<void> {
    const pending = this.pending
    const saveType = this.pendingType ?? ""
    this.pending = null
    this.pendingType = null
    if (!pending || this.isUnloaded()) return
    const hasApi = pending.api !== undefined
    const hasToken = pending.apiToken !== undefined
    const api = hasApi ? pending.api! : (this.plugin.settings.api ?? "")
    const apiToken = hasToken ? pending.apiToken! : (this.plugin.settings.apiToken ?? "")
    const changed =
      (hasApi && api !== (this.plugin.settings.api ?? "")) ||
      (hasToken && apiToken !== (this.plugin.settings.apiToken ?? ""))
    const clearEmptyApi = hasApi && api === ""
    const clearEmptyToken = hasToken && apiToken === ""
    try {
      await commitRemoteDestinationChange(this.plugin, {
        shouldReset: changed,
        setItem: saveType,
        clearEmptyToken,
        clearEmptyApi,
        apply: () => {
          if (hasApi) this.plugin.settings.api = api
          if (hasToken) this.plugin.settings.apiToken = apiToken
        },
      })
      this.unregistered = false
      // Sync the rebuilt settings UI with the committed values after a successful flush.
      // 成功落盘后刷新设置界面，使其与已提交值一致。
      this.refreshView()
    } catch (error) {
      if (this.isUnloaded()) return
      if (this.unregistered) {
        this.unregistered = false
        // Rollback restored the old in-memory settings/metadata; re-register that connection.
        // 回滚已恢复旧内存设置/元数据；重新注册旧连接。
        try {
          this.plugin.reloadServices?.(true, "api")
        } catch {
          // Best-effort reconnect; still report the persistence failure below.
          // 尽力重连；下方仍报告持久化失败。
        }
      }
      // Rollback also restored settings; refresh so the UI does not keep rejected input.
      // 回滚已恢复旧设置；刷新界面避免继续显示被拒绝的输入。
      this.refreshView()
      this.onError?.(error)
    }
  }

  cancel(restoreConnection: boolean = false): void {
    if (this.timer !== null) window.clearTimeout(this.timer)
    this.timer = null
    this.pending = null
    this.pendingType = null
    if (restoreConnection && this.unregistered && !this.isUnloaded()) {
      this.unregistered = false
      try {
        this.plugin.reloadServices?.(true, "api")
      } catch {
        // Best-effort old connection restoration on cancellation.
        // 取消时尽力恢复旧连接。
      }
    } else if (!restoreConnection) {
      this.unregistered = false
    }
  }
}
