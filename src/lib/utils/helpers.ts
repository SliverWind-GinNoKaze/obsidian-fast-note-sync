import { setIcon, Notice, normalizePath, type TAbstractFile, type TFile, TFolder, Platform, App, PluginManifest } from "obsidian";
import { $ } from "../../i18n/lang";

import FastSync from "../../main";
import { SyncLogManager } from "../sync/sync_log_manager";
import { nativeFetch, vaultDelete, adapterRemove, dump, dumpError, setLogEnabled, logLevel } from "../helpers_obsidian_bypass";

export { nativeFetch, vaultDelete, adapterRemove, dump, dumpError, setLogEnabled, logLevel };

/**
 * Move a vault note, attachment, or empty folder to Obsidian's configured trash via FileManager.trashFile,
 * falling back to vaultDelete only when fileManager.trashFile is unavailable (e.g. minimal test mocks / legacy builds).
 */
export const trashVaultItem = async function (app: App, file: TAbstractFile, force: boolean = false): Promise<void> {
  if (typeof app?.fileManager?.trashFile === "function") {
    await app.fileManager.trashFile(file);
    return;
  }
  await vaultDelete(app.vault, file, force);
};


export const cloudPreviewTypes = {
  IMAGE_EXTS: [".jpg", ".jpeg", ".png", ".gif", ".bmp", ".svg", ".webp", ".wximage"],
  VIDEO_EXTS: [".mp4", ".webm", ".mov", ".avi"],
  AUDIO_EXTS: [".mp3", ".wav", ".ogg", ".m4a", ".flac"],
  PDF_EXTS: [".pdf"],
}

export function isCloudPreviewOnly(path: string, plugin: FastSync): boolean {
  if (!plugin.settings.cloudPreviewEnabled || /\.md$/i.test(path)) return false
  if (!plugin.settings.cloudPreviewTypeRestricted) return true
  const dot = path.lastIndexOf(".")
  if (dot <= path.lastIndexOf("/")) return false
  const ext = path.slice(dot).toLowerCase()
  return Object.values(cloudPreviewTypes).some(types => types.includes(ext))
}

export const DEFAULT_CONFLICT_WINDOW_SECONDS = 30

export function latestTimeIsDecisive(local: number, remote: number, seconds = DEFAULT_CONFLICT_WINDOW_SECONDS): boolean {
  const windowSeconds = Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : DEFAULT_CONFLICT_WINDOW_SECONDS
  return Number.isSafeInteger(local) && local > 0 && Number.isSafeInteger(remote) && remote > 0 &&
    Math.abs(local - remote) > windowSeconds * 1000
}

/**
 * 获取插件真实目录 (处理手动重命名文件夹的情况)
 * 总是返回相对 Vault 根目录的路径，以确保过滤和文件 API 的兼容性
 * Get the real plugin directory (handles manually renamed folders)
 * Always returns a path relative to the vault root to ensure compatibility with filters and file APIs
 */
export const getPluginDir = function (plugin: FastSync): string {
  const dir = (plugin.manifest as PluginManifest & { dir?: string }).dir
  const configDir = plugin.app.vault.configDir.replace(/\\/g, "/")
  const defaultDir = `${configDir}/plugins/${plugin.manifest.id}`
  if (!dir) return defaultDir

  const normalizedDir = dir.replace(/\\/g, "/")

  // 如果已经是相对路径且以 configDir 开头，直接返回
  // If it is already a relative path starting with configDir, return directly
  if (normalizedDir.startsWith(configDir + "/")) {
    return normalizedDir
  }

  // 否则，从绝对路径中截取相对路径
  // Otherwise, extract the relative path from the absolute path
  const searchStr = `/${configDir}/plugins/`
  const idx = normalizedDir.lastIndexOf(searchStr)
  if (idx !== -1) {
    return normalizedDir.substring(idx + 1)
  }

  return defaultDir
}

/**
 * 同步规则独立配置文件（随配置同步共享，不受排除规则影响）
 * Standalone sync-rules config file (synced via config sync and exempt from exclusions)
 */
export const SYNC_RULES_FILE_NAME = "fns-sync-rules.json"

export const getSyncRulesFilePath = function (plugin: FastSync): string {
  const configDir = plugin.app.vault.configDir.replace(/\\/g, "/").replace(/\/+$/, "")
  return normalizePath(`${configDir}/${SYNC_RULES_FILE_NAME}`)
}

export const isSyncRulesFilePath = function (plugin: FastSync, path: string): boolean {
  return normalizePath(path).replace(/\\/g, "/") === getSyncRulesFilePath(plugin)
}

export const isSyncRulesAncestor = function (plugin: FastSync, folderPath: string): boolean {
  const rulesPath = getSyncRulesFilePath(plugin)
  const folder = normalizePath(folderPath).replace(/\\/g, "/").replace(/\/+$/, "")
  return folder !== "" && rulesPath.startsWith(folder + "/")
}

/**
 * 同步规则结构
 */
export interface SyncRule {
  pattern: string
  caseSensitive: boolean
}

/**
 * =============================================================================
 * 路径与过滤相关 (Path & Exclusion)
 * =============================================================================
 */

/**
 * 获取文件名
 */
export const getFileName = function (path: string, includeExt: boolean = true): string {
  const base = path.split(/[\\/]/).pop() || ""
  const lastDotIndex = base.lastIndexOf(".")

  // 如果没有点，或者点在字符串末尾（即没有实际后缀内容），视为不含后缀
  if (lastDotIndex === -1) return ""

  if (includeExt) return base
  return base.substring(0, lastDotIndex)
}

/**
 * 获取目录名
 */
export const getDirName = function (path: string): string {
  // 1. 统一将 Windows 分隔符 \ 替换为 /，方便统一处理
  // 2. 找到最后一个斜杠的位置
  const normalized = path.replace(/\\/g, "/")
  const lastSlashIndex = normalized.lastIndexOf("/")

  // 如果找不到斜杠，说明路径只包含文件名（在当前目录下），返回空字符串
  if (lastSlashIndex === -1) return ""

  return normalized.substring(0, lastSlashIndex)
}

/**
 * 获取目录名或空
 */
export const getDirNameOrEmpty = function (path: string): string {
  return path != undefined && path.includes(".") ? "" : path
}

/**
 * 获取当前平台下 Obsidian 视为非法的文件名字符
 * Get filename characters treated as invalid by Obsidian on the current platform
 * 规则与 Obsidian 核心一致：Windows 禁止 * " \ / < > : | ?，Android 禁止 \ / : * ? < > "，其余桌面平台仅禁止 \ / :
 */
const getObsidianInvalidFileNameChars = function (): string {
  if (Platform.isWin) return '*"\\/<>:|?';
  if (Platform.isAndroidApp) return '\\/:*?<>"';
  return '\\/:';
}

const escapeRegExpChars = function (chars: string): string {
  return chars.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 判断文件名是否符合 Obsidian 命名规则
 * Check whether a file name satisfies Obsidian's naming rules
 */
export const isObsidianValidFileName = function (name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  const invalidChars = getObsidianInvalidFileNameChars();
  if (Array.from(name).some(ch => invalidChars.includes(ch))) return false;
  if (Platform.isWin) {
    if (/[. ]$/.test(name)) return false;
    if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(name)) return false;
  }
  return true;
}

/**
 * 清洗文件名中的非法字符 (Sanitize illegal characters in file name)
 * 按当前平台 Obsidian 的命名规则处理，不再一律按 Windows 规则禁止英文双引号等字符
 */
export const sanitizeFileName = function (name: string): string {
  const invalid = getObsidianInvalidFileNameChars();
  return name.replace(new RegExp(`[${escapeRegExpChars(invalid)}]`, "g"), "-");
}

/**
 * 跨平台通用非法文件名字符（Linux ∩ macOS ∩ Windows ∩ Android ∩ iOS 合法字符交集）
 * Cross-platform portable invalid filename characters (strict intersection of OS-legal names)
 */
export const PORTABLE_INVALID_FILENAME_CHARS = '\\/:*?"<>|';
const WINDOWS_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function isControlCharCode(code: number): boolean {
  return code >= 0x00 && code <= 0x1f;
}

function stripControlChars(name: string): string {
  let out = "";
  for (let i = 0; i < name.length; i++) {
    if (!isControlCharCode(name.charCodeAt(i))) {
      out += name[i];
    }
  }
  return out;
}

/**
 * 查找文件名中的跨平台非法字符（去重）
 * Find portable forbidden characters in a file name (deduplicated)
 */
export const findPortableInvalidFileNameChars = function (name: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    if (PORTABLE_INVALID_FILENAME_CHARS.includes(ch) || isControlCharCode(name.charCodeAt(i))) {
      found.push(ch);
    }
  }
  return Array.from(new Set(found));
};

/**
 * 校验文件名是否符合跨平台可用规则（含各操作系统禁止符号交集、控制字符、尾部点/空格与 Windows 保留设备名）
 * Validate a file name against portable naming rules across all major operating systems
 */
export const isPortableFileNameValid = function (name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  if (findPortableInvalidFileNameChars(name).length > 0) return false;
  if (/[. ]$/.test(name)) return false;
  if (WINDOWS_RESERVED_BASENAME_RE.test(name)) return false;
  return true;
};

/**
 * 去除文件名中的跨平台非法字符、控制字符、尾部点/空格，并规避 Windows 保留设备名
 * Remove portable forbidden characters, control chars, trailing dot/space, and reserved device names
 */
export const sanitizePortableFileName = function (name: string): string {
  const cleaned = stripControlChars(name)
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/[. ]+$/, "");
  if (WINDOWS_RESERVED_BASENAME_RE.test(cleaned)) {
    return "_" + cleaned;
  }
  return cleaned;
};

/**
 * 取路径最后一段作为文件名 / Get the last path segment as the file name
 */
export const getPathBaseName = function (path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index === -1 ? normalized : normalized.slice(index + 1);
};

/**
 * 判断同步日志中的文件是否需要「修正并重命名」入口
 * Whether a sync-log path needs the "Fix & rename" entry (portable-name validation would fail)
 */
export const needsPortableFileNameFix = function (path: string): boolean {
  return !isPortableFileNameValid(getPathBaseName(path));
};

