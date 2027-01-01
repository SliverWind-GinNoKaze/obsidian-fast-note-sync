import { oneWayLabel } from "./sync_labels";
import { Menu, MenuItem, setIcon, addIcon, requireApiVersion, Platform, WorkspaceLeaf, normalizePath } from 'obsidian';

import { ConfirmModal } from "../../views/confirm-modal";
import { startupSync, startupFullSync, startupInventorySync, resetSettingSyncTime, rebuildAllHashes, clearAllHashes, cancelSync } from '../sync/operator';
import { AppWithInternal, MenuItemWithDom, MenuItemWithInternal } from "../utils/types";
import { MenuToggleController } from "./menu_toggle";
import { NoteHistoryModal } from '../../views/note-history/history-modal';
import { RecycleBinModal } from '../../views/recycle-bin-modal';
import { showSyncNotice, dumpError, isExternalDocumentPath } from '../utils/helpers';
import { ShareModal } from '../../views/share-modal';
import { AboutModal } from '../../views/about-modal';
import { ConflictResolveModal } from '../../views/conflict-resolve-modal';
import { normalizeConfigConflictPath } from '../sync/config_conflict_manager';
import { $ } from "../../i18n/lang";
import FastSync from "../../main";
import { StatusBarManager, type StatusIssueCounts } from './status_bar_manager';
import { isStatusBarIconEnabled } from './status_bar_icons';
import { loadConflictData } from './conflict_resolution';
import { clearRenameConflictSourceByNewPath } from '../sync/operator_note';



const SYNC_RING_RADIUS = 35.5;
const SYNC_RING_STROKE = 13;
const SYNC_RING_DOT_RADIUS = 10.5;
const SYNC_RING_CIRCUMFERENCE = Number((2 * Math.PI * SYNC_RING_RADIUS).toFixed(2));
const SYNC_RING_STEP = 5;
const registeredSyncRingSteps = new Set<number>();

function quantizeSyncRingStep(pct: number): number {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  if (clamped === 0) return 0;
  if (clamped < SYNC_RING_STEP) return SYNC_RING_STEP;
  return Math.min(100, Math.round(clamped / SYNC_RING_STEP) * SYNC_RING_STEP);
}

function buildSyncRingSvg(step: number): string {
  const track = `<circle cx="50" cy="50" r="${SYNC_RING_RADIUS}" fill="none" stroke="currentColor" stroke-width="${SYNC_RING_STROKE}" opacity="0.3"/>`;
  let arc = "";
  if (step >= 100) {
    arc = `<circle cx="50" cy="50" r="${SYNC_RING_RADIUS}" fill="none" stroke="currentColor" stroke-width="${SYNC_RING_STROKE}"/>`;
  } else if (step > 0) {
    const filled = ((step / 100) * SYNC_RING_CIRCUMFERENCE).toFixed(2);
    arc = `<circle cx="50" cy="50" r="${SYNC_RING_RADIUS}" fill="none" stroke="currentColor" stroke-width="${SYNC_RING_STROKE}" stroke-dasharray="${filled} ${SYNC_RING_CIRCUMFERENCE}" transform="rotate(-90 50 50)"/>`;
  }
  const dot = `<circle cx="50" cy="50" r="${SYNC_RING_DOT_RADIUS}" fill="currentColor" opacity="0.85"/>`;
  return track + arc + dot;
}

function ensureSyncRingIcon(pct: number): string {
  const step = quantizeSyncRingStep(pct);
  const iconId = `fns-sync-ring-${step}`;
  if (!registeredSyncRingSteps.has(step) && typeof addIcon === "function") {
    addIcon(iconId, buildSyncRingSvg(step));
    registeredSyncRingSteps.add(step);
  }
  return iconId;
}

function usesNativeChromeHeader(): boolean {
  return typeof requireApiVersion === "function" && requireApiVersion("1.16.0") && typeof addIcon === "function";
}

export class MenuManager {
  private plugin: FastSync;
  private ribbonMenuToggle = new MenuToggleController();
  private syncModeMenuToggle = new MenuToggleController();

  public ribbonIcon: HTMLElement;
  public ribbonIconStatus: boolean = false;
  public badgeEl: HTMLElement | null = null;
  public statusBarManager: StatusBarManager;
  public historyStatusBarItem: HTMLElement;
  public shareStatusBarItem: HTMLElement;
  public logStatusBarItem: HTMLElement;
  public recycleBinStatusBarItem: HTMLElement;
  public conflictStatusBarItem: HTMLElement;
  public concurrencyStatusBarItem: HTMLElement;
  private conflictStatusBarBadge: HTMLElement | null = null;
  private floatingStatusEl: HTMLElement | null = null;
  private mobileHeaderIconStatus: boolean = false;
  private ribbonMutationTimer: number | null = null;
  private ribbonObserver: MutationObserver | null = null;


  constructor(plugin: FastSync) {
    this.plugin = plugin;
  }

  private getMainDocument(): Document {
    return this.plugin.app.workspace.containerEl?.doc ?? activeDocument;
  }

  // 必须在 onLayoutReady 之前调用，确保 Obsidian 恢复 ribbon 排序时按钮已存在
  // Must be called before onLayoutReady so Obsidian can correctly restore ribbon order
  initRibbon() {
    const initialIcon = Platform.isMobile ? "wifi" : "wifi-off";
    this.ribbonIcon = this.plugin.addRibbonIcon(initialIcon, $("ui.menu.ribbon_title"), (event: MouseEvent) => {
      this.showRibbonMenu(event, this.ribbonIcon);
    });
    this.ribbonIcon.addClass("fns-ribbon-container");

    this.updateRibbonIcon(false);

    // 终极护城河：直接监听 ribbonIcon 自身的 DOM 变化。
    // Obsidian 拖动重新排序时，可能会清理该元素的 innerHTML 并重新应用初始注册的 wifi-off 图标，
    // 导致我们的动态状态和红点（badge）丢失。
    // 如果发现预期的图标或红点丢失，立刻自我修复。
    // Ultimate guard: directly observe DOM changes on the ribbonIcon element.
    // When Obsidian re-orders ribbon via drag, it may clear innerHTML and re-apply the initially registered icon,
    // causing our dynamic state and badge to be lost. Self-repair immediately if expected icon or badge is missing.
    if (this.ribbonObserver) {
      this.ribbonObserver.disconnect();
      this.ribbonObserver = null;
    }
    this.ribbonObserver = new MutationObserver(() => {
      if (this.ribbonIcon) {
        if (this.ribbonMutationTimer) window.clearTimeout(this.ribbonMutationTimer);
      }
      this.ribbonMutationTimer = window.setTimeout(() => {
        const expectedIconId = Platform.isMobile ? "wifi" : (this.ribbonIconStatus ? "wifi" : "wifi-off");
        const hasCorrectIcon = this.ribbonIcon.querySelector(`.lucide-${expectedIconId}`);
        const hasBadge = this.badgeEl && this.badgeEl.parentElement === this.ribbonIcon;

        // 只要预期图标和红点还在，就不干涉（比如 iconic 追加了另一个 SVG，不影响我们的存在）
        // Only repair if expected icon or badge is missing (e.g. iconic appending another SVG is fine)
        if (!hasCorrectIcon || !hasBadge) {
          this.updateRibbonIcon(this.ribbonIconStatus);
        }
        this.ribbonMutationTimer = null;
      }, 100);
    });
    this.ribbonObserver.observe(this.ribbonIcon, { childList: true, subtree: true });
  }

