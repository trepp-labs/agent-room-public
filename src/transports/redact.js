// Same shapes the bridge refuses to store or forward. The match text is never logged.
// A token starts where no letter or digit sits before it, so "_" counts as a boundary (x_ghp_... still matches).
const START = '(?<![A-Za-z0-9])';
const KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/;
// Shapes that do not depend on a token prefix.
const SHAPES = [
  /\b[Aa]uthorization:\s*[Bb]earer\s+[A-Za-z0-9._~+\/=-]+/,
  /\bhttps?:\/\/[^\/\s:@]+:[^\/\s@]+@/,
  // A token, key or secret value has 8+ characters, so SORT_KEY=name or PRIMARY_KEY=id stay as written.
  // A password is a secret at any length (DB_PASSWORD=hunter2).
  /\b[A-Za-z0-9_]*(?:_TOKEN|_KEY|_SECRET)=[^\s'"]{8,}/,
  /\b[A-Za-z0-9_]*PASSWORD=[^\s'"]+/,
];
const join = (parts) => new RegExp(parts.map((part) => typeof part === 'string' ? part : part.source).join('|'), 'g');

const SECRET = join([
  KEY_BLOCK,
  `${START}github_pat_[A-Za-z0-9_]{20,}`,
  `${START}gh[pousr]_[A-Za-z0-9]{20,}`,
  `${START}xox[baprs]-[A-Za-z0-9-]{10,}`,
  `${START}xapp-[A-Za-z0-9-]{10,}`,
  `${START}sk-ant-[A-Za-z0-9_-]{20,}`,
  `${START}sk-[A-Za-z0-9]{20,}`,
  `${START}xai-[A-Za-z0-9]{20,}`,
  `${START}AKIA[0-9A-Z]{16}\\b`,
  `${START}eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}`,
  ...SHAPES,
]);

// After speakable() strips markdown, a missing "_" or a joined word can hide the same token from SECRET,
// so this pass has no start anchor and the "_" after a prefix is optional.
const SECRET_AFTER_STRIP = join([
  KEY_BLOCK,
  /github_?pat_?[A-Za-z0-9_]{20,}/,
  /ghp_?[A-Za-z0-9]{20,}/,
  /gh[ousr]_[A-Za-z0-9]{20,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /xapp-[A-Za-z0-9-]{10,}/,
  /sk-ant-[A-Za-z0-9_-]{20,}/,
  /sk-[A-Za-z0-9]{20,}/,
  /xai-[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  ...SHAPES,
]);

const LABEL = '[redacted: possible secret]';

function apply(pattern, text) {
  pattern.lastIndex = 0;
  return String(text).replace(pattern, LABEL);
}

export function redactSecrets(text) {
  return apply(SECRET, text);
}

export function redactSecretsAfterStrip(text) {
  return apply(SECRET_AFTER_STRIP, text);
}

export function hasSecret(text) {
  SECRET.lastIndex = 0;
  return SECRET.test(String(text));
}

// Streams text out as it grows without ever showing what redactSecrets would hide in the whole text.
// Text goes out only up to whitespace (a token secret has no whitespace), never from an unclosed
// private-key block on, and never through the middle of a SECRET match, so later text cannot turn
// what was already shown into a match.
const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const SECRET_SPANS = new RegExp(SECRET.source, 'g');
// The one secret shape with whitespace inside it: "Authorization: Bearer <token>". Until the token
// has arrived, the header alone matches nothing, so hold it back from "Authorization" on; once the
// token is there, the whole span matches SECRET_SPANS and stays held as one.
const OPEN_BEARER = /\b[Aa]uthorization:\s*(?:[Bb](?:e(?:a(?:r(?:e(?:r)?)?)?)?)?\s*)?$/;

function wordStart(text, at) {
  let cut = at;
  while (cut > 0 && !/\s/.test(text[cut - 1])) cut -= 1;
  return cut;
}

function safeCut(text) {
  let cut = wordStart(text, text.length);
  let after = 0;
  for (const match of text.matchAll(PEM_END)) after = match.index + 1;
  const open = text.indexOf('-----BEGIN', after);
  if (open >= 0) cut = Math.min(cut, wordStart(text, open));
  const bearer = OPEN_BEARER.exec(text);
  if (bearer) cut = Math.min(cut, wordStart(text, bearer.index));
  const spans = [...text.matchAll(SECRET_SPANS)];
  for (let moved = true; moved && cut > 0;) {
    moved = false;
    for (const match of spans) {
      if (match.index < cut && cut < match.index + match[0].length) {
        cut = wordStart(text, match.index);
        moved = true;
      }
    }
  }
  return cut;
}

export function createRedactingStream() {
  let held = '';
  function take(final) {
    const cut = final ? held.length : safeCut(held);
    if (cut <= 0) return '';
    const out = redactSecrets(held.slice(0, cut));
    held = held.slice(cut);
    return out;
  }
  return {
    push(text) {
      held += text;
      return take(false);
    },
    end: () => take(true),
  };
}
