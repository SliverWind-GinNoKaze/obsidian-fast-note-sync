import { App, Component, MarkdownRenderer, Modal, Platform, setIcon, TFile } from "obsidian";
import { EditorState, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, lineNumbers } from "@codemirror/view";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { showSyncNotice } from "../lib/utils/helpers";
import { resolveConflictWithContent } from "../lib/ui/conflict_resolution";

type PreviewMode = "diff" | "rendered";

interface ConflictHunk {
  localLine: number;
  remoteLine: number;
  localDiffIdx: number;
  remoteDiffIdx: number;
}

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdx"]);

function isMarkdownPath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return MARKDOWN_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

const setJumpLineEffect = StateEffect.define<number | null>();

function createLineHighlightExtension(diffLines: Set<number>) {
  const diffDeco = Decoration.line({ class: "fns-cm-diff-line" });
  const jumpDeco = Decoration.line({ class: "fns-cm-jump-line" });

  return StateField.define<DecorationSet>({
    create(state) {
      const builder = new RangeSetBuilder<Decoration>();
      const sorted = [...diffLines].filter(n => n >= 1 && n <= state.doc.lines).sort((a, b) => a - b);
      for (const lineNum of sorted) {
        builder.add(state.doc.line(lineNum).from, state.doc.line(lineNum).from, diffDeco);
      }
      return builder.finish();
    },
    update(deco, tr) {
      let jumpLine: number | null | undefined;
      for (const effect of tr.effects) {
        if (effect.is(setJumpLineEffect)) {
          jumpLine = effect.value;
        }
      }
      if (jumpLine === undefined && !tr.docChanged) return deco;
      const builder = new RangeSetBuilder<Decoration>();
      const lineSet = new Map<number, Decoration>();
      for (const n of diffLines) {
        if (n >= 1 && n <= tr.state.doc.lines) lineSet.set(n, diffDeco);
      }
      if (jumpLine !== null && jumpLine !== undefined && jumpLine >= 1 && jumpLine <= tr.state.doc.lines) {
        lineSet.set(jumpLine, jumpDeco);
      }
      for (const lineNum of [...lineSet.keys()].sort((a, b) => a - b)) {
        const lineFrom = tr.state.doc.line(lineNum).from;
        builder.add(lineFrom, lineFrom, lineSet.get(lineNum)!);
      }
      return builder.finish();
    },
    provide: f => EditorView.decorations.from(f),
  });
}

function createCodeMirrorTheme(readOnly: boolean) {
  return EditorView.theme({
    "&": {
      height: "100%",
      fontSize: "12.5px",
      backgroundColor: "var(--background-primary)",
      color: "var(--text-normal)",
    },
    ".cm-scroller": {
      overflow: "auto",
      fontFamily: "var(--font-monospace)",
      lineHeight: "1.6",
    },
    ".cm-content": {
      padding: "8px 10px",
      caretColor: readOnly ? "transparent" : "var(--text-normal)",
    },
    ".cm-gutters": {
      backgroundColor: "var(--background-secondary)",
      color: "var(--text-faint)",
      borderRight: "1px solid var(--background-modifier-border)",
      minWidth: "38px",
      userSelect: "none",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "var(--background-modifier-hover)",
      color: "var(--text-normal)",
    },
    ".cm-activeLine": {
      backgroundColor: "rgba(var(--interactive-accent-rgb), 0.06)",
    },
    ".cm-line.fns-cm-diff-line": {
      backgroundColor: "rgba(0, 180, 90, 0.12)",
    },
    ".cm-line.fns-cm-jump-line": {
      backgroundColor: "rgba(var(--interactive-accent-rgb), 0.22)",
      boxShadow: "inset 3px 0 0 var(--interactive-accent)",
    },
  });
}

/**
 * ConflictResolveModal provides a 3-column conflict resolution workspace with:
 * - Diff view + Rendered Preview (MarkdownRenderer for Markdown files, CodeMirror 6 EditorView for code files)
 * - Editable CodeMirror 6 merged editor with line numbers
 * - Automatic jump-to-first-problem-line on open, mode toggle, and mobile tab switch
 * - Clean responsive desktop & mobile layouts
 */
export class ConflictResolveModal extends Modal {
  private plugin: FastSync;
  private file: TFile;
  private localContent: string;
  private serverContent: string;
  private baseContent: string;
  private serverHash: string;
  private isMarkdown: boolean;

  private mergedContent: string;
  private mergedEditorView: EditorView | null = null;
  private localCodeView: EditorView | null = null;
  private remoteCodeView: EditorView | null = null;
  private editorContainerEl: HTMLElement | null = null;
  private renderComponent: Component | null = null;

