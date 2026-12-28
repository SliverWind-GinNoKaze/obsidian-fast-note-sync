import { ConfirmModal } from "./confirm-modal";
import { startupFullSync, startupInventorySync } from "../lib/sync/operator";
import { resourceAdvice } from "../lib/sync/resource_advice";
import { setIcon, getLanguage, Modal, Notice, requestUrl, Setting, type ButtonComponent, type ToggleComponent } from "obsidian";
import type FastSync from "../main";
import { parseRules, stringifyRules, type SyncRule } from "../lib/utils/helpers";
import { RuleEditorModal } from "./rule-editor-modal";
import { $ } from "../i18n/lang";
import { FLOATING_ACTIONS, isFloatingActionId } from "../lib/ui/floating_actions";
import { renderStatusBarIconToggles } from "../lib/ui/status_bar_icons";
import { renderFloatingPanelSectionToggles } from "../lib/ui/floating_panel_sections";
import { renderFloatingButtonToggles } from "../lib/ui/floating_buttons";
import { bindShortcutSetting } from "../lib/ui/shortcut_controls";
import { commitRemoteDestinationChange } from "../lib/settings/vault_name";

export const tr = (zh: string, en: string) => getLanguage().startsWith("zh") ? zh : en;

function storedClientName(plugin: FastSync): string {
  const name = plugin.localStorageManager.getMetadata("clientName");
  return typeof name === "string" ? name : "";
}

function tagSetupLayout(root: HTMLElement | null | undefined) {
  if (!root || !("querySelectorAll" in root)) return;
  for (const item of Array.from(root.querySelectorAll(".setting-item"))) {
    if (item.querySelector("input[type='text'], input[type='password']")) item.classList.add("fns-setup-has-input");
    const nameEl = item.querySelector(".setting-item-name");
    if (nameEl && !nameEl.textContent?.trim()) item.classList.add("fns-setup-empty-name");
  }
  for (const ctrl of Array.from(root.querySelectorAll(".setting-item-control"))) {
    if (ctrl.querySelector("button.mod-cta")) ctrl.classList.add("fns-setup-has-cta");
  }
}

const serviceRepo = "https://github.com/SliverWind-GinNoKaze/fast-note-sync-service";
const TARGET_SERVICE_VERSION = "3.9.0";

export function isOutdatedServerVersion(version?: string, target = TARGET_SERVICE_VERSION): boolean {
  if (!version) return false;
  const parse = (raw: string) => {
    const m = String(raw).trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const a = parse(version);
  const b = parse(target);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}
const sourceArchive = "https://codeload.github.com/SliverWind-GinNoKaze/fast-note-sync-service/tar.gz/447c36399f66bce42e6e5d9cfd941155b1026746";
// Build the exact service version paired with this client. Never overwrite a
// running installation or expose registration on a public interface.
export const setupScript = `(
set -eu
umask 077
command -v docker
command -v openssl
command -v curl
command -v tar
mkdir fns-server
cd fns-server
mkdir src data
curl -fLsS ${sourceArchive} -o service.tar.gz
tar -xzf service.tar.gz -C src --strip-components=1
docker build -t fns-local:3.9.0 -f - src <<'BUILD'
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
docker run -d --restart unless-stopped --name fns-local -p 127.0.0.1:9000:9000 --user "$(id -u):$(id -g)" -v "$PWD/data:/srv" fns-local:3.9.0
)`;

export function endpoint(raw: string, local = false) {
  const u = new URL(raw.trim());
  const loopback = local && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if ((u.protocol !== "https:" && !(loopback && u.protocol === "http:")) ||
      u.username || u.password || u.search || u.hash) throw new Error("Invalid address");
  return u.href.replace(/\/+$/, "");
}

function copy(el: HTMLElement, name: string, text: string, summary = tr("查看安装命令","Review install commands")) {
  const details = el.createEl("details",{cls:"fns-service-code"});

  details.createEl("summary", { text: summary });
  details.createEl("pre").createEl("code", { text });
  new Setting(details).addButton(b => b.setButtonText(name).onClick(async () => {
    try { await navigator.clipboard.writeText(text); b.setButtonText(tr("已复制", "Copied")); }
    catch { details.open = true; new Notice(tr("请手动复制命令", "Select and copy the commands manually")); }
  }));
}

type RemoteVault = {vault: string; noteCount?: number; fileCount?: number};

export function readVaults(reply: {status: number; json: unknown}): RemoteVault[] {
  const body = reply.json as {status?: boolean; code?: number; data?: unknown};
  if (reply.status !== 200 || !body?.status || body.code !== 1) throw Error("vault access");
  // The Go service serializes a nil list as null for a new account.
  if (body.data === null) return [];
  if (!Array.isArray(body.data)) throw Error("vault format");
  return body.data.map((item: unknown) => {
    const vault=(item as {vault?:unknown} | null)?.vault;
    if (typeof vault!=="string" || !vault.trim()) throw Error("vault format");
    return {vault};
  });
}

export function firstDirection(names: RemoteVault[], vault: string) {
  if (names.some(v => v.vault === vault)) return "pull";
  return names.length ? "choose" : "push";
}

async function checkConnection(api: string, token: string, current: () => boolean) {
  let timer: number | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(Error("timeout")), 12000);
  });
  try {
    const started = Date.now();
    const health = await Promise.race([requestUrl({url:api+"/api/health", throw:false}), timeout]);
    if (!current()) throw Error("cancelled");
    const healthData = (health.json as { data?: { status?: string; resourceHints?: Parameters<typeof resourceAdvice>[0]; version?: unknown } } | null)?.data;
    if (health.status !== 200 || healthData?.status !== "healthy") throw Error("health");
    const advice = resourceAdvice(healthData.resourceHints, Date.now() - started >= 2000);
    const serverVersion = typeof healthData.version === "string" ? healthData.version.trim() : "";
    const list = readVaults(await Promise.race([requestUrl({
      url: api+"/api/vault", throw:false, headers: {"x-client": "ObsidianPlugin", Authorization: "Bearer "+token}
    }), timeout]));
    return {list, advice, serverVersion};
  } finally { window.clearTimeout(timer); }
}

export class SyncGuide extends Modal {

  private token = "";
  private detectedServerVersion = "";
  private clientName?: string;
  private api: string;
  private vault: string;
  private confirmed = false;

