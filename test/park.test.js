import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createInboxHub } from '../src/inbox/hub.js';
import { createParkStore } from '../src/inbox/park.js';
import { createServer, HOST } from '../src/server.js';

const startTime = Date.parse('2026-12-05T18:00:00Z');
const parkFile = 'inbox-parked.json';

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-park-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  return dir;
}

async function room(t, options = {}) {
  const dataDir = directory(t);
  const boardClient = {
    origin: 'http://board.test',
    async getJson() {
      const at = new Date().toISOString();
      return { v: 2, live: true, updated_at: at, asks: [], now: { stale: [], stuck: [] }, health: { checked_at: at, status: 'ok' } };
    },
  };
  const server = createServer({ dataDir, boardClient, ...options });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const port = server.address().port;
  function call(route = '', body, headers) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: HOST, port, path: `/api/inbox${route}`, method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      }, async (res) => {
        res.setEncoding('utf8');
        let json = '';
        try {
          for await (const chunk of res) json += chunk;
          resolve({ status: res.statusCode, data: JSON.parse(json) });
        } catch (err) {
          reject(err);
        }
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  function card(prompt) {
    const { id } = server.coord.openCard({ kind: 'yesno', prompt });
    return `decision:${id}`;
  }
  return { dataDir, server, call, card };
}

test('parking removes a waiting item from the cap, fills its slot and can be undone', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: startTime });
  const { card, call } = await room(t);
  const first = card('First choice?');
  t.mock.timers.tick(1000);
  const second = card('Second choice?');
  t.mock.timers.tick(1000);
  const third = card('Third choice?');
  const before = (await call()).data;
  assert.equal(before.waitingCount, 3);
  assert.deepEqual(before.queued.map(({ id }) => id), [third]);

  assert.equal((await call('/park', { id: first, until: 'tomorrow' })).status, 200);
  const after = (await call()).data;
  assert.equal(after.waitingCount, 2);
  assert.deepEqual(after.queued, []);
  assert.deepEqual(after.items.map(({ id }) => id), [third, second]);
  assert.deepEqual(after.parked, [{
    id: first, text: 'First choice?', at: new Date().toISOString(), until: '2026-12-06T16:00:00.000Z',
  }]);
  assert.deepEqual((await call('/parked')).data.parked, after.parked);
  assert.equal((await call('/act', { id: first, action: 'skip' })).status, 404);

  assert.equal((await call('/unpark', { id: first })).status, 200);
  assert.deepEqual((await call()).data, before);
});

test('expiry on a read restores the item without writing or sweeping an expired lease', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: startTime });
  const leaseTimers = { setInterval() { return { unref() {} }; }, clearInterval() {} };
  const { card, call, dataDir, server: { coord } } = await room(t, { leaseTimers });
  const id = card('Show this again soon?');
  const task = coord.createTask({ title: 'Park lease probe', agent: 'gpt', grade: 'A', effort: 'low' });
  coord.claim(task.id, { agent: 'gpt' });
  const until = '2026-12-05T18:05:00.000Z';
  assert.equal((await call('/park', { id, until })).status, 200);
  const file = path.join(dataDir, parkFile);
  const eventCount = coord.events.length;
  const before = fs.readFileSync(file, 'utf8');
  const stat = fs.statSync(file);
  assert.deepEqual(JSON.parse(before), [{ id, until, at: '2026-12-05T18:00:00.000Z' }]);
  t.mock.timers.tick(299_999);
  assert.equal((await call('/parked')).data.parked.length, 1);
  assert.equal((await call()).data.waitingCount, 0);
  t.mock.timers.tick(1);
  assert.deepEqual((await call('/parked')).data.parked, []);
  const returned = (await call()).data;
  assert.equal(returned.waitingCount, 1);
  assert.ok(returned.items.some((item) => item.id === id));
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.statSync(file).ino, stat.ino);
  assert.equal(fs.statSync(file).mtimeMs, stat.mtimeMs);
  assert.equal(coord.state.tasks[task.id].status, 'claimed');
  assert.equal(coord.events.length, eventCount);
});

test('GET cannot create a store and unknown, skipped or foreign writes are refused', async (t) => {
  const { call, card, dataDir, server } = await room(t);
  const id = card('Can you pick one?');
  const until = new Date(Date.now() + 60_000).toISOString();
  assert.deepEqual(await call('/parked'), { status: 200, data: { parked: [] } });
  assert.equal((await call('/park')).status, 404);
  assert.equal((await call('/unpark')).status, 404);
  assert.equal((await call('/park', { id: 'decision:unknown', until })).status, 404);
  assert.equal((await call('/unpark', { id })).status, 404);
  assert.equal((await call('/park', { id, until: '2026-02-30T08:00:00Z' })).status, 400);
  for (const route of ['/park', '/unpark', '/parked']) {
    const body = route === '/parked' ? undefined : { id, until };
    assert.equal((await call(route, body, { host: `other.test:${server.address().port}` })).status, 403);
    assert.equal((await call(route, body, { origin: 'http://other.test' })).status, 403);
  }
  assert.equal((await call('/act', { id, action: 'skip' })).status, 200);
  assert.equal((await call('/park', { id, until })).status, 404);
  assert.equal(fs.existsSync(path.join(dataDir, parkFile)), false);
});

