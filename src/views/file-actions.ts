import { Menu } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { runSingleFile, singleFileOptions, singleKind } from "../lib/sync/single_file";
import { openAttachmentCheck } from "./attachment-check";

export function addSingleFileActions(menu: Menu, plugin: FastSync, path: string, local: boolean) {
    const {api, apiToken, vault} = plugin.settings;
    const current = () => !plugin.unloaded && plugin.settings.api === api &&
        plugin.settings.apiToken === apiToken && plugin.settings.vault === vault;
    const choices = singleFileOptions(plugin, path, local);
    for (const direction of choices) {
        menu.addItem(item => item.setTitle($(direction === "pull" ? "ui.single.pull" : "ui.single.push"))
            .setIcon(direction === "pull" ? "cloud-download" : "cloud-upload")
            .setDisabled(plugin.isSyncing || !!plugin.syncState.activeSyncContext || plugin.websocket.oneWayPending)
            .onClick(() => runSingleFile(plugin, path, direction, current)));
    }
    return choices.length;
}

export function showFileActions(plugin: FastSync, path: string, anchor: HTMLElement, local: boolean, history?: () => void) {
    const menu = new Menu();
    const attachment = singleKind(plugin, path) === "file";
    const conflict = plugin.configConflictManager?.has(path) || plugin.syncState.conflictedPaths.has(path);
    if (conflict) menu.addItem(item => item.setTitle($("ui.conflict.menu_item")).setIcon("git-merge")
        .onClick(() => plugin.menuManager.openConflictResolverForPath(path)));
    if (attachment) menu.addItem(item => item.setTitle($("ui.recovery.check")).setIcon("file-search")
        .onClick(() => openAttachmentCheck(plugin, path)));
    else if (history) menu.addItem(item => item.setTitle($("ui.log.action_history")).setIcon("history").onClick(history));
    if (!addSingleFileActions(menu, plugin, path, local) && !conflict) {
        menu.addItem(item => item.setTitle($("ui.menu.settings")).setIcon("settings").onClick(() => plugin.activateSettings()));
    }
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({x:rect.left, y:rect.bottom});
}
