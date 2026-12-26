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
    private isOpen = false;
    private abortController: AbortController | null = null;
    private statusEl: HTMLElement | null = null;
    private upgradeBtn: HTMLButtonElement | null = null;

    constructor(app: App, private plugin: FastSync, private blocked: VersionBlockedState) {
        super(app);
    }

    onOpen(): void {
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

        new Setting(contentEl)
            .addButton((b) => {
                this.upgradeBtn = b.buttonEl;
                b.setButtonText($("ui.version.upgrade_plugin")).setCta().onClick(() => { void this.upgrade(); });
            })
            .addButton((b) => b.setButtonText($("ui.version_blocked.open_releases")).onClick(() => {
                window.open(releasesUrl);
            }))
            .addButton((b) => b.setButtonText($("ui.version_blocked.later")).onClick(() => this.close()));
    }

    private setStatus(text: string): void {
        if (!this.isOpen) return;
        this.statusEl?.setText(text);
    }

    private async upgrade(): Promise<void> {
        if (this.busy || !this.isOpen) return;
        const controller = this.abortController;
        const signal = controller?.signal;
        const isCurrent = () => this.isOpen && this.abortController === controller && !signal?.aborted;
        this.busy = true;
        if (this.upgradeBtn) this.upgradeBtn.disabled = true;
        try {
            const vm = this.plugin.versionManager;
            this.setStatus($("ui.version.upgrading_plugin"));
            const min = this.blocked.minClientVersion;
            const tag = await vm.resolveLatestPluginTag(min, true);
            if (!isCurrent()) return;
            if (min && isVersionNew(tag, min)) {
                // 最新发布版仍低于服务端要求：不做无意义升级，提示去发布页确认。
                this.setStatus($("ui.version_blocked.no_compatible", { latest: tag, min }));
                return;
            }
            if (!isVersionNew(this.plugin.manifest.version, tag)) {
                this.setStatus($("ui.version_blocked.already_latest", { latest: tag }));
                return;
            }
            await vm.upgradePlugin((s) => {
                if (isCurrent()) this.setStatus(s);
            }, signal, tag, true);
            if (isCurrent()) {
                this.close();
            }
        } catch (e) {
            if (!isCurrent()) return;
            dumpError("Upgrade from version-blocked modal failed:", e);
            const msg = $("ui.version.upgrade_fail") + ": " + (e instanceof Error ? e.message : String(e));
            this.setStatus(msg);
            showSyncNotice(msg, 4000, { tone: "error" });
        } finally {
            if (this.abortController === controller) {
                this.busy = false;
                if (this.isOpen && this.upgradeBtn) this.upgradeBtn.disabled = false;
            }
        }
    }

    onClose(): void {
        this.isOpen = false;
        this.busy = false;
        if (this.abortController) {
            this.abortController.abort();
            this.abortController = null;
        }
        this.statusEl = null;
        this.upgradeBtn = null;
        this.contentEl.empty();
    }
}
