import { createProgressRing } from "./progress_ring";
// src/lib/ui/status_bar_manager.ts

import { setIcon } from 'obsidian';
import type FastSync from '../../main';
import { $, getLocale } from '../../i18n/lang';
import { isStatusBarIconEnabled } from './status_bar_icons';
import { VersionBlockedModal } from '../../views/version-blocked-modal';

type ProgressPhase = 'hash' | 'upload' | 'download' | 'idle';
type StatusState = 'hidden' | 'syncing' | 'completed' | 'failed' | 'warning' | 'cancelled' | 'timeout' | 'message';

export interface StatusIssueCounts {
  failed?: number;
  warned?: number;
}

/**
 * Manages the status bar progress indicator.
 * 专门管理状态栏进度指示器。
 */
export class StatusBarManager {
  private plugin: FastSync;

  // DOM elements / DOM 元素
  private statusBarItem: HTMLElement | null = null;
  private statusBarPhaseLabel: HTMLElement | null = null;
  private statusBarProgressBar: HTMLElement | null = null;
  private statusBarPct: HTMLElement | null = null;
  private statusBarCheck: HTMLElement | null = null;
  private statusBarAlert: HTMLElement | null = null;
  private statusBarCounts: HTMLElement | null = null;
  private statusBarFailedBadge: HTMLElement | null = null;
  private statusBarFailedCount: HTMLElement | null = null;
  private statusBarWarnBadge: HTMLElement | null = null;
  private statusBarWarnCount: HTMLElement | null = null;

  // Progress protection / 进度值保护，确保不回退
  private lastPct = 0;
  private renderedPct = -1;
  // Explicit UI state / 显式 UI 状态，避免不同更新路径互相覆盖导致闪动
  private connectionIcon: HTMLElement | null = null;
  private connected = false;
  private completionTimer: number | null = null;
  private state: StatusState = 'hidden';
  private currentPhase: ProgressPhase = 'idle';
  private currentDetail = '';
  private currentText = '';
  private currentFailedCount = 0;
  private currentWarnedCount = 0;

  constructor(plugin: FastSync) {
    this.plugin = plugin;
  }

