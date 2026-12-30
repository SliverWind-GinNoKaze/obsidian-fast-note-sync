import { dump } from "../utils/helpers";

export interface LockOptions {
    maxRetries?: number;
    retryInterval?: number;
}

export class LockManager {
    private queues: Map<string, Promise<void>> = new Map();

    constructor() {
        dump("LockManager: Using per-key FIFO Promise mutex chain");
    }

    // 在第一次 await 之前同时排队。后续目标写入不能抢在仍等待源路径的移动之前。
    // Reserve both queues synchronously so a later target write cannot overtake a blocked move.
    async withRenameLocks(source: string, target: string, task: () => Promise<void>): Promise<void> {
        const previous = Promise.all([this.queues.get(source), this.queues.get(target)]);
        let release!: () => void;
        const tail = new Promise<void>(resolve => { release = resolve; });
        this.queues.set(source, tail);
        this.queues.set(target, tail);
        try {
            await previous;
            await task();
        } finally {
            release();
            if (this.queues.get(source) === tail) this.queues.delete(source);
            if (this.queues.get(target) === tail) this.queues.delete(target);
        }
    }

    /**
     * 带锁执行任务：同一 key 的并发任务按到达顺序串行化执行，不忙轮询、不静默丢弃
     * Execute task under per-key FIFO Promise mutex chain without busy-polling or silent drops.
     * @param key 标识（如文件路径）
     * @param task 任务函数
     * @param _options 保留签名兼容性的配置参数
     */
    public async withLock<T>(
        key: string,
        task: () => Promise<T> | T,
        _options: LockOptions = {}
    ): Promise<T | null> {
        const prev = this.queues.get(key) ?? Promise.resolve();
        let releaseLock!: () => void;
        const current = new Promise<void>((resolve) => {
            releaseLock = resolve;
        });
        const tail = prev.then(() => current);
        this.queues.set(key, tail);

        await prev;
        try {
            return await task();
        } finally {
            releaseLock();
            if (this.queues.get(key) === tail) {
                this.queues.delete(key);
            }
        }
    }
}