  init() {
    // 初始化状态栏进度
    if (this.statusBarManager) {
      this.statusBarManager.init();
    }

    // 初始化并发控制状态栏指示器 / Initialize concurrency control status bar indicator
    this.concurrencyStatusBarItem = this.plugin.addStatusBarItem();
    setIcon(this.concurrencyStatusBarItem, "gauge");
    this.concurrencyStatusBarItem.addClass("mod-clickable");
    this.concurrencyStatusBarItem.addEventListener("click", () => {
      // 点击图标跳转到设置面板的相关位置? 暂时只是个提示
    });

    // 初始化 笔记历史 状态栏入口
    this.historyStatusBarItem = this.plugin.addStatusBarItem();
    this.historyStatusBarItem.addClass("mod-clickable");
    setIcon(this.historyStatusBarItem, "history");
    this.historyStatusBarItem.setAttribute("title", $("ui.history.title"));
    this.historyStatusBarItem.addEventListener("click", () => {
      const activeFile = this.plugin.app.workspace.getActiveFile();
      if (activeFile && activeFile.extension === "md") {
        new NoteHistoryModal(this.plugin.app, this.plugin, activeFile.path).open();
      } else {
        showSyncNotice($("ui.history.md_only"), 2500, { tone: "info" });
      }
    });

    // 初始化 分享 状态栏入口
    this.shareStatusBarItem = this.plugin.addStatusBarItem();
    this.shareStatusBarItem.addClass("mod-clickable");
    setIcon(this.shareStatusBarItem, "share-2");
    this.shareStatusBarItem.setAttribute("title", $("ui.share.title"));
    this.shareStatusBarItem.addEventListener("click", () => {
      const activeFile = this.plugin.app.workspace.getActiveFile();
      if (activeFile && activeFile.extension === "md") {
        new ShareModal(this.plugin.app, this.plugin, activeFile.path).open();
      } else {
        showSyncNotice($("ui.history.md_only"), 2500, { tone: "info" });
      }
    });

    // 监听活动文件切换，更新分享图标颜色
    // Listen for active file changes to update share icon color
    this.plugin.registerEvent(this.plugin.app.workspace.on("layout-change", () => {
      this.updateShareIconColor();
      void this.refreshUpgradeBadge();
    }));
    this.plugin.registerEvent(
      this.plugin.app.workspace.on("active-leaf-change", () => {
        this.updateShareIconColor();
        // 切换笔记时重新注入 menu-bar 图标 / Re-inject menu-bar icon on leaf change
        if (Platform.isMobile && this.plugin.settings.mobileStatusDotPosition === 'menu-bar') {
          this.updateMobileHeaderIcon(this.mobileHeaderIconStatus);
        }
      })
    );

    // Note: handleFileMenu and handleEditorMenu are missing from the codebase.
    // EventManager handles file-menu for Note History and Share.

    // 初始化 同步日志 状态栏入口
    this.logStatusBarItem = this.plugin.addStatusBarItem();
    this.logStatusBarItem.addClass("mod-clickable");
    setIcon(this.logStatusBarItem, "arrow-down-up");
    this.logStatusBarItem.setAttribute("title", $("ui.log.view_log"));
    this.logStatusBarItem.addEventListener("click", () => {
      void this.plugin.activateLogView();
    });

    // 初始化 回收站 状态栏入口
    this.recycleBinStatusBarItem = this.plugin.addStatusBarItem();
    this.recycleBinStatusBarItem.addClass("mod-clickable");
    setIcon(this.recycleBinStatusBarItem, "archive-x");
    this.recycleBinStatusBarItem.setAttribute("title", $("ui.recycle_bin.title"));
    this.recycleBinStatusBarItem.addEventListener("click", () => {
      void this.plugin.activateRecycleBinView();
    });

    // 初始化 冲突解决 状态栏入口 / Initialize conflict resolution status bar entry
    this.conflictStatusBarItem = this.plugin.addStatusBarItem();
    this.conflictStatusBarItem.addClass("mod-clickable", "fns-status-bar-conflict-item");
    setIcon(this.conflictStatusBarItem, "git-merge");
    this.conflictStatusBarBadge = this.conflictStatusBarItem.createSpan({
      cls: "fns-status-bar-failed-badge fns-status-bar-conflict-badge fns-hidden",
    });
    this.conflictStatusBarItem.addEventListener("click", () => {
      void (async () => {
        const { ConflictListModal } = await import("../../views/conflict-list-modal");
        new ConflictListModal(this.plugin.app, this.plugin).open();
      })();
    });

    this.refreshStatusBarIcons();
    this.updateConflictStatusBar();
    this.refreshConcurrencyIndicator();

    this.plugin.addCommand({
      id: "start-default-sync",
      name: $("ui.menu.default_sync"),
      callback: () => { void startupSync(this.plugin); },
    });
    this.plugin.addCommand({
      id: "start-inventory-sync",
      name: $("ui.menu.inventory_sync"),
      callback: () => { void startupInventorySync(this.plugin); },
    });
    this.plugin.addCommand({
      id: "start-full-sync",
      name: $("ui.menu.full_sync"),
      callback: () => { void startupFullSync(this.plugin); },
    });

    this.plugin.addCommand({
      id: "clean-local-sync-time",
      name: $("ui.menu.clear_cache"),
      callback: () => {
        void (async () => {
          await resetSettingSyncTime(this.plugin, true);
          await clearAllHashes(this.plugin);
          showSyncNotice($("setting.debug.clear_cache_success"), 2500, { tone: "success" });
        })();
      },
    });

    this.plugin.addCommand({
      id: "rebuild-file-hash-map",
      name: $("ui.menu.rebuild_hash"),
      callback: () => rebuildAllHashes(this.plugin),
    });

    // 注册命令
    this.plugin.addCommand({
      id: "open-sync-log",
      name: $("ui.log.view_log"),
      callback: () => {
        void this.plugin.activateLogView()
      },
    })

    this.plugin.addCommand({
      id: "open-sync-menu",
      name: $("ui.menu.ribbon_title"),
      callback: () => {
        this.showRibbonMenu()
      },
    })

    this.plugin.addCommand({
      id: "open-settings",
      name: $("ui.menu.settings"),
      callback: () => {
        const app = this.plugin.app as AppWithInternal;
        if (app.setting) {
          app.setting.open();
          app.setting.openTabById(this.plugin.manifest.id);
        }
      },
    })
  }


