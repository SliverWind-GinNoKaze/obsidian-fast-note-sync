import { App, Modal, setIcon } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { startupFullSync } from "../lib/sync/operator";
import type { ServerHealthEvent } from "../lib/sync/health_manager";

const EVENT_TITLE_KEYS: Record<string, Parameters<typeof $>[0]> = {
  unclean_shutdown: "ui.integrity.event.unclean_shutdown",
  clock_rollback: "ui.integrity.event.clock_rollback",
  database_error: "ui.integrity.event.database_error",
  health_state_corrupt: "ui.integrity.event.health_state_corrupt",
};

function formatEventTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function formatDetails(details?: Record<string, string>): string {
  if (!details) return "";
  const parts: string[] = [];
  if (details.previousStartedAt) parts.push($("ui.integrity.detailPreviousStart", { time: formatEventTime(details.previousStartedAt) }));
  if (details.pid) parts.push(`PID ${details.pid}`);
  if (details.version) parts.push(`v${details.version}`);
  if (details.previousTime || details.currentTime) {
    parts.push($("ui.integrity.detailClock", {
      previous: details.previousTime ? formatEventTime(details.previousTime) : "?",
      current: details.currentTime ? formatEventTime(details.currentTime) : "?",
    }));
  }
  if (details.error) parts.push($("ui.integrity.detailError", { error: details.error }));
  if (details.path) parts.push(details.path);
  return parts.join(" · ");
}

export class IntegrityRiskModal extends Modal {
  private refreshToken = 0;

  constructor(app: App, private plugin: FastSync) {
    super(app);
  }

  onOpen() {
    this.modalEl.addClass("fns-integrity-modal");
    this.titleEl.setText($("ui.integrity.modalTitle"));
    this.plugin.healthManager?.markAllRead();
    this.render();
    const token = ++this.refreshToken;
    void this.plugin.healthManager?.refreshIfStale(0).then(() => {
      if (token === this.refreshToken && this.contentEl.isConnected) this.render();
    });
  }

  onClose() {
    this.refreshToken++;
    this.contentEl.empty();
  }

  private render() {
    const snapshot = this.plugin.healthManager?.getSnapshot();
    const state = snapshot?.state ?? "unavailable";
    const { contentEl } = this;
    contentEl.empty();

    const statusEl = contentEl.createDiv({ cls: `fns-integrity-status is-${state}` });
    const statusIcon = statusEl.createSpan({ cls: "fns-integrity-status-icon", attr: { "aria-hidden": "true" } });
    setIcon(statusIcon, state === "healthy" ? "shield-check" : state === "risk" ? "shield-alert" : state === "checking" ? "refresh-cw" : "help-circle");
    const statusText = statusEl.createDiv({ cls: "fns-integrity-status-text" });
    const statusTitle = state === "healthy" ? $("ui.integrity.statusHealthy")
      : state === "risk" ? $("ui.integrity.statusRisk")
      : state === "checking" ? $("ui.integrity.statusChecking")
      : $("ui.integrity.statusUnavailable");
    statusText.createDiv({ cls: "fns-integrity-status-title", text: statusTitle });
    if (state === "risk" && snapshot?.runningSince) {
      statusText.createDiv({
        cls: "fns-integrity-status-sub",
        text: $("ui.integrity.runningSince", { time: formatEventTime(snapshot.runningSince) }),
      });
    }

    if (state === "risk" || (snapshot?.events.length ?? 0) > 0) {
      const advice = contentEl.createDiv("fns-integrity-advice");
      advice.createDiv({ cls: "fns-integrity-advice-intro", text: $("ui.integrity.adviceIntro") });
      const list = advice.createEl("ul");
      list.createEl("li", { text: $("ui.integrity.adviceBackup") });
      list.createEl("li", { text: $("ui.integrity.adviceFullSync") });
      list.createEl("li", { text: $("ui.integrity.adviceOneWay") });
      list.createEl("li", { text: $("ui.integrity.adviceNotGuaranteed") });
    }

    if (snapshot && snapshot.events.length > 0) {
      contentEl.createDiv({ cls: "fns-integrity-section-title", text: $("ui.integrity.eventsTitle") });
      const eventsEl = contentEl.createDiv("fns-integrity-events");
      for (const event of snapshot.events) {
        this.renderEvent(eventsEl, event);
      }
    }

    const actions = contentEl.createDiv("fns-integrity-actions");
    const addButton = (label: string, icon: string, primary: boolean, onClick: (button: HTMLButtonElement) => void) => {
      const button = actions.createEl("button", {
        cls: `fns-integrity-action-btn${primary ? " is-primary" : ""}`,
        attr: { type: "button" },
      });
      setIcon(button.createSpan({ cls: "fns-integrity-action-icon" }), icon);
      button.createSpan({ text: label });
      button.onclick = () => onClick(button);
      return button;
    };
    addButton($("ui.integrity.fullSync"), "cloud-sync", true, () => {
      this.plugin.healthManager?.markAllRead();
      this.close();
      void startupFullSync(this.plugin);
    });
    addButton($("ui.integrity.oneWaySync"), "arrow-right-left", false, (button) => {
      this.plugin.healthManager?.markAllRead();
      this.plugin.menuManager?.showOneWayMenu(button);
    });
    addButton($("ui.integrity.later"), "x", false, () => {
      this.plugin.healthManager?.markAllRead();
      this.close();
    });
  }

  private renderEvent(parent: HTMLElement, event: ServerHealthEvent) {
    const row = parent.createDiv("fns-integrity-event");
    const icon = row.createSpan({ cls: "fns-integrity-event-icon", attr: { "aria-hidden": "true" } });
    setIcon(icon, event.severity === "error" ? "circle-alert" : "shield-alert");
    const body = row.createDiv({ cls: "fns-integrity-event-body" });
    const titleKey = EVENT_TITLE_KEYS[event.type];
    body.createDiv({ cls: "fns-integrity-event-title", text: titleKey ? $(titleKey) : event.message });
    const meta = [`${$("ui.integrity.eventTime")}: ${formatEventTime(event.createdAt)}`];
    const detailText = formatDetails(event.details);
    if (detailText) meta.push(detailText);
    body.createDiv({ cls: "fns-integrity-event-meta", text: meta.join(" · ") });
  }
}
