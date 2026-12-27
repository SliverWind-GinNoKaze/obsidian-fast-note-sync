import { setIcon } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { applyLogRuleToPlugin, type LogRuleScopeOption } from "../lib/settings/log_rule_actions";
import { conflictScope, isInWhitelist, isSyncRulesFilePath, showSyncNotice } from "../lib/utils/helpers";
import { AddLogRuleModal } from "./add-log-rule-modal";

export function conflictExclusion(toolbar: HTMLElement, plugin: FastSync, path: string, scope: number, virtual: boolean) {
  const button = toolbar.createEl("button", {
    cls: "fns-conflict-exclude", attr: {type: "button", "aria-haspopup": "dialog"},
  });
  const icon = button.createSpan({cls: "fns-btn-icon", attr: {"aria-hidden": "true"}});
  const label = button.createSpan();
  const vault = plugin.settings.vault, api = plugin.settings.api;
  const current = () => !plugin.unloaded && conflictScope(plugin) === scope &&
    plugin.settings.vault === vault && plugin.settings.api === api;
  const blocked = () => virtual || !path || isSyncRulesFilePath(plugin, path) ||
    plugin.settings.syncListMode === "whitelist" || isInWhitelist(path, plugin);
  let selected: LogRuleScopeOption | undefined;
  const update = (choice?: LogRuleScopeOption) => {
    selected = choice;
    button.disabled = blocked();
    button.toggleClass("is-selected", !!choice);
    const name = $("ui.compare.exclude");
    const folder = choice?.kind === "folder";
    setIcon(icon, choice ? (folder ? "folder-minus" : "file-minus") : "list-plus");
    label.setText(choice ? name + " · " + choice.targetPath + (folder ? "/" : "") : name);
    button.title = $(button.disabled ? "ui.compare.exempt" : "ui.compare.exclude_hint");
  };
  update();
  button.addEventListener("click", () => {
    if (!current() || blocked()) return;
    new AddLogRuleModal(plugin, path, undefined, {selected, choose: update}).open();
  });

  // Capture the exact selection before sending. Only an accepted resolution may persist it.
  // 提交时冻结用户选择，仅在冲突处理成功后写入排除规则。
  return () => {
    const choice = selected;
    if (!choice || button.disabled) return;
    return () => {
      if (!current()) return;
      if (blocked()) { showSyncNotice($("ui.compare.exempt"), 4000, {tone: "warning"}); return; }
      void applyLogRuleToPlugin(plugin, "exclude", choice).then(result => {
        const target = choice.targetPath;
        if (result.status === "duplicate") {
          showSyncNotice($("ui.log.rule_already_exists", {target}), 3000, {tone: "info"});
        } else {
          showSyncNotice($("ui.log.rule_added", {type: $("ui.log.rule_type_exclude"), target}), 3000, {tone: "success"});
        }
      }).catch(() => showSyncNotice($("ui.log.rule_save_failed"), 4000, {tone: "error"}));
    };
  };
}
