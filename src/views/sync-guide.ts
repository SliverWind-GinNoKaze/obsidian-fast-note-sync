import { getLanguage, Modal, Notice, requestUrl, Setting } from "obsidian";
import type FastSync from "../main";
import { parseRules, stringifyRules } from "../lib/utils/helpers";

export const tr = (zh: string, en: string) => getLanguage().startsWith("zh") ? zh : en;

// Build the exact service version paired with this client. Never overwrite a
// running installation or expose registration on a public interface.
export const setupScript = `(
set -eu
umask 077
command -v docker
command -v openssl
command -v curl
mkdir fns-server
cd fns-server
mkdir src data
curl -fLsS https://codeload.github.com/SliverWind-GinNoKaze/fast-note-sync-service/tar.gz/802e3d7f3cd8aa266230f2e3e39924490616cc35 -o service.tar.gz
tar -xzf service.tar.gz -C src --strip-components=1
docker build -t fns-local:802e3d7 -f - src <<'BUILD'
FROM golang:1.26-bookworm AS builder
WORKDIR /src
COPY . .
RUN go build -p 2 -o /fns .
FROM debian:bookworm-slim
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=builder /fns /usr/local/bin/fns
WORKDIR /srv
ENTRYPOINT ["/usr/local/bin/fns","run","-d","/srv","-c","config.yaml"]
BUILD
auth=$(openssl rand -hex 32)
share=$(openssl rand -hex 32)
cat > data/config.yaml <<CONFIG
server:
  http-port: ":9000"
security:
  auth-token-key: "$auth"
  share-token-key: "$share"
user:
  register-is-enable: true
CONFIG
docker run -d --restart unless-stopped --name fns-local -p 127.0.0.1:9000:9000 --user "$(id -u):$(id -g)" -v "$PWD/data:/srv" fns-local:802e3d7
)`;

export function endpoint(raw: string, local = false) {
  const u = new URL(raw.trim());
  const loopback = local && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if ((u.protocol !== "https:" && !(loopback && u.protocol === "http:")) ||
      u.username || u.password || u.search || u.hash) throw new Error("Invalid address");
  return u.href.replace(/\/+$/, "");
}

function copy(el: HTMLElement, name: string, text: string) {
  const details = el.createEl("details");
  details.createEl("summary", { text: tr("查看命令", "Review commands") });
  details.createEl("pre").createEl("code", { text });
  new Setting(el).addButton(b => b.setButtonText(name).onClick(async () => {
    try { await navigator.clipboard.writeText(text); b.setButtonText(tr("已复制", "Copied")); }
    catch { details.open = true; new Notice(tr("请手动复制命令", "Select and copy the commands manually")); }
  }));
}

export class SyncGuide extends Modal {
  private page = 0;
  private token = "";
  private api = "";
  private vault = "";
  private confirmed = false;
  private timer?: number;

