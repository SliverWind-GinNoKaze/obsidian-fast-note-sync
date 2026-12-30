import { TAbstractFile, Platform, TFile, TFolder, Menu, MenuItem, normalizePath, EventRef } from "obsidian";

import { noteModify, noteDelete, noteRename, noteDeleteByPath } from "../sync/operator_note";
import { fileModify, fileDelete, fileRename, fileDeleteByPath, hasPendingDownloadCommit } from "../sync/operator_file";
import { folderModify, folderDelete, folderRename, folderDeleteByPath, beginPendingDeleteTrack } from "../sync/operator_folder";
import { NoteHistoryModal } from "../../views/note-history/history-modal";
import { dump, isExternalDocumentPath, isLargeBinarySyncRisk, isPathExcluded, configIsPathExcluded, getConfigSyncCustomDirs, isPathInConfigSyncDirs } from "./helpers";
import { configShouldSyncFile } from "../sync/operator_config";
import { ShareModal } from "../../views/share-modal";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";

interface VaultWithRawEvent {
  on(name: "raw", callback: (path: string) => void): EventRef;
}

interface AdapterWithHiddenWatch {
  watchHiddenRecursive: (path: string) => Promise<void> | void;
}

function hasWatchHiddenRecursive(adapter: unknown): adapter is AdapterWithHiddenWatch {
  return (
    adapter !== null &&
    typeof adapter === "object" &&
    "watchHiddenRecursive" in adapter &&
    typeof (adapter as { watchHiddenRecursive?: unknown }).watchHiddenRecursive === "function"
  );
}

export class EventManager {
  private static readonly REGISTER_RETRY_INTERVAL_MS = 1000
  private static readonly MAX_REGISTER_RETRIES = 1800
  private static readonly AUTH_RETRY_INTERVAL_MS = 1500
  private static readonly MAX_AUTH_RETRIES = 40
  private static readonly WAKE_CHECK_INTERVAL_MS = 15000
  private static readonly WAKE_JUMP_THRESHOLD_MS = 45000
  private static readonly HIDDEN_FORCE_RECONNECT_MS = 45000
  // Give burst file/note deletes a short head start over parent folder deletes
  // when deleting a nested folder tree locally.
  private static readonly FOLDER_DELETE_BURST_DELAY_MS = 120

  private plugin: FastSync
  private rawEventTimers: Map<string, number> = new Map()
  private authRetryTimers = new Map<string, { timer: number; retry: () => void }>()
  // 同步轮次进行期间暂存的本地 vault 事件队列（按路径合并，避免与活跃同步竞态）
  private deferredVaultEvents: Map<string, () => void> = new Map()
  // Track which deferred entries are folder deletes so flushDeferredVaultEvents replays bottom-up
  private deferredFolderDeletePaths: Set<string> = new Set()
  // Hold active delete leases across debounce/defer/authRetry so parent folders wait for descendants
  private pendingDeleteLeases: Map<string, () => void> = new Map()
  // 保存待处理的重命名文件的路径，用于跳过同时触发的 modify 事件
  private pendingRenamePaths: Set<string> = new Set()
  // 追踪链式重命名的原始路径映射 (newPath -> originalOldPath)，用于 A -> B -> C 折叠为 A -> C
  private pendingRenameOrigin: Map<string, string> = new Map()
  private blurTimer: number | null = null
  private resumeTimer: number | null = null
  private wakeCheckTimer: number | null = null
  private lastWakeTickAt: number = 0
  private hiddenAt: number | null = null
  private pendingForceResume: boolean = false
  private registerRetryTimer: number | null = null
  private registerRetryCount: number = 0
  private isRegistered: boolean = false
  private cleanupRegistered: boolean = false
  private visibilityDocument: Document | null = null

  constructor(plugin: FastSync) {
    this.plugin = plugin
  }

  public registerEvents() {
    if (this.isRegistered) return

    if (!this.cleanupRegistered) {
      this.cleanupRegistered = true
      this.plugin.register(() => {
        dump("EventManager: cleaning up")
        this.stop()
        if (this.visibilityDocument) {
          window.removeEventListener("focus", this.onWindowFocus)
          window.removeEventListener("blur", this.onWindowBlur)
          this.visibilityDocument.removeEventListener("visibilitychange", this.onVisibilityChange)
          window.removeEventListener("online", this.onOnline)
          window.removeEventListener("offline", this.onOffline)
          this.visibilityDocument = null
        }
      })
    }

    // 哈希表未就绪时定时重试，而非永久放弃事件注册
    if (!this.plugin.fileHashManager || !this.plugin.fileHashManager.isReady()) {
      if (this.registerRetryCount >= EventManager.MAX_REGISTER_RETRIES) {
        dump("EventManager: 文件哈希管理器等待超时，停止重试事件注册")
        return
      }
      if (this.registerRetryTimer === null) {
        this.registerRetryCount++
        dump(`EventManager: 文件哈希管理器未就绪, 安排第 ${this.registerRetryCount} 次重试注册`)
        this.registerRetryTimer = window.setTimeout(() => {
          this.registerRetryTimer = null
          this.registerEvents()
        }, EventManager.REGISTER_RETRY_INTERVAL_MS)
      }
      return
    }

    if (this.registerRetryTimer !== null) {
      window.clearTimeout(this.registerRetryTimer)
      this.registerRetryTimer = null
    }
    this.registerRetryCount = 0
    this.isRegistered = true

    const { app } = this.plugin

    // --- Vault Events ---
    this.plugin.registerEvent(app.vault.on("create", this.watchModify))
    this.plugin.registerEvent(app.vault.on("modify", this.watchModify))
    this.plugin.registerEvent(app.vault.on("delete", this.watchDelete))
    this.plugin.registerEvent(app.vault.on("rename", this.watchRename))
    this.plugin.registerEvent((app.vault as unknown as VaultWithRawEvent).on("raw", this.watchRaw))

    // --- Workspace Events ---
    this.plugin.registerEvent(app.workspace.on("file-menu", this.watchFileMenu))

    // --- Window / Document Events ---
    window.addEventListener("focus", this.onWindowFocus)
    window.addEventListener("blur", this.onWindowBlur)
    // Keep the registration target for cleanup even if focus changes.
    // 焦点切换后仍须从原文档移除监听器。
    this.visibilityDocument = activeDocument
    this.visibilityDocument.addEventListener("visibilitychange", this.onVisibilityChange)
    window.addEventListener("online", this.onOnline)
    window.addEventListener("offline", this.onOffline)
    this.startWakeDetector()

    // --- Custom Hidden Config Sync Dirs (Issue #288) ---
    this.watchCustomHiddenDirs()
  }

