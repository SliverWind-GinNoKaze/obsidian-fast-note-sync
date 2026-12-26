import type { NoteHistoryDetail as NoteHistoryDetailData } from "../api/http_api_service";

// Note snapshots precede the change; setting snapshots already contain the restored version.
// 笔记快照为变更前正文，配置快照已是目标版本。
export function historyText(detail: NoteHistoryDetailData, kind: "note" | "setting", side: "before" | "after"): string {
    const { content, diffs } = detail;
    if (typeof content !== "string") throw new Error("Invalid history content");
    const snapshotSide = kind === "note" ? "before" : "after";
    if (side === snapshotSide || diffs == null) return content;
    if (!Array.isArray(diffs)) throw new Error("Invalid history diffs");
    if (!diffs.length) return content;
    const omit = side === "after" ? -1 : 1;
    return diffs.map(diff => {
        if (![-1, 0, 1].includes(diff.Type) || typeof diff.Text !== "string") throw new Error("Invalid history diff");
        return diff.Type === omit ? "" : diff.Text;
    }).join("");
}
