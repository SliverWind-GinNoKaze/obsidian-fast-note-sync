import type FastSync from "../../main";
import { dump } from "../utils/helpers";

export type FifoGroup = "note" | "file" | "default";

interface QueuedSlotTask {
    key: string;
    isFifo: boolean;
    fifoGroup: FifoGroup;
    priority: number;
    bulk: boolean;
    order: number;
    resolve: (acquired: boolean) => void;
}

// Only the head of each path may compete for admission. A small number of lanes
// keeps release cost independent of the number of different paths waiting.
class SlotQueue {
    private lanes = new Map<string, QueuedSlotTask[]>();
    private paths = new Map<string, QueuedSlotTask[]>();
    private sequence = 0;
    private bypasses = 0;
    length = 0;

    push(item: Omit<QueuedSlotTask, "order">) {
        const task = { ...item, order: this.sequence++ };
        this.length++;
        const waiting = this.paths.get(task.key);
        if (waiting) {
            waiting.push(task);
            return;
        }
        this.paths.set(task.key, [task]);
        this.enqueueHead(task);
    }

    private enqueueHead(task: QueuedSlotTask) {
        const key = task.priority + "/" + task.bulk;
        const lane = this.lanes.get(key);
        if (lane) lane.push(task);
        else this.lanes.set(key, [task]);
    }

    release(key: string) {
        const waiting = this.paths.get(key);
        if (!waiting) return;
        if (waiting.length) this.enqueueHead(waiting[0]);
        else this.paths.delete(key);
    }

    take(allowBulk: boolean) {
        let oldest: QueuedSlotTask[] | undefined;
        let best: QueuedSlotTask[] | undefined;
        for (const lane of this.lanes.values()) {
            const task = lane[0];
            if (!task || (!allowBulk && task.bulk)) continue;
            if (!oldest || task.order < oldest[0].order) oldest = lane;
            if (!best || task.priority > best[0].priority ||
                (task.priority === best[0].priority && task.order < best[0].order)) best = lane;
        }
        if (!oldest || !best) return;
        const lane = this.bypasses >= 7 ? oldest : best;
        this.bypasses = lane === oldest ? 0 : this.bypasses + 1;
        const task = lane.shift()!;
        this.paths.get(task.key)!.shift();
        this.length--;
        return task;
    }

    drain(acquired: boolean) {
        for (const waiting of this.paths.values()) {
            for (const task of waiting) task.resolve(acquired);
        }
        this.paths.clear();
        this.lanes.clear();
        this.length = this.bypasses = 0;
    }

    // 按 key 条件移除排队任务，并同步清理各 lane，避免残留已取消任务被再次准入。
    // Remove queued tasks by key predicate and keep lanes consistent so cancelled
    // tasks can never be admitted later.
    cancel(predicate: (key: string) => boolean): QueuedSlotTask[] {
        const removed = new Set<QueuedSlotTask>();
        for (const [key, waiting] of Array.from(this.paths)) {
            if (!predicate(key)) continue;
            this.paths.delete(key);
            for (const task of waiting) removed.add(task);
        }
        if (removed.size === 0) return [];
        this.length = Math.max(0, this.length - removed.size);
        for (const [laneKey, lane] of Array.from(this.lanes)) {
            const kept = lane.filter(task => !removed.has(task));
            if (kept.length) this.lanes.set(laneKey, kept);
            else this.lanes.delete(laneKey);
        }
        return Array.from(removed);
    }
}

/**
 * 并发管理器
 * 用于精确控制基于 ACK 的上行同步任务并发
 */
export class ConcurrencyLimiter {
    private plugin: FastSync;
    private queue = new SlotQueue();
    private bulkKeys = new Set<string>();
    private lastInteractiveAt = -Infinity;

    // Restricted tokens do not receive server progress. Avoid flooding the
    // shared socket during edits on a constrained connection, then resume.
    public uploadDelay(bytes: number): number {
        const health = this.plugin.healthManager;
        if (!(health?.cpuLimited || health?.memoryLimited) ||
            performance.now() - this.lastInteractiveAt >= 2000) return 0;
        return Math.min(250, Math.ceil(bytes * 1000 / (4 * 1024 * 1024)));
    }
    private activeKeys: Set<string> = new Set();

