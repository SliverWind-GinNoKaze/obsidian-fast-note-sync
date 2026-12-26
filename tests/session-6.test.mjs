import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const noop = () => {};
let now = 1_000_000;
function load(name) {
  const source = readFileSync(new URL('../src/lib/sync/' + name + '.ts', import.meta.url), 'utf8');
  const exports = {};
  runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    exports, Date: { now: () => now }, WebSocket: { OPEN: 1 },
    window: { setTimeout: () => 1, clearTimeout: noop, clearInterval: noop },
    require: () => ({
      dump: noop, $: key => key, failStalledFileDownloadSessions: noop,
      resetFileDownloadSessions: noop, SyncLogManager: { getInstance: () => ({ addLog: noop }) },
    }),
  });
  return exports;
}

const { checkSyncCompletion } = load('operator');
const { SyncProgressTracker } = load('sync_progress_tracker');
function round(currentSyncType = 'incremental') {
  const tracker = new SyncProgressTracker();
  tracker.reset(['note', 'file']);
  tracker.finishSearch();
  let reconnects = 0;
  const ws = { readyState: 1, bufferedAmount: 0 };
  const plugin = {
    noteSyncTasks: { completed: 0, failed: 0 }, fileSyncTasks: { completed: 0, failed: 0 },
    folderSyncTasks: { completed: 0, failed: 0 }, configSyncTasks: { completed: 0, failed: 0 },
    uploadedChunksCount: 0, downloadedChunksCount: 0,
    currentSyncType, syncState: { activeSyncContext: 'active', currentSyncType },
    settings: { syncEnabled: true }, progressTracker: tracker,
    websocket: { ws, forceReconnectStalledSync() { reconnects++; } },
    fileDownloadSessions: new Map(), syncPageStateMap: new Map(), concurrencyLimiter: { clear: noop },
    updateStatusBar: noop, resetSyncTasks: noop,
  };
  const start = now;
  const tick = async (ms, expected = 0) => {
    now += ms;
    await checkSyncCompletion(plugin, undefined, start, 'active');
    assert.equal(reconnects, expected);
  };
  return { ws, tracker, tick };
}

test('incremental first response timer starts on drain, not on dispatch', async () => {
  const { ws, tick } = round();
  ws.bufferedAmount = 10;
  await tick(46_000);
  ws.bufferedAmount = 0;
  await tick(100);
  await tick(7_999);
  await tick(1, 1);
});

test('partial incremental response grants 15s from first drain regardless of other downloads', async () => {
  const { tracker, tick } = round();
  await tick(0);
  await tick(7_000);
  tracker.setDownloadTotal('file', 2);
  tracker.recordUploadComplete('file');
  await tick(7_999);
  tracker.recordPageProgress('file', 0, 2, true);
  tracker.recordCompleted('file', 0);
  await tick(1, 1);
});

test('full inventory uses 25s, reset and local confirmation discard stale wait times', async () => {
  const { tracker, tick } = round('full');
  await tick(0);
  await tick(24_999);
  tracker.reset(['note']);
  tracker.finishSearch();
  await tick(2);
  await tick(24_999);
  tracker.resetSyncEndWait();
  await tick(2);
  await tick(24_999);
  await tick(1, 1);
});

test('completed types and duplicate pages cannot renew a stalled download', async () => {
  const { tracker, tick } = round();
  await tick(0);
  tracker.recordUploadComplete('note');
  tracker.setDownloadTotal('file', 2);
  tracker.recordUploadComplete('file');
  tracker.recordPageProgress('file', 0, 1, false);
  tracker.recordCompleted('file', 0);
  const last = tracker.getLastActivityTime();
  await tick(299_999);
  tracker.recordPageProgress('file', 0, 1, false);
  tracker.recordPageProgress('file', -1, 1, false);
  tracker.recordCompleted('file', 0);
  tracker.recordCompleted('file', 99);
  tracker.recordCompleted('file');
  tracker.setDownloadTotal('file', 2);
  tracker.recordUploadComplete('file');
  assert.equal(tracker.getLastActivityTime(), last);
  await tick(2, 1);
});
