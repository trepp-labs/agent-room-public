import fs from 'node:fs';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

// hub-ask signs every field except `sig` as compact UTF-8 JSON with sorted keys.
// Posted form is one ```hub-msg fence. See packages/hub-ask in trepp-labs/hub.

export const HUB_FIELDS = Object.freeze(['body', 'from', 'kind', 'sent', 'seq', 'sig', 'thread', 'to', 'v']);
const CONTENT = new Set(['ask', 'reply', 'note']);

export function canonical(value) {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = sortKeys(value[key]);
    return sorted;
  }
  return value;
}

export function signHubMsg(message, privateKey) {
  const bytes = Buffer.from(canonical(message), 'utf8');
  const sig = sign(null, bytes, privateKey).toString('base64');
  const signed = { ...message, sig };
  const json = canonical(signed);
  return { signed, json, fence: `\`\`\`hub-msg\n${json}\n\`\`\`` };
}

export function rawPublicKey(key) {
  return Buffer.from(key.export({ format: 'jwk' }).x, 'base64url');
}

export function keyFromRaw(rawB64) {
  if (typeof rawB64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(rawB64)) {
    throw new Error('invalid public key');
  }
  const raw = Buffer.from(rawB64, 'base64');
  if (raw.length !== 32 || raw.toString('base64') !== rawB64) throw new Error('invalid public key');
  return createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') },
    format: 'jwk',
  });
}

export function loadSigningKey(filePath) {
  if (!filePath) throw new Error('signing key is not configured');
  let mode;
  let pem;
  try {
    mode = fs.statSync(filePath).mode;
    pem = fs.readFileSync(filePath);
  } catch {
    throw new Error('signing key is not readable');
  }
  if ((mode & 0o077) !== 0) throw new Error('signing key must be private to its account');
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('signing key must be Ed25519');
    return key;
  } catch (error) {
    if (error.message === 'signing key must be Ed25519') throw error;
    throw new Error('signing key must be Ed25519');
  }
}

export function loadRegistry(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    throw new Error('hub-ask public key registry is not readable');
  }
  let parsed;
  try {
    assertUniqueJson(text);
    parsed = JSON.parse(text);
  } catch {
    throw new Error('key registry must map seats to public keys');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('key registry must map seats to public keys');
  }
  const keys = {};
  const seen = new Set();
  for (const [seat, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') throw new Error('key registry must map seats to public keys');
    keys[seat] = keyFromRaw(value);
    seen.add(value);
  }
  if (seen.size !== Object.keys(keys).length) throw new Error('each seat must have a unique public key');
  return keys;
}

export function registryFromRaw(map) {
  const keys = {};
  for (const [seat, value] of Object.entries(map)) keys[seat] = keyFromRaw(value);
  return keys;
}

// Reject duplicate keys before JSON.parse drops all but the last one.
export function assertUniqueJson(text) {
  let i = 0;
  const s = String(text);
  const skip = () => {
    while (i < s.length && ' \n\r\t'.includes(s[i])) i += 1;
  };
  const fail = () => {
    throw new Error('invalid message schema');
  };
  const parseString = () => {
    if (s[i] !== '"') fail();
    i += 1;
    let out = '';
    while (i < s.length) {
      const c = s[i];
      if (c === '\\') {
        const e = s[i + 1];
        const simple = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        if (e === 'u') {
          const hex = s.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail();
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 6;
          continue;
        }
        if (!(e in simple)) fail();
        out += simple[e];
        i += 2;
        continue;
      }
      if (c === '"') {
        i += 1;
        return out;
      }
      if (c < ' ') fail();
      out += c;
      i += 1;
    }
    fail();
    return out;
  };
  const parseValue = () => {
    skip();
    const c = s[i];
    if (c === '{') return parseObject();
    if (c === '[') return parseArray();
    if (c === '"') return parseString();
    const token = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(s.slice(i));
    if (!token) fail();
    i += token[0].length;
    return token[0];
  };
  const parseObject = () => {
    i += 1;
    const keys = new Set();
    skip();
    if (s[i] === '}') {
      i += 1;
      return;
    }
    for (;;) {
      skip();
      const key = parseString();
      if (keys.has(key)) throw new Error('duplicate JSON field');
      keys.add(key);
      skip();
      if (s[i] !== ':') fail();
      i += 1;
      parseValue();
      skip();
      if (s[i] === ',') {
        i += 1;
        continue;
      }
      if (s[i] === '}') {
        i += 1;
        return;
      }
      fail();
    }
  };
  const parseArray = () => {
    i += 1;
    skip();
    if (s[i] === ']') {
      i += 1;
      return;
    }
    for (;;) {
      parseValue();
      skip();
      if (s[i] === ',') {
        i += 1;
        continue;
      }
      if (s[i] === ']') {
        i += 1;
        return;
      }
      fail();
    }
  };
  parseValue();
  skip();
  if (i !== s.length) fail();
}

