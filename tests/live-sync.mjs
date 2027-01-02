// Opt-in integration scenario invoked by download-window.test.mjs.
import assert from "node:assert/strict";
import { vnextProtocol } from "./vnext-protocol-loader.mjs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// These requests run under Node against the isolated loopback test process.
// 仅由 Node 请求独立测试进程的回环地址。
function localRequest(url, { body, ...options }) {
  return new Promise((resolve, reject) => {
    const req = request(url, options, response => {
      response.setEncoding("utf8");
      let text = "";
      response.on("data", chunk => { text += chunk; });
      response.on("error", reject);
      response.on("end", () => resolve(text));
    });
    req.on("error", reject);
    req.end(body);
  });
}

export async function exerciseSync(binary, helpers, api, f) {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const addr = "127.0.0.1:" + probe.address().port;
  await new Promise((r) => probe.close(r));
  const url = "http://" + addr + "/api/user/";
  const dir = await mkdtemp(join(tmpdir(), "fns-live-"));
  const sockets = [];
  let child;
  async function start() {
    child = spawn(resolve(binary), ["run", "-d", dir, "-c", "config.yaml"], {
      cwd: dir,
      stdio: "ignore",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        FNS_SYNC_JOURNAL_DIR: join(dir, "journal"),
        HTTPS_PROXY: "http://127.0.0.1:1",
        HTTP_PROXY: "http://127.0.0.1:1",
      },
    });
    await once(child, "spawn");
    for (let i = 0; i < 150; i++) {
      assert.equal(child.exitCode, null, "test server exited during startup");
      try {
        await localRequest("http://" + addr + "/", {
          signal: AbortSignal.timeout(500),
        });
        return;
      } catch {
        await delay(50);
      }
    }
    throw Error("local service did not start");
  }
  async function stop() {
    for (const ws of sockets.splice(0)) ws.close();
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      const done = once(child, "exit");
      child.kill("SIGKILL");
      await done;
    }
  }
  try {
    await mkdir(join(dir, "config"));
    await writeFile(
      join(dir, "config.yaml"),
      `server:
  http-port: "${addr}"
security:
  auth-token-key: "${crypto.randomUUID()}"
user:
  register-is-enable: true
app:
  file-chunk-size: "512KB"
`,
    );
    await start();
    const password = crypto.randomUUID(),
      username = "testuser";
    const post = async (route, body) =>
      JSON.parse(
        await localRequest(url + route, {
          method: "POST",
          headers: { "x-client": "webgui", "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      );
    const reg = await post("register", {
      username,
      email: "test@example.com",
      password,
      confirmPassword: password,
    });
    assert.equal(reg.code, 1, reg.message);
    const login = await post("login", { credentials: username, password });
    assert.equal(login.code, 1, login.message);
    const issue = JSON.parse(
      await localRequest(url.replace("user/", "token"), {
        method: "POST",
        headers: {
          "x-client": "webgui",
          "Content-Type": "application/json",
          Authorization: "Bearer " + login.data.token,
        },
        body: JSON.stringify({ clientType: "ObsidianPlugin", expiredDays: 1 }),
      })
    );
    assert.equal(issue.code, 1, issue.message);
    const { token } = issue.data;
    const vault = "v";
    const created = JSON.parse(await localRequest(url.replace("user/", "vault"), {
      method: "POST",
      headers: { "x-client": "webgui", "Content-Type": "application/json", Authorization: "Bearer " + login.data.token },
      body: JSON.stringify({vault}),
    }));
    assert.equal(created.code, 2, created.message);
    async function open(name, epoch = "", after = 0, pv = 3) {
      const ws = new WebSocket(
        url.replace("http:", "ws:") +
          "sync?client=ObsidianPlugin&clientName=" +
          name +
          "&clientVersion=4.0.0&pv=" + pv + "&pb=0",
      );
      sockets.push(ws);
      ws.binaryType = "arraybuffer";
      const q = [];
      ws.onmessage = ({ data: d }) => {
        if (typeof d !== "string") return q.push(["bin", d]);
        const i = d.indexOf("|"),
          k = d.slice(0, i),
          v = JSON.parse(d.slice(i + 1));
        q.push([k, v]);
      };
      const send = (k, d) => ws.send(k + "|" + JSON.stringify({ vault, ...d }));
      const get = async (k) => {
        for (let i = 0; i < 400; i++) {
          const j = q.findIndex((x) => x[0] === k);
          if (j >= 0) return q.splice(j, 1)[0][1];
          await delay(10);
        }
        throw Error(k + " timeout " + JSON.stringify(q.map(([key]) => key)));
      };
      ws.onopen = () => ws.send("Authorization|" + token);
      const auth = await get("Authorization");
      if (pv < 3) {
        assert.equal(auth.code, 316);
        ws.close();
        return;
      }
      assert.equal(auth.code, 1, JSON.stringify(auth));
      assert.equal(auth.data.commitProtocol.requireResourceCommit, true);
      assert.equal(auth.data.commitProtocol.requireNoteCommit, true);
      assert.equal(vnextProtocol.checkServerVersionRequirement(auth.data.version, "4.0.0", auth.data), null);
      send("SyncWatch", {
        sequence: true,
        window: true,
        replay: true,
        epoch,
        after,
      });
      const head = (await get("SyncHead")).data;
      return { ws, send, get, head };
    }
    await open("OldClient","",0,2);
    const a = await open("MacA"),
      b = await open("MacB");
    const info = (path) => ({
      path,
      pathHash: helpers.hashContent(path),
      ctime: Date.now(),
      mtime: Date.now(),
    });
    const content = "hello你好";
    a.send("NoteModify", {...info("legacy.md"),content,contentHash:helpers.hashContent(content)});
    assert.ok((await a.get("NoteModifyAck")).code >= 300);
    a.send("NoteCommit", {
      ...info("test.md"),
      content,
      contentHash: helpers.hashContent(content),
      baseHash: "absent", clientOpId:"peer-a-note",
    });
    const ack = await a.get("NoteCommitAck");
    assert.equal(ack.data?.path, "test.md", JSON.stringify(ack));
    const note = await b.get("NoteSyncModify");
    assert.equal(note.data.content, content);
    assert.ok(note.receipt);
    b.send("SyncApplied", { receipt: note.receipt });
    assert.equal((await a.get("SyncApplied")).data.path, "test.md");
    const source = f.source,
      path = "a.pdf",
      file = {
        ...info(path),
        contentHash: await helpers.hashArrayBuffer(source.buffer),
        size: source.length,
      };
    a.send("FileCommit", {...file, baseHash:"absent",clientOpId:"peer-a-file",content: source.length+":"+createHash("sha256").update(source).digest("hex")});
    const u = (await a.get("FileUpload")).data;
    assert.ok(u.chunkSize > 0);
    for (let i = 0; i * u.chunkSize < source.length; i++) {
      const bytes = source.subarray(i * u.chunkSize, (i + 1) * u.chunkSize);
      const packet = Buffer.alloc(42 + bytes.length);
      packet.write("00" + u.sessionId);
      packet.writeUInt32BE(i, 38);
      bytes.copy(packet, 42);
      a.ws.send(packet);
    }
    assert.equal((await a.get("FileCommitAck")).data.path, path);
    const update = await b.get("FileSyncUpdate");
    assert.equal(update.data.path, path);
    assert.ok((await a.get("SyncUploadPrefix")).data.next > 0);
    async function download(peer, n) {
      const { p } = f;
      p.websocket.requestChunk = (session, index, digest) => {
        if (peer.ws.readyState !== 1) return false;
        peer.send("SyncChunk", { session, index, digest, cancel: index < 0 });
        return true;
      };
      peer.send("FileChunkDownload", file);
      const meta = (await peer.get("FileSyncChunkDownload")).data;
      assert.equal(meta.window, true);
      assert.equal(meta.totalChunks, 17);
      p.fileDownloadSessions.set("temp_" + path, {
        path,
        contentHash: file.contentHash,
      });
      await api.receiveFileSyncChunkDownload(meta, p);
      let reused = 0;
      for (let i = 0; i < (n || meta.totalChunks); i++) {
        const packet = await peer.get("bin");
        if (packet.byteLength === 42) reused++;
        await api.handleFileChunkDownload(packet.slice(2), p);
      }
      return reused;
    }
    assert.equal(await download(b, 5), 0);
    b.ws.close();
    api.resetFileDownloadSessions(f.p);
    // One cached part has the right size but the wrong bytes. Only four are reusable.
    const chunks = [...f.disk.keys()].filter((k) => k.endsWith(".bin"));
    assert.equal(chunks.length, 5);
    new Uint8Array(f.disk.get(chunks[0]))[0] ^= 1;
    const c = await open("MacC", b.head.epoch, b.head.seq);
    assert.deepEqual(
      c.head.changes.map((x) => x.kind),
      ["note", "file"],
    );
    assert.equal(await download(c), 4);
    assert.equal(f.writes.length, 1);
    assert.ok(source.equals(Buffer.from(f.writes[0])));
    c.ws.close();
    const setting = {
      ...info(".obsidian/app.json"),
      content: "{}",
      contentHash: helpers.hashContent("{}"),
    };
    a.send("SettingCommit", {...setting, baseHash:"absent",clientOpId:"peer-a-setting"});
    assert.equal((await a.get("SettingCommitAck")).data.path, setting.path);
    await new Promise((r) => {
      a.ws.onclose = r;
      a.ws.close();
    });
    const d = await open("MacD", c.head.epoch, c.head.seq);
    assert.deepEqual(
      d.head.changes.map((x) => x.kind),
      ["setting"],
    );
    // Restart with durable journal intact: epoch & cursor survive without forcing inventory.
    await stop();
    await start();
    const durable = await open("MacDurable", d.head.epoch, d.head.seq);
    assert.equal(durable.head.epoch, d.head.epoch);
    assert.equal(durable.head.seq, d.head.seq);
    assert.ok(!durable.head.inventory);
    durable.ws.close();
    // Wipe journal across crash: the old cursor must trigger inventory and a new epoch.
    await stop();
    await rm(join(dir, "journal"), { recursive: true, force: true });
    await start();
    const e = await open("MacE", d.head.epoch, d.head.seq);
    assert.equal(e.head.inventory, true);
    assert.notEqual(e.head.epoch, d.head.epoch);
    for (const settings of [[], [setting]]) {
      const context = crypto.randomUUID();
      e.send("SettingSync", { settings, context, lastTime: 0 });
      const end = await e.get("SettingSyncEnd");
      assert.equal(end.data.needModifyCount, 1 - settings.length);
      if (!settings.length) {
        e.send("SettingSyncPageAck", { context, pageIndex: -1 });
        const page = await e.get("SettingSyncPage");
        assert.equal(page.data.totalCount, 1);
        const restored = await e.get("SettingSyncModify");
        assert.equal(restored.data.path, setting.path);
        assert.equal(restored.data.content, setting.content);
      }
    }
    // The same round can interleave resources. Retransmit a middle batch
    // and request page zero immediately after the last upload ACK.
    const context = crypto.randomUUID();
    const kinds = ["Note", "File", "Folder", "Setting"];
    for (const batchIndex of [1, 1, 0, 2]) {
      for (const kind of kinds) {
        e.send(kind + "Sync", {
          ...(kind === "Setting" ? {} : {direction:"pull"}),
          context, lastTime: 0, totalBatches: 3, batchIndex,
          [kind.toLowerCase() + "s"]: [],
        });
      }
      for (const kind of kinds) {
        const ack = await e.get(kind + "SyncBatchAck");
        assert.equal(ack.data.context, context);
        assert.equal(ack.data.batchIndex, batchIndex);
      }
    }
    for (const kind of kinds) {
      const end = await e.get(kind + "SyncEnd");
      assert.equal(end.context, context);
      if (kind === "Folder") continue; // No remote folders in this fixture.
      e.send(kind + "SyncPageAck", { context, pageIndex: -1 });
      const page = await e.get(kind + "SyncPage");
      assert.equal(page.data.totalCount, 1, kind);
    }
    assert.equal((await e.get("SettingSyncModify")).context, context);
    // Two authenticated devices can reuse a context, including across a
    // reconnect. Neither the collection nor the page cursor may cross sockets.
    const other = await open("MacF", e.head.epoch, e.head.seq);
    const same = crypto.randomUUID();
    async function part(peer, batchIndex, settings = []) {
      peer.send("SettingSync", { context: same, lastTime: 0, totalBatches: 2, batchIndex, settings });
      const ack = await peer.get("SettingSyncBatchAck");
      assert.equal(ack.data.batchIndex, batchIndex);
      assert.equal(ack.data.context, same);
    }
    await part(e, 0);
    await part(other, 1, [setting]);
    await part(e, 1);
    await part(other, 0);
    assert.equal((await e.get("SettingSyncEnd")).data.needModifyCount, 1);
    assert.equal((await other.get("SettingSyncEnd")).data.needModifyCount, 0);
    other.send("SettingSyncPageAck", { context: same, pageIndex: -1 });
    const reset = await other.get("SettingSyncEnd");
    assert.equal(reset.context, same);
    assert.equal(reset.data.lastTime ?? 0, 0);
    e.send("SettingSyncPageAck", { context: same, pageIndex: -1 });
    assert.equal((await e.get("SettingSyncPage")).data.totalCount, 1);
    const restored = await e.get("SettingSyncModify");
    assert.equal(restored.context, same);
    assert.equal(restored.data.content, setting.content);

    // Both sockets now have a real page for the same round. Close a third
    // socket mid-upload, then reconnect with the same name and round ID.
    const concurrent = crypto.randomUUID();
    const old = await open("MacG", e.head.epoch, e.head.seq);
    const chunk = (batchIndex, settings = []) => ({
      context: concurrent, lastTime: 0, totalBatches: 3, batchIndex, settings,
    });
    old.send("SettingSync", chunk(0, [setting]));
    assert.equal((await old.get("SettingSyncBatchAck")).data.batchIndex, 0);
    const closed = once(old.ws, "close");
    old.ws.close();
    await closed;
    const fresh = await open("MacG", e.head.epoch, e.head.seq);
    const peers = [e, other, fresh];
    await Promise.all(peers.map(async (peer, device) => {
      const indexes = [2, 0, 2, 1].map(i => (i + device) % 3);
      for (const i of indexes) peer.send("SettingSync", chunk(i));
      const acks = [];
      for (const _ of indexes) {
        const ack = await peer.get("SettingSyncBatchAck");
        assert.equal(ack.data.context, concurrent);
        acks.push(ack.data.batchIndex);
      }
      assert.deepEqual(acks.sort(), indexes.sort());
      const end = await peer.get("SettingSyncEnd");
      assert.equal(end.context, concurrent);
      assert.equal(end.data.needModifyCount, 1);
    }));
    await Promise.all(peers.map(async peer => {
      peer.send("SettingSyncPageAck", { context: concurrent, pageIndex: -1 });
      const page = await peer.get("SettingSyncPage");
      assert.equal(page.context, concurrent);
      assert.equal(page.data.totalCount, 1);
      const row = await peer.get("SettingSyncModify");
      assert.equal(row.context, concurrent);
      assert.equal(row.data.content, setting.content);
    }));
  } finally {
    await stop();
    await rm(dir, { recursive: true, force: true });
  }
}