/**
 * 清洗完整路径中的非法字符 (Sanitize illegal characters in full path)
 * 保留路径分隔符 /，但清洗每一段的名称
 */
export const sanitizePath = function (path: string): string {
  if (!path) return path;
  // 先统一斜杠
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/");
  const sanitizedParts = parts.map((part, index) => {
    // 如果是最后一部分且为空（以/结尾的情况），保持原样
    if (index === parts.length - 1 && part === "") return part;
    return sanitizeFileName(part);
  });
  return sanitizedParts.join("/");
}

/**
 * 正则表达式缓存，避免重复编译 (带容量上限防止内存无限增长)
 * Regex cache to avoid redundant compilation (bounded to prevent unbounded memory growth)
 */
const REGEX_CACHE_MAX_SIZE = 500
const regexCache = new Map<string, RegExp>()

/**
 * 清空正则表达式缓存
 * Clear the module-level regex cache
 */
export const clearRegexCache = function (): void {
  regexCache.clear()
}

/**
 * 字面路径或子路径边界匹配 (不使用正则)
 * Literal normalized path or directory-boundary subpath check (no RegExp)
 */
export const isPathOrSubPathMatch = function (path: string, target: string, caseSensitive: boolean = false): boolean {
  const normalizedPath = path.replace(/\\/g, "/").replace(/\/+$/, "")
  const normalizedTarget = target.replace(/\\/g, "/").replace(/\/+$/, "")
  if (!normalizedTarget) return false

  const p1 = caseSensitive ? normalizedPath : normalizedPath.toLowerCase()
  const p2 = caseSensitive ? normalizedTarget : normalizedTarget.toLowerCase()

  return p1 === p2 || p1.startsWith(p2 + "/")
}

/**
 * 惰性确保文件的父目录存在，忽略并发创建导致的已存在竞态错误
 * Lazily ensure a normalized file path's parent folder exists, ignoring concurrent creation races
 */
export const ensureParentFolder = async function (plugin: FastSync, normalizedFilePath: string): Promise<void> {
  const folder = getDirName(normalizedFilePath)
  if (!folder) return
  if (plugin.app.vault.getFolderByPath(folder) != null) return
  try {
    await plugin.app.vault.createFolder(folder)
  } catch (error) {
    if (plugin.app.vault.getFolderByPath(folder) != null) return
    try {
      const stat = await plugin.app.vault.adapter.stat(folder)
      if (stat?.type === "folder") return
    } catch {
      // Fall through and rethrow original createFolder error
    }
    throw error
  }
}

/**
 * 检查路径是否命中模式
 * 支持正则 (默认忽略大小写) 或 路径前缀匹配
 * 匹配情况：
 * 1. regex 匹配 (不包含前后斜线)
 * 2. path === pattern (全等)
 * 3. path 以 pattern + "/" 开头 (子目录或文件)
 */
export const isPathMatch = function (path: string, pattern: string, caseSensitive: boolean = false): boolean {
  const normalizedPath = path.replace(/\\/g, "/")

  // 1. 尝试正则匹配
  try {
    // 根据规则决定是否忽略大小写
    const flags = caseSensitive ? "" : "i"
    const cacheKey = `${flags}:${pattern}`
    let regex = regexCache.get(cacheKey)

    if (!regex) {
      // 使用非捕获分组包裹 pattern，避免 foo|bar 导致 bar 在任意位置匹配
      regex = new RegExp(`^(?:${pattern})`, flags)
      if (regexCache.size >= REGEX_CACHE_MAX_SIZE) {
        const firstEntry = regexCache.keys().next()
        if (!firstEntry.done) {
          regexCache.delete(firstEntry.value)
        }
      }
      regexCache.set(cacheKey, regex)
    }

    if (regex.test(normalizedPath)) return true
  } catch {
    // 如果正则非法，则忽略错误，继续后续的路径匹配逻辑
  }

  // 2. 传统路径前缀匹配 (支持 Windows 分隔符兼容)
  return isPathOrSubPathMatch(normalizedPath, pattern, caseSensitive)
}

/**
 * 规则解析结果缓存
 * Rule parsing result cache
 */
const parsedRulesCache = new Map<string, SyncRule[]>()

/**
 * 将设置中的字符串解析为规则数组
 * 支持旧版 (换行分隔) 和新版 (JSON)
 */
export const parseRules = function (setting: string): SyncRule[] {
  if (!setting || setting.trim() === "") return []

  // 尝试从缓存获取 (返回浅拷贝副本，防止调用方修改缓存对象)
  const cached = parsedRulesCache.get(setting)
  if (cached) return cached.map((r) => ({ ...r }))

  const trimmed = setting.trim()
  let rules: SyncRule[] = []

  let isJsonParsed = false
  // 检查是否为 JSON 格式
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown[]
      if (Array.isArray(parsed)) {
        isJsonParsed = true
        rules = parsed
          .map((item) => {
            const ruleItem = item as { pattern?: string; caseSensitive?: boolean }
            return {
              pattern: typeof item === "string" ? item : ruleItem.pattern || "",
              caseSensitive: !!ruleItem.caseSensitive,
            }
          })
          .filter((item) => item.pattern !== "")
      }
    } catch {
      // 解析失败，视为普通文本
    }
  }

  // 如果不是合法的 JSON 格式，则走旧版逻辑：换行分隔
  if (!isJsonParsed && rules.length === 0) {
    rules = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => ({ pattern: line, caseSensitive: false }))
  }

  // 存入缓存并返回副本
  parsedRulesCache.set(setting, rules)
  return rules.map((r) => ({ ...r }))
}

/**
 * 将规则数组序列化为 JSON 字符串
 */
export const stringifyRules = function (rules: SyncRule[]): string {
  if (!rules || rules.length === 0) return ""
  return JSON.stringify(rules)
}

/**
 * 判断路径是否为库外外部文档（例如 Obsidian 打开外部文件产生的 `file:C:/...`、`file:///...`、
 * 绝对路径 `/...`、Windows 盘符路径 `C:/...`、UNC 路径或 `..` 越界路径）。
 * 外部文档绝不能纳入同步范围或写入哈希缓存。
 */
export const isExternalDocumentPath = function (path: string): boolean {
  if (!path || typeof path !== "string") return true
  const trimmed = path.trim()
  if (!trimmed || trimmed.includes("\0")) return true
  const normalized = trimmed.replace(/\\/g, "/")
  // `file:...` (Obsidian external document TFile path, e.g. file:C:/Users/.../AGENTS.md or file:///...)
  if (/^file:/i.test(normalized)) return true
  // Other URI schemes (obsidian://, http://, content://, smb://, etc.)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalized)) return true
  // Bare Windows drive path (e.g. C:/Users/... or D:/...)
  if (/^[a-zA-Z]:\//.test(normalized)) return true
  // Absolute POSIX path or UNC path (/..., //...)
  if (normalized.startsWith("/")) return true
  // Traversal segment escaping vault root
  if (normalized.split("/").some((part) => part === "..")) return true
  return false
}

/**
 * 当磁盘上非空文件（size > 0）无法读取或读出空文本时抛出的显式错误，避免被误当成空文件同步或写入空哈希。
 */
export class UnreadableNonEmptyFileError extends Error {
  readonly path: string
  readonly size: number

  constructor(path: string, size: number, cause?: unknown) {
    const detail = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : ""
    const sizeLabel = size > 0 ? formatFileSize(size) : "unknown"
    let baseMessage = `Non-empty file (${sizeLabel}) could not be read`
    try {
      const localized = $("ui.conflict.non_empty_unreadable_desc", { size: sizeLabel })
      if (localized && localized !== "ui.conflict.non_empty_unreadable_desc") {
        baseMessage = localized
      }
    } catch {
      // Fallback for isolated unit-test environments without locale setup
    }
    super(detail ? `${baseMessage}: ${detail}` : baseMessage)
    this.name = "UnreadableNonEmptyFileError"
    this.path = path
    this.size = size
  }
}

/**
 * 读取库内文本笔记并防范“非空文件读出空串或读取失败”被静默当成空文件。
 */
export async function readVaultNoteText(app: App, file: TFile): Promise<string> {
  const size = typeof file.stat?.size === "number" ? file.stat.size : 0
  const statSize = async (): Promise<number | null> => {
    const adapter = app?.vault?.adapter
    if (!adapter || typeof adapter.stat !== "function") return null
    try {
      const live = await adapter.stat(file.path)
      return live && typeof live.size === "number" ? live.size : null
    } catch {
      return null
    }
  }
  let content: string
  try {
    content = await app.vault.read(file)
  } catch (error) {
    const liveSize = (await statSize()) ?? size
    if (liveSize > 0) throw new UnreadableNonEmptyFileError(file.path, liveSize, error)
    throw error
  }
  if (typeof content !== "string") {
    throw new UnreadableNonEmptyFileError(file.path, size)
  }
  if (size > 0 && content.length === 0) {
    const liveSize = await statSize()
    if (liveSize === 0) return ""
    const effectiveSize = liveSize ?? size
    // 兼容仅含 BOM 字节（2/3 字节）的空文本文件，避免误判为不可读
    if ((effectiveSize === 3 || effectiveSize === 2) && typeof app?.vault?.readBinary === "function") {
      try {
        const buf = await app.vault.readBinary(file)
        const bytes = new Uint8Array(buf)
        const isUtf8BomOnly = bytes.length === 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
        const isUtf16BomOnly = bytes.length === 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))
        if (isUtf8BomOnly || isUtf16BomOnly) return ""
      } catch {
        // Fall through and report unreadable non-empty file
      }
    }
    throw new UnreadableNonEmptyFileError(file.path, effectiveSize)
  }
  return content
}

/**
 * 检查路径是否被排除 (针对笔记和附件)
 */
