import { DebugLogManager } from "./utils/debug_log_manager";

export let logLevel = "off";

export const setLogEnabled = (level) => {
  logLevel = level;
};

export const dump = function (...message) {
  if (logLevel === "console") {
    console.debug(...message);
  } else if (logLevel === "internal") {
    DebugLogManager.getInstance().addLog(...message);
  }
};

export const dumpError = function (...message) {
  if (logLevel === "console") {
    console.error(...message);
  }
  // Always capture errors into the bounded in-memory ring buffer so bug reports never have empty error logs
  // 始终将错误记录到有界内存环形缓冲中，避免默认 logLevel="off" 时丢失故障现场
  DebugLogManager.getInstance().addLog("[ERROR]", ...message);
};

export async function nativeFetch(input, init) {
  // Use the active webview for local byte ranges, redirect URLs and the opt-in browser transport.
  // 本地分段读取、重定向终点探测及用户选用的浏览器网络请求需要当前窗口的 Web API。
  return activeWindow.fetch(input, init);
}

export async function vaultDelete(vault, file, force) {
  return await vault.delete(file, force);
}

// 直接移除底层路径（不经回收站），仅用于隐藏配置同步删除
// Directly remove a path via adapter without trash, used for hidden configuration files outside the vault index.
export async function adapterRemove(adapter, normalizedPath) {
  return await adapter.remove(normalizedPath);
}