  /**
   * 为自定义配置同步中的隐藏目录 (如 .agents) 启用递归文件监听 (桌面端 adapter 支持时)
   */
  public watchCustomHiddenDirs(): void {
    if (!this.plugin.settings.configSyncEnabled) return
    const adapter = this.plugin.app.vault.adapter
    if (!hasWatchHiddenRecursive(adapter)) return

    const customDirs = getConfigSyncCustomDirs(this.plugin)
    for (const dir of customDirs) {
      const normalizedDir = normalizePath(dir)
      const hasHiddenSegment = normalizedDir.split("/").some((segment) => segment.startsWith("."))
      if (!hasHiddenSegment) continue

      void (async () => {
        try {
          if (await adapter.exists(normalizedDir)) {
            await adapter.watchHiddenRecursive(normalizedDir)
            dump(`EventManager: watching hidden config sync dir: ${normalizedDir}`)
          }
        } catch (error) {
          dump(`EventManager: failed to watch hidden config dir ${normalizedDir}`, error)
        }
      })()
    }
  }

  private holdDeleteLease(path: string): void {
    const normalized = normalizePath(path)
    if (!normalized || this.pendingDeleteLeases.has(normalized)) return
    const release = typeof beginPendingDeleteTrack === "function"
      ? beginPendingDeleteTrack(this.plugin, normalized)
      : undefined
    if (release) {
      this.pendingDeleteLeases.set(normalized, release)
    }
  }

  private releaseDeleteLease(path: string): void {
    const normalized = normalizePath(path)
    if (!normalized) return
    const release = this.pendingDeleteLeases.get(normalized)
    if (release) {
      this.pendingDeleteLeases.delete(normalized)
      release()
    }
  }

  private clearAllDeleteLeases(): void {
    for (const release of Array.from(this.pendingDeleteLeases.values())) {
      release()
    }
    this.pendingDeleteLeases.clear()
  }

  // Delayed edits and authentication retries belong to the previous remote.
  public clearPendingEvents() {
    this.rawEventTimers.forEach((timer) => window.clearTimeout(timer))
    this.rawEventTimers.clear()
    this.authRetryTimers.forEach(({ timer }) => window.clearTimeout(timer))
    this.authRetryTimers.clear()
    this.deferredVaultEvents.clear()
    this.deferredFolderDeletePaths.clear()
    this.clearAllDeleteLeases()
    this.pendingRenamePaths.clear()
    this.pendingRenameOrigin.clear()
  }

  /**
   * 停止所有定时器并清除任务状态
   * Stop all timers and clear task status
   */
  public stop() {
    this.clearPendingEvents()
    this.stopWakeDetector()
    this.hiddenAt = null
    this.pendingForceResume = false
    if (this.registerRetryTimer !== null) {
      window.clearTimeout(this.registerRetryTimer)
      this.registerRetryTimer = null
    }
    if (this.blurTimer !== null) {
      window.clearTimeout(this.blurTimer)
      this.blurTimer = null
    }
    if (this.resumeTimer !== null) {
      window.clearTimeout(this.resumeTimer)
      this.resumeTimer = null
    }
  }

  private startWakeDetector() {
    this.stopWakeDetector()
    this.lastWakeTickAt = Date.now()
    this.wakeCheckTimer = window.setInterval(this.onWakeCheckTick, EventManager.WAKE_CHECK_INTERVAL_MS)
  }

  private stopWakeDetector() {
    if (this.wakeCheckTimer !== null) {
      window.clearInterval(this.wakeCheckTimer)
      this.wakeCheckTimer = null
    }
  }

  private onWakeCheckTick = () => {
    const now = Date.now()
    const elapsed = now - this.lastWakeTickAt
    this.lastWakeTickAt = now
    if (elapsed > EventManager.WAKE_JUMP_THRESHOLD_MS) {
      dump(`EventManager: clock jump detected (${elapsed}ms), forcing WebSocket reconnect`)
      this.triggerForceReconnect("wake-clock-jump")
    }
  }

  private triggerForceReconnect(reason: string) {
    if (this.resumeTimer !== null) {
      window.clearTimeout(this.resumeTimer)
      this.resumeTimer = null
    }
    this.hiddenAt = null
    this.pendingForceResume = false
    if (this.wakeCheckTimer !== null) {
      this.lastWakeTickAt = Date.now()
    }
    const ws = this.plugin.websocket
    if (!ws) return
    if (typeof ws.forceReconnect === "function") {
      ws.forceReconnect(reason)
    } else if (typeof ws.forceReconnectStalledSync === "function") {
      ws.forceReconnectStalledSync()
    } else {
      ws.triggerReconnect()
    }
  }

