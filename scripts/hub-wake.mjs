#!/usr/bin/env node
// Push wake for hub-ask #565 (see docs/transports.md, "Push wake").
//   node scripts/hub-wake.mjs --init   make the mode-0600 token in DATA_DIR/transports (prints the path, never the token)
//   node scripts/hub-wake.mjs          send one wake to the room on this machine (PORT, default 4310)
// The wake carries nothing but "look now"; the room re-reads and verifies #565 itself.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initWakeToken, readWakeToken, sendHubWake, WAKE_PATH } from '../src/transports/hub-push.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.DATA_DIR || path.join(root, 'data');

if (process.argv.includes('--init')) {
  const { file, created } = initWakeToken(dataDir);
  console.log(`${created ? 'created' : 'kept existing'} ${file}`);
} else {
  const token = readWakeToken({ env: process.env, dataDir });
  if (!token) {
    console.error('hub wake token is not configured: run with --init, or set AGENT_ROOM_HUB_WAKE_TOKEN');
    process.exit(2);
  }
  const port = Number(process.env.PORT) || 4310;
  try {
    const { status, body } = await sendHubWake({ url: `http://127.0.0.1:${port}${WAKE_PATH}`, token });
    console.log(JSON.stringify({ status, ...body }));
    if (status !== 202) process.exitCode = 1;
  } catch {
    // Polling still finds the reply; a missed wake only costs time.
    console.error(`no room answered on 127.0.0.1:${port}`);
    process.exitCode = 1;
  }
}