test('Pacific presets cross DST and midnight, and custom instants require an explicit zone', (t) => {
  let now = Date.parse('2026-03-07T20:00:00Z');
  const store = createParkStore({ dataDir: directory(t), now: () => now });
  const park = (until) => store.park('decision:one', until).until;
  assert.equal(park('today'), '2026-03-08T01:00:00.000Z');
  assert.equal(park('tomorrow'), '2026-03-08T15:00:00.000Z');
  assert.equal(park('monday'), '2026-03-09T15:00:00.000Z');
  assert.equal(park('2026-03-09T08:00:00-07:00'), '2026-03-09T15:00:00.000Z');
  assert.throws(() => park('2026-03-09T08:00:00'), { statusCode: 400 });
  now = Date.parse('2026-03-08T01:00:00Z');
  assert.throws(() => park('today'), { statusCode: 400 });
  assert.equal(store.isParked('decision:one', Date.parse('2026-03-09T14:59:59.999Z')), true);
  assert.equal(store.isParked('decision:one', Date.parse('2026-03-09T15:00:00.000Z')), false);
  now = Date.parse('2026-03-09T14:00:00Z');
  assert.equal(park('monday'), '2026-03-16T15:00:00.000Z');
});

test('concurrent Park requests stop at 50 active items and expiry frees capacity', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: startTime });
  const { call, card } = await room(t);
  const ids = Array.from({ length: 51 }, (_, i) => card(`Choose option ${i + 1}?`));
  const until = '2026-12-05T18:01:00Z';
  const responses = await Promise.all(ids.map((id) => call('/park', { id, until })));
  assert.equal(responses.filter(({ status }) => status === 200).length, 50);
  assert.equal(responses.filter(({ status }) => status === 409).length, 1);
  const overflow = ids[responses.findIndex(({ status }) => status === 409)];
  const alreadyParked = ids[responses.findIndex(({ status }) => status === 200)];
  assert.equal((await call('/park', { id: alreadyParked, until: 'tomorrow' })).status, 200);
  assert.equal((await call('/parked')).data.parked.length, 50);
  t.mock.timers.tick(60_000);
  assert.equal((await call('/park', { id: overflow, until: 'tomorrow' })).status, 200);
  assert.equal((await call('/parked')).data.parked.length, 2);
});

test('the inbox recovers from malformed park files and preserves valid rows', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: startTime });
  const { call, card, dataDir } = await room(t);
  const id = card('Park this item after recovery?');
  const kept = {
    id: card('Keep this parked item?'),
    at: new Date().toISOString(),
    until: '2026-12-06T16:00:00.000Z',
  };
  const file = path.join(dataDir, parkFile);
  const cases = [
    ['empty', '', []],
    ['corrupt JSON', '[', []],
    ['object', '{}', []],
    ['null', 'null', []],
    ['mixed rows', JSON.stringify([
      null, 'bad row', { ...kept, id: 42 }, { ...kept, until: 42 },
      { ...kept, id, until: '2027-02-30T08:00:00Z' },
      { ...kept, id, until: '2030-01-01' }, kept,
    ]), [kept]],
  ];

  for (const [name, content, expected] of cases) {
    await t.test(name, async () => {
      fs.writeFileSync(file, content);
      const inbox = await call();
      assert.equal(inbox.status, 200);
      assert.ok(inbox.data.items.some((item) => item.id === id));
      const parked = await call('/parked');
      assert.equal(parked.status, 200);
      assert.deepEqual(parked.data.parked.map(({ text, ...row }) => row), expected);
      assert.deepEqual(inbox.data.parked, parked.data.parked);
      assert.equal(fs.readFileSync(file, 'utf8'), content);

      const skip = card('Can the inbox still act?');
      assert.equal((await call('/act', { id: skip, action: 'skip' })).status, 200);
      assert.equal((await call('/park', { id, until: 'tomorrow' })).status, 200);
      assert.equal((await call('/unpark', { id })).status, 200);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), expected);
      assert.ok((await call()).data.items.some((item) => item.id === id));
    });
  }
});

test('Park allows one calendar year ahead and rejects dates beyond it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2028-02-29T18:00:00Z') });
  const { call, card } = await room(t);
  const id = card('Return in a year?');
  const until = '2029-02-28T18:00:00.000Z';
  assert.equal((await call('/park', { id, until: '2029-02-28T18:00:00.001Z' })).status, 400);
  assert.equal((await call('/park', { id, until })).status, 200);
  assert.equal((await call('/parked')).data.parked[0].until, until);
});

test('an inbox without a data directory can still list and act', async () => {
  const id = 'message:gpt:one';
  let done = null;
  const hub = createInboxHub({
    sources: [],
    roomInbox: {
      rows: () => [{ id, kind: 'message', agentId: 'gpt', text: 'Ready?', at: new Date(startTime).toISOString() }],
      list: (items) => ({ items: items.filter((item) => item.id !== done), undoToken: null }),
      done: (item) => { done = item.id; },
    },
  });
  const inbox = await hub.list();
  assert.deepEqual(inbox.items.map((item) => item.id), [id]);
  assert.deepEqual(inbox.parked, []);
  assert.deepEqual((await hub.act({ id, action: 'skip' })).items, []);
});