    // 针对 FIFO 类型的 ACK（如重命名消息），按分组记录其对应的 Key 顺序
    private fifoQueues: Record<FifoGroup, string[]> = {
        note: [],
        file: [],
        default: [],
    };

    constructor(plugin: FastSync) {
        this.plugin = plugin;
    }

    // Large files share one socket and renderer. Keep two transfers overlapping
    // while leaving headroom for the editor and other plugins.
    private readonly largeDownloadLimit = 2;
    // Wait outside the ordinary pool so queued attachments cannot block edits.
    private downloads = new Map<string, boolean>();
    private waitingDownloads = new Map<string, Array<{ large: boolean; resolve: (ok: boolean) => void }>>();
    private largeDownloads = 0;

    public waitForDownload(key: string, large: boolean): Promise<boolean> {
        return new Promise(resolve => {
            const queue = this.waitingDownloads.get(key) ?? [];
            queue.push({ large, resolve });
            this.waitingDownloads.set(key, queue);
            this.admitDownload(key);
        });
    }

    private admitDownload(key: string) {
        const queue = this.waitingDownloads.get(key);
        if (!queue || this.downloads.has(key)) return;
        const task = queue[0];
        if (task.large && this.largeDownloads >= this.largeDownloadLimit) return;
        queue.shift();
        if (!queue.length) this.waitingDownloads.delete(key);
        this.downloads.set(key, task.large);
        if (task.large) this.largeDownloads++;
        void this.waitForSlot(key, false, task.large ? -20 : -10, "default", true).then(task.resolve);
    }

    private getMaxConcurrent(): number {
        return Math.max(1, Number(this.plugin.settings.maxConcurrentUploads) || 1);
    }

    private drainDisabledState(): void {
        if (this.activeKeys.size === 0 && this.queue.length === 0) {
            return;
        }
        dump(`Concurrency: Control disabled, draining ${this.activeKeys.size} active and ${this.queue.length} queued tasks.`);
        this.activeKeys.clear();
        this.bulkKeys.clear();
        this.fifoQueues.note = [];
        this.fifoQueues.file = [];
        this.fifoQueues.default = [];
        this.queue.drain(true);
    }

    /**
     * 等待并获取一个并发槽位
     * @param key 任务标识（通常是文件路径，或者是生成的随机 ID）
     * @param isFifo 是否是 FIFO 类型的 ACK (ACK 中不带 path)
     * @param priority 优先级（数字越大优先级越高，用于实现先上传后下载等逻辑）
     * @param fifoGroup FIFO 分组，避免笔记与附件重命名 ACK 互相误消费
     * @param bulk True for attachment transfers sharing the bulk slot limit
     * @returns true 表示成功获取槽位，false 表示等待期间被 clear() 取消
     */
    public async waitForSlot(
        key: string,
        isFifo: boolean = false,
        priority: number = 0,
        fifoGroup: FifoGroup = "default",
        bulk = false
    ): Promise<boolean> {
        if (!this.plugin.settings.concurrencyControlEnabled) {
            this.drainDisabledState();
            return true;
        }

        // 重入保护：同一 key 已持有活跃槽位时直接复用，防止 fileModify -> receiveFileUpload 环形死锁
        // Re-entry guard: reuse existing slot if key is already active (prevents circular deadlock)
        if (this.activeKeys.has(key)) {
            if (isFifo && !this.fifoQueues[fifoGroup].includes(key)) {
                this.fifoQueues[fifoGroup].push(key);
            }
            dump(`Concurrency: Reusing active slot for ${key}. Active: ${this.activeKeys.size}`);
            return true;
        }

        if (!bulk && priority >= 20) this.lastInteractiveAt = performance.now();
        const maxConcurrent = this.getMaxConcurrent();
        if (!this.queue.length && this.canAdmit(bulk, maxConcurrent)) {
            this.activeKeys.add(key);
            if (bulk) this.bulkKeys.add(key);
            if (isFifo) this.fifoQueues[fifoGroup].push(key);
            dump(`Concurrency: Slot acquired immediately for ${key} (Priority: ${priority}). Active: ${this.activeKeys.size}`);
            return true;
        }

        return new Promise<boolean>((resolve) => {
            dump(`Concurrency: Queueing task ${key} (Priority: ${priority}). Current active: ${this.activeKeys.size}`);
            this.queue.push({
                key,
                isFifo,
                fifoGroup,
                priority,
                bulk,
                resolve,
            });
            // Keep arrival order for fairness and same-path ordering.
            if (this.canAdmit(bulk, maxConcurrent)) this.processQueue();
        });
    }

