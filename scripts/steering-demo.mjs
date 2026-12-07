import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadRegistry } from '../src/agents/registry.js';
import { openStore as openCoordinatorStore } from '../src/coordinator/store.js';
import { createSteerQueue } from '../src/steer/queue.js';

// Keep service links on loopback and the demo's server-side service reads offline.
process.env.ROOM_BOARD_URL = process.env.ROOM_DECK_URL = 'http://127.0.0.1:1';
process.env.AGENT_ROOM_OS_NOTICE = '0';
globalThis.fetch = async () => { throw new Error('External services are disabled in the steering demo.'); };
const { createServer, HOST } = await import('../src/server.js');

// A fixture can be skipped when running the demo on an older room revision.
async function optionalFeature(specifier, exportName, fixture) {
  try {
    const feature = await import(specifier);
    if (Object.hasOwn(feature, exportName)) return feature;
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || error.url !== new URL(specifier, import.meta.url).href) throw error;
  }
  console.log(`Skipped ${fixture}: feature API is unavailable.`);
  return null;
}

const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-room-steering-'));
process.once('exit', () => rmSync(dataDir, { recursive: true, force: true }));
process.once('SIGINT', () => process.exit(130));
process.once('SIGTERM', () => process.exit(143));
console.log(`Steering demo PID ${process.pid}`);

const minute = 60_000;
const day = 24 * 60 * minute;
const started = Date.now();
let seedTime = started - 25 * minute;
const now = () => seedTime ?? Date.now();
const registry = loadRegistry({ dataDir, env: {} });
registry.setPresence('gpt', { status: 'online', detail: 'Comparing two room layouts' });

// An explicit registry bypasses production transports. The Board supplies only fixture data.
const server = createServer({
  dataDir, registry, coordinatorNow: now,
  boardClient: {
    origin: process.env.ROOM_BOARD_URL,
    async getJson(route) {
      if (route !== '/api/status') return null;
      const at = new Date().toISOString();
      return { live: true, updated_at: at, asks: [], now: { stale: [], stuck: [] }, health: { checked_at: at, status: 'ok' } };
    },
  },
  acp: { catalog: () => [], lanesEnabled: false },
  voiceOptions: { env: {}, defaultModelPaths: [], readerBin: path.join(dataDir, 'no-reader'), tempRoot: dataDir },
});

const { coord } = server;
function claim(title, agent) {
  const { id } = coord.createTask({ title, agent, grade: 'A', effort: 'low' });
  const { token } = coord.claim(id, { agent, ttlMs: 60 * minute });
  return { id, token };
}

claim('Check the search index', 'claude');
seedTime = started - 5 * minute;
const blocked = claim('Lay out the room cards', 'gpt');
coord.slip(blocked.id, {
  token: blocked.token,
  step: 'Choose a card layout', reason: 'Both layouts fit the desk', unblock: 'Pick compact or roomy',
});

seedTime += minute;
const finished = claim('Inventory the room shortcuts', 'claude');
coord.complete(finished.id, { token: finished.token });

seedTime += minute;
coord.openCard({ kind: 'yesno', prompt: 'Use the shorter shelf labels?', from: 'gpt' });
seedTime += minute;
coord.openCard({ kind: 'yesno', prompt: 'Keep the desk list above the fold?', from: 'claude' });
createSteerQueue({ dataDir, now }).add('gpt', 'Try compact first and keep both sketches.');
writeFileSync(path.join(dataDir, 'while-away.json'), JSON.stringify({
  lastSeenAt: new Date(started - 60 * minute).toISOString(),
  dismissedGapStart: null,
}));

const proof = await optionalFeature('../src/coordinator/proof.js', 'proofOf', 'proof on done');
if (proof) {
  const verified = claim('Verify the shortcut labels', 'gpt');
  coord.complete(verified.id, { token: verified.token, result: 'tests 12 pass' });
  const { state } = openCoordinatorStore(dataDir);
  for (const task of Object.values(state.tasks).filter(({ status }) => status === 'done')) {
    const { evidence } = proof.proofOf(task);
    console.log(`Seeded done task (${evidence ?? 'no proof'}): ${task.title}`);
  }
}
seedTime = null;

const seatStatus = await optionalFeature('../src/house/seat-status.js', 'createSeatStatus', 'seat status');
if (seatStatus) {
  const status = seatStatus.createSeatStatus({ dataDir, now });
  seedTime = started - seatStatus.STALE_MS - 5 * minute;
  status.record({ seat: 'claude', state: 'working', note: 'Checking the search index' });
  seedTime = started - minute;
  status.record({ seat: 'gpt', state: 'working', note: 'Comparing two room layouts' });
  seedTime = null;
  for (const { seat, stale } of status.view(started)) {
    console.log(`Seeded ${stale ? 'stale' : 'fresh'} seat status: ${seat}`);
  }
}

const park = await optionalFeature('../src/inbox/park.js', 'inboxParking', 'parked inbox item');
const parking = park?.inboxParking.get(coord);
if (parking) {
  const card = coord.openCard({ kind: 'yesno', prompt: 'Revisit the window sketch?', from: 'gpt' });
  const tomorrow = new Date(started + day).toISOString();
  await parking.park(`decision:${card.id}`, tomorrow);
  for (const { text } of await parking.list()) console.log(`Seeded parked inbox item: ${text}`);
} else if (park) {
  console.log('Skipped parked inbox item: inbox parking is unavailable.');
}

const stamp = await optionalFeature('../src/coordinator/stamp.js', 'collectStamps', 'stale rule stamp');
if (stamp) {
  const { createStandingRules } = await import('../src/house/standing-rules.js');
  const confirmedAt = new Date(started - 65 * day);
  createStandingRules({ dataDir }).changeFromPaper('desk-labels', {
    idea: 'Make desk labels easy to scan',
    outcome: 'Use short labels on the desk.',
    passes: 1,
    stopped: true,
  }, confirmedAt);
  for (const { id, state } of stamp.collectStamps({ dataDir }, started)) {
    console.log(`Seeded ${state} rule: ${id}`);
  }
}

console.log('Seeded stuck claim, blocked slip, over-cap decisions, steer note, and away paper.');

if (process.argv.includes('--check')) {
  server.close();
  console.log('Steering demo seed check passed.');
} else {
  server.listen(0, HOST, () => {
    console.log(`Steering demo on http://${HOST}:${server.address().port}/?entry=room#/`);
    console.log('Press Ctrl-C to stop.');
  });
}