  private backupOptions() {
    const vault = this.plugin.app.vault;
    const name = vault.getName();
    const config = vault.configDir;
    const dest = name + "_backup";
    const details = this.contentEl.createEl("details",{cls:"fns-service-code fns-backup-help"});
    details.createEl("summary",{text:tr("如何备份本机和远端库？","How do I back up both vaults?")});
    const list = details.createEl("ol",{cls:"fns-service-steps"});
    for (const text of [
      tr("暂停各设备的同步和编辑。确认剩余空间充足，备份位置不在其他同步目录内。","Pause syncing and editing on every device. Check free space and keep backups outside other sync folders."),
      tr(`在文件管理器中显示隐藏文件。复制整个「${name}」文件夹，包含 ${config} 和附件，粘贴到它的上一级目录，命名为「${dest}」。已有同名备份时追加日期。`,
        `Show hidden files in your file manager. Copy the whole “${name}” folder including ${config} and attachments. Paste it in its parent folder as “${dest}”. Add a date if the name exists.`),
      tr("若设备无法访问上级目录，请导出到其他位置。抽查笔记、附件和隐藏配置。备份可能含令牌，请勿共享或启用副本中的同步插件。","If the parent folder is inaccessible, export elsewhere. Check notes, attachments and hidden settings. Backups may include tokens. Keep them private and leave sync disabled in the copy."),
      tr("本机副本不包含远端独有文件。已有远端库请在管理后台选择该库，向实例之外的独立存储执行全量备份，查看备份历史确认成功。","A local copy excludes remote-only files. For an existing remote vault, run a full backup in the admin console to storage separate from the instance. Verify success in backup history.")
    ]) list.createEl("li",{text});
  }
  private timer?: number;
  private generation = 0;
  private readonly imported: boolean;
  private remotes: RemoteVault[] = [];
  private direction?: "pull" | "push";
  private saving = false;
  private advice = resourceAdvice();
  private navPrev?: () => void;
  private navNext?: () => void;
  private stepPrevBtn: HTMLButtonElement | null = null;
  private stepNextBtn: HTMLButtonElement | null = null;

  private buildStepper(stepNumber: number, count: number) {
    const stepper = this.contentEl.createDiv({ cls: "fns-setup-stepper" });
    const makeNavButton = (cls: string, label: string, icon: string) => {
      const button = stepper.createEl("button", {
        cls,
        attr: { type: "button", "aria-label": label, title: label },
      });
      const iconEl = button.createSpan({ cls: "fns-setup-step-nav-icon", attr: { "aria-hidden": "true" } });
      setIcon(iconEl, icon);
      button.createSpan({ cls: "fns-setup-step-nav-label", text: label });
      return button;
    };
    const prev = makeNavButton("fns-setup-step-nav fns-setup-step-prev", tr("上一步", "Back"), "chevron-left");
    prev.disabled = true;
    const track = stepper.createDiv({ cls: "fns-setup-track", attr: { "aria-hidden": "true" } });
    for (let i = 1; i <= count; i++) track.createDiv({ cls: i <= stepNumber ? "is-filled" : "" });
    const next = makeNavButton("fns-setup-step-nav fns-setup-step-next", tr("下一步", "Next"), "chevron-right");
    next.disabled = true;
    prev.onclick = () => { if (!prev.disabled) this.navPrev?.(); };
    next.onclick = () => { if (!next.disabled) this.navNext?.(); };
    this.stepPrevBtn = prev;
    this.stepNextBtn = next;
  }

  private setStepNav(prev?: () => void, next?: () => void) {
    this.navPrev = prev;
    this.navNext = next;
    if (this.stepPrevBtn) this.stepPrevBtn.disabled = !prev;
    if (this.stepNextBtn) this.stepNextBtn.disabled = !next;
  }

  constructor(private plugin: FastSync, private readonly deployFirst=false) {
    super(plugin.app);
    this.imported = !!plugin.importedConnection;
    this.vault = plugin.importedConnection?.vault || plugin.settings.vault || plugin.app.vault.getName();
    this.api = plugin.importedConnection?.api || plugin.settings.api;
  }
  onOpen() {
    this.modalEl.addClass("fns-setup");
    this.show(this.deployFirst ? 7 : this.plugin.importedConnection ? 2 : 0);
  }
  onClose() {
    this.modalEl.querySelector(".fns-service-nav")?.remove();
    this.modalEl.querySelector(".fns-setup-footer")?.remove();
    this.generation++;
    window.clearInterval(this.timer);
    this.token = "";
    this.contentEl.empty();
  }

  /** 创建固定在 modal footer 的操作按钮容器 / Create the fixed modal footer action container */
  private getSetupFooter(): HTMLElement {
    this.modalEl.querySelector(".fns-setup-footer")?.remove();
    return this.modalEl.createDiv({ cls: "fns-setup-footer" });
  }

  /** 为返回类按钮添加左侧 arrow-left 图标与文字 / Add a leading arrow-left icon plus label to back buttons */
  private decorateBackButton(button: ButtonComponent, text: string): ButtonComponent {
    button.setButtonText(text);
    const iconEl = button.buttonEl.createSpan({ cls: "fns-setup-back-icon", attr: { "aria-hidden": "true" } });
    setIcon(iconEl, "arrow-left");
    button.buttonEl.prepend(iconEl);
    return button;
  }
  /** 以 Obsidian 原生 warning callout 样式渲染提示 / Render a notice using Obsidian's native warning callout style */
  private warningCallout(text: string, parent: HTMLElement = this.contentEl): HTMLElement {
    const callout = parent.createDiv({ cls: "callout fns-setup-callout", attr: { "data-callout": "warning" } });
    callout.setAttribute("role", "alert");
    const title = callout.createDiv({ cls: "callout-title" });
    const icon = title.createDiv({ cls: "callout-icon", attr: { "aria-hidden": "true" } });
    setIcon(icon, "alert-triangle");
    title.createDiv({ cls: "callout-title-inner", text: tr("警告", "Warning") });
    const content = callout.createDiv({ cls: "callout-content" });
    content.createEl("p", { text });
    return callout;
  }

  private heading(index: number, title: string) {
    const count=this.imported?2:6;
    if (this.imported && index>2) {
      // Imported flow reuses non-imported step numbers: 3 (choose vault) -> 1, 6 (review) -> 2.
      // 导入流程复用非导入步骤编号：3（选择远端库）→ 1，6（核对首次传输）→ 2。
      index = index >= 6 ? 2 : 1;
    }
    this.setTitle((index ? tr("第 "+index+" 步 / "+count, "Step "+index+" of "+count) : tr("开始前", "Before setup"))+"  ·  "+title);
    this.titleEl.tabIndex = -1;
    this.titleEl.focus();
    if (!index) return;
    this.buildStepper(index, count);
  }
  private action(label: string, detail: string, icon: string, run: () => void, primary=false) {
    const button = this.contentEl.createEl("button",{cls:"fns-setup-choice"+(primary?" is-primary":"")});
    setIcon(button.createSpan({cls:"fns-setup-icon"}), icon);
    const copy = button.createSpan({cls:"fns-setup-copy"});
    copy.createEl("strong",{text:label});
    copy.createEl("small",{text:detail});
    setIcon(button.createSpan({cls:"fns-setup-arrow"}),"chevron-right");
    button.onclick = run;
    return button;
  }
  private serviceLinks(el: HTMLElement) {
    const row = el.createDiv({cls:"fns-service-links"});
    for (const [label, href] of [
      [tr("服务端仓库","Service repository"), serviceRepo+"/tree/deploy/directional-sync"],
      [tr("上游部署指南","Upstream install guide"), "https://github.com/haierkeys/fast-note-sync-service/blob/master/"+tr("docs/README.zh-CN.md#-快速部署","README.md#-quick-deployment")],
    ]) {
      row.createEl("a",{text:label, href, attr:{target:"_blank",rel:"noopener noreferrer"}});
    }
  }