  constructor(private plugin: FastSync) {
    super(plugin.app);
    this.vault = plugin.settings.vault || plugin.app.vault.getName();
    this.api = plugin.settings.api;
  }
  onOpen() { this.show(0); }
  onClose() {
    window.clearInterval(this.timer);
    this.token = "";
    this.contentEl.empty();
  }
  private show(page: number) {
    this.page = page;
    window.clearInterval(this.timer);
    const el = this.contentEl, p = this.plugin;
    el.empty();
    const step = (label: string, to: number, primary = false) =>
      new Setting(el).addButton(b => {
        b.setButtonText(label).onClick(() => this.show(to));
        if (primary) b.setCta();
      });
    const note = (text: string) => el.createEl("p", {text});
    const configured = !!(p.settings.api && p.settings.apiToken);
    if (page === 0) {
      this.setTitle(tr("开始同步", "Set up sync"));
      note(tr("先将整个笔记库复制到同步目录以外，包含隐藏的配置文件夹。已有远端数据时也请先备份。删除和误改也会同步。", "Copy your vault, including hidden settings, outside the sync folder. Back up existing server data too. Deletions and mistakes can spread."));
      if (configured) {
        note(tr("此设备已配置。更换服务器请到远程设置，避免误连其他库。", "This device is configured. Use remote settings to change servers."));
        step(tr("查看连接和同步步骤", "Connection and sync steps"), 3, true);
      } else {
        step(tr("已有服务器，连接笔记库", "Connect to my server"), 2, true);
        step(tr("还没有服务器", "Set up a server"), 1);
      }
      step(tr("异常与备份指南", "Recovery and backups"), 4);
      step(tr("选择不需要同步的内容", "Choose what to exclude"), 5);
      return;
    }
    if (page === 5) { this.show(0); new IgnoreGuide(p).open(); return; }
    if (page === 1) {
      this.setTitle(tr("搭建私人服务器", "Set up a private server"));
      note(tr("1. 在装有 Docker、curl 和 OpenSSL 的 Linux 电脑或服务器上，打开终端，在空目录执行下方命令。首次编译需要联网和几分钟。已有服务请直接返回连接。", "1. On Linux with Docker, curl and OpenSSL, run this in an empty folder. Building from source needs internet access and several minutes. Skip if already installed."));
      copy(el, tr("复制部署命令", "Copy install commands"), setupScript);
      note(tr("2. 在服务器本机打开 http://127.0.0.1:9000，注册并登录，在令牌管理中创建设备令牌。远程服务器可先在电脑运行下面的命令，替换用户名和地址，保持终端开启。", "2. Open http://127.0.0.1:9000 locally. Register, sign in and create a device token in Tokens. For a remote server, run this on your computer with your own user and host. Keep it open."));
      el.createEl("pre", {text:"ssh -L 9000:127.0.0.1:9000 user@host"});
      note(tr("3. 回到原终端关闭注册。数据在 fns-server/data，停服后备份整个目录。手机连接请先配置支持 WebSocket 的 HTTPS 反向代理，手机上的 127.0.0.1 指手机自己。", "3. Disable registration in the original terminal. Stop the server before backing up fns-server/data. For phones, use an HTTPS reverse proxy with WebSocket support. On a phone, 127.0.0.1 refers to the phone."));
      copy(el, tr("复制关闭注册命令", "Copy commands to disable registration"), "sed -i 's/register-is-enable: true/register-is-enable: false/' fns-server/data/config.yaml && docker restart fns-local");
      step(tr("已有令牌，下一步", "I have a token"), 2, true);
    } else if (page === 2 && !configured) {
      this.setTitle(tr("连接笔记库", "Connect your vault"));
      note(tr("各设备填同一个远端库名。首次保存会开启手动同步，先核对内容再开启自动同步。", "Use the same remote vault name on every device. Setup starts in manual mode. Verify your data before enabling automatic sync."));
      new Setting(el).setName(tr("服务器地址", "Server URL")).addText(t => t.setValue(this.api)
        .setPlaceholder("https://sync.example.com").onChange(v => {this.api = v;}));
      new Setting(el).setName(tr("设备令牌", "Device token")).addText(t => {
        t.inputEl.type = "password";
        t.setValue(this.token).onChange(v => { this.token = v; });
      });
      new Setting(el).setName(tr("远端库名", "Remote vault")).addText(t => t.setValue(this.vault).onChange(v => {this.vault = v;}));
      new Setting(el).setName(tr("已备份并核对目标库", "Backup and destination verified"))
        .addToggle(t => t.setValue(this.confirmed).onChange(v => {this.confirmed = v;}));
      const status = note("");
      status.setAttribute("role", "status");
      new Setting(el).addButton(b => b.setCta().setButtonText(tr("检查服务并保存", "Check server and save")).onClick(async () => {
        const token = this.token.trim(), vault = this.vault.trim(), raw = this.api;
        if (!this.confirmed || !vault || !token || /[\\/\x00-\x1f]/.test(vault)) {
          status.setText(tr("请填写令牌和库名，确认已备份。库名不能含斜杠。", "Enter a token and a vault name without slashes, then confirm your backup."));
          return;
        }
        let api: string;
        try { api = endpoint(raw, true); }
        catch { status.setText(tr("请使用 HTTPS 地址或本机 http://127.0.0.1:9000。", "Use HTTPS or local http://127.0.0.1:9000.")); return; }
        b.setDisabled(true);
        status.setText(tr("正在检查服务和数据库…", "Checking server and database…"));
        let timer: number | undefined;
        try {
          const reply = await Promise.race([requestUrl({url:api+"/api/health", throw:false}),
            new Promise<never>((_,reject) => {timer = window.setTimeout(reject, 6000);})]);
          if (reply.status !== 200 || reply.json?.data?.status !== "healthy") throw new Error();
        } catch {
          status.setText(tr("服务未通过检查。确认地址、证书和服务运行状态。旧服务可在远程设置中手动连接。", "Check URL, TLS certificate and service status. Older servers can be configured in remote settings."));
          b.setDisabled(false);
          return;
        } finally { window.clearTimeout(timer); }
        b.setDisabled(false);
        if (p.unloaded || !el.isConnected || this.page !== 2 || !this.confirmed || raw !== this.api ||
            token !== this.token.trim() || vault !== this.vault.trim() || (p.settings.api && p.settings.apiToken)) return;
        b.setDisabled(true);
        const {api:oldApi, apiToken, vault:oldVault, manualSyncEnabled} = p.settings;
        try {
          Object.assign(p.settings, {api,apiToken:token,vault,manualSyncEnabled:true});
          p.wsSettingChange = true;
          await p.saveAndReloadServices("api");
          this.token = "";
          p.settingTab.refresh();
          if (el.isConnected) this.show(3);
        } catch {
          Object.assign(p.settings, {api:oldApi,apiToken,vault:oldVault,manualSyncEnabled});
          status.setText(tr("保存失败，请检查存储权限和远程设置。", "Save failed. Check storage permissions and remote settings."));
          b.setDisabled(false);
        }
      }));
    } else if (page === 3) {
      this.setTitle(tr("核对第一次同步", "Verify the first sync"));
      const status = note("");
      const update = () => status.setText(p.websocket?.isAuth
        ? tr("设备已通过认证。", "Device authenticated.")
        : tr("尚未通过认证。请检查令牌、网络和代理的 WebSocket 转发。", "Awaiting authentication. Check the token, network and WebSocket proxy."));
      update();
      this.timer = window.setInterval(update, 1500);
      note(tr("1. 在第一台设备执行一次双向全量同步，查看同步日志。确认没有失败或缺失文件后再接入第二台。", "1. Run a full two-way sync on the first device. Check the sync log for missing files and failures before adding another device."));
      note(tr("2. 写一条测试笔记，分别在两端快速同步，核对内容和附件。日常用快速同步，异常时先备份再全量核对。", "2. Write a test note and run quick sync on both devices. Check the note and attachment. Use quick sync daily and back up before a full check."));
      note(tr("3. 确认无误后，在同步设置中关闭手动同步即可自动同步。配置同步可稍后单独开启。", "3. Turn off manual mode in sync settings to enable automatic sync. You can enable settings sync later."));
      step(tr("遇到问题", "Troubleshoot"), 4);
    } else {
      this.setTitle(tr("同步异常时怎么办", "Recover safely"));
      for (const text of [
        tr("先在所有设备暂停同步并保留原件。把各端的库分别复制到同步目录外，写上日期。", "Pause sync everywhere. Make a separate dated copy of each vault outside sync."),
        tr("打开同步日志，按失败路径核对。检查网络、令牌、存储空间和目录权限。配置目录不可读时先恢复访问，切勿清空目录。", "Check failed paths in the sync log. Check network, token, free space and folder permissions. Restore access to unavailable folders without clearing them."),
        tr("比较冲突副本、回收站和备份，找回正确版本后再逐台恢复同步并全量核对。单向覆盖可能抹掉唯一副本。", "Compare conflicts, trash and backups. Restore the right version, then resume and verify one device at a time. A one-way overwrite may erase the only copy."),
        tr("建议每周做一次独立备份，升级和批量修改前再备份一次。定期试着从备份打开一篇笔记和一个附件。", "Keep weekly independent backups and another before upgrades or bulk edits. Practice restoring a note and an attachment.")
      ]) note(text);
    }
    step(tr("返回首页", "Back to start"), 0);
  }
}