export const isPathExcluded = function (path: string, plugin: FastSync): boolean {
  if (isExternalDocumentPath(path)) return true
  const { syncExcludeFolders, syncExcludeExtensions, syncExcludeWhitelist } = plugin.settings
  const normalizedPath = path.replace(/\\/g, "/")
  // Recovery copies in Obsidian's local .trash must never be uploaded or deleted by remote sync, even with a whitelist.
  if (normalizedPath === ".trash" || normalizedPath.startsWith(".trash/")) return true

  // 白名单模式：仅同步显式命中优先列表（白名单）的路径
  // Whitelist mode: only paths explicitly present in the priority (whitelist) list are synced
  if (plugin.settings.syncListMode === "whitelist") {
    if (!syncExcludeWhitelist) return true
    const whitelist = parseRules(syncExcludeWhitelist)
    return !whitelist.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))
  }

  // 0. 检查白名单 (优先级最高)
  if (syncExcludeWhitelist) {
    const whitelist = parseRules(syncExcludeWhitelist)
    if (whitelist.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))) {
      return false
    }
  }

  // 1. 检查扩展名排除
  if (syncExcludeExtensions) {
    const extList = parseRules(syncExcludeExtensions)
    const dotIndex = normalizedPath.lastIndexOf(".")
    const ext = dotIndex !== -1 ? normalizedPath.substring(dotIndex).toLowerCase() : ""

    if (
      ext &&
      extList.some((rule) => {
        const e = rule.pattern.toLowerCase()
        // 扩展名匹配目前强制不区分大小写，因为系统文件扩展名通常被视为同类
        return ext === e || (e.startsWith(".") && ext === e) || (!e.startsWith(".") && ext === "." + e)
      })
    ) {
      return true
    }
  }

  // 2. 检查目录/路径排除 (共享设置)
  if (syncExcludeFolders) {
    const folderList = parseRules(syncExcludeFolders)
    if (folderList.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))) {
      return true
    }
  }

  return false
}

/**
 * 检查文件夹路径是否被同步排除（专用于 FolderSync）
 * Check if a folder path is excluded from synchronization (specifically for FolderSync)
 * 强制跳过 Obsidian 的系统配置目录及其子目录
 * Force skip Obsidian's system configuration directory and its subdirectories
 */
export const isFolderSyncPathExcluded = function (path: string, plugin: FastSync): boolean {
  if (isExternalDocumentPath(path)) return true
  const normalizedPath = path.replace(/\\/g, "/")
  if (normalizedPath === ".trash" || normalizedPath.startsWith(".trash/")) {
    return true
  }
  const configDir = plugin.app.vault.configDir.replace(/\\/g, "/")
  if (normalizedPath === configDir || normalizedPath.startsWith(configDir + "/")) {
    return true
  }
  // 白名单模式下，祖先目录若可能包含白名单条目则不能整目录排除
  // In whitelist mode, keep ancestor folders that may contain whitelisted descendants
  if (plugin.settings.syncListMode === "whitelist") {
    const { syncExcludeWhitelist } = plugin.settings
    if (!syncExcludeWhitelist) return true
    const normalizedDir = normalizedPath.replace(/\/+$/, "")
    const rules = parseRules(syncExcludeWhitelist)
    return !rules.some((rule) => {
      if (isPathMatch(normalizedDir, rule.pattern, rule.caseSensitive)) return true
      const pattern = rule.pattern.replace(/\\/g, "/").replace(/\/+$/, "")
      if (/[.*+?^${}()|[\]\\]/.test(pattern)) return true
      const d = rule.caseSensitive ? normalizedDir : normalizedDir.toLowerCase()
      const p = rule.caseSensitive ? pattern : pattern.toLowerCase()
      return p === d || p.startsWith(d + "/")
    })
  }
  return isPathExcluded(path, plugin)
}


/**
 * 排除监听文件的集合 (缓存)
 */
const CONFIG_EXCLUDE_SET = new Set<string>()

/**
 * 检查路径是否显式命中白名单（共享设置 syncExcludeWhitelist）
 * Check if a path explicitly hits the whitelist (shared setting syncExcludeWhitelist)
 * 返回 true 表示该路径已被用户主动加入白名单，应跳过所有后续排除规则
 * Returns true if the path is explicitly in the whitelist and should bypass all exclude rules
 */
export const isInWhitelist = function (path: string, plugin: FastSync): boolean {
  const { syncExcludeWhitelist } = plugin.settings
  if (!syncExcludeWhitelist) return false
  const normalizedPath = path.replace(/\\/g, "/")
  const whitelist = parseRules(syncExcludeWhitelist)
  return whitelist.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))
}

/**
 * 检查配置文件路径是否被排除
 */
export const configIsPathExcluded = function (relativePath: string, plugin: FastSync): boolean {
  if (isExternalDocumentPath(relativePath)) return true
  const normalizedPath = relativePath.replace(/\\/g, "/")
  // Recovery copies in Obsidian's local .trash must never be uploaded or deleted by remote sync, even with a whitelist.
  if (normalizedPath === ".trash" || normalizedPath.startsWith(".trash/")) {
    return true
  }
  // 同步规则文件必须始终参与配置同步，不受任何排除规则影响
  // The sync-rules file must always participate in config sync and bypass all exclusion rules
  if (isSyncRulesFilePath(plugin, normalizedPath)) {
    return false
  }
  const { syncExcludeFolders, syncExcludeWhitelist } = plugin.settings

  // 固定排除插件自身的数据库和缓存文件，无论如何都不进行同步
  // Hard exclude the plugin's own database and cache files; do not sync them under any circumstances
  const pluginSelfDir = getPluginDir(plugin)
  if (
    normalizedPath === `${pluginSelfDir}/temp-chunks` ||
    normalizedPath.startsWith(`${pluginSelfDir}/temp-chunks/`) ||
    normalizedPath === `${pluginSelfDir}/data.json` ||
    normalizedPath.startsWith(`${pluginSelfDir}/data.json.bak`) ||
    normalizedPath === `${pluginSelfDir}/sync.log` ||
    normalizedPath === `${pluginSelfDir}/sync.log.1` ||
    normalizedPath === `${pluginSelfDir}/configHashMap.json` ||
    normalizedPath.startsWith(`${pluginSelfDir}/hash-part-`) ||
    normalizedPath === `${pluginSelfDir}/fileHashMap.json` ||
    normalizedPath === `${pluginSelfDir}/syncHashMap.json` ||
    normalizedPath === `${pluginSelfDir}/folderSnapshot.json` ||
    // 冲突快照含双方原文，不能通过白名单上传。 / Keep both sides of each conflict local, even in whitelist mode.
    (normalizedPath.startsWith(`${pluginSelfDir}/conflict-`) &&
      /^conflict-(?:notes|configs|archive)(?:\/|$)/.test(normalizedPath.slice(pluginSelfDir.length + 1)))
  ) {
    return true
  }

  // 白名单模式：仅同步显式命中优先列表的配置文件
  // Whitelist mode: only config paths explicitly present in the priority list are synced
  if (plugin.settings.syncListMode === "whitelist") {
    if (!syncExcludeWhitelist) return true
    const whitelist = parseRules(syncExcludeWhitelist)
    return !whitelist.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))
  }

  // 0. 检查白名单 (优先级最高 - 使用共享设置)
  if (syncExcludeWhitelist) {
    const whitelist = parseRules(syncExcludeWhitelist)
    if (whitelist.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))) {
      return false
    }
  }

  const ext = normalizedPath.split("/").pop()?.match(/\.([^.]+)$/)?.[1]?.toLowerCase()
  if (ext && plugin.settings.syncExcludeExtensions && parseRules(plugin.settings.syncExcludeExtensions)
    .some(rule => rule.pattern.replace(/^\./, "").toLowerCase() === ext)) return true

  // 1. 检查内部排除集合 (支持左匹配) - 重要逻辑保留
  if (Array.from(CONFIG_EXCLUDE_SET).some((p) => isPathMatch(normalizedPath, p, false))) {
    return true
  }

  // 2. 检查用户设置的排除 (使用共享设置)
  if (syncExcludeFolders) {
    const rules = parseRules(syncExcludeFolders)
    if (rules.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))) {
      return true
    }
  }

  return false
}

/**
 * 获取用户自定义的配置同步目录列表
 */
export const getConfigSyncCustomDirs = function (plugin: FastSync): string[] {
  const setting = plugin.settings.configSyncOtherDirs || ""
  // 支持 JSON 格式（UI 保存格式）和旧版换行分隔格式
  const rules = parseRules(setting)
  return rules
    .map((r) => r.pattern.trim().replace(/\\/g, "/").replace(/\/+$/, "")) // Normalize Windows paths and remove trailing slashes / 统一路径
    .filter((p) => p !== "")
}

/**
 * 校验路径是否属于配置同步范畴
 * 包含：.obsidian 目录、localStorage 虚拟目录、以及用户自定义目录
 */
export const isPathInConfigSyncDirs = function (path: string, plugin: FastSync): boolean {
  const normalizedPath = path.replace(/\\/g, "/")
  const configDir = plugin.app.vault.configDir.replace(/\\/g, "/")

  // 1. 检查是否为标准配置目录
  if (normalizedPath === configDir || normalizedPath.startsWith(configDir + "/")) return true

  // 2. 检查是否为 localStorage 虚拟目录
  const storagePrefix = plugin.localStorageManager.syncPathPrefix

  if (normalizedPath === storagePrefix || normalizedPath.startsWith(storagePrefix)) return true

  // 3. 检查是否为用户定义的自定义同步目录
  const customDirs = getConfigSyncCustomDirs(plugin)
  if (customDirs.some((dir) => normalizedPath === dir || normalizedPath.startsWith(dir + "/"))) return true

  return false
}

/**
 * 添加到临时排除集合
 */
export const configAddPathExcluded = function (relativePath: string, plugin: FastSync): void {
  CONFIG_EXCLUDE_SET.add(relativePath)
}

/**
 * =============================================================================
 * 哈希相关 (Hashing)
 * =============================================================================
 */

/**
 * 对字符串内容进行哈希
 */
/**
 * 对字符串内容进行哈希 (同步版本，适用于小字符串如路径)
 */
export const hashContent = function (content: string): string {
  let hash = 0
  for (let i = 0; i < content.length; i++) {
    const char = content.charCodeAt(i)
    hash = (hash << 5) - hash + char
    hash &= hash
  }
  return String(hash)
}

export function conflictScope(plugin: FastSync): number {
  const scope = Number(plugin.localStorageManager.getMetadata("conflictScopeTime"))
  return Number.isSafeInteger(scope) && scope > 0 ? scope : 0
}

// Keep legacy files readable until the first remote/account switch.
export function conflictDirectory(plugin: FastSync): string {
  const scope = conflictScope(plugin)
  const root = getPluginDir(plugin) + "/conflict-notes"
  return scope ? root + "/" + scope : root
}

