import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';

test('steering demo check seeds and exits with writes confined to its temp area', (t) => {
  const scratch = mkdtempSync(path.join(realpathSync(tmpdir()), 'steering-check-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/steering-demo.mjs', import.meta.url));
  const plan = new URL('../PLAN.md', import.meta.url);
  const planMtime = () => statSync(plan, { bigint: true }).mtimeNs;
  const before = planMtime();
  const result = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=*', `--allow-fs-write=${scratch}/*`, script, '--check',
  ], {
    encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, TMPDIR: scratch, DATA_DIR: path.join(scratch, '..', 'room-data') },
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Steering demo PID \d+/);
  assert.match(result.stdout, /Steering demo seed check passed/);
  assert.doesNotMatch(result.stdout, /Steering demo on http:/);
  assert.deepEqual(readdirSync(scratch), []);
  assert.equal(planMtime(), before);
  assert.match(result.stdout, /^Seeded fresh seat status: gpt$/m);
  assert.match(result.stdout, /^Seeded stale seat status: claude$/m);
  assert.match(result.stdout, /^Seeded done task \(no proof\): Inventory the room shortcuts$/m);
  assert.match(result.stdout, /^Seeded done task \(tests 12 pass\): Verify the shortcut labels$/m);
  assert.match(result.stdout, /^Seeded parked inbox item: Revisit the window sketch\?$/m);
  assert.match(result.stdout, /^Seeded stale rule: desk-labels$/m);
});
