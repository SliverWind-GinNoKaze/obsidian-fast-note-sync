import { DebugLogManager } from "./utils/debug_log_manager";

export let logLevel = "off";

export const setLogEnabled = (level) => {
  logLevel = level;
};

export const dump = function (...message) {
  if (logLevel === "console") {
    console.log(...message);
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
  return await fetch(input, init);
}

export async function vaultDelete(vault, file, force) {
  return await vault.delete(file, force);
}