  updateRibbonIcon(status: boolean) {
    this.ribbonIconStatus = status;
    this.statusBarManager?.setConnected(status);
    if (!Platform.isMobile) this.updateDesktopStatusIcon();
    if (!this.ribbonIcon) return;

    // 手机端固定使用 wifi 图标，桌面端根据状态切换
    // Mobile uses "wifi" fixedly, desktop switches based on status
    const iconId = Platform.isMobile ? "wifi" : (status ? "wifi" : "wifi-off");

    // 更新手机端悬浮状态点 / Update mobile floating status dot
    if (Platform.isMobile) {
      this.updateMobileStatusDot(status);
    }

    // 性能优化：避免频繁触发（如 layout-change 引起的重复刷新导致闪烁）
    // 如果存在预期的 SVG 图标，且我们自己的红点没被 Obsidian 重排时清理掉，说明状态依然是对的，无需重绘
    const hasCorrectIcon = this.ribbonIcon.querySelector(`.lucide-${iconId}`);
    if (hasCorrectIcon && this.badgeEl && this.badgeEl.parentElement === this.ribbonIcon) {
      if (status) {
        this.ribbonIcon.setAttribute("aria-label", $("ui.menu.ribbon_title") + " (" + $("setting.remote.connected") + ")");
      } else {
        this.ribbonIcon.setAttribute("aria-label", $("ui.menu.ribbon_title") + " (" + $("setting.remote.disconnected") + ")");
      }
      return;
    }

    // 只移除我们自己的 SVG 和 badge，避免破坏 iconic 等插件的自定义内容
    this.ribbonIcon.querySelectorAll("svg").forEach(el => el.remove());
    if (this.badgeEl) {
      this.badgeEl.remove();
      this.badgeEl = null;
    }

    setIcon(this.ribbonIcon, iconId);

    // 重新创建红点 / Re-create badge
    this.badgeEl = this.ribbonIcon.createDiv("fns-ribbon-badge");

    if (status) {
      this.ribbonIcon.setAttribute("aria-label", $("ui.menu.ribbon_title") + " (" + $("setting.remote.connected") + ")");
    } else {
      this.ribbonIcon.setAttribute("aria-label", $("ui.menu.ribbon_title") + " (" + $("setting.remote.disconnected") + ")");
    }
    this.refreshUpgradeBadge();
  }

  updateDesktopStatusIcon() {
    if (Platform.isMobile) return;
    const pos = this.plugin.settings.desktopStatusIconPosition;
    if (!pos || pos === "hidden") {
      this.floatingStatusEl?.remove();
      this.floatingStatusEl = null;
      return;
    }
    const icon = this.floatingStatusEl ??= this.getMainDocument().body.createDiv();
    icon.className = `fns-mobile-status-dot fns-mobile-sync-icon fns-desktop-status-icon pos-${pos}`;
    icon.setAttribute("role", "img");
    this.paintSyncIcon(icon);
  }

  /**
   * 更新手机端悬浮连接状态小点
   * Update mobile floating connection status dot
   */
  updateMobileStatusDot(status: boolean) {
    const doc = this.getMainDocument();
    const pos = this.plugin.settings.mobileStatusDotPosition || 'top-right';

    // menu-bar 模式：注入到 view-actions，不使用浮动点 / Menu-bar mode: inject into view-actions, skip floating dot
    if (pos === 'menu-bar') {
      if (this.floatingStatusEl) {
        this.floatingStatusEl.remove();
        this.floatingStatusEl = null;
      }
      doc.body.querySelectorAll(".fns-mobile-status-dot").forEach(el => el.remove());
      this.updateMobileHeaderIcon(status);
      return;
    }

    // 切换回其他模式时清理注入的按钮 / Clean up injected icons when switching to other modes
    this.cleanupMobileHeaderIcons();

    // 尝试寻找 DOM 中已经存在的点，防止重复创建 (Try to find existing dot in DOM to prevent duplicates)
    if (!this.floatingStatusEl) {
      this.floatingStatusEl = doc.body.querySelector(".fns-mobile-status-dot");
    }

    if (pos === 'hidden') {
      if (this.floatingStatusEl) {
        this.floatingStatusEl.remove();
        this.floatingStatusEl = null;
      }
      // 确保彻底清理 DOM 中可能残留的其它的点 (Ensure thorough cleanup of any remaining dots in DOM)
      doc.body.querySelectorAll(".fns-mobile-status-dot").forEach(el => el.remove());
      return;
    }

    if (!this.floatingStatusEl) {
      this.floatingStatusEl = doc.body.createDiv("fns-mobile-status-dot");
    }

    // 检查是否有多个点存在（可能由于插件重载或意外情况产生），只保留一个
    // Check for multiple dots and keep only one
    const allDots = doc.body.querySelectorAll(".fns-mobile-status-dot");
    if (allDots.length > 1) {
      allDots.forEach(el => {
        if (el !== this.floatingStatusEl) el.remove();
      });
    }

    // 更新位置类 / Update position classes
    // 注意：这里需要移除所有可能的位置类，而不仅仅是重置 className
    // Note: Need to remove all possible position classes, not just reset className
    this.floatingStatusEl.className = "fns-mobile-status-dot"; // 重置 / Reset
    const posClass = pos === 'top-right' ? 'pos-tr' :
      pos === 'top-left' ? 'pos-tl' :
        pos === 'bottom-right' ? 'pos-br' : 'pos-bl';
    this.floatingStatusEl.addClass(posClass);

    if (pos === "top-left" || pos === "top-right") {
      this.floatingStatusEl.addClass("fns-mobile-sync-icon");
      this.floatingStatusEl.setAttribute("role", "img");
      this.paintSyncIcon(this.floatingStatusEl);
      return;
    }
    this.floatingStatusEl.empty();
    delete this.floatingStatusEl.dataset.syncIcon;
    this.floatingStatusEl.removeAttribute("aria-label");
    this.floatingStatusEl.removeAttribute("role");
    if (status) {
      this.floatingStatusEl.addClass("is-connected");
    } else {
      this.floatingStatusEl.removeClass("is-connected");
    }
  }

