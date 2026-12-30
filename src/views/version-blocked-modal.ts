import { UpgradePresentation, describeProgress } from "./upgrade-progress";
import { App, Modal, Setting } from "obsidian";

import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { dumpError, isVersionNew, showSyncNotice } from "../lib/utils/helpers";
import type { VersionBlockedState } from "../lib/sync/vnext_protocol";

/**
 * 服务端版本门禁拦截时的强制升级弹窗：说明要求、展示可点击升级链接、提供一键原地升级与热重载。
 * Forced-upgrade dialog shown when the server/client version gate blocks sync: states the
 * version requirement, renders a clickable release URL, and offers one-click in-place upgrade.
 * 本插件为 GitHub Releases 分发的衍生版本（非社区插件商店），自带原地升级通道。
 */
export class VersionBlockedModal extends Modal {
    private busy = false;
    private cancelling = false;
    private isOpen = false;
    private abortController: AbortController | null = null;
    private lastProgress: { downloaded: number; total: number; cancellable: boolean } = { downloaded: 0, total: 0, cancellable: true };
    private outcomeTone: "info" | "success" | "error" = "info";
    private statusEl: HTMLElement | null = null;
    private progressEl: HTMLProgressElement | null = null;
    private minimizeBtn: HTMLButtonElement | null = null;
    private idleButtons: HTMLButtonElement[] = [];
    private cancelBtn: HTMLButtonElement | null = null;
    private upgradeBtn: HTMLButtonElement | null = null;

    private presentation: UpgradePresentation;

    constructor(app: App, private plugin: FastSync, private blocked: VersionBlockedState) {
        super(app);
        this.presentation = new UpgradePresentation(this, "plugin");
    }

    override open(): void {
        if (!UpgradePresentation.restoreExisting(this.plugin.versionManager.upgradeDialogs, this.presentation.kind)) super.open();
    }

    onOpen(): void {
        if (this.presentation.resume()) return;
        this.plugin.versionManager.upgradeDialogs.add(this.presentation);
        if (this.abortController) {
            this.abortController.abort();
        }
        this.busy = false;
        this.isOpen = true;
        this.abortController = new AbortController();
        const { contentEl } = this;
        contentEl.empty();
        this.titleEl.setText($("ui.version_blocked.title"));

        const reqParts: string[] = [];
        if (this.blocked.minClientVersion) reqParts.push(`>= ${this.blocked.minClientVersion}`);
        if (this.blocked.minProtocolVersion) reqParts.push(`pv >= ${this.blocked.minProtocolVersion}`);
        const requirement = reqParts.join(", ") || this.blocked.reason;

        contentEl.createEl("p", { text: $("ui.version_blocked.desc", { requirement }) });

        const info = contentEl.createEl("p", { cls: "setting-item-description" });
        info.setText($("ui.version_blocked.versions", {
            current: this.plugin.manifest.version,
            server: this.blocked.serverVersion || "?",
        }));

        const releasesUrl = this.plugin.versionManager.getPluginReleasesUrl(true);
        const linkWrap = contentEl.createEl("p", { cls: "setting-item-description" });
        linkWrap.createEl("a", {
            text: releasesUrl,
            href: releasesUrl,
            attr: { target: "_blank", rel: "noopener noreferrer" },
        });

        this.statusEl = contentEl.createEl("p", { cls: "setting-item-description" });

        this.statusEl.setAttribute("role", "status");
        this.progressEl = contentEl.createEl("progress", { cls: "fns-upgrade-meter", attr: { "aria-label": $("ui.version.upgrading_plugin") } });
        this.progressEl.hidden = true;

        new Setting(contentEl)
            .addButton((b) => {
                this.cancelBtn = b.buttonEl;
                this.cancelBtn.hidden = true;
                b.setButtonText($("ui.button.cancel")).onClick(() => this.cancel());
            })
            .addButton((b) => {
                this.minimizeBtn = b.buttonEl;
                this.minimizeBtn.hidden = true;
                b.setButtonText($("ui.version.minimize")).onClick(() => this.presentation.minimize());
            })
            .addButton((b) => {
                this.upgradeBtn = b.buttonEl;
                b.setButtonText($("ui.version.upgrade_plugin")).setCta().onClick(() => { void this.upgrade(); });
            })
            .addButton((b) => {
                this.idleButtons.push(b.buttonEl);
                b.setButtonText($("ui.version_blocked.open_releases")).onClick(() => { window.open(releasesUrl); });
            })
            .addButton((b) => {
                this.idleButtons.push(b.buttonEl);
                b.setButtonText($("ui.version_blocked.later")).onClick(() => this.close());
            });
    }

    private toggleButtons(busy: boolean): void {
        if (this.upgradeBtn) this.upgradeBtn.hidden = busy;
        for (const button of this.idleButtons) button.hidden = busy;
    }

