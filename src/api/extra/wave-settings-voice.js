// Settings lane: one line read in a seat's chosen Kokoro voice, through the room's own origin, so
// the page never needs the Kokoro service to allow CORS.
//   POST /api/wave/settings/speak  { agent?, text, voice? }  (JSON, from the room's 127.0.0.1 origin)
//   200 audio/wav: the WAV Kokoro made, in that voice (af_heart when none or not a known Kokoro voice)
//   503 { fallback: true }: Kokoro is not running, refused, sent no WAV, or did not finish in time;
//       the page reads the line with the browser's own voice.
// /api/voice/speak (lane12-voice.js) always asks Kokoro for af_heart, so it cannot carry a seat's
// voice; this route asks Kokoro's POST /tts the same way, with the voice the seat chose.
import { request } from 'node:http';
import { requireSlateLoopback } from '../../slate/http.js';
import { kokoroVoiceFor } from '../../ui/wave/settings/speak.js';

export const SPEAK_PATH = '/api/wave/settings/speak';
const KOKORO = 'http://127.0.0.1:18793';
// The whole answer, body included, inside the page's own 4 s, so a stalled Kokoro hands over in time.
export const KOKORO_DEADLINE_MS = 3500;
const MAX_BODY = 8 * 1024;
// Past MAX_BODY the answer is 413 and the rest is read and dropped, as src/slate/http.js does, so
// the page gets a clean answer instead of a reset; past this the connection is cut.
const DROP_UP_TO = 1024 * 1024;
const MAX_WAV = 16 * 1024 * 1024;

// Same rule as src/voice/kokoro.js: an HTTP loopback origin only (KOKORO_URL may move the port).
function kokoroPort(value = process.env.KOKORO_URL || KOKORO) {
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/i.test(value)) return null;
  try { return new URL(value).port || '80'; } catch { return null; /* a port out of range */ }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const tooLarge = () => reject(Object.assign(new Error('Speech request too large.'), { status: 413 }));
    if (Number(req.headers['content-length']) > MAX_BODY) tooLarge();
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > DROP_UP_TO) req.destroy();
      if (size > MAX_BODY) { tooLarge(); return; }
      chunks.push(chunk);
    });
    req.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.once('error', reject);
  });
}

// One WAV from Kokoro, whole, or an error; the signal ends it at the deadline or when the page leaves.
function askKokoro(port, text, voice, signal) {
  const body = JSON.stringify({ text, voice });
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, path: '/tts', method: 'POST', agent: false, signal,
      headers: { 'content-type': 'application/json', accept: 'audio/wav', 'content-length': Buffer.byteLength(body) },
    }, async (res) => {
      try {
        if (res.statusCode !== 200 || res.headers['content-type']?.split(';')[0].trim() !== 'audio/wav') throw new Error('Kokoro sent no WAV.');
        const chunks = [];
        let bytes = 0;
        for await (const chunk of res) {
          bytes += chunk.length;
          if (bytes > MAX_WAV) throw new Error('Kokoro audio is too large.');
          chunks.push(chunk);
        }
        const wav = Buffer.concat(chunks, bytes);
        if (wav.length <= 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Kokoro sent no WAV.');
        resolve(wav);
      } catch (error) {
        res.destroy();
        reject(error);
      }
    });
    req.once('error', reject);
    req.end(body);
  });
}

export default function waveSettingsVoice({ registry, send }) {
  return {
    name: 'wave-settings-voice',
    match(_req, { pathname }) {
      return pathname === SPEAK_PATH;
    },
    async handle(req, res) {
      try {
        requireSlateLoopback(req);
      } catch (error) {
        return send(res, error.status ?? 403, { error: error.message });
      }
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return send(res, 405, { error: 'POST only' });
      }
      if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return send(res, 415, { error: 'Speech requests require JSON.' });
      let input;
      try {
        input = JSON.parse(await readBody(req));
      } catch (error) {
        return send(res, error.status ?? 400, { error: error.status ? error.message : 'Invalid speech request.' });
      }
      const { agent, text, voice } = input ?? {};
      if (agent !== undefined && (typeof agent !== 'string' || !registry.get(agent))) return send(res, 404, { error: 'Unknown agent.' });
      if (typeof text !== 'string' || !text.trim() || text.length > 1000 || text.includes('\0')) return send(res, 400, { error: 'Speech requires 1–1000 characters.' });
      const clean = text.replace(/\p{Cc}/gu, (character) => (/\s/.test(character) ? ' ' : '')).trim();
      if (!clean) return send(res, 400, { error: 'Speech requires 1–1000 characters.' });
      const chosen = kokoroVoiceFor(voice);
      const port = kokoroPort();
      if (!port) return send(res, 503, { error: 'Kokoro is not configured on a loopback address.', fallback: true });

      // The page leaving (a second click on Test) ends the Kokoro request too.
      const left = new AbortController();
      const leave = () => left.abort();
      res.once('close', leave);
      try {
        const wav = await askKokoro(port, clean, chosen, AbortSignal.any([left.signal, AbortSignal.timeout(KOKORO_DEADLINE_MS)]));
        if (res.destroyed) return undefined;
        res.writeHead(200, {
          'content-type': 'audio/wav', 'content-length': wav.length,
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-kokoro-voice': chosen,
        });
        return res.end(wav);
      } catch {
        if (res.destroyed) return undefined;
        return send(res, 503, { error: 'Kokoro did not answer.', fallback: true, voice: chosen });
      } finally {
        res.off('close', leave);
      }
    },
  };
}