  /**
   * 注入或更新 view-actions 中的 FNS 状态图标（menu-bar 模式）
   * Inject or update FNS status icon in view-actions (menu-bar mode)
   */
  refreshSyncIcons() {
    if (this.floatingStatusEl?.hasClass("fns-mobile-sync-icon")) this.paintSyncIcon(this.floatingStatusEl);
    if (Platform.isMobile && this.plugin.settings.mobileStatusDotPosition === "menu-bar") {
      this.getMainDocument().querySelectorAll<HTMLElement>(".fns-status-action").forEach(btn => this.paintSyncIcon(btn));
    }
  }

  private paintSyncIcon(el: HTMLElement) {
    const visual = this.statusBarManager.mobileVisual();
    const isHeaderAction = el.hasClass("fns-status-action");
    const useNativeSvgRing = visual.icon === "ring" && isHeaderAction && usesNativeChromeHeader();
    const targetIcon = useNativeSvgRing ? ensureSyncRingIcon(visual.pct ?? 0) : visual.icon;

    if (el.dataset.syncIcon !== targetIcon) {
      el.dataset.syncIcon = targetIcon;
      el.empty();
      if (visual.icon === "ring" && !useNativeSvgRing) {
        const ring = el.createSpan("fast-note-sync-progress-bar");
        ring.createSpan("fns-progress-ring");
        ring.createSpan("fns-progress-ring-dot");
      } else {
        setIcon(el, targetIcon);
      }
      if (isHeaderAction) {
        el.createDiv("fns-ribbon-badge").toggleClass("fns-hidden",
          !this.plugin.settings.showUpgradeBadge || !this.plugin.versionManager.hasNewVersion());
      }
    }
    if (visual.icon === "ring" && !useNativeSvgRing) {
      el.setCssProps({"--fns-ring-value": String(visual.pct)});
    }
    el.setAttribute("aria-label", isHeaderAction ? $("ui.menu.ribbon_title") + " · " + visual.label : visual.label);
  }

  updateMobileHeaderIcon(status: boolean) {
    this.mobileHeaderIconStatus = status;
    const title = $("ui.menu.ribbon_title");
    this.plugin.app.workspace.iterateRootLeaves((leaf: WorkspaceLeaf) => {
      type HeaderButtonEntry = { el?: HTMLElement };
      const view = leaf.view as unknown as {
        addAction?: (icon: string, title: string, cb: (e: MouseEvent) => void) => HTMLElement;
        headerButtons?: { buttons?: HeaderButtonEntry[]; setButtons?: (buttons: HeaderButtonEntry[]) => void };
        containerEl?: HTMLElement;
      };
      const container = view?.containerEl;
      if (!container) return;

      // 1.16+ 原生顶栏从 view.headerButtons 读取按钮，必须走 view.addAction 注册；
      // 旧版 / 桌面回退仍直接注入 .view-actions。
      // Obsidian 1.16+ native header reads view.headerButtons; register via view.addAction.
      // Fall back to direct .view-actions injection for older clients.
      const existing = container.querySelector<HTMLElement>('.fns-status-action');
      const registered = !!existing && !!view.headerButtons?.buttons?.some(entry => entry?.el === existing);
      let btn: HTMLElement | null = existing && (registered || typeof view.addAction !== "function") ? existing : null;
      if (existing && !btn) existing.remove();

      if (!btn) {
        if (typeof view.addAction === "function") {
          let created: HTMLElement | null = null;
          created = view.addAction(status ? "wifi-sync" : "wifi-off", title, (e: MouseEvent) => {
            if (created) this.showRibbonMenu(e, created);
          });
          btn = created;
        } else {
          const viewActions = (container.querySelector('.view-actions')
            ?? container.closest?.('.workspace-leaf-content')?.querySelector('.view-actions')) as HTMLElement | null;
          if (!viewActions) return;
          btn = viewActions.createEl('button', {
            cls: 'clickable-icon view-action fns-status-action fns-ribbon-container',
            attr: { 'aria-label': title }
          });
          viewActions.prepend(btn);
          btn.onclick = (e: MouseEvent) => this.showRibbonMenu(e, btn as HTMLElement);
        }
      }
      if (!btn) return;

      btn.addClass('fns-status-action', 'fns-ribbon-container');
      this.paintSyncIcon(btn);
    });
    this.refreshUpgradeBadge();
  }

  /**
   * 清理所有注入到顶栏的 FNS 状态图标（含 headerButtons 注册项）
   * Remove all injected FNS status icons, including registered headerButtons entries
   */
  cleanupMobileHeaderIcons() {
    this.plugin.app.workspace.iterateRootLeaves((leaf: WorkspaceLeaf) => {
      type HeaderButtonEntry = { el?: HTMLElement };
      const view = leaf.view as unknown as {
        headerButtons?: { buttons?: HeaderButtonEntry[]; setButtons?: (buttons: HeaderButtonEntry[]) => void };
      };
      const hb = view?.headerButtons;
      if (hb?.buttons && typeof hb.setButtons === "function") {
        const kept = hb.buttons.filter(entry => !entry?.el?.classList?.contains("fns-status-action"));
        if (kept.length !== hb.buttons.length) hb.setButtons(kept);
      }
    });
    this.getMainDocument().querySelectorAll('.fns-status-action').forEach(el => el.remove());
  }

  /**
   * 清理 UI 元素
   * Cleanup UI elements
   */
  unload() {
    this.ribbonMenuToggle.dispose();
    this.syncModeMenuToggle.dispose();
    if (this.ribbonObserver) {
      this.ribbonObserver.disconnect();
      this.ribbonObserver = null;
    }
    if (this.ribbonMutationTimer !== null) {
      window.clearTimeout(this.ribbonMutationTimer);
      this.ribbonMutationTimer = null;
    }

    this.ribbonIcon?.remove();
    this.statusBarManager?.unload();
    this.concurrencyStatusBarItem?.remove();
    this.historyStatusBarItem?.remove();
    this.shareStatusBarItem?.remove();
    this.logStatusBarItem?.remove();
    this.recycleBinStatusBarItem?.remove();
    this.conflictStatusBarItem?.remove();
    this.conflictStatusBarBadge = null;

    if (this.floatingStatusEl) {
      this.floatingStatusEl.remove();
      this.floatingStatusEl = null;
    }
    // 确保彻底清理 DOM 中可能残留的其它的点 (Ensure thorough cleanup of any remaining dots in DOM)
    this.getMainDocument().body.querySelectorAll(".fns-mobile-status-dot").forEach(el => el.remove());
    // 清理注入到 view-actions 中的图标 (Clean up icons injected into view-actions)
    this.cleanupMobileHeaderIcons();
  }

