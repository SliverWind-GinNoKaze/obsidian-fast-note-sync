import { safeStringify } from "./helpers";

function formatLogTimestamp(date: Date): string {
    const pad = (n: number, len = 2) => String(n).padStart(len, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

function redactSensitiveText(text: string): string {
    return text
        .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer <REDACTED>")
        .replace(/("?(?:apiToken|token|authorization|password)"?\s*[:=]\s*"?)([^",\s&}]+)/gi, "$1<REDACTED>");
}

export class DebugLogManager {
    private static instance: DebugLogManager;
    private logs: string[] = [];
    private readonly MAX_LOGS = 1000;
    private listeners: Set<(logs: string[]) => void> = new Set();

    private constructor() {}

    public static getInstance(): DebugLogManager {
        if (!DebugLogManager.instance) {
            DebugLogManager.instance = new DebugLogManager();
        }
        return DebugLogManager.instance;
    }

    public addLog(...message: unknown[]) {
        const timestamp = formatLogTimestamp(new Date());
        const msg = redactSensitiveText(message.map(m => safeStringify(m)).join(' '));
        
        this.logs.push(`[${timestamp}] ${msg}`);
        if (this.logs.length > this.MAX_LOGS) {
            this.logs.shift();
        }
        this.notify();
    }

    public getLogs(): string[] {
        return [...this.logs];
    }

    public getErrorLogs(): string[] {
        return this.logs.filter(l => l.includes("[ERROR]"));
    }

    public clearLogs() {
        this.logs = [];
        this.notify();
    }

    public subscribe(listener: (logs: string[]) => void) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private notify() {
        this.listeners.forEach(l => l(this.getLogs()));
    }
}
