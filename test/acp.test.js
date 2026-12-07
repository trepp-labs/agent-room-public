import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from '../src/server.js';
import { ACP_BANNER, createAcpSessions, sessionRoot } from '../src/acp/sessions.js';
import { agentEnv, loadCatalog } from '../src/acp/agents.js';
import { loadRegistry } from '../src/agents/registry.js';
import { alive } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-agent.js', import.meta.url));
const FAKE_ENTRY = { id: 'fake', name: 'Fake', command: [process.execPath, FAKE], installed: true, install: '', note: '', auth: null };
const REDACTED = '[redacted: possible secret]';
const TIMEOUT = { timeout: 20000 };

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

async function waitForFile(file, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await delay(20)) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (text) return text;
  }
  throw new Error(`timed out waiting for ${file}`);
}

// Collects events and lets a test wait for the first one matching a predicate.
function collector() {
  const events = [];
  const waiters = new Set();
  return {
    events,
    push(event) {
      events.push(event);
      for (const w of waiters) {
        if (!w.pred(event)) continue;
        waiters.delete(w);
        clearTimeout(w.timer);
        w.resolve(event);
      }
    },
    waitFor(pred, ms = 8000) {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        w.timer = setTimeout(() => { waiters.delete(w); reject(new Error('timed out waiting for an ACP event')); }, ms);
        waiters.add(w);
      });
    },
  };
}

const isState = (state) => (e) => e.kind === 'state' && e.state === state;
const openCard = (e) => e.kind === 'permission' && e.card.status === 'open';
const updatesOf = (events, type) => events.filter((e) => e.kind === 'update' && e.update.sessionUpdate === type).map((e) => e.update);
const said = (events) => updatesOf(events, 'agent_message_chunk').map((u) => u.content.text).join('');
const toolUpdate = (events, toolCallId) => updatesOf(events, 'tool_call_update').filter((u) => u.toolCallId === toolCallId).at(-1);
const lastCard = (events, id) => events.filter((e) => e.kind === 'permission' && e.card.id === id).at(-1).card;

async function withSessions(fn, { catalog = () => [FAKE_ENTRY], ...options } = {}) {
  const dataDir = tmp('acp-test-');
  const feed = collector();
  const acp = createAcpSessions({ dataDir, catalog, publish: feed.push, ...options });
  try {
    return await fn({ acp, feed, dataDir });
  } finally {
    await acp.closeAll();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// One default turn: start, prompt, answer the edit permission with `choice`, wait for the turn to end.
async function defaultTurn(acp, feed, choice = 'allow_once') {
  const snap = await acp.start('fake');
  const turn = acp.prompt(snap.id, 'please edit notes.txt');
  const { card } = await feed.waitFor(openCard);
  acp.answer(snap.id, card.id, choice);
  const stopReason = await turn;
  return { snap, card, stopReason, events: feed.events.filter((e) => e.session === snap.id) };
}

test('streaming order: user, working, chunks in order, idle end_turn; seq strictly increasing', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const { stopReason, events } = await defaultTurn(acp, feed);
    assert.equal(stopReason, 'end_turn');
    const kinds = events.map((e) => (e.kind === 'state' ? `state:${e.state}` : e.kind));
    assert.deepEqual(kinds.slice(0, 4), ['state:starting', 'state:ready', 'user', 'state:working']);
    assert.equal(events[2].text, 'please edit notes.txt');
    const last = events.at(-1);
    assert.equal(last.kind, 'state');
    assert.equal(last.state, 'idle');
    assert.equal(last.stopReason, 'end_turn');
    const chunks = updatesOf(events, 'agent_message_chunk').filter((u) => !u._meta).map((u) => u.content.text);
    assert.deepEqual(chunks, ['Planning ', 'the change. ', `Found ${REDACTED} in the logs. `, 'All done.']);
    assert.equal(updatesOf(events, 'plan').length, 1);
    for (let i = 1; i < events.length; i++) assert.ok(events[i].seq > events[i - 1].seq, `seq at ${i}`);
    assert.ok(events.every((e) => e.type === 'acp' && typeof e.at === 'string'));
  });
});

test('diff data: the tool_call event carries the diff block unchanged', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const { snap, card, events } = await defaultTurn(acp, feed);
    const expected = { type: 'diff', path: `${snap.cwd}/notes.txt`, oldText: 'hello from the room', newText: 'hello from Agent Room' };
    const call = updatesOf(events, 'tool_call').find((u) => u.toolCallId === 'edit-1');
    assert.equal(call.kind, 'edit');
    assert.equal(call.status, 'pending');
    assert.deepEqual(call.content, [expected]);
    assert.deepEqual(card.toolCall.content, [expected]);
  });
});