export async function ensureConflictDirectory(plugin: FastSync, directory: string): Promise<void> {
  const adapter = plugin.app.vault.adapter
  const root = getPluginDir(plugin) + "/conflict-notes"
  for (const path of new Set([root, directory])) {
    if (!await adapter.exists(path)) {
      try {
        await adapter.mkdir(path)
      } catch (error) {
        if (!await adapter.exists(path)) throw error
      }
    }
  }
}

/** Shared by conflict writers, the resolver and orphan cleanup. */
export function conflictBackupStem(path: string): string {
  const normalized = normalizePath(path)
  const name = normalized.replace(/\.md$/, "").replace(/[/\\]/g, "_")
  return name + "_" + hashContent(normalized)
}

/**
 * 对字符串内容进行异步哈希 (支持大字符串分段处理，防止 UI 挂起)
 * Async version of hashContent that yields the thread for large strings
 */
export const hashContentAsync = async function (content: string): Promise<string> {
  let hash = 0
  const len = content.length
  // 每 256K 字符让出一次主线程
  const yieldSize = 256 * 1024

  for (let i = 0; i < len; i++) {
    const char = content.charCodeAt(i)
    hash = (hash << 5) - hash + char
    hash &= hash

    if (i > 0 && i % yieldSize === 0) {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    }
  }
  return String(hash)
}

const FILE_HASH_THRESHOLD = 10 * 1024 * 1024 // 10MB
const FILE_HASH_SLICE_SIZE = 5 * 1024 * 1024 // 5MB

/**
 * 计算大文件中段采样起始偏移：以文件中点为中心取一个切片长度的区间，并夹紧到有效范围内
 * Calculate the start offset of the middle sample slice for large files: centered on the
 * file's midpoint, clamped to a valid range.
 */
function computeMidSliceStart(size: number): number {
  const idealStart = Math.floor(size / 2) - Math.floor(FILE_HASH_SLICE_SIZE / 2)
  const maxStart = Math.max(0, size - FILE_HASH_SLICE_SIZE)
  return Math.min(Math.max(0, idealStart), maxStart)
}

/**
 * 对 ArrayBuffer 进行哈希 (统一采用 JS 数字滚动哈希以保持一致性)
 * 对于超过 10MB 的数据，仅计算前 5MB、中间 5MB (以文件中点为中心) 和后 5MB 的哈希值。
 * 分段计算并适时让出主线程，防止大文件导致 UI 卡顿 (Processed in chunks to yield main thread)
 */
export const hashArrayBuffer = async function (buffer: ArrayBuffer, expectedHash?: string): Promise<string> {
  const size = buffer.byteLength
  let view: Uint8Array | null

  if (size <= FILE_HASH_THRESHOLD) {
    view = new Uint8Array(buffer)
  } else {
    // 大文件优化：拼接前 5MB、中间 5MB 和后 5MB (Optimize for large files: slice first, middle, and last 5MB)
    view = new Uint8Array(FILE_HASH_SLICE_SIZE * 3)
    const fullView = new Uint8Array(buffer)

    // 添加边界保护：确保 subarray 不会超出 view 的预留空间 (Boundary protection: ensure subarray fits in view)
    const headLen = Math.min(size, FILE_HASH_SLICE_SIZE)
    const tailLen = Math.min(size, FILE_HASH_SLICE_SIZE)
    const tailStart = Math.max(0, size - tailLen)
    const midStart = computeMidSliceStart(size)
    const midLen = Math.min(FILE_HASH_SLICE_SIZE, size - midStart)

    view.set(fullView.subarray(0, headLen), 0)
    view.set(fullView.subarray(midStart, midStart + midLen), FILE_HASH_SLICE_SIZE)
    view.set(fullView.subarray(tailStart, size), FILE_HASH_SLICE_SIZE * 2)
  }

  const hash = await computeAttachmentHash(view, expectedHash)
  if (expectedHash && size > COMPLETE_SAMPLE_LIMIT && hash !== expectedHash &&
      await computeRollingHash(new Uint8Array(buffer)) === expectedHash) return expectedHash
  return hash
}

// Older API/MCP uploads stored a head + tail hash. Only use it while verifying
// an existing, same-size object. Scanning and new uploads always use three slices.
async function computeAttachmentHash(view: Uint8Array, expectedHash?: string): Promise<string> {
  const hash = await computeRollingHash(view)
  if (expectedHash && hash !== expectedHash && view.length === FILE_HASH_SLICE_SIZE * 3) {
    // This is our private three-slice copy, never the input file.
    view.copyWithin(FILE_HASH_SLICE_SIZE, FILE_HASH_SLICE_SIZE * 2)
    const legacyHash = await computeRollingHash(view.subarray(0, FILE_HASH_SLICE_SIZE * 2))
    if (legacyHash === expectedHash) return legacyHash
  }
  return hash
}

/**
 * A WebView may ignore Range. In that case consume its full response once,
 * copying each chunk's intersections with all three (possibly overlapping) samples.
 * WebView 忽略 Range 时只读取一次响应流，将每块数据复制到所有重叠的采样段。
 */
async function readAttachmentSamples(app: App, path: string, size: number): Promise<Uint8Array> {
  const url = app.vault.adapter.getResourcePath(path)
  const length = FILE_HASH_SLICE_SIZE
  const offsets = [0, computeMidSliceStart(size), size - length]
  const samples = new Uint8Array(length * offsets.length)
  for (const [index, start] of offsets.entries()) {
    const controller = new AbortController()
    const abort = () => controller.abort()
    let timer = window.setTimeout(abort, 5000)
    try {
      const end = start + length - 1
      const response = await nativeFetch(url, {
        headers: { Range: "bytes=" + start + "-" + end },
        signal: controller.signal
      })
      if (response.status === 206) {
        const range = response.headers.get("Content-Range")
        if (range && range !== "bytes " + start + "-" + end + "/" + size) throw new Error("Unexpected Content-Range")
        const bytes = await response.arrayBuffer()
        if (bytes.byteLength !== length) throw new Error("Unexpected Range response length")
        samples.set(new Uint8Array(bytes), index * length)
        continue
      }
      if (response.status !== 200 || !response.body) throw new Error("Range stream unavailable")
      const reader = response.body.getReader()
      let position = 0
      try {
        for (;;) {
          // Bound stalls, not the total duration of a large stream.
          // 限制无数据等待时间，避免大文件持续传输时误超时。
          window.clearTimeout(timer)
          timer = window.setTimeout(abort, 30000)
          const { done, value } = await reader.read()
          if (done) break
          const next = position + value.length
          if (next > size) throw new Error("File grew during sampling")
          for (const [slot, offset] of offsets.entries()) {
            const from = Math.max(position, offset)
            const to = Math.min(next, offset + length)
            if (to > from) samples.set(value.subarray(from - position, to - position), slot * length + from - offset)
          }
          position = next
        }
      } finally {
        reader.releaseLock()
      }
      if (position !== size) throw new Error("Incomplete file stream")
      return samples
    } finally {
      window.clearTimeout(timer)
      controller.abort()
    }
  }
  return samples
}

/**
 * 直接通过文件路径计算哈希 (优化：大文件仅读取头/中/尾，避免 OOM)
 * Calculate hash directly from file path (Optimization: read only head/tail for large files to avoid OOM)
 */
export const hashFileWithSize = async function (app: App, path: string, expectedHash?: string): Promise<{ hash: string; size: number }> {
  const stat = await app.vault.adapter.stat(path)
  if (!stat) return { hash: "0", size: 0 }

  const size = stat.size
  let view: Uint8Array
  let actualSize = size

  const fullViewOf = (bytes: Uint8Array): Uint8Array => {
    actualSize = bytes.byteLength
    if (actualSize <= FILE_HASH_THRESHOLD) return bytes
    const sliced = new Uint8Array(FILE_HASH_SLICE_SIZE * 3)
    const midOffset = computeMidSliceStart(actualSize)
    const headLen = Math.min(actualSize, FILE_HASH_SLICE_SIZE)
    const tailLen = Math.min(actualSize, FILE_HASH_SLICE_SIZE)
    const tailStart = Math.max(0, actualSize - tailLen)
    const midLen = Math.min(FILE_HASH_SLICE_SIZE, actualSize - midOffset)
    sliced.set(bytes.subarray(0, headLen), 0)
    sliced.set(bytes.subarray(midOffset, midOffset + midLen), FILE_HASH_SLICE_SIZE)
    sliced.set(bytes.subarray(tailStart, actualSize), FILE_HASH_SLICE_SIZE * 2)
    return sliced
  }

  if (size <= FILE_HASH_THRESHOLD) {
    // 小文件直接读取，并以实际读取字节数为准（Android 部分文件 stat.size 报 0 但内容可读）
    const buffer = await app.vault.adapter.readBinary(path)
    view = fullViewOf(new Uint8Array(buffer))
  } else {
    // 大文件优化：优先使用 fetch + Range 仅读取前 5MB、中间 5MB 和后 5MB (Large file optimization: try fetch head/middle/tail 5MB)
    try {
      view = await readAttachmentSamples(app, path, size)
    } catch (e) {
      dump(`hashFileAsync: sample read failed or timeout, falling back to full read for ${path}: ${(e as Error).message}`);
      // 兜底方案：加载完整文件内容 (Fallback: read full file)
      const buffer = await app.vault.adapter.readBinary(path)
      view = fullViewOf(new Uint8Array(buffer))
    }
  }

  let hash = await computeAttachmentHash(view, expectedHash)
  if (expectedHash && actualSize > COMPLETE_SAMPLE_LIMIT && hash !== expectedHash) {
    const bytes = await app.vault.adapter.readBinary(path)
    if (bytes.byteLength === actualSize && await computeRollingHash(new Uint8Array(bytes)) === expectedHash) hash = expectedHash
  }
  dump(`[HashFile] [Calc] path=${path} size=${formatFileSize(actualSize)} hash=${hash}`)
  return { hash, size: actualSize }
}

export const hashFileAsync = async function (app: App, path: string, expectedHash?: string): Promise<string> {
  return (await hashFileWithSize(app, path, expectedHash)).hash
}

