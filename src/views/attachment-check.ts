import { getLanguage, Modal, normalizePath, setIcon } from "obsidian";
import { $ } from "../i18n/lang";
import type FastSync from "../main";
import { checkCanonicalAttachment } from "../lib/sync/operator_file";
import { computeRevisionAsync, hydrateResourceHeads, isLiveRevision, sha256HexAsync, supportsResourceHeads } from "../lib/sync/vnext_protocol";
import { formatFileSize, getPluginDir, hashContent, isLargeBinarySyncRisk, MAX_IN_MEMORY_FILE_SYNC_BYTES, showSyncNotice } from "../lib/utils/helpers";

const tr = (zh: string, en: string) => getLanguage().startsWith("zh") ? zh : en;
interface Version { size: number; mtime: number; digest?: string }
interface Comparison { local?: Version; remote?: Version; same?: boolean; issue?: string; revision?: boolean }

class CheckIssue extends Error {}

// Inspection never borrows the upload path. In particular an interrupted download
// may be inspected without releasing its repair hold or changing the baseline.
export async function compareAttachment(plugin: FastSync, path: string, signal: AbortSignal): Promise<Comparison> {
    const result: Comparison = {};
    const { api, vault, apiToken } = plugin.settings;
    const server = plugin.runApi;
    const current = () => {
        if (signal.aborted || plugin.unloaded || plugin.settings.api !== api || plugin.runApi !== server ||
            plugin.settings.vault !== vault || plugin.settings.apiToken !== apiToken) {
            throw new CheckIssue(tr("连接或仓库已切换，请重新核对。", "Connection or vault changed. Check again."));
        }
    };
    const changed = tr("核对期间文件发生变化，请重新核对。", "The file changed during inspection. Check again.");
    const missing = tr("远端未找到此附件，请检查路径和回收站。", "No current attachment at this path. Check the path and recycle bin.");
    const unreadable = tr("无法获取远端版本，请检查连接和附件读取权限。", "Cannot read the remote version. Check the connection and file read access.");
    let failure = unreadable;
    try {
        current();
        if (!path || path !== normalizePath(path) || path.includes("\\") || /^[a-z]:/i.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) {
            throw new CheckIssue(tr("附件路径无效。", "Invalid attachment path."));
        }
        const { adapter } = plugin.app.vault;
        const localError = tr("无法读取本地附件，请检查文件权限。", "Cannot read the local attachment. Check file permissions.");
        const local = await adapter.stat(path).catch(() => { throw new CheckIssue(localError); });
        current();
        if (local?.type === "file") result.local = { size: local.size, mtime: local.mtime };

        let hashLocal = sha256HexAsync;
        let legacyHash: string | undefined;
        if (supportsResourceHeads(plugin)) {
            const head = (await hydrateResourceHeads(plugin, "file", [path])).get(path);
            current();
            if (!head || head.path !== path) throw new CheckIssue(unreadable);
            if (head.deleted || head.revision === "absent") throw new CheckIssue(missing);
            if (!head.exists || !isLiveRevision(head.revision) || !head.lastTime) throw new CheckIssue(unreadable);
            // The server omits zero-valued fields. Both fingerprints must use the
            // same remote timestamp prefix, even when local mtime differs.
            const { lastTime, mtime = 0, size = 0 } = head;
            result.revision = true;
            result.remote = { size, mtime, digest: head.revision.slice("sha256:".length) };
            hashLocal = async bytes => (await computeRevisionAsync(lastTime, mtime, bytes)).slice("sha256:".length);
        } else {
            // Legacy /file/info also returns tombstones. Verify the live list first.
            const verdict = await checkCanonicalAttachment(plugin, path);
            current();
            if (verdict !== "keep") throw new CheckIssue(verdict === "delete" ? missing : unreadable);
            const info = await plugin.api.getFileInfo(path, signal);
            current();
            if (!info || info.path !== path || info.isRecycle || info.action === "delete") throw new CheckIssue(missing);
            legacyHash = info.contentHash;
            result.remote = { size: info.size, mtime: info.mtime };
        }

        if (!result.local) throw new CheckIssue(tr("本地没有此附件，无法比对内容。", "Local attachment missing. There is no local content to compare."));
        const size = Math.max(result.local.size, result.remote.size);
        if (!Number.isSafeInteger(size) || size < 0) throw new CheckIssue(unreadable);
        if (size > MAX_IN_MEMORY_FILE_SYNC_BYTES || isLargeBinarySyncRisk(size, plugin)) {
            throw new CheckIssue(tr("附件超出读取上限，仅显示文件信息。", "Attachment exceeds the read limit. Only metadata is shown."));
        }
        failure = localError;
        const bytes = await adapter.readBinary(path);
        current();
        if (bytes.byteLength !== result.local.size) throw new CheckIssue(changed);
        result.local.digest = await hashLocal(bytes);
        current();
        if (!result.remote.digest) {
            failure = unreadable;
            const remote = await plugin.api.readAttachmentForBackup(path);
            current();
            if (remote.byteLength !== result.remote.size) throw new CheckIssue(changed);
            const latest = await plugin.api.getFileInfo(path, signal);
            current();
            if (!latest || latest.path !== path || latest.isRecycle || latest.action === "delete" ||
                latest.size !== result.remote.size || latest.mtime !== result.remote.mtime || latest.contentHash !== legacyHash) {
                throw new CheckIssue(changed);
            }
            result.remote.digest = await sha256HexAsync(remote);
            current();
        }
        failure = localError;
        const after = await adapter.stat(path);
        current();
        if (!after || after.type !== "file" || after.mtime !== result.local.mtime || after.size !== result.local.size) throw new CheckIssue(changed);
        if (result.local.digest === result.remote.digest && result.local.size !== result.remote.size) {
            throw new CheckIssue(tr("内容指纹一致，但远端大小记录有误。请重新核对。", "Fingerprints match but the remote size is inconsistent. Check again."));
        }
        result.same = result.local.digest === result.remote.digest;
    } catch (error) {
        result.issue = error instanceof CheckIssue ? error.message : failure;
    }
    return result;
}

