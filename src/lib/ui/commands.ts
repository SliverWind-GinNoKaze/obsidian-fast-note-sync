import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { DebugLogModal } from "../../views/debug-log-modal";
import { NoteHistoryModal } from "../../views/note-history/history-modal";
import { ShareModal } from "../../views/share-modal";
import { SyncGuide } from "../../views/sync-guide";
import { cancelSync } from "../sync/operator";
import { SyncLogManager } from "../sync/sync_log_manager";
import { showSyncNotice } from "../utils/helpers";
import { FLOATING_ACTIONS, runFloatingAction } from "./floating_actions";

// Keep command IDs stable independently of the labels and floating button preferences.
const actionCommands = [
  ["pull-incremental", "pullDelta"],
  ["pull-full", "pullFull"],
  ["push-incremental", "pushDelta"],
  ["push-full", "pushFull"],
  ["view-sync-failures", "viewFailures"],
  ["open-conflicts", "conflicts"],
  ["open-sync-settings", "syncSettings"],
  ["open-stored-clients", "wsClients"],
  ["manage-shares", "shareManage"],
  ["test-connection", "testConnection"],
] as const;

export function registerPaletteCommands(plugin: FastSync): void {
  const busy = () => plugin.isSyncing || !!plugin.syncState.activeSyncContext || plugin.websocket.oneWayPending;

  for (const [id, actionId] of actionCommands) {
    // An unknown floating action falls back to starting sync. Never expose that fallback.
    const action = FLOATING_ACTIONS.find(item => item.id === actionId);
    if (!action) continue;
    const push = actionId === "pushDelta" || actionId === "pushFull";
    const oneWay = push || actionId === "pullDelta" || actionId === "pullFull";
    plugin.addCommand({
      id,
      name: actionId === "syncSettings" ? $("ui.command.sync_settings") : $(action.labelKey),
      icon: action.icon,
      checkCallback: checking => {
        if (oneWay && (busy() || !plugin.settings.syncEnabled || (push && plugin.settings.readonlySyncEnabled))) return false;
        // Single-direction actions still go through MenuManager.oneWay's confirmation.
        if (!checking) void runFloatingAction(plugin, action.id);
        return true;
      },
    });
  }

  for (const [id, label, icon, NoteModal] of [
    ["open-note-history", "ui.command.history", "history", NoteHistoryModal],
    ["share-note", "ui.command.share", "share-2", ShareModal],
  ] as const) {
    plugin.addCommand({
      id, name: $(label), icon,
      checkCallback: checking => {
        const file = plugin.app.workspace.getActiveFile();
        if (file?.extension !== "md") return false;
        if (!checking) new NoteModal(plugin.app, plugin, file.path).open();
        return true;
      },
    });
  }

  plugin.addCommand({
    id: "stop-sync",
    name: $("ui.tools.stop"),
    icon: "square",
    checkCallback: checking => {
      if (!busy()) return false;
      if (!checking) cancelSync(plugin);
      return true;
    },
  });

  plugin.addCommand({
    id: "pause-sync",
    name: $("ui.command.pause"),
    icon: "pause",
    checkCallback: checking => {
      if (!plugin.websocket.isRegister) return false;
      if (!checking) {
        cancelSync(plugin);
        plugin.websocket.pause();
        showSyncNotice($("ui.menu.disable_sync_desc"), 2500, { tone: "info" });
      }
      return true;
    },
  });

  plugin.addCommand({
    id: "resume-sync",
    name: $("ui.command.resume"),
    icon: "play",
    checkCallback: checking => {
      if (plugin.websocket.isRegister || busy()) return false;
      if (!checking) {
        void plugin.websocket.resume();
        showSyncNotice($("ui.menu.enable_sync_desc"), 2500, { tone: "info" });
      }
      return true;
    },
  });

  plugin.addCommand({
    id: "open-sync-log-file",
    name: $("ui.command.log_file"),
    icon: "file-text",
    callback: () => {
      const logs = SyncLogManager.getInstance();
      new DebugLogModal(plugin.app, {
        path: logs.filePath(plugin),
        read: () => logs.readLogFile(plugin),
      }).open();
    },
  });

  plugin.addCommand({
    id: "open-sync-guide",
    name: $("ui.command.setup"),
    icon: "book-open",
    callback: () => new SyncGuide(plugin).open(),
  });

  plugin.addCommand({
    id: "toggle-shared-notes-filter",
    name: $("ui.command.shared_filter"),
    icon: "list-filter",
    checkCallback: checking => {
      const [explorer] = plugin.app.workspace.getLeavesOfType("file-explorer");
      if (!explorer || !plugin.shareIndicatorManager) return false;
      if (!checking) {
        plugin.shareIndicatorManager.toggleFilter();
        void plugin.app.workspace.revealLeaf(explorer);
      }
      return true;
    },
  });
}