    private cancel(): void {
        if (!this.busy || this.cancelling || this.cancelBtn?.hidden) return;
        this.cancelling = true;
        if (this.cancelBtn) this.cancelBtn.disabled = true;
        this.setStatus($("ui.version.cancelling"));
        this.presentation.update($("ui.version.cancelling"), this.lastProgress, () => this.cancel(), true);
        this.abortController?.abort();
    }

    private setStatus(text: string): void {
        if (!this.isOpen) return;
        this.statusEl?.setText(text);
    }

    private async upgrade(): Promise<void> {
        if (this.busy || !this.isOpen) return;
        const controller = this.abortController = new AbortController();
        const signal = controller.signal;
        const isCurrent = () => this.isOpen && this.abortController === controller && !signal.aborted;
        this.busy = true;
        this.cancelling = false;
        this.outcomeTone = "info";
        this.lastProgress = { downloaded: 0, total: 0, cancellable: true };
        this.presentation.update($("ui.version.upgrading_plugin"), this.lastProgress, () => this.cancel(), false);
        if (this.minimizeBtn) this.minimizeBtn.hidden = false;
        if (this.cancelBtn) {
            this.cancelBtn.hidden = false;
            this.cancelBtn.disabled = false;
        }
        if (this.progressEl) {
            this.progressEl.hidden = false;
            this.progressEl.removeAttribute("value");
        }
        this.toggleButtons(true);
        try {
            const vm = this.plugin.versionManager;
            this.setStatus($("ui.version.upgrading_plugin"));
            const min = this.blocked.minClientVersion;
            const tag = await vm.resolveLatestPluginTag(min, true, signal);
            if (!isCurrent()) {
                if (this.isOpen && this.abortController === controller && signal.aborted) {
                    this.setStatus($("ui.version.cancelled"));
                }
                return;
            }
            if (min && isVersionNew(tag, min)) {
                // 最新发布版仍低于服务端要求：不做无意义升级，提示去发布页确认。
                this.setStatus($("ui.version_blocked.no_compatible", { latest: tag, min }));
                return;
            }
            if (!isVersionNew(this.plugin.manifest.version, tag)) {
                this.setStatus($("ui.version_blocked.already_latest", { latest: tag }));
                return;
            }
            await vm.upgradePlugin((s, progress) => {
                if (!isCurrent()) return;
                const nextProgress = progress ?? { downloaded: 0, total: 0, cancellable: true };
                this.lastProgress = nextProgress;
                this.presentation.update(s, nextProgress, () => this.cancel(), this.cancelling);
                this.setStatus([s, describeProgress(nextProgress)].filter(Boolean).join(" · "));
                if (this.cancelBtn) this.cancelBtn.hidden = nextProgress.cancellable === false;
                if (this.progressEl) {
                    if (nextProgress.total) {
                        this.progressEl.max = nextProgress.total;
                        this.progressEl.value = Math.min(nextProgress.downloaded, nextProgress.total);
                    } else this.progressEl.removeAttribute("value");
                }
            }, signal, tag, true);
            if (isCurrent()) {
                this.outcomeTone = "success";
                this.presentation.dispose();
            }
        } catch (e) {
            if (!this.isOpen || this.abortController !== controller) return;
            if (signal.aborted) {
                this.outcomeTone = "info";
                this.setStatus($("ui.version.cancelled"));
            } else {
                dumpError("Upgrade from version-blocked modal failed:", e);
                const msg = $("ui.version.upgrade_fail") + ": " + (e instanceof Error ? e.message : String(e));
                this.outcomeTone = "error";
                this.setStatus(msg);
                if (!this.presentation.minimized) showSyncNotice(msg, 4000, { tone: "error" });
            }
        } finally {
            if (this.abortController === controller) {
                this.busy = false;
                this.cancelling = false;
                if (this.progressEl) this.progressEl.hidden = true;
                if (this.cancelBtn) {
                    this.cancelBtn.hidden = true;
                    this.cancelBtn.disabled = false;
                }
                this.toggleButtons(false);
                if (this.minimizeBtn) this.minimizeBtn.hidden = true;
                this.presentation.finish(this.statusEl?.textContent ?? "", this.outcomeTone);
            }
        }
    }

    onClose(): void {
        if (this.presentation.minimized) return;
        this.plugin.versionManager.upgradeDialogs.delete(this.presentation);
        this.isOpen = false;
        this.busy = false;
        this.cancelling = false;
        if (this.abortController) {
            this.abortController.abort();
            this.abortController = null;
        }
        this.progressEl = null;
        this.minimizeBtn = null;
        this.cancelBtn = null;
        this.statusEl = null;
        this.upgradeBtn = null;
        this.idleButtons = [];
        this.contentEl.empty();
    }
}