// Three 5 MiB protocol slices leave gaps above 15 MiB. Authenticate the
// bytes already in memory at transfer time, without changing hot scans or wire hashes.
export const COMPLETE_SAMPLE_LIMIT = FILE_HASH_SLICE_SIZE * 3;
export async function fullContentDigest(bytes: ArrayBuffer): Promise<string | undefined> {
  if (bytes.byteLength <= COMPLETE_SAMPLE_LIMIT || typeof crypto === 'undefined' || !crypto.subtle) return;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

// Preserve the existing wire hash for unchanged bytes. If a gap edit collides
// with the baseline, prefer the legacy hash already accepted by older clients.
export async function attachmentVersionHash(plugin: FastSync, path: string, buffer: ArrayBuffer, sample: string): Promise<string> {
  if (buffer.byteLength <= COMPLETE_SAMPLE_LIMIT) return sample
  const base = plugin.fileHashManager.getPathHash(path)
  if (!base) return sample
  const confirmed = plugin.fileHashManager.getConfirmedDigest?.(path)
  if (confirmed && confirmed === await fullContentDigest(buffer)) return base
  if (base !== sample) return sample
  const bytes = new Uint8Array(buffer)
  const edges = new Uint8Array(2 * FILE_HASH_SLICE_SIZE)
  edges.set(bytes.subarray(0, FILE_HASH_SLICE_SIZE))
  edges.set(bytes.subarray(-FILE_HASH_SLICE_SIZE), FILE_HASH_SLICE_SIZE)
  const legacy = await computeRollingHash(edges)
  if (legacy !== base) return legacy
  const full = await computeRollingHash(bytes)
  if (full === base) throw Error("Unable to distinguish attachment versions: " + path)
  return full
}

// A rename ACK confirms a path change, not the contents of a later save.
// Only carry over the old server baseline and its validated metadata.
export function captureRename(plugin: FastSync, file: TFile, oldPath: string, newPath: string) {
  const { mtime, size } = file.stat
  const hashes = plugin.fileHashManager
  const base = hashes.getPathHash(oldPath)
  const target = hashes.getPathHash(newPath)
  const known = base !== null && hashes.getValidHash(oldPath, mtime, size) === base
  const digest = hashes.getConfirmedDigest?.(oldPath)
  const { api, apiToken, vault } = plugin.settings
  const socket = plugin.websocket?.ws
  const current = () => !plugin.unloaded && plugin.settings.syncEnabled && !plugin.settings.readonlySyncEnabled &&
    plugin.websocket?.ws === socket && plugin.settings.api === api && plugin.settings.apiToken === apiToken && plugin.settings.vault === vault
  return {
    oldPath, newPath, current,
    acknowledge() {
      if (!current()) return
      const source = plugin.app.vault.getFileByPath(oldPath)
      const dest = plugin.app.vault.getFileByPath(newPath)
      const sameBase = hashes.getPathHash(oldPath) === base
      if (!source?.stat && sameBase) hashes.removeFileHash(oldPath)
      const unchanged = known && sameBase && dest === file && !!file.stat && file.stat.mtime === mtime && file.stat.size === size
      if (dest === file && hashes.getPathHash(newPath) === target && sameBase && base !== null) {
        hashes.setFileHash(newPath, base, unchanged ? mtime : -1, size, digest)
      }
      plugin.smartSync?.ackStructural?.(!source?.stat && sameBase ? oldPath : undefined, dest === file ? newPath : undefined)
      if (dest && !unchanged) plugin.smartSync?.retryTransfer(newPath)
      if (source?.stat) plugin.smartSync?.retryTransfer(oldPath)
    }
  }
}

export interface FileSnapshot {
  digest?: string;
  hash: string;
  size: number;
  mtime: number;
  ctime: number;
  text?: string;
}

export interface ReadFileSnapshotOptions {
  /** Metadata already read in the same scan step. */
  stat?: { mtime: number; ctime: number; size: number };
  expectedHash?: string;
  includeContent?: boolean;
  /** Verify a sampled configuration without decoding its entire text. */
  includeDigest?: boolean;
  cached?: { hash: string; mtime: number; size: number } | null;
}

/**
 * Unified file metadata/hash snapshot.
 * Handles Android FUSE stat.size=0 by using the actual bytes read, and can reuse a
 * validated cache entry without reading the file again.
 * 统一的文件元数据/哈希快照；处理 Android stat.size=0（以实际读取字节为准），并复用已验证缓存。
 */
export const readFileSnapshot = async function (
  app: App,
  path: string,
  options: ReadFileSnapshotOptions = {}
): Promise<FileSnapshot | null> {
  const stat = options.stat ?? await app.vault.adapter.stat(path)
  if (!stat) return null

  const mtime = stat.mtime
  const ctime = stat.ctime && stat.ctime > 0 ? stat.ctime : stat.mtime || Date.now()
  const cached = options.cached
  if (cached && cached.mtime === mtime && (cached.size === stat.size || (stat.size === 0 && cached.size > 0))) {
    return { hash: cached.hash, size: cached.size, mtime, ctime }
  }

  const fullRead = options.includeContent || options.includeDigest || stat.size <= FILE_HASH_THRESHOLD || stat.size === 0
  if (fullRead) {
    const buffer = await app.vault.adapter.readBinary(path)
    const actualSize = buffer.byteLength
    const hash = await hashArrayBuffer(buffer, options.expectedHash)
    const snapshot: FileSnapshot = { hash, size: actualSize, mtime, ctime }
    if (options.includeContent) snapshot.text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer)
    if ((options.includeContent || options.includeDigest) && actualSize > COMPLETE_SAMPLE_LIMIT) {
      const digest = await fullContentDigest(buffer)
      if (digest) snapshot.digest = digest
    }
    return snapshot
  }

  const hashed = await hashFileWithSize(app, path, options.expectedHash)
  return { hash: hashed.hash, size: hashed.size, mtime, ctime }
}

/**
 * 内部统一哈希计算逻辑 (Internal unified hashing logic)
 */
async function computeRollingHash(view: Uint8Array | null): Promise<string> {
  if (!view) return "0"
  let hash = 0
  const len = view.length
  const yieldSize = 512 * 1024 // 每 512KB 让出一次主线程 (Yield every 512KB)

  for (let i = 0; i < len; i++) {
    const byte = view[i]
    hash = (hash << 5) - hash + byte
    hash &= hash

    if (i > 0 && i % yieldSize === 0) {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    }
  }
  const result = String(hash)
  view = null // 显式释放引用 (Explicitly release reference)
  return result
}


export const MAX_IN_MEMORY_FILE_SYNC_BYTES = 128 * 1024 * 1024


export const isLargeBinarySyncRisk = function (size: number, plugin: FastSync): boolean {
  if (plugin.settings.binarySyncLimitEnabled === false) return false
  const limitMb = plugin.settings.attachmentSyncLimit ?? 50
  return typeof size === "number" && size > limitMb * 1024 * 1024
}

export const describeBinarySyncLimit = function (plugin?: FastSync): string {
  const limitMb = plugin?.settings?.attachmentSyncLimit ?? 50
  return formatFileSize(limitMb * 1024 * 1024)
}

export const logMemorySnapshot = function (label: string): void {
  if (logLevel === "off") return
  const memory = (performance as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number } }).memory
  if (memory) {
    dump("[FastNoteSync][Memory]", label, {
      used: formatFileSize(memory.usedJSHeapSize),
      total: formatFileSize(memory.totalJSHeapSize),
      limit: formatFileSize(memory.jsHeapSizeLimit),
    })
  } else {
    dump("[FastNoteSync][Memory]", label)
  }
}

/**
 * 获取安全的 ctime (如果不存在则回退到 mtime)
 */
export const getSafeCtime = function (stat: { ctime?: number; mtime?: number }): number {
  return stat.ctime && stat.ctime > 0 ? stat.ctime : stat.mtime || Date.now()
}

/**
 * =============================================================================
 * 日期与时间相关 (Date & Time)
 * =============================================================================
 */



/**
 * 延迟执行 (让出主线程)
 */
export const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))

/**
 * 让出主线程 (优先 MessageChannel, 避免 setTimeout(0) 被 Chromium 钳制到 4ms)
 */
export const yieldToMain = (): Promise<void> => {
  return new Promise((resolve) => {
    if (typeof MessageChannel !== "undefined") {
      const channel = new MessageChannel()
      channel.port1.onmessage = () => resolve()
      channel.port2.postMessage(null)
    } else {
      window.setTimeout(resolve, 0)
    }
  })
}

/**
 * 防抖函数 (支持 cancel 取消待执行定时)
 */
export function debounce<T extends (...args: never[]) => void>(
  func: T,
  wait: number
): ((...args: Parameters<T>) => void) & { cancel: () => void } {
  let timeout: number | null = null
  const debounced = function (this: unknown, ...args: Parameters<T>) {
    if (timeout !== null) window.clearTimeout(timeout)
    timeout = window.setTimeout(() => {
      timeout = null
      func.apply(this, args)
    }, wait)
  } as ((...args: Parameters<T>) => void) & { cancel: () => void }
  debounced.cancel = () => {
    if (timeout !== null) {
      window.clearTimeout(timeout)
      timeout = null
    }
  }
  return debounced
}

/**
 * =============================================================================
 * 本地状态文件镜像 (Local State File Mirror)
 * =============================================================================
 */

/**
 * 本地状态文件镜像器：把某个纯 localStorage 状态额外镜像一份到 vault 内的文件，
 * 用于移动端 WebView localStorage 被系统清除后的兜底恢复（文件哈希表/配置哈希表/目录快照等）。
 * 镜像文件路径挂在插件目录下，构造时即通过 configAddPathExcluded 挡在配置同步之外
 * (内存级排除，不依赖 localStorage，因此不会被同样的清除问题连带影响)。
 * Local state file mirror: mirrors a piece of localStorage-only state into a file inside the vault,
 * so it can be recovered after mobile WebView localStorage gets cleared by the system (file hash map /
 * config hash map / folder snapshot, etc). The mirror path lives under the plugin dir and is excluded
 * from config sync via configAddPathExcluded at construction time (in-memory exclusion, unaffected by
 * the same localStorage-clearing issue).
 */