    /**
     * 释放指定任务的并发槽位（未传 key 时按 fifoGroup 释放最早的 FIFO 槽位）
     * @param key 任务标识
     * @param fifoGroup FIFO 分组
     */
    public releaseSlot(key?: string, fifoGroup: FifoGroup = "default"): void {
        if (key && this.downloads.has(key)) {
            const large = this.downloads.get(key);
            this.downloads.delete(key);
            if (large) this.largeDownloads--;
            // Finish releasing the ordinary slot before admitting a same-path successor.
            void Promise.resolve().then(() => {
                if (large) {
                    for (const next of this.waitingDownloads.keys()) {
                        if (this.largeDownloads >= this.largeDownloadLimit) break;
                        this.admitDownload(next);
                    }
                }
                this.admitDownload(key);
            });
        }
        if (!this.plugin.settings.concurrencyControlEnabled) {
            this.drainDisabledState();
            return;
        }

        if (!key) {
            this.releaseFifoSlot(fifoGroup);
            return;
        }

        if (this.activeKeys.has(key)) {
            this.activeKeys.delete(key);
            this.bulkKeys.delete(key);
            this.queue.release(key);
            const groups: FifoGroup[] = fifoGroup === "default"
                ? ["default", "note", "file"]
                : [fifoGroup, "default", fifoGroup === "note" ? "file" : "note"];
            for (const group of groups) {
                const fifoIndex = this.fifoQueues[group].indexOf(key);
                if (fifoIndex !== -1) {
                    this.fifoQueues[group].splice(fifoIndex, 1);
                    break;
                }
            }

            dump(`Concurrency: Slot released for ${key}. Remaining active: ${this.activeKeys.size}`);
            this.processQueue();
        }
    }

    /**
     * 针对没有带 path 的 ACK，释放指定分组中最早的一个 FIFO 槽位
     */
    public releaseFifoSlot(fifoGroup: FifoGroup = "default"): void {
        if (!this.plugin.settings.concurrencyControlEnabled) {
            this.drainDisabledState();
            return;
        }

        let key = this.fifoQueues[fifoGroup].shift();
        if (!key && fifoGroup !== "default") {
            key = this.fifoQueues.default.shift();
        }
        if (key) {
            this.activeKeys.delete(key);
            this.bulkKeys.delete(key);
            this.queue.release(key);
            dump(`Concurrency: FIFO slot released for ${key} (group: ${fifoGroup}). Remaining active: ${this.activeKeys.size}`);
            this.processQueue();
        }
    }

    /**
     * 处理等待队列
     */
    private canAdmit(bulk: boolean, limit: number) {
        // Keep one slot for short operations on larger pools. Never shrink 1–3 slot pools.
        // Do not build a long server-side backlog ahead of interactive traffic.
        const health = this.plugin.healthManager;
        const bulkLimit = Math.min(limit - 1, health?.cpuLimited ? 5 : health?.memoryLimited ? 10 : limit);
        return this.activeKeys.size < limit && (!bulk || limit < 4 || this.bulkKeys.size < bulkLimit);
    }