  /**
   * 回到前台后的重连：focus 与 visibilitychange 通常会连着各触发一次，
   * 默认等待 1 秒，移动端实验模式等待 80 毫秒。若后台停留 >= 45 秒（可能存在半开僵尸连接）则强制重连；
   * 若仅短暂切换前台且连接存活，则保持现有健康连接，避免一次切前台触发两轮同步。
   * Foreground resume reconnect: focus and visibilitychange usually both fire, so debounce
   * for 1s (80ms on mobile with fast resume enabled). Force reconnect if hidden/blurred >= 45s
   * (OS freeze / NAT drop risk), otherwise keep a healthy live socket — one resume, one sync.
   */
  private scheduleResumeReconnect(source: string) {
    if (this.blurTimer !== null) {
      window.clearTimeout(this.blurTimer)
      this.blurTimer = null
    }
    if (this.hiddenAt !== null) {
      const hiddenDuration = Date.now() - this.hiddenAt
      if (hiddenDuration >= EventManager.HIDDEN_FORCE_RECONNECT_MS) {
        this.pendingForceResume = true
      }
      this.hiddenAt = null
    }
    if (this.resumeTimer !== null) window.clearTimeout(this.resumeTimer)
    this.resumeTimer = window.setTimeout(() => {
      this.resumeTimer = null
      const shouldForce = this.pendingForceResume
      this.pendingForceResume = false
      if (shouldForce) {
        dump(`Resume reconnect (${source}): hidden >= ${EventManager.HIDDEN_FORCE_RECONNECT_MS}ms, forcing reconnect`)
        this.triggerForceReconnect(`resume-${source}`)
        return
      }
      if (this.plugin.websocket?.isConnected()) {
        dump(`Resume reconnect skipped (${source}): connection still alive`)
        return
      }
      this.plugin.websocket?.triggerReconnect()
    }, Platform.isMobile && this.plugin.settings.fastMobileResume ? 80 : 1000)
  }

  private onOnline = () => {
    dump(`Network restored (Event).`)
    this.triggerForceReconnect("online")
  }

  private onOffline = () => {
    dump(`Network lost (Event).`)
    if (this.plugin.websocket) {
      this.plugin.websocket.unRegister()
    }
  }

  private onWindowFocus = () => {
    if (Platform.isMobile) {
      dump("Obsidian Mobile Focus")
      if (this.blurTimer !== null) {
        window.clearTimeout(this.blurTimer)
        this.blurTimer = null
        dump("Obsidian Mobile Focus (Timer cancelled)")
      }
      dump("Obsidian Mobile Plugin Focus")
      // 回到前台重置退避计数器并重连（与 visibilitychange 合并去抖）
      // Reset backoff counter and reconnect on foreground (debounced with visibilitychange)
      this.scheduleResumeReconnect("focus")
    }
  }

  private onWindowBlur = () => {
    dump("Obsidian Mobile Blur")
    if (Platform.isMobile) {
      if (this.hiddenAt === null) {
        this.hiddenAt = Date.now()
      }
      if (this.plugin.settings.mobileBlurPauseEnabled) {
        dump("Obsidian Mobile Plugin Blur (Waiting 30s)")
        if (this.blurTimer !== null) window.clearTimeout(this.blurTimer)
        this.blurTimer = window.setTimeout(() => {
          dump("Obsidian Mobile Blur (Executing)")
          this.plugin.websocket?.unRegister()
          this.blurTimer = null
        }, 30000)
      }
    }
  }

  private onVisibilityChange = () => {
    if (this.visibilityDocument?.visibilityState === "hidden") {
      if (this.hiddenAt === null) {
        this.hiddenAt = Date.now()
      }
      if (this.plugin.settings.autoPauseMinimized) {
        dump("Obsidian 已最小化，自动暂停同步")
        this.plugin.websocket?.unRegister()
      }
    } else {
      if (this.blurTimer !== null) {
        window.clearTimeout(this.blurTimer)
        this.blurTimer = null
      }
      // 恢复可见时重置退避计数器并重连（与 focus 合并去抖）
      // Reset backoff counter and reconnect when visible again (debounced with focus)
      this.scheduleResumeReconnect("visibilitychange")
      // 恢复前台时刷新分享状态（覆盖短暂后台期间其他设备变更分享的场景）
      // Refresh share state on foreground resume (covers share changes by other devices during brief background)
      void this.plugin.shareIndicatorManager?.syncWithServer()
    }
  }

  public flushAuthRetries() {
    // Snapshot only this connection's pending events. A retry can replace another key.
    for (const { timer, retry } of Array.from(this.authRetryTimers.values())) {
      window.clearTimeout(timer)
      try { retry() } catch (error) { dump("Auth retry failed", error) }
    }
  }

  /**
   * Discard queued offline auth retries once a full reconnect sync round takes over,
   * preventing stale offline renames/deletes from being deferred and replayed after handleSync finishes.
   */
  public discardAuthRetriesForSync() {
    for (const [key, { timer }] of Array.from(this.authRetryTimers.entries())) {
      window.clearTimeout(timer)
      this.authRetryTimers.delete(key)
      this.releaseDeleteLease(key)
      this.pendingRenameOrigin.delete(key)
      this.pendingRenamePaths.delete(key)
    }
  }

  public hasDeferredRenameOrigin(path: string): boolean {
    const normalized = normalizePath(path)
    if (!normalized || this.deferredVaultEvents.size === 0 || this.pendingRenameOrigin.size === 0) return false
    for (const [target, origin] of this.pendingRenameOrigin) {
      if (this.deferredVaultEvents.has(target) && normalizePath(origin) === normalized) {
        return true
      }
    }
    return false
  }