  private deployment(index: number) {
    const el=this.contentEl;
    const titles = [
      tr("安装服务端","Install the service"),
      tr("连接管理后台","Open the admin console"),
      tr("初始化管理员","Set up the admin account"),
      tr("连接此设备","Connect this device")
    ];
    const n=index+1;
    this.setTitle(tr("部署 "+n+" / 4","Deploy "+n+" of 4")+" · "+titles[index]);
    this.titleEl.tabIndex=-1;
    this.titleEl.focus();
    this.buildStepper(n, 4);
    {
      const backTarget = this.plugin.importedConnection ? 2 : 0;
      const configured = !!this.plugin.settings.apiToken;
      this.setStepNav(
        () => this.show(index ? index + 6 : backTarget),
        () => this.show(index < 3 ? index + 8 : configured ? 0 : 2)
      );
    }
    const note=(text:string)=>el.createEl("p",{text});
    const steps=(items:string[])=>{
      const list=el.createEl("ol",{cls:"fns-service-steps"});
      for (const text of items) list.createEl("li",{text});
    };
    if(index===0) {
      note(tr("已有服务可直接连接。新建服务可参考上游的脚本、Docker 或二进制安装说明。","Already have a server? Connect directly. For a new one, the upstream guide covers scripts, Docker and binary installs."));
      if(!this.plugin.settings.apiToken) new Setting(el).addButton(b=>b.setButtonText(tr("连接已有服务器","Connect to my server")).onClick(()=>this.show(2)));
      this.serviceLinks(el);
      el.createEl("h4",{text:tr("本插件配套版 · Docker","Companion server · Docker")});
      note(tr("在装有 Docker、curl、tar 和 OpenSSL 的 Linux 服务器上，从空目录运行安装命令。将构建 3.9.0，数据保存在 fns-server/data，仅本机可访问端口 9000。","Run in an empty directory on Linux with Docker, curl, tar and OpenSSL. Builds 3.9.0, stores data in fns-server/data and binds port 9000 to localhost only."));
      copy(el,tr("复制安装命令","Copy install commands"),setupScript);
    } else if(index===1) {
      note(tr("在运行服务的电脑上打开管理后台。若已有 HTTPS 地址，请在浏览器访问该地址。","Open the console on the computer running the service. If you already have an HTTPS address, open it in your browser."));
      el.createEl("a",{text:tr("打开本机管理后台","Open local console"),href:"http://127.0.0.1:9000",attr:{target:"_blank",rel:"noopener noreferrer"}});
      note(tr("使用远程服务器且尚未配置 HTTPS 时，在电脑上将 user@host 换成 SSH 登录地址，保持隧道开启后再打开本机后台。","For a remote server without HTTPS, replace user@host with your SSH login on your computer. Keep the tunnel running and open the local console."));
      copy(el,tr("复制 SSH 隧道命令","Copy SSH tunnel"),"ssh -N -L 127.0.0.1:9000:127.0.0.1:9000 user@host",tr("查看 SSH 隧道命令","Review SSH tunnel"));
      note(tr("打不开？在服务器上检查服务是否为 healthy，数据库是否为 connected。","Cannot connect? Check for healthy and a connected database on the server."));
      copy(el,tr("复制检查命令","Copy health check"),"curl -fsS http://127.0.0.1:9000/api/health",tr("查看检查命令","Review health check"));
    } else if(index===2) {
      note(tr("仅首次部署需要初始化。已有账号请直接登录并前往下一步。","Only new installations need this step. If you already have an account, sign in and continue."));
      steps([
        tr("在管理后台注册首个账号并登录。","Register your first account in the console and sign in."),
        tr("在「系统设置」中选择「将当前用户设为管理员」，核对管理员 UID。","In System settings, set the current user as administrator and verify the admin UID."),
        tr("关闭「开放注册」，保存后确认设置生效。","Turn off open registration, save and verify the change.")
      ]);
      this.warningCallout(tr("完成以上设置前，仅通过本机或 SSH 隧道访问后台。","Keep access local or through SSH until setup is complete."));
    } else {
      steps([
        tr("在「令牌管理」为本机创建独立令牌。选择 ObsidianPlugin，允许 REST 和 WebSocket。","In Tokens, create a separate token for this device. Select ObsidianPlugin and allow REST and WebSocket."),
        tr("授予目标库清单读取和所需的同步权限。第二台设备请选择已有库。","Grant inventory read and the required sync permissions. On a second device, choose the existing vault."),
        tr("在连接页填写服务地址，将令牌粘贴到「本机令牌」。请勿将令牌保存到笔记。","Enter the server URL and paste the token into Device token on the connection page. Keep it out of notes.")
      ]);
      note(tr("本机或隧道使用 http://127.0.0.1:9000。其他设备请使用支持 WebSocket 的 HTTPS 地址。","Use http://127.0.0.1:9000 locally or through the tunnel. Other devices need an HTTPS address with WebSocket support."));
    }
    const configured=!!this.plugin.settings.apiToken;
    const back=this.plugin.importedConnection ? 2 : 0;
    const nav=new Setting(this.getSetupFooter());
    nav.addButton(b=>this.decorateBackButton(b, index?tr("上一步","Back"):tr("返回向导","Back to setup")).onClick(()=>this.show(index?index+6:back)));
    nav.addButton(b=>b.setCta().setButtonText(index<3?tr("下一步","Next"):configured?tr("返回向导","Back to setup"):tr("连接服务器","Connect to server")).onClick(()=>this.show(index<3?index+8:configured?0:2)));
  }