  refreshUpgradeBadge() {
    // 1. 实时校验插件和服务器版本并自动清除不需要的红点标记 (Validate and clean up redundant version badges)
    this.plugin.versionManager.validateAndRefreshTags();

    const hasNew = this.plugin.versionManager.hasNewVersion();

    // const visibility = hasNew ? "block" : "none";

    // 只有在开启了显示红点设置时才在外部图标上显示 / Only show on external icons if setting is enabled
    const ribbonShow = (this.plugin.settings.showUpgradeBadge && hasNew) ? "block" : "none";

    if (this.badgeEl) {
      this.badgeEl.toggleClass("fns-hidden", ribbonShow === "none");
    }
    // 同步更新 view-actions 状态图标上的红点 / Sync badge on view-actions status icon
    this.getMainDocument().querySelectorAll('.fns-status-action .fns-ribbon-badge').forEach((el) => {
      (el as HTMLElement).toggleClass("fns-hidden", ribbonShow === "none");
    });
    // 通知同步日志视图等订阅者实时刷新升级红点 / Notify SyncLogView and other subscribers
    (this.plugin.app?.workspace as unknown as { trigger?: (name: string) => void } | undefined)?.trigger?.("fns:upgrade-badge-change");
  }

  updateStatusBar(text: string, current?: number, total?: number, counts?: StatusIssueCounts) {
    if (this.statusBarManager) {
      this.statusBarManager.update(text, current, total, counts);
    }
  }

  /**
   * 设置同步状态 → 切换颜色动画
   * Set sync status → toggle color animation
   */
  setSyncStatus(syncing: boolean) {
    if (syncing && !this.plugin.settings.showSyncIndicator) return;
    // 同步处理 ribbon 图标和 view-actions 按钮 / Handle both ribbon icon and view-actions buttons
    [this.ribbonIcon, ...Array.from(this.getMainDocument().querySelectorAll('.fns-status-action'))].forEach(el => {
      if (!el) return;
      if (syncing) {
        if (el.hasAttribute("data-sync-icon")) return;
        if (!el.querySelector('.fns-sync-spinner')) {
          const spinner = el.createDiv('fns-sync-spinner');
          setIcon(spinner, 'refresh-cw');
        }
      } else {
        el.querySelector('.fns-sync-spinner')?.remove();
      }
    });
  }



  /**
   * 按设置刷新所有状态栏图标显隐
   * Apply visibility of all status bar icons from settings
   */
  public refreshStatusBarIcons(): void {
    const settings = this.plugin.settings;
    const applyVisibility = (el: HTMLElement | null | undefined, id: Parameters<typeof isStatusBarIconEnabled>[1]) => {
      if (!el) return;
      el.toggleClass("fns-hidden", !isStatusBarIconEnabled(settings, id));
    };

    applyVisibility(this.historyStatusBarItem, "history");
    applyVisibility(this.shareStatusBarItem, "share");
    applyVisibility(this.logStatusBarItem, "log");
    applyVisibility(this.recycleBinStatusBarItem, "recycleBin");
    applyVisibility(this.conflictStatusBarItem, "conflict");
    this.refreshConcurrencyIndicator();
    this.statusBarManager?.refreshVisibility();
    this.updateConflictStatusBar();
  }

  /**
   * 更新冲突解决状态栏入口的角标与提示
   * Update the conflict resolution status bar entry badge and tooltip
   */
  public updateConflictStatusBar(): void {
    if (!this.conflictStatusBarItem) return;
    const noteCount = this.plugin.syncState.conflictedPaths?.size || 0;
    const configCount = this.plugin.configConflictManager?.getCount() || 0;
    const files = this.plugin.syncOutbox?.attachmentConflicts?.().length ?? 0;
    const count = noteCount + configCount + files;
    const enabled = isStatusBarIconEnabled(this.plugin.settings, "conflict");
    const badge = this.conflictStatusBarBadge;

    this.conflictStatusBarItem.toggleClass("fns-hidden", !enabled);
    this.conflictStatusBarItem.toggleClass("has-conflicts", count > 0);
    if (badge) {
      badge.toggleClass("fns-hidden", count <= 0);
      badge.setText(count > 0 ? (count > 99 ? "99+" : String(count)) : "");
      if (count > 0) badge.setAttribute("title", $("ui.conflict.tooltip", { count, notes: String(noteCount), configs: String(configCount), files: String(files) }));
      else badge.removeAttribute("title");
    }
    const label = count > 0
      ? `${$("ui.menu.conflicts")} (${count})`
      : $("ui.conflict.menu_resolve");
    this.conflictStatusBarItem.setAttribute("title", count > 0 ? $("ui.conflict.tooltip", { count, notes: String(noteCount), configs: String(configCount), files: String(files) }) : label);
    this.conflictStatusBarItem.setAttribute("aria-label", label);
  }

  /**
   * 刷新并发控制状态栏指示器的显示状态
   * Refresh the visibility of the concurrency control status bar indicator
   */
  public refreshConcurrencyIndicator() {
    if (!this.concurrencyStatusBarItem) return;

    const isEnabled = this.plugin.settings.concurrencyControlEnabled;
    const isShow = this.plugin.settings.statusBarIcons
      ? isStatusBarIconEnabled(this.plugin.settings, "concurrency")
      : this.plugin.settings.showConcurrencyIndicator;

    if (isEnabled && isShow) {
      this.concurrencyStatusBarItem.removeClass("fns-hidden");
      this.concurrencyStatusBarItem.addClass("fns-status-bar-item");
      const limit = this.plugin.settings.maxConcurrentUploads;
      this.concurrencyStatusBarItem.setAttribute("title", $("setting.sync.concurrency_limit_tip", { count: limit }));
      this.concurrencyStatusBarItem.removeAttribute("aria-label");
    } else {
      this.concurrencyStatusBarItem.addClass("fns-hidden");
      this.concurrencyStatusBarItem.removeClass("fns-status-bar-item");
      this.concurrencyStatusBarItem.removeAttribute("aria-label");
      this.concurrencyStatusBarItem.removeAttribute("title");
    }
  }