  public hasDeferredRenameTarget(path: string): boolean {
    const normalized = normalizePath(path)
    if (!normalized || this.deferredVaultEvents.size === 0 || this.pendingRenameOrigin.size === 0) return false
    for (const target of this.pendingRenameOrigin.keys()) {
      if (this.deferredVaultEvents.has(target) && normalizePath(target) === normalized) {
        return true
      }
    }
    return false
  }

  public flushDeferredVaultEvents(): void {
    if (
      this.plugin.isSyncing ||
      this.plugin.syncState?.direction ||
      this.plugin.websocket?.oneWayPending ||
      !this.plugin.websocket?.isAuth ||
      this.plugin.settings.manualSyncEnabled ||
      this.plugin.settings.readonlySyncEnabled
    ) {
      return
    }
    if (this.deferredVaultEvents.size === 0) return

    const folderDeletes = new Set(this.deferredFolderDeletePaths)
    this.deferredFolderDeletePaths.clear()
    const entries = Array.from(this.deferredVaultEvents.entries())
    this.deferredVaultEvents.clear()
    // Replay non-folder-delete events first, and folder deletes deepest-first
    // so nested folder trees retire bottom-up cleanly.
    entries.sort(([pathA], [pathB]) => {
      const isFolderA = folderDeletes.has(pathA)
      const isFolderB = folderDeletes.has(pathB)
      if (isFolderA !== isFolderB) return isFolderA ? 1 : -1
      if (isFolderA && isFolderB) {
        const depthDiff = normalizePath(pathB).split("/").length - normalizePath(pathA).split("/").length
        if (depthDiff !== 0) return depthDiff
      }
      return 0
    })
    dump(`EventManager: flushing ${entries.length} deferred vault event(s)`)
    for (const [path, replay] of entries) {
      try {
        replay()
      } catch (error) {
        dump(`EventManager: deferred vault event failed for ${path}`, error)
      }
    }
  }

  private shouldDeferVaultEvent(): boolean {
    return Boolean(this.plugin.isSyncing && !this.plugin.syncState?.direction)
  }

  private isExternalPath(path: string): boolean {
    return typeof isExternalDocumentPath === "function" && isExternalDocumentPath(path)
  }

  private deferModify(file: TAbstractFile, ctx?: unknown): void {
    const path = file.path
    if (this.isExternalPath(path)) return
    this.releaseDeleteLease(path)
    this.deferredFolderDeletePaths.delete(path)
    if (this.plugin.isIgnoredFile?.(path)) {
      this.deferredVaultEvents.delete(path)
      this.clearAuthRetryTimer(path)
      return
    }
    this.clearTimer(path)
    dump(`EventManager: sync in progress, deferring modify for ${path}`)
    this.deferredVaultEvents.set(path, () => {
      const vault = this.plugin.app?.vault
      const currentFile: TAbstractFile | null = vault && typeof vault.getAbstractFileByPath === "function"
        ? vault.getAbstractFileByPath(path)
        : file
      if (!currentFile) {
        dump(`EventManager: deferred modify skipped (file no longer exists): ${path}`)
        return
      }
      this.watchModify(currentFile, ctx)
    })
  }

  private deferDelete(file: TAbstractFile, ctx?: unknown): void {
    if (this.isExternalPath(file.path)) return
    const normalizedPath = normalizePath(file.path)
    if (this.plugin.isIgnoredFile?.(file.path) || this.plugin.lastSyncPathDeleted?.has(normalizedPath)) return
    const path = file.path
    const origin = this.pendingRenameOrigin.get(path)
    this.clearTimer(path)
    if (origin && origin !== path) {
      this.deferredVaultEvents.delete(path)
      this.deferredFolderDeletePaths.delete(path)
      this.releaseDeleteLease(path)
      this.holdDeleteLease(origin)
      if (file instanceof TFolder) this.deferredFolderDeletePaths.add(origin)
      dump(`EventManager: sync in progress, collapsing deferred rename+delete (${origin} -> ${path}) to delete ${origin}`)
      this.deferredVaultEvents.set(origin, () => {
        const normalizedOrigin = normalizePath(origin)
        if (this.plugin.isIgnoredFile?.(origin) || this.plugin.lastSyncPathDeleted?.has(normalizedOrigin)) {
          this.releaseDeleteLease(origin)
          return
        }
        if (this.plugin.app?.vault?.getAbstractFileByPath?.(origin)) {
          this.releaseDeleteLease(origin)
          dump(`EventManager: deferred rename+delete skipped (origin recreated): ${origin}`)
          return
        }
        void (async () => {
          try {
            if (file instanceof TFile) {
              if (this.isMarkdownPath(origin)) await noteDeleteByPath(origin, this.plugin)
              else await fileDeleteByPath(origin, this.plugin)
            } else if (file instanceof TFolder) {
              await folderDeleteByPath(origin, this.plugin)
            }
          } finally {
            this.releaseDeleteLease(origin)
          }
        })()
      })
      return
    }
    this.holdDeleteLease(path)
    if (file instanceof TFolder) this.deferredFolderDeletePaths.add(path)
    dump(`EventManager: sync in progress, deferring delete for ${path}`)
    this.deferredVaultEvents.set(path, () => {
      if (this.plugin.isIgnoredFile?.(path) || this.plugin.lastSyncPathDeleted?.has(normalizedPath)) {
        this.releaseDeleteLease(path)
        return
      }
      if (this.plugin.app?.vault?.getAbstractFileByPath?.(path)) {
        this.releaseDeleteLease(path)
        dump(`EventManager: deferred delete skipped (path recreated during sync): ${path}`)
        return
      }
      this.watchDelete(file, ctx)
    })
  }