test('permission allow: card shows three options and the banner; allow_once writes the file', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const { snap, card, events } = await defaultTurn(acp, feed, 'allow_once');
    assert.equal(card.status, 'open');
    assert.equal(card.choice, null);
    assert.equal(card.banner, ACP_BANNER);
    assert.match(card.banner, /Not an approval/);
    assert.equal(
      ACP_BANNER,
      'Not an approval — this only answers the coding agent\'s tool request. '
        + 'TOP DAWG merges when CI is green on the exact head with an approving verdict and a checker pass; '
        + 'Warren is asked only for locked files, changed existing tests, or holds. '
        + 'Deploys and Deck approvals still need Warren on the Deck.',
    );
    assert.ok(!Number.isNaN(Date.parse(card.deadline)));
    assert.deepEqual(card.options.map((o) => [o.optionId, o.kind]), [
      ['allow_once', 'allow_once'], ['allow_always', 'allow_always'], ['reject_once', 'reject_once'],
    ]);
    const final = lastCard(events, card.id);
    assert.equal(final.status, 'answered');
    assert.equal(final.choice, 'allow_once');
    assert.equal(toolUpdate(events, 'edit-1').status, 'completed');
    assert.equal(fs.readFileSync(path.join(snap.cwd, 'notes.txt'), 'utf8'), 'hello from Agent Room');
    assert.equal(acp.list()[0].openPermissions, 0);
  });
});

test('permission reject: tool call fails, file unchanged; unknown option 400, second answer 409', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    const turn = acp.prompt(snap.id, 'please edit notes.txt');
    const { card } = await feed.waitFor(openCard);
    assert.equal(acp.list()[0].openPermissions, 1);
    assert.throws(() => acp.answer(snap.id, card.id, 'nope'), { statusCode: 400 });
    assert.equal(acp.answer(snap.id, card.id, 'reject_once').status, 'answered');
    assert.throws(() => acp.answer(snap.id, card.id, 'allow_once'), { statusCode: 409 });
    assert.throws(() => acp.answer(snap.id, 'no-such-card', 'allow_once'), { statusCode: 404 });
    assert.equal(await turn, 'end_turn');
    assert.equal(toolUpdate(feed.events, 'edit-1').status, 'failed');
    assert.equal(fs.readFileSync(path.join(snap.cwd, 'notes.txt'), 'utf8'), 'hello from the room');
  });
});

test('permission timeout: no answer picks reject_once, status timed-out, tool call fails', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    const stopReason = await acp.prompt(snap.id, 'please edit notes.txt');
    assert.equal(stopReason, 'end_turn');
    const card = lastCard(feed.events, '1');
    assert.equal(card.status, 'timed-out');
    assert.equal(card.choice, 'reject_once');
    assert.equal(toolUpdate(feed.events, 'edit-1').status, 'failed');
    assert.equal(fs.readFileSync(path.join(snap.cwd, 'notes.txt'), 'utf8'), 'hello from the room');
  }, { permissionTimeoutMs: 200 });
});

test('cancel: a hung turn ends cancelled; an open permission card during cancel ends cancelled', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    const hang = acp.prompt(snap.id, 'please hang');
    await feed.waitFor((e) => e.kind === 'update' && e.update.content?.text?.startsWith('waiting for'));
    acp.cancel(snap.id);
    assert.equal(await hang, 'cancelled');
    assert.equal(acp.get(snap.id).state, 'cancelled');
    assert.equal(feed.events.filter(isState('cancelled')).at(-1).stopReason, 'cancelled');

    const ask = acp.prompt(snap.id, 'ask-only');
    const { card } = await feed.waitFor(openCard);
    acp.cancel(snap.id);
    assert.equal(await ask, 'cancelled');
    assert.equal(lastCard(feed.events, card.id).status, 'cancelled');
    assert.equal(lastCard(feed.events, card.id).choice, null);
    assert.match(said(feed.events), /outcome:cancelled/);
    assert.throws(() => acp.answer(snap.id, card.id, 'allow_once'), { statusCode: 409 });
  });
});

