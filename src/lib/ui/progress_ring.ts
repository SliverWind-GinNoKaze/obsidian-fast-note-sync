// Shared ring, including the clipped sheen and center pulse. / 共用圆环、高光和中心脉冲。
export function createProgressRing(parent: HTMLElement): HTMLElement {
    const ring = parent.createDiv("fast-note-sync-progress-bar");
    const attr = { "aria-hidden": "true" };
    ring.createSpan({ cls: "fns-progress-ring", attr });
    ring.createSpan({ cls: "fns-progress-ring-sheen-clip", attr }).createSpan("fns-progress-ring-sheen");
    ring.createSpan({ cls: "fns-progress-ring-dot", attr });
    return ring;
}
