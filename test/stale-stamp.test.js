import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stampFor } from '../src/coordinator/stamp.js';
import { createInboxHub } from '../src/inbox/hub.js';
import { SOURCES } from '../src/inbox/sources/index.js';
import { collect } from '../src/inbox/sources/stale-stamp.js';

const DAY_MS = 86_400_000;
const NOW = Date.parse('2026-12-05T12:00:00Z');
const ago = (days) => new Date(NOW - days * DAY_MS);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-stamp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ctx = { dataDir: root, now: () => NOW };
  const ruleFile = path.join(root, 'standing-rules.json');
  function writeRules(rows) {
    const changes = rows.map(([rule, days]) => ({ rule, text: 'Keep the room quiet.', at: ago(days).toISOString() }));
    fs.writeFileSync(ruleFile, JSON.stringify({ changes }));
    fs.utimesSync(ruleFile, ago(90), ago(90));
  }
  function writePlan(days) {
    const planFile = path.join(root, 'PLAN.md');
    fs.writeFileSync(planFile, '# Agent Room Plan\n');
    fs.utimesSync(planFile, ago(days), ago(days));
    return planFile;
  }
  return { ctx, root, ruleFile, writeRules, writePlan };
}

for (const [kind, aging, stale] of [['rule', 30, 60], ['plan', 7, 14]]) {
  test(`${kind} stamp changes at ${aging} and ${stale} elapsed days`, () => {
    for (const [days, state] of [[aging - 1, 'fresh'], [aging, 'aging'], [stale - 1, 'aging'], [stale, 'stale']]) {
      assert.deepEqual(stampFor({ kind, lastTouchedAt: ago(days).toISOString() }, NOW), { state, days });
    }
    assert.deepEqual(stampFor({ kind, lastTouchedAt: ago(stale).getTime() + 1 }, NOW), {
      state: 'aging', days: stale - 1,
    });
    assert.deepEqual(stampFor({ kind, lastTouchedAt: ago(-1) }, NOW), { state: 'fresh', days: 0 });
  });
}

test('the source returns an empty list when all current timestamps are fresh', (t) => {
  const { ctx, writeRules, writePlan } = fixture(t);
  writeRules([['recent-rule', 80], ['recent-rule', 2]]);
  assert.deepEqual(collect({ ...ctx, planPath: writePlan(3) }), []);
});

test('missing files leave the source empty and do not create a store', (t) => {
  const { ctx, root } = fixture(t);
  assert.deepEqual(collect({ ...ctx, planPath: path.join(root, 'PLAN.md') }), []);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('the inbox shows each stale item once without changing file mtimes or using a waiting slot', async (t) => {
  const { ctx, root, ruleFile, writeRules, writePlan } = fixture(t);
  writeRules([['quiet-hours', 90], ['quiet-hours', 63], ['aging-rule', 45], ['recent-rule', 2]]);
  const planFile = writePlan(16);
  const files = [ruleFile, planFile];
  const mtimes = () => files.map((file) => fs.statSync(file).mtimeMs);
  const before = mtimes();
  const names = fs.readdirSync(root);

  const source = SOURCES.find(({ kind }) => kind === 'stale-stamp');
  assert.ok(source, 'stale stamp is registered in the inbox');
  const roomInbox = { rows: () => [], list: (items) => ({ items }) };
  const inbox = createInboxHub({ roomInbox, sources: [source], ctx: { ...ctx, planPath: planFile }, dataDir: ctx.dataDir });
  const { items, sources, queued, waitingCount } = await inbox.list();
  assert.deepEqual(items.map(({ text }) => text), [
    "Plan 'Agent Room' was last updated 16 days ago",
    "Rule 'quiet-hours' was last confirmed 63 days ago",
  ]);
  assert.deepEqual(items.map(({ at }) => at), [ago(2).toISOString(), ago(3).toISOString()]);
  assert.ok(items.every(({ waiting, actions }) => !waiting && actions.length === 1 && actions[0] === 'skip'));
  assert.deepEqual(queued, []);
  assert.equal(waitingCount, 0);
  assert.equal(sources['stale-stamp'], undefined);
  assert.deepEqual((await inbox.list()).items, items);
  assert.deepEqual(mtimes(), before);
  assert.deepEqual(fs.readdirSync(root), names);
});

test('plan reminders require an explicit path and rule reminders use the context data directory', (t) => {
  const { ctx, writeRules, writePlan } = fixture(t);
  const unrelated = fixture(t);
  unrelated.writeRules([['outside-rule', 80]]);
  const planPath = writePlan(400);
  assert.deepEqual(collect(ctx), []);
  writeRules([['quiet-hours', 63]]);
  const texts = (context) => collect(context).map(({ text }) => text);
  assert.deepEqual(texts(ctx), ["Rule 'quiet-hours' was last confirmed 63 days ago"]);
  assert.deepEqual(texts({ ...ctx, planPath }), [
    "Rule 'quiet-hours' was last confirmed 63 days ago",
    "Plan 'Agent Room' was last updated 400 days ago",
  ]);
});

test('an edit gives the next plan reminder its own ID', (t) => {
  const { ctx, writePlan } = fixture(t);
  const planPath = writePlan(15);
  const [first] = collect({ ...ctx, planPath });
  writePlan(14);
  const [next] = collect({ ...ctx, planPath });
  assert.equal(first.text, "Plan 'Agent Room' was last updated 15 days ago");
  assert.equal(next.text, "Plan 'Agent Room' was last updated 14 days ago");
  assert.notEqual(first.id, next.id);
});