test('cancel race: a permission request that crosses the cancel never opens a live card', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    const turn = acp.prompt(snap.id, 'race');
    await feed.waitFor((e) => e.kind === 'update' && e.update.content?.text?.startsWith('waiting for'));
    acp.cancel(snap.id);
    assert.equal(await turn, 'cancelled');
    const cards = feed.events.filter((e) => e.kind === 'permission').map((e) => e.card);
    assert.ok(cards.length >= 1, 'the late request still gets a card record');
    assert.ok(cards.every((card) => card.status === 'cancelled'), 'never published as open');
    assert.match(said(feed.events), /outcome:cancelled/);
    assert.equal(acp.list().find((s) => s.id === snap.id).openPermissions, 0);
  });
});

test('timeout with no reject option ends cancelled, never allowed', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    assert.equal(await acp.prompt(snap.id, 'allow-only'), 'end_turn');
    const card = lastCard(feed.events, '1');
    assert.equal(card.status, 'timed-out');
    assert.equal(card.choice, null);
    assert.match(said(feed.events), /outcome:cancelled/);
  }, { permissionTimeoutMs: 200 });
});

test('agent exit: an open card ends cancelled and the session ends in error', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    const turn = acp.prompt(snap.id, 'die').catch((err) => err);
    const { card } = await feed.waitFor(openCard);
    assert.equal((await turn).code, 'EXITED');
    await feed.waitFor((e) => e.kind === 'permission' && e.card.id === card.id && e.card.status === 'cancelled');
    assert.equal(acp.get(snap.id).state, 'error');
    assert.throws(() => acp.answer(snap.id, card.id, 'allow_once'), { statusCode: 409 });
  });
});

test('env: the spawned agent sees no API key even when the room has them', TIMEOUT, async () => {
  const env = { ...process.env, ANTHROPIC_API_KEY: 'x', OPENAI_API_KEY: 'x', CURSOR_API_KEY: 'x' };
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    await acp.prompt(snap.id, 'env');
    const said = updatesOf(feed.events, 'agent_message_chunk').map((u) => u.content.text).join('');
    assert.equal(said, 'ANTHROPIC_API_KEY:unset OPENAI_API_KEY:unset CURSOR_API_KEY:unset');
  }, { env });
});

test('hostile agent: JSON nested 6000 deep does not crash the room; newer key formats are redacted', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    assert.equal(await acp.prompt(snap.id, 'deep'), 'end_turn');
    const deep = updatesOf(feed.events, 'tool_call').find((u) => u.toolCallId === 'deep-1');
    assert.ok(JSON.stringify(deep).includes('[too deep]'));
    const said = updatesOf(feed.events, 'agent_message_chunk').map((u) => u.content.text).join('');
    assert.equal(said, `keys ${REDACTED} ${REDACTED} still here`);
    // A key used as a property name is agent text too.
    const keyed = updatesOf(feed.events, 'tool_call').find((u) => u.toolCallId === 'keyname-1');
    assert.deepEqual(Object.keys(keyed.rawInput), [REDACTED]);
    assert.doesNotMatch(JSON.stringify(acp.get(snap.id)), /ghp_[A-Za-z0-9]{20,}/);
  });
});

test('terminal tail: a key cut by the 64 KB tail is redacted before the cut', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    assert.equal(await acp.prompt(snap.id, 'big-terminal'), 'end_turn');
    const done = feed.events.filter((e) => e.kind === 'terminal' && e.exitStatus).at(-1);
    assert.equal(done.truncated, true);
    assert.equal(done.output.length, 64 * 1024);
    // The last 20 characters of the fake key sit just past the cut; cut-then-redact would leave them bare.
    assert.doesNotMatch(done.output, /ghijklmnopqrstuvwxyz/);
  });
});

test('close during start ends closed, not error', TIMEOUT, async () => {
  // A command that never answers initialize, so close lands mid-start.
  const SLOW = { ...FAKE_ENTRY, command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'] };
  await withSessions(async ({ acp, feed }) => {
    const starting = acp.start('fake').catch((err) => err);
    const { session } = await feed.waitFor(isState('starting'));
    await acp.close(session);
    assert.equal((await starting).statusCode, 409);
    assert.equal(acp.get(session).state, 'closed');
    assert.ok(!feed.events.some(isState('error')));
  }, { catalog: () => [SLOW] });
});

test('close: the agent process and its terminals are gone, state closed', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    const agentPid = Number(await waitForFile(path.join(snap.cwd, 'agent.pid')));
    const turn = acp.prompt(snap.id, 'hold-terminal').catch((err) => err);
    const termPid = Number(await waitForFile(path.join(snap.cwd, 'term.pid')));
    assert.ok(alive(agentPid) && alive(termPid));
    const closed = await acp.close(snap.id);
    assert.equal(closed.state, 'closed');
    assert.ok(!alive(agentPid), 'agent still running after close');
    assert.ok(!alive(termPid), 'terminal still running after close');
    await turn;
    assert.equal(acp.get(snap.id).state, 'closed');
    assert.ok(feed.events.some(isState('closed')));
    assert.ok(!feed.events.some(isState('error')), 'a requested close is not an error');
  });
});

