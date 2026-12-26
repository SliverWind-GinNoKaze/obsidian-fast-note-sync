import { App, Modal } from "obsidian";
import { SyncRule } from "../lib/utils/helpers";
import { RuleEditor } from "./rule-editor";
import { PathSuggestOptions } from "./path-suggest";

export class RuleEditorModal extends Modal {
  private editor: RuleEditor;

  constructor(
    app: App,
    title: string,
    description: string,
    rules: SyncRule[],
    onSave: (rules: SyncRule[]) => void | Promise<void>,
    showCaseSensitive: boolean = true,
    addButtonText?: string,
    inputPlaceholder?: string,
    usePathSuggest: boolean = false,
    pathSuggestOptions: PathSuggestOptions = {}
  ) {
    super(app);
    this.titleEl.setText(title);
    this.editor = new RuleEditor(
      this.contentEl,
      app,
      title,
      description,
      rules,
      onSave,
      showCaseSensitive,
      addButtonText,
      inputPlaceholder,
      usePathSuggest,
      pathSuggestOptions
    );
  }

  onOpen() {
    this.modalEl.addClass("fns-rule-editor-modal-container");
    this.editor.load();
    this.editor.render();
  }

  onClose() {
    this.contentEl.empty();
    this.editor.unload();
  }
}