// Only these category IDs and a fixed device profile leave the device. Model
// output cannot introduce file names, regular expressions or wildcard rules.
export function suggestions(dir: string) {
  return [
    {id:"layout", paths:["workspace.json","workspace-mobile.json"].map(n => dir+"/"+n),
      label:tr("窗口与标签布局", "Open tabs and window layout")},
    {id:"migration", paths:[dir+"/core-plugins-migration.json"],
      label:tr("核心插件迁移记录", "Core plugin migration state")},
    {id:"system", paths:[".DS_Store","Thumbs.db",".trash",".git"],
      label:tr("库根目录的系统缓存、回收站和 Git 历史", "System caches, trash and Git history at the vault root")},
    {id:"plugins", paths:[dir+"/community-plugins.json"],
      label:tr("各设备独立启用社区插件", "Enable community plugins separately")},
    {id:"theme", paths:[dir+"/appearance.json"],
      label:tr("各设备使用不同外观", "Separate appearance settings")},
    {id:"keys", paths:[dir+"/hotkeys.json"],
      label:tr("各设备使用不同快捷键", "Separate keyboard shortcuts")}
  ];
}

export function defaultExclusions(dir: string) {
  return suggestions(dir).filter(g => ["layout","migration","system","plugins"].includes(g.id)).flatMap(g => g.paths);
}