test('confinement end to end: reads and writes outside the session cwd are refused with -32602', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    const agentPid = Number(await waitForFile(path.join(snap.cwd, 'agent.pid')));
    assert.equal(await acp.prompt(snap.id, 'escape'), 'end_turn');
    const lines = updatesOf(feed.events, 'agent_message_chunk').map((u) => u.content.text);
    assert.equal(lines.length, 3);
    for (const line of lines) assert.match(line, /denied:-32602/);
    assert.ok(!fs.existsSync(`/tmp/acp-escape-${agentPid}.txt`));
    assert.ok(!fs.existsSync(path.join(path.dirname(snap.cwd), 'outside.txt')));
  });
});

test('terminal events: output and exit status reach the event stream', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const { events } = await defaultTurn(acp, feed);
    const terminalId = updatesOf(events, 'tool_call').find((u) => u.toolCallId === 'term-1').content[0].terminalId;
    const done = events.filter((e) => e.kind === 'terminal' && e.terminalId === terminalId).at(-1);
    assert.match(done.output, /hi from terminal/);
    assert.equal(done.truncated, false);
    assert.equal(done.exitStatus.exitCode, 0);
    assert.equal(toolUpdate(events, 'term-1').status, 'completed');
  });
});

test('sub-agent: child updates carry _meta.claudeCode.parentToolUseId of the Task call', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const { events } = await defaultTurn(acp, feed);
    const task = updatesOf(events, 'tool_call').find((u) => u.toolCallId === 'task-1');
    assert.equal(task._meta.claudeCode.toolName, 'Task');
    const children = events.filter((e) => e.kind === 'update' && e.update._meta?.claudeCode?.parentToolUseId === 'task-1');
    // A held tail can split one chunk in two; the stream's kinds and order are what matter.
    assert.deepEqual([...new Set(children.map((e) => e.update.sessionUpdate))], ['agent_message_chunk', 'tool_call']);
    assert.equal(toolUpdate(events, 'task-1').status, 'completed');
  });
});

test('missing binary: not installed is a 409 with the install line; a vanished binary is a 502, no crash', TIMEOUT, async () => {
  const missing = { ...FAKE_ENTRY, id: 'gone', installed: false, command: ['no-such-acp-agent'], install: 'npm i -g no-such-acp-agent' };
  const vanished = { ...FAKE_ENTRY, id: 'vanished', command: [path.join(os.tmpdir(), 'no-such-dir', 'no-such-acp-agent')] };
  await withSessions(async ({ acp }) => {
    await assert.rejects(acp.start('gone'), { statusCode: 409, install: 'npm i -g no-such-acp-agent' });
    await assert.rejects(acp.start('vanished'), { statusCode: 502 });
    await assert.rejects(acp.start('nobody'), { statusCode: 400 });
    assert.equal(acp.list().length, 1);
    assert.equal(acp.list()[0].state, 'error');
  }, { catalog: () => [missing, vanished] });

  const catalog = loadCatalog({ env: { PATH: '' } });
  const claude = catalog.find((agent) => agent.id === 'claude');
  assert.deepEqual(claude.command, ['claude-agent-acp']);
  assert.equal(claude.installed, false);
  assert.match(claude.install, /claude-agent-acp/);
});

test('redaction: no event carries the raw token', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const { snap } = await defaultTurn(acp, feed);
    const json = JSON.stringify(feed.events) + JSON.stringify(acp.get(snap.id));
    assert.doesNotMatch(json, /ghp_[A-Za-z0-9]{20,}/);
    assert.ok(json.includes(REDACTED));
  });
});