  private deferRename(file: TAbstractFile, effectiveOldPath: string, ctx?: unknown): void {
    const newPath = file.path
    if (this.isExternalPath(newPath)) return
    if (this.isExternalPath(effectiveOldPath)) {
      this.deferModify(file, ctx)
      return
    }
    this.pendingRenameOrigin.set(newPath, effectiveOldPath)
    this.pendingRenamePaths.add(newPath)
    dump(`EventManager: sync in progress, deferring rename for ${effectiveOldPath} -> ${newPath}`)
    this.deferredVaultEvents.set(newPath, () => {
      const origin = this.pendingRenameOrigin.get(newPath) ?? effectiveOldPath
      this.pendingRenameOrigin.delete(newPath)
      this.pendingRenamePaths.delete(newPath)
      const vault = this.plugin.app?.vault
      const currentFile: TAbstractFile | null = vault && typeof vault.getAbstractFileByPath === "function"
        ? vault.getAbstractFileByPath(newPath)
        : file
      if (!currentFile) {
        dump(`EventManager: deferred rename skipped (target no longer exists): ${origin} -> ${newPath}`)
        return
      }
      if (vault && typeof vault.getAbstractFileByPath === "function" && vault.getAbstractFileByPath(origin)) {
        // 源路径在同步期间被重新创建：不能发送 rename（否则会覆盖/误重命名新文件），
        // 但目标路径是新出现的本地文件，必须补发 modify/create 事件，避免同步丢失。
        // Origin was recreated during sync: do not send a rename (that could clobber
        // the new file), but the target path is a new local file and must still emit
        // a modify/create event so uploads are not lost.
        dump(`EventManager: deferred rename replayed as modify (origin restored during sync): ${origin} -> ${newPath}`)
        if (this.plugin.isIgnoredFile?.(newPath) || this.plugin.lastSyncPathRenamed?.has(normalizePath(newPath))) {
          return
        }
        this.watchModify(currentFile, ctx)
        return
      }
      this.watchRename(currentFile, origin, ctx)
    })
  }

  private clearAuthRetryTimer(key: string) {
    const existing = this.authRetryTimers.get(key)
    if (existing !== undefined) {
      window.clearTimeout(existing.timer)
      this.authRetryTimers.delete(key)
    }
  }

