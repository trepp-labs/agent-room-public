import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export const stateDir = join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'agent-room-events');

export function openQueue(dir = stateDir, leaseMs = 600_000) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, 'queue.sqlite'), { timeout: 5000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, repo TEXT NOT NULL,
      pr INTEGER NOT NULL, head TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
      claimed_by TEXT, claimed_at INTEGER, claim_token TEXT
    );
    CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS poll_heads (
      repo TEXT, pr INTEGER, head TEXT, updated TEXT, backlog INTEGER, PRIMARY KEY (repo, pr, head)
    );
    CREATE TABLE IF NOT EXISTS review_clock (key TEXT PRIMARY KEY, since INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS review_enqueued AFTER INSERT ON jobs WHEN NEW.kind='review'
    BEGIN INSERT INTO review_clock VALUES (NEW.key, unixepoch('subsec') * 1000); END;
  `);
  const sql = (query) => db.prepare(query);
  return {
    close: () => db.close(),
    log(event, key, decision) {
      appendFileSync(join(dir, 'events.jsonl'), JSON.stringify({
        ts: new Date().toISOString(), event, key, decision,
      }) + '\n', { mode: 0o600 });
    },
    enqueue(kind, repo, pr, head) {
      const key = `${kind}:${repo}:${pr}:${head}`;
      const result = sql('INSERT OR IGNORE INTO jobs (key, kind, repo, pr, head) VALUES (?, ?, ?, ?, ?)')
        .run(key, kind, repo, pr, head);
      return result.changes === 1 ? key : null;
    },
    delivered: (id) => !!sql('SELECT 1 FROM deliveries WHERE id=?').get(id),
    deliver(id, handle) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const fresh = sql('INSERT OR IGNORE INTO deliveries VALUES (?)').run(id).changes === 1;
        const keys = fresh ? handle() : [];
        db.exec('COMMIT');
        return { fresh, keys };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    hasVerdict(repo, pr, head) {
      return !!sql("SELECT 1 FROM jobs WHERE kind='gate' AND repo=? AND pr=? AND head=?").get(repo, pr, head);
    },
    beginPoll() {
      return sql("INSERT OR IGNORE INTO deliveries SELECT '#poll-started'").run().changes === 1
        && !sql('SELECT 1 FROM jobs LIMIT 1').get();
    },
    observed: (repo, pr, head) => sql('SELECT updated, backlog FROM poll_heads WHERE repo=? AND pr=? AND head=?').get(repo, pr, head),
    observe(repo, pr, head, updated, backlog) {
      sql(`INSERT INTO poll_heads VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(repo, pr, head) DO UPDATE SET updated=excluded.updated`).run(repo, pr, head, updated, Number(backlog));
    },
    reviewSince: (repo, pr, head) => sql('SELECT since FROM review_clock WHERE key=?').get(`review:${repo}:${pr}:${head}`)?.since,
    claim(worker, now = Date.now()) {
      sql(`UPDATE jobs SET state='queued', claimed_by=NULL, claimed_at=NULL, claim_token=NULL
        WHERE state='claimed' AND claimed_at<=?`).run(now - leaseMs);
      const job = sql("SELECT * FROM jobs WHERE state='queued' ORDER BY id LIMIT 1").get();
      if (!job) return null;
      const token = randomUUID();
      const result = sql(`UPDATE jobs SET state='claimed', claimed_by=?, claimed_at=?, claim_token=?
        WHERE id=? AND state='queued'`).run(worker, now, token, job.id);
      return result.changes === 1
        ? { ...job, state: 'claimed', claimed_by: worker, claimed_at: now, claim_token: token }
        : null;
    },
    finish(id, token, state, now = Date.now()) {
      return sql(`UPDATE jobs SET state=?, claim_token=NULL
        WHERE id=? AND state='claimed' AND claim_token=? AND claimed_at>?`)
        .run(state, id, token, now - leaseMs).changes === 1;
    },
    list: () => sql('SELECT id, key, kind, repo, pr, head, state, claimed_by, claimed_at FROM jobs ORDER BY id').all(),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, first, second] = process.argv.slice(2);
  const queue = openQueue();
  try {
    let result;
    if (command === 'claim' && first) result = queue.claim(first);
    else if (command === 'list') result = queue.list();
    else if (['done', 'fail'].includes(command) && /^\d+$/.test(first) && second) {
      result = queue.finish(Number(first), second, command === 'done' ? 'done' : 'failed');
      if (!result) process.exitCode = 1;
    } else {
      throw new Error('usage: queue.mjs claim WORKER | done ID TOKEN | fail ID TOKEN | list');
    }
    console.log(JSON.stringify(result));
  } finally {
    queue.close();
  }
}
