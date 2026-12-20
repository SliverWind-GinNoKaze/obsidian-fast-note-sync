import { setIcon, Setting } from "obsidian";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";

export type FloatingPanelSectionId = "metrics" | "cumulative" | "stats" | "summary";

export interface FloatingPanelSectionItem {
  id: FloatingPanelSectionId;
  settingKey: "floatingShowMetrics" | "floatingShowCumulative" | "floatingShowStats" | "floatingShowSummary";
  icon: string;
  labelKey: Parameters<typeof $>[0];
}

export const FLOATING_PANEL_SECTION_ITEMS: readonly FloatingPanelSectionItem[] = [
  { id: "metrics", settingKey: "floatingShowMetrics", icon: "activity", labelKey: "setting.general.floating_show_metrics" },
  { id: "cumulative", settingKey: "floatingShowCumulative", icon: "cloud-sync", labelKey: "setting.general.floating_show_cumulative" },
  { id: "stats", settingKey: "floatingShowStats", icon: "hard-drive", labelKey: "setting.general.floating_show_stats" },
  { id: "summary", settingKey: "floatingShowSummary", icon: "list-checks", labelKey: "setting.general.floating_show_summary" },
];

/**
 * 在设置项右侧渲染悬浮快捷面板组件开关（2×2 图标按钮网格），点击可切换并预览组件样式
 * Render the floating quick-panel section toggles as a 2×2 icon grid; clicking toggles and previews the section
 */
export function renderFloatingPanelSectionToggles(setting: Setting, plugin: FastSync): void {
  setting.controlEl.addClass("fns-floating-sections-control");
  const grid = setting.controlEl.createDiv({
    cls: "fns-floating-sections-grid",
    attr: { role: "group", "aria-label": $("setting.general.floating_sections") },
  });
  for (const item of FLOATING_PANEL_SECTION_ITEMS) {
    const label = $(item.labelKey);
    const initiallyEnabled = plugin.settings[item.settingKey] !== false;
    const toggleBtn = grid.createEl("button", {
      cls: "fns-floating-section-toggle",
      attr: { type: "button", "aria-pressed": String(initiallyEnabled), "aria-label": label, title: label },
    });
    toggleBtn.toggleClass("is-active", initiallyEnabled);
    const iconEl = toggleBtn.createSpan({ cls: "fns-floating-section-toggle-icon", attr: { "aria-hidden": "true" } });
    setIcon(iconEl, item.icon);
    toggleBtn.onclick = () => {
      const next = plugin.settings[item.settingKey] === false;
      plugin.settings[item.settingKey] = next;
      toggleBtn.toggleClass("is-active", next);
      toggleBtn.setAttribute("aria-pressed", String(next));
      void plugin.saveSettings();
      void import("../../views/dashboard").then(({ openFloatingSectionPreview }) => {
        openFloatingSectionPreview(plugin, item.id, label);
      });
    };
  }
}