  private previewMode: PreviewMode = "diff";
  private hunks: ConflictHunk[] = [];
  private activeHunkIdx: number = 0;
  private activeTabIdx: number = 0;
  private resolved: boolean = false;

  private localDiffScrollEl: HTMLDivElement | null = null;
  private remoteDiffScrollEl: HTMLDivElement | null = null;
  private localPreviewEl: HTMLDivElement | null = null;
  private remotePreviewEl: HTMLDivElement | null = null;
  private localRenderedReady = false;
  private remoteRenderedReady = false;

  private localDiffLines: DiffLine[] = [];
  private remoteDiffLines: DiffLine[] = [];
  private localChangedLineSet = new Set<number>();
  private remoteChangedLineSet = new Set<number>();
  private hunkLabelEl: HTMLElement | null = null;

  public static activePaths: Set<string> = new Set();

  constructor(
    app: App,
    plugin: FastSync,
    file: TFile,
    localContent: string,
    serverContent: string,
    baseContent: string,
    serverHash: string,
    private readonly conflictScope: number
  ) {
    super(app);
    this.plugin = plugin;
    this.file = file;
    this.localContent = localContent;
    this.serverContent = serverContent;
    this.baseContent = baseContent;
    this.serverHash = serverHash;
    this.mergedContent = localContent;
    this.isMarkdown = isMarkdownPath(file.path);
  }

