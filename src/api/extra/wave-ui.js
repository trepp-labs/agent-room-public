import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireSlateLoopback } from '../../slate/http.js';

const LANES = [
  'theme', 'settings', 'scene', 'banners', 'crossing', 'figures', 'help',
  'icon', 'labs', 'layout', 'nav', 'retro', 'rooms', 'seat', 'stage', 'work',
];
const UI_PREFIX = '/ui/wave/';
const BOOT_URL = `${UI_PREFIX}boot.js`;
const MANIFEST_URL = '/api/wave/manifest';
const ASSET = /^\/ui\/wave\/([a-z0-9][a-z0-9-]{0,40})\/([a-z0-9][a-z0-9.-]{0,60}\.(js|css|svg|png|json|woff2|webp|mp3|m4a|ogg))$/;
const MAX_AUDIO_BYTES = 200_000;
const TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
};

function canonicalRoot(root) {
  const canonical = realpathSync(root);
  return canonical === join(realpathSync(dirname(root)), basename(root)) ? canonical : null;
}

function assetPath(root, dir, file) {
  const candidate = join(root, dir, file);
  try {
    const actual = realpathSync(candidate);
    return actual === candidate && lstatSync(actual).isFile() ? actual : null;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null;
    throw error;
  }
}

function sendAsset(req, res, type, body) {
  const etag = `"${createHash('sha256').update(body).digest('hex')}"`;
  const headers = { 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', etag };
  const match = req.headers['if-none-match'];
  if (match?.trim() === '*' || match?.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag)) {
    res.writeHead(304, headers).end();
    return;
  }
  res.writeHead(200, { ...headers, 'content-type': type, 'content-length': Buffer.byteLength(body) }).end(body);
}

function bootSource(mounts) {
  return `export default [\n${mounts.filter(({ js, css }) => js || css).map(({ dir, js, css }) =>
    `  { dir: ${JSON.stringify(dir)}, css: ${JSON.stringify(css)}, load: ${js ? `() => import(${JSON.stringify(js)})` : 'null'} },`).join('\n')}\n];\n`;
}

export default function waveUi({
  send,
  waveRoot = fileURLToPath(new URL('../../ui/wave/', import.meta.url)),
}) {
  const rootPath = resolve(waveRoot);
  let cached;
  function discover(root) {
    const rootStamp = lstatSync(root, { bigint: true }).mtimeNs;
    const dirs = LANES.map((dir) => [dir, lstatSync(join(root, dir), { bigint: true, throwIfNoEntry: false })])
      .filter(([, stat]) => stat?.isDirectory());
    // Creating an entry point updates its lane directory, even if the parent is unchanged.
    const stamp = [root, rootStamp, ...dirs.map(([dir, stat]) => `${dir}:${stat.ino}:${stat.mtimeNs}`)].join('|');
    if (cached?.stamp !== stamp) {
      const mounts = dirs.map(([dir]) => {
        const entry = (file) => assetPath(root, dir, file) ? `${UI_PREFIX}${dir}/${file}` : null;
        return { dir, js: entry('index.js'), css: entry('index.css') };
      });
      const boot = bootSource(mounts);
      mounts.sort((a, b) => a.dir.localeCompare(b.dir));
      cached = { stamp, manifest: { mounts }, boot };
    }
    return cached;
  }

  const rawPath = (req) => req.url.split('?', 1)[0];
  return {
    name: 'wave-ui',
    match(req, { pathname }) {
      return pathname === MANIFEST_URL || pathname.startsWith(UI_PREFIX) || rawPath(req).startsWith(UI_PREFIX);
    },
    handle(req, res) {
      try {
        requireSlateLoopback(req);
      } catch (error) {
        return send(res, error.status ?? 403, { error: error.message });
      }
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        return send(res, 405, { error: 'method not allowed' });
      }
      const pathname = rawPath(req);
      const asset = ASSET.exec(pathname);
      const manifest = pathname === MANIFEST_URL;
      const boot = pathname === BOOT_URL;
      const missing = () => send(res, 404, { error: 'not found' });
      if (!manifest && !boot && (!asset || asset[2].includes('..') ||
        (asset[1] !== 'core' && !LANES.includes(asset[1])))) return missing();
      try {
        const root = canonicalRoot(rootPath);
        if (!root) return missing();
        if (manifest) return send(res, 200, discover(root).manifest);
        if (boot) return sendAsset(req, res, TYPES['.js'], discover(root).boot);
        const [, dir, file] = asset;
        const actual = assetPath(root, dir, file);
        if (!actual) return missing();
        const type = TYPES[extname(file)];
        const audio = type.startsWith('audio/');
        const tooBig = () => send(res, 413, { error: 'audio file exceeds 200 KB' });
        if (audio && lstatSync(actual).size > MAX_AUDIO_BYTES) return tooBig();
        const body = readFileSync(actual);
        if (audio && body.length > MAX_AUDIO_BYTES) return tooBig();
        return sendAsset(req, res, type, body);
      } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return missing();
        throw error;
      }
    },
  };
}