// Historical .bin filenames identify paths only by a short rolling hash. They
// are useful for manual review, never sufficient to select a restore target.
export async function attachmentBackups(plugin: FastSync, path: string) {
    const { adapter } = plugin.app.vault;
    const dir = getPluginDir(plugin) + "/conflict-archive";
    if (!await adapter.exists(dir)) return [];
    const prefix = dir + "/" + hashContent(path) + "-";
    const entries = [];
    for (const file of (await adapter.list(dir)).files) {
        if (!file.startsWith(prefix)) continue;
        const match = /^(\d+)-(local|remote)\.bin$/.exec(file.slice(prefix.length));
        if (!match) continue;
        const time = Number(match[1]);
        if (Number.isFinite(new Date(time).getTime())) entries.push({ file, time, local: match[2] === "local" });
    }
    return entries.sort((a, b) => b.time - a.time);
}

async function showBackups(root: HTMLElement, plugin: FastSync, path: string, signal: AbortSignal) {
    try {
        const files = await attachmentBackups(plugin, path);
        if (signal.aborted || plugin.unloaded) return;
        if (!files.length) {
            root.createEl("small", { text: tr("本机未找到匹配的冲突备份。", "No matching conflict backups on this device.") });
            return;
        }
        root.createEl("strong", { text: tr("本机冲突备份", "Conflict backups on this device") });
        root.createEl("small", { text: tr("按路径哈希筛选，可能包含其他文件的备份。请复制路径后自行核实。", "These paths may match other files with the same hash. Copy the path to inspect a backup.") });
        for (const { file, time, local } of files) {
            const item = root.createDiv("fns-check-backup");
            const row = item.createDiv();
            row.createDiv({ text: $(local ? "ui.compare.local" : "ui.compare.remote") + " · " + new Date(time).toLocaleString() });
            row.createEl("code", { text: file });
            const copy = item.createEl("button", { type: "button", attr: { "aria-label": $("ui.history.copy") + " · " + file } });
            setIcon(copy, "copy");
            copy.onclick = async () => {
                try {
                    await navigator.clipboard.writeText(file);
                    showSyncNotice($("ui.log.path_copied"), 2500, { tone: "success" });
                } catch {
                    showSyncNotice(tr("复制失败，请手动选择路径。", "Copy failed. Select the path manually."), 2500, { tone: "warning" });
                }
            };
        }
    } catch {
        if (!signal.aborted) root.createEl("small", { text: tr("无法读取本机冲突备份目录。", "Cannot read the local conflict backup folder.") });
    }
}

export function openAttachmentCheck(plugin: FastSync, path: string) {
    const modal = new Modal(plugin.app);
    const controller = new AbortController();
    modal.onClose = () => controller.abort();
    modal.setTitle($("ui.recovery.verify"));
    const root = modal.contentEl;
    root.addClass("fns-attachment-check");
    root.createDiv({ text: path, cls: "fns-check-path" });
    const status = root.createDiv({ attr: { role: "status" }, text: $("ui.recovery.busy") });
    const versions = root.createDiv("fns-check-versions");
    root.createEl("small", { text: tr("附件没有历史版本。此次核对只读取两端的当前内容，不会修改文件或同步基准。", "Attachments have no version history. This check reads both current versions without changing files or the sync baseline.") });
    void showBackups(root.createDiv(), plugin, path, controller.signal);
    root.createEl("button", { text: $("ui.history.back"), type: "button" }).onclick = () => modal.close();
    modal.open();
    void compareAttachment(plugin, path, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        status.empty();
        setIcon(status.createSpan(), result.issue ? "triangle-alert" : result.same ? "check-circle" : "file-diff");
        status.createSpan({ text: result.issue || (result.same ? tr("两端内容一致", "Contents match") : tr("两端内容不同", "Contents differ")) });
        for (const [label, version] of [[$("ui.compare.local"), result.local], [$("ui.compare.remote"), result.remote]] as const) {
            if (!version) continue;
            const card = versions.createDiv();
            card.createEl("strong", { text: label + " · " + formatFileSize(version.size) });
            card.createDiv({ text: $("ui.compare.modified", { time: version.mtime ? new Date(version.mtime).toLocaleString() : $("ui.compare.unknown") }) });
            if (version.digest) {
                card.createDiv({ text: result.revision ? tr("版本指纹 (SHA-256)", "Revision (SHA-256)") : "SHA-256" });
                card.createEl("code", { text: version.digest });
            }
        }
    });
}