  private addOneWayModes(menu: Menu, direction: "pull" | "push", beforeRun?: (run: () => void) => void) {
    for (const incremental of [true, false]) {
      menu.addItem(item => item.setTitle(oneWayLabel(direction, incremental))
        .setIcon(direction === "pull" ? "cloud-download" : "cloud-upload")
        .setDisabled(this.plugin.isSyncing || this.plugin.websocket.oneWayPending ||
          (direction === "push" && this.plugin.settings.readonlySyncEnabled))
        .onClick(() => this.oneWay(direction, incremental, beforeRun)));
    }
  }

  showOneWayModes(direction: "pull" | "push", anchor: HTMLElement, beforeRun?: (run: () => void) => void) {
    if (this.syncModeMenuToggle.consumeToggleClose(anchor)) return;
    const menu = new Menu();
    this.syncModeMenuToggle.track(menu, anchor);
    this.addOneWayModes(menu, direction, beforeRun);
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({x: rect.left, y: rect.bottom + 4});
  }

  /** Combined one-way recovery menu for both directions. // 面向恢复入口的合并单向同步菜单 */
  showOneWayMenu(anchor: HTMLElement) {
    if (this.syncModeMenuToggle.consumeToggleClose(anchor)) return;
    const menu = new Menu();
    this.syncModeMenuToggle.track(menu, anchor);
    this.addOneWayModes(menu, "pull");
    menu.addSeparator();
    this.addOneWayModes(menu, "push");
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
  }

  /** Combined menu for full/deep-full and one-way sync modes (floating ball mode button). */
  showSyncModeMenu(anchor: HTMLElement, _event?: MouseEvent) {
    if (this.syncModeMenuToggle.consumeToggleClose(anchor)) return;
    const menu = new Menu();
    this.syncModeMenuToggle.track(menu, anchor);
    const busy = this.plugin.isSyncing || !!this.plugin.syncState.activeSyncContext || this.plugin.websocket.oneWayPending;
    menu.addItem(item => item.setTitle($("ui.menu.inventory_sync"))
      .setIcon("list-checks")
      .setDisabled(busy)
      .onClick(() => { void startupInventorySync(this.plugin); }));
    menu.addItem(item => item.setTitle($("ui.menu.full_sync"))
      .setIcon("layers")
      .setDisabled(busy)
      .onClick(() => { void startupFullSync(this.plugin); }));
    menu.addSeparator();
    for (const direction of ["pull", "push"] as const) {
      for (const incremental of [true, false]) {
        menu.addItem(item => item.setTitle(oneWayLabel(direction, incremental))
          .setIcon(direction === "pull" ? "cloud-download" : "cloud-upload")
          .setDisabled(busy || (direction === "push" && this.plugin.settings.readonlySyncEnabled))
          .onClick(() => this.oneWay(direction, incremental)));
      }
    }
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
  }

  oneWay(direction: "pull" | "push", incremental = false, beforeRun?: (run: () => void) => void) {
    const plugin = this.plugin;
    if (plugin.isSyncing || plugin.syncState.activeSyncContext || plugin.websocket.oneWayPending ||
        !plugin.settings.syncEnabled || (direction === "push" && plugin.settings.readonlySyncEnabled)) {
      showSyncNotice($("ui.tools.unavailable"), 2500, { tone: "warning" });
      return;
    }
    const label = oneWayLabel(direction, incremental);
    new ConfirmModal(plugin.app, label, plugin.app.vault.getName() + (direction === "push" ? " → " : " ← ") + plugin.settings.vault + "\n" + $("ui.tools.scope") + (plugin.websocket.isRegister ? "" : "\n" + $("ui.tools.pausedOnce")), () => {
      const run = () => { void plugin.websocket.runOneWay(direction, incremental); };
      if (beforeRun) beforeRun(run);
      else run();
    }, label, undefined, true).open();
  }

