import { Root, createRoot } from "react-dom/client";
import { Modal, App, setIcon } from "obsidian";
import * as React from "react";

import { HistoryPicker } from "./history-picker";
import { HistoryView } from "./history-view";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";


export class NoteHistoryModal extends Modal {
    private root: Root | null = null;

    constructor(app: App, private plugin: FastSync, private filePath = "", private initialFolder?: string) {
        super(app);
    }

    onOpen() {
        this.openWithKind("note");
    }

    onClose() {
        if (this.root) {
            this.root.unmount();
            this.root = null;
        }
        this.contentEl.empty();
    }

    protected openWithKind(kind: "note" | "setting") {
        const { contentEl, titleEl } = this;
        this.containerEl.addClass("note-history-modal");

        titleEl.empty();
        titleEl.removeClass("has-file-title");
        const iconSpan = titleEl.createSpan({ cls: "title-prefix" });
        setIcon(iconSpan, "history");
        const title = !this.filePath ? $("ui.history.files") : kind === "setting" ? $("ui.history.setting_title") : $("ui.history.title");
        iconSpan.createSpan({ text: this.filePath ? ` ${title}：` : title });
        titleEl.createSpan({ text: this.filePath, cls: "title-path" });
        if (this.filePath) {
            // 移动端标题只留图标与文件名 / Mobile title keeps only the icon and file name
            titleEl.addClass("has-file-title");
            const fileName = this.filePath.split(/[\\/]/).pop() || this.filePath;
            titleEl.createSpan({ text: fileName, cls: "title-path title-file-mobile", attr: { title: this.filePath } });
        }

        if (this.root) {
            this.root.unmount();
            this.root = null;
        }
        this.root = createRoot(contentEl);
        this.root.render(
            this.filePath ? <HistoryView plugin={this.plugin} filePath={this.filePath} kind={kind} /> : <HistoryPicker plugin={this.plugin} initialFolder={this.initialFolder} />
        );
    }
}

export class SettingHistoryModal extends NoteHistoryModal {
    onOpen() {
        this.openWithKind("setting");
    }
}
