import { Platform, Setting, type TextComponent } from "obsidian";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";

/** 将存储格式快捷键转为平台显示格式 / Convert stored shortcut format to platform display format */
export function displayShortcut(val: string): string {
  if (!val) return "";
  let display = val;
  if (Platform.isMacOS) {
    display = display.replace(/Mod/g, "Cmd").replace(/Ctrl/g, "Control");
  } else {
    display = display.replace(/Mod/g, "Ctrl");
  }
  return display;
}

/**
 * 将单个命令快捷键绑定控件挂载到已创建的 Setting 实例上
 * Attach command hotkey binding controls onto an existing Setting instance
 */
export function attachShortcutSetting(
  setting: Setting,
  plugin: FastSync,
  commandId: string,
  defaultStorageShortcut: string,
  onReset?: () => void,
): void {
  let textComponent: TextComponent | null = null;
  setting.addText((text) => {
    textComponent = text;
    text
      .setPlaceholder(displayShortcut(defaultStorageShortcut))
      .setValue(displayShortcut(plugin.getCommandHotkey(commandId)));

    text.inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Tab") {
        return;
      }
      e.preventDefault();
      e.stopPropagation();

      let key = e.key;
      if (["Control", "Meta", "Alt", "Shift"].includes(key)) {
        key = "";
      }
      if (!key) {
        return;
      }

      const modifiers: string[] = [];
      if (e.ctrlKey) modifiers.push(Platform.isMacOS ? "Control" : "Ctrl");
      if (e.metaKey) modifiers.push(Platform.isMacOS ? "Cmd" : "Meta");
      if (e.altKey) modifiers.push("Alt");
      if (e.shiftKey) modifiers.push("Shift");

      let shortcutStr = modifiers.join("+");
      if (shortcutStr) shortcutStr += "+";
      shortcutStr += key.toUpperCase();

      let storageStr = shortcutStr;
      if (Platform.isMacOS) {
        storageStr = storageStr.replace(/Cmd/g, "Mod").replace(/Control/g, "Ctrl");
      } else {
        storageStr = storageStr.replace(/Ctrl/g, "Mod");
      }

      text.setValue(shortcutStr);
      void plugin.setCommandHotkey(commandId, storageStr);
    });
  });

  setting.addButton((btn) => {
    btn.setButtonText($("ui.button.reset")).onClick(async () => {
      await plugin.setCommandHotkey(commandId, defaultStorageShortcut);
      textComponent?.setValue(displayShortcut(defaultStorageShortcut));
      onReset?.();
    });
  });
}

/**
 * 渲染单个命令快捷键绑定项，并写回 Obsidian 系统快捷键
 * Render one command hotkey binding row and persist it to Obsidian's hotkey manager
 */
export function bindShortcutSetting(
  containerEl: HTMLElement,
  plugin: FastSync,
  name: string,
  desc: string,
  commandId: string,
  defaultStorageShortcut: string,
  onReset?: () => void,
): void {
  const setting = new Setting(containerEl).setName(name).setDesc(desc);
  attachShortcutSetting(setting, plugin, commandId, defaultStorageShortcut, onReset);
}