  private scheduleAuthRetry(key: string, action: () => void, attempt: number = 0) {
    this.clearAuthRetryTimer(key)
    if (attempt >= EventManager.MAX_AUTH_RETRIES) {
      dump(`EventManager: auth retry limit reached, dropping queued event for ${key}`)
      this.releaseDeleteLease(key)
      this.pendingRenameOrigin.delete(key)
      return
    }
    const retry = () => {
      if (this.authRetryTimers.get(key)?.retry !== retry) return
      this.authRetryTimers.delete(key)
      // 重试时重新校验同步模式设置
      if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) {
        this.releaseDeleteLease(key)
        this.pendingRenameOrigin.delete(key)
        return
      }
      if (!this.plugin.websocket?.isAuth || this.plugin.websocket.oneWayPending || this.plugin.syncState.direction) {
        this.scheduleAuthRetry(key, action, attempt + 1)
        return
      }
      action()
    }
    const timer = window.setTimeout(retry, EventManager.AUTH_RETRY_INTERVAL_MS)
    this.authRetryTimers.set(key, { timer, retry })
  }

  private isMarkdownPath(path: string): boolean {
    return path.toLowerCase().endsWith(".md")
  }

  private extractExtension(path: string): string {
    const baseName = path.split(/[\\/]/).pop() ?? ""
    const dotIndex = baseName.lastIndexOf(".")
    if (dotIndex <= 0 || dotIndex === baseName.length - 1) return ""
    return baseName.substring(dotIndex + 1).toLowerCase()
  }

  private watchModify = (file: TAbstractFile, ctx?: unknown) => {
    if (this.isExternalPath(file.path)) return
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return
    this.releaseDeleteLease(file.path)
    this.deferredFolderDeletePaths.delete(file.path)

    // 内部写入/同步落盘产生的事件必须在排队 authRetry 之前拦截，并清除可能过期的延迟删除
    if (this.plugin.isIgnoredFile?.(file.path)) {
      this.deferredVaultEvents.delete(file.path)
      this.clearAuthRetryTimer(file.path)
      return
    }

    if (this.plugin.syncOutbox && file instanceof TFile && (this.isMarkdownPath(file.path) || !isLargeBinarySyncRisk(file.stat?.size ?? 0, this.plugin))) this.plugin.syncOutbox?.edit(file.path)
    else if (file instanceof TFolder) this.plugin.syncOutbox?.edit(file.path, undefined, "folder")
    // 检查 WebSocket 认证状态：未认证时排队重试，避免断连/重连瞬间静默丢事件
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      dump(`EventManager: WebSocket not authenticated, queuing modify retry for ${file.path}`)
      this.scheduleAuthRetry(file.path, () => this.watchModify(file, ctx))
      return
    }
    this.clearAuthRetryTimer(file.path)

    // A live write cannot be sent in a pull. Re-read the path in normal sync instead.
    if (this.plugin.syncState?.direction === "pull" && file instanceof TFile) {
      if (!isPathExcluded(file.path, this.plugin)) this.plugin.syncState.pullChanges?.add(file.path)
      return
    }

    // 重命名会同时触发 rename 和 modify 事件，但只需要发送 rename 消息即可完成处理，因此跳过 modify 事件
    if (this.pendingRenamePaths.has(file.path)) {
      dump(`Modify skipped due to pending rename: ${file.path}`)
      return
    }

    if (this.shouldDeferVaultEvent()) {
      this.deferModify(file, ctx)
      return
    }
    this.deferredVaultEvents.delete(file.path)

    this.runWithDelay(file.path, async () => {
      if (this.shouldDeferVaultEvent()) {
        this.deferModify(file, ctx)
        return
      }
      if (file instanceof TFile) {
        if (this.isMarkdownPath(file.path)) {
          await noteModify(file, this.plugin, true)
        } else {
          await fileModify(file, this.plugin, true)
        }
      } else if (file instanceof TFolder) {
        await folderModify(file, this.plugin, true)
      }
    })
  }

  private watchDelete = (file: TAbstractFile, ctx?: unknown) => {
    if (this.isExternalPath(file.path)) return
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return

    // 内部删除（如云预览自动清理本地副本、远端删除、单向拉取清理）必须在排队 authRetry 前拦截，
    // 否则在断连瞬间进入 authRetry 并在忽略窗口过期后反向删除云端副本
    const normalizedPath = normalizePath(file.path)
    if (this.plugin.isIgnoredFile?.(file.path) || this.plugin.lastSyncPathDeleted?.has(normalizedPath)) {
      this.clearAuthRetryTimer(file.path)
      this.deferredVaultEvents.delete(file.path)
      this.deferredFolderDeletePaths.delete(file.path)
      this.releaseDeleteLease(file.path)
      return
    }

    if (file instanceof TFile) this.plugin.syncOutbox?.remove(normalizedPath)
    else if (file instanceof TFolder) this.plugin.syncOutbox?.remove(normalizedPath, "folder")
    // 检查 WebSocket 认证状态：未认证时若未开启离线删除同步，不得把离线删除排队成重连后的在线删除（应由重连同步从远端恢复）
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      if (!this.plugin.settings.offlineDeleteSyncEnabled) {
        this.releaseDeleteLease(file.path)
        dump(`EventManager: WebSocket offline & offlineDeleteSyncEnabled=false, skipping delete retry for ${file.path}`)
        return
      }
      this.holdDeleteLease(file.path)
      dump(`EventManager: WebSocket not authenticated, queuing delete retry for ${file.path}`)
      this.scheduleAuthRetry(file.path, () => this.watchDelete(file, ctx))
      return
    }
    this.clearAuthRetryTimer(file.path)

    if (this.plugin.syncState?.direction === "pull") {
      this.releaseDeleteLease(file.path)
      const changes = this.plugin.syncState.pullChanges
      if (changes && file instanceof TFile && !isPathExcluded(file.path, this.plugin)) changes.add(file.path)
      return
    }

    if (this.shouldDeferVaultEvent()) {
      this.deferDelete(file, ctx)
      return
    }
    this.deferredVaultEvents.delete(file.path)
    this.deferredFolderDeletePaths.delete(file.path)

    const deleteDelay = file instanceof TFolder ? EventManager.FOLDER_DELETE_BURST_DELAY_MS : 0
    const renameOrigin = this.pendingRenameOrigin.get(file.path)
    this.pendingRenameOrigin.delete(file.path)
    this.pendingRenamePaths.delete(file.path)
    if (renameOrigin && renameOrigin !== file.path) {
      this.clearTimer(file.path)
      this.releaseDeleteLease(file.path)
      this.holdDeleteLease(renameOrigin)
      dump(`EventManager: collapsing pending rename+delete (${renameOrigin} -> ${file.path}) to delete ${renameOrigin}`)
      this.runWithDelay(renameOrigin, async () => {
        let redeferred = false
        try {
          if (this.shouldDeferVaultEvent()) {
            redeferred = true
            if (file instanceof TFolder) this.deferredFolderDeletePaths.add(renameOrigin)
            this.deferredVaultEvents.set(renameOrigin, () => {
              const normalizedOrigin = normalizePath(renameOrigin)
              if (this.plugin.isIgnoredFile?.(renameOrigin) || this.plugin.lastSyncPathDeleted?.has(normalizedOrigin)) {
                this.releaseDeleteLease(renameOrigin)
                return
              }
              if (this.plugin.app?.vault?.getAbstractFileByPath?.(renameOrigin)) {
                this.releaseDeleteLease(renameOrigin)
                return
              }
              void (async () => {
                try {
                  if (file instanceof TFile) {
                    if (this.isMarkdownPath(renameOrigin)) await noteDeleteByPath(renameOrigin, this.plugin)
                    else await fileDeleteByPath(renameOrigin, this.plugin)
                  } else if (file instanceof TFolder) {
                    await folderDeleteByPath(renameOrigin, this.plugin)
                  }
                } finally {
                  this.releaseDeleteLease(renameOrigin)
                }
              })()
            })
            return
          }
          if (this.plugin.app?.vault?.getAbstractFileByPath?.(renameOrigin)) return
          if (file instanceof TFile) {
            if (this.isMarkdownPath(renameOrigin)) await noteDeleteByPath(renameOrigin, this.plugin)
            else await fileDeleteByPath(renameOrigin, this.plugin)
          } else if (file instanceof TFolder) {
            await folderDeleteByPath(renameOrigin, this.plugin)
          }
        } finally {
          if (!redeferred) this.releaseDeleteLease(renameOrigin)
        }
      }, deleteDelay)
      return
    }

    this.holdDeleteLease(file.path)
    this.runWithDelay(file.path, async () => {
      let redeferred = false
      try {
        if (this.shouldDeferVaultEvent()) {
          redeferred = true
          this.deferDelete(file, ctx)
          return
        }
        if (file instanceof TFile) {
          if (this.isMarkdownPath(file.path)) {
            await noteDelete(file, this.plugin, true)
          } else {
            await fileDelete(file, this.plugin, true)
          }
        } else if (file instanceof TFolder) {
          await folderDelete(file, this.plugin, true)
        }
      } finally {
        if (!redeferred) this.releaseDeleteLease(file.path)
      }
    }, deleteDelay)
  }

  private watchRename = (file: TAbstractFile, oldFile: string, ctx?: unknown) => {
    if (this.isExternalPath(file.path)) return
    if (this.isExternalPath(oldFile)) {
      // 用户主动把外部文档导入库内后，按新建/修改纳入同步范围
      this.watchModify(file, ctx)
      return
    }
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return
    this.releaseDeleteLease(file.path)
    this.deferredFolderDeletePaths.delete(file.path)

    const normalizedNewPath = normalizePath(file.path)
    const normalizedOldPath = normalizePath(oldFile)
    const movingDownload = this.plugin.syncOutbox && file instanceof TFile &&
      !this.isMarkdownPath(file.path) && hasPendingDownloadCommit(this.plugin, normalizedOldPath)
    if (
      this.plugin.isIgnoredFile?.(file.path) ||
      this.plugin.lastSyncPathRenamed?.has(normalizedNewPath) ||
      (!movingDownload && this.plugin.isIgnoredFile?.(oldFile)) ||
      this.plugin.lastSyncPathDeleted?.has(normalizedOldPath)
    ) {
      this.clearAuthRetryTimer(oldFile)
      this.clearAuthRetryTimer(file.path)
      return
    }

    if (file instanceof TFolder && this.plugin.syncOutbox?.moveFolder(file, normalizedOldPath)) return
    if (file instanceof TFile && (this.isMarkdownPath(normalizedOldPath) === this.isMarkdownPath(normalizedNewPath))) {
      this.plugin.syncOutbox?.move(normalizedOldPath, normalizedNewPath)
      if (movingDownload && this.plugin.syncOutbox?.protected(normalizedNewPath)) return
    }
    // 解析链式重命名起点 (A -> B -> C 折叠为 A -> C)
    const effectiveOldPath = this.pendingRenameOrigin.get(oldFile) ?? oldFile

    // 检查 WebSocket 认证状态：未认证时排队重试，并保留链式重命名起点
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      this.clearAuthRetryTimer(oldFile)
      this.pendingRenameOrigin.delete(oldFile)
      if (effectiveOldPath === file.path) {
        this.clearAuthRetryTimer(file.path)
        return
      }
      this.pendingRenameOrigin.set(file.path, effectiveOldPath)
      dump(`EventManager: WebSocket not authenticated, queuing rename retry for ${effectiveOldPath} -> ${file.path}`)
      this.scheduleAuthRetry(file.path, () => {
        const origin = this.pendingRenameOrigin.get(file.path) ?? effectiveOldPath
        this.pendingRenameOrigin.delete(file.path)
        this.watchRename(file, origin, ctx)
      })
      return
    }

    if (this.plugin.syncState?.direction === "pull") {
      const changes = this.plugin.syncState.pullChanges
      if (changes && file instanceof TFile) {
        if (!isPathExcluded(file.path, this.plugin)) changes.add(file.path)
        if (effectiveOldPath && !isPathExcluded(effectiveOldPath, this.plugin)) changes.add(effectiveOldPath)
      }
      this.clearAuthRetryTimer(oldFile)
      this.clearAuthRetryTimer(file.path)
      return
    }

    if (this.shouldDeferVaultEvent()) {
      const normalizedNewPath = normalizePath(file.path)
      if (this.plugin.isIgnoredFile?.(file.path) || this.plugin.lastSyncPathRenamed?.has(normalizedNewPath)) {
        return
      }
      this.clearAuthRetryTimer(oldFile)
      this.clearAuthRetryTimer(file.path)
      this.clearTimer(oldFile)
      this.clearTimer(file.path)
      this.pendingRenameOrigin.delete(oldFile)
      this.pendingRenamePaths.delete(oldFile)
      this.deferredVaultEvents.delete(oldFile)
      this.deferredVaultEvents.delete(file.path)
      if (effectiveOldPath === file.path) {
        this.pendingRenameOrigin.delete(file.path)
        this.pendingRenamePaths.delete(file.path)
        return
      }
      this.deferRename(file, effectiveOldPath, ctx)
      return
    }

    this.clearAuthRetryTimer(oldFile)
    this.clearAuthRetryTimer(file.path)

    // 清除旧路径和新路径上可能存在的定时器，并释放旧目标路径的 pendingRenamePaths
    this.clearTimer(oldFile)
    this.clearTimer(file.path)
    this.pendingRenameOrigin.delete(oldFile)
    this.pendingRenamePaths.delete(oldFile)
    this.deferredVaultEvents.delete(oldFile)
    this.deferredVaultEvents.delete(file.path)

    // A -> B -> A 改回原路径，无需发送重命名
    if (effectiveOldPath === file.path) {
      this.pendingRenameOrigin.delete(file.path)
      this.pendingRenamePaths.delete(file.path)
      return
    }

    // 记录待处理重命名起点与路径，用于跳过同时触发的 modify 事件及折叠后续链式重命名
    this.pendingRenameOrigin.set(file.path, effectiveOldPath)
    this.pendingRenamePaths.add(file.path)

    const delay = this.plugin.settings.syncUpdateDelay || 0

    const executeRename = async () => {
      try {
        if (file instanceof TFile) {
          // 对比新文件名和旧文件名后缀是否一致（基于 basename，忽略目录中的点），不一致时按删除 + 新建处理
          const oldExt = this.extractExtension(effectiveOldPath)
          const newExt = (file.extension || "").toLowerCase()
          const isDiffFileType = newExt !== oldExt && (newExt === "md" || oldExt === "md" || !this.plugin.syncOutbox?.protected(file.path))
          if (isDiffFileType) {
            // Never delete the old remote path when its replacement cannot be uploaded.
            if (isPathExcluded(file.path, this.plugin) || (newExt === "md"
              ? file.stat.size > (this.plugin.settings.noteSyncLimit ?? 20) * 1048576
              : isLargeBinarySyncRisk(file.stat.size, this.plugin))) return
            // 修复：rename 完成后旧路径的 TFile 已不存在，直接使用路径字符串避免空指针崩溃
            this.runWithDelay(
              effectiveOldPath,
              async () => {
                if (this.isMarkdownPath(effectiveOldPath)) await noteDeleteByPath(effectiveOldPath, this.plugin)
                else await fileDeleteByPath(effectiveOldPath, this.plugin)
              },
              0,
            )

            this.runWithDelay(
              file.path,
              async () => {
                // 如果新文件是 markdown 文件，则发送笔记创建消息，否则发送文件创建消息
                if (this.isMarkdownPath(file.path)) await noteModify(file, this.plugin, true)
                else await fileModify(file, this.plugin, true)
              },
              0,
            )
          } else {
            if (this.isMarkdownPath(file.path)) {
              await noteRename(file, effectiveOldPath, this.plugin, true)
            } else {
              await fileRename(file, effectiveOldPath, this.plugin, true)
            }
          }
        } else if (file instanceof TFolder) {
          await folderRename(file, effectiveOldPath, this.plugin, true)
        }
      } finally {
        // 重命名任务完成后，移除待处理标志
        this.pendingRenamePaths.delete(file.path)
        if (this.pendingRenameOrigin.get(file.path) === effectiveOldPath) {
          this.pendingRenameOrigin.delete(file.path)
        }
      }
    }

    if (delay <= 0) {
      this.pendingRenameOrigin.delete(file.path)
      void executeRename()
    } else {
      const timer = window.setTimeout(() => {
        this.rawEventTimers.delete(file.path)
        if (this.shouldDeferVaultEvent()) {
          const origin = this.pendingRenameOrigin.get(file.path) ?? effectiveOldPath
          this.pendingRenameOrigin.delete(file.path)
          this.pendingRenamePaths.delete(file.path)
          this.deferRename(file, origin, ctx)
          return
        }
        this.pendingRenameOrigin.delete(file.path)
        void executeRename()
      }, delay)
      this.rawEventTimers.set(file.path, timer)
    }
  }

  private watchRaw = (path: string, ctx?: unknown) => {
    if (!path || this.isExternalPath(path)) return
    if (!this.plugin.settings.configSyncEnabled) return

    const normalized = normalizePath(path)
    // 路径安全性校验
    if (!isPathInConfigSyncDirs(normalized, this.plugin)) return
    if (configIsPathExcluded(normalized, this.plugin)) return
    const syncable = configShouldSyncFile(normalized, this.plugin)
    if (this.plugin.ignoredConfigFiles?.has(normalized) || this.plugin.lastSyncPathDeleted?.has(normalized)) return

    // 在 WebSocket 认证完成前及手动模式下也记录配置写入与脏路径，
    // 避免启动期第三方插件写盘被热索引 smartSync 遗漏或绕过启动期静默等待
    if (syncable && !this.plugin.settings.readonlySyncEnabled) {
      this.plugin.configManager?.noteRawWrite?.(normalized)
      this.plugin.smartSync?.configChanged?.(normalized)
    }

    // 检查 WebSocket 认证状态
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      return
    }
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return

    this.runWithDelay(
      normalized,
      async () => {
        if (this.plugin.configManager) {
          await this.plugin.configManager.handleRawEvent(normalized, true)
        }
      },
      300,
    )
  }

  /**
   * 清除指定 key 的定时器及关联的待处理重命名标记
   * @param key 定时器的 key（文件路径）
   */
  private clearTimer(key: string) {
    const existing = this.rawEventTimers.get(key)
    if (existing !== undefined) {
      window.clearTimeout(existing)
      this.rawEventTimers.delete(key)
    }
    this.pendingRenamePaths.delete(key)
    this.pendingRenameOrigin.delete(key)
  }

  /**
   * 延迟执行同步任务（由各 operator 内部管理文件锁，避免外层重复加锁造成自竞争）
   * @param key 任务唯一标识（通常是文件路径）
   * @param task 待执行的任务（支持 async）
   * @param delayset 额外延迟时间
   */
  private runWithDelay(key: string, task: () => void | Promise<void>, delayset: number = 0) {
    // 如果已有相同 key 的定时器，先清除
    this.clearTimer(key)

    const delay = (this.plugin.settings.syncUpdateDelay || 0) + delayset

    if (delay <= 0) {
      void Promise.resolve(task()).catch((error) => {
        dump(`EventManager: task failed for ${key}`, error)
      })
      return
    }

    const timer = window.setTimeout(() => {
      this.rawEventTimers.delete(key)
      void Promise.resolve(task()).catch((error) => {
        dump(`EventManager: delayed task failed for ${key}`, error)
      })
    }, delay)

    this.rawEventTimers.set(key, timer)
  }

  private watchFileMenu = (menu: Menu, file: TAbstractFile) => {
    if (!(file instanceof TFile) || this.isExternalPath(file.path) || !this.isMarkdownPath(file.path)) return

    menu.addItem((item: MenuItem) => {
      item
        .setTitle($("ui.history.title"))
        .setIcon("history")
        .onClick(() => {
          new NoteHistoryModal(this.plugin.app, this.plugin, file.path).open()
        })
    })

    menu.addItem((item: MenuItem) => {
      item
        .setTitle($("ui.share.title"))
        .setIcon("share-2")
        .onClick(() => {
          new ShareModal(this.plugin.app, this.plugin, file.path).open()
        })
    })

  }
}
