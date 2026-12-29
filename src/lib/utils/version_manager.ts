import { requestUrl, normalizePath } from "obsidian";
import { unzipSync } from "fflate";

import { dump, getPluginDir, isVersionNew, showSyncNotice } from "./helpers";
import { AppWithInternal } from "./types";
import type FastSync from "../../main";
import { $, getLocale } from "../../i18n/lang";

export const MIN_COMPANION_SERVER_VERSION = "3.9.0";
export const ALTERED_SERVICE_RELEASES_URL = "https://github.com/SliverWind-GinNoKaze/fast-note-sync-service/releases";
export const ALTERED_PLUGIN_REPO = "SliverWind-GinNoKaze/obsidian-fast-note-sync";
export const UPSTREAM_PLUGIN_REPO = "haierkeys/obsidian-fast-note-sync";
export const ALTERED_PLUGIN_RELEASES_URL = `https://github.com/${ALTERED_PLUGIN_REPO}/releases`;
export const UPSTREAM_PLUGIN_RELEASES_URL = `https://github.com/${UPSTREAM_PLUGIN_REPO}/releases`;
export const CNB_PLUGIN_RELEASES_URL = `https://cnb.cool/${UPSTREAM_PLUGIN_REPO}/-/releases`;
const ALTERED_PLUGIN_ID = "fast-note-sync-rev";
const PLUGIN_VERSION_REGEX = /^v?\d+\.\d+\.\d+(-[a-zA-Z0-9.]+)?$/;

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodeAndValidateTag(raw: string | undefined): string | null {
    if (!raw) return null;
    let decoded = raw;
    try {
        decoded = decodeURIComponent(raw);
    } catch {
        // Keep raw if percent-decoding fails
    }
    const trimmed = decoded.trim();
    return PLUGIN_VERSION_REGEX.test(trimmed) ? trimmed : null;
}

