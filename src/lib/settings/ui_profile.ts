import type { PluginSettings } from "../../setting";
import { normalizeStatusBarIcons } from "../ui/status_bar_icons";
import { normalizeFloatingButtons } from "../ui/floating_buttons";

const flags = [
  "isShowNotice", "showShareIcon", "showUpgradeBadge", "dashboardOnStartup",
  "floatingStatus", "floatingShowMetrics", "floatingShowStats", "floatingShowSummary",
  "floatingShowCumulative", "showSyncIndicator",
] as const;
const positions = ["hidden", "top-right", "top-left", "bottom-right", "bottom-left"];
type Profile = Pick<PluginSettings, typeof flags[number] | "statusBarIcons" | "floatingButtons" |
  "showConcurrencyIndicator" | "desktopStatusIconPosition" | "mobileStatusDotPosition" | "mobileToastTop">;

// Never spread untrusted data into plugin settings. In particular, a profile cannot change
// the action triggered by tapping the floating button, even if it changes its visibility.
export function uiSnapshot(settings: Profile): Profile {
  const result = {} as Profile;
  for (const key of flags) {
    if (typeof settings[key] !== "boolean") throw new Error("Invalid display option");
    result[key] = settings[key];
  }
  if (!positions.includes(settings.desktopStatusIconPosition) ||
      ![...positions, "menu-bar"].includes(settings.mobileStatusDotPosition) ||
      !Number.isSafeInteger(settings.mobileToastTop) || settings.mobileToastTop < 0) {
    throw new Error("Invalid display position");
  }
  result.desktopStatusIconPosition = settings.desktopStatusIconPosition;
  result.mobileStatusDotPosition = settings.mobileStatusDotPosition;
  result.mobileToastTop = settings.mobileToastTop;
  result.statusBarIcons = normalizeStatusBarIcons(settings.statusBarIcons);
  result.showConcurrencyIndicator = result.statusBarIcons.concurrency;
  result.floatingButtons = normalizeFloatingButtons(settings.floatingButtons);
  for (const key of ["statusBarIcons", "floatingButtons"] as const) {
    const raw = settings[key] as Record<string, unknown>;
    if (Object.keys(result[key]).some(id => typeof raw?.[id] !== "boolean")) throw new Error("Invalid icons");
  }
  return result;
}

export function encodeUi(profile: Profile | null): string {
  return JSON.stringify({ format: "fns-ui", version: 1, profile: profile && uiSnapshot(profile) }, null, 2) + "\n";
}

export function decodeUi(raw: string): Profile | null {
  const data = JSON.parse(raw);
  if (data?.format !== "fns-ui" || data.version !== 1) throw new Error("Unknown UI profile");
  return data.profile === null ? null : uiSnapshot(data.profile);
}

type Storage = {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
};

// A shared profile overlays the local preferences. Never seed the shared file during setup.
export class UiProfile {
  private local: Profile | null = null;
  private last: string | null = null;
  private queue = Promise.resolve();
  get enabled() { return this.local !== null; }
  get localSettings() { return this.local ?? {}; }

  private run(task: () => Promise<void>) {
    const next = this.queue.then(task);
    this.queue = next.catch(() => {});
    return next;
  }

  load(storage: Storage, path: string, settings: Profile, initial = false, force = false) {
    return this.run(async () => {
      if (initial) { this.local = null; this.last = null; }
      const profile = await storage.exists(path) ? decodeUi(await storage.read(path)) : null;
      const content = profile && encodeUi(profile);
      if (content === this.last && !force) return;
      if (profile) {
        this.local ??= uiSnapshot(settings);
        Object.assign(settings, profile);
      } else {
        Object.assign(settings, this.local);
        this.local = null;
      }
      this.last = content;
    });
  }

  save(storage: Storage, path: string, settings: Profile, notify: () => void, enabled?: boolean) {
    return this.run(async () => {
      if (enabled === undefined && !this.enabled) return;
      const profile = enabled === false ? null : uiSnapshot(settings);
      const content = encodeUi(profile);
      if (content === this.last) return;
      const disk = await storage.exists(path) ? decodeUi(await storage.read(path)) : null;
      if ((disk && encodeUi(disk)) !== this.last) throw new Error("UI profile changed on disk");
      await storage.write(path, content);
      if (profile) {
        this.local ??= profile;
        this.last = content;
      } else {
        Object.assign(settings, this.local);
        this.local = null;
        this.last = null;
      }
      notify();
    });
  }
}
