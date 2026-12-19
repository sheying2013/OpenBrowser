'use strict';

// Exercise the main-process window handlers and the API bridge without booting Electron.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { WindowSyncBridge } = require('./window-sync-bridge');
const { planGridFor, minHeightFor } = require('./window-arrangement');

const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
function section(from, until) {
  const start = source.indexOf(from);
  const end = source.indexOf(until, start);
  assert.ok(start >= 0 && end > start, `Cannot isolate ${from} in main.js`);
  return source.slice(start, end);
}

const host = new vm.Script([
  "'use strict';",
  section('let syncSelection =', 'const windows ='),
  section('function sanitizeIds(', 'function emit('),
  section('function clampBoundsToWorkArea(', 'async function runShortcut('),
].join('\n'), { filename: 'main.js[window-actions]' });

// Wait until the dependency is actually reached before changing the session.
function gate() {
  let enter, release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const pending = new Promise((resolve) => { release = resolve; });
  return { entered, release, wait() { enter(); return pending; } };
}

const group = ['b', 'a']; // Deliberately different from engine order; c must be untouched.
const pages = [{ id: 'internal', url: 'chrome://settings/' }, { id: 'other', url: 'about:blank' }];

function fixture({ tabs = () => [], activate = () => {}, start = () => {}, move = () => {} } = {}) {
  const calls = [];
  const events = [];
  const running = new Map([['a', { port: 9001 }], ['b', { port: 9002 }], ['c', { port: 9003 }]]);
  const engine = {
    running,
    runningWithCdp(ids) {
      return ids.map((id) => ({ id, item: running.get(id) }))
        .filter(({ item }) => item?.port && !item.stopping && !item.cleanedUp);
    },
  };
  const cdp = {
    async tabs(port) { calls.push(['tabs', port]); return tabs(port); },
    async activateTab(port, id) { calls.push(['activate', port, id]); await activate(port); },
    async setWindowBounds(port, bounds) { calls.push(['bounds', port, bounds]); return move(port); },
    async setWindowState(port, state, options) {
      calls.push(['state', port, state, { ...options }]);
      return { degraded: port === 9002 };
    },
  };
  const liveSync = {
    active: false,
    async start(ids) { calls.push(['start', ...ids]); await start(); this.active = true; },
    stop() { calls.push(['stop']); this.active = false; },
  };
  const box = {
    engine, cdp, liveSync, planGridFor, minHeightFor, assertProfileId: String,
    process: { platform: 'linux' }, emit: (event) => events.push(event),
    pickWorkArea: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
    require(id) {
      if (id === './automation/protocol/internal-pages') return require('./protocol/internal-pages');
      if (id === './automation/protocol/window-sync-protocol') return require('./protocol/window-sync-protocol');
      assert.fail(`Unexpected main dependency: ${id}`);
    },
  };
  host.runInNewContext(box);
  const bridge = new WindowSyncBridge({
    beginSync: box.beginSync, endSync: box.endSync, restartSync: box.restartSync,
    getSyncState: box.syncSnapshot, tile: box.tile, getLiveSync: () => liveSync,
  });
  return {
    bridge, running, calls, events, liveSync, select: box.updateSyncSelection,
    syncTabs: box.syncTabsFromMaster, action: (action, ids) => box.runWindowAction({ action, ids }),
  };
}

function assertGroup(state, ids, active) {
  assert.equal(state.active, active);
  assert.equal(state.master, active ? ids[0] : null);
  assert.deepEqual([...state.selected], ids);
}

test('preview raises only the selected first page, without changing window state or bounds', async () => {
  const { action, calls } = fixture({ tabs: () => pages });
  assert.deepEqual({ ...await action('preview', ['b']) }, { success: true, count: 1 });
  assert.deepEqual(calls, [['tabs', 9002], ['activate', 9002, 'internal']]);
});

test('window actions reject ambiguous, partially closed and non-running targets before CDP', async () => {
  const { action, calls, running } = fixture();
  await assert.rejects(action('preview', group), /一个窗口/);
  await assert.rejects(action('tile', ['a', 'missing']), /关闭/);
  running.clear();
  for (const kind of ['preview', 'fullscreen', 'cascade']) {
    await assert.rejects(action(kind, ['b']), /关闭/);
  }
  assert.deepEqual(calls, []);
});

test('preview never activates a missing page or a stale session, even when the port is reused', async () => {
  for (const change of ['no-page', 'replaced', 'stopping', 'cleanedUp']) {
    const read = gate();
    const { action, calls, running } = fixture({ tabs: read.wait });
    const pending = action('preview', ['b']);
    await read.entered;
    if (change === 'replaced') running.set('b', { port: 9002 });
    if (change === 'stopping' || change === 'cleanedUp') running.get('b')[change] = true;
    read.release(change === 'no-page' ? [] : pages);
    await assert.rejects(pending, /没有可预览/, change);
    assert.deepEqual(calls, [['tabs', 9002]], change);
  }
});

