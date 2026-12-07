import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { constants, createReadStream, readFileSync } from 'node:fs';
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '../agents/yaml.js';
import { speak } from '../voice/kokoro.js';

const host = '127.0.0.1';
const spokenVoice = 'af_heart';
const desktopReader = path.join(homedir(), '.local', 'bin', 'read-aloud');
const speechDeadlineMs = 20000;
const audioLimit = 2 * 1024 * 1024;
const recordingSeconds = 30;
const audioFormats = new Map([
  ['audio/webm', 'webm'],
  ['audio/ogg', 'ogg'],
  ['audio/mp4', 'mov'],
  ['audio/wav', 'wav'],
]);
const voices = parseYaml(readFileSync(new URL('../../config/voices.yaml', import.meta.url), 'utf8'));
const modelName = 'ggml-base.en.bin';
const baseEnSha256 = 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002';
const installedModelPaths = [
  fileURLToPath(new URL(`../../models/${modelName}`, import.meta.url)),
  path.join(homedir(), 'Library', 'Caches', 'agent-room', modelName),
  path.join(homedir(), '.cache', 'agent-room', modelName),
  `/opt/homebrew/share/whisper.cpp/${modelName}`,
  `/opt/homebrew/opt/whisper-cpp/share/whisper.cpp/${modelName}`,
];

const namedSeats = new Set(['architect', 'scout', 'steward', 'eggbot']);

export function resolveVoice(agent, map = voices) {
  return Object.hasOwn(map, agent) && agent !== 'default' ? map[agent] : map.default;
}

function voiceFor(agent) {
  return namedSeats.has(agent) ? resolveVoice(agent) : spokenVoice;
}

function fault(statusCode, message, fallback = false) {
  return Object.assign(new Error(message), { statusCode, fallback });
}

function reply(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function firstAccessible(paths, mode) {
  for (const candidate of paths) {
    try {
      await access(candidate, mode);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch { /* check the next local location */ }
  }
  return null;
}

function executable(name, env) {
  const dirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return firstAccessible(
    name.includes('/') ? [path.resolve(name)] : [...dirs, '/opt/homebrew/bin'].map((dir) => path.resolve(dir, name)),
    constants.X_OK,
  );
}

async function modelMatches(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === baseEnSha256;
}

function readBody(req, limit, timeoutMs, signal) {
  if (Number(req.headers['content-length']) > limit) throw fault(413, 'Voice upload is too large.');
  if (signal.aborted) throw signal.reason;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => finish(fault(408, 'Voice upload timed out.')), timeoutMs);
    const onAbort = () => finish(signal.reason);
    const onEnd = () => finish();
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) finish(fault(413, 'Voice upload is too large.'));
      else chunks.push(chunk);
    };
    function finish(error) {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      signal.removeEventListener('abort', onAbort);
      if (error) {
        req.pause();
        reject(error);
      } else {
        resolve(Buffer.concat(chunks, size));
      }
    }
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('data', onData);
    req.on('end', onEnd);
  });
}

