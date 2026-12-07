import { coarsePlace, createLiveWeather, createRoomSky, readCorrectionFlood } from '../../house/local-weather.js';
import { requireSlateLoopback } from '../../slate/http.js';

// GET /api/room-weather: the metaphor sky from pulls and corrections.
// GET /api/local-weather[?lat=&lon=]: the real sky outside, for the porch only. The page asks only when Warren turns live weather on.
// Both are loopback reads that write nothing.
export default function localWeather({ send, boardClient, dataDir, env = process.env, fetcher, now }) {
  const live = createLiveWeather({ env, fetcher, now });
  const sky = createRoomSky({ boardClient, dataDir, now });
  return {
    name: 'local-weather',
    match(_req, { pathname }) {
      return pathname === '/api/local-weather' || pathname === '/api/room-weather';
    },
    async handle(req, res, { pathname }) {
      try {
        requireSlateLoopback(req);
      } catch (err) {
        return send(res, err.status ?? 403, { error: err.message });
      }
      // The loopback guard checks Sec-Fetch-Site only on writes. A cross-site <img> must not make the room call out.
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin' && site !== 'none') {
        return send(res, 403, { error: 'cross-site request refused' });
      }
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        return send(res, 405, { error: 'GET only' });
      }
      const query = new URL(req.url, 'http://127.0.0.1').searchParams;
      if (pathname === '/api/room-weather') {
        // ?part=flood: only Warren's correction rule, for a room whose sky comes from the scene store.
        return send(res, 200, query.get('part') === 'flood' ? readCorrectionFlood(dataDir) : await sky.read());
      }
      // The page sends the place Warren typed in Settings. Both numbers or neither.
      if (!query.has('lat') && !query.has('lon')) return send(res, 200, await live.read());
      const place = coarsePlace(query.get('lat'), query.get('lon'));
      if (!place) return send(res, 400, { error: 'lat and lon must be numbers in range' });
      return send(res, 200, await live.read(place));
    },
  };
}