test('redaction: a key cut by the 60-char session title never reaches list() or the snapshot', TIMEOUT, async () => {
  const token = 'ghp_' + 'A1b2C3d4E5'.repeat(4); // built at runtime: no secret-shaped literal in the repo
  await withSessions(async ({ acp }) => {
    const snap = await acp.start('fake');
    // The token starts near char 45, so a slice-then-redact title would keep a bare `ghp_` prefix.
    await acp.prompt(snap.id, `escape ${'x'.repeat(30)} ${token} trailing words`);
    const title = acp.list().find((s) => s.id === snap.id).title;
    assert.doesNotMatch(title, /ghp_/);
    assert.equal(acp.get(snap.id).title, title);
  });
});

test('redaction: a key and a private key streamed across several chunks never show once the UI joins them', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    assert.equal(await acp.prompt(snap.id, 'split-key'), 'end_turn');
    for (const text of [said(feed.events), said(acp.get(snap.id).events)]) {
      assert.doesNotMatch(text, /ghp_|MIIEv|PRIVATE KEY/);
      assert.equal(text, `key ${REDACTED} then ${REDACTED} done.`);
    }
    assert.ok(updatesOf(feed.events, 'agent_message_chunk').length >= 3, 'still streams in pieces');
  });
});

test('redaction: a key-like run longer than 200 characters is held and redacted whole', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    assert.equal(await acp.prompt(snap.id, 'long-run-key'), 'end_turn');
    assert.equal(said(feed.events), `a ${REDACTED} and ${REDACTED}-${'b'.repeat(180)} done.`);
  });
});

test('redaction: another sub-agent\'s tool call and a permission answer between two pieces of a key release neither', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    const turn = acp.prompt(snap.id, 'interleave');
    const { card } = await feed.waitFor(openCard);
    acp.answer(snap.id, card.id, 'allow_once'); // room-side event while B's key is held
    assert.equal(await turn, 'end_turn');
    const ofB = (events) => updatesOf(events, 'agent_message_chunk')
      .filter((u) => u._meta?.claudeCode?.parentToolUseId === 'task-B').map((u) => u.content.text).join('');
    for (const events of [feed.events, acp.get(snap.id).events]) {
      assert.equal(ofB(events), `B says ${REDACTED} done.`);
      assert.doesNotMatch(JSON.stringify(events), /ghp_0123456789|klmnopqrstuvwxyz/);
    }
  });
});

test('redaction: a run past the hold cap still holds its last 200 chars, so a key there is redacted whole', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    assert.equal(await acp.prompt(snap.id, 'cap-run'), 'end_turn');
    assert.equal(said(feed.events), `x ${'a'.repeat(16_100)}-${REDACTED} done.`);
  });
});

test('redaction: a terminal exiting between two pieces of a key does not release the first piece', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    assert.equal(await acp.prompt(snap.id, 'key-across-terminal'), 'end_turn');
    assert.ok(feed.events.some((e) => e.kind === 'terminal' && e.exitStatus), 'the terminal event came in between');
    assert.equal(said(feed.events), `key ${REDACTED} done.`);
  });
});

test('a held thought tail goes out before the reply that follows it', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    assert.equal(await acp.prompt(snap.id, 'thought-then-reply'), 'end_turn');
    const kinds = feed.events.filter((e) => e.kind === 'update').map((e) => e.update.sessionUpdate)
      .filter((k) => k.endsWith('_chunk'));
    assert.equal(kinds.lastIndexOf('agent_thought_chunk') < kinds.indexOf('agent_message_chunk'), true, kinds.join(','));
    const thought = updatesOf(feed.events, 'agent_thought_chunk').map((u) => u.content.text).join('');
    assert.equal(thought, 'Check notes.txt');
  });
});

test('a held word still shows when the agent pauses', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    const hang = acp.prompt(snap.id, 'please hang');
    await feed.waitFor((e) => e.kind === 'update' && e.update.content?.text === 'cancel', 3000); // the tail of 'waiting for cancel'
    acp.cancel(snap.id);
    await hang;
  });
});

test('a 4 MB update line written in 64 KB pieces arrives whole', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    assert.equal(await acp.prompt(snap.id, 'long-line'), 'end_turn');
    const long = updatesOf(feed.events, 'tool_call').find((u) => u.toolCallId === 'long-1');
    assert.equal(long.rawInput.blob.length, 4_000_000);
    assert.equal(said(feed.events), 'after the long line.');
  });
});