test('a slow preview cannot steal focus back from a newer preview', async () => {
  const first = gate();
  const { action, calls } = fixture({ tabs: (port) => port === 9001 ? first.wait() : pages });
  const old = action('preview', ['a']);
  await first.entered;
  assert.equal((await action('preview', ['b'])).success, true);
  first.release([{ id: 'late' }]);
  assert.equal((await old).superseded, true);
  assert.deepEqual(calls, [['tabs', 9001], ['tabs', 9002], ['activate', 9002, 'internal']]);
});

test('while an activation is outstanding only the last subsequent preview can take focus', async () => {
  const first = gate();
  const raised = [];
  const { action } = fixture({
    tabs: () => pages,
    async activate(port) {
      if (port === 9001) await first.wait();
      raised.push(port);
    },
  });
  const a = action('preview', ['a']);
  await first.entered;
  const b = action('preview', ['b']);
  const c = action('preview', ['c']);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(raised, []);
  first.release();
  assert.equal((await a).superseded, true);
  assert.equal((await b).superseded, true);
  assert.equal((await c).success, true);
  assert.deepEqual(raised, [9001, 9003]);
});

test('only fullscreen requests verification and maximized fallback; degradation is counted per window', async () => {
  const { action, calls } = fixture();
  const options = { verify: true, fallbackState: 'maximized' };
  assert.deepEqual({ ...await action('fullscreen', group) }, { success: true, count: 2, degraded: 1 });
  await action('normal', ['a']);
  assert.deepEqual(calls, [
    ['state', 9002, 'fullscreen', options], ['state', 9001, 'fullscreen', options], ['state', 9001, 'normal', {}],
  ]);
});

test('an explicit singleton or missing master cannot fall back to the saved group or remaining windows', async () => {
  const { bridge, calls, select, syncTabs } = fixture();
  select(group);
  for (const ids of [[], ['c'], ['c', 'c'], ['missing', 'a', 'c']]) {
    await assert.rejects(bridge.start(ids), /至少选择两个/);
    await assert.rejects(syncTabs(ids), /至少选择两个/);
  }
  assertGroup(bridge.status(), group, false);
  assert.deepEqual(calls, []);
});

test('selection updates and invalid starts cannot replace an active group or its restart target', async () => {
  const { bridge, select, calls, events } = fixture();
  await bridge.start(group, { tile: false });
  const eventCount = events.length;
  assertGroup(select(['c', 'b']), group, true);
  await assert.rejects(bridge.start(['c']), /至少选择两个/);
  assertGroup(bridge.status(), group, true);
  assert.equal(events.length, eventCount);
  assert.deepEqual(calls, [['tabs', 9002], ['tabs', 9001], ['start', 'b', 'a']]);
  assertGroup((await bridge.restart()).state, group, true);
});

for (const [mode, options] of [['off', { tile: false }], ['cascade', { cascade: true }], ['default', undefined]]) {
  test(`bridge start: ${mode} layout is applied at most once per selected window`, async () => {
    const { bridge, calls } = fixture();
    assertGroup((await bridge.start(group, options)).state, group, true);
    const moves = calls.filter(([kind]) => kind === 'bounds');
    assert.deepEqual(moves.map(([, port]) => port), mode === 'off' ? [] : [9002, 9001]);
    assert.deepEqual(calls.filter(([kind]) => kind === 'start'), [['start', 'b', 'a']]);
    if (mode === 'off') return;
    const [first, second] = moves.map(([, , bounds]) => bounds);
    if (mode === 'cascade') {
      assert.ok(first.left < second.left && second.left < first.left + first.width);
      assert.ok(first.top < second.top && second.top < first.top + first.height);
    } else {
      assert.ok(second.left >= first.left + first.width || second.top >= first.top + first.height);
    }
  });
}

test('losing the master during tab lookup aborts before touching the other windows', async () => {
  const read = gate();
  const { bridge, running, calls } = fixture({ tabs: read.wait });
  const pending = bridge.start(['b', 'a', 'c'], { tile: false });
  await read.entered;
  running.delete('b');
  read.release(pages);
  await assert.rejects(pending, /关闭或重启/);
  assert.deepEqual(calls, [['tabs', 9002]]);
  assert.equal(bridge.status().active, false);
});

for (const stage of ['move', 'tabs', 'start']) {
  test(`stop cancels a pending start during ${stage} and leaves the next start usable`, async () => {
    const blocked = gate();
    const { bridge, calls, events, liveSync, select } = fixture({ [stage]: blocked.wait });
    select(group);
    const pending = bridge.start();
    await blocked.entered;
    assertGroup(select(['c', 'a']), group, false);
    await assert.rejects(bridge.start(['c', 'a']), /正在启动同步/);
    bridge.stop();
    blocked.release(stage === 'tabs' ? [] : undefined);
    await assert.rejects(pending, /取消同步启动/);
    assertGroup(bridge.status(), group, false);
    assert.equal(liveSync.active, false);
    assert.ok(!events.some((event) => event.active));
    if (stage !== 'start') assert.ok(!calls.some(([kind]) => kind === 'start'));
    if (stage === 'move') assert.ok(!calls.some(([kind]) => kind === 'tabs'));
    if (stage === 'tabs') assert.deepEqual(calls.filter(([kind]) => kind === 'tabs'), [['tabs', 9002]]);
    assertGroup((await bridge.start(['c', 'a'], { tile: false })).state, ['c', 'a'], true);
  });
}
