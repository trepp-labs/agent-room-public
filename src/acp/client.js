import { spawn } from 'node:child_process';

// A small Agent Client Protocol (ACP) client: JSON-RPC 2.0, one JSON object per line, over the agent's stdio.
// Spec: https://agentclientprotocol.com/protocol/overview

const MAX_LINE = 50 * 1024 * 1024; // one message can carry a whole file; past this the agent is broken
const KILL_AFTER_MS = 2_000;

function rpcError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function spawnAcpAgent({
  command, args = [], cwd, env, handlers = {}, onNotification = () => {}, onExit = () => {},
}) {
  // Its own process group, so close reaches the agent's children too (an agent may fork tools that ignore SIGTERM).
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: true });
  const signal = (sig) => {
    // Once the leader is reaped its pid (and group id) can be reused; the exit handler already swept the group.
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try { process.kill(-child.pid, sig); } catch { child.kill(sig); }
  };
  const pending = new Map();
  let nextId = 1;
  let gone = null; // set once the process can no longer answer

  const fail = (err) => {
    gone ??= err;
    for (const { reject } of pending.values()) reject(gone);
    pending.clear();
  };

  const exited = new Promise((resolve) => {
    child.on('error', (err) => {
      fail(err.code === 'ENOENT' ? rpcError('ENOENT', `not installed: ${command}`) : err);
      resolve({ code: null, signal: null, error: err.message });
    });
    child.on('exit', (code, sig) => {
      // Sweep what the agent left in its group; nothing of a dead agent's session should keep running.
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group is already empty */ }
      fail(rpcError('EXITED', `agent exited (${sig ?? code})`));
      resolve({ code, signal: sig });
    });
  });
  exited.then(onExit);

  const write = (message) => {
    if (gone || !child.stdin.writable) return false;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    return true;
  };
  child.stdin.on('error', () => {}); // EPIPE after the agent dies; `exited` reports it

  async function answer(message) {
    const handler = Object.hasOwn(handlers, message.method) ? handlers[message.method] : null;
    if (!handler) {
      write({ id: message.id, error: { code: -32601, message: `method not found: ${message.method}` } });
      return;
    }
    try {
      write({ id: message.id, result: (await handler(message.params ?? {})) ?? null });
    } catch (err) {
      write({ id: message.id, error: { code: err.rpcCode ?? -32603, message: err.message } });
    }
  }

  function receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; } // agents may log junk on stdout; the spec says they should not
    if (!message || typeof message !== 'object') return;
    if (message.method && message.id !== undefined) answer(message);
    else if (message.method) onNotification(message.method, message.params ?? {});
    else if (pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(Object.assign(rpcError(message.error.code, message.error.message), { data: message.error.data }));
      else resolve(message.result);
    }
  }

  // Only the new chunk is searched for '\n'; a long line's pieces are joined once, when it ends.
  let parts = [];
  let size = 0;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    let start = 0;
    let at;
    while ((at = chunk.indexOf('\n', start)) >= 0) {
      parts.push(chunk.slice(start, at));
      const line = parts.join('').trim();
      parts = [];
      size = 0;
      start = at + 1;
      if (!line) continue;
      // A listener bug must never throw out of the stream handler: that would crash the whole room.
      try { receive(line); } catch (err) { console.warn(`acp: dropped a message: ${err.message}`); }
    }
    if (start < chunk.length) {
      parts.push(chunk.slice(start));
      size += chunk.length - start;
      if (size > MAX_LINE) signal('SIGKILL');
    }
  });
  child.stderr.resume(); // agent logs; read and drop so a chatty agent never blocks on a full pipe

  return {
    pid: child.pid,
    exited,
    request(method, params) {
      if (gone) return Promise.reject(gone);
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        write({ id, method, params });
      });
    },
    notify(method, params) {
      write({ method, params });
    },
    async close() {
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        signal('SIGTERM');
        const timer = setTimeout(() => signal('SIGKILL'), KILL_AFTER_MS);
        await exited;
        clearTimeout(timer);
      }
      await exited;
    },
  };
}
