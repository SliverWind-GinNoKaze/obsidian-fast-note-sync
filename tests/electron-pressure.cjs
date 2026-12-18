// Optional: electron tests/electron-pressure.cjs
// Run the same script on each revision, with no builds or other loads in parallel.
// No vault or service needed. Only the renderer, clocks and window algorithm are real.
const { app, BrowserWindow } = require("electron");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const ts = require("typescript");

async function measure(DownloadWindow, { peers, diskMs, cpuMs, count }) {
  const chunk = 512 * 1024;
  const gaps = [];
  let active = true, previous = performance.now(), queued = 0, peak = 0, maxWait = 0;
  const paint = () => {
    const now = performance.now();
    gaps.push(now - previous);
    previous = now;
    document.querySelector("p").textContent = String(now);
    if (active) requestAnimationFrame(paint);
  };
  await new Promise(resolve => requestAnimationFrame(() => {
    previous = performance.now();
    paint();
    resolve();
  }));
  const start = performance.now();
  await Promise.all(Array.from({ length: peers }, () => new Promise((resolve, reject) => {
    let done = 0, tail = Promise.resolve();
    function request(index) {
      peak = Math.max(peak, ++queued);
      setTimeout(() => {
        const bytes = new ArrayBuffer(chunk);
        const arrived = performance.now();
        tail = tail.then(async () => {
          const t = performance.now();
          maxWait = Math.max(maxWait, t - arrived);
          windowState.resolve(index, bytes);
          if (diskMs) await new Promise(r => setTimeout(r, diskMs));
          // Deliberate synchronous work to model CPU contention in the renderer.
          while (performance.now() - t < cpuMs) {}
          queued--;
          windowState.committed(index, performance.now() - t);
          if (++done === count) resolve();
        }).catch(reject);
      }, 15);
      return true;
    }
    const windowState = new DownloadWindow(chunk * count, chunk, false,
      async () => undefined, request, reject, () => false, () => peers);
    windowState.pump().catch(reject);
  })));
  const seconds = (performance.now() - start) / 1000;
  active = false;
  await new Promise(r => requestAnimationFrame(r));
  gaps.sort((a, b) => a - b);
  const percentile = p => Math.round(gaps[Math.ceil(p * gaps.length) - 1]);
  return { peers, diskMs, cpuMs, peak, maxQueueMs: Math.round(maxWait),
    frames: gaps.length, frameP95Ms: percentile(.95), frameP99Ms: percentile(.99),
    simulatedMiBps: Math.round(5 * peers * count / seconds) / 10 };
}

app.whenReady().then(async () => {
  const source = readFileSync(join(__dirname, "../src/lib/sync/download_window.ts"), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS
  }}).outputText;
  const win = new BrowserWindow({ webPreferences: {
    backgroundThrottling: false, contextIsolation: true, sandbox: true, nodeIntegration: false
  }});
  await win.loadURL("data:text/html,<p>Offline sync pressure test</p>");
  console.log("Electron", process.versions.electron);
  for (const scenario of [
    { peers: 3, diskMs: 0, cpuMs: 7, count: 100 },
    { peers: 1, diskMs: 40, cpuMs: 0, count: 50 },
    { peers: 4, diskMs: 1, cpuMs: 0, count: 80 }
  ]) {
    const result = await win.webContents.executeJavaScript(
      `(async()=>{ const exports={}; ${js}
        return (${measure})(exports.DownloadWindow, ${JSON.stringify(scenario)});
      })()`
    );
    console.log(JSON.stringify(result));
  }
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