  /** 同步策略设置步骤 / Sync policy setup step */
  private renderPolicyStep() {
    const p = this.plugin, el = this.contentEl;
    this.heading(4, tr("同步策略设置", "Sync policy"));
    const note = (text: string) => el.createEl("p", { text });
    note(tr("选择哪些内容参与同步，之后也可在同步设置中修改。", "Choose what participates in sync. You can change these later in Sync settings."));

    new Setting(el)
      .setName(tr("黑白名单模式", "List mode"))
      .setDesc(tr("黑名单模式：除忽略列表和排除后缀外全部同步；白名单模式：仅同步优先列表（白名单）中的路径。", "Blacklist: sync everything except the ignore list and excluded extensions. Whitelist: sync only paths in the priority (whitelist) list."))
      .addDropdown(dropdown => dropdown
        .addOption("blacklist", tr("黑名单模式（排除列表）", "Blacklist (exclude listed)"))
        .addOption("whitelist", tr("白名单模式（仅同步优先列表）", "Whitelist (only listed)"))
        .setValue(p.settings.syncListMode === "whitelist" ? "whitelist" : "blacklist")
        .onChange(async value => {
          p.settings.syncListMode = value === "whitelist" ? "whitelist" : "blacklist";
          await p.saveSettings();
        }));

    const toggle = (
      name: string,
      desc: string,
      key: "syncEnabled" | "configSyncEnabled" | "pdfSyncEnabled" | "offlineDeleteSyncEnabled" | "manualSyncEnabled" | "readonlySyncEnabled",
      after?: (value: boolean) => void
    ) => new Setting(el)
      .setName(name)
      .setDesc(desc)
      .setClass("fns-setting-item-checkbox")
      .addToggle(t => t.setValue(!!p.settings[key]).onChange(async value => {
        p.settings[key] = value;
        if (after) after(value);
        await p.saveAndReloadServices(key);
      }));

    toggle(
      tr("自动同步笔记和附件", "Sync notes and attachments"),
      tr("开启后自动上传与下载笔记和附件。", "Automatically upload and download notes and attachments."),
      "syncEnabled"
    );
    toggle(
      tr("同步配置", "Sync configuration"),
      tr("同步 Obsidian 配置目录及自定义配置目录。", "Sync the Obsidian config directory and any custom config directories."),
      "configSyncEnabled"
    );
    toggle(
      tr("同步 PDF 状态", "Sync PDF state"),
      tr("同步 PDF 的阅读位置等状态。", "Sync PDF reading state such as reading positions."),
      "pdfSyncEnabled"
    );
    toggle(
      tr("同步离线删除", "Sync offline deletions"),
      tr("离线时删除的文件在重新联网后同步删除。", "Deletions made offline are synced after reconnecting."),
      "offlineDeleteSyncEnabled"
    );
    toggle(
      tr("手动同步模式", "Manual sync mode"),
      tr("仅手动触发同步，不自动上传或下载。", "Only sync when triggered manually; do not auto upload or download."),
      "manualSyncEnabled",
      value => { if (!value) p.setSetupHold(false); }
    );
    toggle(
      tr("只读同步模式", "Read-only sync mode"),
      tr("仅接收服务端更新，不上传本地修改。", "Only receive remote updates and never upload local changes."),
      "readonlySyncEnabled"
    );

    const editList = (
      name: string,
      desc: string,
      key: "syncExcludeFolders" | "syncExcludeExtensions" | "syncExcludeWhitelist",
      editLabel: string,
      showCaseSensitive: boolean,
      placeholder: string,
      usePathSuggest: boolean
    ) => {
      const count = parseRules(p.settings[key] || "[]").length;
      new Setting(el)
        .setName(name)
        .setDesc(`${desc} (${tr("当前", "Current")}: ${count})`)
        .addButton(button => button.setButtonText(editLabel).onClick(() => {
          new RuleEditorModal(
            p.app,
            name,
            desc,
            parseRules(p.settings[key] || "[]"),
            async (next: SyncRule[]) => {
              p.settings[key] = stringifyRules(next);
              await p.saveAndReloadServices();
            },
            showCaseSensitive,
            tr("添加规则", "Add rule"),
            placeholder,
            usePathSuggest
          ).open();
        }));
    };

    editList(
      tr("忽略列表", "Ignore list"),
      tr("同步时跳过匹配的笔记、附件或配置路径。", "Skip matching notes, attachments, or config paths during sync."),
      "syncExcludeFolders",
      tr("编辑忽略列表", "Edit ignore list"),
      true,
      tr("输入路径或表达式", "Enter path or pattern"),
      true
    );
    editList(
      tr("排除后缀名", "Excluded extensions"),
      tr("按扩展名跳过文件，例如 .tmp、.log。", "Skip files by extension, e.g. .tmp, .log."),
      "syncExcludeExtensions",
      tr("编辑排除后缀", "Edit extensions"),
      false,
      ".tmp",
      false
    );
    editList(
      tr("优先列表（白名单）", "Priority list (whitelist)"),
      tr("匹配路径始终同步，优先级高于忽略列表。", "Matching paths always sync and override the ignore list."),
      "syncExcludeWhitelist",
      tr("编辑优先列表", "Edit priority list"),
      true,
      tr("输入路径或表达式", "Enter path or pattern"),
      true
    );

    new Setting(el)
      .setName(tr("忽略建议", "Suggested exclusions"))
      .setDesc(tr("预览并选择推荐的排除规则。", "Review and choose recommended exclusion rules."))
      .addButton(button => button.setButtonText(tr("查看建议", "Review suggestions")).onClick(() => new IgnoreGuide(p).open()));

    const footer = this.getSetupFooter();
    new Setting(footer)
      .addButton(button => this.decorateBackButton(button, tr("上一步", "Back")).onClick(() => this.show(6)))
      .addButton(button => button
        .setCta()
        .setButtonText(tr("下一步 · 个性化设置", "Next · Personalization"))
        .onClick(() => this.show(12)));

    this.setStepNav(() => this.show(6), () => this.show(12));
  }

  /** 个性化设置步骤 / Personalization setup step */
  private renderPersonalizationStep() {
    const p = this.plugin, el = this.contentEl;
    this.heading(5, tr("个性化设置", "Personalization"));
    el.createEl("p", {
      text: tr("调整状态栏、悬浮按钮与快捷面板的显示方式。点击组件图标可预览对应样式。", "Customize the status bar, floating button and quick panel. Click a component icon to preview its style."),
    });

    const statusIconsSetting = new Setting(el)
      .setName(tr("状态栏图标", "Status bar icons"))
      .setDesc(tr("选择在状态栏中显示哪些图标。隐藏的图标仍可通过命令和菜单访问。", "Choose which icons appear in the status bar. Hidden icons remain accessible via commands and menus."));
    renderStatusBarIconToggles(statusIconsSetting, p);

    const floatingSectionsSetting = new Setting(el)
      .setName(tr("悬浮快捷面板显示内容", "Floating quick panel content"))
      .setDesc(tr("点击标签切换组件，点击右侧眼睛预览。完整面板始终显示全部内容。", "Toggle a label to show or hide a section. Use the eye to preview it. The full dashboard shows all sections."));
    renderFloatingPanelSectionToggles(floatingSectionsSetting, p);

    const floatingButtonsSetting = new Setting(el)
      .setName(tr("悬浮球快捷按钮", "Floating ball buttons"))
      .setDesc(tr("点击图标开关控制悬浮球弹出面板顶部快捷按钮的显示与隐藏。", "Toggle which quick action buttons appear in the floating ball popup."));
    renderFloatingButtonToggles(floatingButtonsSetting, p);

    const toggle = (
      name: string,
      desc: string,
      key: "dashboardOnStartup" | "floatingStatus" | "floatingCustomActionEnabled" | "showSyncIndicator",
      after?: (value: boolean) => void
    ) => new Setting(el)
      .setName(name)
      .setDesc(desc)
      .setClass("fns-setting-item-checkbox")
      .addToggle(t => t.setValue(!!p.settings[key]).onChange(async value => {
        p.settings[key] = value;
        if (after) after(value);
        await p.saveSettings();
      }));

    toggle(
      tr("启动时打开同步面板", "Open sync dashboard on startup"),
      tr("打开库时自动显示完整同步面板。", "Show the full sync dashboard automatically when the vault opens."),
      "dashboardOnStartup"
    );
    toggle(
      tr("悬浮同步按钮", "Floating sync button"),
      tr("按住可拖动并吸附到任意边缘；右键或长按可打开快捷操作。", "Hold to drag and snap to either edge. Right-click or hold for shortcuts."),
      "floatingStatus"
    );

    let setActionValue: (value: string) => void = () => {};
    toggle(
      tr("自定义单击动作", "Custom single-click action"),
      tr("关闭时点击悬浮球打开快捷面板；开启时点击执行所选动作，长按仍打开面板。", "When off, clicking the floating ball opens the quick panel. When on, clicking runs the selected action; long-press still opens the panel."),
      "floatingCustomActionEnabled",
      value => {
        if (value && !isFloatingActionId(p.settings.floatingAction)) {
          p.settings.floatingAction = "sync";
          setActionValue("sync");
        }
      }
    );
    new Setting(el)
      .setName(tr("单击动作", "Single-click action"))
      .setDesc(tr("启用自定义单击动作时，点击悬浮球执行的动作。", "Action run when clicking the floating ball with custom single-click action enabled."))
      .addDropdown(dropdown => {
        for (const action of FLOATING_ACTIONS) dropdown.addOption(action.id, $(action.labelKey));
        setActionValue = value => { dropdown.setValue(value); };
        dropdown
          .setValue(isFloatingActionId(p.settings.floatingAction) ? p.settings.floatingAction : "sync")
          .onChange(async value => {
            if (!isFloatingActionId(value)) return;
            p.settings.floatingAction = value;
            await p.saveSettings();
          });
      });

    toggle(
      tr("显示同步状态指示器", "Show sync status indicator"),
      tr("开启后，数据传输时会在图标按钮右下角显示旋转图标。", "When enabled, shows a spinning icon at the bottom-right of icon buttons during data transfer."),
      "showSyncIndicator",
      value => { if (!value) p.menuManager?.setSyncStatus(false); }
    );

    new Setting(el)
      .setHeading()
      .setName($("setting.shortcut.title"))
      .setDesc($("setting.shortcut.title_desc"));
    bindShortcutSetting(
      el, p,
      $("setting.shortcut.open_log"),
      $("setting.shortcut.open_log_desc"),
      "open-sync-log",
      "Mod+Shift+Q",
    );
    bindShortcutSetting(
      el, p,
      $("setting.shortcut.open_menu"),
      $("setting.shortcut.open_menu_desc"),
      "open-sync-menu",
      "Mod+Shift+W",
    );
    bindShortcutSetting(
      el, p,
      $("setting.shortcut.open_settings"),
      $("setting.shortcut.open_settings_desc"),
      "open-settings",
      "Mod+Shift+S",
    );

    const footer = this.getSetupFooter();
    new Setting(footer)
      .addButton(button => this.decorateBackButton(button, tr("上一步", "Back")).onClick(() => this.show(11)))
      .addButton(button => button
        .setCta()
        .setButtonText(tr("下一步 · 核对首次传输", "Next · Review transfer"))
        .onClick(() => this.show(3)));

    this.setStepNav(() => this.show(11), () => this.show(3));
  }

