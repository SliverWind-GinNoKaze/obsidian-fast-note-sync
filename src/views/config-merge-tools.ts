import { App, setIcon } from "obsidian";
import { $ } from "../i18n/lang";
import { configMergePlan } from "../lib/ui/config_merge";
import { ConfirmModal } from "./confirm-modal";

export function configMergeTools(app: App, group: HTMLElement, local: string, remote: string,
  json: boolean, replace: (content: string, review: string[]) => void) {
  const plan = configMergePlan(local, remote, json);
  if (!plan || !plan.choices.length) {
    group.createSpan({text: $("ui.compare.manual_only")});
    return;
  }
  const action = (icon: string, text: string) => {
    const btn = group.createEl("button", {attr: {type: "button"}});
    setIcon(btn.createSpan({cls: "fns-btn-icon"}), icon);
    btn.createSpan({text});
    return btn;
  };
  const merge = action("git-merge", $("ui.compare.merge_all"));
  const pick = action("square-check", $("ui.compare.selective"));
  const hint = $(json ? "ui.compare.config_hint" : "ui.compare.text_hint");
  merge.title = hint;
  pick.setAttribute("aria-haspopup", "dialog");
  const conflicts = plan.choices.filter(c => c.review).map(c => c.path);
  const apply = (choices?: Set<number>) => replace(plan.render(choices), choices ? [] : conflicts);
  const select = (defaults: boolean) => {
    const selected = new Set<number>();
    if (defaults) plan.choices.forEach((c, i) => { if (!c.review) selected.add(i); });
    const modal = new ConfirmModal(app, $("ui.compare.selective"), hint, () => apply(selected),
      $("ui.compare.merged"), undefined, false);
    modal.renderOptions = parent => {
      const list = parent.createDiv({cls: "fns-config-choices"});
      let offset = 0;
      const more = () => {
        const until = Math.min(offset + 60, plan.choices.length);
        for (; offset < until; offset++) {
          const i = offset, entry = plan.choices[i];
          const label = list.createEl("label");
          const box = label.createEl("input", {attr: {type: "checkbox"}});
          box.checked = selected.has(i);
          box.onchange = () => { if (box.checked) selected.add(i); else selected.delete(i); };
          const body = label.createDiv();
          body.createEl("strong", {text: entry.path});
          for (const side of ["local", "remote"] as const) {
            const value = entry[side];
            if (value === undefined) continue;
            body.createEl("code", {text: $(side === "local" ? "ui.compare.local" : "ui.compare.remote") +
              " · " + (value.length > 300 ? value.slice(0, 300) + "…" : value)});
          }
        }
        if (offset < plan.choices.length) {
          const button = list.createEl("button", {text: "↓ " + offset + " / " + plan.choices.length, attr: {type: "button"}});
          button.onclick = () => { button.remove(); more(); };
        }
      };
      more();
    };
    modal.open();
  };
  pick.onclick = () => select(false);
  merge.onclick = () => {
    if (conflicts.length && conflicts.length === plan.choices.length && json) select(true);
    else apply();
  };
}
