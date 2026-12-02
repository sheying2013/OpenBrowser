'use strict';
/**
 * Mock-engine selftest for the Local API /human-typing endpoint. No browser is
 * launched. Covers: client-disconnect abort (running and queued), shared
 * per-profile typing lock across Local API + RPA, typoRate validation,
 * target/selector combination, and the code-point text limit.
 */
const assert = require('assert');
const http = require('http');
const net = require('net');
const { LocalApiServer } = require('./local-api-server');
const { BrowserEngine } = require('../engine');
const { RpaEngine } = require('./rpa-engine');
const humanInput = require('./human-input');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`PASS ${name}`); }
  catch (e) { results.push({ name, ok: false }); console.log(`FAIL ${name}\n  ${e && e.stack || e}`); }
}

function makeMock() {
  const mock = {
    calls: [],
    active: 0,
    maxActive: 0,
    delay: 0,
    started: null,
    async dispatchHumanTyping(id, target, text, options) {
      mock.calls.push({ id, target, text, options });
      mock.active++;
      mock.maxActive = Math.max(mock.maxActive, mock.active);
      if (mock.started) mock.started(options);
      try {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, mock.delay);
          options.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
        });
        return { success: true };
      } finally { mock.active--; }
    },
  };
  mock.withTypingLock = BrowserEngine.prototype.withTypingLock.bind(mock);
  return mock;
}

function post(port, body, key) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: '/human-typing', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-api-key': key } }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: buf ? JSON.parse(buf) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

// Raw socket request that we can destroy mid-flight.
function rawPost(port, body, key) {
  const sock = net.connect(port, '127.0.0.1');
  const data = JSON.stringify(body);
  sock.write(`POST /human-typing HTTP/1.1\r\nHost: 127.0.0.1\r\nx-api-key: ${key}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(data)}\r\n\r\n${data}`);
  sock.on('error', () => {});
  return sock;
}