  /**
   * Initialize status bar and pre-create DOM elements.
   * 初始化状态栏，并预先创建所有子 DOM 元素，消除闪烁。
   */
  init(): void {
    if (this.statusBarItem) return;

    this.statusBarItem = this.plugin.addStatusBarItem();
    this.statusBarItem.addClass("fns-hidden");
    this.statusBarItem.addClass("fast-note-sync-status-bar-progress");

    // Create phase label / 创建阶段标签
    this.statusBarPhaseLabel = this.statusBarItem.createSpan("fns-phase-label fns-hidden");

    // Create circular progress ring / 创建圆环进度指示器
    this.statusBarProgressBar = createProgressRing(this.statusBarItem);
    this.statusBarProgressBar.addClass("fns-hidden");

    // Create check icon / 创建完成图标（圆圈对勾）
    this.statusBarCheck = this.statusBarItem.createSpan("fast-note-sync-progress-check fns-status-bar-check fns-hidden");
    setIcon(this.statusBarCheck, "circle-check");

    // Create abnormal-state icon / 创建异常状态图标
    this.statusBarAlert = this.statusBarItem.createSpan("fast-note-sync-progress-alert fns-status-bar-alert fns-hidden");
    setIcon(this.statusBarAlert, "circle-alert");

    // Create compact failure/warning counters / 创建紧凑的失败与告警数量指示器
    this.statusBarCounts = this.statusBarItem.createSpan("fns-status-bar-counts fns-hidden");
    this.statusBarFailedBadge = this.statusBarCounts.createSpan("fns-status-issue-count is-error fns-hidden");
    const failedIcon = this.statusBarFailedBadge.createSpan("fns-status-issue-icon");
    setIcon(failedIcon, "circle-alert");
    this.statusBarFailedCount = this.statusBarFailedBadge.createSpan("fns-status-issue-num");

    this.statusBarWarnBadge = this.statusBarCounts.createSpan("fns-status-issue-count is-warning fns-hidden");
    const warnIcon = this.statusBarWarnBadge.createSpan("fns-status-issue-icon");
    setIcon(warnIcon, "alert-triangle");
    this.statusBarWarnCount = this.statusBarWarnBadge.createSpan("fns-status-issue-num");

    // Create percentage or text node / 创建百分比或文本节点
    this.statusBarPct = this.statusBarItem.createDiv("fast-note-sync-progress-text fns-progress-pct");

    // 状态栏同步状态图标点击跳转到同步日志；冲突入口由独立状态栏按钮提供
    // Clicking the sync status icon opens the sync log; conflicts have a dedicated status bar button
    this.statusBarItem.addClass("mod-clickable");
    this.statusBarItem.setAttribute("role", "button");
    this.statusBarItem.setAttribute("tabindex", "0");
    this.statusBarItem.setAttribute("title", $("ui.log.view_log"));
    const activate = () => {
      const blocked = this.plugin.syncState?.versionBlocked;
      if (blocked && blocked.reason !== "SERVER_COMMIT_REQUIRED") {
        new VersionBlockedModal(this.plugin.app, this.plugin, blocked).open();
        return;
      }
      void this.plugin.activateLogView();
    };
    this.statusBarItem.addEventListener("click", activate);
    this.statusBarItem.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      activate();
    });

    this.connectionIcon = this.statusBarItem.createSpan("fns-status-connection");
    this.connected = !!this.plugin.websocket?.isAuth;
    this.showConnection();
  }

  private cancelCompletion() {
    if (this.completionTimer !== null) window.clearTimeout(this.completionTimer);
    this.completionTimer = null;
  }

  setConnected(connected: boolean) {
    if (this.connected === connected && (connected || this.state === "hidden")) return;
    this.connected = connected;
    if (!connected || this.state === "hidden" || this.state === "message") this.showConnection();
    else this.plugin.menuManager?.refreshSyncIcons?.();
  }

  private showConnection() {
    this.hide();
    if (!this.statusBarItem || !this.connectionIcon) return;
    const label = $(this.connected ? "setting.remote.connected" : "setting.remote.disconnected");
    setIcon(this.connectionIcon, this.connected ? "wifi-sync" : "wifi-off");
    this.connectionIcon.removeClass("fns-hidden");
    this.statusBarItem.dataset.state = this.connected ? "connected" : "disconnected";
    this.statusBarItem.setAttribute("aria-label", label);
    this.statusBarItem.setAttribute("title", label + " · " + $("ui.log.view_log"));
    this.refreshVisibility();
    this.plugin.menuManager?.refreshSyncIcons?.();
  }

  private publishStatus() {
    if (!this.connected && !this.plugin.syncState?.versionBlocked) {
      this.showConnection();
      return;
    }
    this.connectionIcon?.addClass("fns-hidden");
    if (this.state !== "completed") this.cancelCompletion();
    else if (this.completionTimer === null) {
      this.completionTimer = window.setTimeout(() => {
        this.completionTimer = null;
        if (this.state === "completed") this.showConnection();
      }, 5000);
    }
    this.plugin.menuManager?.refreshSyncIcons?.();
  }

  mobileVisual() {
    if (this.plugin.syncState?.versionBlocked) return {icon:"circle-alert", label:this.plugin.syncState.versionBlocked.reason === "SERVER_COMMIT_REQUIRED" ? $("ui.status.server_update_required") : $("ui.status.version_blocked")};
    if (!this.connected) return {icon:"wifi-off", label:$("setting.remote.disconnected")};
    if (this.state === "syncing") return {icon:"ring", label:this.progressText(this.lastPct), pct:this.lastPct};
    if (this.state === "completed") return {icon:"circle-check", label:$("ui.status.completed")};
    if (this.state === "warning" || this.state === "timeout") return {icon:"triangle-alert", label:this.currentText};
    if (this.state === "failed") return {icon:"circle-alert", label:this.currentText};
    if (this.state === "cancelled") return {icon:"circle-x", label:this.currentText};
    return {icon:"wifi-sync", label:$("setting.remote.connected")};
  }

  /**
   * Remove status bar item on unload.
   * 卸载时移除状态栏。
   */
  unload(): void {
    this.cancelCompletion();
    this.connectionIcon = null;
    if (this.statusBarItem) {
      this.statusBarItem.remove();
    }
    this.statusBarItem = null;
    this.statusBarPhaseLabel = null;
    this.statusBarProgressBar = null;
    this.statusBarPct = null;
    this.statusBarCheck = null;
    this.statusBarAlert = null;
    this.statusBarCounts = null;
    this.statusBarFailedBadge = null;
    this.statusBarFailedCount = null;
    this.statusBarWarnBadge = null;
    this.statusBarWarnCount = null;
    this.state = 'hidden';
    this.lastPct = 0;
    this.renderedPct = -1;
    this.currentPhase = 'idle';
    this.currentDetail = '';
    this.currentText = '';
    this.currentFailedCount = 0;
    this.currentWarnedCount = 0;
  }

  private localizeProgressDetail(detail: string): string {
    if (!detail) return "";
    const locale = (getLocale() || "en").toLowerCase().replace(/_/g, "-");
    if (locale === "zh" || locale === "zh-cn" || locale === "zh-sg") {
      return detail;
    }
    return detail
      .replace(/哈希计算:/g, `${$("ui.status.syncing")}:`)
      .replace(/文件夹/g, $("ui.log.category_folder"))
      .replace(/笔记/g, $("ui.log.category_note"))
      .replace(/文件/g, $("ui.log.category_attachment"))
      .replace(/配置/g, $("ui.log.category_config"))
      .replace(/发送中/g, $("ui.log.type_send"))
      .replace(/页码/g, "#");
  }

  private setText(el: HTMLElement | null, value: string): void {
    if (!el || el.textContent === value) return;
    el.setText(value);
  }

  private setPctText(value: string): void {
    this.setText(this.statusBarPct, value);
    this.statusBarPct?.toggleClass("fns-hidden", value === "");
  }

  private showItem(): void {
    if (!this.statusBarItem) return;
    if (!isStatusBarIconEnabled(this.plugin.settings, "syncStatus")) return;
    this.statusBarItem.removeClass("fns-hidden");
    this.statusBarItem.addClass("fns-status-bar-progress");
  }

  /** 按设置应用同步状态图标的显隐 / Apply sync status icon visibility from settings */
  public refreshVisibility(): void {
    if (!this.statusBarItem) return;
    if (!isStatusBarIconEnabled(this.plugin.settings, "syncStatus")) {
      this.statusBarItem.addClass("fns-hidden");
      return;
    }
    this.showItem();
  }

  private setPhase(phase: ProgressPhase, visible: boolean): void {
    const label = this.statusBarPhaseLabel;
    if (!label) return;
    label.toggleClass("fns-hidden", !visible);
    if (!visible || phase === 'idle') return;
    if (this.currentPhase !== phase || label.dataset.phase !== phase) {
      this.currentPhase = phase;
      label.dataset.phase = phase;
      label.empty();
      setIcon(label, { hash: "search", upload: "cloud-upload", download: "cloud-download" }[phase]);
    }
  }

  private setRingVisible(visible: boolean): void {
    if (!this.statusBarProgressBar) return;
    this.statusBarProgressBar.toggleClass("fns-hidden", !visible);
  }

  private setCheckVisible(visible: boolean): void {
    if (!this.statusBarCheck) return;
    this.statusBarCheck.toggleClass("fns-hidden", !visible);
  }

  private setAlertVisible(visible: boolean, tone?: StatusState): void {
    const el = this.statusBarAlert;
    if (!el) return;
    el.toggleClass("fns-hidden", !visible);
    if (!visible) return;
    const icon = tone === "cancelled" ? "circle-x" : tone === "warning" ? "alert-triangle" : "circle-alert";
    if (el.dataset.icon !== icon) {
      el.dataset.icon = icon;
      setIcon(el, icon);
    }
  }

  private setIssueCounts(failed: number, warned: number): void {
    const f = Math.max(0, Math.floor(Number.isFinite(failed) ? failed : 0));
    const w = Math.max(0, Math.floor(Number.isFinite(warned) ? warned : 0));
    this.currentFailedCount = f;
    this.currentWarnedCount = w;
    const visible = f > 0 || w > 0;
    this.statusBarCounts?.toggleClass("fns-hidden", !visible);
    this.statusBarFailedBadge?.toggleClass("fns-hidden", f <= 0);
    this.statusBarWarnBadge?.toggleClass("fns-hidden", w <= 0);
    this.setText(this.statusBarFailedCount, f > 0 ? String(f) : "");
    this.setText(this.statusBarWarnCount, w > 0 ? String(w) : "");
  }

  private extractIssueCounts(text: string, explicit?: StatusIssueCounts): { failed: number; warned: number } {
    if (explicit) {
      const failed = Math.max(0, Math.floor(Number.isFinite(explicit.failed) ? (explicit.failed ?? 0) : 0));
      const warned = Math.max(0, Math.floor(Number.isFinite(explicit.warned) ? (explicit.warned ?? 0) : 0));
      if (failed > 0 || warned > 0) return { failed, warned };
    }
    let failed = 0;
    let warned = 0;
    for (const seg of text.split(/\s*·\s*/).map(s => s.trim()).filter(Boolean)) {
      const count = seg.match(/\d+/)?.[0];
      if (!count) continue;
      if (seg === $("ui.status.completed_with_failures", { count })) {
        failed = Number(count);
      } else if (seg === $("ui.status.completed_with_warnings", { count })) {
        warned = Number(count);
      }
    }
    return { failed, warned };
  }

  /** Expose current visual state so the dashboard progress bar can match terminal colors. */
  getState(): StatusState {
    return this.state;
  }

  private stageLabel(phase: ProgressPhase): string {
    if (phase === 'hash') {
      return $(this.plugin.currentSyncType === 'incremental'
        ? "ui.status.stage_quick_search"
        : "ui.status.stage_full_search");
    }
    return $("ui.status.stage_syncing");
  }

  private progressText(pct: number): string {
    const activePhase = this.currentPhase === 'idle' && this.plugin.isSyncing
      ? this.plugin.progressTracker.getPhase()
      : this.currentPhase;
    return `${pct}% ${this.stageLabel(activePhase)}`;
  }

  private applyRingPct(pct: number): void {
    if (this.renderedPct === pct) return;
    this.renderedPct = pct;
    this.statusBarProgressBar?.setCssProps({ "--fns-ring-value": String(pct) });
  }

  private resetSessionIfNeeded(): void {
    if (this.state === 'syncing') return;
    this.lastPct = 0;
    this.renderedPct = -1;
    this.currentDetail = '';
    this.currentPhase = 'idle';
    this.currentText = '';
    this.currentFailedCount = 0;
    this.currentWarnedCount = 0;
    this.state = 'syncing';
    this.applyRingPct(0);
  }

  private clampProgress(pct: number): number {
    const safe = Number.isFinite(pct) ? pct : 0;
    const clamped = Math.max(0, Math.min(100, Math.round(safe)));
    if (clamped < this.lastPct) return this.lastPct;
    this.lastPct = clamped;
    return clamped;
  }

  /**
   * 统一计算状态栏的 aria-label，跟随同步进度/终态文本
   * Compute the status bar aria-label from progress/terminal state
   */
  private refreshItemAria(): void {
    if (!this.statusBarItem) return;
    let base = "";
    if (this.state === "syncing") {
      const pct = this.renderedPct >= 0 ? this.renderedPct : this.lastPct;
      base = this.progressText(pct);
      if (this.currentDetail) base += ` · ${this.currentDetail}`;
    } else if (this.state !== "hidden" && this.currentText) {
      base = this.currentText;
    }
    if (base) {
      if (this.statusBarItem.getAttribute("aria-label") !== base) {
        this.statusBarItem.setAttribute("aria-label", base);
      }
    } else if (this.statusBarItem.hasAttribute("aria-label")) {
      this.statusBarItem.removeAttribute("aria-label");
    }
  }

  private setProgressAria(): void {
    this.refreshItemAria();
  }

  private applyProgressVisual(pct: number, completed: boolean): void {
    if (!this.statusBarItem) return;
    this.showItem();
    this.statusBarItem.setAttribute("title", $("ui.log.view_log"));
    this.statusBarItem.toggleClass("is-syncing", !completed);
    this.statusBarItem.dataset.state = completed ? "completed" : "syncing";
    if (completed) this.setPhase('idle', false);
    this.setRingVisible(!completed);
    this.setCheckVisible(completed);
    this.setAlertVisible(false);
    this.setIssueCounts(0, 0);
    this.applyRingPct(pct);
    this.setPctText(completed ? "" : this.progressText(pct));
  }

  private classifyTerminalText(text: string): Exclude<StatusState, 'hidden' | 'syncing'> {
    const trimmed = text.trim();
    const lower = trimmed.toLowerCase();
    const failed = $("ui.status.failed");
    const versionBlocked = $("ui.status.version_blocked");
    if (
      trimmed === failed ||
      trimmed.startsWith(failed) ||
      trimmed === versionBlocked || trimmed === $("ui.status.server_update_required") ||
      lower === "sync failed" ||
      lower.startsWith("sync failed") ||
      lower === "plugin update required"
    ) {
      return 'failed';
    }
    const cancelled = $("ui.status.cancelled");
    if (trimmed === cancelled || lower === "sync cancelled" || lower.startsWith("sync cancelled")) {
      return 'cancelled';
    }
    const timeout = $("ui.status.timeout_partial");
    if (
      trimmed === timeout ||
      lower.startsWith("sync timed out") ||
      trimmed.includes("超时") ||
      trimmed.includes("逾時") ||
      trimmed.includes("タイムアウト") ||
      trimmed.includes("시간 초과")
    ) {
      return 'warning';
    }
    const count = trimmed.match(/\d+/)?.[0];
    if (count && trimmed === $("ui.status.completed_with_failures", {count})) return "failed";
    if (trimmed === $("ui.status.warning") || (count && trimmed === $("ui.status.completed_with_warnings", {count}))) return "warning";
    if (/项失败|项告警|项異常|项异常/.test(trimmed) || /\bitems? failed\b|\bwarnings?\b/i.test(trimmed)) {
      return 'warning';
    }
    const completed = $("ui.status.completed");
    if (trimmed === completed || trimmed.startsWith(completed) || lower.startsWith("sync completed")) {
      return 'completed';
    }
    // Legacy fallback for custom/translated strings, excluding negative phrasing such as 未完成 / not complete
    // 兼容自定义或第三方译文，同时排除“未完成 / not complete”等否定表述
    if (
      (trimmed.includes("完成") || trimmed.includes("完了") || trimmed.includes("완료") || lower.includes("complete")) &&
      !/(未完成|not\s+complete|incomplete)/i.test(trimmed)
    ) {
      return 'completed';
    }
    return 'message';
  }

  private applyTerminalText(text: string, counts?: StatusIssueCounts): void {
    if (!this.statusBarItem) return;
    const resolved = this.extractIssueCounts(text, counts);
    const hasCounts = resolved.failed > 0 || resolved.warned > 0;
    const tone = resolved.failed > 0
      ? 'failed'
      : resolved.warned > 0
      ? 'warning'
      : this.classifyTerminalText(text);
    // Avoid redundant DOM writes when state, text, and counts have not changed (prevents flicker)
    // 状态、文本与数量均未变化时不重复写 DOM，避免闪烁
    if (
      this.state === tone &&
      this.currentText === text &&
      this.currentFailedCount === resolved.failed &&
      this.currentWarnedCount === resolved.warned &&
      !this.statusBarItem.hasClass("fns-hidden")
    ) {
      return;
    }
    this.state = tone;
    this.currentText = text;
    this.currentDetail = '';
    this.showItem();
    this.statusBarItem.removeClass("is-syncing");
    this.statusBarItem.dataset.state = tone;
    this.setRingVisible(false);
    this.setPhase('idle', false);
    this.setCheckVisible(tone === 'completed');
    if (hasCounts) {
      // Failure/warning counts render as compact icon+number badges (both shown if both > 0).
      // 有失败/告警数量时仅显示紧凑图标+数字（同时存在时一并展示）。
      this.setAlertVisible(false);
      this.setIssueCounts(resolved.failed, resolved.warned);
      this.setPctText("");
    } else {
      this.setIssueCounts(0, 0);
      // Abnormal terminal states without numeric counts show an alert icon alongside the text.
      // 无数量统计的异常终态显示告警图标与文本。
      this.setAlertVisible(tone === 'failed' || tone === 'warning' || tone === 'cancelled' || tone === 'timeout', tone);
      // Completed state shows the check-circle icon only, without a text label.
      // 完成状态只显示圆圈对勾图标，不显示文字标签。
      this.setPctText(tone === 'completed' ? "" : text);
    }
    this.statusBarItem.setAttribute(
      "title",
      this.plugin.syncState?.versionBlocked
        ? this.plugin.syncState.versionBlocked.reason === "SERVER_COMMIT_REQUIRED" ? $("ui.status.server_update_required_notice") : $("ui.version_blocked.title")
        : hasCounts && text
        ? `${text} · ${$("ui.log.view_log")}`
        : $("ui.log.view_log")
    );
    this.refreshItemAria();
    this.publishStatus();
  }

  /**
   * 兼容入口：冲突角标已迁移到独立状态栏冲突按钮
   * Compatibility entry: conflict badge moved to the dedicated conflict status bar button
   */
  updateConflictBadge(): void {
    this.plugin.menuManager?.updateConflictStatusBar();
  }

  /**
   * Dynamic rich render called by SyncProgressTracker.
   * 由进度追踪器触发的富渲染。
   */
  render(pct: number, detail: string, phase: ProgressPhase): void {
    if (!this.statusBarItem) return;
    // Ignore duplicate forced-complete notifications after a terminal status has been rendered
    // 终态已显示后忽略重复的强制完成通知，防止完成文本被“100%”覆盖
    if (
      this.state !== 'syncing' &&
      this.state !== 'hidden' &&
      this.state !== 'message' &&
      phase === 'idle' &&
      pct >= 100
    ) {
      return;
    }
    this.resetSessionIfNeeded();
    const value = this.clampProgress(pct);
    this.currentDetail = this.localizeProgressDetail(detail);
    this.currentText = '';
    const completed = value >= 100;
    this.setPhase(phase, !completed);
    this.applyProgressVisual(value, completed);
    this.state = completed ? 'completed' : 'syncing';
    this.setProgressAria();
    this.publishStatus();
  }

  /**
   * Classical update signature for backward compatibility.
   * 经典更新签名，用于向后兼容及零星单点调用。
   */
  update(text: string, current?: number, total?: number, counts?: StatusIssueCounts): void {
    if (!this.statusBarItem) return;

    const hasExplicitCounts = !!counts && ((counts.failed ?? 0) > 0 || (counts.warned ?? 0) > 0);
    if (!text && !hasExplicitCounts && current === undefined && total === undefined) {
      this.showConnection();
      return;
    }

    if (current !== undefined && total !== undefined && total > 0) {
      this.resetSessionIfNeeded();
      const raw = Math.min(100, Math.round((current / total) * 100));
      const percentage = this.clampProgress(raw);
      const completed = percentage >= 100;
      // Numeric progress updates only touch progress visuals; phase label stays owned by render()
      // 数值进度更新只改进度视觉，阶段标签由 render() 统一维护，避免两条路径交替切换导致闪动
      this.applyProgressVisual(percentage, completed);
      this.state = completed ? 'completed' : 'syncing';
      this.setProgressAria();
      this.publishStatus();
      return;
    }

    if (text || hasExplicitCounts) {
      this.applyTerminalText(text, counts);
      return;
    }

    this.showConnection();
  }

  /**
   * Hide the status bar completely.
   * 彻底隐藏状态栏。
   */
  hide(): void {
    this.cancelCompletion();
    this.connectionIcon?.addClass("fns-hidden");
    this.lastPct = 0;
    this.renderedPct = -1;
    this.currentPhase = 'idle';
    this.currentDetail = '';
    this.currentText = '';
    this.currentFailedCount = 0;
    this.currentWarnedCount = 0;
    this.state = 'hidden';
    if (!this.statusBarItem) return;

    this.setRingVisible(false);
    this.setCheckVisible(false);
    this.setAlertVisible(false);
    this.setIssueCounts(0, 0);
    this.setPhase('idle', false);
    this.applyRingPct(0);
    this.setPctText("");
    this.statusBarItem.removeClass("is-syncing");
    this.statusBarItem.dataset.state = "hidden";
    this.statusBarItem.addClass("fns-hidden");
    this.statusBarItem.removeClass("fns-status-bar-progress");
    this.refreshItemAria();
  }

  /**
   * Transition to completed state.
   * 显示已完成状态。
   */
  showCompleted(): void {
    this.applyTerminalText($("ui.status.completed"));
  }

  /**
   * Transition to failed state.
   * 显示同步失败状态。
   */
  showFailed(): void {
    this.applyTerminalText($("ui.status.failed"));
  }
}
