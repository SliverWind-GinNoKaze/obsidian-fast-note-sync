interface ClearableCollection {
  clear(): void
}

interface VaultNameSettingsOwner {
  settings: { vault: string }
  wsSettingChange: boolean
  websocket?: { unRegister(): void }
  eventManager?: { clearPendingEvents(): void }
  configManager?: { clearPendingChanges(): void }
  syncState?: { conflictedPaths: ClearableCollection; newConflictedPathsThisRound: ClearableCollection }
  statusBarManager?: { updateConflictBadge(): void }
  configConflictManager?: { clearAll(): void }
  localStorageManager: {
    clearSyncTime(): void
    getMetadata?(field: "conflictScopeTime"): unknown
    setMetadata?(field: "conflictScopeTime" | "lastSyncSuccessTime" | "lastNoteSyncSuccessTime" | "lastFileSyncSuccessTime", value: number): void
    clearPending?(field: "pendingNoteModifies" | "pendingUploadHashes" | "pendingConfigModifies"): void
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
  saveAndReloadServices(): Promise<void>
}

export async function updateVaultName(plugin: VaultNameSettingsOwner, value: string): Promise<void> {
  if (value === plugin.settings.vault) return

  resetRemoteSyncState(plugin)
  plugin.settings.vault = value
  await plugin.saveAndReloadServices()
}

// A different account on the same host can have a vault with the same name.
// Never send pending deletes or use comparison hashes from the previous destination.
export function resetRemoteSyncState(plugin: VaultNameSettingsOwner): void {
  plugin.wsSettingChange = true
  plugin.websocket?.unRegister()
  plugin.eventManager?.clearPendingEvents()
  plugin.configManager?.clearPendingChanges()

  // 切换远端仓库名后清空本地同步基准、快照和待确认队列，防止旧仓库状态污染新仓库
  plugin.fileHashManager?.clearAll()
  plugin.configHashManager?.clearAll()
  plugin.folderSnapshotManager?.clearAll()

  const previous = Number(plugin.localStorageManager.getMetadata?.("conflictScopeTime"))
  const scope = Number.isSafeInteger(previous) ? Math.max(Date.now(), previous + 1) : Date.now()
  plugin.localStorageManager.setMetadata?.("conflictScopeTime", scope)
  plugin.localStorageManager.setMetadata?.("lastSyncSuccessTime", 0)
  plugin.localStorageManager.setMetadata?.("lastNoteSyncSuccessTime", 0)
  plugin.localStorageManager.setMetadata?.("lastFileSyncSuccessTime", 0)
  plugin.syncState?.conflictedPaths.clear()
  plugin.syncState?.newConflictedPathsThisRound.clear()
  plugin.configConflictManager?.clearAll()
  plugin.statusBarManager?.updateConflictBadge()
  plugin.localStorageManager.clearSyncTime()
  plugin.localStorageManager.clearPending?.("pendingNoteModifies")
  plugin.localStorageManager.clearPending?.("pendingUploadHashes")
  plugin.localStorageManager.clearPending?.("pendingConfigModifies")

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
