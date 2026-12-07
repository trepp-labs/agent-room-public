// Standing rules on this machine. The hearth paper is the only thing that can change one.
// A paper changes a rule only when it has stopped and holds a winning line.
// The old text stays as history. Nothing here mentions, posts, wakes, spends, or calls a model.

import { createHash } from 'node:crypto';
import path from 'node:path';
import { readJson, writeAtomic } from '../durable.js';
import { redactSecrets } from '../transports/redact.js';
import { hasGrantKeywords, refuseReason, winningLine } from '../slate/from-fight.js';

const RULE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const DEBATE_VIA = /^debate:[\w-]{1,80}$/;

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export function createStandingRules({ dataDir }) {
  const file = path.join(dataDir, 'standing-rules.json');
  const load = () => readJson(file, { changes: [] });

  // Current text per rule, with every earlier text kept as history, oldest first.
  function read() {
    const rules = {};
    for (const { rule, text, idea, at, via } of load().changes) {
      const prior = Object.hasOwn(rules, rule) ? rules[rule] : undefined;
      rules[rule] = { text, idea, at, history: prior ? [...prior.history, { text: prior.text, idea: prior.idea, at: prior.at }] : [] };
      if (via) rules[rule].via = via;
    }
    return { rules };
  }

  // The only write. A direct line, a chat, a toy slip, or a slate line is not a paper, so fightKind refuses it.
  function changeFromPaper(rule, paper, now = new Date()) {
    if (typeof rule !== 'string' || !RULE_ID.test(rule)) throw fail(400, 'A standing rule needs a short lowercase name.');
    if (typeof paper?.outcome === 'string' && !Array.isArray(paper) &&
        (typeof paper.winning !== 'string' || !paper.winning.trim())) {
      paper = { ...paper, winning: paper.outcome };
    }
    const reason = refuseReason(paper);
    if (reason) throw fail(409, reason);
    const winning = winningLine(paper);
    if (hasGrantKeywords(winning)) {
      throw fail(400, 'A winning line with spend, contact, or share keywords cannot change a standing rule.');
    }
    // A paper's lines are seat text: a secret in them is stored (and compared) redacted. The keyword check above reads
    // the line as written, since the redaction label would itself read as a keyword.
    const text = redactSecrets(winning);
    const idea = typeof paper.idea === 'string' ? redactSecrets(paper.idea.trim()) : '';
    const id = typeof paper.id === 'string' ? paper.id.trim() : '';
    const stoppedAt = typeof paper.stoppedAt === 'string' ? paper.stoppedAt : '';
    // Papers saved by the house have no id, so use their idea and winning line as identity.
    const identity = id ? `id:${id}` : `content:${createHash('sha256').update(JSON.stringify([idea, text])).digest('hex')}`;
    const paperId = stoppedAt ? `stopped:${JSON.stringify([identity, stoppedAt])}` : identity;
    const store = load();
    const used = store.changes.some((change) => change.paperId === paperId ||
      (!stoppedAt && change.paperId === undefined && change.idea === idea && change.text === text));
    if (used) throw fail(409, 'This hearth paper already changed a standing rule.');
    if (store.changes.findLast((change) => change.rule === rule)?.text === text) throw fail(409, 'The rule already reads that.');
    // A debate paper says where it came from. Nothing else is read from that field.
    const via = typeof paper.via === 'string' && DEBATE_VIA.test(paper.via) ? paper.via : undefined;
    const change = { rule, text, idea, at: now.toISOString(), paperId, ...(via && { via }) };
    writeAtomic(file, `${JSON.stringify({ changes: [...store.changes, change] }, null, 2)}\n`);
    return read().rules[rule];
  }

  return { file, read, changeFromPaper };
}
