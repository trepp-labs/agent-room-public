import assert from 'node:assert/strict';
import { test } from 'node:test';
import { budgetFailures, placeCulprits } from '../scripts/work-perf.mjs';

const clean = { filterP95Ms: 1, pickerFilterP95Ms: 1, findP95Ms: 1, regexFindP95Ms: 1, actionsP95Ms: 1, viewSwitchMs: 1,
  longestTaskMs: 1, rafLoops: 0, placePolls: 0, audio: 0 };

test('a red place-poll gate names the UI file that polled in Work', () => {
  const placeRequests = { '/api/room-scene': 0, '/api/house-glance': 3, '/api/house': 0, '/api/weather': 1, '/api/room-weather': 0 };
  assert.deepEqual(placeCulprits(placeRequests), [
    'src/ui/house-glance.js requested /api/house-glance 3×', 'src/ui/weather.js requested /api/weather 1×']);
  const [failure, ...rest] = budgetFailures({ ...clean, placePolls: 4 }, placeRequests);
  assert.deepEqual(rest, []);
  assert.equal(failure.split(':')[0], 'placePolls');
  assert.match(failure, /src\/ui\/house-glance\.js requested \/api\/house-glance 3×/);
  assert.deepEqual(budgetFailures(clean, placeRequests), [], 'a green gate lists nothing');
  assert.equal(budgetFailures({ ...clean, placePolls: 1 })[0], 'placePolls: 1 exceeds ≤ 0');
});
