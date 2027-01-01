import { SyncGuide, IgnoreGuide, defaultExclusions, tr } from "./views/sync-guide";
import {
  App,
  PluginSettingTab,
  Setting,
  Platform,
  SearchComponent,
  Component,
  requestUrl,
  Modal,
  setIcon,
  TextComponent,
  SliderComponent,
  Menu,
  type SettingDefinitionItem,
  type SettingGroup,
} from "obsidian";
import { createRoot, Root } from "react-dom/client";
import { unzipSync } from "fflate";

import { encodeUi, decodeUi, uiSnapshot } from "./lib/settings/ui_profile";
import { configIsPathExcluded, DEFAULT_CONFLICT_WINDOW_SECONDS, parseRules, SyncRule, getPluginDir, debounce, enableToastSwipe, showSyncNotice, dump, dumpError } from "./lib/utils/helpers";
import { resetSettingSyncTime, rebuildAllHashes, clearAllHashes } from "./lib/sync/operator";
import { SettingsView, SupportView } from "./views/settings-view";
import { RuleEditorModal } from "./views/rule-editor-modal";
import { PathSuggestOptions } from "./views/path-suggest";
import { SyncLogManager } from "./lib/sync/sync_log_manager";
import { DebugLogModal } from "./views/debug-log-modal";
import { ConfirmModal } from "./views/confirm-modal";
import { ShareManageModal } from "./views/share-manage-modal";
import { AppWithInternal } from "./lib/utils/types";
import { RuleEditor } from "./views/rule-editor";
import { $ } from "./i18n/lang";
import { buildSyncReport, copySyncDiagnostics } from "./lib/sync/sync_diagnostics";
import FastSync from "./main";
import { updateVaultName, RemoteConnectionSaveScheduler } from "./lib/settings/vault_name";
import { FLOATING_ACTIONS, isFloatingActionId } from "./lib/ui/floating_actions";
import { DEFAULT_STATUS_BAR_ICONS, type StatusBarIconVisibility, renderStatusBarIconToggles } from "./lib/ui/status_bar_icons";
import { DEFAULT_FLOATING_BUTTONS, type FloatingButtonVisibility, renderFloatingButtonToggles } from "./lib/ui/floating_buttons";
import { renderFloatingPanelSectionToggles } from "./lib/ui/floating_panel_sections";
import { attachShortcutSetting } from "./lib/ui/shortcut_controls";
import { MenuToggleController } from "./lib/ui/menu_toggle";
import {
  buildRenderedSettingDef,
  isCustomBlockDef,
  renderDefinitionsLegacy,
  renderDescWithBreaks,
  type DeclarativeRowContext,
  type DeclarativeSettingDef,
  type DeclarativeSettingGroup,
} from "./lib/settings/setting_declarative";


export interface PluginSettings {
  /** 是否启用同步（自动上传/下载） */
  syncEnabled: boolean
  /** 是否开启插件配置项同步 */
  configSyncEnabled: boolean
  /** 日志记录级别 ("off", "console", "internal") */
  developerLogOutput: boolean
  logEnabled: "off" | "console" | "internal"
  /** API 基础地址 */
  api: string
  /** API 访问令牌 */
  apiToken: string
  /** 库（Vault）标识名称 */
  vault: string
  /** 启动同步延迟时间（毫秒），避免刚启动时大量 IO 冲突 */
  startupDelay: number
  /** 离线同步策略（如 newTimeMerge, ignoreTimeMerge 等） */
  offlineSyncStrategy: string
  configSyncStrategy: string
  conflictWindowSeconds: number
  /** 同步列表模式：黑名单（排除列表）或白名单（仅同步优先列表） */
  syncListMode: "blacklist" | "whitelist"
  /** 笔记/文件同步排除文件夹（每行一个） */
  syncExcludeFolders: string
  /** 笔记/文件同步排除扩展名（如 .tmp, .log） */
  syncExcludeExtensions: string
  /** 笔记/文件同步排除白名单（即使在排除文件夹内也强制同步） */
  syncExcludeWhitelist: string
  /** 是否启用 PDF 状态同步 */
  pdfSyncEnabled: boolean
  /** 是否启用云端预览功能（减少本地存储占用） */
  cloudPreviewEnabled: boolean
  /** 是否限制云端预览的文件类型 */
  cloudPreviewTypeRestricted: boolean
  /** 云端预览远程资源地址模板 */
  cloudPreviewRemoteUrl: string
  /** 云端预览上传后是否自动删除本地文件 */
  cloudPreviewAutoDeleteLocal: boolean
  /** 是否启用动态附件目录拼接（将 Ob 默认附件路径拼接到请求 path 中） */
  cloudPreviewDynamicAttachment: boolean
  /** 是否启用离线删除同步（本地删除后同步到服务端） */
  offlineDeleteSyncEnabled: boolean
  /** 同步更新延迟（毫秒），用于防抖处理 */
  syncUpdateDelay: number
  /** 是否在同步完成后显示通知 */
  isShowNotice: boolean
  /** 是否启用手动同步模式（禁用自动触发） */
  manualSyncEnabled: boolean
  /** 是否启用只读同步模式（不上传本地修改） */
  readonlySyncEnabled: boolean
  /** 远程服务调试地址（多行） */
  debugRemoteUrls: string
  /** 是否在菜单中显示版本信息 */
  /** 配置同步 - 增加目录同步（多行） */
  configSyncOtherDirs: string
  /** 网络请求库类型 */
  networkLibrary: "fetch" | "requestUrl"
  /** 最小化自动暂停同步 */
  autoPauseMinimized: boolean
  /** 分享中的笔记路径缓存（vault-relative 格式）
   * Cache of actively shared note paths (vault-relative format) */
  sharedPaths: string[]
  /** 是否显示分享图标（原生文件管理器 & Notebook Navigator）
   * Whether to show share icon (native file explorer & Notebook Navigator) */
  showShareIcon: boolean
  /** 插件更新源 */
  updateSource: "altered" | "github" | "cnb"
  /** 手机端状态点位置 */
  desktopStatusIconPosition: "hidden" | "top-right" | "top-left" | "bottom-right" | "bottom-left"
  mobileStatusDotPosition: "hidden" | "top-right" | "top-left" | "bottom-right" | "bottom-left" | "menu-bar"
  /** 是否显示更新红点提示（侧边栏及图标） */
  showUpgradeBadge: boolean
  /** 是否开启并发上传控制 (ACK 模式) */
  concurrencyControlEnabled: boolean
  /** 最大并发上传数量 */
  maxConcurrentUploads: number
  /** 是否在状态栏显示并发控制图标 */
  showConcurrencyIndicator: boolean
  /** 状态栏图标显示配置 / Status bar icon visibility config */
  statusBarIcons: StatusBarIconVisibility
  /** 悬浮球快捷按钮显示配置 / Floating ball button visibility config */
  floatingButtons: FloatingButtonVisibility
  /** 是否显示同步状态指示器（旋转图标）/ Whether to show sync status indicator (spinning icon) */
  dashboardOnStartup: boolean
  floatingStatus: boolean
  floatingCustomActionEnabled: boolean
  floatingAction: string
  floatingShowMetrics: boolean
  floatingShowStats: boolean
  floatingShowSummary: boolean
  floatingShowCumulative: boolean
  syncLogFileEnabled: boolean
  syncLogUnlimited: boolean
  showSyncIndicator: boolean
  /** 是否自动检测 API 跳转 (301/302) */
  autoRedirectEnabled: boolean
  /** 跳转服务地址(域名)允许清单 */
  allowedRedirectDomains: string
  /** 是否在WS连接前进行探测 */
  wsPreProbeEnabled: boolean
  /** 移动端消息通知距顶距离（px）/ Mobile toast top offset (px) */
  mobileToastTop: number
  /** 手机端失焦延迟暂停同步 / Mobile blur pause delay */
  smartSync: boolean
  backgroundAudit: boolean
  privateChunks: boolean
  changeSequence: boolean
  advancedSyncSettings: boolean
  fastMobileResume: boolean
  mobileBlurPauseEnabled: boolean
  /** 是否启用 128MB 二进制文件同步限制 / Enable 128MB binary sync limit */
  binarySyncLimitEnabled: boolean
  /** 是否启用 Protobuf 协议进行消息同步 */
  protobufEnabled: boolean
  /** 笔记同步大小限制 (MB) / Note sync size limit (MB) */
  noteSyncLimit: number
  /** 附件同步大小限制 (MB) / Attachment sync size limit (MB) */
  attachmentSyncLimit: number
  /** 是否启用哈希计算数量限制 */
  hashSyncLimitEnabled: boolean
  /** 哈希计算数量限制 */
  hashSyncLimit: number
  /** 已提示过大文件跳过同步的 "path|size" 记录，避免同一文件每轮同步重复弹通知 */
  largeFileNoticeShown: string[]
}

/**
 *

![这是图片](https://markdown.com.cn/assets/img/philly-magic-garden.9c0b4415.jpg)

 */

// 默认插件设置
export const DEFAULT_SETTINGS: PluginSettings = {
  // 是否自动上传
  syncEnabled: true,
  configSyncEnabled: false,
  developerLogOutput: false,
  logEnabled: "off",
  // API 网关地址
  api: "",
  // API 令牌
  apiToken: "",
  vault: "",
  startupDelay: 500,
  offlineSyncStrategy: "",
  configSyncStrategy: "",
  conflictWindowSeconds: DEFAULT_CONFLICT_WINDOW_SECONDS,
  syncListMode: "blacklist",
  syncExcludeFolders: "",
  syncExcludeExtensions: "",
  syncExcludeWhitelist: "",
  pdfSyncEnabled: true,
  cloudPreviewEnabled: false,
  cloudPreviewTypeRestricted: true,
  cloudPreviewRemoteUrl: "",
  cloudPreviewAutoDeleteLocal: false,
  cloudPreviewDynamicAttachment: false,
  offlineDeleteSyncEnabled: false,
  syncUpdateDelay: 0,
  isShowNotice: true,
  manualSyncEnabled: false,
  readonlySyncEnabled: false,
  debugRemoteUrls: "",
  configSyncOtherDirs: "",
  networkLibrary: "requestUrl",
  autoPauseMinimized: false,
  sharedPaths: [],
  showShareIcon: true,
  updateSource: "altered",
  desktopStatusIconPosition: "hidden",
  mobileStatusDotPosition: "menu-bar",
  showUpgradeBadge: true,
  concurrencyControlEnabled: true,
  maxConcurrentUploads: 20,
  showConcurrencyIndicator: true,
  statusBarIcons: { ...DEFAULT_STATUS_BAR_ICONS },
  floatingButtons: { ...DEFAULT_FLOATING_BUTTONS },
  dashboardOnStartup: false,
  floatingStatus: true,
  floatingCustomActionEnabled: false,
  floatingAction: "sync",
  floatingShowMetrics: true,
  floatingShowStats: true,
  floatingShowSummary: true,
  floatingShowCumulative: true,
  syncLogFileEnabled: false,
  syncLogUnlimited: false,
  showSyncIndicator: false,
  autoRedirectEnabled: true,
  allowedRedirectDomains: "",
  wsPreProbeEnabled: true,
  // 手机 110，平板 126，与 CSS 硬编码值一致 / Phone 110, tablet 126, matches CSS defaults
  mobileToastTop: Platform.isTablet ? 126 : 110,
  smartSync: true,
  backgroundAudit: true,
  privateChunks: false,
  changeSequence: false,
  advancedSyncSettings: false,
  fastMobileResume: false,
  mobileBlurPauseEnabled: true,
  binarySyncLimitEnabled: true,
  protobufEnabled: true,
  noteSyncLimit: 20,
  attachmentSyncLimit: 50,
  hashSyncLimitEnabled: false,
  hashSyncLimit: 50000,
  largeFileNoticeShown: [],
}

export type TabId = "GENERAL" | "DISPLAY" | "SHORTCUT" | "REMOTE" | "SYNC" | "CLOUD" | "DEBUG"

const TAB_ORDER: TabId[] = ["GENERAL", "DISPLAY", "REMOTE", "SYNC", "SHORTCUT", "CLOUD", "DEBUG"];
const HIGHLIGHT_CLASS_RE = /flash|highlight|search-result|focus/i;

// 预览 toast 位置，文案固定为 "Toast" / Preview toast position with fixed text "Toast"
function showTestToast(top: number) {
  const existing = activeDocument.querySelector(".fns-preview-toast")
  if (existing) existing.remove()
  const toast = activeDocument.body.createDiv()
  // 复用 .fns-mobile-toast 的样式，仅覆盖 top / Reuse .fns-mobile-toast styles, override top only
  toast.className = "fns-mobile-toast fns-preview-toast"
  toast.setCssProps({ "--fns-toast-top-preview": `${top}px` })
  toast.textContent = "Toast"
  const timeout = window.setTimeout(() => {
    if (toast.parentElement) {
      toast.classList.add("fns-mobile-toast-hiding")
      toast.addEventListener("animationend", () => toast.remove(), { once: true })
    }
  }, 2500)
  enableToastSwipe(toast, () => {
    window.clearTimeout(timeout)
    toast.remove()
  })
  toast.addEventListener("click", event => {
    event.stopPropagation()
    window.clearTimeout(timeout)
    toast.remove()
  })
}

export class SettingTab extends PluginSettingTab {
  plugin: FastSync
  roots: Root[] = []

  // 设置当前活动选项卡，默认为通用
  activeTab: TabId = "GENERAL"
  searchQuery: string = ""
  headerScrollLeft: number = 0

  // 缓存结构，避免频繁重绘导致卡顿
  private contentEl: HTMLElement | null = null
  private searchComponent: SearchComponent | null = null
  private lastViewMode: string = "" // 用于记录上次渲染的模式 (TabId 或 "SEARCH")

  private renderComponent: Component | null = null
  private activeInlineEditors: Set<RuleEditor> = new Set()
  private legacyCleanups: Array<() => void> = []
  private isOpen: boolean = false
  private declarativeMounted: boolean = false
  private remoteSaveScheduler: RemoteConnectionSaveScheduler | null = null
  private tabMenuToggle = new MenuToggleController()

  constructor(app: App, plugin: FastSync) {
    super(app, plugin)
    this.plugin = plugin
    // 在 Obsidian 设置侧边栏中使用插件主图标（Obsidian 1.11+ 生效，旧版安全忽略）
    // Use the plugin's primary icon in Obsidian's settings sidebar (Obsidian 1.11+, safe no-op on older versions)
    ;(this as unknown as { icon?: string }).icon = "wifi"
  }

