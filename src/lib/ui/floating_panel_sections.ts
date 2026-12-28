import { setIcon, Setting } from "obsidian";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";

export type FloatingPanelSectionId = "metrics" | "cumulative" | "stats" | "summary";

export interface FloatingPanelSectionItem {
  id: FloatingPanelSectionId;
  settingKey: "floatingShowMetrics" | "floatingShowCumulative" | "floatingShowStats" | "floatingShowSummary";
  icon: string;
  labelKey: Parameters<typeof $>[0];
  shortLabelKey: Parameters<typeof $>[0];
  descKey: Parameters<typeof $>[0];
}

export const FLOATING_PANEL_SECTION_ITEMS: readonly FloatingPanelSectionItem[] = [
  { id: "metrics", settingKey: "floatingShowMetrics", icon: "activity", labelKey: "setting.general.floating_show_metrics", shortLabelKey: "setting.general.floating_section_metrics", descKey: "setting.general.floating_show_metrics_desc" },
  { id: "cumulative", settingKey: "floatingShowCumulative", icon: "cloud-sync", labelKey: "setting.general.floating_show_cumulative", shortLabelKey: "setting.general.floating_section_cumulative", descKey: "setting.general.floating_show_cumulative_desc" },
  { id: "stats", settingKey: "floatingShowStats", icon: "hard-drive", labelKey: "setting.general.floating_show_stats", shortLabelKey: "setting.general.floating_section_stats", descKey: "setting.general.floating_show_stats_desc" },
  { id: "summary", settingKey: "floatingShowSummary", icon: "list-checks", labelKey: "setting.general.floating_show_summary", shortLabelKey: "setting.general.floating_section_summary", descKey: "setting.general.floating_show_summary_desc" },
];

/**
 * 在设置项右侧渲染悬浮快捷面板组件开关：2×2 网格，每格为可切换标签 + 独立预览按钮
 * Render floating quick-panel section controls as a 2×2 grid of toggle labels with separate preview buttons
 */
export function renderFloatingPanelSectionToggles(setting: Setting, plugin: FastSync): void {
  setting.settingEl.addClass("fns-floating-sections-item");
  setting.controlEl.addClass("fns-floating-sections-control");
  const grid = setting.controlEl.createDiv({
    cls: "fns-floating-sections-grid",
    attr: { role: "group", "aria-label": $("setting.general.floating_sections") },
  });
  for (const item of FLOATING_PANEL_SECTION_ITEMS) {
    const label = $(item.labelKey);
    const shortLabel = $(item.shortLabelKey);
    const previewLabel = `${$("setting.general.preview_component")}: ${shortLabel}`;
    const initiallyEnabled = plugin.settings[item.settingKey] !== false;
    const cell = grid.createDiv({ cls: "fns-floating-section-cell" });

    // 标签按钮：左侧图标 + 文字，仅切换显示状态 / Label chip: leading icon + text, toggles visibility only
    const toggleBtn = cell.createEl("button", {
      cls: "fns-floating-section-toggle",
      attr: { type: "button", "aria-pressed": String(initiallyEnabled), "aria-label": label, title: label },
    });
    const toggleIcon = toggleBtn.createSpan({ cls: "fns-floating-section-toggle-icon", attr: { "aria-hidden": "true" } });
    setIcon(toggleIcon, item.icon);
    toggleBtn.createSpan({ cls: "fns-floating-section-toggle-label", text: shortLabel });
    toggleBtn.toggleClass("is-active", initiallyEnabled);
    toggleBtn.onclick = () => {
      const next = plugin.settings[item.settingKey] === false;
      plugin.settings[item.settingKey] = next;
      toggleBtn.toggleClass("is-active", next);
      toggleBtn.setAttribute("aria-pressed", String(next));
      void plugin.saveSettings();
    };

    // 预览按钮：仅在点击预览按钮时打开组件样式预览 / Preview button: only this opens the preview modal
    const previewBtn = cell.createEl("button", {
      cls: "fns-floating-section-preview",
      attr: { type: "button", "aria-label": previewLabel, title: previewLabel },
    });
    const iconEl = previewBtn.createSpan({ cls: "fns-floating-section-preview-icon", attr: { "aria-hidden": "true" } });
    setIcon(iconEl, "eye");
    previewBtn.onclick = () => {
      void import("../../views/dashboard").then(({ openFloatingSectionPreview }) => {
        openFloatingSectionPreview(plugin, item.id, shortLabel, $(item.descKey));
      });
    };
  }
}
