// Run standalone with node --test tests/cross-end-pages.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function trackerFor(t, count) {
  const timers = new Map();
  let id = 0;
  const window = {
    setTimeout(fn, ms) { timers.set(++id, {fn, ms}); return id; },
    clearTimeout(key) { timers.delete(key); },
  };
  const source = fs.readFileSync(new URL('../src/lib/sync/sync_progress_tracker.ts', import.meta.url), 'utf8');
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
  }).outputText, {window, exports, require: () => ({dump() {}})});
  const tracker = new exports.SyncProgressTracker();
  t.after(() => tracker.dispose());
  const acks = [];
  tracker.onPageComplete = (kind, page) => acks.push([kind, page]);
  tracker.reset(['note']);
  tracker.setDownloadTotal('note', count, 1);
  tracker.recordUploadComplete('note');
  tracker.setInitialAckSent('note', true);
  function advanceRetry() {
    for (const [key, {fn, ms}] of [...timers]) {
      if (ms === 15000) { timers.delete(key); fn(); }
    }
  }
  return {tracker, acks, advanceRetry};
}

test('last page arrives first, followed by 4,095 reversed pages and duplicate metadata', t => {
  const n = 4096;
  const {tracker, acks} = trackerFor(t, n);
  for (let i = n - 1; i >= 0; i--) {
    tracker.recordPageProgress('note', i, 1, i === n - 1);
    tracker.recordPageProgress('note', i, 1, i === n - 1);
    tracker.recordCompleted('note', i);
    tracker.recordCompleted('note', i);
    assert.equal(tracker.isTypeFullyDone('note'), i === 0, 'page ' + i);
  }
  assert.deepEqual(acks, [['note', n - 2]]);
  assert.equal(tracker.hasIncompleteDownload('note'), false);
});

test('unknown page details and live events cannot finish an indexed page', t => {
  const {tracker} = trackerFor(t, 2);
  tracker.recordPageProgress('note', 0, 2, true);
  tracker.recordCompleted('note', 0);
  tracker.recordCompleted('note', 1);
  tracker.recordCompleted('note');
  assert.equal(tracker.isTypeFullyDone('note'), false);
  tracker.recordCompleted('note', 0);
  assert.equal(tracker.isTypeFullyDone('note'), true);
});

test('retry first request until page arrives, then retry latest ACK only while waiting', t => {
  const {tracker, acks, advanceRetry} = trackerFor(t, 2);
  advanceRetry();
  advanceRetry();
  assert.deepEqual(acks, [['note', -1], ['note', -1]]);
  tracker.recordPageProgress('note', 0, 1, false);
  advanceRetry();
  assert.equal(acks.length, 2);
  tracker.recordCompleted('note', 0);
  advanceRetry();
  assert.deepEqual(acks.slice(-2), [['note', 0], ['note', 0]]);
  tracker.reset(['file']);
  advanceRetry();
  assert.equal(acks.length, 4);
});

test('declared 3 but server dropped unreadable note, empty final page reports incomplete', t => {
  const {tracker} = trackerFor(t, 3);
  tracker.recordPageProgress('note', 2, 0, true);
  assert.equal(tracker.hasIncompleteDownload('note'), false);
  for (const page of [0, 1]) {
    tracker.recordPageProgress('note', page, 1, false);
    tracker.recordCompleted('note', page);
  }
  assert.equal(tracker.isTypeFullyDone('note'), true);
  assert.equal(tracker.hasIncompleteDownload('note'), true);
});

test('old server sends unindexed details under single-page stop-and-wait', t => {
  const {tracker, acks, advanceRetry} = trackerFor(t, 3);
  for (const i of [0,1,2]) {
    tracker.recordPageProgress('note', i, 1, i === 2);
    tracker.recordCompleted('note');
    assert.equal(tracker.isTypeFullyDone('note'), i === 2);
  }
  advanceRetry();
  assert.deepEqual(acks, [['note', 0], ['note', 1]]);
  assert.equal(tracker.hasIncompleteDownload('note'), false);
});

test('a page retried during writes dispatches each occurrence once even if reordered', t => {
  const {tracker} = trackerFor(t, 4);
  const header = () => tracker.recordPageProgress('note',0,4,true);
  const claim = (path,action='NoteSyncModify') => tracker.claimPageItem('note',0,action,path);
  header();
  assert.equal(claim('a.md'),true);
  assert.equal(claim('a.md'),true);
  tracker.recordCompleted('note',0);
  for (let i=0;i<100;i++) {
    header();
    assert.equal(claim('a.md'),false);
    assert.equal(claim('a.md'),false);
  }
  header();
  assert.equal(claim('a.md','NoteSyncMtime'),true);
  assert.equal(claim('a.md'),false);
  assert.equal(claim('a.md'),false);
  assert.equal(claim('b.md'),true);
  header();
  assert.equal(claim('a.md'),false);
  assert.equal(claim('b.md'),false);
  assert.equal(tracker.isTypeFullyDone('note'),false);
  for (let i=0;i<3;i++) tracker.recordCompleted('note',0);
  assert.equal(tracker.isTypeFullyDone('note'),true);
  tracker.reset(['note']);
  tracker.recordPageProgress('note',0,1,true);
  assert.equal(claim('a.md'),true);
});
