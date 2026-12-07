import { HttpError } from './coordinator/errors.js';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function requireLoopback(req, { checkOriginOnRead = false } = {}) {
  const port = req.socket.localPort;
  const { host, origin, 'sec-fetch-site': fetchSite } = req.headers;
  if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host)) {
    throw new HttpError(403, 'host not allowed');
  }
  const isRead = READ_METHODS.has(req.method);
  if ((!isRead || checkOriginOnRead) && origin !== undefined && origin !== `http://${host}`) {
    throw new HttpError(403, 'cross-origin request refused');
  }
  if (!isRead && fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    throw new HttpError(403, 'cross-site request refused');
  }
}