(async () => {
  const key = 'typing-api-selftest-key';
  const mock = makeMock();
  const api = new LocalApiServer({ engine: mock, apiKey: key, port: 0 });
  const info = await api.start();
  const port = info.port;
  try {
    await check('client disconnect aborts the in-progress typing signal', async () => {
      mock.calls.length = 0; mock.delay = 5000;
      const started = new Promise((r) => { mock.started = r; });
      const sock = rawPost(port, { profile_id: 'p-abort', text: 'hello' }, key);
      const opts = await started; mock.started = null;
      assert.strictEqual(opts.signal.aborted, false);
      sock.destroy();
      for (let i = 0; i < 40 && !opts.signal.aborted; i++) await sleep(25);
      assert.strictEqual(opts.signal.aborted, true, 'signal must abort after client disconnect');
    });

    await check('queued request whose client disconnects never starts typing', async () => {
      await sleep(50);
      mock.calls.length = 0; mock.delay = 400;
      const first = post(port, { profile_id: 'p-queue', text: 'one' }, key);
      await sleep(100);
      const sock = rawPost(port, { profile_id: 'p-queue', text: 'two' }, key);
      await sleep(100);
      sock.destroy();
      await first;
      await sleep(200);
      assert.deepStrictEqual(mock.calls.map((c) => c.text), ['one']);
    });

    await check('Local API and RPA typing steps on the same profile never interleave', async () => {
      mock.calls.length = 0; mock.maxActive = 0; mock.delay = 150;
      let rpaActive = 0; let rpaMax = 0;
      const origType = humanInput.typeText;
      humanInput.typeText = async () => {
        rpaActive++; rpaMax = Math.max(rpaMax, rpaActive);
        await sleep(150);
        // overlap with API typing would show as mock.active > 0 here
        if (mock.active > 0) rpaMax = 99;
        rpaActive--;
      };
      try {
        const rpa = new RpaEngine({ engine: mock, store: null });
        rpa.withPage = async (p, fn) => fn('ws://mock');
        rpa.focusSelector = async () => {};
        const step = { type: 'type', params: { selector: '#a', text: 'rpa' } };
        const ctx = { activeProfileId: 'p-shared' };
        const apiP = post(port, { profile_id: 'p-shared', text: 'api' }, key);
        await sleep(30);
        const rpaP = rpa.executeStepInternal(1234, step, ctx);
        const apiP2 = post(port, { profile_id: 'p-shared', text: 'api2' }, key);
        await Promise.all([apiP, rpaP, apiP2]);
        assert.strictEqual(mock.maxActive, 1, 'API calls overlapped');
        assert.ok(rpaMax <= 1, 'RPA typing overlapped API typing');
        assert.strictEqual(mock._typingLocks.size, 0, 'lock map cleaned up');
      } finally { humanInput.typeText = origType; }
    });

    await check('RpaEngine falls back to local queue when engine lacks withTypingLock', async () => {
      const origType = humanInput.typeText;
      let active = 0; let max = 0;
      humanInput.typeText = async () => { active++; max = Math.max(max, active); await sleep(50); active--; };
      try {
        const rpa = new RpaEngine({ engine: {}, store: null });
        rpa.withPage = async (p, fn) => fn('ws://mock');
        rpa.focusSelector = async () => {};
        const step = { type: 'type', params: { selector: '#a', text: 'x' } };
        await Promise.all([1, 2, 3].map(() => rpa.executeStepInternal(1, step, { activeProfileId: 'fb' })));
        assert.strictEqual(max, 1);
        assert.strictEqual(rpa.typingQueues.size, 0);
      } finally { humanInput.typeText = origType; }
    });

    await check('typoRate validation: invalid -> 400, valid 0/70/100 accepted', async () => {
      mock.delay = 1; mock.calls.length = 0;
      for (const bad of ['abc', -1, 101, null, '', {}, [], 'Infinity', true]) {
        const r = await post(port, { profile_id: 'p-typo', text: 'x', typoRate: bad }, key);
        assert.strictEqual(r.body?.code ?? r.status, 400, `typoRate ${JSON.stringify(bad)} should be 400, got ${r.status}`);
      }
      const nested = await post(port, { profile_id: 'p-typo', text: 'x', options: { typoRate: 500 } }, key);
      assert.strictEqual(nested.body?.code ?? nested.status, 400);
      assert.strictEqual(mock.calls.length, 0, 'engine must not be called for invalid typoRate');
      for (const good of [0, 70, 100, '5']) {
        const r = await post(port, { profile_id: 'p-typo', text: 'x', typoRate: good }, key);
        assert.strictEqual(r.body?.code, 0);
      }
      assert.deepStrictEqual(mock.calls.map((c) => c.options.typoRate), [0, 70, 100, 5]);
      mock.calls.length = 0;
      await post(port, { profile_id: 'p-typo', text: 'x' }, key);
      assert.strictEqual('typoRate' in mock.calls[0].options, false, 'omitted typoRate keeps speed default');
    });

    await check('target + selector are combined; single field behavior unchanged', async () => {
      mock.delay = 1; mock.calls.length = 0;
      await post(port, { profile_id: 'p-t', text: 'x', target: 'TAB1', selector: '#u', clear: true }, key);
      await post(port, { profile_id: 'p-t', text: 'x', target: { targetId: 'TAB2' }, selector: '#v' }, key);
      await post(port, { profile_id: 'p-t', text: 'x', target: { targetId: 'TAB3', selector: '#own' }, selector: '#v' }, key);
      await post(port, { profile_id: 'p-t', text: 'x', selector: '#only' }, key);
      await post(port, { profile_id: 'p-t', text: 'x', target: 'TAB4' }, key);
      await post(port, { profile_id: 'p-t', text: 'x' }, key);
      const t = mock.calls.map((c) => c.target);
      assert.deepStrictEqual(t[0], { targetId: 'TAB1', selector: '#u', clear: true });
      assert.deepStrictEqual(t[1], { targetId: 'TAB2', selector: '#v' });
      assert.deepStrictEqual(t[2], { targetId: 'TAB3', selector: '#own' });
      assert.strictEqual(t[3], '#only');
      assert.strictEqual(t[4], 'TAB4');
      assert.strictEqual(t[5], null);
    });

    await check('5000 limit counts code points, not UTF-16 units', async () => {
      mock.delay = 1; mock.calls.length = 0;
      const ok5000 = '\u{1F600}'.repeat(5000); // 10000 UTF-16 units, 5000 code points
      const r1 = await post(port, { profile_id: 'p-len', text: ok5000 }, key);
      assert.strictEqual(r1.body?.code, 0);
      const r2 = await post(port, { profile_id: 'p-len', text: ok5000 + 'a' }, key);
      assert.strictEqual(r2.body?.code ?? r2.status, 400);
      assert.strictEqual(mock.calls.length, 1);
    });

    await check('route() stays compatible with 4-arg callers', async () => {
      mock.delay = 1;
      const r = await api.route('POST', '/human-typing', { profile_id: 'p-4', text: 'x' }, { headers: {} });
      assert.ok(r && (r.code === 0 || r.success !== false), JSON.stringify(r));
    });
  } finally {
    await api.stop().catch(() => {});
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`HUMAN_TYPING_API_SELFTEST ${failed.length ? 'FAILED' : 'OK'} ${results.length - failed.length}/${results.length}`);
  process.exit(failed.length ? 1 : 0);
})();