    private processQueue(): void {
        const maxConcurrent = this.getMaxConcurrent();
        const activeCount = this.activeKeys.size;
        const queueCount = this.queue.length;
        if (queueCount > 0) {
            dump(`Concurrency: Processing queue. Active: ${activeCount}, Queued: ${queueCount}`);
        }
        while (this.activeKeys.size < maxConcurrent && this.queue.length > 0) {
            const next = this.queue.take(this.canAdmit(true, maxConcurrent));
            if (!next) break;
            this.activeKeys.add(next.key);
            if (next.bulk) this.bulkKeys.add(next.key);
            if (next.isFifo && !this.fifoQueues[next.fifoGroup].includes(next.key)) {
                this.fifoQueues[next.fifoGroup].push(next.key);
            }
            dump(`Concurrency: Slot acquired from queue for ${next.key}. Active: ${this.activeKeys.size}`);
            next.resolve(true);
        }
    }

    /**
     * 取消轮次拥有的槽位、排队任务与下载簿记，保留传入的 live 任务。
     * Cancel round-owned slots, queued waiters and download bookkeeping while
     * keeping the listed live keys (active/queued uploads or config writes).
     */
    public releaseRound(preserveKeys: Iterable<string> = []): void {
        const preserve = new Set(preserveKeys);
        // 未获准的大文件下载请求不在普通队列里，需单独结算并清掉等待者。
        // Large downloads waiting for the large-download quota live outside the slot queue.
        for (const [key, waiting] of Array.from(this.waitingDownloads)) {
            if (preserve.has(key)) continue;
            this.waitingDownloads.delete(key);
            for (const task of waiting) {
                try { task.resolve(false); } catch { /* ignore */ }
            }
        }
        // 先移除未保留的排队任务，再释放活跃槽位，防止取消的轮次任务被重新准入。
        // Remove cancelled queued tasks before releasing active slots so they cannot be re-admitted.
        const removedTasks = this.queue.cancel(key => !preserve.has(key));
        const cancelledDownloadKeys = new Set<string>();
        for (const task of removedTasks) {
            cancelledDownloadKeys.add(task.key);
            try { task.resolve(false); } catch { /* ignore */ }
        }
        // 排队中被取消的下载已由 admitDownload 写入 downloads/largeDownloads，需回滚。
        // Cancelled queued downloads were already recorded by admitDownload and must be rolled back.
        for (const key of cancelledDownloadKeys) {
            if (preserve.has(key) || !this.downloads.has(key)) continue;
            const large = this.downloads.get(key);
            this.downloads.delete(key);
            if (large) this.largeDownloads = Math.max(0, this.largeDownloads - 1);
            const waiting = this.waitingDownloads.get(key);
            if (waiting) {
                this.waitingDownloads.delete(key);
                for (const task of waiting) {
                    try { task.resolve(false); } catch { /* ignore */ }
                }
            }
        }
        // 释放活跃槽位（releaseSlot 同时清理该 key 的下载簿记并放行后继者）。
        // Release active slots; releaseSlot also clears matching download bookkeeping.
        for (const key of Array.from(this.activeKeys)) {
            if (preserve.has(key)) continue;
            this.releaseSlot(key);
        }
        // 清理失去归属的下载簿记残留，避免后续同路径下载被 downloads.has 永久拦截。
        // Sweep orphaned download bookkeeping so retries on the same path are not blocked.
        for (const [key, large] of Array.from(this.downloads)) {
            if (preserve.has(key) || this.activeKeys.has(key)) continue;
            this.downloads.delete(key);
            if (large) this.largeDownloads = Math.max(0, this.largeDownloads - 1);
        }
        for (const key of Array.from(this.waitingDownloads.keys())) this.admitDownload(key);
        this.processQueue();
    }

    /**
     * 清空所有并发状态（通常用于断网、取消或重连）
     * 取消所有排队中的等待者（resolve(false)），绝不将已取消的 key 重新加入 activeKeys 或 fifoQueues
     */
    public clear(): void {
        for (const tasks of this.waitingDownloads.values()) for (const task of tasks) task.resolve(false);
        this.waitingDownloads.clear();
        this.downloads.clear();
        this.largeDownloads = 0;
        dump(`Concurrency: Clearing all ${this.activeKeys.size} active tasks and ${this.queue.length} queued tasks.`);
        this.activeKeys.clear();
        this.bulkKeys.clear();
        this.fifoQueues.note = [];
        this.fifoQueues.file = [];
        this.fifoQueues.default = [];
        this.queue.drain(false);
    }
}
