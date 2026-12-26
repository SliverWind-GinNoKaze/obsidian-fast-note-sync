import type FastSync from "../../main";
import { HttpApiService } from "../api/http_api_service";
import { historyText } from "./history_text";

// A path alone cannot identify the device behind an older conflict.
export async function verifiedConflictOrigin(plugin: FastSync, path: string, kind: "note" | "setting",
  content: string, mtime: number, signal: AbortSignal): Promise<string | undefined> {
  if (!(mtime > 0) || !plugin.settings?.apiToken) return;
  const { api, vault, apiToken } = plugin.settings;
  const runApi = plugin.runApi;
  const valid = () => !signal.aborted && !plugin.unloaded && plugin.runApi === runApi &&
    plugin.settings.api === api && plugin.settings.apiToken === apiToken && plugin.settings.vault === vault;
  if (!valid()) return;
  const service = new HttpApiService(plugin);
  try {
    const { list } = kind === "note" ? await service.getNoteHistoryList(path, 1, 1, signal)
      : await service.getSettingHistoryList(path, 1, 1, signal);
    const row = list[0];
    if (!valid() || !row || row.path !== path || !row.clientName?.trim() || !row.id) return;
    // The history API can serialize timestamps with only second precision.
    const time = Date.parse(row.createdAt);
    const matches = /:\d{2}\.\d+/.test(row.createdAt) ? time === mtime : time === Math.floor(mtime / 1000) * 1000;
    if (!matches) return;
    const options = { signal, silent: true };
    const detail = kind === "note" ? await service.getNoteHistoryDetail(row.id, options)
      : await service.getSettingHistoryDetail(row.id, options);
    if (!valid() || detail.path !== path || detail.id !== row.id || detail.version !== row.version ||
        detail.vaultId !== row.vaultId || detail.createdAt !== row.createdAt ||
        detail.clientName !== row.clientName || historyText(detail, kind, "after") !== content) return;
    return row.clientName.trim();
  } catch {
    // Missing history access must not interrupt conflict resolution.
    return;
  }
}