export class LocalStateFileMirror {
  private plugin: FastSync;
  private mirrorPath: string;
  private latestData: string | null = null;
  // 是否存在尚未落盘的最新数据 (Whether latestData hasn't been persisted yet)
  private pendingWrite: boolean = false;
  // 写入串行化：写入在途时不并发发起新写入，仅记下需要在写完后重跑一次
  // Write serialization: don't start a concurrent write while one is in-flight; just remember to rerun once it finishes
  private isWriting: boolean = false;
  private rerunAfterWrite: boolean = false;
  private writeTimer: number | null = null;

  constructor(plugin: FastSync, fileName: string) {
    this.plugin = plugin;
    this.mirrorPath = `${getPluginDir(plugin)}/${fileName}`;
    // 挡在配置同步之外，防止镜像文件本身被当作配置项同步
    configAddPathExcluded(this.mirrorPath, plugin);
  }

  /**
   * 读取镜像文件内容；不存在或异常均返回 null，绝不弹 toast
   */
  async read(): Promise<string | null> {
    try {
      const exists = await this.plugin.app.vault.adapter.exists(this.mirrorPath);
      if (!exists) return null;
      return await this.plugin.app.vault.adapter.read(this.mirrorPath);
    } catch (error) {
      dump(`LocalStateFileMirror: 读取镜像文件失败: ${this.mirrorPath}`, error);
      return null;
    }
  }

  /**
   * 安排一次防抖写入 (2000ms)，latest-wins：期间多次调用只保留最新一份数据
   */
  scheduleWrite(data: string): void {
    this.latestData = data;
    this.pendingWrite = true;
    if (this.writeTimer) window.clearTimeout(this.writeTimer);
    this.writeTimer = window.setTimeout(() => {
      this.writeTimer = null;
      this.doWrite();
    }, 2000);
  }

  /**
   * 串行化落盘：写入在途时只标记需要重跑，绝不并发 adapter.write；写失败只 dump，不弹 toast
   */
  private doWrite(): void {
    if (!this.pendingWrite || this.latestData === null) return;
    if (this.isWriting) {
      this.rerunAfterWrite = true;
      return;
    }
    this.isWriting = true;
    this.pendingWrite = false;
    const data = this.latestData;
    void this.plugin.app.vault.adapter.write(this.mirrorPath, data)
      .catch((error) => {
        dump(`LocalStateFileMirror: 写入镜像文件失败: ${this.mirrorPath}`, error);
      })
      .finally(() => {
        this.isWriting = false;
        if (this.rerunAfterWrite) {
          this.rerunAfterWrite = false;
          this.pendingWrite = true;
          this.doWrite();
        } else if (!this.pendingWrite) {
          // 落盘完成且无后续待写数据时释放大 JSON 字符串引用，避免长期驻留内存
          this.latestData = null;
        }
      });
  }

  /**
   * 若有未落盘的数据，取消防抖计时器并立即触发一次写入 (同步上下文调用，void 掉 promise)
   */
  flush(): void {
    if (this.writeTimer) {
      window.clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    if (!this.pendingWrite) return;
    this.doWrite();
  }
}

/**
 * 等待文件夹变为空
 */
export const waitForFolderEmpty = async function (path: string, plugin: FastSync, timeoutMs: number = 10000): Promise<boolean> {
  const startTime = Date.now()
  const normalizedPath = normalizePath(path)

  while (Date.now() - startTime < timeoutMs) {
    const folder = plugin.app.vault.getAbstractFileByPath(normalizedPath)
    if (!(folder instanceof TFolder)) {
      return true // 文件夹已经不存在了，也算成功
    }

    if (folder.children.length === 0) {
      return true // 文件夹已空
    }

    dump(`Waiting for folder to be empty: ${normalizedPath} (${folder.children.length} items remaining)`)
    await sleep(100) // 等待 200ms 后重试
  }

  dump(`Timeout waiting for folder to be empty: ${normalizedPath}`)
  return false
}

/**
 * =============================================================================
 * 网络与 URL 相关 (Network & URL)
 * =============================================================================
 */



export function isWsUrl(url: string): boolean {
  return /^wss?:\/\/.+/i.test(url)
}

/**
 * 为 URL 增加随机参数以防止缓存
 */
export function addRandomParam(url: string): string {
  const separator = url.includes("?") ? "&" : "?"
  const randomStr = Math.random().toString(36).substring(2, 8)
  return `${url}${separator}_t=${Date.now()}&_r=${randomStr}`
}

/**
 * 生成 UUID v4 (兼容性更好的版本)
 */
export function generateUUID(): string {
  // 优先使用标准 API
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }

  // 兼容性回退方案 (使用 getRandomValues)
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    return (([1e7] as unknown as string) + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, (c: string) => {
      const cNum = parseInt(c);
      const randomValues = new Uint8Array(1);
      crypto.getRandomValues(randomValues);
      return (cNum ^ (randomValues[0] & (15 >> (cNum / 4)))).toString(16);
    })
  }

  // 最后的兜底方案 (Math.random)
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0,
      v = c == "x" ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

let clientOpIdSequence = 0

/**
 * Generate a unique opaque operation ID echoed by the server ACK.
 * 生成唯一的客户端操作 ID，由服务端在对应 ACK 中原样回显。
 */
export function generateClientOpId(): string {
  clientOpIdSequence = (clientOpIdSequence + 1) % 0x7fffffff
  return `op-${clientOpIdSequence.toString(36)}-${generateUUID()}`
}

/**
 * =============================================================================
 * 其他 UI 相关 (Other UI)
 * =============================================================================
 */

/**
 * 显示错误消息通知
 */
export const showErrorDialog = function (message: string): void {
  showSyncNotice(message, 2500, { tone: "error" })
}

/**
 * 格式化文件大小
 */
export const formatFileSize = function (bytes: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "0 B"
  const k = 1024
  const sizes = ["B", "KB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"]
  const rawIndex = Math.floor(Math.log(bytes) / Math.log(k))
  const i = Math.min(Math.max(0, rawIndex), sizes.length - 1)
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i]
}
/**
 * 检查版本是否有更新 (支持前导 v/V 及预发布版本比较，如 1.20.12 > 1.20.12-alpha)
 * Check if version is new (handles leading v/V and prerelease vs stable, e.g. 1.20.12 > 1.20.12-alpha)
 */
export const isVersionNew = function (current: string, latest: string): boolean {
  if (!current || !latest) return false
  const normCurrent = current.trim().replace(/^v/i, "")
  const normLatest = latest.trim().replace(/^v/i, "")

  const [currentMain, ...currentPreParts] = normCurrent.split("-")
  const [latestMain, ...latestPreParts] = normLatest.split("-")
  const currentPre = currentPreParts.join("-")
  const latestPre = latestPreParts.join("-")

  const cleanCurrent = currentMain.split(".").map(Number)
  const cleanLatest = latestMain.split(".").map(Number)

  for (let i = 0; i < Math.max(cleanCurrent.length, cleanLatest.length); i++) {
    const v1 = Number.isFinite(cleanCurrent[i]) ? cleanCurrent[i] : 0
    const v2 = Number.isFinite(cleanLatest[i]) ? cleanLatest[i] : 0
    if (v2 > v1) return true
    if (v2 < v1) return false
  }

  // 主版本号相同时，正式版高于预发布版 (e.g. 1.20.12 > 1.20.12-alpha)
  if (currentPre && !latestPre) return true
  if (!currentPre && latestPre) return false
  if (currentPre && latestPre) {
    const p1 = currentPre.split(".")
    const p2 = latestPre.split(".")
    for (let i = 0; i < Math.max(p1.length, p2.length); i++) {
      if (i >= p1.length) return true
      if (i >= p2.length) return false
      const a = p1[i]
      const b = p2[i]
      if (a === b) continue
      const aNum = /^\d+$/.test(a) ? Number(a) : null
      const bNum = /^\d+$/.test(b) ? Number(b) : null
      if (aNum !== null && bNum !== null) return bNum > aNum
      if (aNum !== null) return true
      if (bNum !== null) return false
      return b > a
    }
  }
  return false
}


/**
 * 通知接口定义
 */
export interface SyncNotice {
  setMessage(message: string): void
  hide(): void
}

export type NoticeTone = "info" | "success" | "error" | "warning"

const NOTICE_TONE_ICONS: Record<NoticeTone, string> = {
  info: "info",
  success: "circle-check",
  error: "circle-x",
  warning: "alert-triangle",
}

export interface SyncNoticeOptions {
  /** Semantic tone: controls the default icon and color. // 语义类型：决定默认图标与颜色 */
  tone?: NoticeTone
  /** Leading icon name; pass null to hide. Defaults to the tone icon. // 左侧图标名；传 null 可隐藏，默认按语义类型取图标 */
  icon?: string | null
}

function createNoticeContent(message: string | DocumentFragment, icon: string | null, tone: NoticeTone): { root: HTMLElement; text: HTMLElement } {
  const root = createDiv({ cls: `fns-notice-content is-${tone}` })
  if (icon) {
    const iconEl = createSpan({ cls: "fns-notice-icon", attr: { "aria-hidden": "true" } })
    setIcon(iconEl, icon)
    root.appendChild(iconEl)
  }
  const text = createSpan({ cls: "fns-notice-text" })
  if (typeof message === "string") text.textContent = message
  else text.appendChild(message)
  root.appendChild(text)
  return { root, text }
}

// Only take ownership after a clearly horizontal drag. Leave taps on
// links, native vertical scrolling and pinch gestures to the WebView.
export function enableToastSwipe(toast: HTMLElement, remove: () => void) {
  let drag: { id: number; x: number; y: number; horizontal: boolean } | undefined
  let suppressClick = false
  const reset = () => {
    drag = undefined
    toast.classList.remove("is-swiping")
    toast.setCssProps({ "--fns-swipe-x": "0px" })
  }
  toast.addEventListener("pointerdown", event => {
    if (event.pointerType === "mouse") return
    if (!event.isPrimary) { suppressClick = true; reset(); return }
    suppressClick = false
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, horizontal: false }
  })
  toast.addEventListener("pointermove", event => {
    if (!drag || drag.id !== event.pointerId) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    if (!drag.horizontal) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return
      suppressClick = true
      if (Math.abs(dx) < Math.abs(dy) * 1.4) { reset(); return }
      drag.horizontal = true
      toast.classList.add("is-swiping")
    }
    event.stopPropagation()
    toast.setCssProps({ "--fns-swipe-x": dx + "px" })
  })
  toast.addEventListener("pointercancel", reset)
  toast.addEventListener("pointerup", event => {
    if (!drag || drag.id !== event.pointerId) return
    const dx = event.clientX - drag.x
    const threshold = Math.max(32, Math.min(72, toast.offsetWidth * 0.25))
    if (!drag.horizontal || Math.abs(dx) < threshold) { reset(); return }
    event.stopPropagation()
    drag = undefined
    toast.classList.remove("is-swiping")
    toast.classList.add("is-swiped")
    toast.setCssProps({ "--fns-swipe-x": dx < 0 ? "-100vw" : "100vw" })
    window.setTimeout(remove, 160)
  })
  toast.addEventListener("click", event => {
    if (suppressClick && event.detail) {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  }, true)
}