export function parseHubFence(body) {
  const lines = String(body).split(/\r?\n/);
  const openings = lines.filter((line) => /^```hub-msg[ \t]*$/.test(line));
  if (openings.length !== 1) return { error: 'expected one hub-msg block' };
  const start = lines.findIndex((line) => /^```hub-msg[ \t]*$/.test(line));
  const end = lines.findIndex((line, index) => index > start && /^```[ \t]*$/.test(line));
  if (end < 0) return { error: 'expected one hub-msg block' };
  return { jsonText: lines.slice(start + 1, end).join('\n') };
}

function validSent(value) {
  return typeof value === 'string' && value.includes('T') && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) && !Number.isNaN(Date.parse(value));
}

function decodeSig(sig) {
  if (typeof sig !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(sig)) return null;
  const raw = Buffer.from(sig, 'base64');
  if (raw.length !== 64 || raw.toString('base64') !== sig) return null;
  return raw;
}

function classify(kind) {
  switch (kind) {
    case 'ask':
    case 'reply':
    case 'note':
      return 'content';
    case 'claim':
    case 'release':
    case 'ack':
      return 'control';
    default: {
      const unknown = kind;
      void unknown;
      return 'unknown';
    }
  }
}

export function verifyHubMsg(jsonText, publicKeys, { issue, createdAt, updatedAt, lastEditedAt, opener = false } = {}) {
  const fail = (reason) => ({ ok: false, reason });
  try {
    assertUniqueJson(jsonText);
  } catch (error) {
    return fail(error.message === 'duplicate JSON field' ? error.message : 'invalid message schema');
  }
  let message;
  try {
    message = JSON.parse(jsonText);
  } catch {
    return fail('invalid message schema');
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return fail('invalid message schema');
  const keys = Object.keys(message);
  if (keys.length !== HUB_FIELDS.length || HUB_FIELDS.some((field) => !Object.hasOwn(message, field))) {
    return fail('invalid message schema');
  }
  if (message.v !== 1) return fail('invalid message schema');
  for (const name of ['from', 'to', 'sent', 'kind', 'body', 'sig']) {
    if (typeof message[name] !== 'string') return fail('invalid message fields');
  }
  if (!publicKeys[message.from] || !publicKeys[message.to]) return fail('unknown seat');
  if (opener) {
    if (message.thread !== 'new') return fail('wrong thread');
  } else if (typeof message.thread !== 'number' || message.thread !== issue) {
    return fail('wrong thread');
  }
  const kindClass = classify(message.kind);
  if (
    !Number.isInteger(message.seq)
    || message.seq <= 0
    || message.seq >= 2 ** 53
    || kindClass === 'unknown'
    || !validSent(message.sent)
  ) {
    return fail('invalid sequence, kind or sent time');
  }
  const signature = decodeSig(message.sig);
  if (!signature) return fail('bad signature');
  const unsigned = { ...message };
  delete unsigned.sig;
  const ok = verify(null, Buffer.from(canonical(unsigned), 'utf8'), publicKeys[message.from], signature);
  if (!ok) return fail('bad signature');
  if (kindClass === 'control') {
    if (opener || ((message.kind === 'claim' || message.kind === 'release') && message.to !== message.from)) {
      return fail('invalid control message routing');
    }
    if (message.kind !== 'claim' && message.body !== '') return fail('expected an empty control message body');
  } else if (!CONTENT.has(message.kind)) {
    return fail('invalid sequence, kind or sent time');
  }
  if (lastEditedAt || (createdAt && updatedAt && createdAt !== updatedAt)) return fail('edited message');
  return { ok: true, message, class: kindClass };
}