  /**
   * Returns declarative setting definitions for Obsidian 1.13+ global settings search and rendering.
   * Keeps all 7 tab groups visible to Obsidian's indexer and switches active tab via CSS classes.
   * 返回适用于 Obsidian 1.13+ 全局设置搜索与渲染的声明式设置定义。
   * 保持 7 个分类分组对索引器可见，通过 CSS 类控制当前激活选项卡的显示。
   */
  getSettingDefinitions(): SettingDefinitionItem[] {
    const ctx = this.getDeclarativeContext()

    const shellHeaderGroup: DeclarativeSettingGroup = {
      type: "group",
      id: "fns-shell-header",
      cls: "fns-declarative-shell-header",
      items: [
        {
          id: "fns-shell-search-and-tabs",
          name: "",
          searchable: false,
          render: (setting: Setting) => {
            this.declarativeMounted = true
            this.isOpen = true
            setting.settingEl.addClass("fns-setting-custom-block", "fns-declarative-shell-row")
            setting.infoEl.addClass("fns-hidden")
            setting.controlEl.addClass("fns-hidden")

            const shellContainer = setting.settingEl.createDiv("fns-declarative-shell-container")
            this.renderSearch(shellContainer, true)
            this.renderHeader(shellContainer)

            const cleanups: Array<() => void> = []

            if (Platform.isMobile) {
              cleanups.push(this.attachSwipeListeners(this.containerEl))
            }

            cleanups.push(this.observeSearchJumpHighlights(this.containerEl))

            this.syncDeclarativeView()
            const rafId = window.requestAnimationFrame(() => {
              if (this.declarativeMounted) {
                this.syncDeclarativeView()
              }
            })
            cleanups.push(() => window.cancelAnimationFrame(rafId))

            return () => {
              this.declarativeMounted = false
              this.isOpen = false
              this.closeTabMenu()
              this.flushPendingRemoteSave()
              for (const fn of cleanups) {
                try {
                  fn()
                } catch {
                  // Ignore cleanup errors on detached nodes.
                }
              }
            }
          },
        } as DeclarativeSettingDef,
      ],
    }

    const tabEntries: Array<{ tabId: TabId; defs: DeclarativeSettingDef[] }> = [
      { tabId: "GENERAL", defs: this.getGeneralSettingDefinitions(ctx) },
      { tabId: "DISPLAY", defs: this.getDisplaySettingDefinitions(ctx) },
      { tabId: "REMOTE", defs: this.getRemoteSettingDefinitions(ctx) },
      { tabId: "SYNC", defs: this.getSyncSettingDefinitions(ctx) },
      { tabId: "SHORTCUT", defs: this.getShortcutSettingDefinitions(ctx) },
      { tabId: "CLOUD", defs: this.getCloudSettingDefinitions(ctx) },
      { tabId: "DEBUG", defs: this.getDebugSettingDefinitions(ctx) },
    ]

    const tabGroups: DeclarativeSettingGroup[] = []
    for (const { tabId, defs } of tabEntries) {
      for (const def of defs) {
        const variantCls = isCustomBlockDef(def) ? "fns-declarative-bare-group" : "fns-declarative-item-group"
        tabGroups.push({
          type: "group",
          id: `fns-group-${def.id}`,
          cls: `fns-declarative-tab-group fns-declarative-tab-${tabId} ${variantCls}`,
          ...(def.visible !== undefined ? { visible: def.visible } : {}),
          items: [def],
        })
      }
    }

    return [shellHeaderGroup, ...tabGroups]
  }

  private getDeclarativeContext(): DeclarativeRowContext {
    if (!this.renderComponent) {
      this.renderComponent = new Component()
      this.renderComponent.load()
    }
    return {
      app: this.app,
      component: this.renderComponent,
      renderDescWithBreaks: (el, desc) => renderDescWithBreaks(this.app, this.renderComponent!, el, desc),
      registerCleanup: (cleanup) => {
        this.legacyCleanups.push(cleanup)
      },
      bindDeclarativeRow: (tabId, setting, group) => this.bindDeclarativeRow(tabId as TabId, setting, group),
    }
  }

  private bindDeclarativeRow(tabId: TabId, setting: Setting, group?: SettingGroup): (() => void) | void {
    const settingEl = setting?.settingEl
    if (!settingEl) return

    const listEl = (group as unknown as { listEl?: HTMLElement } | undefined)?.listEl
    const groupEl =
      listEl?.closest<HTMLElement>(".fns-declarative-tab-group") ??
      settingEl.closest<HTMLElement>(".fns-declarative-tab-group")
    if (groupEl) {
      groupEl.dataset.tabId = tabId
      const shouldHide = !this.searchQuery && this.activeTab !== tabId
      groupEl.toggleClass("fns-tab-inactive", shouldHide)
    }

    const rawScrollIntoView: unknown = Reflect.get(settingEl, "scrollIntoView")
    if (typeof rawScrollIntoView !== "function") return
    const originalScrollIntoView = rawScrollIntoView as (
      this: HTMLElement,
      arg?: boolean | ScrollIntoViewOptions,
    ) => void
    settingEl.scrollIntoView = (arg?: boolean | ScrollIntoViewOptions): void => {
      this.revealTabForSearchJump(tabId)
      originalScrollIntoView.call(settingEl, arg)
    }

    return () => {
      try {
        Reflect.set(settingEl, "scrollIntoView", rawScrollIntoView)
      } catch {
        // Ignore restoration errors on detached nodes.
      }
    }
  }

  private revealTabForSearchJump(tabId: TabId): void {
    const needsSwitch = this.activeTab !== tabId || Boolean(this.searchQuery)
    if (!needsSwitch) return

    this.activeTab = tabId
    if (this.searchQuery) {
      this.searchQuery = ""
      this.searchComponent?.setValue("")
    }
    this.syncDeclarativeView()
  }

  private observeSearchJumpHighlights(containerEl: HTMLElement): () => void {
    if (typeof MutationObserver === "undefined") {
      return () => {}
    }

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type !== "attributes" || mutation.attributeName !== "class") continue
        const target = mutation.target as HTMLElement | null
        if (!target || typeof target.className !== "string") continue
        if (!HIGHLIGHT_CLASS_RE.test(target.className)) continue

        const groupEl = target.closest?.<HTMLElement>(".fns-declarative-tab-group.fns-tab-inactive")
        if (!groupEl) continue

