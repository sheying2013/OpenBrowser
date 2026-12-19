'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { BrowserEngine } = require('../engine');
const cdp = require('../cdp');

function makeEngine(ids) {
  const engine = Object.create(BrowserEngine.prototype);
  engine.running = new Map(ids.map((id, i) => [id, { port: 9100 + i, browser: { name: 'Chromium' } }]));
  engine.profiles = new Map(ids.map((id) => [id, { id }]));
  return engine;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('sessions bounds concurrent requests and preserves insertion order despite late replies', async (t) => {
  const ids = Array.from({ length: 19 }, (_, i) => `env-${19 - i}`);
  const engine = makeEngine(ids);
  const pending = [];
  t.mock.method(cdp, 'tabs', (port) => {
    const gate = deferred();
    pending.push({ port, resolve: gate.resolve });
    return gate.promise;
  });

  const listing = engine.sessions();
  await nextTurn();
  assert.ok(pending.length > 1, 'CDP requests must overlap');
  // Release the newest request first, leaving the first session waiting until last.
  for (let i = 0; i < ids.length; i++) {
    assert.ok(pending.length > 0 && pending.length <= 8, `outstanding requests: ${pending.length}`);
    const { port, resolve } = pending.pop();
    resolve([{ id: `tab-${port}` }]);
    await nextTurn();
  }
  assert.equal(pending.length, 0);
  assert.deepEqual((await listing).map(({ id, tabs }) => [id, tabs[0].id]),
    ids.map((id, i) => [id, `tab-${9100 + i}`]));
});

test('a failed port reports an empty tab list without losing its neighbors', async (t) => {
  const engine = makeEngine(['before', 'failed', 'after']);
  t.mock.method(cdp, 'tabs', async (port) => {
    if (port === 9101) throw new Error('CDP unavailable');
    return [{ id: `tab-${port}` }];
  });
  assert.deepEqual((await engine.sessions()).map(({ id, tabs, error }) => [id, tabs, error]), [
    ['before', [{ id: 'tab-9100' }], undefined],
    ['failed', [], 'CDP unavailable'],
    ['after', [{ id: 'tab-9102' }], undefined],
  ]);
});

test('sessions drops exited, stopping, cleaned and replaced instances before publishing', async (t) => {
  const engine = makeEngine(['exited', 'restarted', 'stopping', 'cleaned', 'live']);
  const gate = deferred();
  const tabs = t.mock.method(cdp, 'tabs', async (port) => {
    if (port !== 9100) await gate.promise;
    return [{ id: `tab-${port}` }];
  });
  const listing = engine.sessions();
  await nextTurn();
  assert.equal(tabs.mock.callCount(), 5);
  // One reply has already arrived; the replacement even reuses its predecessor's port.
  engine.running.delete('exited');
  engine.running.set('restarted', { ...engine.running.get('restarted') });
  engine.running.get('stopping').stopping = true;
  engine.running.get('cleaned').cleanedUp = true;
  gate.resolve();
  assert.deepEqual((await listing).map((row) => row.id), ['live']);
});

test('summary exposes only display fields and six previews; default list retains full data', async (t) => {
  const engine = makeEngine(['p']);
  const row = { id: 'p', port: 9100, browser: 'Chromium' };
  const display = {
    id: 'p', number: 42, name: 'work', title: 'Work browser', tag: 'group', browser: 'chrome', kernelVersion: '148',
  };
  const profile = {
    ...display, cookies: 'sid=private', proxy: 'http://user:secret@proxy.invalid',
    platform: { password: 'private', totpSecret: 'private' },
  };
  const previews = Array.from({ length: 9 }, (_, i) => ({ title: `Page ${i}`, url: `https://example.invalid/${i}` }));
  const tabs = previews.map((preview, i) => ({
    ...preview, id: `target-${i}`, type: 'page', webSocketDebuggerUrl: `ws://debug.invalid/private/${i}`,
  }));
  engine.profiles.set('p', structuredClone(profile));
  t.mock.method(cdp, 'tabs', async () => structuredClone(tabs));

  assert.deepEqual(await engine.sessions({ summary: true }), [
    { ...row, profile: display, tabCount: 9, tabs: previews.slice(0, 6) },
  ]);
  assert.deepEqual(await engine.sessions(), [{ ...row, profile, tabs }]);
});

test('empty and ineligible inventories do not query CDP', async (t) => {
  const engine = makeEngine([]);
  const tabs = t.mock.method(cdp, 'tabs', async () => []);
  assert.deepEqual(await engine.sessions(), []);
  engine.running.set('no-port', {});
  engine.running.set('stopping', { port: 9100, stopping: true });
  engine.running.set('cleaned', { port: 9101, cleanedUp: true });
  assert.deepEqual(await engine.sessions({ summary: true }), []);
  assert.equal(tabs.mock.callCount(), 0);
});
