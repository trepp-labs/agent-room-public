// Hot path. The Pacific clock read, the weather read, and the atomic file write.
// The clock is the house clock, so the page and this read share one hour.
// The weather read is one pass over the board and the slate. A down board leaves the sky empty.
// The write replaces a file by rename. A crash leaves the previous file.

import fs from 'node:fs';
import path from 'node:path';
import { HOUSE_TZ, pacificClock } from '../ui/house-hours.js';
import { weatherFrom } from '../weather/sky.js';

export { HOUSE_TZ, pacificClock };

// One GET. The Board is read for pulls. Corrections are the slate on this machine.
// A down Board leaves the sky empty. It does not invent sun.
export function createWeather({ slate, getJson }) {
  async function quiet(pathname) {
    try {
      return await getJson(pathname);
    } catch {
      return null;
    }
  }

  return {
    async build() {
      const [status, handoff] = await Promise.all([quiet('/api/status'), quiet('/api/handoff')]);
      let events = [];
      if (Number.isSafeInteger(handoff?.seq) && handoff.seq >= 0) {
        const since = Math.max(0, handoff.seq - 500);
        const page = await quiet(`/api/ledger?since=${since}`);
        if (Array.isArray(page?.events)) events = page.events;
      }
      let corrections = [];
      try {
        corrections = slate.shelves().corrections ?? [];
      } catch {
        corrections = [];
      }
      return weatherFrom({ status, events, corrections });
    },
  };
}

// Atomic replace so a crash cannot leave a half-written queue or ledger.
export function writeAtomic(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeFileSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}
