import { requireSlateLoopback } from '../../slate/http.js';
import { projectToday, readTodaySources } from '../../house/today.js';
import { OS_NOTICE_ENV, showOsNotice } from '../../notice/os-notice.js';

const TODAY = '/api/today';
const NATIVE = '/api/today/native-notice';
const LINES = new Map([
  ['shelf', 'Shelf landed.'], ['seat', 'A seat stopped.'], ['fight', 'Fight stopped.'],
  ['merge', 'PR merged.'], ['ask', 'Ask waiting.'], ['failure', 'Run failed.'],
  ['morning', 'Morning brief ready.'], ['toy', 'Toy slip stopped.'], ['night', 'The house went dark.'],
]);

export default function today(ctx) {
  const { send, readJson, readToday = () => readTodaySources(ctx), showNotice = showOsNotice,
    platform = process.platform, env = process.env } = ctx;
  const enabled = () => platform === 'darwin' && env[OS_NOTICE_ENV] === '1';
  const recent = new Map();
  let lastNotice = -Infinity;
  return {
    name: 'today',
    match(_req, { pathname }) {
      return pathname === TODAY || pathname === NATIVE;
    },
    async handle(req, res, url = new URL(req.url, 'http://127.0.0.1')) {
      try { requireSlateLoopback(req); } catch (error) {
        return send(res, error.status, { error: error.message });
      }
      const allowed = url.pathname === TODAY ? 'GET' : 'POST';
      if (req.method !== allowed) {
        res.setHeader('allow', allowed);
        return send(res, 405, { error: 'method not allowed' });
      }
      if (url.pathname === TODAY) {
        return send(res, 200, { ...projectToday(await readToday()), nativeNotices: enabled() });
      }
      // The room setting is opt-in and the app must also be launched with OS notices enabled.
      if (!enabled()) return send(res, 403, { error: 'macOS notices are off' });
      if (req.headers['x-room-os-notice'] !== '1' ||
          !/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
        return send(res, 415, { error: 'room notice requires JSON and explicit opt-in' });
      }
      const body = await readJson(req);
      const line = LINES.get(body?.kind);
      if (!line || typeof body.id !== 'string' || !/^[\w:.#-]{1,300}$/.test(body.id) ||
          !body.id.startsWith(`${body.kind}:`) || body.id.length <= body.kind.length + 1) {
        return send(res, 400, { error: 'invalid banner event' });
      }
      const now = Date.now();
      for (const [id, until] of recent) if (until <= now) recent.delete(id);
      if (recent.has(body.id) || now - lastNotice < 1500) return send(res, 200, { shown: false });
      recent.set(body.id, now + 120_000);
      lastNotice = now;
      const result = await showNotice(line, { env, platform });
      return send(res, 200, { shown: result.shown === true });
    },
  };
}
