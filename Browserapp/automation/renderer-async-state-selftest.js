'use strict';
// Headless regression: server paging, stale responses, editor generations, session selection. Real index.html + test-only IPC; headless only.
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
const session = 'ob-async-state-' + process.pid;
const results = [];
function cli(...args) {
  const raw = execFileSync('agent-browser', ['--session', session, '--json', ...args], { encoding: 'utf8', timeout: 30000 });
  const response = JSON.parse(raw.trim());
  assert.equal(response.success, true, response.error || raw);
  return response.data;
}
const evaluate = (code) => cli('eval', code).result;
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (error) { results.push({ name, ok: false, error: error.message }); }
}

const SETUP = `(() => {
  delete window.__uiAuditCalls;
  const profiles = [];
  for (let n = 1; n <= 25; n++) {
    profiles.push({ id: 'p' + n, number: n, name: String(n), groupId: n <= 10 ? 'g1' : 'g2', browser: 'Google Chrome', proxy: 'Direct', networkMode: 'direct', tag: '', trashed: false });
  }
  window.__profiles = profiles;
  window.__pending = [];
  window.__deferred = [];
  window.__groupFor = (f) => profiles.filter((p) => (f.activeGroupFilter === 'all' || f.activeGroupFilter === p.groupId) && (!f.query || String(p.number).includes(f.query)));
  window.__pageFor = (req) => {
    const all = window.__groupFor(req.filters);
    const size = req.pageSize;
    const totalPages = Math.max(1, Math.ceil(all.length / size));
    const page = Math.min(Math.max(1, req.page), totalPages);
    const offset = (page - 1) * size;
    // Mirrors the store: an out-of-range page answers with no rows rather than clamped rows.
    const rows = (req.page > totalPages || offset >= all.length) ? [] : all.slice(offset, offset + size);
    return { total: all.length, page, pageSize: size, rows, counts: { total: all.length, active: all.length } };
  };
  window.ops.queryProfiles = (req) => new Promise((resolve, reject) => window.__pending.push({ req, resolve, reject }));
  window.__settle = (index = 0) => {
    const item = window.__pending.splice(index, 1)[0];
    if (!item) throw new Error('no pending profile request');
    item.resolve(window.__pageFor(item.req));
    return item.req;
  };
  window.__settleReject = (index = 0) => {
    const item = window.__pending.splice(index, 1)[0];
    if (!item) throw new Error('no pending profile request');
    item.reject(new Error('fixture failure'));
    return item.req;
  };
  // Drain in-flight paging work so the next case starts from a clean slate.
  window.__drain = async () => {
    for (let guard = 0; guard < 8; guard++) {
      while (window.__pending.length) {
        const item = window.__pending.shift();
        item.resolve({ total: 0, page: 1, pageSize: 10, rows: [], counts: { total: 0, active: 0 } });
      }
      await new Promise((r) => setTimeout(r, 0));
      if (!window.__pending.length && !pagedQueryInProgress && !pendingPagedQuery) break;
    }
    pagedProfilesData = null; activeGroupFilter = 'all'; profilePage = 1; selectedProfiles.clear();
  };
  window.__resetSessions = () => { window.__deferred.length = 0; sessions = []; sessionsInitialized = true; selectedSessions = new Set(); };
  ui.profiles = profiles.slice(0, 10).map((p) => normalizeProfileSettings(p));
  ui.groups = [{ id: 'g1', name: 'G1', color: '#123456' }, { id: 'g2', name: 'G2', color: '#654321' }];
  renderGroupFilterChips();
  window.ops.syncSessions = () => new Promise((resolve) => window.__deferred.push({ kind: 'sync', resolve }));
  window.ops.setSyncSelection = async () => ({});
  window.ops.getProfile = (id) => new Promise((resolve, reject) => window.__deferred.push({ kind: 'getProfile', id, resolve, reject }));
  window.ops.testProfileProxy = () => new Promise((resolve, reject) => window.__deferred.push({ kind: 'proxy', resolve, reject }));
  window.ops.applyProxyFingerprint = () => new Promise((resolve, reject) => window.__deferred.push({ kind: 'fingerprint', resolve, reject }));
  window.ops.refreshProfileProxy = () => new Promise((resolve, reject) => window.__deferred.push({ kind: 'refreshProxy', resolve, reject }));
  window.__editorProfiles = () => [
    normalizeProfileSettings({ ...profiles[0], proxy: 'socks5://127.0.0.1:1080', networkMode: 'proxy' }),
    normalizeProfileSettings({ ...profiles[1], proxy: 'socks5://127.0.0.1:1081', networkMode: 'proxy' }),
  ];
  switchView('profiles');
  return true;
})()`;

