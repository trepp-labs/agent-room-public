import { requireSlateLoopback } from '../../slate/http.js';

// Debates and the standing decisions they leave. Local only.
//   GET  /api/debates             newest first, without transcripts
//   GET  /api/debates/:id         one debate with its rounds and verdict
//   POST /api/debates             { question, a, b, judge?, rule?, rounds?, roundMs?, stances? } -> 202
//                                 add ?wait=1 to answer when the verdict is in
//   GET  /api/decisions           the standing rules seats carry in their context
// Warren confirms a verdict on its yes/no card (the sitting card in the Debate room, or /api/cards).
// Nothing here answers a card, writes a rule, or grants a gate.

const ID = /^\/api\/debates\/([0-9a-f-]{36})$/;

export default function debateRoutes({ debates, readJson, send }) {
  if (!debates) return null;
  return {
    name: 'debates',
    match(req, { pathname }) {
      if (pathname === '/api/debates') return req.method === 'GET' || req.method === 'POST';
      if (pathname === '/api/decisions') return req.method === 'GET';
      return req.method === 'GET' && ID.test(pathname);
    },
    async handle(req, res, url) {
      try {
        requireSlateLoopback(req);
        const { pathname } = url;
        if (pathname === '/api/decisions') return send(res, 200, { decisions: debates.decisions() });
        if (pathname === '/api/debates' && req.method === 'GET') return send(res, 200, { debates: debates.list() });
        if (pathname === '/api/debates') {
          const body = await readJson(req).catch((err) => { throw Object.assign(err, { statusCode: 400 }); });
          if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'body must be an object' });
          const { debate, done } = debates.start({
            question: body.question, a: body.a, b: body.b, judge: body.judge, rule: body.rule,
            rounds: body.rounds, roundMs: body.roundMs, stances: body.stances,
          });
          if (url.searchParams?.get('wait') === '1') return send(res, 200, { debate: await done });
          return send(res, 202, { debate });
        }
        return send(res, 200, { debate: debates.get(pathname.match(ID)[1]) });
      } catch (err) {
        return send(res, err.statusCode ?? err.status ?? 500, { error: err.message });
      }
    },
  };
}
