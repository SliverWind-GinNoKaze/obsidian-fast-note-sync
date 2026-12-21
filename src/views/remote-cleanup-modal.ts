import { Modal, Setting, getLanguage } from "obsidian";
import type FastSync from "../main";
import { RemoteCleanup, type Candidate } from "../lib/sync/remote_cleanup";
import { formatFileSize, showSyncNotice } from "../lib/utils/helpers";
import { ConfirmModal } from "./confirm-modal";

const tr = (zh: string, en: string) => getLanguage().startsWith("zh") ? zh : en;
export const cleanupLabel = () => tr("核对并清理远端", "Review remote files");

export class RemoteCleanupModal extends Modal {
  private closed = false;
  private plan: RemoteCleanup;
  constructor(plugin: FastSync, private refresh: () => void) {
    super(plugin.app);
    this.plan = new RemoteCleanup(plugin, () => !this.closed);
  }

  onOpen() {
    this.setTitle(cleanupLabel() + " · " + this.plan.vault);
    this.contentEl.setText(tr("正在比对文件路径…", "Comparing paths…"));
    void this.plan.scan().then(items => {
      if (!this.closed) this.render(items);
    }).catch(() => this.contentEl.setText(tr("无法核对清单。请确认连接和写入权限，等待同步结束后重试。", "Check connection and write access, then retry after sync finishes.")));
  }

  private render(items: Candidate[]) {
    const root = this.contentEl;
    root.empty();
    root.createEl("p", {text: tr("数量差不等于可删除数。仅列出本机缺失或已排除的远端文件，跳过云预览附件和受保护项。其他设备的新文件也可能在此，请逐项核对。", "Counts may differ. Only missing or excluded paths are listed. Cloud previews and protected items are skipped. Check for new files from other devices.")});
    if (!items.length) {
      root.createEl("p", {text: tr("没有可清理的文件。", "No eligible files.")});
      return;
    }
    const selected = new Set<Candidate>();
    const summary = root.createDiv({attr: {"aria-live":"polite"}});
    const search = root.createEl("input", {type:"search", cls:"fns-cleanup-search", attr:{
      placeholder:tr("筛选路径","Filter paths"), "aria-label":tr("筛选路径","Filter paths")
    }});
    const toggle = root.createEl("label");
    const all = toggle.createEl("input", {type:"checkbox"});
    toggle.createSpan({text:tr("勾选当前筛选结果","Select filtered items")});
    const rows = new Map<Candidate, HTMLInputElement>();
    const list = root.createDiv({cls:"fns-cleanup-list"});
    const controls = new Setting(root);
    const remove = controls.controlEl.createEl("button", {cls:"mod-warning", text:tr("删除所选远端文件…","Delete selected remote files…")});
    const update = () => {
      summary.setText(tr("已选 ", "Selected ") + selected.size + " / " + items.length);
      remove.disabled = !selected.size;
      let visible = 0, checked = 0;
      for (const input of rows.values()) {
        if (input.parentElement?.hidden) continue;
        visible++;
        if (input.checked) checked++;
      }
      all.disabled = !visible;
      all.checked = !!visible && checked === visible;
      all.indeterminate = checked > 0 && checked < visible;
    };
    for (const item of items) {
      const label = list.createEl("label");
      const input = label.createEl("input", {type:"checkbox"});
      const title = label.createSpan({text:item.path});
      title.createEl("small", {text:(item.excluded ? tr("本机已排除","Excluded locally") : tr("本机不存在","Missing locally")) + " · " + formatFileSize(item.size ?? 0)});
      rows.set(item, input);
      input.onchange = () => {
        if (input.checked) selected.add(item);
        else selected.delete(item);
        update();
      };
    }
    search.oninput = () => {
      const query = search.value.trim().toLowerCase();
      for (const [item, input] of rows) {
        if (input.parentElement) input.parentElement.hidden = !item.path.toLowerCase().includes(query);
      }
      update();
    };
    all.onchange = () => {
      for (const [item, input] of rows) {
        if (input.parentElement?.hidden) continue;
        input.checked = all.checked;
        if (input.checked) selected.add(item);
        else selected.delete(item);
      }
      update();
    };
    update();
    remove.onclick = () => {
      const chosen = [...selected];
      const confirm = new ConfirmModal(this.app, tr("确认删除远端文件","Confirm remote deletion"),
        this.plan.vault + " · " + chosen.length + tr(" 项。删除会影响其他同步设备，无法在此撤销。"," items. Deletion affects other devices and cannot be undone here."),
        () => { if (!this.closed) void this.apply(chosen); }, tr("确认删除","Delete"));
      confirm.renderOptions = parent => {
        const review = parent.createDiv({cls:"fns-cleanup-list"});
        for (const item of chosen) review.createDiv({text:item.path});
      };
      confirm.open();
      Array.from(confirm.contentEl.querySelectorAll("button")).pop()?.focus();
    };
  }

  private async apply(chosen: Candidate[]) {
    this.contentEl.setText(tr("正在复核并删除…关闭窗口可停止后续操作。","Rechecking and deleting… Close to stop further requests."));
    const result = await this.plan.remove(chosen);
    this.refresh();
    const message = tr("已删除 ", "Deleted ") + result.deleted + tr(" 项，跳过或未完成 ", ", skipped or incomplete ") + (chosen.length - result.deleted);
    if (!this.closed) this.contentEl.setText(message);
    showSyncNotice(message, 6000, {tone:result.deleted === chosen.length ? "success" : "warning"});
  }

  onClose() {
    this.closed = true;
    this.contentEl.empty();
  }
}