/**
 * 显示同步状态通知（桌面端用标准 Notice，移动端用右上角小型 toast）
 * Show sync status notification (desktop: standard Notice, mobile: compact floating toast)
 */
export function showSyncNotice(
  message: string | DocumentFragment,
  duration: number = 2500,
  options?: SyncNoticeOptions
): SyncNotice {
  const tone = options?.tone ?? "info"
  const icon = options?.icon === null ? null : (options?.icon ?? NOTICE_TONE_ICONS[tone])
  if (!Platform.isMobile) {
    if (typeof activeDocument === "undefined" || !activeDocument) {
      const notice = new Notice(message, duration)
      return {
        setMessage: (msg: string) => notice.setMessage(msg),
        hide: () => notice.hide(),
      }
    }
    const { root, text } = createNoticeContent(message, icon, tone)
    const fragment = createFragment()
    fragment.appendChild(root)
    const notice = new Notice(fragment, duration)
    return {
      setMessage: (msg: string) => { text.textContent = msg },
      hide: () => notice.hide(),
    }
  }
  const { root, text } = createNoticeContent(message, icon, tone)
  // 移除已有 toast 避免堆叠 / Remove existing toast to avoid stacking
  const existing = activeDocument.querySelector(".fns-mobile-toast")
  if (existing) existing.remove()

  const toast = activeDocument.body.createDiv()
  toast.className = "fns-mobile-toast"
  toast.appendChild(root)

  let hideTimeout: number | null = null
  let isHiding = false

  const startHide = () => {
    if (isHiding) return
    isHiding = true
    if (hideTimeout !== null) {
      window.clearTimeout(hideTimeout)
      hideTimeout = null
    }
    if (toast.parentElement) {
      let removed = false
      const removeToast = () => {
        if (removed) return
        removed = true
        window.clearTimeout(fallbackTimer)
        toast.remove()
      }
      const fallbackTimer = window.setTimeout(removeToast, 400)
      toast.classList.add("fns-mobile-toast-hiding")
      toast.addEventListener("animationend", removeToast, { once: true })
    }
  }

  const dismiss = (event: Event) => {
    const target = event.target
    if (target instanceof Element && target.closest("a, button, input, [role=button]") !== toast) return
    event.stopPropagation()
    event.preventDefault()
    if (hideTimeout !== null) window.clearTimeout(hideTimeout)
    toast.remove()
  }
  enableToastSwipe(toast, () => {
    if (hideTimeout !== null) window.clearTimeout(hideTimeout)
    toast.remove()
  })
  toast.setAttribute("role", "button")
  toast.tabIndex = 0
  toast.addEventListener("click", dismiss)
  toast.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") dismiss(event)
  })

  if (duration > 0) {
    hideTimeout = window.setTimeout(startHide, duration)
  }

  return {
    setMessage: (msg: string) => {
      text.textContent = msg
    },
    hide: () => {
      startHide()
    },
  }
}

/**
/**
 * =============================================================================
 * Token 管理 (Token Management) - 移除加密以增强兼容性
 * =============================================================================
 */

/**
 * 保存 ApiUrl：直接使用 LocalStorage 存储 (Save ApiUrl to LocalStorage)
 */
export async function saveApiUrl(app: App, plugin: FastSync, apiUrl: string): Promise<void> {
  plugin.localStorageManager.setMetadata("apiUrl", apiUrl)
}

/**
 * 获取 ApiUrl：从 LocalStorage 获取 (Load ApiUrl from LocalStorage)
 */
export async function loadApiUrl(app: App, plugin: FastSync, dataJsonApi?: string): Promise<string> {
  const storage = plugin.localStorageManager as typeof plugin.localStorageManager & { hasMetadata?(field: string): boolean }
  const apiUrl = storage.getMetadata("apiUrl")
  // An explicit empty value stored locally is a deliberate clear and must not fall back to an
  // older data.json value; only a missing local key uses the durable fallback.
  // 本地显式空值是用户有意清空，不得回退旧 data.json 值；仅缺键时才使用持久兜底。
  if (typeof storage.hasMetadata === "function" && storage.hasMetadata("apiUrl")) {
    return (apiUrl as string) || ""
  }
  if (!apiUrl && dataJsonApi) {
    return dataJsonApi
  }
  return (apiUrl as string) || ""
}

/**
 * 保存 Vault：直接使用 LocalStorage 存储 (Save Vault name to LocalStorage)
 */
export async function saveVault(app: App, plugin: FastSync, vault: string): Promise<void> {
  plugin.localStorageManager.setMetadata("vault", vault)
}

/**
 * 获取 Vault：从 LocalStorage 获取 (Load Vault name from LocalStorage)
 */
export async function loadVault(app: App, plugin: FastSync, dataJsonVault?: string): Promise<string> {
  const storage = plugin.localStorageManager as typeof plugin.localStorageManager & { hasMetadata?(field: string): boolean }
  const vault = storage.getMetadata("vault")
  // Respect an explicit local clear instead of reviving an older data.json vault name.
  // 尊重本地显式清空，避免旧 data.json 库名复活。
  if (typeof storage.hasMetadata === "function" && storage.hasMetadata("vault")) {
    return (vault as string) || ""
  }
  if (!vault && dataJsonVault) {
    return dataJsonVault
  }
  return (vault as string) || ""
}

/**
 * 保存 自动重定向设置：直接使用 LocalStorage 存储 (Save AutoRedirect setting to LocalStorage)
 */
export async function saveAutoRedirect(app: App, plugin: FastSync, enabled: boolean): Promise<void> {
  plugin.localStorageManager.setMetadata("autoRedirectEnabled", enabled)
}

/**
 * 获取 自动重定向设置：从 LocalStorage 获取，如果不存在默认开启 (Load AutoRedirect setting from LocalStorage, default true)
 */
export async function loadAutoRedirect(app: App, plugin: FastSync, dataJsonEnabled?: boolean): Promise<boolean> {
  const enabled = plugin.localStorageManager.getMetadata("autoRedirectEnabled")
  if (enabled === "") {
    return dataJsonEnabled !== undefined ? dataJsonEnabled : true;
  }
  return enabled === true || enabled === "true"
}

/**
 * 保存 WS连接前探测设置：直接使用 LocalStorage 存储 (Save WsPreProbe setting to LocalStorage)
 */
export async function saveWsPreProbe(app: App, plugin: FastSync, enabled: boolean): Promise<void> {
  plugin.localStorageManager.setMetadata("wsPreProbeEnabled", enabled)
}

/**
 * 获取 WS连接前探测设置：从 LocalStorage 获取 (Load WsPreProbe setting from LocalStorage)
 */
export async function loadWsPreProbe(app: App, plugin: FastSync, dataJsonEnabled?: boolean): Promise<boolean> {
  const enabled = plugin.localStorageManager.getMetadata("wsPreProbeEnabled")
  if (enabled === "" && dataJsonEnabled !== undefined) {
    return dataJsonEnabled
  }
  return enabled === "" || enabled === true || enabled === "true"
}

/**
 * 从任意字符串派生混淆 Key
 */
function hashToKey(val: string): number {
  let hash = 0;
  for (let i = 0; i < val.length; i++) {
    hash = (hash << 5) - hash + val.charCodeAt(i);
    hash &= hash;
  }
  return Math.abs(hash) || 987654321;
}

/**
 * 稳定混淆 Key：不依赖 vault 名/configDir，跨 iCloud 改名恒定。
 * 混淆本非真加密（key 从源码可推），此处目的仅是「不明文落盘」，用固定盐即可，
 * 且能让 data.json 里的 token 在多设备间正常解码（同步兜底所需）。
 */
const STABLE_OBFUSCATION_SALT = "fast-note-sync-stable-obf-v1";
function getStableObfuscationKey(): number {
  return hashToKey(STABLE_OBFUSCATION_SALT);
}

/**
 * 旧版混淆 Key：绑定 vault 显示名。仅用于兼容解码历史 `fns-enc:` 密文。
 * 注意：vault 一旦被 iCloud 改名，此 key 就变了 → 旧密文解出乱码（这正是配置丢失根因之一），
 * 因此新写入一律走稳定 key（fns-enc2:），此函数只在读旧值时兜底。
 */
function getLegacyObfuscationKey(app: App): number {
  return hashToKey(app.vault.getName() + "_" + app.vault.configDir);
}

function xorHex(input: string, key: number): string {
  let result = "";
  for (let i = 0; i < input.length; i++) {
    const charCode = input.charCodeAt(i) ^ (key % 256);
    result += ("0" + charCode.toString(16)).slice(-2);
  }
  return result;
}

function unxorHex(rawHex: string, key: number): string {
  let result = "";
  for (let i = 0; i < rawHex.length; i += 2) {
    const charCode = parseInt(rawHex.substring(i, i + 2), 16) ^ (key % 256);
    result += String.fromCharCode(charCode);
  }
  return result;
}

/**
 * 对 Token 进行混淆加密（稳定 key，跨 vault 改名/多设备恒定），输出 `fns-enc2:` 格式
 */
export function obfuscateToken(app: App, token: string): string {
  if (!token) return "";
  return "fns-enc2:" + xorHex(token, getStableObfuscationKey());
}

/**
 * 解密混淆 Token：
 * - `fns-enc2:` 新格式 → 稳定 key 解码
 * - `fns-enc:`  旧格式 → 旧版 vault 名 key 解码（vault 未改名时可恢复；已改名则为乱码，需重输）
 */