try {
  cli('--allow-file-access', '--init-script', path.join(__dirname, 'ui-audit-bridge.js'), 'open', pathToFileURL(path.join(root, 'index.html')).href);
  cli('wait', '#profile-table');
  assert.equal(evaluate(SETUP), true);

  check('server-only first page: next requests page 2 and renders it', () => {
    const value = evaluate(`(async () => {
      await window.__drain();
      const first = requestProfilesPage();
      window.__settle();
      await first;
      const before = { page: profilePage, total: pagedProfilesData.total, rows: pagedProfilesData.rows.length };
      document.querySelector('#profile-next').click();
      const next = window.__pending[0];
      await new Promise((r) => setTimeout(r, 0));
      const requested = next ? next.req.page : null;
      window.__settle();
      await new Promise((r) => setTimeout(r, 0));
      return { before, requested, page: profilePage, label: document.querySelector('#profile-page').value, rows: pagedProfilesData.rows.map((r) => r.id) };
    })()`);
    assert.equal(value.before.page, 1);
    assert.equal(value.before.total, 25);
    assert.equal(value.before.rows, 10);
    assert.equal(value.requested, 2);
    assert.equal(value.page, 2);
    assert.equal(value.label, '2');
    assert.deepEqual(value.rows, ['p11', 'p12', 'p13', 'p14', 'p15', 'p16', 'p17', 'p18', 'p19', 'p20']);
  });

  check('late response for an old group does not replace the current filter', () => {
    const value = evaluate(`(async () => {
      await window.__drain();
      document.querySelector('[data-group-filter="g1"]').click();
      const oldFilter = window.__pending[0].req.filters.activeGroupFilter;
      document.querySelector('[data-group-filter="g2"]').click();
      const queued = pendingPagedQuery && pendingPagedQuery.filters.activeGroupFilter;
      window.__settle(0);
      await new Promise((r) => setTimeout(r, 0));
      window.__settle(0);
      await new Promise((r) => setTimeout(r, 0));
      return { oldFilter, queued, active: activeGroupFilter, cached: pagedProfilesData.activeGroupFilter, rows: pagedProfilesData.rows.map((r) => r.id) };
    })()`);
    assert.equal(value.oldFilter, 'g1');
    assert.equal(value.queued, 'g2');
    assert.equal(value.active, 'g2');
    assert.equal(value.cached, 'g2');
    assert.deepEqual(value.rows, ['p11', 'p12', 'p13', 'p14', 'p15', 'p16', 'p17', 'p18', 'p19', 'p20']);
  });

  check('queued newer page wins over the in-flight older page', () => {
    const value = evaluate(`(async () => {
      await window.__drain();
      const first = requestProfilesPage();
      const firstPage = window.__pending[0].req.page;
      profilePage = 3;
      requestProfilesPage();
      window.__settle(0);
      await new Promise((r) => setTimeout(r, 0));
      const queuedPage = window.__pending[0] && window.__pending[0].req.page;
      window.__settle(0);
      await new Promise((r) => setTimeout(r, 0));
      await first;
      return { firstPage, queuedPage, page: profilePage, cachedPage: pagedProfilesData.page };
    })()`);
    assert.equal(value.firstPage, 1);
    assert.equal(value.queuedPage, 3);
    assert.equal(value.page, 3);
    assert.equal(value.cachedPage, 3);
  });

  check('failed page keeps the visible rows and rolls the label back', () => {
    const value = evaluate(`(async () => {
      await window.__drain();
      const first = requestProfilesPage();
      window.__settle();
      await first;
      const shown = pagedProfilesData.rows.map((r) => r.id);
      document.querySelector('#profile-next').click();
      await new Promise((r) => setTimeout(r, 0));
      window.__settleReject();
      await new Promise((r) => setTimeout(r, 0));
      return { page: profilePage, label: document.querySelector('#profile-page').value, rows: pagedProfilesData.rows.map((r) => r.id), shown };
    })()`);
    assert.equal(value.page, 1);
    assert.equal(value.label, '1');
    assert.deepEqual(value.rows, value.shown);
  });

  check('stale failure does not change the current page', () => {
    const value = evaluate(`(async () => {
      await window.__drain();
      const first = requestProfilesPage();
      window.__settle();
      await first;
      document.querySelector('#profile-next').click();
      const stalePage = window.__pending[0].req.page;
      profilePage = 3;
      const newest = requestProfilesPage();
      window.__settleReject(0);
      await new Promise((r) => setTimeout(r, 0));
      window.__settle(0);
      await newest;
      await new Promise((r) => setTimeout(r, 0));
      return { stalePage, page: profilePage, cachedPage: pagedProfilesData.page, label: document.querySelector('#profile-page').value };
    })()`);
    assert.equal(value.stalePage, 2);
    assert.equal(value.page, 3);
    assert.equal(value.cachedPage, 3);
    assert.equal(value.label, '3');
  });

  check('A→B→A editor reopen ignores the first A response', () => {
    const value = evaluate(`(async () => {
      await window.__drain();
      window.__deferred.length = 0;
      ui.profiles = window.__editorProfiles();
      switchView('profiles');
      const openA1 = openProfileEditor('p1');
      const oldA = window.__deferred.filter((d) => d.kind === 'getProfile' && d.id === 'p1')[0];
      openProfileEditor('p2');
      const openA2 = openProfileEditor('p1');
      const newA = window.__deferred.filter((d) => d.kind === 'getProfile' && d.id === 'p1')[1];
      oldA.resolve({ ...window.__profiles[0], title: 'STALE-A' });
      await openA1;
      newA.resolve({ ...window.__profiles[0], title: 'FRESH-A' });
      await openA2;
      const open = { editor: document.querySelector('#editor-title').value, id: editingProfileId };
      switchView('profiles');
      return { open, leftId: editingProfileId };
    })()`);
    assert.equal(value.open.editor, 'FRESH-A');
    assert.equal(value.open.id, 'p1');
    assert.equal(value.leftId, null);
  });

  check('fingerprint result for a replaced profile does not touch the newer editor', () => {
    const value = evaluate(`(async () => {
      await window.__drain();
      window.__deferred.length = 0;
      ui.profiles = window.__editorProfiles();
      switchView('profiles');
      openProfileEditor('p1');
      const fingerprint = applyEditorProxyFingerprint();
      const pending = window.__deferred.filter((d) => d.kind === 'fingerprint')[0];
      openProfileEditor('p2');
      const before = document.querySelector('#editor-timezone').value;
      pending.resolve({ timezone: 'Asia/Tokyo', countryCode: 'JP', ip: '203.0.113.9' });
      await fingerprint;
      const after = document.querySelector('#editor-timezone').value;
      switchView('profiles');
      return { before, after, id: editingProfileId };
    })()`);
    assert.equal(value.after, value.before);
    assert.notEqual(value.after, 'Asia/Tokyo');
    assert.equal(value.id, null);
  });

  check('leaving the editor invalidates an in-flight proxy test', () => {
    const value = evaluate(`(async () => {
      await window.__drain();
      window.__deferred.length = 0;
      ui.profiles = window.__editorProfiles();
      switchView('profiles');
      openProfileEditor('p1');
      const output = document.querySelector('#editor-proxy-result');
      const test = testEditorProxy();
      const pending = window.__deferred.filter((d) => d.kind === 'proxy')[0];
      switchView('profiles');
      pending.resolve({ ip: '203.0.113.9', countryCode: 'JP' });
      await test;
      const afterLeave = { id: editingProfileId, text: output.textContent };
      openProfileEditor('p2');
      const reopened = { id: editingProfileId, text: output.textContent, busy: output.getAttribute('aria-busy'), disabled: document.querySelector('#editor-test-proxy').disabled, name: document.querySelector('#editor-name')?.value };
      switchView('profiles');
      return { afterLeave, reopened };
    })()`);
    assert.equal(value.afterLeave.id, null);
    assert.notEqual(value.afterLeave.text, '连接成功 · 203.0.113.9');
    assert.equal(value.reopened.id, 'p2');
    assert.equal(value.reopened.text, '尚未检测');
    assert.equal(value.reopened.busy, 'false');
    assert.equal(value.reopened.disabled, false);
    assert.equal(value.reopened.name, '2');
  });

  check('missing local id + leave to proxies keeps the old load from reopening the editor', () => {
    const value = evaluate(`(async () => {
      await window.__drain();
      window.__deferred.length = 0;
      ui.profiles = window.__profiles.slice(0, 10).map((p) => normalizeProfileSettings(p));
      switchView('profiles');
      document.querySelector('#editor-name').value = 'UNTOUCHED';
      const open = openProfileEditor('p25');
      const pending = window.__deferred.filter((d) => d.kind === 'getProfile' && d.id === 'p25')[0];
      const registered = editingProfileId;
      switchView('proxies');
      pending.resolve({ ...window.__profiles[24], title: 'LATE-25' });
      await open;
      const view = document.querySelector('.view.active').id;
      const name = document.querySelector('#editor-name').value;
      switchView('profiles');
      return { registered, view, name, id: editingProfileId };
    })()`);
    assert.equal(value.registered, 'p25');
    assert.equal(value.view, 'view-proxies');
    assert.equal(value.name, 'UNTOUCHED');
    assert.equal(value.id, null);
  });

  check('refresh result for A does not change B proxy fields', () => {
    const value = evaluate(`(async () => {
      await window.__drain();
      window.__deferred.length = 0;
      ui.profiles = window.__editorProfiles();
      switchView('profiles');
      openProfileEditor('p1');
      document.querySelector('#editor-refresh-url').value = 'http://127.0.0.1:9/refresh';
      const refresh = refreshEditorProxy();
      const pending = window.__deferred.filter((d) => d.kind === 'refreshProxy')[0];
      openProfileEditor('p2');
      const before = { host: document.querySelector('#editor-proxy-host').value, password: document.querySelector('#editor-proxy-password').value };
      pending.resolve({ profile: { proxy: 'socks5://evil.example:9999' }, network: { ip: '203.0.113.77', countryCode: 'RU' } });
      await refresh;
      const after = { host: document.querySelector('#editor-proxy-host').value, password: document.querySelector('#editor-proxy-password').value };
      const id = editingProfileId;
      switchView('profiles');
      return { before, after, id, leftId: editingProfileId };
    })()`);
    assert.deepEqual(value.after, value.before);
    assert.notEqual(value.after.host, 'evil.example');
    assert.equal(value.id, 'p2');
    assert.equal(value.leftId, null);
  });

  check('stale catch and finally do not clear the new editor request busy state', () => {
    const value = evaluate(`(async () => {
      await window.__drain();
      window.__deferred.length = 0;
      ui.profiles = window.__editorProfiles();
      switchView('profiles');
      openProfileEditor('p1');
      const oldTest = testEditorProxy();
      const oldPending = window.__deferred.filter((d) => d.kind === 'proxy')[0];
      openProfileEditor('p2');
      const newTest = testEditorProxy();
      const newPending = window.__deferred.filter((d) => d.kind === 'proxy')[1];
      const output = document.querySelector('#editor-proxy-result');
      const busyDuring = { busy: output.getAttribute('aria-busy'), disabled: document.querySelector('#editor-test-proxy').disabled };
      oldPending.reject(new Error('stale failure'));
      await oldTest;
      const afterStale = { busy: output.getAttribute('aria-busy'), disabled: document.querySelector('#editor-test-proxy').disabled, text: output.textContent };
      newPending.resolve({ ip: '203.0.113.5', countryCode: 'JP' });
      await newTest;
      const done = { busy: output.getAttribute('aria-busy'), disabled: document.querySelector('#editor-test-proxy').disabled, text: output.textContent };
      switchView('profiles');
      return { busyDuring, afterStale, done };
    })()`);
    assert.equal(value.busyDuring.busy, 'true');
    assert.equal(value.busyDuring.disabled, true);
    assert.equal(value.afterStale.busy, 'true');
    assert.equal(value.afterStale.disabled, true);
    assert.notEqual(value.afterStale.text, '检测失败 · stale failure');
    assert.equal(value.done.busy, 'false');
    assert.equal(value.done.disabled, false);
    assert.ok(value.done.text.startsWith('连接成功'), value.done.text);
  });

  check('empty-page correction never runs concurrently and the last page target wins', () => {
    const value = evaluate(`(async () => {
      await window.__drain();
      activeGroupFilter = 'all'; profilePage = 4; pagedProfilesData = null; window.__pending.length = 0;
      let maxPending = 0;
      const track = () => { maxPending = Math.max(maxPending, window.__pending.length); };
      const outOfRange = requestProfilesPage();
      track();
      const firstReq = window.__pending[0].req.page;
      window.__settle(0);
      await outOfRange;
      await new Promise((r) => setTimeout(r, 0));
      track();
      const corrected = window.__pending[0] && window.__pending[0].req.page;
      const afterCorrectionPending = window.__pending.length;
      profilePage = 1;
      requestProfilesPage();
      await new Promise((r) => setTimeout(r, 0));
      track();
      window.__settle(0);
      await new Promise((r) => setTimeout(r, 0));
      track();
      const lastQueued = window.__pending[0] && window.__pending[0].req.page;
      window.__settle(0);
      await new Promise((r) => setTimeout(r, 0));
      const result = { firstReq, corrected, afterCorrectionPending, lastQueued, maxPending, page: profilePage, cachedPage: pagedProfilesData && pagedProfilesData.page, rows: pagedProfilesData && pagedProfilesData.rows.map((r) => r.id) };
      activeGroupFilter = 'all'; profilePage = 1; pagedProfilesData = null;
      return result;
    })()`);
    assert.equal(value.firstReq, 4);
    assert.equal(value.corrected, 3);
    assert.equal(value.afterCorrectionPending, 1);
    assert.equal(value.lastQueued, 1);
    assert.equal(value.maxPending, 1);
    assert.equal(value.page, 1);
    assert.equal(value.cachedPage, 1);
    assert.deepEqual(value.rows, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10']);
  });

  check('selection made while sessions refresh is kept', () => {
    const value = evaluate(`(async () => {
      window.__resetSessions();
      switchView('sync');
      selectedSessions = new Set(['s1']);
      const refresh = refreshSessions();
      selectedSessions = new Set(['s1', 's2']);
      const sync = window.__deferred.find((d) => d.kind === 'sync');
      sync.resolve([{ id: 's1', tabs: [] }, { id: 's2', tabs: [] }]);
      await refresh;
      return { selected: [...selectedSessions].sort(), rows: document.querySelectorAll('#session-table tr').length };
    })()`);
    assert.deepEqual(value.selected, ['s1', 's2']);
    assert.equal(value.rows, 2);
  });

  check('queued session refresh waits for the new window and never publishes the stale selection', () => {
    const value = evaluate(`(async () => {
      window.__resetSessions();
      const first = refreshSessions();
      selectedSessions = new Set(['s1', 's2']);
      let done = false;
      const last = refreshSessions().then(() => { done = true; });
      const burst = refreshSessions();
      window.__deferred.shift().resolve([{ id: 's1', tabs: [] }]);
      await new Promise(r => setTimeout(r, 0));
      const mid = { done, pending: window.__deferred.length, selected: [...selectedSessions] };
      window.__deferred.shift().resolve([{ id: 's2', tabs: [] }, { id: 's1', tabs: [] }]);
      await Promise.all([first, last, burst]);
      return { mid, done, rows: [...document.querySelectorAll('[data-session-select]')].map(el => el.dataset.sessionSelect) };
    })()`);
    assert.deepEqual(value, { mid: { done: false, pending: 1, selected: ['s1', 's2'] }, done: true, rows: ['s2', 's1'] });
  });

  // Use the test bridge again after the server-paging tests. Drive actual click handlers.
  evaluate(`(() => {
    window.__uiAuditCalls = [];
    window.__emitSync = state => Promise.all(window.__uiAuditEventHandlers.map(fn => fn({ type: 'sync-state', ...state })));
    window.__rows = Array.from({ length: 80 }, (_, i) => ({
      id: 's' + i, profile: { id: 's' + i, number: i+1, tag: i === 0 ? '' : i === 1 ? 'all' : 'B' },
      tabCount: 9, tabs: Array.from({ length: 6 }, (_, j) => ({ title: 'Tab ' + j, url: 'about:blank' }))
    }));
    window.__scans = 0; window.__writes = 0;
    window.ops.syncSessions = async () => { window.__scans++; return structuredClone(window.__rows); };
    window.ops.setSyncSelection = async selected => {
      window.__writes++;
      await window.__emitSync({ active: false, master: null, selected, reason: 'selection' });
    };
    selectedSessions = new Set();
    return refreshSessions();
  })()`);

  check('80 windows: selection preserves focus, row and SVG identities; inactive tabs are lazy', () => {
    const value = evaluate(`(async () => {
      const before = ui.logs.length;
      const row = $('#session-table tr');
      const svg = row.querySelector('svg');
      const input = row.querySelector('input');
      input.focus();
      // Measure only the writes caused by this real click, not earlier setup churn.
      const writesBefore = window.__writes;
      input.click();
      await refreshSessions();
      const focused = document.activeElement === input;
      const clickWrites = window.__writes - writesBefore;
      const lazy = $('#tab-inventory').childElementCount;
      $('[data-console="tabs"]').click();
      const tabs = $$('#tab-inventory span').length;
      $('[data-console="window"]').click();
      return { focused, same: row === $('#session-table tr') && svg === $('#session-table tr svg'),
        lazy, tabs, count: row.cells[4].textContent, writes: clickWrites, logs: ui.logs.length - before };
    })()`);
    assert.deepEqual(value, { focused: true, same: true, lazy: 0, tabs: 6, count: '9', writes: 1, logs: 0 });
  });

  check('a refused edit while starting rolls back, but a late selection reply cannot undo a newer click', () => {
    const value = evaluate(`(async () => {
      const original = window.ops.setSyncSelection;
      const pending = [];
      window.ops.setSyncSelection = () => new Promise(resolve => pending.push(resolve));
      const first = $('[data-session-select="s1"]');
      const second = $('[data-session-select="s2"]');
      try {
        first.click(); second.click();
        pending[0]({ selected: ['s0'] }); await Promise.resolve();
        const newer = [...selectedSessions];
        pending[1]({ selected: ['s0'] }); await Promise.resolve();
        return [newer, [...selectedSessions], first.checked, second.checked];
      } finally { window.ops.setSyncSelection = original; }
    })()`);
    assert.deepEqual(value, [['s0', 's1', 's2'], ['s0'], false, false]);
  });

  check('preview, tile and failed cascade never rescan the fleet; failed command preserves active button', () => {
    const value = evaluate(`(async () => {
      const calls = [];
      const before = window.__scans;
      window.ops.windowAction = async (ids, action) => {
        calls.push([ids, action]);
        return { success: action !== 'cascade', count: ids.length };
      };
      for (const selector of ['[data-show-window="s3"]','[data-window="tile"]','[data-window="cascade"]']) {
        $(selector).click();
        await new Promise(r => setTimeout(r, 0));
      }
      return { calls, scans: window.__scans - before, active: $('[data-window].active')?.dataset.window,
        disabled: $$('[data-window]:disabled').length };
    })()`);
    assert.deepEqual(value, { calls: [[['s3'], 'preview'], [['s0'], 'tile'], [['s0'], 'cascade']], scans: 0, active: 'tile', disabled: 0 });
  });

  check('view switches preserve scrolling and keep commands accessible on long lists', () => {
    cli('set', 'viewport', '1360', '840');
    const value = evaluate(`(() => {
      const scroller = $('.content > main');
      const scans = window.__scans;
      scroller.scrollTop = 850;
      switchView('profiles');
      const hiddenHeight = $('#view-sync').getBoundingClientRect().height;
      const other = scroller.scrollTop;
      switchView('sync');
      const command = $('[data-window="tile"]').getBoundingClientRect();
      const accessible = command.top >= scroller.getBoundingClientRect().top && command.bottom <= innerHeight;
      return { hiddenHeight, other, top: scroller.scrollTop, scans: window.__scans - scans, accessible };
    })()`);
    assert.deepEqual(value, { hiddenHeight: 0, other: 0, top: 850, scans: 0, accessible: true });
  });

  check('narrow sync view scrolls its list independently without pushing the console below 80 rows', () => {
    cli('set', 'viewport', '960', '700');
    const value = evaluate(`(() => {
      const table = $('.sync-table');
      const command = $('[data-window="tile"]');
      table.scrollTop = 800;
      const before = command.getBoundingClientRect().top;
      switchView('profiles'); switchView('sync');
      return [table.scrollTop, before < innerHeight, before === command.getBoundingClientRect().top];
    })()`);
    assert.deepEqual(value, [800, true, true]);
  });

  check('active group cannot be extended from profiles and start/stop are mutually exclusive', () => {
    const value = evaluate(`(async () => {
      const state = { active: true, selected: ['s1','s0'], master: 's1' };
      const isVisible = selector => $(selector).getClientRects().length > 0;
      const before = ui.logs.length;
      await window.__emitSync(state); await window.__emitSync(state);
      const active = [isVisible('#start-sync'), isVisible('#stop-sync')];
      switchView('profiles');
      engineProfiles = [{ id: 'p1', running: true }]; renderProfiles();
      const link = $('[data-action="select-sync"][data-id="p1"]');
      link.click();
      const ids = selectedSessionIds();
      await window.__emitSync({ active: false, selected: state.selected, master: null });
      const stopped = [isVisible('#start-sync'), isVisible('#stop-sync')];
      return { active, stopped, ids, view: $('.view.active').id, logs: ui.logs.length - before };
    })()`);
    assert.deepEqual(value, { active: [false, true], stopped: [true, false], ids: ['s1', 's0'], view: 'view-sync', logs: 2 });
  });

  check('English ungrouped and literal all tag show exactly the selected rows', () => {
    const value = evaluate(`(async () => {
      window.OpenBrowserI18n.setPreference('en-US', { persist: false });
      await refreshSessions();
      const group = $('#sync-group');
      const filter = label => {
        group.value = [...group.options].find(opt => opt.textContent === label).value;
        group.dispatchEvent(new Event('change', { bubbles: true }));
        const shown = $$('[data-session-select]').map(el => el.dataset.sessionSelect);
        const selected = [...selectedSessions];
        $('#select-all-sessions').click();
        return [shown, selected, selectedSessions.size];
      };
      const out = [filter('Ungrouped'), filter('all')];
      window.OpenBrowserI18n.setPreference('zh-CN', { persist: false });
      return out;
    })()`);
    assert.deepEqual(value, [[['s0'], ['s0'], 0], [['s1'], ['s1'], 0]]);
  });

  check('RPA can open directly and remembers its own tab without globals or page exceptions', () => {
    const value = evaluate(`(async () => {
      switchView('rpa');
      const first = $('[data-rpa-panel]:not([hidden])').dataset.rpaPanel;
      $('[data-rpa-tab="tasks"]').click();
      switchView('sync'); switchView('rpa');
      await new Promise(r => setTimeout(r, 0));
      return [first, $('[data-rpa-panel]:not([hidden])').dataset.rpaPanel, window.__uiAuditErrors];
    })()`);
    assert.deepEqual(value, ['flows', 'tasks', []]);
  });

  check('log updates are lazy offscreen and retain at most 200 rows, newest first', () => {
    const value = evaluate(`(() => {
      switchView('logs'); $('#clear-logs').click(); switchView('sync');
      ui.logs = Array.from({ length: 200 }, (_, i) => ({ time: '', module: 'Test', message: String(i) }));
      log('Test', 'deferred');
      const hidden = $$('#log-list .log-row').length;
      switchView('logs');
      const saved = $('#log-list .log-row');
      log('Test', 'visible');
      return [hidden, $$('#log-list .log-row').length, $('#log-list').children[1] === saved,
        $('#log-list .log-row span:last-child').textContent, ui.logs.at(-1).message];
    })()`);
    assert.deepEqual(value, [0, 200, true, 'visible', '197']);
  });

  check('successful start/stop stays successful when refreshing the status fails', () => {
    const value = evaluate(`(async () => {
      switchView('profiles'); ui.logs = [];
      ui.profiles = [normalizeProfileSettings({ id: 's8', number: 9, proxy: 'Direct' })];
      engineProfiles = [];
      let reads = 0;
      window.ops.startProfile = async () => ({ browser: 'Test', port: 9000 });
      window.ops.stopProfile = async () => ({});
      window.ops.profileStatus = async () => { reads++; throw new Error('fixture status error'); };
      const started = await startProfile('s8');
      await stopProfile('s8');
      return { started, reads, failed: startFailures.has('s8'),
        errors: ui.logs.filter(l => l.module === 'Error').map(l => l.message) };
    })()`);
    assert.equal(value.started, true);
    assert.equal(value.failed, false);
    assert.equal(value.reads, 2);
    assert.equal(value.errors.length, 2);
    for (const message of value.errors) assert.match(message, /环境状态刷新失败.*fixture status error/);
  });
} finally {
  try { cli('close'); } catch (_) {}
  for (const item of results) {
    console.log((item.ok ? 'PASS ' : 'FAIL ') + item.name + (item.ok ? '' : ' :: ' + item.error));
  }
  const failed = results.filter((item) => !item.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed ? 1 : 0;
}
