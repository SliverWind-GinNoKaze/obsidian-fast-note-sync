import { moment, setIcon, Setting } from "obsidian";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";

const tr = (zh: string, en: string) => (moment.locale().startsWith("zh") ? zh : en);

export type FloatingButtonId =
  | "sync"
  | "modes"
  | "pauseResume"
  | "test"
  | "conflicts"
  | "settings"
  | "log"
  | "failures";

export type FloatingButtonVisibility = Record<FloatingButtonId, boolean>;

export interface FloatingButtonItem {
  id: FloatingButtonId;
  icon: string;
  labelKey: Parameters<typeof $>[0];
}

export const FLOATING_BUTTON_ITEMS: readonly FloatingButtonItem[] = [
  { id: "sync", icon: "refresh-cw", labelKey: "ui.menu.default_sync" },
  { id: "modes", icon: "cloud-sync", labelKey: "ui.tools.syncModes" },
  { id: "pauseResume", icon: "pause", labelKey: "ui.menu.disable_sync" },
  { id: "test", icon: "search-check", labelKey: "ui.tools.testConnection" },
  { id: "conflicts", icon: "git-merge", labelKey: "ui.menu.conflicts" },
  { id: "settings", icon: "settings", labelKey: "ui.menu.settings" },
  { id: "log", icon: "scroll-text", labelKey: "ui.log.title" },
  { id: "failures", icon: "circle-alert", labelKey: "ui.tools.viewFailures" },
];

export const DEFAULT_FLOATING_BUTTONS: FloatingButtonVisibility = {
  sync: true,
  modes: true,
  pauseResume: true,
  test: true,
  conflicts: true,
  settings: true,
  log: true,
  failures: true,
};

export function normalizeFloatingButtons(value: unknown): FloatingButtonVisibility {
  const normalized: FloatingButtonVisibility = { ...DEFAULT_FLOATING_BUTTONS };
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : null;
  if (raw) {
    for (const item of FLOATING_BUTTON_ITEMS) {
      const entry = raw[item.id];
      if (typeof entry === "boolean") normalized[item.id] = entry;
    }
  }
  return normalized;
}

export function isFloatingButtonEnabled(
  settings: { floatingButtons?: Partial<FloatingButtonVisibility> } | undefined,
  id: FloatingButtonId
): boolean {
  return settings?.floatingButtons?.[id] !== false;
}

/**
 * 在设置页右侧渲染悬浮球快捷按钮显示开关网格（与状态栏图标开关保持一致的视觉交互）
 * Render floating-ball quick action button visibility toggles on the right of a setting
 */
export function renderFloatingButtonToggles(setting: Setting, plugin: FastSync): void {
  setting.controlEl.addClass("fns-status-bar-icons-control");
  const grid = setting.controlEl.createDiv({
    cls: "fns-status-bar-icons-grid",
    attr: { role: "group", "aria-label": tr("悬浮球快捷按钮", "Floating ball buttons") },
  });
  for (const item of FLOATING_BUTTON_ITEMS) {
    const label = $(item.labelKey);
    const initiallyEnabled = isFloatingButtonEnabled(plugin.settings, item.id);
    const toggleBtn = grid.createEl("button", {
      cls: "fns-status-bar-icon-toggle",
      attr: { type: "button", "aria-pressed": String(initiallyEnabled), "aria-label": label, title: label },
    });
    toggleBtn.toggleClass("is-active", initiallyEnabled);
    const iconEl = toggleBtn.createSpan({ cls: "fns-status-bar-icon-toggle-icon", attr: { "aria-hidden": "true" } });
    setIcon(iconEl, item.icon);
    toggleBtn.onclick = async () => {
      if (!plugin.settings.floatingButtons) {
        plugin.settings.floatingButtons = { ...DEFAULT_FLOATING_BUTTONS };
      }
      const next = plugin.settings.floatingButtons[item.id] === false;
      plugin.settings.floatingButtons[item.id] = next;
      toggleBtn.toggleClass("is-active", next);
      toggleBtn.setAttribute("aria-pressed", String(next));
      await plugin.saveSettings();
      plugin.app.workspace.trigger("fns:settings-change");
    };
  }
}