test('close kills the agent\'s whole process group, even a child that ignores SIGTERM', TIMEOUT, async () => {
  await withSessions(async ({ acp }) => {
    const snap = await acp.start('fake');
    await acp.prompt(snap.id, 'fork-sleeper');
    const sleeper = Number(await waitForFile(path.join(snap.cwd, 'sleeper.pid')));
    assert.ok(alive(sleeper));
    await acp.close(snap.id);
    for (const end = Date.now() + 3000; alive(sleeper) && Date.now() < end;) await delay(50);
    assert.equal(alive(sleeper), false, 'the sleeper outlived its agent');
  });
});

test('pruned sessions move their scratch folder to the archive instead of deleting it', { timeout: 60000 }, async () => {
  await withSessions(async ({ acp }) => {
    const first = await acp.start('fake');
    fs.writeFileSync(path.join(first.cwd, 'work.txt'), 'keep me');
    await acp.close(first.id);
    for (let i = 0; i < 20; i++) await acp.close((await acp.start('fake')).id);
    await delay(50); // the prune runs in the last agent's exit handler
    assert.throws(() => acp.get(first.id), { statusCode: 404 });
    assert.equal(fs.existsSync(first.cwd), false);
    const archived = path.join(`${path.dirname(first.cwd)}-archive`, path.basename(first.cwd));
    assert.equal(fs.readFileSync(path.join(archived, 'work.txt'), 'utf8'), 'keep me');
  });
});

test('an agent without the configured asking mode starts with a warning the UI can show', TIMEOUT, async () => {
  await withSessions(async ({ acp, feed }) => {
    const snap = await acp.start('fake');
    assert.match(snap.warning, /has no "default" mode/);
    assert.match(feed.events.find(isState('ready')).warning, /may act without asking/);
  }, { catalog: () => [{ ...FAKE_ENTRY, mode: 'default' }] });
});

test('close racing the last start reply keeps the session closed', TIMEOUT, async () => {
  for (const agentExits of [false, true]) {
    let markPending;
    let finishStart;
    const pending = new Promise((resolve) => { markPending = resolve; });
    const spawn = () => ({
      async request(method) {
        if (method === 'initialize') return { protocolVersion: 1 };
        assert.equal(method, 'session/new');
        return new Promise((resolve, reject) => {
          finishStart = () => {
            if (agentExits) reject(new Error('agent exited (SIGTERM)'));
            // A late reply's key-shaped mode must never reach the closed session record.
            else resolve({ sessionId: 'late', modes: { currentModeId: 'ghp_' + 'A'.repeat(36) } });
          };
          markPending();
        });
      },
      async close() {
        finishStart?.();
      },
    });
    await withSessions(async ({ acp, feed }) => {
      const starting = assert.rejects(acp.start('fake'), { statusCode: 409 });
      const { session } = await feed.waitFor(isState('starting'));
      await pending;
      await Promise.all([acp.close(session), starting]);
      assert.equal(acp.get(session).state, 'closed');
      assert.ok(!feed.events.some(isState('ready')) && !feed.events.some(isState('error')));
      assert.doesNotMatch(JSON.stringify(acp.get(session)), /ghp_A{20}/);
    }, { spawn });
  }
});

