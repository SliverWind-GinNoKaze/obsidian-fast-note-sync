import type { $ } from "../../i18n/lang";

export type StatusBarIconId = "syncStatus" | "history" | "share" | "log" | "recycleBin" | "conflict";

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
];

export const DEFAULT_STATUS_BAR_ICONS: StatusBarIconVisibility = {
  syncStatus: true,
  history: true,
  share: true,
  log: true,
  recycleBin: true,
  conflict: true,
};

/** 规范化加载到的状态栏图标配置，补齐缺失键并忽略非法值 */
/** Normalize persisted status bar icon visibility, filling missing keys and ignoring invalid values */
export function normalizeStatusBarIcons(value: unknown): StatusBarIconVisibility {
  const normalized: StatusBarIconVisibility = { ...DEFAULT_STATUS_BAR_ICONS };
  if (value && typeof value === "object") {
    const raw = value as Record<string, unknown>;
    for (const item of STATUS_BAR_ICON_ITEMS) {
      const entry = raw[item.id];
      if (typeof entry === "boolean") normalized[item.id] = entry;
    }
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