async function inTemp(root, operation) {
  const dir = await mkdtemp(path.join(root, 'agent-room-voice-'));
  try {
    return await operation(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function isLocal(req) {
  const authority = `${host}:${req.socket.localPort}`;
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  return req.socket.remoteAddress === host && req.headers.host === authority
    && (!origin || origin === `http://${authority}`)
    && (!site || site === 'same-origin' || site === 'none');
}

export function createVoice({
  registry, env = process.env, run = runSpoken, tempRoot = tmpdir(),
  readerBin,
  uploadTimeoutMs = 5000, defaultModelPaths = installedModelPaths,
}) {
  const busy = new Map();
  let verifiedModel;

  async function verifyDefaultModel(file) {
    try {
      const { mtimeMs, size } = await stat(file);
      if (verifiedModel?.file !== file || verifiedModel.mtimeMs !== mtimeMs || verifiedModel.size !== size) {
        verifiedModel = { file, mtimeMs, size, matches: modelMatches(file).catch(() => false) };
      }
      return verifiedModel.matches;
    } catch {
      return false;
    }
  }

  async function speechTools() {
    const [whisper, ffmpeg, model] = await Promise.all([
      executable(env.WHISPER_BIN ?? 'whisper-cli', env),
      executable('ffmpeg', env),
      firstAccessible(env.WHISPER_MODEL ? [path.resolve(env.WHISPER_MODEL)] : defaultModelPaths, constants.R_OK),
    ]);
    if (!whisper || !ffmpeg || !model || (!env.WHISPER_MODEL && !await verifyDefaultModel(model))) return null;
    return { whisper, ffmpeg, model };
  }

  async function transcribe(req, signal) {
    const format = audioFormats.get(req.headers['content-type']?.split(';')[0].toLowerCase());
    if (!format) throw fault(415, 'Unsupported recording format.');
    const tools = await speechTools();
    if (!tools) throw fault(503, 'Local Whisper is unavailable.', true);
    const audio = await readBody(req, audioLimit, uploadTimeoutMs, signal);
    if (!audio.length) throw fault(400, 'Recording is empty.');
    return inTemp(tempRoot, async (dir) => {
      const input = path.join(dir, 'recording');
      const wav = path.join(dir, 'speech.wav');
      const output = path.join(dir, 'transcript');
      await writeFile(input, audio);
      try {
        await run(tools.ffmpeg, [
          '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file',
          '-f', format, '-i', input, '-map', '0:a:0', '-t', String(recordingSeconds),
          '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav,
        ], runOptions(signal, 7000));
      } catch (err) {
        if (err.code === 'ENOENT') throw fault(503, 'Local Whisper is unavailable.', true);
        throw fault(422, 'Could not decode the recording.');
      }
      try {
        await run(tools.whisper, [
          '-m', tools.model, '-f', wav, '-l', 'en', '-t', '2', '-ng', '-nt', '-otxt', '-of', output,
        ], runOptions(signal, 25000));
      } catch (err) {
        if (err.code === 'ENOENT') throw fault(503, 'Local Whisper is unavailable.', true);
        throw fault(422, 'Local Whisper could not transcribe the recording.');
      }
      const text = (await readFile(output + '.txt', 'utf8')).trim();
      return { text: /^\[(?:BLANK_AUDIO|silence)\]$/i.test(text) ? '' : text };
    });
  }

  async function synthesize(req, signal, res, wantsAudio) {
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
      throw fault(415, 'Speech requests require JSON.');
    }
    const raw = await readBody(req, 8192, uploadTimeoutMs, signal);
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { throw fault(400, 'Invalid speech request.'); }
    const { agent, text } = body ?? {};
    if (typeof agent !== 'string' || !registry.get(agent)) throw fault(404, 'Unknown agent.');
    if (typeof text !== 'string' || !text.trim() || text.length > 1000 || text.includes('\0')) {
      throw fault(400, 'Speech requires 1–1000 characters.');
    }
    const clean = text.replace(/\p{Cc}/gu, (character) => /\s/.test(character) ? ' ' : '').trim();
    if (!clean) throw fault(400, 'Speech requires 1–1000 characters.');

    if (!wantsAudio) {
      // An explicit reader keeps the native embedding contract. The desktop shortcut reads the selection.
      if (!readerBin || path.resolve(readerBin) === desktopReader) return;
      const reader = await firstAccessible([readerBin], constants.X_OK);
      if (!reader) return;
      try {
        await run(reader, ['--voice', voiceFor(agent)], { ...runOptions(signal, 120000), input: clean });
      } catch (err) {
        if (err.code !== 'ENOENT') throw fault(422, 'Could not read the line aloud.');
      }
      return;
    }

    const deadline = AbortSignal.any([signal, AbortSignal.timeout(speechDeadlineMs)]);
    try {
      for await (const chunk of speak(clean, { url: env.KOKORO_URL, signal: deadline })) {
        deadline.throwIfAborted();
        if (!res.headersSent) startWave(res);
        if (!res.write(chunk)) await once(res, 'drain', { signal: deadline });
      }
      res.end();
    } catch (error) {
      if (signal.aborted || res.headersSent) throw error;
      throw fault(503, 'Local speech is unavailable.', true);
    }
  }

  async function handle(req, res, { pathname, searchParams }) {
    if (!pathname.startsWith('/api/voice/')) return false;
    if (!isLocal(req)) {
      res.setHeader('connection', 'close');
      reply(res, 403, { error: 'Voice requires the room’s 127.0.0.1 origin.' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/voice/status') {
      reply(res, 200, { dictation: await speechTools() ? 'whisper' : 'browser' });
      return true;
    }
    const operation = pathname === '/api/voice/transcribe' ? transcribe
      : pathname === '/api/voice/speak' ? synthesize : null;
    if (!operation || req.method !== 'POST') {
      res.setHeader('connection', 'close');
      reply(res, 404, { error: 'Unknown voice endpoint.' });
      return true;
    }
    if (busy.has(operation)) {
      res.setHeader('connection', 'close');
      reply(res, 429, { error: 'Another voice request is still running.' });
      return true;
    }
    const controller = new AbortController();
    busy.set(operation, controller);
    const release = () => {
      if (busy.get(operation) === controller) busy.delete(operation);
    };
    const disconnect = () => {
      release();
      controller.abort();
    };
    res.once('close', disconnect);
    try {
      if (operation === synthesize) {
        const acceptsWave = req.headers.accept?.split(',').some((entry) => {
          const [type, ...parameters] = entry.toLowerCase().split(';').map((part) => part.trim());
          return type === 'audio/wav' && !parameters.some((part) => /^q=0(?:\.0*)?$/.test(part));
        });
        await synthesize(req, controller.signal, res, acceptsWave || searchParams?.get('audio') === '1');
        if (!res.destroyed && !res.headersSent) {
          res.writeHead(204, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          res.end();
        }
      } else {
        const result = await operation(req, controller.signal);
        if (!res.destroyed) reply(res, 200, result);
      }
    } catch (err) {
      if (!res.destroyed && res.headersSent) res.destroy();
      else if (!res.destroyed) {
        if (!req.readableEnded) res.setHeader('connection', 'close');
        reply(res, err.statusCode ?? 500, {
          error: err.statusCode ? err.message : 'Local voice request failed.',
          ...(err.fallback && operation === synthesize ? { fallback: true, reason: err.message }
            : err.fallback ? { fallback: 'browser' } : {}),
        });
      }
    } finally {
      res.off('close', disconnect);
      release();
    }
    return true;
  }

  return { handle };
}

function startWave(res) {
  res.writeHead(200, {
    'content-type': 'audio/wav',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    vary: 'Accept',
  });
}

function runOptions(signal, timeout) {
  return { signal, timeout, killSignal: 'SIGKILL', maxBuffer: 512 * 1024 };
}

// execFile does not write options.input. The line has to reach the reader's stdin.
function runSpoken(file, args, options = {}) {
  const { input, ...rest } = options;
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, rest, (error, stdout, stderr) => {
      if (error) {
        if (stdout) error.stdout = stdout;
        if (stderr) error.stderr = stderr;
        reject(error);
      } else resolve({ stdout, stderr });
    });
    if (input != null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}