  private show(page: number) {
    const generation = ++this.generation;
    void Promise.resolve().then(() => { if (this.generation === generation) tagSetupLayout(this.modalEl); });

    window.clearInterval(this.timer);
    const el = this.contentEl, p = this.plugin;
    el.empty();
    this.modalEl.querySelector(".fns-service-nav")?.remove();
    this.modalEl.querySelector(".fns-setup-footer")?.remove();
    el.scrollTop = 0;
    this.navPrev = undefined;
    this.navNext = undefined;
    this.stepPrevBtn = null;
    this.stepNextBtn = null;
    if (page===2 && !this.token && p.settings.apiToken) this.token = p.settings.apiToken;
    if (page===6 && !this.token && p.settings.apiToken) this.token = p.settings.apiToken;
    if (page===11) {this.renderPolicyStep();return;}
    if (page===12) {this.renderPersonalizationStep();return;}
    if (page>=7 && page<=10) {this.deployment(page-7);return;}
    const active = () => !p.unloaded && el.isConnected && this.generation === generation;
    const note = (text: string) => el.createEl("p", {text});
    const warn = (advice: ReturnType<typeof resourceAdvice>) => {
      if (!advice) return;
      this.warningCallout(advice.text, el);
    };
    const configured = !!(p.settings.api && p.settings.apiToken);
    const imported = !!p.importedConnection;
    if (page === 0) {
      this.heading(1,tr("准备同步","Set up sync"));
      warn(resourceAdvice());
      note(tr("先将笔记库和隐藏配置复制到同步目录外。首次传输前，你还可以核对方向。","Back up your vault and hidden settings outside the sync folder. You’ll review the direction before transferring files."));
      let primaryNext: (() => void) | undefined;
      if (configured) {
        const status=note("");
        status.setAttribute("role","status");
        const check=this.action(tr("核对同步方向","Review transfer direction"),p.settings.vault,"arrow-right-left",()=>{
          const {api,apiToken,vault}=p.settings;
          check.disabled=true;
          status.setText(tr("正在核对远端库…","Checking the remote vault…"));
          void Promise.resolve().then(()=>checkConnection(endpoint(api,true),apiToken,active)).then(({list,advice})=>{
            if (!active() || vault!==p.settings.vault || api!==p.settings.api || apiToken!==p.settings.apiToken) return;
            this.api=api; this.token=apiToken; this.vault=vault; this.remotes=list;
            this.advice=advice;
            const direction=firstDirection(list,vault);
            this.direction=direction==="choose"?undefined:direction;
            this.show(3);
          }).catch(()=>{
            if(active()) status.setText(tr("无法确认远端库，请检查远程设置。","Could not verify the vault. Check remote settings."));
          }).finally(()=>{check.disabled=false;});
        },true);
        primaryNext = () => check.click();
      } else {
        const connect=this.action(tr("连接已有服务器","Connect to my server"),tr("用设备令牌查找远端库","Find vaults with a device token"),"server",()=>this.show(2),true);
        primaryNext = () => connect.click();
      }
      if (configured) this.action(tr("编辑连接和客户端名称","Edit connection and client name"),p.getClientName(),"monitor",()=>this.show(2));
      this.action(tr("部署服务端","Deploy the service"),"fast-note-sync-service · Docker · "+tr("分步安装","Step by step"),"server-cog",()=>this.show(7));
      this.serviceLinks(el);
      const links=el.createDiv({cls:"fns-setup-links"});
      links.createEl("button",{text:tr("设置排除项","Choose what to exclude")}).onclick=()=>new IgnoreGuide(p).open();
      links.createEl("button",{text:tr("备份与恢复","Recovery and backups")}).onclick=()=>this.show(4);
      this.setStepNav(undefined, primaryNext);
      return;
    }
    if (page === 2) {
      this.heading(imported?0:2,imported?tr("验证此设备","Verify this device"):tr("连接服务器","Connect to your server"));
      warn(resourceAdvice());
      if (imported) note(tr("发现随库带入的连接配置。此设备尚未同步。请核对服务器地址，并为本机创建独立令牌。关闭窗口将保持暂停，可在命令面板重新验证。","Imported settings found. Sync is paused. Check the address and create a separate token for this device. Reopen verification from the command palette if you close this window."));
      else note(tr("为每台设备创建独立令牌，允许 ObsidianPlugin 使用 REST 和 WebSocket。","Use a separate token for each device with REST and WebSocket access for ObsidianPlugin."));
      const help=el.createDiv({cls:"fns-service-links"});
      help.createEl("button",{text:tr("部署服务端 · 安装步骤","Deploy the service · Instructions")}).onclick=()=>this.show(7);
      help.createEl("a",{text:"GitHub ↗",href:serviceRepo+"/tree/deploy/directional-sync",attr:{target:"_blank",rel:"noopener noreferrer"}});
      new Setting(el).setName(tr("服务器地址","Server URL")).addText(t=>t.setValue(this.api)
        .setPlaceholder("https://sync.example.com").onChange(v=>{this.api=v;}));
      new Setting(el).setName(tr("本机令牌","Device token")).addText(t=>{
        t.inputEl.type="password";
        t.inputEl.autocomplete="off";
        t.setValue(this.token).onChange(v=>{this.token=v;});
      });
      const name = this.clientName ?? storedClientName(p);
      const client = new Setting(el).setName(tr("客户端名称","Client name"));
      const preview = (value:string) => client.setDesc(tr("本机显示名为 ","This device will appear as ") + (p.getClientName(value.trim()) || "Obsidian"));
      preview(name);
      client.addText(t=>t.setValue(name).setPlaceholder(tr("可选，例如「工作平板」","Optional, e.g. Work tablet")).onChange(value=>{
        this.clientName=value;
        preview(value);
      }));
      const status=note("");
      status.setAttribute("role","status");
      let verifyBtn: HTMLButtonElement | null = null;
      new Setting(this.getSetupFooter()).addButton(b=>{verifyBtn=b.buttonEl;b.setCta().setButtonText(tr("验证并查找笔记库","Verify and find vaults")).onClick(async()=>{
        let api:string;
        try {api=endpoint(this.api,true);} catch {
          status.setText(tr("请使用 HTTPS 或本机回环地址。","Use HTTPS or a local loopback address.")); return;
        }
        const token=this.token.trim(), raw=this.api;
        b.setDisabled(true);
        try {
          if (!token || (imported && await p.matchesImportedToken(token))) {
            status.setText(tr("请输入为本机新建的设备令牌。","Enter a new token for this device."));return;
          }
          if (!active() || raw!==this.api || token!==this.token.trim()) return;
          status.setText(tr("正在验证服务和令牌…","Checking service and token…"));
          const {list:remotes,advice,serverVersion}=await checkConnection(api,token,()=>active() && raw===this.api && token===this.token.trim());
          if (!active()) return;
          if (raw!==this.api || token!==this.token.trim()) {status.setText(tr("内容已更改，请重新验证。","Details changed. Verify again."));return;}
          this.api=api;this.token=token;this.remotes=remotes;this.advice=advice;this.detectedServerVersion=serverVersion;
          if (remotes.length===1) this.vault=remotes[0].vault;
          this.show(isOutdatedServerVersion(serverVersion) ? 13 : 6);
        } catch {
          if(active()) status.setText(tr("验证未通过。请检查服务地址、网络及令牌的 REST 笔记库读取权限。","Verification failed. Check the server, connection and REST vault permissions."));
        } finally {if(active()) b.setDisabled(false);}
      });});
      if(imported) return;
      this.setStepNav(() => this.show(0), () => verifyBtn?.click());
    } else if(page===13) {
      this.heading(imported?0:3,tr("建议升级服务端版本","Upgrade your sync server"));
      warn({ key: "server-upgrade", text: tr(
        `检测到当前服务端版本为 v${this.detectedServerVersion}，低于本插件配套版本 v${TARGET_SERVICE_VERSION}。`,
        `Your server is running v${this.detectedServerVersion}, which is older than the companion v${TARGET_SERVICE_VERSION} release.`) });
      note(tr(
        "你的现有笔记、数据库和设备令牌都可以直接保留，无需重新初始化。升级到最新版服务端后，可立即启用更快的增量同步、本地缓存静默自愈、配置历史回滚以及重启不断档能力。",
        "Your existing notes, database, and device tokens stay intact—no fresh setup needed. Upgrading unlocks faster incremental sync, silent cache self-healing, config history rollback, and restart-resilient replay."));
      const list = el.createEl("ol", { cls: "fns-service-steps" });
      for (const item of [
        tr("先备份服务端 storage/ 与 config/ 目录，防止意外。", "Back up your server's storage/ and config/ folders first."),
        tr("拉取最新版服务端镜像或二进制（v3.9.0+）并重启容器/服务。", "Pull the latest server image or binary (v3.9.0+) and restart the service."),
        tr("等待服务端启动完成后，点击下方「已升级，重新检测」继续。", "Once the server is back up, click Re-check version below to continue."),
      ]) list.createEl("li", { text: item });
      const links = el.createDiv({ cls: "fns-service-links" });
      links.createEl("a", { text: tr("查看服务端发布页 ↗", "Server Releases ↗"), href: `${serviceRepo}/releases`, attr: { target: "_blank", rel: "noopener noreferrer" } });
      links.createEl("button", { text: tr("查看部署说明", "Deployment guide") }).onclick = () => this.show(7);
      const status = note("");
      status.setAttribute("role", "status");
      let recheckBtn: HTMLButtonElement | null = null;
      new Setting(this.getSetupFooter())
        .addButton(b => b.setButtonText(tr("暂不升级，继续连接", "Continue anyway")).onClick(() => this.show(6)))
        .addButton(b => {
          recheckBtn = b.buttonEl;
          b.setCta().setButtonText(tr("已升级，重新检测", "Re-check version")).onClick(async () => {
            b.setDisabled(true);
            status.setText(tr("正在重新检测服务端版本…", "Checking server version…"));
            try {
              const { list: remotes, advice, serverVersion } = await checkConnection(this.api, this.token, active);
              if (!active()) return;
              this.remotes = remotes; this.advice = advice; this.detectedServerVersion = serverVersion;
              if (remotes.length === 1) this.vault = remotes[0].vault;
              if (isOutdatedServerVersion(serverVersion)) {
                status.setText(tr(
                  `当前仍检测到 v${serverVersion}。请确认新版本已启动，或点击「暂不升级，继续连接」。`,
                  `Still seeing v${serverVersion}. Confirm the new version is running, or click Continue anyway.`));
                return;
              }
              this.show(6);
            } catch {
              if (active()) status.setText(tr("暂时无法连接到服务端，请稍候重试。", "Could not reach the server yet. Try again in a moment."));
            } finally {
              if (active()) b.setDisabled(false);
            }
          });
        });
      if (!imported) this.setStepNav(() => this.show(2), () => recheckBtn?.click());
    } else if(page===6) {
      this.heading(3,tr("选择远端库","Choose a remote vault"));
      warn(this.advice);
      note(this.remotes.length?tr("已找到授权访问的远端库。接入新设备时，优先选择已有库并单向拉取。","Choose an existing vault to pull onto this device."):tr("当前令牌下未发现已有库。建议从本机单向推送。","No vaults visible to this token. Start by pushing from this device."));
      let approvedNewName = "";
      let backupToggle: ToggleComponent | undefined;
      let saveButton: ButtonComponent | undefined;
      const backupWarning = tr("请先确认备份并核对库名", "Confirm backup and vault first");
      const continueLabel = this.imported
        ? tr("保存并核对方向", "Save and review direction")
        : tr("下一步 · 同步策略设置", "Next · Sync policy");
      this.confirmed = false;
      const refreshActions = () => {
        if (!active()) return;
        const blocked = !this.confirmed || this.saving;
        const label = this.saving ? tr("正在保存…", "Saving…") : !this.confirmed ? backupWarning :
          approvedNewName ? tr("再次点击确认新建库", "Confirm new vault") : continueLabel;
        saveButton?.setButtonText(label).setDisabled(blocked);
        saveButton?.buttonEl.toggleClass("fns-backup-required", !this.confirmed);
        const next = this.stepNextBtn;
        if (next) {
          next.disabled = blocked;
          next.title = label;
          next.setAttribute("aria-label", label);
          next.toggleClass("fns-backup-required", !this.confirmed);
          next.querySelector(".fns-setup-step-nav-label")?.setText(this.confirmed ? tr("下一步", "Next") : tr("未确认备份", "Backup required"));
        }
      };
      const choices=el.createDiv({cls:"fns-setup-vaults"});
      new Setting(el).setName(tr("远端库名","Remote vault")).addText(t=>{
        const update = () => {
          approvedNewName = "";
          this.confirmed = false;
          backupToggle?.setValue(false);
          refreshActions();
          for(const b of Array.from(choices.querySelectorAll("button"))) b.setAttribute("aria-pressed",String(b.textContent===this.vault.trim()));
          const dir=firstDirection(this.remotes,this.vault.trim());
          suggestion.setText(dir==="pull"?tr("已有库 · 推荐单向比对拉取","Existing vault · Compare and pull"):dir==="choose"?tr("库名不匹配。请先选择已有库，或确认要新建。","No match. Select a vault above or confirm a new one."):tr("新库 · 推荐单向推送","New vault · Push from this device"));
        };
        t.setValue(this.vault).onChange(v=>{this.vault=v;update();});
        for(const remote of this.remotes) {
          const b=choices.createEl("button",{text:remote.vault});
          b.onclick=()=>{this.vault=remote.vault;t.setValue(this.vault);update();};
        }
        const suggestion=note("");
        update();
      });
      this.backupOptions();
      new Setting(el).setName(tr("我已完成备份并核对库名","I have backed up and verified the vault"))
        .setDesc(tr("请按上方说明手动备份本机库和已有远端库，确认无误后再继续。","Follow the steps above to manually back up this device and any existing remote vault before continuing."))
        .addToggle(t => {
          backupToggle = t;
          t.setValue(false).onChange(value => {
            this.confirmed = value;
            approvedNewName = "";
            status.setText("");
            refreshActions();
          });
        });
      const status=note("");
      status.setAttribute("role","status");
      let saveBtn: HTMLButtonElement | null = null;
      const saveFooter = this.getSetupFooter();
      new Setting(saveFooter).addButton(b=>this.decorateBackButton(b, tr("重新验证","Back to verification")).onClick(()=>this.show(2))).addButton(b=>{saveBtn=b.buttonEl;
        saveButton = b;
        b.buttonEl.setAttribute("aria-live", "polite");
        b.setCta().onClick(async()=>{
        const vault=this.vault.trim(),token=this.token;
        if(this.saving || !active()) return;
        if(!vault || !token || /[\\/]/.test(vault) || Array.from(vault).some(c=>c.charCodeAt(0)<32) || !this.confirmed) {
          status.setText(tr("请确认备份安排并填写不含斜杠的库名。","Confirm your backup plan and use a vault name without slashes."));return;
        }
        const direction=firstDirection(this.remotes,vault);
        if(direction==="choose" && approvedNewName!==vault) {
          approvedNewName=vault;
          refreshActions();
          status.setText(tr("将新建远端库，再点一次确认。","Press again to create a new vault.")+" "+vault);
          return;
        }
        this.direction=direction==="pull"?"pull":"push";
        const {api,apiToken,vault:oldVault,manualSyncEnabled}=p.settings;
        if (!token) return;
        const oldName=storedClientName(p);
        const newName=this.clientName?.trim() ?? oldName;
        const sameConnection = !!apiToken && api === this.api && oldVault === vault && apiToken === token;
        if (oldName === newName && sameConnection && !imported) {
          if(active()) this.show(this.imported ? 3 : 11);
          return;
        }
        this.saving=true;refreshActions();
        const wasConfigured = !!apiToken;
        let saved = false;
        try {
          await commitRemoteDestinationChange(p, {
            // Connecting to a different server/token/vault must start from a clean
            // remote scope, exactly like switching vault names in settings.
            // 连接不同服务器/令牌/库时须从干净的远端范围开始，与设置中切换库名一致。
            shouldReset: !sameConnection && (wasConfigured || imported),
            setItem: "api",
            apply: () => {
              if (newName !== oldName) {
                p.localStorageManager.setMetadata("clientName",newName);
                if (p.localStorageManager.getMetadata("clientName") !== newName) throw Error("Client name not saved");
              }
              const requiresSetupHold = !sameConnection || imported;
              if (requiresSetupHold) p.setSetupHold(true);
              // A changed target starts in the current runtime as manual too, so the
              // first-transfer review cannot be bypassed by an old auto-sync session.
              // 目标变化时当前运行态也强制手动模式，避免旧自动同步会话绕过首次传输方向核对。
              Object.assign(p.settings,{api:this.api,apiToken:token,vault,manualSyncEnabled: requiresSetupHold ? true : (apiToken ? manualSyncEnabled : true)});
              // Only a real connection change needs connection reset/re-register semantics;
              // a client-name-only save must not be treated as a remote scope reset.
              // 只有真实连接变化才需要连接重置/重注册语义；仅客户端名称变更不得视作远端范围重置。
              if (!sameConnection) p.wsSettingChange = true;
            },
            persist: imported ? (afterSave) => p.acceptDevice(afterSave) : undefined,
          });
          this.token="";
          if (sameConnection && newName !== oldName) p.websocket?.sendClientInfo?.();
          p.settingTab?.refresh();
          saved = true;
        } catch {
          // Transaction rollback restores settings, client name, setup hold and local metadata.
          // 事务回滚已恢复设置、客户端名称、setup-hold 与本地元数据。
          if(active()) status.setText(tr("保存失败，请检查存储权限。","Could not save. Check storage permissions."));
        } finally {this.saving=false;refreshActions();}
        if (saved && active()) this.show(this.imported ? 3 : 11);
      });});
      this.setStepNav(() => this.show(2), () => saveBtn?.click());
      refreshActions();
      return;
    } else if(page===3) {
      this.heading(6,tr("核对首次传输方向","Review first transfer"));
      warn(this.advice);
      const target=p.settings.vault, local=p.app.vault.getName(), server=p.settings.api, credential=p.settings.apiToken;
      const unchanged=()=>target===p.settings.vault && server===p.settings.api && credential===p.settings.apiToken;
      this.warningCallout(tr("请确认来源端内容完整。单向比对会覆盖同名文件，删除目标端独有内容。来源为空时会清空目标同步范围。","Check the source first. One-way sync overwrites matching files and deletes target-only items. An empty source clears the target scope."), el);
      this.backupOptions();
      // 状态块位于所有警告之后，图标居左、内容在块内居中
      // Status block sits after all warnings with an icon on the left and centered content
      const statusBox = el.createDiv({ cls: "fns-setup-status", attr: { role: "status" } });
      const statusIcon = statusBox.createSpan({ cls: "fns-setup-status-icon", attr: { "aria-hidden": "true" } });
      const status = statusBox.createSpan({ cls: "fns-setup-status-text" });
      const retry=el.createEl("button",{text:tr("重新认证","Retry authentication")});
      retry.onclick=()=>{
        if (active() && !p.websocket.isAuth && !p.isSyncing) void p.websocket.resume(true);
      };
      const actions: {button:HTMLButtonElement; writesRemote:boolean}[]=[];
      const ready = () => unchanged() && !!p.websocket?.isAuth && (p.websocket.isConnected?.() ?? true);
      const busy = () => p.isSyncing || !!p.syncState?.activeSyncContext || !!p.websocket?.oneWayPending;
      const canTransfer = (writesRemote:boolean) => active() && ready() && p.settings.syncEnabled &&
        !busy() && !(writesRemote && p.settings.readonlySyncEnabled);
      const allowed = (writesRemote:boolean) => canTransfer(writesRemote);
      const start = (writesRemote:boolean, run:()=>void) => {
        if (!allowed(writesRemote)) {
          if (active()) new Notice(tr("同步状态已变化，请重新核对。","Sync state changed. Review the transfer again."));
          return;
        }
        run();
        update();
      };
      const add=(push:boolean)=>{
        const recommended=this.direction===(push?"push":"pull");
        const label=push?tr("单向比对推送","Compare and push"):tr("单向比对拉取","Compare and pull");
        const here=tr("本机 ","Local ")+local, there=tr("远端 ","Remote ")+target;
        const button=this.action(label+(recommended?tr(" · 推荐"," · Recommended"):""),push?here+" → "+there:there+" → "+here,push?"cloud-upload":"cloud-download",()=>{
          if(button.disabled || !allowed(push)) return;
          p.menuManager.oneWay(push?"push":"pull",false,run=>start(push,run));
        },recommended);
        actions.push({button,writesRemote:push});
      };
      add(this.direction==="push");add(this.direction!=="push");
      el.createEl("h4",{text:tr("双向全量同步","Two-way full sync")});
      note(tr("上次同步中断，或两端都有独有文件？请先备份两端，再按当前规则双向核对。","If a sync stopped midway or each vault has unique files, back up both vaults and compare them in both directions."));
      for (const strict of [false,true]) {
        const label = strict ? tr("双向全量 · 严格哈希","Two-way · Strict hash") : tr("双向全量 · 非严格哈希","Two-way · Cached hash");
        const detail = strict ? tr("跳过缓存，重新计算哈希，耗时较长。","Recalculate hashes without the cache. Takes longer.") : tr("复用有效哈希，重新核对全部同步范围。","Compare the entire sync scope using valid cached hashes.");
        const run = strict ? startupFullSync : startupInventorySync;
        const button = this.action(label,detail,strict?"scan-search":"arrow-left-right",()=>{
          if (!allowed(true)) return;
          const message = [
            local+" ↔ "+target,
            detail,
            strict ? tr("大附件仍按服务端协议采样。","Large attachments still use protocol sampling.") : "",
            tr("两端文件都可能被修改或删除。请确认已有备份。","Files on either side may change or be deleted. Confirm that you have backups.")
          ].filter(Boolean).join("\n");
          new ConfirmModal(p.app,label,message,()=>{
            start(true,()=>{void run(p).catch(()=>new Notice(tr("同步失败，请查看同步日志。","Sync failed. Check the sync log.")));});
          },tr("开始同步","Start sync")).open();
        });
        actions.push({button,writesRemote:true});
      }
      let statusState = "";
      const update=()=>{
        const authenticated=ready();
        retry.toggleClass("fns-setup-hidden",authenticated);
        const nextState = !p.settings.syncEnabled ? "warning" : authenticated ? "ready" : "waiting";
        if (statusState !== nextState) {
          statusState = nextState;
          statusBox.toggleClass("is-ready", nextState === "ready");
          statusBox.toggleClass("is-warning", nextState === "warning");
          setIcon(statusIcon, nextState === "ready" ? "circle-check" : nextState === "warning" ? "triangle-alert" : "clock");
        }
        if (!p.settings.syncEnabled) status.setText(tr("请先在同步设置中启用笔记同步。","Enable note sync in settings first."));
        else if (busy()) status.setText(tr("正在同步，请等待本轮结束。","Sync in progress. Wait for this round to finish."));
        else if (authenticated && p.settings.readonlySyncEnabled) status.setText(tr("只读模式下仅可拉取。","Read-only mode allows pulls only."));
        else status.setText(authenticated?tr("设备已认证 · 执行前将再次确认","Authenticated · Confirmation required"):tr("等待认证，请检查令牌和 WebSocket 权限。","Waiting for authentication. Check token and WebSocket access."));
        for(const {button,writesRemote} of actions) button.disabled=!allowed(writesRemote);
      };
      update();this.timer=window.setInterval(update,800);
      note(tr("完成后查看同步日志，核对两端内容，再按需关闭手动同步。","Review the sync log and both vaults before enabling automatic sync."));
      new Setting(this.getSetupFooter()).addButton(b=>b.setButtonText(tr("查看同步日志","View sync log")).onClick(()=>{
        this.close();void p.activateLogView();
      })).addButton(b=>b.setCta().setButtonText(tr("完成","Done")).onClick(()=>this.close()));
      this.setStepNav(() => this.show(this.imported ? 2 : 12));
      return;
    } else {
      this.heading(0,tr("同步异常时怎么办", "Recover safely"));
      this.backupOptions();
      for (const text of [
        tr("先在所有设备暂停同步并保留原件。把各端的库分别复制到同步目录外，写上日期。", "Pause sync everywhere. Make a separate dated copy of each vault outside sync."),
        tr("打开同步日志，按失败路径核对。检查网络、令牌、存储空间和目录权限。配置目录不可读时先恢复访问，切勿清空目录。", "Check failed paths in the sync log. Check network, token, free space and folder permissions. Restore access to unavailable folders without clearing them."),
        tr("比较冲突副本、回收站和备份，找回正确版本后再逐台恢复同步并全量核对。单向覆盖可能抹掉唯一副本。", "Compare conflicts, trash and backups. Restore the right version, then resume and verify one device at a time. A one-way overwrite may erase the only copy."),
        tr("建议每周做一次独立备份，升级和批量修改前再备份一次。定期试着从备份打开一篇笔记和一个附件。", "Keep weekly independent backups and another before upgrades or bulk edits. Practice restoring a note and an attachment.")
      ]) note(text);
    }
    new Setting(this.getSetupFooter()).addButton(button => this.decorateBackButton(button, tr("返回首页", "Back to start")).onClick(() => this.show(0)));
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
    {id:"system", paths:[".DS_Store","Thumbs.db",".trash",".git","node_modules"],
      label:tr("库根目录的系统缓存、回收站、Git 历史和 node_modules", "System caches, trash, Git history and node_modules at the vault root")},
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
  if (signal.aborted) throw new Error("aborted");
  const ids = suggestions("").map(s => s.id);
  const response = await requestUrl({
    url: endpoint(url),
    method: "POST",
    throw: false,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({
      model,
      messages: [{
        role: "user",
        content:
          "Recommend Obsidian sync exclusions for " + (mobile ? "phone and desktop" : "similar desktops") +
          ". Prefer sharing preferences where practical. plugins means enabled plugin list. keys means keyboard shortcuts. Return a JSON array only, using these IDs: " + ids.join(",")
      }],
      max_tokens: 128
    })
  });
  if (signal.aborted) throw new Error("aborted");
  if (response.status < 200 || response.status >= 300) throw new Error();
  const body = response.json as { choices?: { message?: { content?: unknown } }[] } | null;
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error();
  const choices: unknown = JSON.parse(content);
  if (!Array.isArray(choices) || !choices.every((id: unknown): id is string => typeof id === "string" && ids.includes(id))) throw new Error();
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
    void Promise.resolve().then(() => tagSetupLayout(this.modalEl));
    const render = () => {
      preview.empty();
      for (const g of groups) new Setting(preview).setName(g.label).setDesc(g.paths.join(" · "))
        .addToggle(t => t.setValue(selected.has(g.id)).onChange(v => {
          if (v) selected.add(g.id); else selected.delete(g.id);
        }));
    };
    render();
    const details = el.createEl("details",{cls:"fns-service-code"});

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
