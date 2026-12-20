import { setIcon, Setting } from "obsidian";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";

export type StatusBarIconId = "syncStatus" | "history" | "share" | "log" | "recycleBin" | "conflict" | "concurrency";

export type StatusBarIconVisibility = Record<StatusBarIconId, boolean>;

export interface StatusBarIconItem {
  id: StatusBarIconId;
  icon: string;
  /** i18n key for the toggle label/tooltip / 图标开关标签与提示的 i18n 键 */
  labelKey: Parameters<typeof $>[0];
}

export const STATUS_BAR_ICON_ITEMS: readonly StatusBarIconItem[] = [
  { id: "syncStatus", icon: "circle-check", labelKey: "setting.display.status_bar_icon_sync" },
  { id: "history", icon: "history", labelKey: "ui.history.title" },
  { id: "share", icon: "share-2", labelKey: "ui.share.title" },
  { id: "log", icon: "arrow-down-up", labelKey: "ui.log.view_log" },
  { id: "recycleBin", icon: "archive-x", labelKey: "ui.recycle_bin.title" },
  { id: "conflict", icon: "git-merge", labelKey: "setting.display.status_bar_icon_conflict" },
  { id: "concurrency", icon: "gauge", labelKey: "setting.display.status_bar_icon_concurrency" },
];

export const DEFAULT_STATUS_BAR_ICONS: StatusBarIconVisibility = {
  syncStatus: true,
  history: true,
  share: true,
  log: true,
  recycleBin: true,
  conflict: true,
  concurrency: true,
};

/** 规范化加载到的状态栏图标配置，补齐缺失键并忽略非法值 */
/** Normalize persisted status bar icon visibility, filling missing keys and ignoring invalid values */
export function normalizeStatusBarIcons(value: unknown, legacyShowConcurrency?: boolean): StatusBarIconVisibility {
  const normalized: StatusBarIconVisibility = { ...DEFAULT_STATUS_BAR_ICONS };
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : null;
  if (raw) {
    for (const item of STATUS_BAR_ICON_ITEMS) {
      const entry = raw[item.id];
      if (typeof entry === "boolean") normalized[item.id] = entry;
    }
  }
  // 兼容旧版独立的「显示并发控制图标」开关 / Migrate legacy standalone concurrency-icon toggle
  if (typeof raw?.concurrency !== "boolean" && typeof legacyShowConcurrency === "boolean") {
    normalized.concurrency = legacyShowConcurrency;
  }
  return normalized;
}

/** 读取某状态栏图标是否启用（缺省为显示） */
/** Read whether a status bar icon is enabled (defaults to visible) */
export function isStatusBarIconEnabled(
  settings: { statusBarIcons?: Partial<StatusBarIconVisibility> } | undefined,
  id: StatusBarIconId
): boolean {
  return settings?.statusBarIcons?.[id] !== false;
}

/**
 * 在设置项右侧渲染状态栏图标开关网格（供设置页和初次配置向导共用）
 * Render the status bar icon toggle grid on the right of a setting (shared by settings tab and setup wizard)
 */
export function renderStatusBarIconToggles(setting: Setting, plugin: FastSync): void {
  setting.controlEl.addClass("fns-status-bar-icons-control");
  const grid = setting.controlEl.createDiv({
    cls: "fns-status-bar-icons-grid",
    attr: { role: "group", "aria-label": $("setting.display.status_bar_icons") },
  });
  for (const item of STATUS_BAR_ICON_ITEMS) {
    const label = $(item.labelKey);
    const initiallyEnabled = isStatusBarIconEnabled(plugin.settings, item.id);
    const toggleBtn = grid.createEl("button", {
      cls: "fns-status-bar-icon-toggle",
      attr: { type: "button", "aria-pressed": String(initiallyEnabled), "aria-label": label, title: label },
    });
    toggleBtn.toggleClass("is-active", initiallyEnabled);
    const iconEl = toggleBtn.createSpan({ cls: "fns-status-bar-icon-toggle-icon", attr: { "aria-hidden": "true" } });
    setIcon(iconEl, item.icon);
    toggleBtn.onclick = async () => {
      if (!plugin.settings.statusBarIcons) {
        plugin.settings.statusBarIcons = { ...DEFAULT_STATUS_BAR_ICONS };
      }
      const next = plugin.settings.statusBarIcons[item.id] === false;
      plugin.settings.statusBarIcons[item.id] = next;
      if (item.id === "concurrency") {
        // 同步旧字段以兼容旧版本同步 / Keep legacy field in sync for older configs
        plugin.settings.showConcurrencyIndicator = next;
      }
      toggleBtn.toggleClass("is-active", next);
      toggleBtn.setAttribute("aria-pressed", String(next));
      plugin.menuManager?.refreshStatusBarIcons();
      await plugin.saveSettings();
    };
  }
}
