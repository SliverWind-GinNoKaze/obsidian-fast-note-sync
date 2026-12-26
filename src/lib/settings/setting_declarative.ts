import { App, Component, MarkdownRenderer, Setting, type SettingDefinitionGroup, type SettingDefinitionRender, type SettingGroup } from "obsidian";

/**
 * Declarative setting definition with a stable unique identifier for tab grouping and tests.
 * 带稳定唯一标识的声明式设置项定义，用于选项卡分组与测试索引验证。
 */
export interface DeclarativeSettingDef extends SettingDefinitionRender {
  id: string;
}

/**
 * Declarative setting group with an optional identifier for testing and diagnostics.
 * 带可选标识的声明式设置分组定义。
 */
export interface DeclarativeSettingGroup extends SettingDefinitionGroup {
  id?: string;
}

/**
 * Row-level context shared across Obsidian 1.13+ declarative rendering and legacy display() fallback.
 * 在 Obsidian 1.13+ 声明式渲染与旧版 display() 回退之间共享的行级渲染上下文。
 */
export interface DeclarativeRowContext {
  app: App;
  component: Component;
  renderDescWithBreaks: (el: HTMLElement, desc: string) => void;
  /**
   * Registers a row cleanup callback for legacy imperative rendering.
   * 为旧版命令式渲染注册行级资源清理回调。
   */
  registerCleanup?: (cleanup: () => void) => void;
  /**
   * Binds a rendered setting row to its declarative tab group for tab visibility and search jump auto-switching.
   * 将已渲染的设置行绑定到所属声明式选项卡分组，用于标签显隐同步与全局搜索跳转自动切 Tab。
   */
  bindDeclarativeRow?: (tabId: string, setting: Setting, group?: SettingGroup) => (() => void) | void;
}

/**
 * Options for building a declarative SettingDefinitionRender item compatible with both Obsidian 1.13+ and legacy display().
 * 用于构建同时兼容 Obsidian 1.13+ 声明式 API 与旧版 display() 的设置项配置。
 */
export interface RenderedSettingDefOptions {
  /**
   * Stable unique identifier among sibling settings.
   * 同级设置项中的稳定唯一标识。
   */
  id: string;
  /**
   * Localized display name used for rendering and global search indexing.
   * 用于渲染和全局搜索索引的本地化名称。
   */
  name: string;
  /**
   * Raw Markdown/HTML description rendered into `.setting-item-description` and sanitized for search.
   * 原始 Markdown/HTML 描述文本，渲染时使用 MarkdownRenderer，索引时自动清洗为纯文本。
   */
  rawDesc?: string;
  /**
   * Explicit plain-text description for search indexing (overrides sanitized `rawDesc`).
   * 显式指定的纯文本搜索描述（设置后优先于 `rawDesc` 的清洗结果）。
   */
  searchDesc?: string;
  /**
   * Whether to render `rawDesc` via MarkdownRenderer (defaults to true when `rawDesc` is provided).
   * 是否使用 MarkdownRenderer 渲染 `rawDesc`（提供 `rawDesc` 时默认为 true）。
   */
  useMarkdownDesc?: boolean;
  /**
   * Controls row visibility and search visibility.
   * 控制设置项的渲染显隐与搜索可见性。
   */
  visible?: boolean | (() => boolean);
  /**
   * Controls whether the item is indexed by global settings search (defaults to true).
   * 控制该项是否被全局设置搜索索引（默认为 true）。
   */
  searchable?: boolean | (() => boolean);
  /**
   * When true, styles the row as a full-width custom container and hides default info/control slots.
   * 为 true 时将整行作为自定义全宽容器渲染，并隐藏默认的 info/control 占位区域。
   */
  customBlock?: boolean;
  /**
   * Imperatively attaches controls or custom UI onto the provided Setting instance.
   * Optionally returns a cleanup callback executed when the row is torn down.
   * 在传入的 Setting 实例上挂载控件或自定义界面；可返回行销毁时执行的清理回调。
   */
  configure: (setting: Setting, rowCtx: DeclarativeRowContext, group?: SettingGroup) => void | (() => void);
}

/**
 * Converts a Markdown/HTML setting description into clean plain text for Obsidian global settings search indexing.
 * 将包含 Markdown/HTML 的设置描述清洗为纯文本，供 Obsidian 全局设置搜索索引。
 * @param rawDesc Raw localized description string / 原始本地化描述字符串
 * @param configDir Active Obsidian vault config directory (e.g. ".obsidian") / 当前库配置目录（如 ".obsidian"）
 * @returns Clean single-line plain text suitable for search indexing / 适用于搜索索引的干净纯文本
 */
