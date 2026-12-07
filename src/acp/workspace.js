import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

const INVALID_PARAMS = -32602;
const INTERNAL = -32603;
const NOT_FOUND = -32002; // ACP "Resource not found"
const { O_RDONLY, O_WRONLY, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
const DRAIN_MS = 1500;

function rpcError(rpcCode, message) {
  return Object.assign(new Error(message), { rpcCode });
}

function fsError(err) {
  return rpcError(err.code === 'ENOENT' ? NOT_FOUND : INTERNAL, err.message);
}

function optionalInt(value, name, min) {
  if (value == null) return null;
  if (!Number.isInteger(value) || value < min) throw rpcError(INVALID_PARAMS, `${name} must be an integer >= ${min}`);
  return value;
}

// Drop bytes from the front, then skip UTF-8 continuation bytes so the kept text starts on a character.
function keepTail(text, limit) {
  const buf = Buffer.from(text);
  let start = buf.length - limit;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString();
}

export function createWorkspace(root, {
  onTerminal = () => {},
  env = process.env,
  maxReadBytes = 2_000_000,
  defaultOutputLimit = 1_000_000,
  terminalTimeoutMs = 600_000,
} = {}) {
  // native realpath also canonicalises case on case-insensitive volumes
  const realRoot = fs.realpathSync.native(root);
  const terminals = new Map();

  function resolve(p) {
    if (typeof p !== 'string' || !p || p.includes('\0')) throw rpcError(INVALID_PARAMS, 'path must be a non-empty string');
    const abs = path.resolve(realRoot, p);
    let cur = abs;
    const tail = [];
    let real;
    for (;;) {
      try {
        real = fs.realpathSync.native(cur);
        break;
      } catch (err) {
        if (err.code !== 'ENOENT') throw rpcError(INVALID_PARAMS, `cannot resolve path: ${err.code}`);
        // lstat succeeding here means a dangling symlink, whose target we cannot confine
        if (fs.lstatSync(cur, { throwIfNoEntry: false })) throw rpcError(INVALID_PARAMS, `path is a dangling symlink: ${p}`);
        tail.unshift(path.basename(cur));
        cur = path.dirname(cur);
      }
    }
    const target = path.join(real, ...tail);
    if (target !== realRoot && !target.startsWith(realRoot + path.sep)) throw rpcError(INVALID_PARAMS, `path is outside the workspace: ${p}`);
    return target;
  }

  async function readTextFile({ path: p, line, limit } = {}) {
    const file = resolve(p);
    const from = optionalInt(line, 'line', 1);
    const count = optionalInt(limit, 'limit', 0);
    let text;
    let handle;
    try {
      // O_NONBLOCK: opening a FIFO would otherwise park a libuv thread forever
      handle = await fsp.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      const stat = await handle.stat();
      if (!stat.isFile()) throw rpcError(INTERNAL, `not a regular file: ${p}`);
      if (stat.size > maxReadBytes) throw rpcError(INTERNAL, `file is ${stat.size} bytes, over the ${maxReadBytes} byte read limit`);
      text = await handle.readFile('utf8');
    } catch (err) {
      throw err.rpcCode ? err : fsError(err);
    } finally {
      await handle?.close();
    }
    if (from == null && count == null) return { content: text };
    const start = (from ?? 1) - 1;
    const lines = text.split('\n');
    return { content: lines.slice(start, count == null ? undefined : start + count).join('\n') };
  }

  async function writeTextFile({ path: p, content } = {}) {
    if (typeof content !== 'string') throw rpcError(INVALID_PARAMS, 'content must be a string');
    let handle;
    try {
      await fsp.mkdir(path.dirname(resolve(p)), { recursive: true });
      // resolve again after mkdir; O_NOFOLLOW refuses a symlink swapped in at the last component,
      // O_NONBLOCK keeps a FIFO from parking a libuv thread, and truncation waits for the isFile check
      handle = await fsp.open(resolve(p), O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK);
      if (!(await handle.stat()).isFile()) throw rpcError(INTERNAL, `not a regular file: ${p}`);
      await handle.truncate(0);
      await handle.writeFile(content);
    } catch (err) {
      throw err.rpcCode ? err : fsError(err);
    } finally {
      await handle?.close();
    }
    return null;
  }

  function get(terminalId) {
    const term = terminals.get(terminalId);
    if (!term) throw rpcError(INVALID_PARAMS, `unknown terminalId: ${terminalId}`);
    return term;
  }

  function snapshot(term) {
    return { output: term.output, truncated: term.truncated, exitStatus: term.exitStatus };
  }

  function emit(term) {
    try { onTerminal(term.id, snapshot(term)); } catch { /* a listener bug must not kill the room */ }
  }

  function stop(term) {
    const { child } = term;
    // once the leader is reaped its pgid may be reused, so never signal the group after exit
    if (term.exitStatus || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
    // negative pid signals the whole process group, so grandchildren die too
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }

  function createTerminal({ command, args = [], env: extra = [], cwd, outputByteLimit } = {}) {
    if (typeof command !== 'string' || !command) throw rpcError(INVALID_PARAMS, 'command must be a non-empty string');
    if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) throw rpcError(INVALID_PARAMS, 'args must be an array of strings');
    if (!Array.isArray(extra) || extra.some((v) => typeof v?.name !== 'string' || !v.name || typeof v.value !== 'string')) {
      throw rpcError(INVALID_PARAMS, 'env must be an array of { name, value } strings');
    }
    // the agent may lower the room's cap, never raise it
    const limit = Math.min(optionalInt(outputByteLimit, 'outputByteLimit', 0) ?? defaultOutputLimit, defaultOutputLimit);
    const dir = cwd == null ? realRoot : resolve(cwd);
    const childEnv = { ...env };
    for (const { name, value } of extra) childEnv[name] = value;

    let child;
    try {
      child = spawn(command, args, { cwd: dir, env: childEnv, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      throw rpcError(INVALID_PARAMS, err.message);
    }
    let settle;
    const term = {
      id: `term_${randomUUID()}`, child, output: '', bytes: 0, truncated: false, exitStatus: null,
      exited: new Promise((r) => { settle = r; }),
    };
    terminals.set(term.id, term);

    const append = (text) => {
      if (!text) return;
      term.output += text;
      // a running count keeps this linear; re-measuring the whole buffer per chunk is quadratic
      term.bytes += Buffer.byteLength(text);
      if (term.bytes > limit) {
        term.output = keepTail(term.output, limit);
        term.bytes = Buffer.byteLength(term.output);
        term.truncated = true;
      }
      emit(term);
    };
    const finish = (exitCode, signal) => {
      if (term.exitStatus) return;
      clearTimeout(timer);
      clearTimeout(drain);
      append(outDecoder.end() + errDecoder.end());
      term.exitStatus = { exitCode, signal };
      emit(term);
      settle(term.exitStatus);
    };

    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    child.stdout.on('data', (chunk) => append(outDecoder.write(chunk)));
    child.stderr.on('data', (chunk) => append(errDecoder.write(chunk)));
    child.on('error', (err) => {
      append(`${err.message}\n`);
      if (!child.pid) finish(null, null);
    });
    let drain;
    // stragglers that kept the pipes open would stop 'close' from ever firing
    child.on('exit', (code, signal) => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
      // shortcut: a process that calls setsid escapes the group kill; a sandbox is needed to catch it
      drain = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal);
      }, DRAIN_MS);
      drain.unref();
    });
    child.on('close', (code, signal) => finish(code, signal));
    const timer = setTimeout(() => {
      append(`\n[terminal killed after ${terminalTimeoutMs} ms]\n`);
      stop(term);
    }, terminalTimeoutMs);
    timer.unref();
    return { terminalId: term.id };
  }

  function terminalOutput({ terminalId } = {}) {
    const { output, truncated, exitStatus } = snapshot(get(terminalId));
    return exitStatus ? { output, truncated, exitStatus } : { output, truncated };
  }

  async function waitForTerminalExit({ terminalId } = {}) {
    return { ...(await get(terminalId).exited) };
  }

  function killTerminal({ terminalId } = {}) {
    stop(get(terminalId));
    return null;
  }

  function releaseTerminal({ terminalId } = {}) {
    stop(get(terminalId));
    terminals.delete(terminalId);
    return null;
  }

  // Resolves once every terminal has exited; terminals stay readable until released.
  async function closeAll() {
    for (const term of terminals.values()) stop(term);
    await Promise.all([...terminals.values()].map((term) => term.exited));
  }

  return { resolve, readTextFile, writeTextFile, createTerminal, terminalOutput, waitForTerminalExit, killTerminal, releaseTerminal, closeAll };
}