function extractTagFromGithubLatestResponse(
    repo: string,
    res: { status?: number; url?: string; headers?: Record<string, string>; text?: string }
): string | null {
    const headerLocation = res.headers
        ? Object.entries(res.headers).find(([k]) => k.toLowerCase() === "location")?.[1]
        : undefined;
    for (const candidateUrl of [res.url, headerLocation]) {
        if (typeof candidateUrl !== "string" || !candidateUrl) continue;
        const m = candidateUrl.match(/(?:^|\/)releases\/tag\/([^/?#"'\s<>]+)/i);
        const valid = decodeAndValidateTag(m?.[1]);
        if (valid) return valid;
    }

    const statusOk = res.status === undefined || (res.status >= 200 && res.status < 400);
    if (statusOk && typeof res.text === "string" && res.text) {
        const repoScoped = new RegExp(`/${escapeRegExp(repo)}/releases/tag/([^/?#"'\\s<>]+)`, "i");
        const repoMatch = res.text.match(repoScoped);
        const validScoped = decodeAndValidateTag(repoMatch?.[1]);
        if (validScoped) return validScoped;

        const genericMatch = res.text.match(/\/releases\/tag\/([^/?#"'\s<>]+)/i);
        const validGeneric = decodeAndValidateTag(genericMatch?.[1]);
        if (validGeneric) return validGeneric;
    }
    return null;
}

function extractResponseBytes(res: { arrayBuffer?: ArrayBuffer; text?: string }): Uint8Array | null {
    if (res.arrayBuffer && res.arrayBuffer.byteLength > 0) {
        return new Uint8Array(res.arrayBuffer);
    }
    if (typeof res.text === "string" && res.text.length > 0) {
        return new TextEncoder().encode(res.text);
    }
    return null;
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer instanceof ArrayBuffer
        ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        : new Uint8Array(bytes).buffer;
}

function validateAndNormalizeManifest(bytes: Uint8Array, installedPluginId?: string): Uint8Array {
    if (!bytes || bytes.byteLength === 0) {
        throw new Error("Downloaded manifest.json is empty.");
    }
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error("Downloaded manifest.json is not valid JSON.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Downloaded manifest.json must be a JSON object.");
    }
    const manifestObj = parsed as Record<string, unknown>;
    if (typeof manifestObj.version !== "string" || !manifestObj.version.trim()) {
        throw new Error("Downloaded manifest.json is missing a valid version.");
    }
    const targetId = typeof installedPluginId === "string" ? installedPluginId.trim() : "";
    if (targetId && manifestObj.id !== targetId) {
        manifestObj.id = targetId;
        return new TextEncoder().encode(JSON.stringify(manifestObj, null, "\t") + "\n");
    }
    return bytes;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error("Upgrade aborted."));
            return;
        }
        const onAbort = () => {
            window.clearTimeout(timerId);
            reject(new Error("Upgrade aborted."));
        };
        const timerId = window.setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}


export interface PluginFileStatus {
    name: "main.js" | "manifest.json" | "styles.css";
    exists: boolean;
    size: number;
}

export interface ReleaseAssetStatus {
    zip: boolean;
    main: boolean;
    manifest: boolean;
    styles: boolean;
    /** 压缩包或三件套任一完整即可升级 / Upgradable via the zip or the complete trio */
    installable: boolean;
}

export interface PluginUpdateCheckResult {
    current: string;
    latest: string;
    isNew: boolean;
    assets: ReleaseAssetStatus | null;
    files: PluginFileStatus[];
}

/**
 * 版本提示与自动升级管理器
 */
export class ServerUpgradeWebGUIOnlyError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ServerUpgradeWebGUIOnlyError";
    }
}

export class VersionManager {
    private warnedOutdatedServerVersion = "";

    constructor(private plugin: FastSync) {
        // 在实例化时立即对版本进行校验与清洗，确保插件升级重载后红点能第一时间消除
        this.validateAndRefreshTags();
    }

    /**
     * 判断当前连接的服务端版本是否低于本插件配套版本
     */
    public isServerBelowCompanion(current?: string): boolean {
        const ver = (current ?? (this.plugin.localStorageManager.getMetadata("serverVersion") as string) ?? "").trim();
        return !!(ver && isVersionNew(ver, MIN_COMPANION_SERVER_VERSION));
    }

    /**
     * 当已连接的服务端版本低于配套版本时，在会话内提醒一次升级并点亮更新角标
     */
    public notifyOutdatedServerIfNeeded(serverVersion?: string): boolean {
        const ver = (serverVersion ?? (this.plugin.localStorageManager.getMetadata("serverVersion") as string) ?? "").trim();
        if (!ver) return false;
        if (!this.isServerBelowCompanion(ver)) {
            this.warnedOutdatedServerVersion = "";
            this.plugin.menuManager?.refreshUpgradeBadge?.();
            return false;
        }
        this.plugin.menuManager?.refreshUpgradeBadge?.();
        if (this.warnedOutdatedServerVersion === ver) return false;
        this.warnedOutdatedServerVersion = ver;
        const cleanVer = ver.replace(/^v/i, "");
        const isZh = (getLocale?.() || "").toLowerCase().startsWith("zh");
        showSyncNotice(
            isZh
                ? `当前后端版本 v${cleanVer} 低于本插件配套版本 v${MIN_COMPANION_SERVER_VERSION}，建议更新服务端以获得完整同步加速与自愈体验。`
                : `Your server (v${cleanVer}) is older than companion v${MIN_COMPANION_SERVER_VERSION}. Update your backend service for full sync speed and self-healing.`,
            12000,
            { tone: "warning", icon: "arrow-up-circle" }
        );
        return true;
    }

    /**
     * 判断插件是否有新版本 (直接与本地当前运行的版本做实时比对)
     */
    public isPluginNew(): boolean {
        const current = this.plugin.manifest.version;
        const latest = this.plugin.localStorageManager.getMetadata("pluginVersionNewName") as string;
        return !!(latest && isVersionNew(current, latest));
    }

    /**
     * 判断服务端是否有新版本 (直接与当前记录的服务端运行版本做实时比对)
     */
    public isServerNew(): boolean {
        const current = this.plugin.localStorageManager.getMetadata("serverVersion") as string;
        const latest = this.plugin.localStorageManager.getMetadata("serverVersionNewName") as string;
        if (current && this.isServerBelowCompanion(current)) return true;
        return !!(current && latest && isVersionNew(current, latest));
    }

    /**
     * 判断插件或服务端是否有任意一个新版本 (用于控制全局红点/气泡)
     */
    public hasNewVersion(): boolean {
        return this.isPluginNew() || this.isServerNew();
    }

    /**
     * 校验当前版本与最新版本并自动修正（清除）不必要的新版本标记
     */
    public validateAndRefreshTags(): void {
        const plugin = this.plugin;
        const pluginCurrent = plugin.manifest.version;
        const pluginLatest = plugin.localStorageManager.getMetadata("pluginVersionNewName") as string;
        if (pluginLatest && !isVersionNew(pluginCurrent, pluginLatest)) {
            plugin.localStorageManager.setMetadata("pluginVersionIsNew", false);
        }

        const serverCurrent = plugin.localStorageManager.getMetadata("serverVersion") as string;
        const serverLatest = plugin.localStorageManager.getMetadata("serverVersionNewName") as string;
        if (serverCurrent && serverLatest && !isVersionNew(serverCurrent, serverLatest)) {
            plugin.localStorageManager.setMetadata("serverVersionIsNew", false);
        }

        dump(pluginCurrent, pluginLatest, serverCurrent, serverLatest);
    }

    /**
     * 获取当前及最新版本的所有元数据信息
     */
    public getVersionData() {
        const plugin = this.plugin;
        // 获取中间版本历史记录 (Get intermediate version histories)
        const parseHistory = (key: 'pluginVersionHistory' | 'serverVersionHistory') => {
            const raw = plugin.localStorageManager.getMetadata(key) as string;
            if (!raw) return [];
            try {
                return JSON.parse(raw) as unknown[];
            } catch {
                return [];
            }
        };
        return {
            plugin: {
                current: plugin.manifest.version,
                latest: plugin.localStorageManager.getMetadata("pluginVersionNewName") as string,
                isNew: this.isPluginNew(),
                newChangelog: plugin.localStorageManager.getMetadata("pluginVersionNewChangelogContent") as string,
                currentChangelog: plugin.localStorageManager.getMetadata("pluginVersionChangelogContent") as string,
                link: plugin.localStorageManager.getMetadata("pluginVersionNewLink") as string,
                history: parseHistory("pluginVersionHistory") as { version: string; changelogContent: string }[],
            },
            server: {
                current: plugin.localStorageManager.getMetadata("serverVersion") as string,
                latest: (() => {
                    const current = (plugin.localStorageManager.getMetadata("serverVersion") as string) || "";
                    const latest = (plugin.localStorageManager.getMetadata("serverVersionNewName") as string) || "";
                    if (this.isServerBelowCompanion(current) && (!latest || isVersionNew(latest, MIN_COMPANION_SERVER_VERSION))) {
                        return MIN_COMPANION_SERVER_VERSION;
                    }
                    return latest;
                })(),
                isNew: this.isServerNew(),
                newChangelog: plugin.localStorageManager.getMetadata("serverVersionNewChangelogContent") as string,
                currentChangelog: plugin.localStorageManager.getMetadata("serverVersionChangelogContent") as string,
                baseChangelog: plugin.localStorageManager.getMetadata("serverChangelog") as string,
                link: (() => {
                    const current = (plugin.localStorageManager.getMetadata("serverVersion") as string) || "";
                    const existing = (plugin.localStorageManager.getMetadata("serverVersionNewLink") as string) || "";
                    if (this.isServerBelowCompanion(current) && !existing) {
                        return ALTERED_SERVICE_RELEASES_URL;
                    }
                    return existing;
                })(),
                history: parseHistory("serverVersionHistory") as { version: string; changelogContent: string }[],
            }
        };
    }

    /**
     * 更新并保存从 WebSocket ClientInfo 消息中接收到的版本信息
     * @param data 服务端下发的推送对象
     */
    public updateFromClientInfo(data: Record<string, unknown>) {
        if (!data) return;
        const plugin = this.plugin;

        if (typeof data.syncUpChunkNum === 'number') {
            plugin.syncState.syncUpChunkNum = data.syncUpChunkNum;
        }
        if (typeof data.syncDownChunkNum === 'number') {
            plugin.syncState.syncDownChunkNum = data.syncDownChunkNum;
        }
        // 兜底路径（设计稿 §5.1/S1）：ClientInfo 响应同样携带窗口参数，供旧握手流程或后台改配置后
        // 广播时幂等覆盖；pv2 连接下 auth 协商块已经写过一次，这里再次覆盖为同一值，无副作用。
        // Fallback path: ClientInfo response also carries window params for idempotent overwrite by
        // the legacy handshake flow or an admin-side config broadcast; on pv2 connections this simply
        // re-applies the same value already written from the auth negotiation block.
        if (typeof data.pipelineWindowUp === 'number') {
            plugin.syncState.pipelineWindowUp = data.pipelineWindowUp;
        }
        if (typeof data.pipelineWindowDown === 'number') {
            plugin.syncState.pipelineWindowDown = data.pipelineWindowDown;
        }

        // 针对服务端版本 (For server version)
        const serverCurrent = (plugin.localStorageManager.getMetadata("serverVersion") as string) || "";
        const serverLatest = (data.versionNewName || data.version || plugin.localStorageManager.getMetadata("serverVersionNewName")) as string;
        const serverIsNew = (data.versionIsNew ?? plugin.localStorageManager.getMetadata("serverVersionIsNew")) && isVersionNew(serverCurrent, serverLatest);
        plugin.localStorageManager.setMetadata("serverVersionIsNew", serverIsNew);
        plugin.localStorageManager.setMetadata("serverVersionNewName", data.versionNewName ?? plugin.localStorageManager.getMetadata("serverVersionNewName"));
        plugin.localStorageManager.setMetadata("serverVersionNewLink", data.versionNewLink ?? plugin.localStorageManager.getMetadata("serverVersionNewLink"));
        plugin.localStorageManager.setMetadata("serverVersionNewChangelogContent", data.versionNewChangelogContent ?? plugin.localStorageManager.getMetadata("serverVersionNewChangelogContent"));
        plugin.localStorageManager.setMetadata("serverVersionChangelogContent", data.versionChangelogContent ?? plugin.localStorageManager.getMetadata("serverVersionChangelogContent"));
        // 保存服务端中间版本历史 (Save server intermediate version history)
        if (data.versionHistory !== undefined) {
            plugin.localStorageManager.setMetadata("serverVersionHistory", JSON.stringify(data.versionHistory || []));
        }

        // 针对插件版本 (For plugin version)
        const pluginCurrent = plugin.manifest.version;
        const pluginLatest = (data.pluginVersionNewName ?? plugin.localStorageManager.getMetadata("pluginVersionNewName")) as string;
        const pluginIsNew = (data.pluginVersionIsNew ?? plugin.localStorageManager.getMetadata("pluginVersionIsNew")) && isVersionNew(pluginCurrent, pluginLatest);
        plugin.localStorageManager.setMetadata("pluginVersionIsNew", pluginIsNew);
        plugin.localStorageManager.setMetadata("pluginVersionNewName", data.pluginVersionNewName ?? plugin.localStorageManager.getMetadata("pluginVersionNewName"));
        plugin.localStorageManager.setMetadata("pluginVersionNewLink", data.pluginVersionNewLink ?? plugin.localStorageManager.getMetadata("pluginVersionNewLink"));
        plugin.localStorageManager.setMetadata("pluginVersionNewChangelogContent", data.pluginVersionNewChangelogContent ?? plugin.localStorageManager.getMetadata("pluginVersionNewChangelogContent"));
        plugin.localStorageManager.setMetadata("pluginVersionChangelogContent", data.pluginVersionChangelogContent ?? plugin.localStorageManager.getMetadata("pluginVersionChangelogContent"));
        // 保存插件中间版本历史 (Save plugin intermediate version history)
        if (data.pluginVersionHistory !== undefined) {
            plugin.localStorageManager.setMetadata("pluginVersionHistory", JSON.stringify(data.pluginVersionHistory || []));
        }

        this.notifyOutdatedServerIfNeeded(serverCurrent);
        plugin.menuManager?.refreshUpgradeBadge();
    }

    /**
     * 执行插件升级核心逻辑 (下载、解压、文件写入、无缝热重载)
     */
    private isAlteredPlugin(): boolean {
        return this.plugin.manifest?.id === ALTERED_PLUGIN_ID;
    }

    /**
     * 直接向发布源查询最新插件版本（版本门禁拦截时连不上 WS，优先查 GitHub Releases API，
     * 遇 403 限流回退非 API 的 releases/latest 跳转页，再回退服务端 /api/version、本地缓存与最低要求版本）。
     * Query the release source for the latest plugin tag when WS version-gated, falling back
     * to GitHub's non-API releases/latest page (rate-limit exempt), server /api/version,
     * cached metadata, and finally minRequiredVersion as a last-resort direct-download tag.
     */
    public async resolveLatestPluginTag(minRequiredVersion?: string, preferAltered = false): Promise<string> {
        const candidates: string[] = [];
        let lastError: unknown;

        const source = this.plugin.settings?.updateSource || "altered";
        const useAlteredFirst = preferAltered || source === "altered" || this.isAlteredPlugin();
        const reposToQuery: string[] = useAlteredFirst
            ? [ALTERED_PLUGIN_REPO]
            : source === "github"
                ? [UPSTREAM_PLUGIN_REPO, ALTERED_PLUGIN_REPO]
                : [ALTERED_PLUGIN_REPO];
        const satisfiesMin = (tag: string) => !minRequiredVersion || !isVersionNew(tag, minRequiredVersion);

        for (const repo of reposToQuery) {
            let repoSatisfied = false;
            try {
                const res = await requestUrl({
                    url: `https://api.github.com/repos/${repo}/releases/latest`,
                    method: "GET",
                    headers: { Accept: "application/vnd.github+json" },
                });
                const tag = (res.json as { tag_name?: unknown })?.tag_name;
                if (res.status === 200 && typeof tag === "string" && PLUGIN_VERSION_REGEX.test(tag.trim())) {
                    const cleanTag = tag.trim();
                    candidates.push(cleanTag);
                    if (satisfiesMin(cleanTag)) {
                        repoSatisfied = true;
                        break;
                    }
                } else {
                    lastError = new Error(`Latest release lookup failed: ${res.status}`);
                }
            } catch (e) {
                lastError = e;
            }

            if (!repoSatisfied) {
                try {
                    const htmlRes = await requestUrl({
                        url: `https://github.com/${repo}/releases/latest`,
                        method: "GET",
                        headers: { Accept: "text/html,application/xhtml+xml" },
                    });
                    const htmlTag = extractTagFromGithubLatestResponse(repo, htmlRes);
                    if (htmlTag) {
                        candidates.push(htmlTag);
                        if (satisfiesMin(htmlTag)) break;
                    } else if (!lastError && htmlRes.status >= 400) {
                        lastError = new Error(`Latest release page lookup failed: ${htmlRes.status}`);
                    }
                } catch (e) {
                    if (!lastError) lastError = e;
                }
            }
        }

        if (!candidates.some(satisfiesMin)) {
            const apiBase = (this.plugin.settings?.api || "").trim().replace(/\/+$/, "");
            if (apiBase) {
                try {
                    const res = await requestUrl({ url: `${apiBase}/api/version`, method: "GET" });
                    const body = res.json as { data?: { pluginVersionNewName?: unknown } } | undefined;
                    const serverTag = body?.data?.pluginVersionNewName;
                    if (res.status === 200 && typeof serverTag === "string" && PLUGIN_VERSION_REGEX.test(serverTag.trim())) {
                        candidates.push(serverTag.trim());
                    }
                } catch (e) {
                    if (!lastError) lastError = e;
                }
            }
        }

        const cached = this.plugin.localStorageManager?.getMetadata("pluginVersionNewName");
        if (typeof cached === "string" && PLUGIN_VERSION_REGEX.test(cached.trim())) {
            candidates.push(cached.trim());
        }

        if (!candidates.some(satisfiesMin) && typeof minRequiredVersion === "string" && PLUGIN_VERSION_REGEX.test(minRequiredVersion.trim())) {
            candidates.push(minRequiredVersion.trim());
        }

        const preferred = candidates.find(satisfiesMin) ?? candidates[0];
        if (preferred) {
            return preferred;
        }
        if (lastError instanceof Error) {
            throw lastError;
        }
        throw new Error("Latest plugin release version could not be determined.");
    }

    /**
     * 检查本地插件三件套 (main.js / manifest.json / styles.css) 是否存在。
     * Inspect the installed plugin trio on disk.
     */
    public async inspectInstalledFiles(): Promise<PluginFileStatus[]> {
        const adapter = this.plugin.app.vault.adapter;
        const dir = getPluginDir(this.plugin);
        const names = ["main.js", "manifest.json", "styles.css"] as const;
        return Promise.all(names.map(async (name) => {
            try {
                const stat = await adapter.stat(`${dir}/${name}`);
                return { name, exists: !!stat && stat.type === "file", size: stat?.size ?? 0 };
            } catch {
                return { name, exists: false, size: 0 };
            }
        }));
    }

    /**
     * 查询发布附件：压缩包或三件套任一完整即可安装；接口不可用时返回 null（未知）。
     * Probe release assets (zip or the complete trio); null when the lookup is unavailable.
     */
    public async probeReleaseAssets(tag: string, preferAltered = false): Promise<ReleaseAssetStatus | null> {
        const source = this.plugin.settings?.updateSource || "altered";
        const useAlteredFirst = preferAltered || source === "altered" || this.isAlteredPlugin();
        const repos = useAlteredFirst
            ? [ALTERED_PLUGIN_REPO]
            : source === "github" ? [UPSTREAM_PLUGIN_REPO, ALTERED_PLUGIN_REPO] : [ALTERED_PLUGIN_REPO];
        const clean = tag.replace(/^v/i, "").split("-")[0];
        const tags = /^v/i.test(tag) ? [tag, tag.replace(/^v/i, "")] : [tag, `v${tag}`];
        for (const repo of repos) {
            for (const candidate of tags) {
                try {
                    const res = await requestUrl({
                        url: `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(candidate)}`,
                        method: "GET",
                        headers: { Accept: "application/vnd.github+json" },
                        throw: false,
                    });
                    const assets = (res.json as { assets?: Array<{ name?: unknown }> } | undefined)?.assets;
                    if (res.status !== 200 || !Array.isArray(assets)) continue;
                    const names = new Set(assets.map(a => (typeof a?.name === "string" ? a.name : "")));
                    const result = {
                        zip: names.has(`fast-note-sync-v${clean}.zip`),
                        main: names.has("main.js"),
                        manifest: names.has("manifest.json"),
                        styles: names.has("styles.css"),
                        installable: false,
                    };
                    result.installable = result.zip || (result.main && result.manifest && result.styles);
                    return result;
                } catch (e) {
                    dump("Release asset probe failed:", e);
                }
            }
        }
        return null;
    }

    /**
     * 手动检查插件更新：直接查询发布源，写回新版本标记，并检测发布附件与本地三件套。
     * Manual update check: query the release source, refresh version flags, and inspect assets and local files.
     */
    public async checkPluginUpdate(): Promise<PluginUpdateCheckResult> {
        const current = this.plugin.manifest.version;
        const [latest, files] = await Promise.all([this.resolveLatestPluginTag(), this.inspectInstalledFiles()]);
        const isNew = isVersionNew(current, latest);
        const store = this.plugin.localStorageManager;
        store.setMetadata("pluginVersionIsNew", isNew);
        if (isNew) {
            store.setMetadata("pluginVersionNewName", latest);
        }
        this.plugin.menuManager?.refreshUpgradeBadge();
        const assets = await this.probeReleaseAssets(latest);
        return { current, latest, isNew, assets, files };
    }

    public getPluginReleasesUrl(preferAltered = false): string {
        const source = this.plugin.settings?.updateSource || "altered";
        if (preferAltered || source === "altered" || this.isAlteredPlugin()) {
            return ALTERED_PLUGIN_RELEASES_URL;
        }
        if (source === "github") return UPSTREAM_PLUGIN_RELEASES_URL;
        if (source === "cnb") return CNB_PLUGIN_RELEASES_URL;
        return ALTERED_PLUGIN_RELEASES_URL;
    }

    private stageZipFiles(
        arrayBuffer: ArrayBuffer,
        pluginDir: string,
        installedPluginId: string | undefined,
        signal?: AbortSignal
    ): Array<{ relativePath: string; bytes: Uint8Array }> {
        dump("Loading zip archive...");
        const unzipped = unzipSync(new Uint8Array(arrayBuffer));
        if (signal?.aborted) throw new Error("Upgrade aborted.");

        // 自动检测根目录前缀（寻找 manifest.json 所在位置）
        let rootPrefix = "";
        const fileNames = Object.keys(unzipped);
        const manifestFile = fileNames.find(f => f === "manifest.json" || f.endsWith("/manifest.json"));
        if (manifestFile) {
            rootPrefix = manifestFile.slice(0, manifestFile.length - "manifest.json".length);
            if (rootPrefix) dump(`Detected root prefix in zip: "${rootPrefix}"`);
        }

        const files = Object.entries(unzipped).filter(([name]) => !name.endsWith("/") && name.startsWith(rootPrefix));
        dump(`Zip file contains ${files.length} valid items`);

        const normalizedPluginDir = normalizePath(pluginDir);
        const staged: Array<{ relativePath: string; bytes: Uint8Array }> = [];

        for (const [realFilename, content] of files) {
            if (signal?.aborted) throw new Error("Upgrade aborted.");

            // 剔除前缀获取相对路径
            const relativeFilename = realFilename.substring(rootPrefix.length);
            if (!relativeFilename) continue;

            // Zip Slip 目录穿越安全校验：拒绝反斜杠、前导斜杠、盘符冒号及 ./.. 空段
            if (
                relativeFilename.includes("\\") ||
                relativeFilename.startsWith("/") ||
                relativeFilename.includes(":") ||
                relativeFilename.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
            ) {
                throw new Error(`Zip Slip path traversal attempt blocked: "${relativeFilename}"`);
            }

            const targetPath = `${pluginDir}/${relativeFilename}`;
            const normalizedTargetPath = normalizePath(targetPath);
            if (!normalizedTargetPath.startsWith(normalizedPluginDir + "/")) {
                throw new Error(`Zip Slip path traversal attempt blocked: "${relativeFilename}"`);
            }

            let fileBytes: Uint8Array = content;
            if (relativeFilename === "manifest.json") {
                fileBytes = validateAndNormalizeManifest(content, installedPluginId);
            } else if (relativeFilename === "main.js" && content.byteLength === 0) {
                throw new Error("Downloaded main.js is empty.");
            }
            staged.push({ relativePath: relativeFilename, bytes: fileBytes });
        }

        if (staged.length === 0) {
            throw new Error("Downloaded archive contains no valid plugin files.");
        }
        return staged;
    }

    private async downloadDirectAssets(
        repo: string,
        tag: string,
        installedPluginId: string | undefined,
        onProgress: (status: string) => void,
        signal?: AbortSignal
    ): Promise<Array<{ relativePath: string; bytes: Uint8Array }>> {
        const baseUrl = `https://github.com/${repo}/releases/download/${tag}`;

        if (signal?.aborted) throw new Error("Upgrade aborted.");
        onProgress($("ui.version.downloading_file", { file: "manifest.json" }));
        const manifestRes = await requestUrl({ url: `${baseUrl}/manifest.json`, method: "GET" });
        if (signal?.aborted) throw new Error("Upgrade aborted.");
        if (manifestRes.status !== 200) {
            throw new Error(`Failed to download manifest.json: ${manifestRes.status}`);
        }
        const rawManifestBytes = extractResponseBytes(manifestRes);
        if (!rawManifestBytes) {
            throw new Error("Downloaded manifest.json is empty.");
        }
        const normalizedManifestBytes = validateAndNormalizeManifest(rawManifestBytes, installedPluginId);

        if (signal?.aborted) throw new Error("Upgrade aborted.");
        onProgress($("ui.version.downloading_file", { file: "main.js" }));
        const mainRes = await requestUrl({ url: `${baseUrl}/main.js`, method: "GET" });
        if (signal?.aborted) throw new Error("Upgrade aborted.");
        if (mainRes.status !== 200) {
            throw new Error(`Failed to download main.js: ${mainRes.status}`);
        }
        const mainBytes = extractResponseBytes(mainRes);
        if (!mainBytes || mainBytes.byteLength === 0) {
            throw new Error("Downloaded main.js is empty.");
        }

        const staged: Array<{ relativePath: string; bytes: Uint8Array }> = [
            { relativePath: "manifest.json", bytes: normalizedManifestBytes },
            { relativePath: "main.js", bytes: mainBytes },
        ];

        // styles.css 为可选资产（404 忽略，不中断升级）
        if (signal?.aborted) throw new Error("Upgrade aborted.");
        try {
            const stylesRes = await requestUrl({ url: `${baseUrl}/styles.css`, method: "GET" });
            if (signal?.aborted) throw new Error("Upgrade aborted.");
            if (stylesRes.status === 200) {
                const stylesBytes = extractResponseBytes(stylesRes);
                if (stylesBytes) {
                    staged.push({ relativePath: "styles.css", bytes: stylesBytes });
                }
            }
        } catch (err) {
            if (signal?.aborted) throw new Error("Upgrade aborted.");
            dump(`Optional styles.css download skipped (${baseUrl}/styles.css):`, err);
        }

        return staged;
    }

    public async upgradePlugin(
        onProgress: (status: string) => void,
        signal?: AbortSignal,
        tagOverride?: string,
        preferAltered = false
    ): Promise<void> {
        const plugin = this.plugin;
        onProgress($("ui.version.upgrading_plugin"));
        dump("Starting plugin upgrade process in VersionManager...");

        const latest = (tagOverride ?? (plugin.localStorageManager.getMetadata("pluginVersionNewName") as string) ?? "").trim();
        if (!latest) {
            throw new Error("Latest version information not found.");
        }

        // 限制只允许标准的语义化版本号格式，防范 tag 劫持
        if (!PLUGIN_VERSION_REGEX.test(latest)) {
            throw new Error(`Invalid update version format: "${latest}". Upgrade aborted.`);
        }

        const source = plugin.settings?.updateSource || "altered";
        const tag = latest;

        // 提取版本号部分并去除前导 v/V：v1.20.12-alpha -> 1.20.12 (避免拼出 vv...)
        const cleanVersion = latest.replace(/^v/i, "").split("-")[0];
        const zipFileName = `fast-note-sync-v${cleanVersion}.zip`;
        const altTag = /^v/i.test(tag) ? tag.replace(/^v/i, "") : `v${tag}`;
        const tagsToTry = altTag !== tag ? [tag, altTag] : [tag];

        const useAlteredFirst = preferAltered || source === "altered" || this.isAlteredPlugin();
        const githubReposToTry = useAlteredFirst
            ? [ALTERED_PLUGIN_REPO]
            : source === "github"
                ? [UPSTREAM_PLUGIN_REPO, ALTERED_PLUGIN_REPO]
                : [ALTERED_PLUGIN_REPO];
        const buildZipUrls = (candidateTag: string): string[] => {
            const alteredUrl = `https://github.com/${ALTERED_PLUGIN_REPO}/releases/download/${candidateTag}/${zipFileName}`;
            const upstreamGithubUrl = `https://github.com/${UPSTREAM_PLUGIN_REPO}/releases/download/${candidateTag}/${zipFileName}`;
            const cnbUrl = `https://cnb.cool/${UPSTREAM_PLUGIN_REPO}/-/releases/download/${candidateTag}/${zipFileName}`;
            return useAlteredFirst
                ? [alteredUrl]
                : source === "github"
                    ? [upstreamGithubUrl, alteredUrl]
                    : [cnbUrl, alteredUrl];
        };

        const pluginDir = getPluginDir(plugin);
        const installedPluginId = plugin.manifest?.id;
        dump(`Upgrade info: source=${source}, useAlteredFirst=${useAlteredFirst}, tag=${tag}, zipName=${zipFileName}, dir=${pluginDir}`);

        onProgress($("ui.version.downloading_file", { file: zipFileName }));

        let stagedFiles: Array<{ relativePath: string; bytes: Uint8Array }> | null = null;
        let lastDownloadError: unknown = null;

        for (const candidateTag of tagsToTry) {
            if (signal?.aborted) throw new Error("Upgrade aborted.");

            // 1. 优先尝试下载并校验 .zip 压缩包
            let zipResponse: Awaited<ReturnType<typeof requestUrl>> | null = null;
            for (const candidateUrl of buildZipUrls(candidateTag)) {
                if (signal?.aborted) throw new Error("Upgrade aborted.");
                dump(`Downloading from: ${candidateUrl}`);
                try {
                    // 插件升级涉及跨域下载，必须使用 requestUrl 以规避 CORS 限制
                    const res = await requestUrl({
                        url: candidateUrl,
                        method: "GET",
                    });
                    if (signal?.aborted) throw new Error("Upgrade aborted.");
                    if (res.status === 200) {
                        zipResponse = res;
                        break;
                    }
                    dump(`Download failed with status: ${res.status} (${candidateUrl})`);
                    lastDownloadError = new Error(`Failed to download ${zipFileName}: ${res.status}`);
                } catch (err) {
                    if (signal?.aborted) throw new Error("Upgrade aborted.");
                    dump(`Download request failed (${candidateUrl}):`, err);
                    lastDownloadError = err;
                }
            }

            if (zipResponse) {
                const arrayBuffer = zipResponse.arrayBuffer;
                dump(`Download successful, size: ${arrayBuffer.byteLength} bytes`);
                // Zip Slip / abort / corrupted archive errors must abort immediately rather than silently falling back
                stagedFiles = this.stageZipFiles(arrayBuffer, pluginDir, installedPluginId, signal);
                break;
            }

            // 2. .zip 不可用（如 GitHub Release 仅上传 manifest.json / main.js / styles.css）时，回退直下三件套资产
            for (const repo of githubReposToTry) {
                if (signal?.aborted) throw new Error("Upgrade aborted.");
                try {
                    stagedFiles = await this.downloadDirectAssets(repo, candidateTag, installedPluginId, onProgress, signal);
                    dump(`Direct release assets downloaded cleanly from ${repo}@${candidateTag} (${stagedFiles.length} files)`);
                    break;
                } catch (err) {
                    if (signal?.aborted) throw new Error("Upgrade aborted.");
                    dump(`Direct release asset download failed (${repo}@${candidateTag}):`, err);
                    lastDownloadError = err;
                }
            }

            if (stagedFiles) break;
        }

        if (!stagedFiles) {
            throw lastDownloadError instanceof Error
                ? lastDownloadError
                : new Error(`Failed to download ${zipFileName}`);
        }

        // 所有文件均已在内存中完成安全与完整性校验，再统一落盘
        for (const { relativePath, bytes } of stagedFiles) {
            if (signal?.aborted) throw new Error("Upgrade aborted.");

            const targetPath = `${pluginDir}/${relativePath}`;
            dump(`Writing upgraded plugin file: ${targetPath}`);

            const pathParts = relativePath.split("/");
            if (pathParts.length > 1) {
                let currentPath = pluginDir;
                for (let i = 0; i < pathParts.length - 1; i++) {
                    currentPath += `/${pathParts[i]}`;
                    if (!(await plugin.app.vault.adapter.exists(currentPath))) {
                        dump(`Creating directory: ${currentPath}`);
                        await plugin.app.vault.adapter.mkdir(currentPath);
                    }
                }
            }

            await plugin.app.vault.adapter.writeBinary(targetPath, toExactArrayBuffer(bytes));
        }

        dump("Plugin upgrade completed successfully, starting hot reload...");
        onProgress($("ui.version.reloading_plugin"));

        const app = plugin.app as AppWithInternal;
        const plugins = app.plugins;
        if (!plugins) {
            throw new Error($("ui.version.upgrade_plugin_fail"));
        }

        const id = plugin.manifest.id;

        // 稍微延迟一下，确保 Notice 和状态更新能被识别；支持 AbortSignal 立即清理计时器
        await sleepAbortable(500, signal);

        if (signal?.aborted) throw new Error("Upgrade aborted.");

        // 执行热重载：禁用 -> 重新扫描 -> 启用
        await plugins.disablePlugin(id);
        await plugins.loadManifests();
        await plugins.enablePlugin(id);

        showSyncNotice($("ui.version.upgrade_plugin_success"), 10000, { tone: "success" });
    }

    /**
     * 执行服务端升级核心逻辑 (请求升级、断连 WS、轮询 health 以重连)
     */
    public async upgradeServer(onProgress: (status: string) => void, signal?: AbortSignal): Promise<void> {
        const plugin = this.plugin;
        onProgress($("ui.version.upgrading"));

        // 1. 断开 WebSocket
        plugin.websocket.unRegister();

        // 2. 发起升级请求
        const upgradeRes = await plugin.api.adminUpgradeDetailed("latest");
        if (signal?.aborted) {
            void plugin.websocket.register(); // 尝试恢复连接
            throw new Error("Upgrade aborted.");
        }

        if (!upgradeRes.ok) {
            void plugin.websocket.register(); // 尝试恢复连接
            if (upgradeRes.webGuiOnly) {
                throw new ServerUpgradeWebGUIOnlyError($("ui.version.upgrade_webgui_only"));
            }
            throw new Error(upgradeRes.message || $("ui.version.upgrade_fail"));
        }

        onProgress($("ui.version.waiting_server"));

        // 3. 递归轮询健康检查接口直到服务重启上线
        return new Promise<void>((resolve, reject) => {
            let pollTimeoutId: number | null = null;
            let pollStopped = false;

            const cleanup = () => {
                pollStopped = true;
                if (pollTimeoutId !== null) {
                    window.clearTimeout(pollTimeoutId);
                    pollTimeoutId = null;
                }
                window.clearTimeout(timeoutId);
                if (signal) {
                    signal.removeEventListener("abort", onAbort);
                }
            };

            const onAbort = () => {
                if (pollStopped) return;
                cleanup();
                void plugin.websocket.register();
                reject(new Error("Upgrade aborted."));
            };

            // 超时保护 (2分钟)
            const timeoutId = window.setTimeout(() => {
                if (pollStopped) return;
                cleanup();
                void plugin.websocket.register();
                reject(new Error("Upgrade timeout or failed to detect server restart."));
            }, 120000);

            // 在 AbortSignal 触发时取消
            if (signal) {
                if (signal.aborted) {
                    onAbort();
                    return;
                }
                signal.addEventListener("abort", onAbort, { once: true });
            }

            const scheduleNextPoll = () => {
                if (pollStopped || signal?.aborted) return;
                pollTimeoutId = window.setTimeout(() => {
                    void (async () => {
                        if (pollStopped || signal?.aborted) return;
                        try {
                            const isAlive = await plugin.api.checkHealth(signal);
                            if (pollStopped || signal?.aborted) return;
                            if (isAlive) {
                                cleanup();
                                // 4. 重连并完成
                                void plugin.websocket.register();
                                showSyncNotice($("ui.version.upgrade_success"), 2500, { tone: "success" });
                                resolve();
                            } else {
                                scheduleNextPoll();
                            }
                        } catch {
                            if (pollStopped || signal?.aborted) return;
                            scheduleNextPoll();
                        }
                    })();
                }, 3000);
            };

            scheduleNextPoll();
        });
    }
}