export function toPlainSearchDesc(rawDesc: string, configDir: string = ""): string {
  if (!rawDesc) return "";
  const resolved = configDir ? rawDesc.replace(/\$\{configDir\}/g, configDir) : rawDesc;
  return resolved
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    // Remove Markdown table divider rows such as `| --- | --- |`.
    // 移除 Markdown 表格分隔行（如 `| --- | --- |`）。
    .replace(/^\s*\|[\s:|-]+\|\s*$/gm, " ")
    .replace(/\|/g, " ")
    // Strip common inline Markdown syntax while preserving inner text.
    // 剥离常见行内 Markdown 标记同时保留正文。
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Renders Markdown-formatted description text with `${configDir}` substitution into a setting item's description element.
 * 将支持 `${configDir}` 占位符的 Markdown 描述渲染到设置项描述区域。
 */
export function renderDescWithBreaks(app: App, component: Component, el: HTMLElement, desc: string): void {
  const descEl = el.querySelector<HTMLElement>(".setting-item-description");
  if (!descEl) return;
  descEl.empty();
  descEl.addClass("fns-setting-desc-markdown");
  const configDir = app?.vault?.configDir || "";
  const finalDesc = configDir ? desc.replace(/\$\{configDir\}/g, configDir) : desc;
  void MarkdownRenderer.render(app, finalDesc, descEl, "", component);
}

const customBlockDefs = new WeakSet<SettingDefinitionRender>();

/**
 * Checks whether a declarative setting definition renders as a full-width custom block.
 * 检查指定声明式设置项是否为自定义全宽容器块（不套外层卡片样式）。
 */
export function isCustomBlockDef(def: SettingDefinitionRender): boolean {
  return customBlockDefs.has(def);
}

/**
 * Creates a DeclarativeSettingDef item with row-scoped Component lifecycle and search-jump tab binding.
 * 创建具备行级 Component 生命周期管理与搜索跳转自动切 Tab 绑定的声明式设置项。
 * @param ctx Shared declarative row context / 共享的声明式行上下文
 * @param tabId Owning tab identifier / 所属选项卡标识
 * @param options Declarative setting item options / 声明式设置项配置
 * @returns Declarative setting definition / 声明式渲染设置项对象
 */
export function buildRenderedSettingDef(
  ctx: DeclarativeRowContext,
  tabId: string,
  options: RenderedSettingDefOptions,
): DeclarativeSettingDef {
  const configDir = ctx.app?.vault?.configDir || "";
  const resolvedSearchDesc =
    options.searchDesc !== undefined
      ? options.searchDesc
      : options.rawDesc !== undefined
        ? toPlainSearchDesc(options.rawDesc, configDir)
        : undefined;

  const def: DeclarativeSettingDef = {
    id: options.id,
    name: options.name,
    ...(resolvedSearchDesc !== undefined ? { desc: resolvedSearchDesc } : {}),
    ...(options.visible !== undefined ? { visible: options.visible } : {}),
    ...(options.searchable !== undefined ? { searchable: options.searchable } : {}),
    render: (setting: Setting, group: SettingGroup) => {
      const cleanups: Array<() => void> = [];

      // Bind row to its declarative tab group (visibility sync & search-jump scrollIntoView hook).
      // 将当前行绑定到所属声明式选项卡分组（同步显隐与搜索跳转自动切 Tab 钩子）。
      const unbindRow = ctx.bindDeclarativeRow?.(tabId, setting, group);
      if (typeof unbindRow === "function") {
        cleanups.push(unbindRow);
      }

      // Create an isolated Component per row so MarkdownRenderer and child editors clean up reliably
      // even when Obsidian 1.13+ skips legacy display().
      // 为每行创建独立的 Component，确保在 Obsidian 1.13+ 跳过旧版 display() 时也能正确加载与卸载。
      const rowComponent = new Component();
      rowComponent.load();
      cleanups.push(() => rowComponent.unload());

      const rowCtx: DeclarativeRowContext = {
        ...ctx,
        component: rowComponent,
        renderDescWithBreaks: (el, desc) => renderDescWithBreaks(ctx.app, rowComponent, el, desc),
      };

      if (options.searchable === false && setting.settingEl.dataset) {
        setting.settingEl.dataset.searchable = "false";
      }

      if (options.customBlock) {
        setting.settingEl.addClass("fns-setting-custom-block");
        setting.infoEl.addClass("fns-hidden");
        setting.controlEl.addClass("fns-hidden");
      } else if (options.rawDesc !== undefined && options.useMarkdownDesc !== false) {
        renderDescWithBreaks(ctx.app, rowComponent, setting.settingEl, options.rawDesc);
      }

      const customCleanup = options.configure(setting, rowCtx, group);
      if (typeof customCleanup === "function") {
        cleanups.push(customCleanup);
      }

      return () => {
        for (let i = cleanups.length - 1; i >= 0; i--) {
          try {
            cleanups[i]();
          } catch {
            // Ignore cleanup errors for already-detached elements.
            // 忽略已分离元素的清理异常。
          }
        }
      };
    },
  };

  if (options.customBlock) {
    customBlockDefs.add(def);
  }

  return def;
}

/**
 * Renders declarative SettingDefinitionRender items into an imperative container for Obsidian < 1.13.0 fallback.
 * 将声明式 SettingDefinitionRender 列表渲染到命令式容器中，作为 Obsidian < 1.13.0 的兼容回退。
 * @param defs Declarative setting definitions for a tab / 某选项卡的声明式设置项列表
 * @param ctx Shared declarative row context / 共享的声明式行上下文
 * @param containerEl Target container element / 目标容器元素
 */
export function renderDefinitionsLegacy(
  defs: DeclarativeSettingDef[],
  ctx: DeclarativeRowContext,
  containerEl: HTMLElement,
): void {
  for (const def of defs) {
    const isVisible = typeof def.visible === "function" ? def.visible() : def.visible !== false;
    if (!isVisible) continue;

    const setting = new Setting(containerEl).setName(def.name);
    if (typeof def.desc === "string" && def.desc) {
      setting.setDesc(def.desc);
    }
    const cleanup = def.render(setting, undefined as unknown as SettingGroup);
    if (typeof cleanup === "function") {
      ctx.registerCleanup?.(cleanup);
    }
  }
}