export function deobfuscateToken(app: App, encryptedToken: string): string {
  if (!encryptedToken) return "";
  if (encryptedToken.startsWith("fns-enc2:")) {
    return unxorHex(encryptedToken.substring(9), getStableObfuscationKey());
  }
  if (encryptedToken.startsWith("fns-enc:")) {
    return unxorHex(encryptedToken.substring(8), getLegacyObfuscationKey(app));
  }
  return "";
}

/**
 * 通配符域名匹配 (支持 *.example.com 格式)
 */
export function matchDomainWildcard(domain: string, pattern: string): boolean {
  const d = domain.toLowerCase().trim();
  const p = pattern.toLowerCase().trim();
  if (d === p) return true;
  if (p.startsWith("*.")) {
    const suffix = p.substring(1); // e.g. .example.com
    return d.endsWith(suffix) || d === p.substring(2);
  }
  return false;
}

/**
 * 检查是否允许重定向至目标 URL
 */
export function isAllowedRedirect(originalUrl: string, targetUrl: string, whitelistString: string): boolean {
  try {
    const original = new URL(originalUrl);
    const target = new URL(targetUrl);

    // 仅允许 http:/https: 协议，拒绝其他协议及 https -> http 降级
    if (
      (original.protocol !== "http:" && original.protocol !== "https:") ||
      (target.protocol !== "http:" && target.protocol !== "https:")
    ) {
      return false;
    }
    if (original.protocol === "https:" && target.protocol === "http:") {
      return false;
    }

    const originalHost = original.hostname.toLowerCase();
    const targetHost = target.hostname.toLowerCase();
    if (originalHost === targetHost) return true; // 相同域名始终允许

    if (!whitelistString) return false;

    const patterns = whitelistString
      .split(/[\n,;]+/)
      .map(p => p.trim())
      .filter(Boolean);

    return patterns.some(pattern => matchDomainWildcard(targetHost, pattern));
  } catch {
    return false;
  }
}

/**
 * 保存 ApiToken：采用混淆加密存储
 */
export async function saveApiToken(app: App, plugin: FastSync, token: string): Promise<void> {
  dump(`[ApiToken] Saving token (length: ${token?.length}) to LocalStorage...`)
  const encrypted = obfuscateToken(app, token);
  plugin.localStorageManager.setMetadata("apiToken", encrypted)
  dump("[ApiToken] Saved to LocalStorage (obfuscated)")
}

/**
 * 获取 ApiToken：从 LocalStorage 获取，支持向前兼容与自动升级混淆加密
 */
export async function loadApiToken(app: App, plugin: FastSync, dataJsonToken?: string): Promise<string> {
  // 1. 优先尝试从 LocalStorage 获取
  const storage = plugin.localStorageManager as typeof plugin.localStorageManager & { hasMetadata?(field: string): boolean }
  let token = storage.getMetadata("apiToken") as string;
  const explicitLocal = typeof storage.hasMetadata === "function" && storage.hasMetadata("apiToken")

  // An explicit empty local token means the user cleared it; never restore a stale data.json token.
  // 本地显式空令牌表示用户已清空，不得恢复旧 data.json 令牌。
  if (!explicitLocal && !token && dataJsonToken) {
    token = dataJsonToken;
  }

  if (token) {
    // 如果是旧的 SafeStorage 加密格式，由于已移除特性，将无法解密。
    if (token.startsWith("encrypted:")) {
      dump("[ApiToken] Found legacy encrypted token, but SafeStorage is removed. Please re-input token.");
      return "";
    }

    // 新版稳定混淆格式：直接解码
    if (token.startsWith("fns-enc2:")) {
      return deobfuscateToken(app, token);
    }

    // 旧版 vault 名混淆格式：解码后自动升级为稳定格式（vault 未改名时可恢复，已改名则解出乱码，用户需重输）
    if (token.startsWith("fns-enc:")) {
      const decoded = deobfuscateToken(app, token);
      if (decoded) {
        dump("[ApiToken] Migrating legacy vault-keyed token to stable obfuscation...");
        void saveApiToken(app, plugin, decoded);
      }
      return decoded;
    }

    // 否则，说明是历史保存的明文 Token：
    // 1. 兼容性读取
    const plainToken = token;
    dump("[ApiToken] Found legacy plain text token, automatically upgrading to obfuscated storage...");
    // 2. 自动将其安全升级保存
    void saveApiToken(app, plugin, plainToken);
    return plainToken;
  }

  dump("[ApiToken] No token found in any storage")
  return ""
}

/**
 * 安全地将未知类型转换为字符串，避免 [object Object]
 * Safely convert unknown to string, avoiding [object Object]
 */
export function safeStringify(value: unknown): string {
  if (value === null) return "null"
  if (value === undefined) return "undefined"
  const isErrorLike =
    value instanceof Error ||
    (typeof value === "object" &&
      (Object.prototype.toString.call(value) === "[object Error]" ||
        (typeof (value as { message?: unknown }).message === "string" &&
          typeof (value as { stack?: unknown }).stack === "string")))
  if (isErrorLike) {
    const errObj = value as { name?: unknown; message?: unknown; stack?: unknown }
    const name = typeof errObj.name === "string" ? errObj.name : "Error"
    const message = typeof errObj.message === "string" ? errObj.message : ""
    const stack = typeof errObj.stack === "string" ? errObj.stack : undefined
    try {
      return JSON.stringify({ name, message, stack })
    } catch {
      return `${name}: ${message}`
    }
  }
  if (typeof value === "function") {
    return String(value)
  }
  if (typeof value === "object") {
    try {
      return JSON.stringify(value)
    } catch {
      return "[Unserializable]"
    }
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || typeof value === "symbol" || typeof value === "bigint") {
    return String(value)
  }
  return ""
}

/**
 * 检查错误是否为大小写冲突错误，如果是，则获取本地实际路径并高亮弹窗提示用户
 * Check if the error is a case-sensitivity conflict; if so, find the actual local path and prompt the user.
 *
 * @param error 捕获到的错误 / The caught error
 * @param relativePath 期望写入的文件/文件夹路径 / The expected file or folder path to write
 * @param plugin 插件实例 / The plugin instance
 * @param typeSync 同步的类型（如：'NoteModify' | 'FileDownload' | 'ConfigModify' | 'ConfigMtime'） / The sync type for logging
 * @returns boolean 如果是大小写冲突且已提示用户，返回 true；否则返回 false / Returns true if a case conflict was detected and notified; otherwise false.
 */
export const checkAndNotifyCaseConflict = function (
  error: unknown,
  relativePath: string,
  plugin: FastSync,
  typeSync: 'NoteModify' | 'NoteMtime' | 'NoteRename' | 'FileDownload' | 'FileMtime' | 'FileRename' | 'FolderModify' | 'FolderRename' | 'ConfigModify' | 'ConfigMtime'
): boolean {
  const errorMessage = error instanceof Error ? error.message : String(error);
  
  if (errorMessage.toLowerCase().includes("already exists")) {
    const normalizedPath = normalizePath(relativePath);
    const lowerPath = normalizedPath.toLowerCase();
    const files = plugin.app.vault.getAllLoadedFiles();
    const matchedFile = files.find(f => f.path.toLowerCase() === lowerPath);

    if (matchedFile && matchedFile.path !== normalizedPath) {
      const typeLabel = typeSync.startsWith('File') ? $('ui.log.category_attachment') : typeSync.startsWith('Config') ? $('ui.log.category_config') : typeSync.startsWith('Folder') ? $('ui.log.category_folder') : $('ui.log.category_note');
      const noticeMsg = $('ui.status.case_conflict.title', { type: typeLabel, expectedPath: normalizedPath, actualPath: matchedFile.path });
      showSyncNotice(noticeMsg, 15000, { tone: "warning" }); // 提示持续 15 秒 / Duration of 15 seconds
      SyncLogManager.getInstance().addLog('receive', typeSync, $('ui.status.case_conflict.log', { actualPath: matchedFile.path }), 'error', relativePath);
      return true;
    }
  }
  return false;
}

// PR #333: 同一插件/连接会话中每条失败路径只通知一次；重试仍逐次保留同步错误日志。
// Notify each failed path once per session; retries still record every error in the sync log.
const notifiedSyncFailures = new WeakMap<FastSync, Set<string>>();

export const clearNotifiedSyncFailures = function (plugin: FastSync): void {
  notifiedSyncFailures.delete(plugin);
};

export const notifySyncFailureOnce = function (plugin: FastSync, path: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const key = normalizePath(path) || path;
  let notifiedPaths = notifiedSyncFailures.get(plugin);
  if (!notifiedPaths) {
    notifiedPaths = new Set();
    notifiedSyncFailures.set(plugin, notifiedPaths);
  }
  if (!notifiedPaths.has(key)) {
    notifiedPaths.add(key);
    showSyncNotice(`${$("ui.status.failed")}: ${path}\n${message}`, 15000, { tone: "error" });
  }
};

// Bound both read count and estimated bytes. A single oversized item can
// progress alone, including when a range read needs the full-read fallback.
export function hashQueue(plugin: FastSync) {
  const running = new Set<Promise<void>>();
  let bytes = 0, slowUntil = 0;
  const nav: (Navigator & { deviceMemory?: number }) | undefined =
    typeof window !== "undefined" ? window.navigator : undefined;
  const small = (typeof Platform !== "undefined" && Platform.isMobile) || (nav?.hardwareConcurrency ?? 8) <= 2 || (nav?.deviceMemory ?? 8) <= 4;
  const budget = (small ? 6 : 16) * 1024 * 1024;
  async function schedule(size: number, work: () => Promise<void>) {
    const cost = Math.max(1, size);
    const limit = () => plugin.smartSync?.editing() || Date.now() < slowUntil ? 1 : small ? 2 : 4;
    while (running.size && (running.size >= limit() || bytes + cost > budget)) await Promise.race(running);
    const start = Date.now();
    bytes += cost;
    const task = work().finally(() => {
      if (Date.now() - start > 250) slowUntil = Date.now() + 1000;
      running.delete(task);
      bytes -= cost;
    });
    running.add(task);
    if (running.size >= limit() || bytes >= budget) await Promise.race(running);
  }
  return { schedule, drain: () => Promise.all(running) };
}