  showRibbonMenu(event?: MouseEvent, anchor?: HTMLElement) {
    const trigger = anchor ?? (event?.currentTarget instanceof HTMLElement ? event.currentTarget : this.ribbonIcon ?? null);
    if (this.ribbonMenuToggle.consumeToggleClose(trigger)) {
      return;
    }

    const menu = new Menu();
    this.ribbonMenuToggle.track(menu, trigger);

    if (this.plugin.websocket.isRegister) {
      menu.addItem((item: MenuItem) => {
        item
          .setIcon("pause")
          .setTitle($("ui.menu.disable_sync"))
          .onClick(async () => {
            cancelSync(this.plugin);
            void this.plugin.websocket.pause();
            showSyncNotice($("ui.menu.disable_sync_desc"), 2500, { tone: "info" });
          });
        (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.disable_sync_desc"));
      });
    } else {
      menu.addItem((item: MenuItem) => {
        item
          .setIcon("play")
          .setTitle($("ui.menu.enable_sync"))
          .onClick(async () => {
            void this.plugin.websocket.resume();
            showSyncNotice($("ui.menu.enable_sync_desc"), 2500, { tone: "info" });
          });
        (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.enable_sync_desc"));
      });
    }
    menu.addSeparator();
    const busy = this.plugin.isSyncing || !!this.plugin.syncState.activeSyncContext || this.plugin.websocket.oneWayPending;
    if (busy) menu.addItem(item => item.setTitle($("ui.tools.stop")).setIcon("square").onClick(() => cancelSync(this.plugin)));
    const addSyncSubmenu = (title: string, icon: string, build: (sub: Menu) => void) => {
      menu.addItem(parent => {
        parent.setTitle(title).setIcon(icon);
        const item = parent as MenuItemWithInternal;
        const native = !Platform.isMobile && typeof item.setSubmenu === "function";
        const sub = native ? item.setSubmenu() : new Menu();
        build(sub);
        if (!native) parent.onClick(e => {
          if ("clientX" in e) sub.showAtMouseEvent(e);
          else sub.showAtPosition({ x: 24, y: 80 });
        });
      });
    };

    menu.addItem(item => {
      item.setTitle($("ui.menu.default_sync")).setIcon("refresh-cw").setDisabled(busy)
        .onClick(() => { void startupSync(this.plugin); });
      (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.default_sync_desc"));
    });

    addSyncSubmenu($("ui.menu.more_sync"), "cloud-sync", sub => {
      for (const [title, desc, icon, run] of [
        [$("ui.menu.inventory_sync"), $("ui.menu.inventory_sync_desc"), "list-checks", startupInventorySync],
        [$("ui.menu.full_sync"), $("ui.menu.full_sync_desc"), "layers", startupFullSync]
      ] as const) {
        sub.addItem(item => {
          item.setTitle(title).setIcon(icon).setDisabled(busy).onClick(() => { void run(this.plugin); });
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", desc);
        });
      }

      sub.addItem(parent => {
        parent.setTitle($("ui.tools.oneWay")).setIcon("arrow-right-left");
        const item = parent as MenuItemWithInternal;
        const native = !Platform.isMobile && typeof item.setSubmenu === "function";
        const children = native ? item.setSubmenu() : new Menu();
        for (const direction of ["pull", "push"] as const) {
          children.addItem(child => {
            child.setIcon(direction === "pull" ? "cloud-download" : "cloud-upload")
              .setTitle($(direction === "pull" ? "ui.tools.pull" : "ui.tools.push"))
              .setDisabled(this.plugin.isSyncing || (direction === "push" && this.plugin.settings.readonlySyncEnabled));
            const nested = child as MenuItemWithInternal;
            const submenu = !Platform.isMobile && typeof nested.setSubmenu === "function" ? nested.setSubmenu() : null;
            if (submenu) this.addOneWayModes(submenu, direction);
            else child.onClick(e => {
              const modes = new Menu();
              this.addOneWayModes(modes, direction);
              if ("clientX" in e) modes.showAtMouseEvent(e);
              else modes.showAtPosition({x: 24, y: 80});
            });
          });
        }
        if (!native) parent.onClick(e => {
          if ("clientX" in e) children.showAtMouseEvent(e);
          else children.showAtPosition({ x: 24, y: 80 });
        });
      });
    });
    menu.addItem(item => item.setIcon("activity").setTitle($("ui.tools.panel"))
      .onClick(() => { void this.plugin.openDashboard(); }));
    menu.addSeparator();
    menu.addItem((item) => {
      item.setTitle($("ui.history.files"))
        .setIcon("file-clock")
        .onClick(() => {
          new NoteHistoryModal(this.plugin.app, this.plugin).open();
        });
    });


    menu.addSeparator();
    menu.addItem((item: MenuItem) => {
      item
        .setIcon("archive-restore")
        .setTitle($("ui.recycle_bin.title"))
        .onClick(async () => {
          new RecycleBinModal(this.plugin.app, this.plugin).open();
        });
      (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.recycle_bin.title"));
    });

    // 分享中（X）菜单项，任何时刻都显示
    // Sharing (X) menu item, always shown
    const sharedCount = this.plugin.shareIndicatorManager?.getSharedCount() ?? 0;
    menu.addSeparator();
    menu.addItem((item: MenuItem) => {
      const isActive = this.plugin.shareIndicatorManager?.isFilterActive ?? false;
      item
        .setIcon("share-2")
        .setTitle($("ui.menu.sharing", { count: sharedCount }))
        .setChecked(isActive)
        .onClick(async () => {
          this.plugin.shareIndicatorManager?.toggleFilter();
          // 激活原生文件浏览器侧边栏（筛选仅作用于原生文件浏览器）
          // Reveal native file explorer sidebar (filter only applies to native file explorer)
          const leaves = this.plugin.app.workspace.getLeavesOfType("file-explorer");
          if (leaves.length > 0) {
            void this.plugin.app.workspace.revealLeaf(leaves[0]);
          }
        });
      (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.sharing_desc"));

      // 异步获取分享列表并更新标题 / Async fetch share list and update title
      if (this.plugin.websocket.isAuth) {
        void this.plugin.shareIndicatorManager?.syncWithServer().then(() => {
          const newCount = this.plugin.shareIndicatorManager?.getSharedCount() ?? 0;
          if (this.ribbonMenuToggle.isActive(menu)) {
            item.setTitle($("ui.menu.sharing", { count: newCount }));
          }
        }).catch((err) => {
          dumpError("Failed to refresh share count in menu:", err);
        });
      }
    });

    menu.addSeparator();
    menu.addItem((item: MenuItem) => {
      item
        .setIcon("monitor")
        .setTitle($("ui.system.websocketClients"))
        .onClick(async () => {
          const { WSClientsModal } = await import("../../views/ws-clients-modal");
          new WSClientsModal(this.plugin.app, this.plugin).open();
        });
      (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.system.websocketClients"));

      // 异步获取已存客户端数量并更新菜单项
      if (this.plugin.websocket.isAuth) {
        void this.plugin.api.getPluginTokens().then(async tokenData => {
          const count = tokenData ? tokenData.list.length : (await this.plugin.api.getStoredClients()).length;
          if (count > 0 && this.ribbonMenuToggle.isActive(menu)) {
            item.setTitle($("ui.system.websocketClients") + ` (${count})`);
          }
        }).catch((err) => {
          dumpError("Failed to fetch stored clients count in menu:", err);
        });
      }
    });

    // 冲突处理选项（区分笔记冲突与配置冲突计数）
    const conflictedCount = this.plugin.syncState.conflictedPaths.size + (this.plugin.syncOutbox?.attachmentConflicts?.().length ?? 0) + (this.plugin.configConflictManager?.getCount() || 0);
    if (conflictedCount > 0) {
      menu.addSeparator();
      menu.addItem((item: MenuItem) => {
        item
          .setIcon("git-merge")
          .setTitle($("ui.menu.conflicts") + ` (${conflictedCount})`)
          .onClick(async () => {
            const { ConflictListModal } = await import("../../views/conflict-list-modal");
            new ConflictListModal(this.plugin.app, this.plugin).open();
          });
        (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.conflict.menu_resolve"));
      });
    }

    menu.addSeparator();
    menu.addItem((item: MenuItem) => {
      item
        .setIcon("settings")
        .setTitle($("ui.menu.settings"))
        .onClick(async () => {
          (this.plugin.app as AppWithInternal).setting?.open();
          (this.plugin.app as AppWithInternal).setting?.openTabById(this.plugin.manifest.id);
        });
      (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.settings"));
    });

    const pluginNew = this.plugin.versionManager.isPluginNew();
    const serverVersion = this.plugin.versionManager.getVersionData().server.current;
    const serverNew = this.plugin.versionManager.isServerNew();

    // 版本信息常驻显示 / Version info is always shown
    const showPlugin = true;
    const showServer = !!serverVersion;

    if (showPlugin || showServer) {
      menu.addSeparator();
    }

    if (showPlugin) {
      const onPluginVersionClick = () => {
        new AboutModal(this.plugin.app, this.plugin, 'plugin').open();
      };

      menu.addItem((item: MenuItem) => {
        const title = $("ui.menu.plugin") + ": v" + this.plugin.manifest.version;
        item.setTitle(title)
          .setIcon("info")
          .onClick(onPluginVersionClick);

        if (pluginNew) {
          const ariaLabel = $("ui.status.new_version", { version: this.plugin.localStorageManager.getMetadata("pluginVersionNewName") || "" });
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", ariaLabel);

          const titleEl = (item as unknown as MenuItemWithInternal).titleEl;
          if (titleEl) {
            if (!titleEl.querySelector(".fns-menu-badge")) {
              const iconSpan = titleEl.createSpan({ cls: "fast-note-sync-update-icon fns-update-icon" });
              setIcon(iconSpan, "circle-arrow-up");

              // Add red dot after text (文字后面右上红点)
              titleEl.createSpan({ cls: "fns-menu-badge" });
            }
          }
        } else {
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.plugin_desc"));
        }
      });
    }

    if (showServer) {
      if (showPlugin) {
        menu.addSeparator();
      }
      const onServerVersionClick = () => {
        new AboutModal(this.plugin.app, this.plugin, 'server').open();
      };

      menu.addItem((item: MenuItem) => {
        const title = $("ui.menu.server") + ": v" + serverVersion;
        item.setTitle(title)
          .setIcon("server")
          .onClick(onServerVersionClick);

        if (serverNew) {
          const ariaLabel = $("ui.status.new_version", { version: this.plugin.localStorageManager.getMetadata("serverVersionNewName") || "" });
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", ariaLabel);

          const titleEl = (item as unknown as MenuItemWithInternal).titleEl;
          if (titleEl) {
            if (!titleEl.querySelector(".fns-menu-badge")) {
              const iconSpan = titleEl.createSpan({ cls: "fast-note-sync-update-icon fns-update-icon fns-update-icon-sm" });
              setIcon(iconSpan, "circle-arrow-up");

              // Add red dot after text (文字后面右上红点)
              titleEl.createSpan({ cls: "fns-menu-badge" });
            }
          }
        } else {
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.server_desc"));
        }
      });
    }

    if (anchor) {
      const rect = anchor.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
    } else if (event) {
      menu.showAtMouseEvent(event);
    } else if (this.ribbonIcon) {
      const rect = this.ribbonIcon.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
    } else {
      menu.showAtPosition({ x: 0, y: 0 });
    }
  }

  /**
   * 根据当前活动笔记的分享状态更新状态栏分享图标颜色
   * Update status bar share icon color based on active note's share status
   */
  updateShareIconColor(): void {
    if (!this.shareStatusBarItem) return;
    const activeFile = this.plugin.app.workspace.getActiveFile();
    const isShared = activeFile
      && this.plugin.shareIndicatorManager?.hasPath(activeFile.path);

    const svg = this.shareStatusBarItem.querySelector("svg");
    if (svg) {
      svg.toggleClass("fns-success-text", !!isShared);
    }
  }

  removeConflictedPath(path: string): void {
    const normalizedPath = normalizePath(path);
    if (this.plugin.conflictChoices?.has(normalizedPath)) return;
    this.plugin.syncState.dropConflict(
      normalizedPath,
      () => this.plugin.localStorageManager.setConflictedPaths(this.plugin.syncState.conflictedPaths),
      () => this.plugin.statusBarManager?.updateConflictBadge()
    );
    clearRenameConflictSourceByNewPath?.(this.plugin, normalizedPath);
  }

  async openConflictResolverForPath(path: string) {
    const isExternal = (p: string) => typeof isExternalDocumentPath === "function" && isExternalDocumentPath(p);
    if (isExternal(path)) {
      this.removeConflictedPath(path);
      showSyncNotice($("ui.conflict.external_skipped"), 4000, { tone: "info" });
      return;
    }
    const normalizedPath = normalizeConfigConflictPath(this.plugin, path);
    if (isExternal(normalizedPath)) {
      this.removeConflictedPath(normalizedPath);
      showSyncNotice($("ui.conflict.external_skipped"), 4000, { tone: "info" });
      return;
    }
    if (ConflictResolveModal.activePaths.has(normalizedPath)) {
      return;
    }
    // Reserve synchronously before any await; two quick clicks must not both
    // pass the check and open duplicate modals for the same path.
    ConflictResolveModal.activePaths.add(normalizedPath);
    let opened = false;
    try {
      if (this.plugin.configConflictManager?.has(normalizedPath)) {
        try {
          const record = await this.plugin.configConflictManager.refreshLocalSnapshot(normalizedPath);
          if (!record) {
            showSyncNotice($("ui.conflict.file_missing"), 2500, { tone: "warning" });
            return;
          }
          new ConflictResolveModal(
            this.plugin.app,
            this.plugin,
            null,
            record.localContent,
            record.remoteContent,
            "",
            record.remoteHash,
            record.scope,
            record
          ).open();
          opened = true;
        } catch (e) {
          showSyncNotice($("ui.conflict.open_failed", { path: normalizedPath }) || $("ui.conflict.action_failed"), 4000, { tone: "error" });
          console.error("Failed to open config conflict resolver for path:", e);
        }
        return;
      }
      if (!this.plugin.syncState.conflictedPaths.has(normalizedPath)) {
        showSyncNotice($("ui.conflict.resolved_notice"), 2500, { tone: "success" });
        return;
      }
      try {
        const data = await loadConflictData(this.plugin, normalizedPath);
        if (!data) {
          // PR #334: 本地笔记已不存在时，清理失效冲突记录并打开服务端历史供用户恢复
          this.removeConflictedPath(normalizedPath);
          showSyncNotice(
            $("ui.conflict.missing_local", { path: normalizedPath }) || $("ui.conflict.file_missing"),
            6000,
            { tone: "warning" },
          );
          new NoteHistoryModal(this.plugin.app, this.plugin, normalizedPath).open();
          return;
        }
        new ConflictResolveModal(
          this.plugin.app,
          this.plugin,
          data.file,
          data.localContent,
          data.serverContent,
          data.baseContent,
          data.serverHash,
          data.scope,
          null,
          data.remoteMtime,
          data.remoteDeleted,
          data.oldPath,
          data.remoteClientName,
          undefined,
          {
            serverRevision: data.serverRevision,
            remoteUnavailable: data.remoteUnavailable,
            localUnreadable: data.localUnreadable,
            localSize: data.localSize,
            remoteUnreadable: data.remoteUnreadable,
          }
        ).open();
        opened = true;
      } catch (e) {
        showSyncNotice($("ui.conflict.open_failed", { path: normalizedPath }) || $("ui.conflict.action_failed"), 4000, { tone: "error" });
        console.error("Failed to open conflict resolver for path:", e);
      }
    } finally {
      if (!opened) ConflictResolveModal.activePaths.delete(normalizedPath);
    }
  }
}