test('env: agentEnv strips API keys and keeps the rest', () => {
  const env = agentEnv({ ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'b', CODEX_API_KEY: 'c', PATH: '/bin', HOME: '/home/x' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/home/x' });
});

test('sessionRoot: inside a git repo goes to the OS temp dir, else under the data dir', (t) => {
  const root = tmp('acp-root-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const plain = path.join(root, 'plain');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const { existsSync } = fs;
  // Restrict the git lookup to the fixture so a host .git cannot affect either case.
  t.mock.method(fs, 'existsSync', (file) => file.startsWith(root + path.sep) && existsSync(file));
  assert.equal(sessionRoot(path.join(repo, 'data')), path.join(os.tmpdir(), 'agent-room-acp'));
  assert.equal(sessionRoot(plain), path.join(plain, 'acp'));
});

// ---- HTTP -------------------------------------------------------------------------------------

async function startRoom(acp = {}) {
  const dataDir = tmp('acp-room-');
  const server = createServer({ dataDir, acp: { catalog: () => [FAKE_ENTRY], ...acp } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const opened = [];
  const call = async (url, body) => {
    const r = await fetch(base + url, body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json();
    if (url === '/api/acp/sessions' && r.status === 201) opened.push(data.id);
    return { status: r.status, data };
  };
  const stop = async () => {
    for (const id of opened) await call(`/api/acp/sessions/${id}/close`, {}).catch(() => {});
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { port, base, call, stop };
}

async function openEvents(base) {
  const ctrl = new AbortController();
  const feed = collector();
  const res = await fetch(`${base}/api/acp/events`, { signal: ctrl.signal });
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  (async () => {
    const decoder = new TextDecoder();
    let buf = '';
    try {
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        for (let at = buf.indexOf('\n\n'); at >= 0; at = buf.indexOf('\n\n')) {
          const block = buf.slice(0, at);
          buf = buf.slice(at + 2);
          const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
          if (/^event: acp$/m.test(block) && data) feed.push(JSON.parse(data));
        }
      }
    } catch { /* aborted on close */ }
  })();
  return { ...feed, close: () => ctrl.abort() };
}

function rawPost(port, pathname, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end('{}');
  });
}

// Start, prompt, read SSE until the permission card, answer it over POST, read SSE until idle.
async function httpFlow(room) {
  const sse = await openEvents(room.base);
  try {
    const started = await room.call('/api/acp/sessions', { agent: 'fake' });
    assert.equal(started.status, 201);
    assert.equal(started.data.state, 'ready');
    const id = started.data.id;
    const prompted = await room.call(`/api/acp/sessions/${id}/prompt`, { text: 'please edit notes.txt' });
    assert.deepEqual(prompted, { status: 202, data: { ok: true } });
    const { card } = await sse.waitFor((e) => e.session === id && openCard(e));
    assert.equal(card.banner, ACP_BANNER);
    const answered = await room.call(`/api/acp/sessions/${id}/permissions/${card.id}`, { optionId: 'allow_once' });
    assert.equal(answered.status, 200);
    assert.equal(answered.data.status, 'answered');
    const again = await room.call(`/api/acp/sessions/${id}/permissions/${card.id}`, { optionId: 'allow_once' });
    assert.equal(again.status, 409);
    const idle = await sse.waitFor((e) => e.session === id && isState('idle')(e));
    assert.equal(idle.stopReason, 'end_turn');
    const snap = await room.call(`/api/acp/sessions/${id}`);
    assert.equal(snap.status, 200);
    assert.equal(snap.data.state, 'idle');
    assert.ok(snap.data.events.some((e) => e.kind === 'user' && e.text === 'please edit notes.txt'));
    assert.ok(snap.data.events.some((e) => e.kind === 'terminal'));
    assert.equal(fs.readFileSync(path.join(snap.data.cwd, 'notes.txt'), 'utf8'), 'hello from Agent Room');
    const listed = await room.call('/api/acp/sessions');
    assert.deepEqual(listed.data.map((s) => [s.id, s.state, s.openPermissions]), [[id, 'idle', 0]]);
    const closed = await room.call(`/api/acp/sessions/${id}/close`, {});
    assert.equal(closed.status, 200);
    assert.equal(closed.data.state, 'closed');
    return id;
  } finally {
    sse.close();
  }
}

test('stopping the room ends its coding agents, even a room built without the Hub transports', TIMEOUT, async () => {
  const dataDir = tmp('acp-room-close-');
  // A passed-in registry means no Hub transport; shutdown must still reach the ACP sessions.
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }), acp: { catalog: () => [FAKE_ENTRY] } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/acp/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent: 'fake' }),
    });
    const { cwd } = await r.json();
    const pid = Number(await waitForFile(path.join(cwd, 'agent.pid')));
    assert.ok(alive(pid));
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    for (const end = Date.now() + 3000; alive(pid) && Date.now() < end;) await delay(50);
    assert.equal(alive(pid), false, 'the agent outlived the room');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('HTTP: agents list, 415 without JSON, 403 for a foreign Host, full session flow over SSE', TIMEOUT, async () => {
  const room = await startRoom();
  try {
    assert.deepEqual(await room.call('/api/acp/features'), { status: 200, data: { lanes: false } });
    const agents = await room.call('/api/acp/agents');
    assert.equal(agents.status, 200);
    assert.deepEqual(agents.data, [{ id: 'fake', name: 'Fake', command: FAKE_ENTRY.command, installed: true, install: '', note: '' }]);

    const plain = await fetch(`${room.base}/api/acp/sessions`, {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ agent: 'fake' }),
    });
    assert.equal(plain.status, 415);
    await plain.body?.cancel();
    assert.equal(await rawPost(room.port, '/api/acp/sessions', { host: 'evil.example', 'content-type': 'application/json' }), 403);
    assert.equal(await rawPost(room.port, '/api/acp/sessions', { host: 'evil.example' }), 403);
    assert.deepEqual((await room.call('/api/acp/sessions')).data, [], 'refused requests start nothing');

    const unknown = await room.call('/api/acp/sessions/nope');
    assert.equal(unknown.status, 404);
    await httpFlow(room);
  } finally {
    await room.stop();
  }
});