export async function recommend(url: string, key: string, model: string, mobile: boolean, signal: AbortSignal) {
  const ids = suggestions("").map(s => s.id);
  const response = await fetch(endpoint(url), {
    method:"POST", credentials:"omit", redirect:"error", referrerPolicy:"no-referrer", signal,
    headers:{"Content-Type":"application/json",Authorization:"Bearer "+key},
    body:JSON.stringify({model,messages:[{role:"user",content:
      "Recommend Obsidian sync exclusions for "+(mobile?"phone and desktop":"similar desktops")+
      ". Prefer sharing preferences where practical. plugins means enabled plugin list. keys means keyboard shortcuts. Return a JSON array only, using these IDs: "+ids.join(",")}],max_tokens:128})
  });
  if (!response.ok) throw new Error();
  const choices: unknown = JSON.parse((await response.json()).choices[0].message.content);
  if (!Array.isArray(choices) || !choices.every(id => ids.includes(id))) throw new Error();
  return new Set<string>(choices);
}

export class IgnoreGuide extends Modal {
  private request?: AbortController;
  constructor(private plugin: FastSync) { super(plugin.app); }
  onClose() { this.request?.abort(); this.contentEl.empty(); }
  onOpen() {
    const p = this.plugin, el = this.contentEl;
    this.setTitle(tr("忽略建议", "Suggested exclusions"));
    el.createEl("p",{text:tr("只追加你勾选的规则。被忽略的内容以后不再同步，已有文件不会被删除。白名单可能优先。可在同步设置的排除列表中撤销。", "Only checked rules are added. Existing files stay in place. Allow rules may override exclusions. Remove a rule in sync settings to undo.")});
    const existing = () => parseRules(p.settings.syncExcludeFolders);
    const groups = suggestions(p.app.vault.configDir).map(g => ({
      ...g, paths:g.paths.filter(path => !existing().some(r => r.pattern === path))
    })).filter(g => g.paths.length);
    if (!groups.length) {
      el.createEl("p",{text:tr("所有建议都已添加。", "All suggested rules are present.")});
      return;
    }
    const selected = new Set(["layout","migration","system","plugins"]);
    const preview = el.createDiv();
    const render = () => {
      preview.empty();
      for (const g of groups) new Setting(preview).setName(g.label).setDesc(g.paths.join(" · "))
        .addToggle(t => t.setValue(selected.has(g.id)).onChange(v => {
          if (v) selected.add(g.id); else selected.delete(g.id);
        }));
    };
    render();
    const details = el.createEl("details");
    details.createEl("summary",{text:tr("可选 · 让 AI 帮我选择", "Optional · Ask AI to select rules")});
    details.createEl("p",{text:tr("仅在点击请求时向指定服务发送设备组合、固定类别、模型和本次密钥。不会发送文件、路径、库名或同步令牌。密钥不保存。请使用可信的兼容接口，可能产生费用。", "Your chosen provider receives the device profile, fixed categories, model and temporary API key only on request. No vault data, paths or sync token. The key is not saved. Use a trusted compatible API. Charges may apply.")});
    let mobile = true;
    new Setting(details).setName(tr("手机和电脑混用", "Phone and desktop")).addToggle(t => t.setValue(true).onChange(v => {mobile=v;}));
    const field = (name:string, hint:string, secret=false) => {
      let input!: HTMLInputElement;
      new Setting(details).setName(name).addText(t => {
        input=t.inputEl;
        input.autocomplete="off";
        if (secret) input.type="password";
        t.setPlaceholder(hint);
      });
      return input;
    };
    const url = field(tr("完整接口地址","Endpoint"),"https://…/v1/chat/completions");
    const model = field(tr("模型","Model"),"model");
    const key = field(tr("AI 密钥","AI key"),"API key",true);
    const message = details.createEl("p");
    message.setAttribute("role","status");
    new Setting(details).addButton(b => b.setButtonText(tr("请求并预览", "Request preview")).onClick(async () => {
      if (!key.value.trim() || !model.value.trim() || !url.value.trim() || key.value.trim() === p.settings.apiToken) {
        message.setText(tr("请填写接口、模型及独立的 AI 密钥。", "Enter the endpoint, model and a separate AI key."));
        return;
      }
      const controller = this.request = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 12000);
      b.setDisabled(true);
      try {
        const result = await recommend(url.value, key.value.trim(), model.value.trim(), mobile, controller.signal);
        if (controller.signal.aborted || p.unloaded || !el.isConnected) return;
        selected.clear();
        result.forEach(id => selected.add(id));
        render();
        message.setText(tr("已更新上方勾选，请核对后再添加。", "Review the checked items above before adding."));
      } catch {
        message.setText(tr("未取得建议。检查 HTTPS 接口、跨域权限及模型，或直接手动勾选。", "Check HTTPS, browser cross-origin access and model, or choose manually."));
      } finally {
        window.clearTimeout(timer);
        key.value="";
        b.setDisabled(false);
      }
    }));
    new Setting(el).addButton(b => b.setCta().setButtonText(tr("添加勾选项", "Add selected rules")).onClick(async () => {
      if (p.unloaded) return;
      const before = p.settings.syncExcludeFolders, rules = existing();
      const paths = groups.filter(g => selected.has(g.id)).flatMap(g => g.paths);
      for (const pattern of paths) if (!rules.some(r => r.pattern === pattern)) rules.push({pattern,caseSensitive:false});
      if (!paths.length) return;
      this.request?.abort();
      b.setDisabled(true);
      const next = stringifyRules(rules);
      p.settings.syncExcludeFolders = next;
      try { await p.saveAndReloadServices("syncExcludeFolders"); }
      catch {
        if (p.settings.syncExcludeFolders === next) p.settings.syncExcludeFolders = before;
        new Notice(tr("保存失败，请检查目录权限。", "Could not save. Check folder permissions."));
        b.setDisabled(false);
        return;
      }
      this.close();
      p.settingTab.refresh();
      new Notice(tr("已添加忽略规则。","Exclusions added."));
    }));
  }
}
