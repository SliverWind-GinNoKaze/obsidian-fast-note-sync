import { App, Modal } from "obsidian";
import { $ } from "../../i18n/lang";
import { computeDiffLines } from "../conflict-resolve-modal";

export class HistoryCompare extends Modal {
    constructor(app: App, private path: string, private left: string, private right: string,
        private before: string, private after: string) { super(app); }

    onOpen() {
        this.modalEl.addClass("fns-history-compare");
        this.setTitle($("ui.history.compare") + " · " + this.path);
        const rows = computeDiffLines(this.before, this.after);
        const grid = this.contentEl.createDiv("fns-compare-grid");
        grid.createDiv({cls:"fns-compare-head", text:this.left});
        grid.createDiv({cls:"fns-compare-head", text:this.right});
        if (!rows.length || rows.every(row => row.type === "normal")) {
            grid.createDiv({cls:"fns-compare-info", text:rows.length ? $("ui.history.identical") : $("ui.history.large")});
            grid.createEl("pre",{text:this.before});
            grid.createEl("pre",{text:this.after});
            return;
        }
        const cell = (number?: number, text = "", type = "") => {
            const el = grid.createDiv("fns-compare-cell");
            if (type) el.addClass(type);
            if (number) {
                el.createSpan({text:String(number)});
                el.createSpan({text});
            }
        };
        for (let i = 0; i < rows.length;) {
            const row = rows[i];
            if (row.type === "normal") {
                cell(row.baseLineNumber, row.text);
                cell(row.lineNumber, row.text);
                i++;
                continue;
            }
            const removed: typeof rows = [], added: typeof rows = [];
            while (i < rows.length && rows[i].type !== "normal") {
                const change = rows[i++];
                (change.type === "delete" ? removed : added).push(change);
            }
            for (let n = 0; n < Math.max(removed.length, added.length); n++) {
                cell(removed[n]?.baseLineNumber, removed[n]?.text, removed[n]?.type);
                cell(added[n]?.lineNumber, added[n]?.text, added[n]?.type);
            }
        }
        window.requestAnimationFrame(() => {
            grid.querySelector(".fns-compare-cell.add, .fns-compare-cell.delete")
                ?.scrollIntoView({ block: "center", behavior: "auto" });
        });
    }
}