        const tabId = this.extractTabIdFromGroup(groupEl)
        if (tabId) {
          this.revealTabForSearchJump(tabId)
          window.requestAnimationFrame(() => {
            target.scrollIntoView?.({ behavior: "smooth", block: "center" })
          })
          break
        }
      }
    })

    observer.observe(containerEl, {
      attributes: true,
      attributeFilter: ["class"],
      subtree: true,
    })

    return () => observer.disconnect()
  }

  private extractTabIdFromGroup(groupEl: HTMLElement): TabId | null {
    const fromDataset = groupEl.dataset?.tabId as TabId | undefined
    if (fromDataset && TAB_ORDER.includes(fromDataset)) {
      return fromDataset
    }
    for (const tabId of TAB_ORDER) {
      if (groupEl.classList.contains(`fns-declarative-tab-${tabId}`)) {
        return tabId
      }
    }
    return null
  }

  private syncDeclarativeView(): void {
    const rootEl = this.containerEl
    if (!rootEl) return

    const headerEl = rootEl.querySelector<HTMLElement>(".fns-setting-tab-header")
    if (headerEl) {
      this.updateHeaderSelection(headerEl)
    }

    const groups = Array.from(rootEl.querySelectorAll<HTMLElement>(".fns-declarative-tab-group"))
    if (groups.length === 0) return

    rootEl.querySelectorAll(".fns-setting-no-results").forEach((el) => el.remove())

    const query = this.searchQuery.trim().toLowerCase()
    if (!query) {
      for (const groupEl of groups) {
        const tabId = this.extractTabIdFromGroup(groupEl)
        groupEl.toggleClass("fns-tab-inactive", tabId !== this.activeTab)
        groupEl.querySelectorAll(".fns-search-hidden").forEach((el) => el.removeClass("fns-search-hidden"))
      }
      return
    }

    let hasAnyVisible = false
    for (const groupEl of groups) {
      if (groupEl.classList.contains("is-hidden")) {
        groupEl.addClass("fns-tab-inactive")
        continue
      }

      const listEl = groupEl.querySelector<HTMLElement>(".setting-items") ?? groupEl
      const items = Array.from(listEl.children) as HTMLElement[]
      let groupHasMatch = false

      for (const item of items) {
        if (!item.classList.contains("setting-item")) continue
        if (
          item.dataset?.searchable === "false" ||
          item.classList.contains("is-hidden") ||
          (item.querySelector(".fast-note-sync-settings-tag-desc") && !item.querySelector(".fast-note-sync-settings"))
        ) {
          item.addClass("fns-search-hidden")
          continue
        }

        const name = item.querySelector(".setting-item-name")?.textContent?.toLowerCase() || ""
        const desc = item.querySelector(".setting-item-description")?.textContent?.toLowerCase() || ""
        const customText = item.classList.contains("fns-setting-custom-block") ? item.textContent?.toLowerCase() || "" : ""

        if (name.includes(query) || desc.includes(query) || customText.includes(query)) {
          item.removeClass("fns-search-hidden")
          groupHasMatch = true
          hasAnyVisible = true
        } else {
          item.addClass("fns-search-hidden")
        }
      }

      groupEl.toggleClass("fns-tab-inactive", !groupHasMatch)
    }

    if (!hasAnyVisible) {
      rootEl.createDiv({ cls: "fns-setting-no-results", attr: { role: "status" } }).setText($("ui.setting.no_results"))
    }
  }

  private attachSwipeListeners(targetEl: HTMLElement): () => void {
    let touchStartX = 0
    let touchStartY = 0

    const onTouchStart = (e: TouchEvent) => {
      touchStartX = e.changedTouches[0].screenX
      touchStartY = e.changedTouches[0].screenY
    }

    const onTouchEnd = (e: TouchEvent) => {
      const touchEndX = e.changedTouches[0].screenX
      const touchEndY = e.changedTouches[0].screenY
      this.handleSwipe(touchStartX, touchStartY, touchEndX, touchEndY)
    }

    targetEl.addEventListener("touchstart", onTouchStart, { passive: true })
    targetEl.addEventListener("touchend", onTouchEnd, { passive: true })

    return () => {
      targetEl.removeEventListener("touchstart", onTouchStart)
      targetEl.removeEventListener("touchend", onTouchEnd)
    }
  }

  private getRemoteSaveScheduler(): RemoteConnectionSaveScheduler {
    if (!this.remoteSaveScheduler) {
      this.remoteSaveScheduler = new RemoteConnectionSaveScheduler(this.plugin, (error) => {
        dumpError("Failed to save remote connection settings:", error)
        showSyncNotice(
          tr("保存失败，请检查存储权限。", "Could not save. Check storage permissions."),
          3000,
          { tone: "error" },
        )
      })
    }
    return this.remoteSaveScheduler
  }

  cancelRemoteSave(restoreConnection: boolean = false): void {
    const scheduler = this.remoteSaveScheduler
    if (!scheduler) return
    scheduler.cancel(restoreConnection)
    // Pending input was discarded; rebuild visible fields from the restored settings.
    // 未保存输入已丢弃；按恢复后的设置重建可见输入框。
    if (this.isOpen && !this.plugin.unloaded) this.refresh()
  }

  private remoteConnectionValue(field: "api" | "apiToken"): string {
    const scheduler = this.remoteSaveScheduler
    if (scheduler) return scheduler.pendingValue(field)
    return this.plugin.settings[field] ?? ""
  }

  private flushPendingRemoteSave(): void {
    if (this.plugin.unloaded) return this.cancelRemoteSave()
    // flush() catches persistence failures internally and reports via the error notice.
    // flush() 内部捕获持久化失败并通过错误通知报告，避免未处理的 Promise 拒绝。
    void this.getRemoteSaveScheduler().flush()
  }

  private unloadInlineEditors(): void {
    this.activeInlineEditors.forEach((editor) => {
      try {
        editor.unload()
      } catch {
        /* ignore */
      }
    })
    this.activeInlineEditors.clear()
  }

  private resetRenderComponent(): void {
    if (this.renderComponent) {
      this.renderComponent.unload()
    }
    this.renderComponent = new Component()
    this.renderComponent.load()
  }

  hide(): void {
    this.isOpen = false
    this.declarativeMounted = false
    this.closeTabMenu()
    this.flushPendingRemoteSave()
    this.unloadInlineEditors()
    this.unmountRoots()
    if (this.renderComponent) {
      this.renderComponent.unload()
      this.renderComponent = null
    }
  }

  refresh(): void {
    if (!this.isOpen) return
    const updateFn = (this as unknown as { update?: () => void }).update
    if (this.declarativeMounted && typeof updateFn === "function") {
      updateFn.call(this)
      this.syncDeclarativeView()
      return
    }
    ;(this as unknown as { display(): void }).display()
  }

  refreshState(): void {
    if (!this.isOpen) return
    const refreshDomStateFn = (this as unknown as { refreshDomState?: () => void }).refreshDomState
    if (this.declarativeMounted && typeof refreshDomStateFn === "function") {
      refreshDomStateFn.call(this)
      this.syncDeclarativeView()
      return
    }
    this.refresh()
  }

  display(): void {
    this.declarativeMounted = false
    this.isOpen = true
    const { containerEl: set } = this

    // 记录当前的滚动位置与上一个视图模式 / Record current scroll position and previous view mode
    const savedScrollTop = set.scrollTop
    let prevViewMode = this.lastViewMode

    // 1. 初始化基础布局结构 (仅在首次或容器被清空时)
    const headerEl = set.querySelector(".fns-setting-tab-header") as HTMLElement
    const hasSearch = set.querySelector(".fns-setting-search-container")
    this.contentEl = set.querySelector(".fns-setting-tab-content")

    if (!headerEl || !hasSearch || !this.contentEl) {
      set.empty()
      this.unloadInlineEditors()
      this.unmountRoots()
      this.renderSearch(set, false)
      this.renderHeader(set)
      this.contentEl = set.createDiv("fns-setting-tab-content")
      prevViewMode = "" // 重置模式以强制从顶部开始渲染
    } else {
      // 如果结构已存在，则同步更新 Header 的选中状态 (避免 Tab 无法切换的视觉错觉)
      this.updateHeaderSelection(headerEl)
    }

    const contentEl = this.contentEl

    // 2. 移动端滑动监听 (如果 contentEl 是新建的，需要重新挂载)
    if (Platform.isMobile && !contentEl.hasAttribute("data-swipe-init")) {
      contentEl.setAttribute("data-swipe-init", "true")
      this.attachSwipeListeners(contentEl)
    }

    // 3. 根据搜索状态或标签页渲染内容
    const currentMode = this.searchQuery ? "SEARCH" : this.activeTab

    // 关键修正：每次 display 时都卸载旧的渲染组件、内联编辑器、React roots 并重新渲染
    this.unloadInlineEditors()
    this.unmountRoots()
    this.resetRenderComponent()
    contentEl.empty()

    if (this.searchQuery) {
      this.renderAllSettings(contentEl)
    } else {
      switch (this.activeTab) {
        case "GENERAL":
          this.renderGeneralSettings(contentEl)
          break
        case "DEBUG":
          this.renderDebugSettings(contentEl)
          break
        case "REMOTE":
          this.renderRemoteSettings(contentEl)
          break
        case "SYNC":
          this.renderSyncSettings(contentEl)
          break
        case "CLOUD":
          this.renderCloudSettings(contentEl)
          break
        case "DISPLAY":
          this.renderDisplaySettings(contentEl)
          break
        case "SHORTCUT":
          this.renderShortcutSettings(contentEl)
          break
      }
    }
    this.lastViewMode = currentMode

    // 4. 执行搜索过滤 (如果是搜索模式)
    if (this.searchQuery) {
      this.applySearchFilter(contentEl)
    }

    // 仅在同一视图模式下还原滚动位置；切换标签或搜索模式时归零
    // Only restore scroll position when staying in the same view mode; reset to 0 on tab switch
    const targetScrollTop = prevViewMode === currentMode ? savedScrollTop : 0
    set.scrollTop = targetScrollTop
    window.requestAnimationFrame(() => {
      if (this.isOpen) {
        set.scrollTop = targetScrollTop
      }
    })
  }

  private scrollTabIntoView(el: HTMLElement) {
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
    el.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", inline: "center", block: "nearest" })
  }

  private updateHeaderSelection(headerEl: HTMLElement) {
    const tabs = headerEl.querySelectorAll(".fns-setting-tab-item")
    tabs.forEach((tabEl) => {
      const el = tabEl as HTMLElement
      const isCurrentTab = el.dataset.tabId === this.activeTab
      const selected = isCurrentTab && !this.searchQuery
      el.setAttribute("aria-selected", String(selected))
      // 搜索模式下保留当前 Tab 的键盘焦点入口 / Keep current tab keyboard-focusable while searching
      el.tabIndex = selected || (this.searchQuery && isCurrentTab) ? 0 : -1
      if (selected) {
        el.addClass("is-active")
        // 确保选中的 Tab 可见
        this.scrollTabIntoView(el)
      } else {
        el.removeClass("is-active")
      }
    })
    const picker = headerEl.querySelector<HTMLElement>(".fns-setting-tab-picker")
    if (picker) this.updateMobilePicker(picker)
  }

  private getTabs(): { id: TabId; label: string; icon: string }[] {
    return [
      { id: "GENERAL", label: $("setting.tab.general"), icon: "settings" },
      { id: "DISPLAY", label: $("setting.tab.display"), icon: "palette" },
      { id: "REMOTE", label: $("setting.tab.remote"), icon: "server" },
      { id: "SYNC", label: $("setting.tab.sync"), icon: "refresh-cw" },
      { id: "SHORTCUT", label: $("setting.tab.shortcut"), icon: "keyboard" },
      { id: "CLOUD", label: $("setting.tab.cloud"), icon: "cloud" },
      { id: "DEBUG", label: $("setting.tab.debug"), icon: "bug" },
    ]
  }

  prepareTab(tabId: TabId) {
    this.searchQuery = "" // 切换标签时清空搜索 / Clear search when switching tabs
    if (this.searchComponent) this.searchComponent.setValue("")
    this.activeTab = tabId
  }

  private selectTab(tabId: TabId) {
    this.prepareTab(tabId)
    if (this.declarativeMounted) {
      this.syncDeclarativeView()
    } else {
      this.refresh()
    }
  }

  private closeTabMenu() {
    this.tabMenuToggle.dispose()
  }

  private updateMobilePicker(picker: HTMLElement) {
    const tab = this.getTabs().find((item) => item.id === this.activeTab) ?? this.getTabs()[0]
    const iconEl = picker.querySelector<HTMLElement>(".fns-setting-tab-icon")
    if (iconEl) {
      iconEl.empty()
      setIcon(iconEl, tab.icon)
    }
    const labelEl = picker.querySelector<HTMLElement>(".fns-setting-tab-picker-label")
    if (labelEl) labelEl.setText(tab.label)
  }

  private openTabMenu(picker: HTMLElement) {
    if (this.tabMenuToggle.consumeToggleClose(picker)) {
      picker.setAttribute("aria-expanded", "false")
      return
    }
    const menu = new Menu()
    this.tabMenuToggle.track(menu, picker, () => {
      picker.setAttribute("aria-expanded", "false")
    })
    for (const tab of this.getTabs()) {
      menu.addItem((item) =>
        item
          .setTitle(tab.label)
          .setIcon(tab.icon)
          .setChecked(!this.searchQuery && this.activeTab === tab.id)
          .onClick(() => this.selectTab(tab.id))
      )
    }
    picker.setAttribute("aria-expanded", "true")
    const rect = picker.getBoundingClientRect()
    menu.showAtPosition({ x: rect.left, y: rect.bottom + 4, width: rect.width })
  }

  private unmountRoots() {
    const cleanups = this.legacyCleanups
    this.legacyCleanups = []
    for (const cleanup of cleanups) {
      try {
        cleanup()
      } catch {
        /* ignore */
      }
    }

    this.roots.forEach((root) => {
      try {
        root.unmount()
      } catch {
        /* ignore */
      }
    })
    this.roots = []
  }

  private handleSwipe(startX: number, startY: number, endX: number, endY: number) {
    const deltaX = endX - startX
    const deltaY = endY - startY
    const threshold = 50

    if (Math.abs(deltaX) > threshold && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
      const tabs: TabId[] = this.getTabs().map((tab) => tab.id)
      const currentIndex = tabs.indexOf(this.activeTab)

      if (deltaX > 0) {
        // Swipe right -> Previous tab
        if (currentIndex > 0) this.selectTab(tabs[currentIndex - 1])
      } else {
        // Swipe left -> Next tab
        if (currentIndex < tabs.length - 1) this.selectTab(tabs[currentIndex + 1])
      }
    }
  }

  private renderSearch(containerEl: HTMLElement, isDeclarative: boolean = false) {
    const searchContainer = containerEl.createDiv("fns-setting-search-container")
    const search = new SearchComponent(searchContainer).setPlaceholder($("setting.search.placeholder")).setValue(this.searchQuery)
    search.inputEl.setAttribute("aria-label", $("setting.search.placeholder"))

    this.searchComponent = search

    // 优化：使用防抖减少重绘，并提高响应速度 (从 500ms 默认降低到 150ms)
    const debouncedApply = debounce(() => {
      if (isDeclarative) {
        this.syncDeclarativeView()
      } else {
        this.refresh()
      }
    }, 150)

    search.onChange((value) => {
      this.searchQuery = value
      debouncedApply()
    })
  }

  private renderAllSettings(contentEl: HTMLElement) {
    this.renderGeneralSettings(contentEl)
    this.renderDisplaySettings(contentEl)
    this.renderRemoteSettings(contentEl)
    this.renderSyncSettings(contentEl)
    this.renderShortcutSettings(contentEl)
    this.renderCloudSettings(contentEl)
    this.renderDebugSettings(contentEl)
  }

  private applySearchFilter(containerEl: HTMLElement) {
    const query = this.searchQuery.toLowerCase()
    const children = Array.from(containerEl.children) as HTMLElement[]
    let hasVisibleItem = false

    // 1. 第一阶段：处理所有非标题项的显示隐藏
    children.forEach((item) => {
      // 标题栏在第二阶段处理
      if (item.classList.contains("setting-item-heading")) return
      if (
        item.dataset?.searchable === "false" ||
        (item.querySelector(".fast-note-sync-settings-tag-desc") && !item.querySelector(".fast-note-sync-settings"))
      ) {
        item.addClass("fns-search-hidden")
        return
      }

      // 对于普通的 setting-item，检查名称和描述
      const name = item.querySelector(".setting-item-name")?.textContent?.toLowerCase() || ""
      const desc = item.querySelector(".setting-item-description")?.textContent?.toLowerCase() || ""
      // 对于其他 div (如 React 渲染的容器)，检查其整体文本内容
      const otherText =
        !item.classList.contains("setting-item") || item.classList.contains("fns-setting-custom-block")
          ? item.textContent?.toLowerCase() || ""
          : ""

      if (name.includes(query) || desc.includes(query) || otherText.includes(query)) {
        item.removeClass("fns-search-hidden")
        hasVisibleItem = true
      } else {
        item.addClass("fns-search-hidden")
      }
    })

    // 2. 第二阶段：根据后续项的显示状态来决定标题栏是否显示
    children.forEach((item, index) => {
      if (!item.classList.contains("setting-item-heading")) return

      let shouldShow = false
      // 向后搜索，直到遇到下一个标题栏或容器末尾
      for (let i = index + 1; i < children.length; i++) {
        const next = children[i]
        if (next.classList.contains("setting-item-heading")) break
        if (!next.classList.contains("fns-search-hidden")) {
          shouldShow = true
          break
        }
      }
      if (shouldShow) {
        item.removeClass("fns-search-hidden")
      } else {
        item.addClass("fns-search-hidden")
      }
    })

    // 3. 处理 "No results" 消息
    containerEl.querySelectorAll(".fns-setting-no-results").forEach((el) => el.remove())

    if (!hasVisibleItem) {
      containerEl.createDiv({ cls: "fns-setting-no-results", attr: { role: "status" } }).setText($("ui.setting.no_results"))
    }
  }

  private renderHeader(containerEl: HTMLElement) {
    this.closeTabMenu()
    const headerEl = containerEl.createDiv({ cls: "fns-setting-tab-header" })

    // 1. 窄屏下拉菜单（由 Obsidian 窗口宽度 <= 720px 决定显示，平板宽屏自动走顶栏）
    // Narrow-viewport dropdown picker (shown when Obsidian window width <= 720px; wide tablets use top bar)
    const picker = headerEl.createEl("button", {
      cls: "fns-setting-tab-picker",
      attr: { type: "button", "aria-haspopup": "menu", "aria-expanded": "false" },
    })
    picker.createSpan({ cls: "fns-setting-tab-icon", attr: { "aria-hidden": "true" } })
    picker.createSpan({ cls: "fns-setting-tab-picker-label" })
    const chevron = picker.createSpan({ cls: "fns-setting-tab-picker-chevron", attr: { "aria-hidden": "true" } })
    setIcon(chevron, "chevron-down")
    this.updateMobilePicker(picker)
    picker.onclick = () => this.openTabMenu(picker)

    // 2. 宽屏顶栏（由 Obsidian 窗口宽度 > 720px 决定显示）
    // Wide-viewport top tab bar (shown when Obsidian window width > 720px)
    const tabListEl = headerEl.createDiv({
      cls: "fns-setting-tab-list",
      attr: { role: "tablist", "aria-label": $("ui.menu.settings") },
    })

    const tabs = this.getTabs()
    let activeTabEl: HTMLElement | null = null

    tabs.forEach((tab) => {
      const tabEl = tabListEl.createEl("button", {
        cls: "fns-setting-tab-item",
        attr: { type: "button", role: "tab" },
      })
      const iconEl = tabEl.createSpan({ cls: "fns-setting-tab-icon", attr: { "aria-hidden": "true" } })
      setIcon(iconEl, tab.icon)
      tabEl.createSpan({ cls: "fns-setting-tab-label", text: tab.label })
      const selected = this.activeTab === tab.id && !this.searchQuery
      tabEl.setAttribute("aria-selected", String(selected))
      tabEl.tabIndex = selected ? 0 : -1
      tabEl.dataset.tabId = tab.id // 设置标识用于后续更新状态
      if (selected) {
        tabEl.addClass("is-active")
        activeTabEl = tabEl
      }
      tabEl.onclick = () => this.selectTab(tab.id)
    })

    // 方向键 / Home / End 在标签间切换，符合 tablist 键盘惯例
    // Arrow keys / Home / End move between tabs following tablist keyboard conventions
    tabListEl.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
      const ids = this.getTabs().map((tab) => tab.id)
      let index = Math.max(0, ids.indexOf(this.activeTab))
      if (event.key === "ArrowLeft") index = (index - 1 + ids.length) % ids.length
      else if (event.key === "ArrowRight") index = (index + 1) % ids.length
      else if (event.key === "Home") index = 0
      else index = ids.length - 1
      event.preventDefault()
      const next = ids[index]
      this.selectTab(next)
      tabListEl.querySelector<HTMLElement>(`.fns-setting-tab-item[data-tab-id="${next}"]`)?.focus()
    })

    tabListEl.scrollLeft = this.headerScrollLeft
    tabListEl.onscroll = () => {
      this.headerScrollLeft = tabListEl.scrollLeft
    }

    if (activeTabEl) {
      window.requestAnimationFrame(() => {
        if (!activeTabEl) return
        this.scrollTabIntoView(activeTabEl)
      })
    }
  }

  private getGeneralSettingDefinitions(ctx: DeclarativeRowContext): DeclarativeSettingDef[] {
    return [
      buildRenderedSettingDef(ctx, "GENERAL", {
        id: "general-setup-recovery",
        name: tr("初次配置与恢复", "Setup and recovery"),
        rawDesc: tr("搭建服务器、连接设备、备份和排查同步异常", "Deploy, connect, back up and troubleshoot sync"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting
            .setDesc(tr("搭建服务器、连接设备、备份和排查同步异常", "Deploy, connect, back up and troubleshoot sync"))
            .addButton((b) => b.setButtonText(tr("部署服务端", "Deploy service")).onClick(() => new SyncGuide(this.plugin, true).open()))
            .addButton((b) => b.setButtonText(tr("打开向导", "Open guide")).onClick(() => new SyncGuide(this.plugin).open()))
        },
      }),
      buildRenderedSettingDef(ctx, "GENERAL", {
        id: "general-startup-delay",
        name: $("setting.sync.startup_delay"),
        rawDesc: $("setting.sync.startup_delay_desc"),
        configure: (setting) => {
          setting.addText((text) =>
            text
              .setPlaceholder($("setting.sync.startup_delay_placeholder"))
              .setValue(this.plugin.settings.startupDelay.toString())
              .onChange(async (value) => {
                const numValue = parseInt(value)
                if (!isNaN(numValue) && numValue >= 0) {
                  this.plugin.settings.startupDelay = numValue
                  await this.plugin.saveAndReloadServices()
                }
              }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "GENERAL", {
        id: "general-update-source",
        name: $("setting.debug.update_source"),
        rawDesc: $("setting.debug.update_source_desc"),
        configure: (setting) => {
          setting.addDropdown((dropdown) =>
            dropdown
              .addOption("altered", "Altered (sliverwind-ginnokaze)")
              .addOption("github", "Upstream GitHub (haierkeys)")
              .addOption("cnb", "腾讯 cnb (haierkeys)")
              .setValue(this.plugin.settings.updateSource || "altered")
              .onChange(async (value: "altered" | "github" | "cnb") => {
                this.plugin.settings.updateSource = value
                await this.plugin.saveAndReloadServices()
              }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "GENERAL", {
        id: "general-support-view",
        name: $("setting.support.title"),
        searchDesc: $("setting.support.desc"),
        customBlock: true,
        configure: (setting) => {
          new Setting(setting.settingEl)
            .setName($("setting.support.title"))
            .setHeading()
            .setClass("fast-note-sync-settings-tag")

          const supportSet = setting.settingEl.createDiv("fns-custom-block-body")
          const root = createRoot(supportSet)
          this.roots.push(root)
          root.render(<SupportView plugin={this.plugin} />)

          return () => {
            const idx = this.roots.indexOf(root)
            if (idx !== -1) this.roots.splice(idx, 1)
            try {
              root.unmount()
            } catch {
              /* ignore */
            }
          }
        },
      }),
      this.getDebugToolsSettingDef(ctx, "GENERAL", true),
    ]
  }

  private renderGeneralSettings(set: HTMLElement) {
    const ctx = this.getDeclarativeContext()
    renderDefinitionsLegacy(this.getGeneralSettingDefinitions(ctx), ctx, set)
  }

  private getDebugInfo(): string {
    // 单个 URL 的脱敏：保留协议与端口，host 仅保留首尾字符
    // Mask a single URL: keep protocol and port, replace host middle with ***
    const maskValue = (val: string) => {
      if (!val) return ""
      const parts = val.split("://")
      const protocol = parts.length > 1 ? parts[0] + "://" : ""
      const address = parts.length > 1 ? parts[1] : parts[0]

      const lastColonIndex = address.lastIndexOf(":")
      let port = ""
      let host = address
      if (lastColonIndex !== -1 && !address.includes("/", lastColonIndex)) {
        host = address.slice(0, lastColonIndex)
        port = address.slice(lastColonIndex)
      }

      let maskedHost = host
      if (host.length > 4) {
        maskedHost = host[0] + "***" + host.slice(-1)
      } else if (host.length > 0) {
        maskedHost = host[0] + "***"
      }

      return protocol + maskedHost + port
    }

    // 多行 URL 字段逐行脱敏，保留非 URL 行原样
    // Mask multi-line URL fields line-by-line, leaving non-URL lines untouched
    const maskMultiline = (val: string) => {
      if (!val.includes("\n")) return maskValue(val)
      return val
        .split("\n")
        .map((line) => (line.includes("://") ? maskValue(line) : line))
        .join("\n")
    }

    // 兜底敏感扫描：在显式脱敏之外，递归扫描整个 debug 对象
    // - 键名命中 SECRET_KEY_RE 的字符串字段：整体替换为 ***HIDDEN***
    // - 键名命中 URL_KEY_RE 且值含 "://" 的字符串字段：用 maskValue 脱敏
    // 目的：当 PluginSettings 新增字段、或老版本残留字段出现时，即使忘记在显式列表里添加脱敏，也能自动覆盖。
    // Defense-in-depth: recursive sanitize as a safety net beyond explicit masking.
    const SECRET_KEY_RE = /token|secret|password|passphrase|credential|apikey/i
    const URL_KEY_RE = /api|url|endpoint|gateway|host|origin/i
    const sanitize = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(sanitize)
      if (node && typeof node === "object") {
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          if (typeof v === "string" && v.length > 0) {
            if (SECRET_KEY_RE.test(k)) {
              out[k] = "***HIDDEN***"
            } else if (URL_KEY_RE.test(k) && v.includes("://")) {
              out[k] = maskMultiline(v)
            } else {
              out[k] = v
            }
          } else {
            out[k] = sanitize(v)
          }
        }
        return out
      }
      return node
    }

    const safeProcess = (typeof process !== "undefined" ? process : undefined) as unknown as {
      platform?: string;
      arch?: string;
      versions?: {
        node?: string;
        electron?: string;
        chrome?: string;
        v8?: string;
      };
    } | undefined;

    // debug信息，显式脱敏作为主防线
    // debugInfo, Explicit masking is the primary line
    const debugInfo = {
      settings: {
        ...this.plugin.settings,
        api: maskValue(this.plugin.settings.api),
        apiToken: this.plugin.settings.apiToken ? "***HIDDEN***" : "",
        vault: this.plugin.settings.vault ? "[vault]" : "",
      },
      runtimeInfo: {
        runApi: maskValue(this.plugin.runApi),
        runWsApi: maskValue(this.plugin.runWsApi),
        isInitSync: this.plugin.localStorageManager.getMetadata("isInitSync"),
        lastNoteSyncTime: this.plugin.localStorageManager.getMetadata("lastNoteSyncTime"),
        lastFileSyncTime: this.plugin.localStorageManager.getMetadata("lastFileSyncTime"),
        lastConfigSyncTime: this.plugin.localStorageManager.getMetadata("lastConfigSyncTime"),
        clientName: this.plugin.localStorageManager.getMetadata("clientName"),

        serverConnectionStatus: this.plugin.websocket.isConnected() ? "connected" : "disconnected",
        ...(this.plugin.websocket.isConnected()
          ? {
            serverVersion: this.plugin.localStorageManager.getMetadata("serverVersion"),
          }
          : {
            serverLastConnectVersion: this.plugin.localStorageManager.getMetadata("serverVersion"),
          }),

        serverVersionIsNew: this.plugin.versionManager.isServerNew(),
        pluginVersionIsNew: this.plugin.versionManager.isPluginNew(),
      },
      systemInfo: {
        isDesktop: Platform.isDesktopApp,
        isMobile: Platform.isMobile,
        isTablet: Platform.isTablet,
        platform: safeProcess?.platform ?? "unknown",
        arch: safeProcess?.arch ?? "unknown",
        userAgent: "Obsidian/" + ((this.app as unknown as { version: string }).version || "unknown"),
        versions: safeProcess?.versions
          ? {
              node: safeProcess.versions.node,
              electron: safeProcess.versions.electron,
              chrome: safeProcess.versions.chrome,
              v8: safeProcess.versions.v8,
            }
          : {},
        capacitor: (window as unknown as { Capacitor: { getPlatform(): string; isNative: boolean } }).Capacitor
          ? {
            platform: (window as unknown as { Capacitor: { getPlatform(): string; isNative: boolean } }).Capacitor.getPlatform(),
            isNative: (window as unknown as { Capacitor: { getPlatform(): string; isNative: boolean } }).Capacitor.isNative,
          }
          : "not found",
        obsidianVersion: (this.app as unknown as { version: string }).version || "unknown",
      },
      pluginVersion: this.plugin.manifest.version,
    }
    // sanitize 兜底敏感扫描作为次防线，避免遗漏任何敏感信息
    // sanitize as a secondary line to catch any missed sensitive info
    return JSON.stringify(sanitize(debugInfo), null, 4)
  }

  private renderDebugTools(set: HTMLElement, isHomePage: boolean = false) {
    const debugItem = set.createDiv("setting-item")
    const info = debugItem.createDiv("setting-item-info")
    const desc = info.createDiv("setting-item-description")

    const debugDiv = desc.createDiv("fast-note-sync-settings-debug")

    const debugButton = debugDiv.createEl("button")
    debugButton.setText($("setting.support.debug_copy"))
    debugButton.onclick = () => {
      void (async () => {
        try {
          await navigator.clipboard.writeText(this.getDebugInfo())
          showSyncNotice($("setting.support.debug_desc"), 2500, { tone: "info" })
        } catch (e) {
          console.error("[fast-note-sync] copy debug info failed:", e)
          showSyncNotice($("ui.setting.copy_debug_failed"), 2500, { tone: "error" })
        }
      })()
    }

    const diagButton = debugDiv.createEl("button")
    diagButton.setText($("setting.support.copy_diagnostics"))
    diagButton.setAttribute("title", $("setting.support.copy_diagnostics_desc"))
    diagButton.onclick = () => {
      void copySyncDiagnostics(this.plugin).then((ok) => {
        showSyncNotice(
          ok ? $("ui.history.copied") : $("setting.support.copy_diagnostics_failed"),
          2500,
          { tone: ok ? "success" : "error" },
        )
      })
    }

    if (isHomePage) {
      const issueButton = debugDiv.createEl("button")
      issueButton.setText($("setting.support.issue"))
      issueButton.onclick = () => {
        void (async () => {
          let message = $("setting.support.copy_diagnostics_failed")
          try {
            const report = buildSyncReport(this.plugin, true)
            message = report.summary + "\n\n" + message
            await navigator.clipboard.writeText(report.text)
            message = report.summary + "\n\n" + $("setting.support.issue_notice")
          } catch {
            // Keep the issue tracker accessible even when the clipboard is unavailable.
          }
          new ConfirmModal(
            this.app,
            $("setting.support.issue"),
            message,
            () => {
              window.open("https://github.com/haierkeys/obsidian-fast-note-sync/issues", "_blank")
            },
            $("ui.button.goto_feedback"),
            $("ui.button.cancel"),
            false,
          ).open()
        })()
      }

      const featureButton = debugDiv.createEl("button")
      featureButton.setText($("setting.support.feature"))
      featureButton.onclick = () => {
        window.open("https://github.com/haierkeys/obsidian-fast-note-sync/issues", "_blank")
      }

      const telegramButton = debugDiv.createEl("button")
      telegramButton.setText($("setting.support.telegram"))
      telegramButton.onclick = () => {
        window.open("https://t.me/obsidian_users", "_blank")
      }

      const logViewButton = debugDiv.createEl("button")
      logViewButton.setText($("ui.log.view_log"))
      logViewButton.onclick = () => {
        void this.plugin.activateLogView()
      }
    } else {
      const clearCacheButton = debugDiv.createEl("button")
      clearCacheButton.setText($("ui.menu.clear_cache"))
      clearCacheButton.onclick = () => {
        new ConfirmModal(
          this.app,
          $("ui.title.notice"),
          $("setting.debug.clear_cache_confirm"),
          () => {
            void (async () => {
              await resetSettingSyncTime(this.plugin, true)
              await clearAllHashes(this.plugin)
              showSyncNotice($("setting.debug.clear_cache_success"), 2500, { tone: "success" })
            })()
          },
          $("ui.button.confirm"),
          $("ui.button.cancel"),
          false,
        ).open()
      }

      const clearHashButton = debugDiv.createEl("button")
      clearHashButton.setText($("ui.menu.rebuild_hash"))
      clearHashButton.onclick = () => {
        new ConfirmModal(
          this.app,
          $("ui.title.notice"),
          $("setting.debug.clear_hash_desc"),
          () => {
            void rebuildAllHashes(this.plugin)
          },
          $("ui.button.confirm"),
          $("ui.button.cancel"),
          false,
        ).open()
      }

      const installButton = debugDiv.createEl("button")
      installButton.setText($("setting.debug.version_install_title"))
      installButton.onclick = () => {
        new InputModal(
          this.app,
          $("setting.debug.version_install_title"),
          $("setting.debug.version_install_desc"),
          $("ui.setting.version_placeholder"),
          (val) => {
            void this.startVersionInstall(val, installButton)
          }
        ).open()
      }

      const resetAllButton = debugDiv.createEl("button")
      resetAllButton.addClass("mod-warning", "fns-danger-btn")
      resetAllButton.setText($("setting.debug.reset_all"))
      resetAllButton.onclick = () => {
        let openGuide = true
        const confirmReset = new ConfirmModal(
          this.app,
          $("setting.debug.reset_all"),
          $("setting.debug.reset_all_desc"),
          () => {
            void (async () => {
              // 先运行远端配置清理逻辑
              // SettingClear acknowledgements normally start another config sync.
              this.plugin.isWaitClearSync = !openGuide && this.plugin.settings.configSyncEnabled
              if (openGuide) {
                this.plugin.setSetupHold(true)
                this.plugin.settings.manualSyncEnabled = true
              }
              void this.plugin.websocket.SendMessage("SettingClear", {
                vault: this.plugin.settings.vault,
              }).catch(e => dumpError(e))

              // 备份需要保留的远端核心配置
              const backup = {
                api: this.plugin.settings.api,
                apiToken: this.plugin.settings.apiToken,
                vault: this.plugin.settings.vault,
                debugRemoteUrls: this.plugin.settings.debugRemoteUrls,
                networkLibrary: this.plugin.settings.networkLibrary,
              }
              // 备份客户端名称（元数据）
              const clientNameBackup = this.plugin.localStorageManager.getMetadata("clientName")

              // 重置 settings 为默认值（深拷贝可变数组，避免污染 DEFAULT_SETTINGS）
              this.plugin.settings = {
                ...DEFAULT_SETTINGS,
                manualSyncEnabled: openGuide || DEFAULT_SETTINGS.manualSyncEnabled,
                sharedPaths: [...DEFAULT_SETTINGS.sharedPaths],
                largeFileNoticeShown: [...DEFAULT_SETTINGS.largeFileNoticeShown],
              }

              // 恢复备份的远端设置
              this.plugin.settings.api = backup.api
              this.plugin.settings.apiToken = backup.apiToken
              this.plugin.settings.vault = backup.vault
              this.plugin.settings.debugRemoteUrls = backup.debugRemoteUrls
              this.plugin.settings.networkLibrary = backup.networkLibrary

              // 重新初始化某些依赖库路径的动态默认值
              // Reinitialize dynamic default values for certain dependency library paths
              const defaultExcludes = [
                `${getPluginDir(this.plugin)}/data.json`,
                `${getPluginDir(this.plugin)}/configHashMap.json`,
                `${getPluginDir(this.plugin)}/fileHashMap.json`,
                `${getPluginDir(this.plugin)}/folderSnapshot.json`,
                ...defaultExclusions(this.app.vault.configDir),
              ]
              this.plugin.settings.syncExcludeFolders = JSON.stringify(defaultExcludes.map((pattern) => ({ pattern, caseSensitive: false })))

              // 确保客户端名称不被重置
              if (clientNameBackup) {
                this.plugin.localStorageManager.setMetadata("clientName", clientNameBackup)
              }

              // 深度清理：同步时间记录 + 哈希表
              await resetSettingSyncTime(this.plugin)
              await rebuildAllHashes(this.plugin)

              // 保存设置
              await this.plugin.saveAndReloadServices()

              showSyncNotice($("setting.debug.reset_all_success"), 2500, { tone: "success" })

              // 重新渲染设置页面以展示变化
              if (this.plugin.unloaded) return
              this.refresh()
              if (openGuide) {
                const guide = new SyncGuide(this.plugin)
                this.plugin.register(() => guide.close())
                guide.open()
                this.app.saveLocalStorage("fns-setup-seen-v1", true)
              }
            })().catch(error => {
              dumpError(error)
              showSyncNotice(tr("重置未完成，请检查设置和日志。", "Reset incomplete. Check settings and logs."), 4000, { tone: "error" })
            });
          },
          $("ui.button.confirm"),
          $("ui.button.cancel"),
          true,
        )
        confirmReset.renderOptions = parent => {
          new Setting(parent)
            .setName(tr("重置后打开开始向导", "Open setup guide after reset"))
            .setDesc(tr("保留服务器连接，切换到手动同步。关闭向导后仍保持手动模式。", "Keep the server connection and use manual sync until you turn automatic sync back on."))
            .addToggle(toggle => toggle.setValue(openGuide).onChange(value => { openGuide = value }))
        }
        confirmReset.open()
      }
    }

    if (Platform.isDesktopApp) {
      const info = debugDiv.createDiv()
      info.setText($("setting.support.console_tip"))

      const keys = debugDiv.createDiv()
      keys.addClass("custom-shortcuts")
      if (Platform.isMacOS === true) {
        keys.createEl("kbd", { text: $("setting.support.console_mac") })
      } else {
        keys.createEl("kbd", { text: $("setting.support.console_win") })
      }
    }
  }

  private getDebugToolsSettingDef(
    ctx: DeclarativeRowContext,
    tabId: TabId,
    isHomePage: boolean,
  ): DeclarativeSettingDef {
    const toolLabels = isHomePage
      ? [
          $("setting.support.debug_copy"),
          $("setting.support.copy_diagnostics"),
          $("setting.support.issue"),
          $("setting.support.feature"),
          $("setting.support.telegram"),
          $("ui.log.view_log"),
        ]
      : [
          $("setting.support.debug_copy"),
          $("setting.support.copy_diagnostics"),
          $("ui.menu.clear_cache"),
          $("ui.menu.rebuild_hash"),
          $("setting.debug.version_install_title"),
          $("setting.debug.reset_all"),
        ]

    return buildRenderedSettingDef(ctx, tabId, {
      id: isHomePage ? "general-debug-tools" : "debug-tools",
      name: isHomePage ? $("setting.support.debug_copy") : $("ui.menu.clear_cache"),
      searchDesc: toolLabels.filter(Boolean).join(" / "),
      customBlock: true,
      configure: (setting) => {
        this.renderDebugTools(setting.settingEl, isHomePage)
      },
    })
  }

  private getDebugSettingDefinitions(ctx: DeclarativeRowContext): DeclarativeSettingDef[] {
    return [
      buildRenderedSettingDef(ctx, "DEBUG", {
        id: "debug-developer-log",
        name: $("ui.log.developer"),
        rawDesc: $("ui.log.developer_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting
            .setDesc($("ui.log.developer_desc"))
            .addToggle((toggle) =>
              toggle.setValue(this.plugin.settings.developerLogOutput).onChange((value) => this.plugin.setDeveloperLogOutput(value)),
            )
        },
      }),
      buildRenderedSettingDef(ctx, "DEBUG", {
        id: "debug-sync-log-file",
        name: $("ui.log.file_setting"),
        rawDesc: $("ui.log.file_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          const logs = SyncLogManager.getInstance()
          setting.setDesc($("ui.log.file_desc"))
            .addButton(button => button.setButtonText($("ui.log.file_open")).onClick(() => {
              const viewer = new DebugLogModal(this.app, {
                path: logs.filePath(this.plugin),
                read: () => logs.readLogFile(this.plugin),
              })
              viewer.open()
              if (viewer.containerEl.win !== button.buttonEl.win) viewer.containerEl.win.focus()
            }))
            .addToggle(toggle => toggle.setValue(this.plugin.settings.syncLogFileEnabled).onChange(async value => {
              this.plugin.settings.syncLogFileEnabled = value
              if (!value) await logs.flushLogFile()
              await this.plugin.saveSettings()
            }))
        },
      }),
      buildRenderedSettingDef(ctx, "DEBUG", {
        id: "debug-unlimited-logs",
        name: $("setting.debug.unlimited_logs"),
        rawDesc: $("setting.debug.unlimited_logs_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting
            .setDesc($("setting.debug.unlimited_logs_desc"))
            .setClass("fns-setting-item-checkbox")
            .addToggle((toggle) =>
              toggle.setValue(!!this.plugin.settings.syncLogUnlimited).onChange(async (value) => {
                this.plugin.settings.syncLogUnlimited = value
                await this.plugin.saveSettings()
              }),
            )
        },
      }),
      buildRenderedSettingDef(ctx, "DEBUG", {
        id: "debug-log-level",
        name: $("setting.support.log"),
        rawDesc: $("setting.support.log_desc"),
        configure: (setting) => {
          setting.addDropdown((dropdown) =>
            dropdown
              .addOption("off", $("setting.support.log_off"))
              .addOption("console", $("setting.support.log_console"))
              .addOption("internal", $("setting.support.log_internal"))
              .setValue(this.plugin.settings.logEnabled || "off")
              .onChange(async (value: "off" | "console" | "internal") => {
                this.plugin.settings.logEnabled = value
                await this.plugin.saveAndReloadServices()
                this.refreshState() // 重新渲染以更新按钮显示状态
              }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "DEBUG", {
        id: "debug-log-view",
        name: $("setting.support.log_view"),
        visible: () => this.plugin.settings.logEnabled === "internal",
        configure: (setting) => {
          setting.addButton((btn) =>
            btn.setButtonText($("setting.support.log_view")).onClick(() => {
              new DebugLogModal(this.app).open()
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "DEBUG", {
        id: "debug-network-library",
        name: $("setting.debug.network_library"),
        rawDesc: $("setting.debug.network_library_desc"),
        configure: (setting) => {
          setting.addDropdown((dropdown) =>
            dropdown
              .addOption("fetch", "Fetch")
              .addOption("requestUrl", "Request URL")
              .setValue(this.plugin.settings.networkLibrary)
              .onChange(async (value: "fetch" | "requestUrl") => {
                this.plugin.settings.networkLibrary = value
                await this.plugin.saveAndReloadServices()
              }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "DEBUG", {
        id: "debug-remote-urls",
        name: $("setting.support.debug_url"),
        rawDesc: $("setting.support.debug_url_desc"),
        configure: (setting) => {
          setting.addTextArea((text) =>
            text
              .setPlaceholder("http://192.168.1.100:8080\nhttp://debug.example.com")
              .setValue(this.plugin.settings.debugRemoteUrls)
              .onChange(async (value) => {
                this.plugin.settings.debugRemoteUrls = value
                await this.plugin.saveAndReloadServices()
              }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "DEBUG", {
        id: "debug-protobuf",
        name: $("setting.debug.protobuf"),
        rawDesc: $("setting.debug.protobuf_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.protobufEnabled !== false).onChange(async (value) => {
              this.plugin.settings.protobufEnabled = value
              await this.plugin.saveAndReloadServices()
              // Send updated ClientInfo immediately to sync protocol change to the server
              // 立即发送更新后的 ClientInfo 以便向服务端同步协议变更
              this.plugin.websocket?.sendClientInfo()
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "DEBUG", {
        id: "debug-clear-remote",
        name: $("setting.sync.clear_remote"),
        rawDesc: $("setting.sync.clear_remote_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting
            .setDesc($("setting.sync.clear_remote_desc"))
            .setClass("fns-setting-item-vertical")
            .addButton((btn) => {
              const destBtn = btn as unknown as { setDestructive(): void }
              if (typeof destBtn.setDestructive === "function") {
                destBtn.setDestructive()
              } else {
                const legacyBtn = btn as unknown as { setWarning(): void }
                legacyBtn.setWarning()
              }
              btn.setButtonText($("setting.sync.clear_remote")).onClick(() => {
                new ConfirmModal(this.app, $("setting.sync.clear_remote"), $("setting.sync.clear_remote_confirm"), () => {
                  if (this.plugin.settings.configSyncEnabled) {
                    this.plugin.isWaitClearSync = true
                  }
                  void this.plugin.websocket.SendMessage("SettingClear", {
                    vault: this.plugin.settings.vault,
                  })

                  btn.setDisabled(true)
                  btn.setIcon("check")
                  window.setTimeout(() => {
                    btn.setDisabled(false)
                    btn.setIcon("")
                    btn.setButtonText($("setting.sync.clear_remote"))
                  }, 5000)
                }).open()
              })
            })
        },
      }),
      this.getDebugToolsSettingDef(ctx, "DEBUG", false),
    ]
  }

  private renderDebugSettings(set: HTMLElement) {
    const ctx = this.getDeclarativeContext()
    renderDefinitionsLegacy(this.getDebugSettingDefinitions(ctx), ctx, set)
  }

  /**
   * 下载、解压并覆盖安装指定版本的插件，并在完成后安全热重载插件
   * Download, unzip and overwrite install a specific version of the plugin, and safely hot-reload the plugin upon completion
   */
  private async startVersionInstall(inputVersion: string, btn: HTMLButtonElement) {
    dump("[fast-note-sync] startVersionInstall called with input:", inputVersion);
    let latest = inputVersion.trim();
    if (!latest) {
      showSyncNotice($("setting.debug.version_install_empty") || "请输入要安装的版本号", 2500, { tone: "warning" });
      dump("[fast-note-sync] version input is empty");
      return;
    }

    // 1. 剥离可能存在的 'v' 或 'V' 前缀 / Strip possible 'v' or 'V' prefix
    if (latest.startsWith("v") || latest.startsWith("V")) {
      latest = latest.substring(1);
    }
    dump("[fast-note-sync] sanitized version input:", latest);

    // 2. 严格的 x.x.x 格式正则表达式校验 / Strict regex validation for x.x.x format
    const versionRegex = /^\d+\.\d+\.\d+$/;
    if (!versionRegex.test(latest)) {
      showSyncNotice($("setting.debug.version_install_invalid") || "版本号格式错误，必须为 x.x.x 格式（例如: 2.0.12）", 2500, { tone: "warning" });
      dump("[fast-note-sync] version format check failed:", latest);
      return;
    }

    const tag = "v" + latest;
    const confirmMsg = ($("setting.debug.version_install_confirm") || "确认要从更新源下载并覆盖安装版本为 ${version} 的插件吗？").replace("${version}", tag);

    dump("[fast-note-sync] opening ConfirmModal for tag:", tag);
    new ConfirmModal(
      this.app,
      $("ui.title.notice"),
      confirmMsg,
      () => {
        void (async () => {
          dump("[fast-note-sync] ConfirmModal confirmed. Disabling button...");

          btn.disabled = true;
          const originalText = btn.textContent || "";
          dump("[fast-note-sync] original button text:", originalText);
          btn.textContent = $("setting.debug.version_installing") || "正在安装...";

          try {
            const source = this.plugin.settings.updateSource || "altered";
            const zipFileName = `fast-note-sync-v${latest}.zip`;
            const pluginDir = getPluginDir(this.plugin);

            let url = "";
            if (source === "altered") {
              url = `https://github.com/SliverWind-GinNoKaze/obsidian-fast-note-sync/releases/download/${latest}/${zipFileName}`;
            } else if (source === "github") {
              url = `https://github.com/haierkeys/obsidian-fast-note-sync/releases/download/${latest}/${zipFileName}`;
            } else {
              // CNB 链接格式：releases/download/{version}/fast-note-sync-v{version}.zip
              url = `https://cnb.cool/haierkeys/obsidian-fast-note-sync/-/releases/download/${latest}/${zipFileName}`;
            }

            dump(`[fast-note-sync] preparing download. Source: ${source}, Tag: ${tag}, Zip: ${zipFileName}, Dir: ${pluginDir}, URL: ${url}`);
            showSyncNotice($("ui.version.downloading_file", { file: zipFileName }) || `正在下载 ${zipFileName}...`, 2500, { tone: "info" });

            // 3. 跨域下载 Zip 包 / Download zip with requestUrl to bypass CORS and gain speed
            dump("[fast-note-sync] initiating requestUrl request to:", url);
            const response = await requestUrl({
              url: url,
              method: "GET",
            });

            dump("[fast-note-sync] requestUrl returned. status:", response.status);
            if (response.status !== 200) {
              throw new Error(`Failed to download ${zipFileName}: ${response.status}`);
            }

            showSyncNotice($("ui.setting.extracting_update"), 2500, { tone: "info" });
            const arrayBuffer = response.arrayBuffer;
            dump("[fast-note-sync] arrayBuffer loaded. size in bytes:", arrayBuffer.byteLength);

            dump("[fast-note-sync] unzipping file contents with fflate...");
            const unzipped: Record<string, Uint8Array> = unzipSync(new Uint8Array(arrayBuffer));
            dump("[fast-note-sync] unzip completed. Total items in zip:", Object.keys(unzipped).length);

            // 4. 自动检测根目录前缀（寻找 manifest.json 所在位置） / Automatically detect root prefix in zip
            let rootPrefix = "";
            const fileNames = Object.keys(unzipped);
            const manifestFile = fileNames.find((f) => f.endsWith("manifest.json"));
            if (manifestFile) {
              rootPrefix = manifestFile.replace("manifest.json", "");
            }
            dump("[fast-note-sync] zip root prefix detected:", rootPrefix || "(none)");

            const files = Object.entries(unzipped).filter(([name]) => !name.endsWith("/") && name.startsWith(rootPrefix));
            dump("[fast-note-sync] total files filtered to extract:", files.length);

            // 5. 递归解压并覆盖写入 / Extract and overwrite recursively
            let count = 0;
            for (const [realFilename, content] of files) {
              const relativeFilename = realFilename.substring(rootPrefix.length);
              if (!relativeFilename) continue;

              // Zip Slip 路径安全校验 / Zip Slip path traversal protection
              if (
                relativeFilename.includes("\\") ||
                relativeFilename.startsWith("/") ||
                relativeFilename.includes(":")
              ) {
                throw new Error(`Unsafe zip entry path rejected: ${relativeFilename}`);
              }
              const pathParts = relativeFilename.split("/");
              if (pathParts.some((part) => part === "" || part === "." || part === "..")) {
                throw new Error(`Unsafe zip entry path segment rejected: ${relativeFilename}`);
              }

              const path = `${pluginDir}/${relativeFilename}`;
              dump(`[fast-note-sync] extracting file [${++count}/${files.length}]: ${relativeFilename} -> ${path}`);

              // 确保父目录存在 / Ensure parent directory exists
              if (pathParts.length > 1) {
                let currentPath = pluginDir;
                for (let i = 0; i < pathParts.length - 1; i++) {
                  currentPath += `/${pathParts[i]}`;
                  if (!(await this.plugin.app.vault.adapter.exists(currentPath))) {
                    dump(`[fast-note-sync] creating directory: ${currentPath}`);
                    await this.plugin.app.vault.adapter.mkdir(currentPath);
                  }
                }
              }

              dump(`[fast-note-sync] writing binary data to: ${path}`);
              const exactBuffer = content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength) as ArrayBuffer;
              await this.plugin.app.vault.adapter.writeBinary(path, exactBuffer);
            }
            dump("[fast-note-sync] all files successfully extracted and written to filesystem.");

            // 6. 热重载插件 / Hot reload plugin
            showSyncNotice($("setting.debug.version_installing_notice") || "正在安装指定版本插件...", 2500, { tone: "info" });
            dump("[fast-note-sync] initiating plugin hot reload...");

            const app = this.app as AppWithInternal;
            const plugins = app.plugins;
            if (!plugins) {
              throw new Error("Cannot find plugin manager.");
            }

            const id = this.plugin.manifest.id;
            dump("[fast-note-sync] target plugin ID to reload:", id);

            await new Promise((resolve) => window.setTimeout(resolve, 500));

            dump("[fast-note-sync] disabling plugin...");
            await plugins.disablePlugin(id);
            dump("[fast-note-sync] loading plugin manifests...");
            await plugins.loadManifests();
            dump("[fast-note-sync] enabling plugin...");
            await plugins.enablePlugin(id);

            dump("[fast-note-sync] hot reload finished successfully.");
            showSyncNotice($("setting.debug.version_install_success") || "插件安装并重载成功", 10000, { tone: "success" });
          } catch (e) {
            const errorMsg = e instanceof Error ? e.message : String(e);
            dumpError("[fast-note-sync] manual version install failed with error:", e);
            showSyncNotice(($("setting.debug.version_install_fail") || "插件安装失败") + ": " + errorMsg, 2500, { tone: "error" });
          } finally {
            dump("[fast-note-sync] startVersionInstall execution completed. Restoring button state.");
            btn.disabled = false;
            btn.textContent = originalText || $("setting.debug.version_install_btn");
          }
        })();
      },
      $("ui.button.confirm"),
      $("ui.button.cancel"),
      false,
    ).open();
  }

  private getDisplaySettingDefinitions(ctx: DeclarativeRowContext): DeclarativeSettingDef[] {
    let setFloatingActionValue: (value: string) => void = () => {}
    const mobileHint = tr("可在电脑上预设手机位置，通过统一界面或一次性导入应用到手机。", "Apply this preference on mobile via shared display settings or a one-time import.")
    const posDesc = [$("setting.remote.mobile_status_dot_pos_desc"), $("setting.remote.mobile_status_dot_pos_menu_116_hint"), mobileHint].join(" ")
    const plugin = this.plugin

    return [
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-share-profile",
        name: tr("跨设备统一界面", "Share display settings across devices"),
        rawDesc: tr("开启后，以本机界面为起点。其他设备收到 fns-ui.json 后自动应用，后续修改双向同步。关闭后各设备恢复自己的设置。需要开启配置同步。", "Use this display on all devices receiving fns-ui.json. Changes sync both ways. Turn off to restore each device’s preferences. Requires configuration sync."),
        configure: (setting) => {
          setting.addToggle(toggle => toggle.setValue(plugin.uiProfile.enabled).onChange(async enabled => {
            if (enabled && (!plugin.settings.configSyncEnabled || plugin.settings.readonlySyncEnabled ||
                configIsPathExcluded(plugin.uiProfilePath, plugin))) {
              toggle.setValue(false)
              showSyncNotice(tr("请开启可上传的配置同步，并允许同步 fns-ui.json。", "Enable writable config sync and allow fns-ui.json."), 5000, {tone:"error"})
              return
            }
            toggle.setDisabled(true)
            try {
              await plugin.saveUiProfile(enabled)
            } catch {
              toggle.setValue(plugin.uiProfile.enabled)
              showSyncNotice(tr("无法保存，请检查 fns-ui.json 是否已变更。", "Could not save. Check for changes to fns-ui.json."), 5000, {tone:"error"})
              await plugin.reloadUiProfile()
            } finally {
              toggle.setDisabled(false)
            }
          }))
        },
      }),
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-transfer-profile",
        name: tr("一次性导入界面", "One-time display transfer"),
        rawDesc: tr("在来源设备复制，发送到另一台设备后复制全文，再点击导入。仅覆盖本机显示偏好，不包含账号、同步规则和快捷操作。统一期间仅可复制。", "Copy on the source, transfer the text and import from the clipboard. Only local display preferences change. Import is disabled while sharing."),
        configure: (setting) => {
          setting.addButton(btn => btn.setButtonText(tr("复制", "Copy")).onClick(async () => {
            try {
              await navigator.clipboard.writeText(encodeUi(plugin.settings))
              showSyncNotice(tr("界面设置已复制。", "Display settings copied."), 2500, {tone:"info"})
            } catch {
              showSyncNotice(tr("复制失败，请检查剪贴板权限。", "Check clipboard permissions."), 4000, {tone:"error"})
            }
          }))
          setting.addButton(btn => btn.setButtonText(tr("从剪贴板导入", "Import from clipboard")).setDisabled(plugin.uiProfile.enabled).onClick(async () => {
            try {
              const profile = decodeUi(await navigator.clipboard.readText())
              if (!profile || plugin.uiProfile.enabled) throw new Error("Cannot import")
              const previous = uiSnapshot(plugin.settings)
              Object.assign(plugin.settings, profile)
              try { await plugin.saveSettings() }
              catch (error) { Object.assign(plugin.settings, previous); throw error }
              plugin.refreshProfileUi()
              showSyncNotice(tr("已导入本机界面。", "Display preferences imported."), 2500, {tone:"info"})
            } catch {
              showSyncNotice(tr("导入失败，请检查剪贴板权限和配置内容。", "Import failed. Check clipboard access and data."), 4000, {tone:"error"})
            }
          }))
        },
      }),
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-show-notice",
        name: $("setting.general.show_notice"),
        rawDesc: $("setting.general.show_notice_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.isShowNotice).onChange(async (value) => {
              if (value != this.plugin.settings.isShowNotice) {
                this.plugin.settings.isShowNotice = value
                await this.plugin.saveAndReloadServices()
                this.refreshState()
              }
            }),
          )
        },
      }),
      // 仅移动端且通知开启时显示子选项 / Show sub-option only on mobile with notifications enabled
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-mobile-toast-top",
        name: $("setting.general.mobile_toast_top"),
        rawDesc: $("setting.general.mobile_toast_top_desc"),
        visible: () => Platform.isMobile && this.plugin.settings.isShowNotice,
        configure: (setting) => {
          // 用闭包保存 TextComponent，供测试按钮读取当前输入值 / Capture TextComponent for test button to read current value
          let toastTopText: TextComponent
          setting
            .addText((text) => {
              text
                .setPlaceholder(Platform.isTablet ? "126" : "110")
                .setValue(this.plugin.settings.mobileToastTop.toString())
                .onChange(async (value) => {
                  const numValue = parseInt(value)
                  if (!isNaN(numValue) && numValue >= 0) {
                    this.plugin.settings.mobileToastTop = numValue
                    this.plugin.applyMobileToastTop()
                    await this.plugin.saveAndReloadServices()
                  }
                })
              toastTopText = text
            })
            .addButton((btn) =>
              btn.setButtonText($("setting.general.mobile_toast_top_test")).onClick(() => {
                const current = parseInt(toastTopText.getValue())
                const top = isNaN(current) ? this.plugin.settings.mobileToastTop : current
                showTestToast(top)
              }),
            )
        },
      }),
      // 状态栏图标显示开关（参考 Notebook Navigator 工具栏按钮切换条）/ Status bar icon visibility toggles
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-status-bar-icons",
        name: $("setting.display.status_bar_icons"),
        rawDesc: $("setting.display.status_bar_icons_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting.setDesc($("setting.display.status_bar_icons_desc"))
          renderStatusBarIconToggles(setting, this.plugin)
        },
      }),
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-show-share-icon",
        name: $("setting.general.show_share_icon"),
        rawDesc: $("setting.general.show_share_icon_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.showShareIcon).onChange(async (value) => {
              if (value != this.plugin.settings.showShareIcon) {
                this.plugin.settings.showShareIcon = value
                await this.plugin.saveAndReloadServices()
                this.plugin.shareIndicatorManager.regenerateCss()
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-share-manage",
        name: $("setting.general.share_manage"),
        rawDesc: $("setting.general.share_manage_desc"),
        configure: (setting) => {
          setting.addButton((btn) =>
            btn.setButtonText($("setting.general.share_manage_button")).onClick(() => {
              new ShareManageModal(this.app, this.plugin).open()
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-show-upgrade-badge",
        name: $("setting.general.show_upgrade_badge"),
        rawDesc: $("setting.general.show_upgrade_badge_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.showUpgradeBadge).onChange(async (value) => {
              if (value != this.plugin.settings.showUpgradeBadge) {
                this.plugin.settings.showUpgradeBadge = value
                await this.plugin.saveAndReloadServices()
                this.plugin.menuManager?.refreshUpgradeBadge()
                // 触发设置变更事件以通知 React 视图 / Trigger settings change event to notify React views
                this.app.workspace.trigger("fns:settings-change")
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-dashboard-on-startup",
        name: $("ui.tools.startup"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.dashboardOnStartup).onChange(async (value) => {
              this.plugin.settings.dashboardOnStartup = value
              await this.plugin.saveSettings()
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-floating-status",
        name: $("ui.tools.ball"),
        rawDesc: $("ui.tools.ballHint"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting
            .setDesc($("ui.tools.ballHint"))
            .setClass("fns-setting-item-checkbox")
            .addToggle((toggle) =>
              toggle.setValue(this.plugin.settings.floatingStatus).onChange(async (value) => {
                this.plugin.settings.floatingStatus = value
                await this.plugin.saveSettings()
              }),
            )
        },
      }),
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-floating-custom-action",
        name: $("setting.general.floating_custom_action"),
        rawDesc: $("setting.general.floating_custom_action_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting
            .setDesc($("setting.general.floating_custom_action_desc"))
            .setClass("fns-setting-item-checkbox")
            .addToggle((toggle) =>
              toggle.setValue(this.plugin.settings.floatingCustomActionEnabled).onChange(async (value) => {
                this.plugin.settings.floatingCustomActionEnabled = value
                if (value && !isFloatingActionId(this.plugin.settings.floatingAction)) {
                  this.plugin.settings.floatingAction = "sync"
                  setFloatingActionValue("sync")
                }
                await this.plugin.saveSettings()
                if (value) showSyncNotice($("setting.general.floating_custom_action_notice"), 5000, { tone: "info" })
              }),
            )
        },
      }),
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-floating-action",
        name: $("setting.general.floating_action"),
        rawDesc: $("setting.general.floating_action_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting.setDesc($("setting.general.floating_action_desc")).addDropdown((dropdown) => {
            for (const action of FLOATING_ACTIONS) dropdown.addOption(action.id, $(action.labelKey))
            setFloatingActionValue = (value) => {
              dropdown.setValue(value)
            }
            dropdown
              .setValue(isFloatingActionId(this.plugin.settings.floatingAction) ? this.plugin.settings.floatingAction : "sync")
              .onChange(async (value) => {
                if (!isFloatingActionId(value)) return
                this.plugin.settings.floatingAction = value
                await this.plugin.saveSettings()
              })
          })
          return () => {
            setFloatingActionValue = () => {}
          }
        },
      }),
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-floating-sections",
        name: $("setting.general.floating_sections"),
        rawDesc: $("setting.general.floating_sections_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting.setDesc($("setting.general.floating_sections_desc"))
          renderFloatingPanelSectionToggles(setting, this.plugin)
        },
      }),
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-floating-buttons",
        name: tr("悬浮球快捷按钮", "Floating ball buttons"),
        rawDesc: tr("点击图标开关控制悬浮球弹出面板顶部快捷按钮的显示与隐藏", "Toggle which quick action buttons are shown in the floating ball popup"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting.setDesc(tr("点击图标开关控制悬浮球弹出面板顶部快捷按钮的显示与隐藏", "Toggle which quick action buttons are shown in the floating ball popup"))
          renderFloatingButtonToggles(setting, this.plugin)
        },
      }),
      // 同步状态指示器 / Sync status indicator
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-show-sync-indicator",
        name: $("setting.display.show_sync_indicator"),
        rawDesc: $("setting.display.show_sync_indicator_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.showSyncIndicator).onChange(async (value) => {
              this.plugin.settings.showSyncIndicator = value
              if (!value) {
                this.plugin.menuManager?.setSyncStatus(false)
              }
              await this.plugin.saveSettings()
            }),
          )
          // 在标签右侧嵌入合成图标的静态预览 / Embed static composite icon preview next to label
          const preview = setting.nameEl.createDiv("fns-sync-indicator-preview")
          const previewContainer = preview.createDiv("fns-ribbon-container")
          setIcon(previewContainer, "wifi")
          const previewSpinner = previewContainer.createDiv("fns-sync-spinner")
          previewSpinner.classList.add("fns-sync-preview")
          setIcon(previewSpinner, "refresh-cw")
        },
      }),
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-desktop-status-icon-pos",
        visible: () => !Platform.isMobile,
        name: tr("电脑端服务连通状态显示", "Desktop connection status icon"),
        rawDesc: tr("选择本机悬浮状态图标的位置，不影响侧边栏和状态栏。", "Position the floating icon on this computer independently of the ribbon and status bar."),
        configure: (setting) => {
          setting.addDropdown((dropdown) => dropdown
            .addOption("hidden", $("setting.remote.mobile_status_dot_pos_hidden"))
            .addOption("top-right", tr("右上", "Top right"))
            .addOption("top-left", tr("左上", "Top left"))
            .addOption("bottom-right", tr("右下", "Bottom right"))
            .addOption("bottom-left", tr("左下", "Bottom left"))
            .setValue(this.plugin.settings.desktopStatusIconPosition ?? "hidden")
            .onChange(async (value) => {
              const settings = this.plugin.settings
              settings.desktopStatusIconPosition = value as typeof settings.desktopStatusIconPosition
              this.plugin.menuManager?.updateDesktopStatusIcon()
              await this.plugin.saveSettings()
            }))
        },
      }),
      buildRenderedSettingDef(ctx, "DISPLAY", {
        id: "display-mobile-status-dot-pos",
        name: $("setting.remote.mobile_status_dot_pos"),
        rawDesc: $("setting.remote.mobile_status_dot_pos_desc"),
        searchDesc: posDesc.replace(/\s+/g, " ").trim(),
        configure: (setting) => {
          const infoEl = setting.settingEl.querySelector(".setting-item-info")
          let menuBar116Hint: HTMLElement | null = null
          const initialPos = this.plugin.settings.mobileStatusDotPosition || "top-right"
          setting.addDropdown((dropdown) =>
            dropdown
              .addOption("hidden", $("setting.remote.mobile_status_dot_pos_hidden"))
              .addOption("top-right", $("setting.remote.mobile_status_dot_pos_tr"))
              .addOption("top-left", $("setting.remote.mobile_status_dot_pos_tl"))
              .addOption("bottom-right", $("setting.remote.mobile_status_dot_pos_br"))
              .addOption("bottom-left", $("setting.remote.mobile_status_dot_pos_bl"))
              .addOption("menu-bar", $("setting.remote.mobile_status_dot_pos_menu"))
              .setValue(initialPos)
              .onChange(async (value: string) => {
                this.plugin.settings.mobileStatusDotPosition = value as "hidden" | "top-right" | "top-left" | "bottom-right" | "bottom-left" | "menu-bar"
                menuBar116Hint?.toggleClass("fns-hidden", value !== "menu-bar")
                await this.plugin.saveSettings()
                if (Platform.isMobile) this.plugin.menuManager?.updateRibbonIcon(this.plugin.websocket.isAuth)
              }),
          )
          menuBar116Hint = infoEl?.createDiv("fns-setting-warning") ?? null
          if (menuBar116Hint) {
            setIcon(menuBar116Hint.createSpan(), "info")
            menuBar116Hint.createSpan({ text: $("setting.remote.mobile_status_dot_pos_menu_116_hint") })
            menuBar116Hint.toggleClass("fns-hidden", initialPos !== "menu-bar")
          }
          if (!Platform.isMobile) {
            const hint = infoEl?.createDiv("fns-setting-warning")
            if (hint) {
              setIcon(hint.createSpan(), "smartphone")
              hint.createSpan({ text: mobileHint })
            }
          }
        },
      }),
    ]
  }

  private renderDisplaySettings(set: HTMLElement) {
    const ctx = this.getDeclarativeContext()
    renderDefinitionsLegacy(this.getDisplaySettingDefinitions(ctx), ctx, set)
  }

  private addSectionDescription(set: HTMLElement, text: string) {
    const heading = new Setting(set).setHeading().setClass("fast-note-sync-settings-tag-desc")
    setIcon(heading.descEl.createSpan(), "info")
    heading.descEl.createSpan({ text })
  }

  private getRemoteSettingDefinitions(ctx: DeclarativeRowContext): DeclarativeSettingDef[] {
    return [
      buildRenderedSettingDef(ctx, "REMOTE", {
        id: "remote-setup-panel",
        name: $("setting.remote.paste_config"),
        searchDesc: `${$("setting.remote.setup_desc")} ${$("setting.remote.paste_config")}`,
        customBlock: true,
        configure: (setting) => {
          this.addSectionDescription(setting.settingEl, $("setting.remote.setup_desc"))

          const apiSet = setting.settingEl.createDiv("fast-note-sync-settings fns-custom-block-body")
          const root = createRoot(apiSet)
          this.roots.push(root)
          root.render(<SettingsView plugin={this.plugin} />)

          return () => {
            const idx = this.roots.indexOf(root)
            if (idx !== -1) this.roots.splice(idx, 1)
            try {
              root.unmount()
            } catch {
              /* ignore */
            }
          }
        },
      }),
      buildRenderedSettingDef(ctx, "REMOTE", {
        id: "remote-api-url",
        name: $("setting.remote.api_url"),
        rawDesc: $("setting.remote.api_url_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-vertical").addText((text) =>
            text
              .setPlaceholder($("setting.remote.api_url_placeholder"))
              .setValue(this.remoteConnectionValue("api"))
              .onChange((value) => {
                const scheduler = this.getRemoteSaveScheduler()
                if (value != scheduler.pendingValue("api")) {
                  scheduler.schedule({ api: value }, "api")
                }
              }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "REMOTE", {
        id: "remote-http-warning",
        name: "",
        searchable: false,
        customBlock: true,
        visible: () => {
          const effectiveApi = this.remoteConnectionValue("api")
          return Boolean(effectiveApi && effectiveApi.toLowerCase().startsWith("http://"))
        },
        configure: (setting) => {
          const warningEl = setting.settingEl.createDiv("fns-setting-warning")
          setIcon(warningEl.createSpan(), "alert-triangle")
          warningEl.createSpan({ text: $("setting.remote.http_warning") })
        },
      }),
      buildRenderedSettingDef(ctx, "REMOTE", {
        id: "remote-api-token",
        name: $("setting.remote.api_token"),
        rawDesc: $("setting.remote.api_token_desc"),
        configure: (setting) => {
          let tokenInputEl: HTMLInputElement | null = null
          let isTokenVisible = false
          setting
            .setClass("fns-setting-item-vertical")
            .addText((text) => {
              tokenInputEl = text.inputEl
              text.inputEl.type = "password"
              text
                .setPlaceholder($("setting.remote.api_token_placeholder"))
                .setValue(this.remoteConnectionValue("apiToken"))
                .onChange((value) => {
                  const scheduler = this.getRemoteSaveScheduler()
                  if (value != scheduler.pendingValue("apiToken")) {
                    scheduler.schedule({ apiToken: value }, "")
                  }
                })
            })
            .addExtraButton((btn) => {
              btn.setIcon("eye").onClick(() => {
                isTokenVisible = !isTokenVisible
                if (tokenInputEl) {
                  tokenInputEl.type = isTokenVisible ? "text" : "password"
                }
                btn.setIcon(isTokenVisible ? "eye-off" : "eye")
              })
            })
        },
      }),
      buildRenderedSettingDef(ctx, "REMOTE", {
        id: "remote-vault-name",
        name: $("setting.remote.vault_name"),
        rawDesc: $("setting.remote.vault_name_desc"),
        configure: (setting) => {
          setting.addText((text) => {
            text
              .setPlaceholder($("setting.remote.vault_name"))
              .setValue(this.plugin.settings.vault)

            text.inputEl.readOnly = true
            text.inputEl.addClass("fns-clickable")

            text.inputEl.addEventListener("focus", () => {
              text.inputEl.blur()
            })

            text.inputEl.onclick = () => {
              new VaultNameModal(this.app, this.plugin.settings.vault, async (newValue) => {
                await updateVaultName(this.plugin, newValue);
                this.refresh();
                showSyncNotice($("setting.debug.clear_cache_success") || "Sync cache cleared successfully", 2500, { tone: "success" });
              }).open()
            }
          })
        },
      }),
      buildRenderedSettingDef(ctx, "REMOTE", {
        id: "remote-auto-redirect",
        name: $("setting.remote.auto_redirect"),
        rawDesc: $("setting.remote.auto_redirect_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.autoRedirectEnabled).onChange(async (value) => {
              this.plugin.settings.autoRedirectEnabled = value
              await this.plugin.saveAndReloadServices()
              this.refreshState()
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "REMOTE", {
        id: "remote-allowed-redirect-domains",
        name: $("setting.remote.allowed_redirect_domains") || "跳转域名允许清单",
        rawDesc:
          $("setting.remote.allowed_redirect_domains_desc") ||
          "设置允许自动重定向的目标域名列表。相同域名下的重定向默认允许。多条规则请使用换行或逗号分隔，支持通配符（如 *.example.com）。",
        visible: () => this.plugin.settings.autoRedirectEnabled,
        configure: (setting) => {
          setting.addTextArea((text) =>
            text
              .setPlaceholder("例如: *.example.com\nbackup.myvault.cn")
              .setValue(this.plugin.settings.allowedRedirectDomains || "")
              .onChange(async (value) => {
                this.plugin.settings.allowedRedirectDomains = value
                await this.plugin.saveSettings()
              }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "REMOTE", {
        id: "remote-ws-pre-probe",
        name: $("setting.remote.ws_pre_probe"),
        rawDesc: $("setting.remote.ws_pre_probe_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.wsPreProbeEnabled).onChange(async (value) => {
              this.plugin.settings.wsPreProbeEnabled = value
              await this.plugin.saveAndReloadServices()
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "REMOTE", {
        id: "remote-client-name",
        name: $("setting.remote.client_name"),
        rawDesc:
          $("setting.remote.client_name_desc") +
          "\n*(隐私提示：若不配置将默认回退为操作系统通用标识，如需自定义建议使用不包含您真实全名或设备隐私特征的代号)*",
        configure: (setting) => {
          setting.addText((text) =>
            text
              .setPlaceholder($("setting.remote.client_name_placeholder"))
              .setValue(this.plugin.localStorageManager.getMetadata("clientName") as string)
              .onChange((value) => {
                const trimmedValue = value.trim()
                if (trimmedValue != this.plugin.localStorageManager.getMetadata("clientName")) {
                  this.plugin.localStorageManager.setMetadata("clientName", trimmedValue)
                }
              }),
          )
        },
      }),
    ]
  }

  private renderRemoteSettings(set: HTMLElement) {
    const ctx = this.getDeclarativeContext()
    renderDefinitionsLegacy(this.getRemoteSettingDefinitions(ctx), ctx, set)
  }

  private getShortcutSettingDefinitions(ctx: DeclarativeRowContext): DeclarativeSettingDef[] {
    const onReset = () => {
      if (!this.declarativeMounted) {
        this.lastViewMode = "" // 强制重新渲染内容
        this.refresh()
      }
    }

    return [
      buildRenderedSettingDef(ctx, "SHORTCUT", {
        id: "shortcut-title-desc",
        name: "",
        searchable: false,
        customBlock: true,
        configure: (setting) => {
          this.addSectionDescription(setting.settingEl, $("setting.shortcut.title_desc"))
        },
      }),
      buildRenderedSettingDef(ctx, "SHORTCUT", {
        id: "shortcut-open-log",
        name: $("setting.shortcut.open_log"),
        rawDesc: $("setting.shortcut.open_log_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting.setDesc($("setting.shortcut.open_log_desc"))
          attachShortcutSetting(setting, this.plugin, "open-sync-log", "Mod+Shift+Q", onReset)
        },
      }),
      buildRenderedSettingDef(ctx, "SHORTCUT", {
        id: "shortcut-open-menu",
        name: $("setting.shortcut.open_menu"),
        rawDesc: $("setting.shortcut.open_menu_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting.setDesc($("setting.shortcut.open_menu_desc"))
          attachShortcutSetting(setting, this.plugin, "open-sync-menu", "Mod+Shift+W", onReset)
        },
      }),
      buildRenderedSettingDef(ctx, "SHORTCUT", {
        id: "shortcut-open-settings",
        name: $("setting.shortcut.open_settings"),
        rawDesc: $("setting.shortcut.open_settings_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting.setDesc($("setting.shortcut.open_settings_desc"))
          attachShortcutSetting(setting, this.plugin, "open-settings", "Mod+Shift+S", onReset)
        },
      }),
    ]
  }

  private renderShortcutSettings(set: HTMLElement) {
    const ctx = this.getDeclarativeContext()
    renderDefinitionsLegacy(this.getShortcutSettingDefinitions(ctx), ctx, set)
  }

  private getSyncSettingDefinitions(ctx: DeclarativeRowContext): DeclarativeSettingDef[] {
    return [
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-auto-note",
        name: $("setting.sync.auto_note"),
        rawDesc: $("setting.sync.auto_note_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.syncEnabled).onChange(async (value) => {
              if (value != this.plugin.settings.syncEnabled) {
                this.plugin.settings.syncEnabled = value
                this.refreshState()
                await this.plugin.saveAndReloadServices("syncEnabled")
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-auto-config",
        name: $("setting.sync.auto_config"),
        rawDesc: $("setting.sync.auto_config_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.configSyncEnabled).onChange(async (value) => {
              if (value != this.plugin.settings.configSyncEnabled) {
                this.plugin.settings.configSyncEnabled = value
                await this.plugin.saveAndReloadServices("configSyncEnabled")
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-config-strategy",
        name: $("setting.sync.config_strategy"),
        rawDesc: $("setting.sync.config_strategy_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting
            .setDesc($("setting.sync.config_strategy_desc"))
            .addDropdown((dropdown) =>
              dropdown
                .addOption("", $("setting.sync.inherit_strategy"))
                .addOption("latest", $("setting.sync.strategy_default"))
                .addOption("manualMerge", $("setting.sync.strategy_manual"))
                .setValue(this.plugin.settings.configSyncStrategy || "")
                .onChange(async (value) => {
                  this.plugin.settings.configSyncStrategy = value
                  await this.plugin.saveAndReloadServices("configSyncStrategy")
                }),
            )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-binary-limit",
        name: $("setting.sync.binary_limit"),
        rawDesc: $("setting.sync.binary_limit_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.binarySyncLimitEnabled).onChange(async (value) => {
              if (value != this.plugin.settings.binarySyncLimitEnabled) {
                this.plugin.settings.binarySyncLimitEnabled = value
                this.refreshState()
                await this.plugin.saveAndReloadServices("binarySyncLimitEnabled")
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-attachment-limit",
        name: $("setting.sync.attachment_limit"),
        rawDesc: $("setting.sync.attachment_limit_desc") + "\n" + $("setting.sync.hash_sampling_desc"),
        visible: () => this.plugin.settings.binarySyncLimitEnabled,
        configure: (setting) => {
          setting.addText((text) =>
            text
              .setPlaceholder("50")
              .setValue((this.plugin.settings.attachmentSyncLimit ?? 50).toString())
              .onChange(async (value) => {
                const numValue = parseInt(value)
                if (!isNaN(numValue) && numValue >= 0) {
                  this.plugin.settings.attachmentSyncLimit = numValue
                  await this.plugin.saveAndReloadServices()
                }
              }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-note-limit",
        name: $("setting.sync.note_limit"),
        rawDesc: $("setting.sync.note_limit_desc"),
        configure: (setting) => {
          setting.addText((text) =>
            text
              .setPlaceholder("20")
              .setValue((this.plugin.settings.noteSyncLimit ?? 20).toString())
              .onChange(async (value) => {
                const numValue = parseInt(value)
                if (!isNaN(numValue) && numValue >= 0) {
                  this.plugin.settings.noteSyncLimit = numValue
                  await this.plugin.saveAndReloadServices()
                }
              }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-pdf-state",
        name: $("setting.sync.pdf_state"),
        rawDesc: $("setting.sync.pdf_state_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.pdfSyncEnabled).onChange(async (value) => {
              if (value != this.plugin.settings.pdfSyncEnabled) {
                this.plugin.settings.pdfSyncEnabled = value
                await this.plugin.saveAndReloadServices()
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-offline-delete",
        name: $("setting.sync.offline_delete"),
        rawDesc: $("setting.sync.offline_delete_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.offlineDeleteSyncEnabled).onChange(async (value) => {
              if (value != this.plugin.settings.offlineDeleteSyncEnabled) {
                this.plugin.settings.offlineDeleteSyncEnabled = value
                await this.plugin.saveAndReloadServices()
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-manual-sync",
        name: $("setting.sync.manual_sync"),
        rawDesc: $("setting.sync.manual_sync_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.manualSyncEnabled).onChange(async (value) => {
              if (value != this.plugin.settings.manualSyncEnabled) {
                this.plugin.settings.manualSyncEnabled = value
                await this.plugin.saveAndReloadServices()
                if (!value) this.plugin.setSetupHold(false)
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-readonly-sync",
        name: $("setting.sync.readonly_sync"),
        rawDesc: $("setting.sync.readonly_sync_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.readonlySyncEnabled).onChange(async (value) => {
              if (value != this.plugin.settings.readonlySyncEnabled) {
                this.plugin.settings.readonlySyncEnabled = value
                await this.plugin.saveAndReloadServices()
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-idle-pause-days",
        name: $("setting.sync.idle_pause_days"),
        rawDesc: $("setting.sync.idle_pause_days_desc"),
        configure: (setting) => {
          setting.addText((text) => {
            const input = text.inputEl
            input.type = "number"
            input.min = "0"
            input.step = "1"
            input.inputMode = "numeric"
            input.required = true
            input.setAttribute("aria-label", $("setting.sync.idle_pause_days"))
            const store = this.plugin.localStorageManager
            const restore = () => text.setValue(String(Number(store.getMetadata("idlePauseDays")) || 0))
            restore()
            input.addEventListener("change", () => {
              const days = input.valueAsNumber
              if (!input.validity.valid || !Number.isSafeInteger(days) || days < 0) {
                restore()
                return
              }
              store.setMetadata("idlePauseDays", days)
              this.plugin.websocket.refreshIdlePause()
            })
          })
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-auto-pause-minimized",
        name: $("setting.sync.auto_pause_minimized"),
        rawDesc: $("setting.sync.auto_pause_minimized_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.autoPauseMinimized).onChange(async (value) => {
              if (value != this.plugin.settings.autoPauseMinimized) {
                this.plugin.settings.autoPauseMinimized = value
                await this.plugin.saveAndReloadServices()
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-mobile-blur-pause",
        name: $("setting.sync.mobile_blur_pause"),
        rawDesc: $("setting.sync.mobile_blur_pause_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.mobileBlurPauseEnabled).onChange(async (value) => {
              if (value != this.plugin.settings.mobileBlurPauseEnabled) {
                this.plugin.settings.mobileBlurPauseEnabled = value
                await this.plugin.saveAndReloadServices()
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-smart",
        name: $("setting.sync.smart"),
        rawDesc: $("setting.sync.smart_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting
            .setClass("fns-setting-item-checkbox")
            .setDesc($("setting.sync.smart_desc"))
            .addToggle((toggle) =>
              toggle.setValue(this.plugin.settings.smartSync).onChange(async (value) => {
                this.plugin.settings.smartSync = value
                await this.plugin.saveSettings()
                this.refreshState()
              }),
            )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-advanced",
        name: $("setting.sync.advanced"),
        rawDesc: $("setting.sync.advanced_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting
            .setClass("fns-setting-item-checkbox")
            .setDesc($("setting.sync.advanced_desc"))
            .addToggle((toggle) =>
              toggle.setValue(this.plugin.settings.advancedSyncSettings).onChange(async (value) => {
                this.plugin.settings.advancedSyncSettings = value
                await this.plugin.saveSettings()
                this.refreshState()
              }),
            )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-audit",
        name: $("setting.sync.audit"),
        rawDesc: $("setting.sync.audit_desc"),
        useMarkdownDesc: false,
        visible: () => Boolean(this.plugin.settings.advancedSyncSettings && this.plugin.settings.smartSync),
        configure: (setting) => {
          setting
            .setClass("fns-setting-item-checkbox")
            .setDesc($("setting.sync.audit_desc"))
            .addToggle((toggle) =>
              toggle.setValue(this.plugin.settings.backgroundAudit).onChange(async (value) => {
                this.plugin.settings.backgroundAudit = value
                await this.plugin.saveSettings()
                this.refreshState()
              }),
            )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-sequence",
        name: $("setting.sync.sequence"),
        rawDesc: $("setting.sync.sequence_desc"),
        useMarkdownDesc: false,
        visible: () => Boolean(this.plugin.settings.advancedSyncSettings),
        configure: (setting) => {
          setting
            .setClass("fns-setting-item-checkbox")
            .setDesc($("setting.sync.sequence_desc"))
            .addToggle((toggle) =>
              toggle.setValue(this.plugin.settings.changeSequence).onChange(async (value) => {
                this.plugin.settings.changeSequence = value
                await this.plugin.saveSettings()
                this.refreshState()
              }),
            )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-private-chunks",
        name: $("setting.sync.private_chunks"),
        rawDesc: $("setting.sync.private_chunks_desc"),
        useMarkdownDesc: false,
        visible: () => Boolean(this.plugin.settings.advancedSyncSettings),
        configure: (setting) => {
          setting
            .setClass("fns-setting-item-checkbox")
            .setDesc($("setting.sync.private_chunks_desc"))
            .addToggle((toggle) =>
              toggle.setValue(this.plugin.settings.privateChunks).onChange(async (value) => {
                this.plugin.settings.privateChunks = value
                await this.plugin.saveSettings()
                this.refreshState()
              }),
            )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-fast-resume",
        name: $("setting.sync.fast_resume"),
        rawDesc: $("setting.sync.fast_resume_desc"),
        useMarkdownDesc: false,
        visible: () => Boolean(this.plugin.settings.advancedSyncSettings && Platform.isMobile),
        configure: (setting) => {
          setting
            .setClass("fns-setting-item-checkbox")
            .setDesc($("setting.sync.fast_resume_desc"))
            .addToggle((toggle) =>
              toggle.setValue(this.plugin.settings.fastMobileResume).onChange(async (value) => {
                this.plugin.settings.fastMobileResume = value
                await this.plugin.saveSettings()
              }),
            )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-hash-limit-toggle",
        name: $("setting.sync.hash_limit_toggle"),
        rawDesc: $("setting.sync.hash_limit_toggle_desc"),
        visible: () => Boolean(this.plugin.settings.advancedSyncSettings),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.hashSyncLimitEnabled === true).onChange(async (value) => {
              if (value != this.plugin.settings.hashSyncLimitEnabled) {
                this.plugin.settings.hashSyncLimitEnabled = value
                this.refreshState()
                await this.plugin.saveAndReloadServices()
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-hash-limit",
        name: $("setting.sync.hash_limit"),
        rawDesc: $("setting.sync.hash_limit_desc"),
        visible: () => Boolean(this.plugin.settings.advancedSyncSettings && this.plugin.settings.hashSyncLimitEnabled === true),
        configure: (setting) => {
          setting.addText((text) =>
            text
              .setPlaceholder("50000")
              .setValue((this.plugin.settings.hashSyncLimit ?? 50000).toString())
              .onChange(async (value) => {
                const numValue = parseInt(value)
                if (!isNaN(numValue) && numValue >= 0) {
                  this.plugin.settings.hashSyncLimit = numValue
                  await this.plugin.saveAndReloadServices()
                }
              }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-concurrency-control",
        name: $("setting.sync.concurrency_control"),
        rawDesc: $("setting.sync.concurrency_control_desc"),
        visible: () => Boolean(this.plugin.settings.advancedSyncSettings),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.concurrencyControlEnabled).onChange(async (value) => {
              if (value != this.plugin.settings.concurrencyControlEnabled) {
                this.plugin.settings.concurrencyControlEnabled = value
                this.plugin.menuManager.refreshConcurrencyIndicator()
                this.refreshState()
                await this.plugin.saveAndReloadServices("concurrencyControlEnabled")
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-max-concurrency",
        name: $("setting.sync.max_concurrency"),
        rawDesc: $("setting.sync.max_concurrency_desc"),
        visible: () => Boolean(this.plugin.settings.advancedSyncSettings && this.plugin.settings.concurrencyControlEnabled),
        configure: (setting) => {
          let concurrencySlider: SliderComponent | null = null
          let concurrencyText: TextComponent | null = null
          setting
            .addSlider((slider) => {
              concurrencySlider = slider
              slider
                .setLimits(1, 200, 1)
                .setValue(this.plugin.settings.maxConcurrentUploads)
                .onChange(async (value) => {
                  if (concurrencyText && concurrencyText.getValue() !== String(value)) {
                    concurrencyText.setValue(String(value))
                  }
                  if (value != this.plugin.settings.maxConcurrentUploads) {
                    this.plugin.settings.maxConcurrentUploads = value
                    this.plugin.menuManager.refreshConcurrencyIndicator()
                    await this.plugin.saveAndReloadServices("maxConcurrentUploads")
                  }
                })
            })
            .addText((text) => {
              concurrencyText = text
              text.inputEl.type = "number"
              text.inputEl.min = "1"
              text.inputEl.max = "200"
              text.inputEl.addClass("fns-concurrency-number-input")
              text
                .setPlaceholder("20")
                .setValue(String(this.plugin.settings.maxConcurrentUploads))
                .onChange(async (value) => {
                  const parsed = parseInt(value, 10)
                  if (!isNaN(parsed) && parsed >= 1 && parsed <= 200) {
                    if (concurrencySlider && concurrencySlider.getValue() !== parsed) {
                      concurrencySlider.setValue(parsed)
                    }
                    if (parsed !== this.plugin.settings.maxConcurrentUploads) {
                      this.plugin.settings.maxConcurrentUploads = parsed
                      this.plugin.menuManager.refreshConcurrencyIndicator()
                      await this.plugin.saveAndReloadServices("maxConcurrentUploads")
                    }
                  }
                })
            })
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-list-mode",
        name: $("setting.sync.list_mode"),
        rawDesc: $("setting.sync.list_mode_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-vertical").addDropdown((dropdown) =>
            dropdown
              .addOption("blacklist", $("setting.sync.list_mode_blacklist"))
              .addOption("whitelist", $("setting.sync.list_mode_whitelist"))
              .setValue(this.plugin.settings.syncListMode === "whitelist" ? "whitelist" : "blacklist")
              .onChange(async (value) => {
                this.plugin.settings.syncListMode = value === "whitelist" ? "whitelist" : "blacklist"
                await this.plugin.saveAndReloadServices()
              }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-ignore-guide",
        name: tr("忽略建议", "Suggested exclusions"),
        rawDesc: tr("先预览再选择。可选用 AI 协助，默认离线。", "Review local suggestions. AI assistance is optional."),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting
            .setDesc(tr("先预览再选择。可选用 AI 协助，默认离线。", "Review local suggestions. AI assistance is optional."))
            .addButton((b) => b.setButtonText(tr("查看建议", "Review suggestions")).onClick(() => new IgnoreGuide(this.plugin).open()))
        },
      }),
      this.createRuleSettingDef(
        ctx,
        "SYNC",
        "sync-exclude-folders",
        $("setting.sync.exclude"),
        $("setting.sync.exclude_desc"),
        () => parseRules(this.plugin.settings.syncExcludeFolders),
        async (rules) => {
          this.plugin.settings.syncExcludeFolders = JSON.stringify(rules)
          await this.plugin.saveAndReloadServices()
        },
        true,
        $("ui.button.add_rule"),
        $("setting.sync.exclude_placeholder"),
        $("ui.button.edit_exclude"),
        true,
      ),
      this.createRuleSettingDef(
        ctx,
        "SYNC",
        "sync-exclude-extensions",
        $("setting.sync.exclude_extensions"),
        $("setting.sync.exclude_extensions_desc"),
        () => parseRules(this.plugin.settings.syncExcludeExtensions),
        async (rules) => {
          this.plugin.settings.syncExcludeExtensions = JSON.stringify(rules)
          await this.plugin.saveAndReloadServices()
        },
        false,
        $("ui.button.add_rule"),
        $("setting.sync.exclude_extensions_placeholder"),
        $("ui.button.edit_extension"),
      ),
      this.createRuleSettingDef(
        ctx,
        "SYNC",
        "sync-exclude-whitelist",
        $("setting.sync.exclude_whitelist"),
        $("setting.sync.exclude_whitelist_desc"),
        () => parseRules(this.plugin.settings.syncExcludeWhitelist),
        async (rules) => {
          this.plugin.settings.syncExcludeWhitelist = JSON.stringify(rules)
          await this.plugin.saveAndReloadServices()
        },
        true,
        $("ui.button.add_rule"),
        $("setting.sync.exclude_placeholder"),
        $("ui.button.edit_whitelist"),
        true,
      ),
      this.createRuleSettingDef(
        ctx,
        "SYNC",
        "sync-config-dirs",
        $("setting.sync.config_dirs"),
        $("setting.sync.config_dirs_desc"),
        () => parseRules(this.plugin.settings.configSyncOtherDirs),
        async (rules) => {
          this.plugin.settings.configSyncOtherDirs = JSON.stringify(rules)
          await this.plugin.saveAndReloadServices()
        },
        false,
        $("ui.button.add_dir"),
        $("setting.sync.config_dirs_placeholder"),
        $("ui.button.edit_dir"),
        true,
        { onlyFolders: true, onlyHidden: false, excludeConfigDir: true },
      ),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-delay",
        name: $("setting.sync.sync_delay"),
        rawDesc: $("setting.sync.sync_delay_desc"),
        configure: (setting) => {
          setting.addText((text) =>
            text
              .setPlaceholder("0")
              .setValue(this.plugin.settings.syncUpdateDelay.toString())
              .onChange(async (value) => {
                const numValue = parseInt(value)
                if (!isNaN(numValue) && numValue >= 0) {
                  this.plugin.settings.syncUpdateDelay = numValue
                  await this.plugin.saveAndReloadServices()
                }
              }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-merge-strategy",
        name: $("setting.sync.merge_strategy"),
        rawDesc: $("setting.sync.merge_strategy_desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-vertical").addDropdown((dropdown) =>
            dropdown
              .addOption("", $("setting.sync.strategy_default"))
              .addOption("newTimeMerge", $("setting.sync.strategy_new"))
              .addOption("ignoreTimeMerge", $("setting.sync.strategy_force"))
              .addOption("manualMerge", $("setting.sync.strategy_manual"))
              .setValue(this.plugin.settings.offlineSyncStrategy || "")
              .onChange(async (value) => {
                this.plugin.settings.offlineSyncStrategy = value
                await this.plugin.saveAndReloadServices("offlineSyncStrategy")
                this.plugin.websocket.sendClientInfo()
              }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "SYNC", {
        id: "sync-conflict-window",
        name: $("setting.sync.conflict_window"),
        rawDesc: $("setting.sync.conflict_window_desc"),
        useMarkdownDesc: false,
        configure: (setting) => {
          setting
            .setClass("fns-setting-item-vertical fns-conflict-window-setting")
            .setDesc($("setting.sync.conflict_window_desc"))
            .addText((text) => {
              const input = text.inputEl
              input.type = "number"
              input.min = "0"
              input.step = "1"
              input.inputMode = "numeric"
              input.required = true
              input.setAttribute("aria-label", $("setting.sync.conflict_window"))
              const restore = () => text.setValue(String(this.plugin.settings.conflictWindowSeconds ?? DEFAULT_CONFLICT_WINDOW_SECONDS))
              restore()
              input.addEventListener("change", () => {
                const settings = this.plugin.settings
                const seconds = input.valueAsNumber
                if (!input.validity.valid || !Number.isSafeInteger(seconds) || seconds < 0) {
                  restore()
                  return
                }
                if (settings.conflictWindowSeconds === seconds) return
                settings.conflictWindowSeconds = seconds
                void this.plugin.saveSettings()
              })
            })
        },
      }),
    ]
  }

  private renderSyncSettings(set: HTMLElement) {
    const ctx = this.getDeclarativeContext()
    renderDefinitionsLegacy(this.getSyncSettingDefinitions(ctx), ctx, set)
  }

  private getCloudSettingDefinitions(ctx: DeclarativeRowContext): DeclarativeSettingDef[] {
    return [
      buildRenderedSettingDef(ctx, "CLOUD", {
        id: "cloud-preview-enabled",
        name: $("setting.cloud.title"),
        rawDesc: $("setting.cloud.desc"),
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.cloudPreviewEnabled).onChange(async (value) => {
              if (value != this.plugin.settings.cloudPreviewEnabled) {
                this.plugin.settings.cloudPreviewEnabled = value
                await this.plugin.saveAndReloadServices()
                this.refreshState()
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "CLOUD", {
        id: "cloud-type-limit",
        name: $("setting.cloud.type_limit"),
        rawDesc: $("setting.cloud.type_limit_desc"),
        visible: () => this.plugin.settings.cloudPreviewEnabled,
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.cloudPreviewTypeRestricted).onChange(async (value) => {
              if (value != this.plugin.settings.cloudPreviewTypeRestricted) {
                this.plugin.settings.cloudPreviewTypeRestricted = value
                await this.plugin.saveAndReloadServices()
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "CLOUD", {
        id: "cloud-remote-source",
        name: $("setting.cloud.remote_source"),
        rawDesc: $("setting.cloud.remote_source_desc"),
        visible: () => this.plugin.settings.cloudPreviewEnabled,
        configure: (setting) => {
          setting.settingEl.addClass("fast-note-sync-remote-url-setting")
          setting.addTextArea((text) =>
            text
              .setPlaceholder("prefix@.jpg$.png#http://domain.com/{path}")
              .setValue(this.plugin.settings.cloudPreviewRemoteUrl)
              .onChange(async (value) => {
                if (value != this.plugin.settings.cloudPreviewRemoteUrl) {
                  this.plugin.settings.cloudPreviewRemoteUrl = value
                  await this.plugin.saveAndReloadServices()
                }
              })
              .inputEl.addClass("fast-note-sync-remote-url-area"),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "CLOUD", {
        id: "cloud-delete-after-upload",
        name: $("setting.cloud.delete_after_upload"),
        rawDesc: $("setting.cloud.delete_after_upload_desc"),
        visible: () => this.plugin.settings.cloudPreviewEnabled,
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.cloudPreviewAutoDeleteLocal).onChange(async (value) => {
              if (value != this.plugin.settings.cloudPreviewAutoDeleteLocal) {
                this.plugin.settings.cloudPreviewAutoDeleteLocal = value
                await this.plugin.saveAndReloadServices()
              }
            }),
          )
        },
      }),
      buildRenderedSettingDef(ctx, "CLOUD", {
        id: "cloud-dynamic-attachment",
        name: $("setting.cloud.dynamic_attachment"),
        rawDesc: $("setting.cloud.dynamic_attachment_desc"),
        visible: () => this.plugin.settings.cloudPreviewEnabled,
        configure: (setting) => {
          setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
            toggle.setValue(this.plugin.settings.cloudPreviewDynamicAttachment).onChange(async (value) => {
              if (value != this.plugin.settings.cloudPreviewDynamicAttachment) {
                this.plugin.settings.cloudPreviewDynamicAttachment = value
                await this.plugin.saveAndReloadServices()
              }
            }),
          )
        },
      }),
    ]
  }

  private renderCloudSettings(set: HTMLElement) {
    const ctx = this.getDeclarativeContext()
    renderDefinitionsLegacy(this.getCloudSettingDefinitions(ctx), ctx, set)
  }

  private createRuleSettingDef(
    ctx: DeclarativeRowContext,
    tabId: TabId,
    id: string,
    name: string,
    desc: string,
    getRules: () => SyncRule[],
    onSave: (rules: SyncRule[]) => void | Promise<void>,
    showCaseSensitive: boolean = true,
    addButtonText?: string,
    inputPlaceholder?: string,
    editButtonText?: string,
    usePathSuggest: boolean = false,
    pathSuggestOptions: PathSuggestOptions = {},
  ): DeclarativeSettingDef {
    return buildRenderedSettingDef(ctx, tabId, {
      id,
      name,
      rawDesc: desc,
      configure: (setting) => {
        setting.setClass("fns-setting-item-vertical")
        const inlineContainer = setting.settingEl.createDiv("fns-rule-editor-inline")
        inlineContainer.hide()

        const defaultEditBtnText = editButtonText || $("ui.button.edit_rule")
        let inlineEditor: RuleEditor | null = null

        setting.addButton((btn) => {
          btn.setButtonText(defaultEditBtnText).onClick(() => {
            if (Platform.isMobile) {
              if (inlineContainer.isShown()) {
                if (inlineEditor) {
                  inlineEditor.unload()
                  this.activeInlineEditors.delete(inlineEditor)
                  inlineEditor = null
                }
                inlineContainer.hide()
                btn.setButtonText(defaultEditBtnText)
                inlineContainer.empty()
              } else {
                inlineContainer.show()
                btn.setButtonText($("ui.button.collapse"))
                const editor = new RuleEditor(
                  inlineContainer,
                  this.app,
                  name,
                  "",
                  getRules(),
                  onSave,
                  showCaseSensitive,
                  addButtonText,
                  inputPlaceholder,
                  usePathSuggest,
                  pathSuggestOptions,
                )
                inlineEditor = editor
                this.activeInlineEditors.add(editor)
                editor.load()
                editor.render()
              }
            } else {
              new RuleEditorModal(this.app, name, desc, getRules(), onSave, showCaseSensitive, addButtonText, inputPlaceholder, usePathSuggest, pathSuggestOptions).open()
            }
          })
        })

        return () => {
          if (inlineEditor) {
            inlineEditor.unload()
            this.activeInlineEditors.delete(inlineEditor)
            inlineEditor = null
          }
        }
      },
    })
  }
}

/**
 * 优雅的原生输入模态框，用于指定版本安装等输入场景
 * Elegant native input modal for version installation and other text input scenarios
 */
export class InputModal extends Modal {
  private onSubmit: (value: string) => void;
  private inputEl: HTMLInputElement;

  constructor(
    app: App,
    private titleStr: string,
    private descStr: string,
    private placeholderStr: string,
    onSubmit: (value: string) => void
  ) {
    super(app);
    this.onSubmit = onSubmit;
  }

  onOpen() {
    const { contentEl, titleEl } = this;
    titleEl.setText(this.titleStr);

    contentEl.createEl("p", {
      text: this.descStr,
      cls: "fns-modal-desc"
    });

    const inputContainer = contentEl.createDiv("fns-modal-input-container");
    this.inputEl = inputContainer.createEl("input", {
      type: "text",
      placeholder: this.placeholderStr
    });
    this.inputEl.addClass("fns-modal-input");
    this.inputEl.focus();

    // 绑定 Enter 键触发提交 / Bind Enter key to submit
    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        this.submit();
      }
    });

    const buttonContainer = contentEl.createDiv("fns-modal-button-container");

    const confirmBtn = buttonContainer.createEl("button", {
      text: $("ui.button.confirm")
    });
    confirmBtn.addClass("mod-cta");
    confirmBtn.onclick = () => {
      void this.submit();
    };

    const cancelBtn = buttonContainer.createEl("button", {
      text: $("ui.button.cancel") || "取消"
    });
    cancelBtn.onclick = () => this.close();
  }

  private submit() {
    const val = this.inputEl.value.trim();
    this.close();
    if (val) {
      this.onSubmit(val);
    } else {
      showSyncNotice($("setting.debug.version_install_empty") || "请输入要安装的版本号", 2500, { tone: "warning" });
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

/**
 * 优雅的原生库名输入模态框，用于点击库名输入框时弹出进行修改
 */
export class VaultNameModal extends Modal {
  private onSubmit: (value: string) => Promise<void> | void;
  private currentValue: string;
  private inputEl: HTMLInputElement;
  private submitting = false;

  constructor(
    app: App,
    currentValue: string,
    onSubmit: (value: string) => Promise<void> | void
  ) {
    super(app);
    this.currentValue = currentValue;
    this.onSubmit = onSubmit;
  }

  onOpen() {
    const { contentEl, titleEl } = this;
    titleEl.setText($("setting.remote.vault_name_confirm_title") || "确认修改远端笔记库名");

    contentEl.createEl("p", {
      text: $("setting.remote.vault_name_confirm_desc") || "修改远端笔记库名将会清空本地同步时间缓存，并在下一次同步时重新同步所有笔记。确定要修改吗？",
      cls: "fns-modal-desc"
    });

    const inputContainer = contentEl.createDiv("fns-modal-input-container");
    this.inputEl = inputContainer.createEl("input", {
      type: "text",
      placeholder: $("setting.remote.vault_name")
    });
    this.inputEl.addClass("fns-modal-input");
    this.inputEl.value = this.currentValue;
    this.inputEl.focus();

    // 选中全部文本
    this.inputEl.select();

    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        void this.submit();
      }
    });

    const buttonContainer = contentEl.createDiv("fns-modal-button-container");

    const confirmBtn = buttonContainer.createEl("button", {
      text: $("ui.button.confirm")
    });
    confirmBtn.addClass("mod-cta");
    confirmBtn.onclick = () => {
      void this.submit();
    };

    const cancelBtn = buttonContainer.createEl("button", {
      text: $("ui.button.cancel") || "取消"
    });
    cancelBtn.onclick = () => this.close();
  }

  private async submit() {
    const val = this.inputEl.value.trim();
    if (!val) {
      showSyncNotice($("setting.remote.vault_name_empty") || "库名不能为空！", 2500, { tone: "warning" });
      return;
    }
    if (this.submitting) return;
    if (val === this.currentValue) {
      this.close();
      return;
    }
    this.submitting = true;
    try {
      await this.onSubmit(val);
      this.close();
    } catch (error) {
      dumpError("Failed to update remote vault name:", error);
      showSyncNotice(
        tr("修改远端库名失败，请检查存储权限。", "Could not update the remote vault name. Check storage permissions."),
        3000,
        { tone: "error" },
      );
    } finally {
      this.submitting = false;
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}


