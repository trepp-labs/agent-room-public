import fs from 'node:fs';
import path from 'node:path';

export { writeAtomic } from './hot/path.js';

// The same atomic swap for the stores that keep the fixed "<file>.tmp" name (chats.json, house.json), still
// owner-only: the temp file is created 0600, chmod covers one a crash left behind, and the rename keeps the mode.
export function writeAtomicTmp(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

export function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error('store is unreadable');
  }
}