test('HTTP: live lanes can run and answer two fake ACP sessions independently', TIMEOUT, async () => {
  const room = await startRoom({ lanesEnabled: true });
  let sse;
  try {
    sse = await openEvents(room.base);
    assert.deepEqual(await room.call('/api/acp/features'), { status: 200, data: { lanes: true } });
    const start = () => room.call('/api/acp/sessions', { agent: 'fake' });
    const [left, right] = await Promise.all([start(), start()]);
    assert.equal(left.status, 201);
    assert.equal(right.status, 201);
    assert.notEqual(left.data.id, right.data.id);
    assert.notEqual(left.data.cwd, right.data.cwd);

    const session = (result) => `/api/acp/sessions/${result.data.id}`;
    const post = (result, action, body) => room.call(`${session(result)}/${action}`, body);
    const event = (result, pred) => sse.waitFor((e) => e.session === result.data.id && pred(e));
    const prompts = await Promise.all([left, right].map((result) => post(result, 'prompt', { text: 'edit notes.txt' })));
    assert.deepEqual(prompts.map((r) => r.status), [202, 202]);
    const [leftAsk, rightAsk] = await Promise.all([event(left, openCard), event(right, openCard)]);
    assert.equal(leftAsk.card.id, rightAsk.card.id, 'card IDs are scoped to a session');
    const list = async () => new Map((await room.call('/api/acp/sessions')).data.map((s) => [s.id, s]));
    const waiting = await list();
    for (const r of [left, right]) {
      assert.equal(waiting.get(r.data.id).state, 'working');
      assert.equal(waiting.get(r.data.id).openPermissions, 1);
    }

    assert.equal((await post(left, `permissions/${leftAsk.card.id}`, { optionId: 'allow_once' })).status, 200);
    await event(left, isState('idle'));
    assert.equal((await list()).get(right.data.id).openPermissions, 1);
    assert.equal((await post(right, `permissions/${rightAsk.card.id}`, { optionId: 'reject_once' })).status, 200);
    await event(right, isState('idle'));
    assert.equal(fs.readFileSync(path.join(left.data.cwd, 'notes.txt'), 'utf8'), 'hello from Agent Room');
    assert.equal(fs.readFileSync(path.join(right.data.cwd, 'notes.txt'), 'utf8'), 'hello from the room');
  } finally {
    sse?.close();
    await room.stop();
  }
});

test('HTTP: a full ACP session never sends anything but GET out of the room, and nothing to the Board or Deck', TIMEOUT, async () => {
  const real = globalThis.fetch;
  const outside = [];
  const room = await startRoom();
  globalThis.fetch = (url, opts = {}) => {
    if (!String(url).startsWith(room.base)) outside.push({ url: String(url), method: (opts.method ?? 'GET').toUpperCase() });
    return real(url, opts);
  };
  // The test client uses fetch, so any node:http/https client call here leaves the room.
  const clients = [http, https].flatMap((mod) => ['request', 'get'].map((name) => [mod, name, mod[name]]));
  for (const [mod, name, fn] of clients) {
    mod[name] = (...args) => {
      const opts = args.find((arg) => arg && typeof arg === 'object' && !(arg instanceof URL)) ?? {};
      outside.push({ url: String(args[0]?.href ?? args[0]?.host ?? args[0]), method: name === 'get' ? 'GET' : (opts.method ?? 'GET').toUpperCase() });
      return fn.apply(mod, args);
    };
  }
  syncBuiltinESMExports();
  try {
    await room.call('/api/acp/agents');
    await httpFlow(room);
  } finally {
    globalThis.fetch = real;
    for (const [mod, name, fn] of clients) mod[name] = fn;
    syncBuiltinESMExports();
    await room.stop();
  }
  assert.ok(outside.every((req) => req.method === 'GET'), 'only GET may leave the room');
  assert.deepEqual(outside, [], 'an ACP session never calls the Board or the Deck');
});
