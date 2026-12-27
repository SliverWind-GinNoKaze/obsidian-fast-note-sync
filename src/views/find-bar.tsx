import * as React from "react";
import { $ } from "../i18n/lang";
import { LucideIcon } from "./note-history/lucide-icon";

interface FindProps {
    label: string;
    query: string;
    position: number;
    count: number;
    change: (value: string) => void;
    move: (step: -1 | 1) => void;
    choose?: () => void;
    children?: React.ReactNode;
    autoFocus?: boolean;
    disabled?: boolean;
}

export function FindBar({ label, query, position, count, change, move, choose, children, autoFocus, disabled }: FindProps) {
    return <div className="fns-log-find">
        <LucideIcon icon="search" size={14} />
        <input type="search" placeholder={label} aria-label={label} autoFocus={autoFocus}
            value={query} onChange={e => change(e.currentTarget.value)}
            onKeyDown={e => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape" && query) {
                    e.stopPropagation();
                    e.preventDefault();
                    change("");
                } else if (e.key === "Enter" || e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    if (!count || disabled) return;
                    if (choose && e.key === "Enter") choose();
                    else move(e.key === "ArrowUp" || (e.key === "Enter" && e.shiftKey) ? -1 : 1);
                }
            }} />
        {query.trim() && <span role="status">{position}/{count}</span>}
        {([-1, 1] as const).map(step => (
            <button key={step} type="button" className="clickable-icon" disabled={!count || disabled}
                aria-label={step < 0 ? $("ui.tools.prev") : $("ui.tools.next")} onClick={() => move(step)}>
                <LucideIcon icon={step < 0 ? "chevron-up" : "chevron-down"} />
            </button>
        ))}
        {children}
    </div>;
}