  onOpen() {
    ConflictResolveModal.activePaths.add(this.file.path);
    this.renderComponent = new Component();
    this.renderComponent.load();

    this.containerEl.addClass("note-history-modal");
    this.modalEl.addClass("conflict-resolve-modal");
    if (Platform.isMobile || document.body.classList.contains("is-mobile")) {
      this.modalEl.addClass("is-mobile");
    }

    const { contentEl, titleEl } = this;
    titleEl.empty();
    titleEl.createSpan({ cls: "conflict-title-main", text: $("ui.conflict.modal_title") || "冲突解决" });
    titleEl.createSpan({
      cls: "title-path",
      text: this.file.path,
      attr: { title: this.file.path },
    });

    const container = contentEl.createDiv({ cls: "conflict-resolve-container" });

    // Compute diffs and problem hunk line numbers
    this.localDiffLines = computeDiffLines(this.baseContent || "", this.localContent);
    this.remoteDiffLines = computeDiffLines(this.baseContent || "", this.serverContent);
    this.hunks = computeConflictHunks(this.localContent, this.serverContent, this.localDiffLines, this.remoteDiffLines);
    this.localChangedLineSet = collectChangedLines(this.localDiffLines, this.hunks.map(h => h.localLine));
    this.remoteChangedLineSet = collectChangedLines(this.remoteDiffLines, this.hunks.map(h => h.remoteLine));

    // Compact description bar (desktop only; hidden on mobile to maximize viewport)
    container.createDiv({
      cls: "conflict-resolve-desc",
      text: $("ui.conflict.modal_desc") || "本地版本和远端版本为只读对照，请在最右侧的「冲突解决版本」中编辑出最终内容，然后点击下方「解决冲突」进行保存和提交。"
    });

    // Top toolbar: Problem-line Hunk Navigator + View Mode Switcher (Diff vs MarkdownRenderer / CodeMirror)
    const toolbar = container.createDiv({ cls: "conflict-resolve-toolbar" });
    const navGroup = toolbar.createDiv({ cls: "conflict-hunk-nav" });

    const prevBtn = navGroup.createEl("button", {
      cls: "conflict-nav-btn",
      attr: { type: "button", title: "上一处差异", "aria-label": "上一处差异" },
    });
    setIcon(prevBtn, "chevron-up");

    this.hunkLabelEl = navGroup.createSpan({ cls: "conflict-hunk-label" });

    const nextBtn = navGroup.createEl("button", {
      cls: "conflict-nav-btn",
      attr: { type: "button", title: "下一处差异", "aria-label": "下一处差异" },
    });
    setIcon(nextBtn, "chevron-down");

    prevBtn.addEventListener("click", () => this.stepHunk(-1));
    nextBtn.addEventListener("click", () => this.stepHunk(1));
    if (this.hunks.length <= 1) {
      prevBtn.disabled = this.hunks.length === 0;
      nextBtn.disabled = this.hunks.length === 0;
    }

    const modeGroup = toolbar.createDiv({ cls: "conflict-mode-switch" });
    const diffModeBtn = modeGroup.createEl("button", {
      cls: "conflict-mode-btn is-active",
      text: "差异对比",
      attr: { type: "button" },
    });
    const renderModeBtn = modeGroup.createEl("button", {
      cls: "conflict-mode-btn",
      text: this.isMarkdown ? "Markdown 预览" : "代码视图",
      attr: { type: "button" },
    });

    const setPreviewMode = (mode: PreviewMode) => {
      if (this.previewMode === mode) {
        this.jumpToActiveHunk();
        return;
      }
      this.previewMode = mode;
      diffModeBtn.toggleClass("is-active", mode === "diff");
      renderModeBtn.toggleClass("is-active", mode === "rendered");
      this.applyPreviewMode();
    };
    diffModeBtn.addEventListener("click", () => setPreviewMode("diff"));
    renderModeBtn.addEventListener("click", () => setPreviewMode("rendered"));

    // Mobile & narrow-desktop tab bar
    const tabBar = container.createDiv({ cls: "conflict-resolve-tab-bar" });
    const diffWrap = container.createDiv({ cls: "conflict-resolve-diff-wrap" });

    // Column 1: Local Version (Diff + Rendered Preview)
    const localCol = this.createCompareColumn(
      diffWrap,
      "local",
      $("ui.conflict.local_title") || "本地版本",
      this.localDiffLines,
      $("ui.conflict.use_local") || "使用本地→",
      () => this.setMergedContent(this.localContent, true)
    );
    this.localDiffScrollEl = localCol.diffScrollEl;
    this.localPreviewEl = localCol.previewEl;

    // Column 2: Remote Version (Diff + Rendered Preview)
    const remoteCol = this.createCompareColumn(
      diffWrap,
      "remote",
      $("ui.conflict.server_title") || "远端版本",
      this.remoteDiffLines,
      $("ui.conflict.use_remote") || "使用远端→",
      () => this.setMergedContent(this.serverContent, true)
    );
    this.remoteDiffScrollEl = remoteCol.diffScrollEl;
    this.remotePreviewEl = remoteCol.previewEl;

    // Column 3: Merged Content Editor (CodeMirror 6)
    this.createEditorColumn(diffWrap);

    // Tab switching (mobile / narrow screens)
    const colEls = Array.from(diffWrap.children) as HTMLElement[];
    const tabLabels = [
      $("ui.conflict.local_title") || "本地版本",
      $("ui.conflict.server_title") || "远端版本",
      $("ui.conflict.final_title") || "解决冲突内容",
    ];
    const tabBtns: HTMLElement[] = [];

    const setActiveTab = (idx: number) => {
      this.activeTabIdx = idx;
      tabBtns.forEach((btn, i) => btn.toggleClass("is-active", i === idx));
      colEls.forEach((col, i) => col.toggleClass("tab-active", i === idx));
      window.requestAnimationFrame(() => this.jumpToActiveHunk());
    };

    tabLabels.forEach((label, idx) => {
      const btn = tabBar.createEl("button", { text: label, cls: "conflict-tab-btn", attr: { type: "button" } });
      tabBtns.push(btn);
      btn.addEventListener("click", () => setActiveTab(idx));
    });

    // Default to Local Version on narrow/mobile screens so user immediately inspects the problem line
    setActiveTab(0);

    // Synchronized scrolling between Local & Remote diff columns
    this.bindDiffScrollSync();

    // Bottom Actions Bar
    const actionEl = container.createDiv({ cls: "conflict-resolve-actions" });

    const cancelBtn = actionEl.createEl("button", {
      text: $("ui.button.cancel") || "稍后处理",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => this.close());

    const resolveBtn = actionEl.createEl("button", {
      text: $("ui.conflict.menu_item") || "解决冲突",
      cls: "mod-cta",
      attr: { type: "button" },
    });

    const handleResolve = async () => {
      if (this.resolved) return;
      if (!this.plugin.websocket?.isAuth || !this.plugin.websocket?.isConnected()) {
        showSyncNotice($("ui.conflict.offline_error"), 4000, { tone: "error" });
        return;
      }

      this.resolved = true;
      resolveBtn.disabled = true;
      cancelBtn.disabled = true;

      const loaderSpan = resolveBtn.createSpan({ cls: "fns-btn-loader" });
      setIcon(loaderSpan, "loader-2");
      resolveBtn.prepend(loaderSpan);

      try {
        const finalContent = this.getMergedContent();
        const filePath = this.file.path;

        const lockResult = await resolveConflictWithContent(this.plugin, {
          path: filePath,
          scope: this.conflictScope,
          file: this.file,
          localContent: this.localContent,
          serverContent: this.serverContent,
          baseContent: this.baseContent,
          serverHash: this.serverHash,
        }, finalContent);

        if (lockResult !== "sent") {
          showSyncNotice(lockResult === "offline" ? $("ui.conflict.offline_error") : $("ui.conflict.action_failed"), 4000, { tone: "error" });
          this.resolved = false;
          loaderSpan.remove();
          resolveBtn.disabled = false;
          cancelBtn.disabled = false;
          return;
        }
        this.close();
      } catch (err) {
        console.error("Failed to resolve conflict:", err);
        showSyncNotice($("ui.conflict.action_failed"), 4000, { tone: "error" });
        this.resolved = false;
        loaderSpan.remove();
        resolveBtn.disabled = false;
        cancelBtn.disabled = false;
      }
    };
    resolveBtn.addEventListener("click", () => {
      void handleResolve();
    });

    this.updateHunkLabel();
    // Immediately jump to the first problem line once DOM layout settles
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        this.jumpToActiveHunk();
      });
    });
  }

  private getMergedContent(): string {
    return this.mergedEditorView ? this.mergedEditorView.state.doc.toString() : this.mergedContent;
  }

  private setMergedContent(content: string, flash = false): void {
    this.mergedContent = content;
    if (this.mergedEditorView) {
      this.mergedEditorView.dispatch({
        changes: { from: 0, to: this.mergedEditorView.state.doc.length, insert: content },
      });
    }
    if (flash) this.triggerFlashEffect();
  }

  private updateHunkLabel(): void {
    if (!this.hunkLabelEl) return;
    if (this.hunks.length === 0) {
      this.hunkLabelEl.setText("无行级差异");
      return;
    }
    const h = this.hunks[this.activeHunkIdx] ?? this.hunks[0];
    this.hunkLabelEl.setText(`差异 ${this.activeHunkIdx + 1}/${this.hunks.length} · L${h.localLine}`);
  }

  private stepHunk(delta: number): void {
    if (this.hunks.length === 0) return;
    this.activeHunkIdx = (this.activeHunkIdx + delta + this.hunks.length) % this.hunks.length;
    this.updateHunkLabel();
    this.jumpToActiveHunk();
  }

  private applyPreviewMode(): void {
    const showRendered = this.previewMode === "rendered";
    this.localDiffScrollEl?.toggleClass("fns-is-hidden", showRendered);
    this.remoteDiffScrollEl?.toggleClass("fns-is-hidden", showRendered);
    this.localPreviewEl?.toggleClass("fns-is-hidden", !showRendered);
    this.remotePreviewEl?.toggleClass("fns-is-hidden", !showRendered);

    if (showRendered) {
      void this.ensureRenderedPreviews().then(() => {
        window.requestAnimationFrame(() => this.jumpToActiveHunk());
      });
    } else {
      window.requestAnimationFrame(() => this.jumpToActiveHunk());
    }
  }

  private async ensureRenderedPreviews(): Promise<void> {
    if (this.isMarkdown) {
      const tasks: Promise<void>[] = [];
      if (!this.localRenderedReady && this.localPreviewEl && this.renderComponent) {
        this.localRenderedReady = true;
        this.localPreviewEl.empty();
        this.localPreviewEl.addClass("markdown-preview-view", "markdown-rendered", "conflict-md-preview");
        const annotatedLocal = injectMarkdownAnchors(this.localContent, this.hunks.map((h, i) => ({ idx: i, line: h.localLine })));
        tasks.push(MarkdownRenderer.render(this.app, annotatedLocal, this.localPreviewEl, this.file.path, this.renderComponent));
      }
      if (!this.remoteRenderedReady && this.remotePreviewEl && this.renderComponent) {
        this.remoteRenderedReady = true;
        this.remotePreviewEl.empty();
        this.remotePreviewEl.addClass("markdown-preview-view", "markdown-rendered", "conflict-md-preview");
        const annotatedRemote = injectMarkdownAnchors(this.serverContent, this.hunks.map((h, i) => ({ idx: i, line: h.remoteLine })));
        tasks.push(MarkdownRenderer.render(this.app, annotatedRemote, this.remotePreviewEl, this.file.path, this.renderComponent));
      }
      await Promise.all(tasks);
    } else {
      if (!this.localRenderedReady && this.localPreviewEl) {
        this.localRenderedReady = true;
        this.localPreviewEl.empty();
        this.localPreviewEl.addClass("conflict-code-preview");
        this.localCodeView = this.mountCodeMirror(this.localPreviewEl, this.localContent, true, this.localChangedLineSet);
      }
      if (!this.remoteRenderedReady && this.remotePreviewEl) {
        this.remoteRenderedReady = true;
        this.remotePreviewEl.empty();
        this.remotePreviewEl.addClass("conflict-code-preview");
        this.remoteCodeView = this.mountCodeMirror(this.remotePreviewEl, this.serverContent, true, this.remoteChangedLineSet);
      }
    }
  }

  private mountCodeMirror(
    parent: HTMLElement,
    doc: string,
    readOnly: boolean,
    diffLines: Set<number>,
    onChange?: (val: string) => void
  ): EditorView {
    const extensions = [
      lineNumbers(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      EditorView.lineWrapping,
      createCodeMirrorTheme(readOnly),
      createLineHighlightExtension(diffLines),
    ];
    if (readOnly) {
      extensions.push(EditorState.readOnly.of(true), EditorView.editable.of(false));
    } else {
      extensions.push(drawSelection());
      if (onChange) {
        extensions.push(EditorView.updateListener.of((update) => {
          if (update.docChanged) onChange(update.state.doc.toString());
        }));
      }
    }
    return new EditorView({
      state: EditorState.create({ doc, extensions }),
      parent,
    });
  }

  private scrollCodeMirrorToLine(view: EditorView | null, lineNumber: number): void {
    if (!view || lineNumber < 1) return;
    const clamped = Math.min(lineNumber, view.state.doc.lines);
    const apply = () => {
      if (!view.dom.isConnected) return;
      const line = view.state.doc.line(clamped);
      view.dispatch({
        effects: [
          setJumpLineEffect.of(clamped),
          EditorView.scrollIntoView(line.from, { y: "center" }),
        ],
      });
    };
    apply();
    window.setTimeout(apply, 60);
  }

  private scrollDiffContainerToIndex(container: HTMLDivElement | null, idx: number): void {
    if (!container || idx < 0 || idx >= container.children.length) return;
    container.querySelectorAll(".fns-diff-jump-active").forEach(el => el.removeClass("fns-diff-jump-active"));
    const target = container.children[idx] as HTMLElement;
    if (!target) return;
    target.addClass("fns-diff-jump-active");
    target.scrollIntoView({ block: "center", behavior: "auto" });
  }

  private scrollMarkdownPreviewToHunk(container: HTMLDivElement | null, hunkIdx: number): void {
    if (!container) return;
    container.querySelectorAll(".fns-md-diff-target").forEach(el => el.removeClass("fns-md-diff-target"));
    const anchor = container.querySelector<HTMLElement>(`[data-fns-diff-hunk="${hunkIdx}"]`);
    if (anchor) {
      const highlightBlock = anchor.closest("p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, tr") as HTMLElement | null;
      (highlightBlock || anchor).addClass("fns-md-diff-target");
      anchor.scrollIntoView({ block: "center", behavior: "auto" });
      return;
    }
    // Fallback proportional scroll by line ratio when anchor is inside a code fence
    const hunk = this.hunks[hunkIdx];
    const totalLines = Math.max(1, this.localContent.split(/\r?\n/).length);
    if (hunk && container.scrollHeight > container.clientHeight) {
      const ratio = Math.max(0, Math.min(1, (hunk.localLine - 1) / totalLines));
      container.scrollTop = Math.max(0, Math.floor(ratio * (container.scrollHeight - container.clientHeight)));
    }
  }

  /**
   * Immediately jumps Local, Remote, and Merged views to the active conflict problem line.
   */
  private jumpToActiveHunk(): void {
    if (this.hunks.length === 0) return;
    const hunk = this.hunks[this.activeHunkIdx] ?? this.hunks[0];
    if (!hunk) return;

    if (this.previewMode === "diff") {
      this.scrollDiffContainerToIndex(this.localDiffScrollEl, hunk.localDiffIdx);
      this.scrollDiffContainerToIndex(this.remoteDiffScrollEl, hunk.remoteDiffIdx);
    } else if (this.isMarkdown) {
      this.scrollMarkdownPreviewToHunk(this.localPreviewEl, this.activeHunkIdx);
      this.scrollMarkdownPreviewToHunk(this.remotePreviewEl, this.activeHunkIdx);
    } else {
      this.scrollCodeMirrorToLine(this.localCodeView, hunk.localLine);
      this.scrollCodeMirrorToLine(this.remoteCodeView, hunk.remoteLine);
    }

    this.scrollCodeMirrorToLine(this.mergedEditorView, hunk.localLine);
  }

  private bindDiffScrollSync(): void {
    const localScrollEl = this.localDiffScrollEl;
    const remoteScrollEl = this.remoteDiffScrollEl;
    if (!localScrollEl || !remoteScrollEl) return;

    let activeSource: HTMLElement | null = null;
    const lock = (el: HTMLElement) => () => { activeSource = el; };
    localScrollEl.addEventListener("mouseenter", lock(localScrollEl));
    localScrollEl.addEventListener("touchstart", lock(localScrollEl), { passive: true });
    remoteScrollEl.addEventListener("mouseenter", lock(remoteScrollEl));
    remoteScrollEl.addEventListener("touchstart", lock(remoteScrollEl), { passive: true });

    const getVisibleIdx = (container: HTMLDivElement): number => {
      const children = container.children;
      const scrollTop = container.scrollTop;
      for (let i = 0; i < children.length; i++) {
        const child = children[i] as HTMLElement;
        if (child.offsetTop + child.offsetHeight > scrollTop) return i;
      }
      return 0;
    };

    localScrollEl.addEventListener("scroll", () => {
      if (activeSource && activeSource !== localScrollEl) return;
      if (!activeSource) activeSource = localScrollEl;
      if (localScrollEl.scrollTop <= 5) { remoteScrollEl.scrollTop = 0; return; }
      if (localScrollEl.scrollTop >= localScrollEl.scrollHeight - localScrollEl.clientHeight - 5) {
        remoteScrollEl.scrollTop = remoteScrollEl.scrollHeight - remoteScrollEl.clientHeight;
        return;
      }
      const line = this.localDiffLines[getVisibleIdx(localScrollEl)];
      if (line?.baseLineNumber !== undefined) {
        const remoteIdx = this.remoteDiffLines.findIndex(l => l.baseLineNumber === line.baseLineNumber);
        if (remoteIdx !== -1) {
          const target = remoteScrollEl.children[remoteIdx] as HTMLElement | undefined;
          if (target) remoteScrollEl.scrollTop = target.offsetTop;
        }
      }
    });

    remoteScrollEl.addEventListener("scroll", () => {
      if (activeSource && activeSource !== remoteScrollEl) return;
      if (!activeSource) activeSource = remoteScrollEl;
      if (remoteScrollEl.scrollTop <= 5) { localScrollEl.scrollTop = 0; return; }
      if (remoteScrollEl.scrollTop >= remoteScrollEl.scrollHeight - remoteScrollEl.clientHeight - 5) {
        localScrollEl.scrollTop = localScrollEl.scrollHeight - localScrollEl.clientHeight;
        return;
      }
      const line = this.remoteDiffLines[getVisibleIdx(remoteScrollEl)];
      if (line?.baseLineNumber !== undefined) {
        const localIdx = this.localDiffLines.findIndex(l => l.baseLineNumber === line.baseLineNumber);
        if (localIdx !== -1) {
          const target = localScrollEl.children[localIdx] as HTMLElement | undefined;
          if (target) localScrollEl.scrollTop = target.offsetTop;
        }
      }
    });
  }

  private createCompareColumn(
    parent: HTMLElement,
    side: "local" | "remote",
    title: string,
    diffLines: DiffLine[],
    actionText: string,
    actionCallback: () => void
  ): { diffScrollEl: HTMLDivElement; previewEl: HTMLDivElement } {
    const col = parent.createDiv({ cls: `conflict-diff-col conflict-col-${side}` });

    const header = col.createDiv({ cls: "conflict-col-header" });
    const titleEl = header.createDiv({ cls: "col-title" });
    titleEl.createSpan({ text: title });
    titleEl.createSpan({ cls: "tag-add", text: $("ui.history.added") || "+新增" });
    titleEl.createSpan({ cls: "tag-delete", text: $("ui.history.deleted") || "-删除" });

    const btnGroup = header.createDiv({ cls: "col-btn-group" });
    const rawSideText = side === "local" ? this.localContent : this.serverContent;
    const copyBtn = btnGroup.createEl("button", { text: $("ui.history.copy") || "复制", attr: { type: "button" } });
    copyBtn.addEventListener("click", () => {
      void navigator.clipboard.writeText(rawSideText).then(() => {
        copyBtn.setText($("ui.history.copied") || "已复制");
        window.setTimeout(() => copyBtn.setText($("ui.history.copy") || "复制"), 2000);
      }).catch((err) => console.error("Failed to copy diff content:", err));
    });

    const actionBtn = btnGroup.createEl("button", { cls: "conflict-use-btn", text: actionText, attr: { type: "button" } });
    actionBtn.addEventListener("click", () => actionCallback());

    // Diff content pane
    const diffScrollEl = col.createDiv({ cls: "conflict-diff-content" });
    if (diffLines.length === 0) {
      diffScrollEl.createDiv({
        cls: "conflict-diff-skipped",
        text: $("ui.conflict.diff_skipped") ||
          "文件较大，已跳过逐行差异对比。可点击上方按钮选用本地/远端版本，或切换预览视图查看。"
      });
    } else {
      diffLines.forEach(line => {
        const lineEl = diffScrollEl.createDiv({ cls: `history-detail-line type-${line.type}` });
        lineEl.createDiv({ cls: "line-number", text: line.lineNumber !== undefined ? String(line.lineNumber) : "" });
        lineEl.createDiv({ cls: "line-content", text: line.text });

        if (line.type === "add") {
          const applyBtn = lineEl.createDiv({
            cls: "line-apply-btn",
            attr: {
              title: $("ui.conflict.apply_line_title") || "追加此行到冲突解决",
              "aria-label": $("ui.conflict.apply_line_title") || "追加此行到冲突解决"
            }
          });
          setIcon(applyBtn, "arrow-right");
          applyBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            this.applyLineToEditor(line);
          });
        }
      });
    }

    // Rendered preview pane (MarkdownRenderer or CodeMirror 6 EditorView, lazy mounted on toggle)
    const previewEl = col.createDiv({ cls: "conflict-rendered-pane fns-is-hidden" });

    return { diffScrollEl, previewEl };
  }

  private applyLineToEditor(line: DiffLine): void {
    const lines = this.getMergedContent().split(/\r?\n/);
    const targetIdx = line.lineNumber !== undefined ? line.lineNumber - 1 : lines.length;
    if (targetIdx >= 0 && targetIdx <= lines.length) {
      lines.splice(targetIdx, 0, line.text);
    } else {
      lines.push(line.text);
    }
    this.setMergedContent(lines.join("\n"), true);
    if (Platform.isMobile || document.body.classList.contains("is-mobile")) {
      showSyncNotice($("ui.conflict.applied_line_notice") || "已插入该行到合并结果", 3000, { tone: "success" });
    }
  }

  private createEditorColumn(parent: HTMLElement): void {
    const col = parent.createDiv({ cls: "conflict-diff-col conflict-col-merged" });

    const header = col.createDiv({ cls: "conflict-col-header" });
    header.createDiv({ cls: "col-title", text: $("ui.conflict.final_title") || "解决冲突内容" });

    const btnGroup = header.createDiv({ cls: "col-btn-group" });
    const copyBtn = btnGroup.createEl("button", { text: $("ui.history.copy") || "复制", attr: { type: "button" } });
    copyBtn.addEventListener("click", () => {
      void navigator.clipboard.writeText(this.getMergedContent()).then(() => {
        copyBtn.setText($("ui.history.copied") || "已复制");
        window.setTimeout(() => copyBtn.setText($("ui.history.copy") || "复制"), 2000);
      }).catch((err) => console.error("Failed to copy editor content:", err));
    });

    const editorContainer = col.createDiv({ cls: "conflict-editor-container conflict-cm-host" });
    this.editorContainerEl = editorContainer;
    this.mergedEditorView = this.mountCodeMirror(
      editorContainer,
      this.mergedContent,
      false,
      this.localChangedLineSet,
      (val) => { this.mergedContent = val; }
    );
  }

  private triggerFlashEffect(): void {
    if (!this.editorContainerEl) return;
    this.editorContainerEl.removeClass("fns-editor-flash");
    void this.editorContainerEl.offsetWidth;
    this.editorContainerEl.addClass("fns-editor-flash");
    window.setTimeout(() => this.editorContainerEl?.removeClass("fns-editor-flash"), 180);
  }

  onClose() {
    this.mergedEditorView?.destroy();
    this.mergedEditorView = null;
    this.localCodeView?.destroy();
    this.localCodeView = null;
    this.remoteCodeView?.destroy();
    this.remoteCodeView = null;
    if (this.renderComponent) {
      this.renderComponent.unload();
      this.renderComponent = null;
    }
    ConflictResolveModal.activePaths.delete(this.file.path);
    this.contentEl.empty();
  }
}

