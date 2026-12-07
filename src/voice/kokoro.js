import { request } from 'node:http';

const defaultURL = 'http://127.0.0.1:18793';
const voice = 'af_heart';
const connectTimeout = 1500;
// A Kokoro that accepts the connection but never answers should hand over to
// browser speech quickly. Later sentences already have audio playing, so they
// get a longer allowance before the stream is cut.
export const firstByteTimeoutMs = 4000;
const laterSentenceTimeoutMs = 15000;
const maxWaveBytes = 16 * 1024 * 1024;
const sentenceSegmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

function endpoint(value) {
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/i.test(value)) {
    throw new Error('Kokoro requires an HTTP loopback origin.');
  }
  return new URL(value);
}

function fetchWave(url, text, signal, answerTimeout) {
  const body = JSON.stringify({ text, voice });
  return new Promise((resolve, reject) => {
    // Headers alone do not count as an answer: the timer runs until audio arrives.
    let answer;
    const req = request({
      hostname: '127.0.0.1', port: url.port, path: '/tts', method: 'POST', agent: false, signal,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, async (res) => {
      try {
        if (res.statusCode !== 200 || res.headers['content-type']?.split(';')[0] !== 'audio/wav') {
          throw new Error('Kokoro did not return WAV audio.');
        }
        const chunks = [];
        let bytes = 0;
        for await (const chunk of res) {
          clearTimeout(answer);
          bytes += chunk.length;
          if (bytes > maxWaveBytes) throw new Error('Kokoro audio is too large.');
          chunks.push(chunk);
        }
        resolve(Buffer.concat(chunks, bytes));
      } catch (error) {
        res.destroy();
        reject(error);
      }
    });
    const timer = setTimeout(() => req.destroy(new Error('Kokoro connection timed out.')), connectTimeout);
    answer = setTimeout(() => req.destroy(new Error('Kokoro did not answer in time.')), answerTimeout);
    req.once('socket', (socket) => socket.once('connect', () => clearTimeout(timer)));
    req.once('close', () => { clearTimeout(timer); clearTimeout(answer); });
    req.once('error', reject);
    req.end(body);
  });
}

function pcm(wave) {
  if (wave.length < 44 || wave.toString('ascii', 0, 4) !== 'RIFF' || wave.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Invalid Kokoro WAV header.');
  }
  let format;
  for (let offset = 12; offset + 8 <= wave.length;) {
    const type = wave.toString('ascii', offset, offset + 4);
    const size = wave.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > wave.length) break;
    if (type === 'fmt ' && size >= 16 && wave.readUInt16LE(start) === 1) {
      format = wave.subarray(start, start + 16);
    }
    if (type === 'data' && size && format) {
      const alignment = format.readUInt16LE(12);
      if (alignment && size % alignment === 0) return { format, data: wave.subarray(start, end) };
    }
    offset = end + (size % 2);
  }
  throw new Error('Kokoro did not return PCM audio.');
}

function streamHeader(format) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(0xffffffff, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  format.copy(header, 20);
  header.write('data', 36);
  header.writeUInt32LE(0xffffffff, 40);
  return header;
}

export async function* speak(text, {
  url: configuredURL = defaultURL, signal = AbortSignal.timeout(20000), firstByteMs = firstByteTimeoutMs,
} = {}) {
  const url = endpoint(configuredURL);
  const readable = Array.from(sentenceSegmenter.segment(text), ({ segment }) => segment.trim())
    .filter((sentence) => /[\p{L}\p{N}]/u.test(sentence));
  const sentences = readable.length ? readable : [text];
  let format;
  for (const sentence of sentences) {
    const wave = await fetchWave(url, sentence, signal, format ? laterSentenceTimeoutMs : firstByteMs);
    const part = pcm(wave);
    if (sentences.length === 1) {
      yield wave;
      return;
    }
    if (!format) {
      format = part.format;
      yield Buffer.concat([streamHeader(format), part.data]);
    } else {
      if (!format.equals(part.format)) throw new Error('Kokoro changed the audio format between sentences.');
      yield part.data;
    }
  }
}
