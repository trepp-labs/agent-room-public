// A kept notice line, shown as a local macOS notification so it reaches past the tab.
// Off unless AGENT_ROOM_OS_NOTICE=1. macOS only. Runs `osascript -e 'display notification ...'`
// through execFile (no shell), with no sound and no network. It never fails the save.

import { execFile } from 'node:child_process';
import { NOTICE_LIMIT } from '../ui/local-notice.js';

export const OS_NOTICE_ENV = 'AGENT_ROOM_OS_NOTICE';

// AppleScript string literal: only backslash and double quote need escaping; control chars become spaces.
export function appleScriptString(text) {
  const capped = String(text).slice(0, NOTICE_LIMIT).replace(/[\u0000-\u001f\u007f]/g, ' ');
  return `"${capped.replace(/[\\"]/g, '\\$&')}"`;
}

export function showOsNotice(line, { env = process.env, platform = process.platform, run = execFile } = {}) {
  if (env[OS_NOTICE_ENV] !== '1') return Promise.resolve({ shown: false, reason: 'off' });
  if (platform !== 'darwin') return Promise.resolve({ shown: false, reason: 'unsupported' });
  if (!line) return Promise.resolve({ shown: false, reason: 'empty' });
  const script = `display notification ${appleScriptString(line)} with title "Agent Room"`;
  return new Promise((resolve) => {
    try {
      run('osascript', ['-e', script], { timeout: 5000 }, (error) => {
        resolve(error ? { shown: false, reason: error.message } : { shown: true });
      });
    } catch (error) {
      resolve({ shown: false, reason: error.message });
    }
  });
}