interface DiffLine {
  type: "normal" | "add" | "delete";
  text: string;
  lineNumber?: number;
  baseLineNumber?: number;
}

function collectChangedLines(diffLines: DiffLine[], fallbackLines: number[]): Set<number> {
  const set = new Set<number>();
  for (const l of diffLines) {
    if (l.type === "add" && l.lineNumber !== undefined) set.add(l.lineNumber);
  }
  for (const n of fallbackLines) if (n >= 1) set.add(n);
  return set;
}

/**
 * Finds contiguous conflict hunk start points across Local & Remote so the modal
 * can immediately jump to the first problem line and step through all hunks.
 */
function computeConflictHunks(
  localText: string,
  remoteText: string,
  localDiff: DiffLine[],
  remoteDiff: DiffLine[]
): ConflictHunk[] {
  const hunks: ConflictHunk[] = [];

  if (localDiff.length > 0 || remoteDiff.length > 0) {
    let inHunk = false;
    for (let i = 0; i < localDiff.length; i++) {
      const l = localDiff[i];
      if (l.type !== "normal") {
        if (!inHunk) {
          inHunk = true;
          const localLine = l.lineNumber ?? Math.max(1, (l.baseLineNumber ?? 1));
          const remoteIdx = l.baseLineNumber !== undefined
            ? Math.max(0, remoteDiff.findIndex(r => r.baseLineNumber === l.baseLineNumber))
            : Math.min(i, Math.max(0, remoteDiff.length - 1));
          const remoteLine = remoteDiff[remoteIdx]?.lineNumber ?? localLine;
          hunks.push({ localLine, remoteLine, localDiffIdx: i, remoteDiffIdx: remoteIdx });
        }
      } else {
        inHunk = false;
      }
    }

    // Also include remote-only hunks that didn't overlap a local change
    let inRemoteHunk = false;
    for (let j = 0; j < remoteDiff.length; j++) {
      const r = remoteDiff[j];
      if (r.type !== "normal") {
        if (!inRemoteHunk) {
          inRemoteHunk = true;
          const remoteLine = r.lineNumber ?? Math.max(1, (r.baseLineNumber ?? 1));
          const alreadyNear = hunks.some(h => Math.abs(h.remoteLine - remoteLine) <= 2);
          if (!alreadyNear) {
            const localIdx = r.baseLineNumber !== undefined
              ? Math.max(0, localDiff.findIndex(l => l.baseLineNumber === r.baseLineNumber))
              : Math.min(j, Math.max(0, localDiff.length - 1));
            const localLine = localDiff[localIdx]?.lineNumber ?? remoteLine;
            hunks.push({ localLine, remoteLine, localDiffIdx: localIdx, remoteDiffIdx: j });
          }
        }
      } else {
        inRemoteHunk = false;
      }
    }
    hunks.sort((a, b) => a.localLine - b.localLine);
  }

  // Fallback direct line scan (e.g., large file where Myers DP was skipped, or baseContent === localContent)
  if (hunks.length === 0) {
    const a = localText.split(/\r?\n/);
    const b = remoteText.split(/\r?\n/);
    const maxLen = Math.max(a.length, b.length);
    let inDiff = false;
    for (let i = 0; i < maxLen; i++) {
      if (a[i] !== b[i]) {
        if (!inDiff) {
          inDiff = true;
          const lineNum = i + 1;
          hunks.push({ localLine: lineNum, remoteLine: lineNum, localDiffIdx: Math.min(i, Math.max(0, localDiff.length - 1)), remoteDiffIdx: Math.min(i, Math.max(0, remoteDiff.length - 1)) });
        }
      } else {
        inDiff = false;
      }
    }
  }

  return hunks;
}

