import type FastSync from "../../main";
import { tr } from "../../views/sync-guide";
import { ConfirmModal } from "../../views/confirm-modal";
import { compareSemver } from "../sync/vnext_protocol";
import { normalizeStatusBarIcons } from "../ui/status_bar_icons";
import { normalizeFloatingButtons } from "../ui/floating_buttons";
import { dumpError, showSyncNotice } from "../utils/helpers";

type Data = Record<string, unknown>;
const sections = ["statusBarIcons", "floatingButtons"] as const;
const object = (value: unknown): value is Data => !!value && typeof value === "object" && !Array.isArray(value);
const owns = (data: Data, key: string) => Object.keys(data).includes(key);

function displayDefaults(data: Data) {
  return {
    statusBarIcons: normalizeStatusBarIcons(data.statusBarIcons,
      typeof data.showConcurrencyIndicator === "boolean" ? data.showConcurrencyIndicator : undefined),
    floatingButtons: normalizeFloatingButtons(data.floatingButtons),
  };
}

// Only these two closed sets of switches belong to this migration. Never infer
// that an unknown top-level setting, synced rule, or credential can be removed.
export function planDisplayUpgrade(data: Data) {
  const before: Data = {}, after: Data = {};
  let missing = 0, extra = 0;
  const defaults = displayDefaults(data);
  for (const key of sections) {
    const raw = data[key];
    if (raw !== undefined && !object(raw)) continue;
    const old = raw ?? {};
    const next: Data = defaults[key];
    if (Object.values(old).some(v => typeof v !== "boolean")) continue;
    const add = Object.keys(next).filter(id => !owns(old, id)).length;
    const remove = Object.keys(old).filter(id => !owns(next, id)).length;
    if (!add && !remove) continue;
    missing += add;
    extra += remove;
    if (raw !== undefined) before[key] = raw;
    after[key] = next;
  }
  return { before, after, missing, extra };
}

// An unrelated save (including a normal startup migration) must not silently
// apply a declined change. Still persist switches the user actually changed.
export function keepDisplayCompatibility(data: Data, saved: Data) {
  const defaults = displayDefaults(data);
  for (const key of sections) {
    const old = data[key], updated = saved[key];
    if (!object(updated)) continue;
    if (old !== undefined && !object(old)) {
      if (JSON.stringify(updated) === JSON.stringify(defaults[key])) saved[key] = old;
      continue;
    }
    const merged = { ...old };
    const previous: Data = defaults[key];
    for (const [id, value] of Object.entries(updated)) {
      if (value !== previous[id]) merged[id] = value;
    }
    if (old === undefined && !Object.keys(merged).length) delete saved[key];
    else saved[key] = merged;
  }
}

export async function reviewDisplayUpgrade(plugin: FastSync,
  write: (task: () => Promise<void>) => Promise<void>, save: (data: Data) => Promise<void>) {
  const { app, manifest } = plugin;
  const key = manifest.id + ":display-review";
  const version = manifest.version;
  const last: unknown = app.loadLocalStorage(key);
  if (compareSemver(version, "0.0.0") !== 1 ||
      (last != null && (typeof last !== "string" || compareSemver(version, last) !== 1))) return;
  const data: unknown = await plugin.loadData();
  if (plugin.unloaded || !object(data)) return;
  const plan = planDisplayUpgrade(data);
  const finish = () => app.saveLocalStorage(key, version);
  if (!plan.missing && !plan.extra) return finish();

  const parts = [];
  if (plan.extra) parts.push(tr(`移除 ${plan.extra} 个新版不再使用的选项`, `remove ${plan.extra} unused options`));
  if (plan.missing) parts.push(tr(`按默认值补上 ${plan.missing} 个选项`, `fill in ${plan.missing} missing options with defaults`));
  const prompt = new ConfirmModal(app, tr("要整理这台设备的显示设置吗？", "Update display settings on this device?"),
    tr("整理后，如果换回旧版，部分显示设置可能无法恢复。", "If you go back to an older version, some display settings may be lost.") +
    "\n\n" + tr(`只会调整本机的状态栏或悬浮按钮，${parts.join("，")}。不会改动笔记、附件或服务器数据。`,
      `This will ${parts.join(" and ")} for the status bar or floating buttons on this device only. Notes, attachments and server data stay unchanged.`) +
    "\n\n" + tr("不确定时，请选「保留现状」。你仍然可以正常同步。", "If unsure, choose Keep current settings. Sync will continue as usual."),
    () => {
      void write(async () => {
        const current: unknown = await plugin.loadData();
        if (plugin.unloaded) return;
        if (!object(current) || JSON.stringify(current) !== JSON.stringify(data) || app.loadLocalStorage(key) !== last) {
          showSyncNotice(tr("设置已经变化，本次未整理。", "Settings changed. No cleanup was made."), 4500);
          return;
        }
        const backupKey = key + ":backup:" + version;
        const backup = JSON.stringify({ version, sections: Object.keys(plan.after), before: plan.before });
        app.saveLocalStorage(backupKey, backup);
        if (app.loadLocalStorage(backupKey) !== backup) throw Error("Display backup could not be verified");
        await save({ ...current, ...plan.after });
        finish();
        showSyncNotice(tr("已整理这台设备的显示设置。", "Display settings updated on this device."), 3500);
      }).catch(error => {
        dumpError("Display upgrade failed", error);
        showSyncNotice(tr("未能完成整理，请检查本机存储。", "Could not finish updating display settings. Check device storage."), 5000, { tone: "warning" });
      });
    }, tr("我已了解，整理设置", "I understand, update settings"), tr("保留现状", "Keep current settings"), true,
    () => {
      if (!plugin.unloaded) {
        try { finish(); } catch (error) { dumpError("Could not remember display review", error); }
      }
    });
  prompt.focusCancel = true;
  plugin.register(() => prompt.close());
  prompt.open();
}