/**
 * Safely injects lightweight inline HTML anchor spans on problem lines outside fenced code blocks
 * so MarkdownRenderer output can be scrolled straight to the exact conflict hunk.
 */
function injectMarkdownAnchors(markdown: string, targets: Array<{ idx: number; line: number }>): string {
  if (targets.length === 0) return markdown;
  const targetByLine = new Map<number, number>();
  for (const t of targets) {
    if (!targetByLine.has(t.line)) targetByLine.set(t.line, t.idx);
  }
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    const lineNum = i + 1;
    const hunkIdx = targetByLine.get(lineNum);
    if (hunkIdx !== undefined && !inFence) {
      const anchor = `<span class="fns-md-diff-anchor" data-fns-diff-hunk="${hunkIdx}" data-fns-diff-line="${lineNum}"></span>`;
      lines[i] = lines[i].length > 0 ? `${lines[i]} ${anchor}` : anchor;
    }
  }
  return lines.join("\n");
}

function computeDiffLines(oldText: string, newText: string): DiffLine[] {
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  const M = oldLines.length;
  const N = newLines.length;

  const MAX_LINES_PER_SIDE = 4000;
  const MAX_DP_CELLS = 1_000_000;
  if (M > MAX_LINES_PER_SIDE || N > MAX_LINES_PER_SIDE || M * N > MAX_DP_CELLS) {
    return [];
  }

  const dp: number[][] = Array.from({ length: M + 1 }, () => new Array<number>(N + 1).fill(0));
  for (let i = 1; i <= M; i++) {
    for (let j = 1; j <= N; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }

  const result: DiffLine[] = [];
  let i = M, j = N;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      result.push({ type: "normal", text: oldLines[i - 1], baseLineNumber: i });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      result.push({ type: "add", text: newLines[j - 1] });
      j--;
    } else {
      result.push({ type: "delete", text: oldLines[i - 1], baseLineNumber: i });
      i--;
    }
  }
  result.reverse();

  let lineNumberCounter = 1;
  let lastBaseLineNumber = 0;
  for (const line of result) {
    if (line.type !== "delete") {
      line.lineNumber = lineNumberCounter++;
    }
    if (line.baseLineNumber !== undefined) {
      lastBaseLineNumber = line.baseLineNumber;
    } else {
      line.baseLineNumber = lastBaseLineNumber;
    }
  }

  return result;
}
