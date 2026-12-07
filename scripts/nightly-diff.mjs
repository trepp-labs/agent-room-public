// Nightly visual diff: shoot the room, compare with the previous night pixel by pixel, file one regression job per changed screen.
// node scripts/nightly-diff.mjs [--date yyyy-mm-dd] [--state dir] [--queue queue.mjs] [--phases morning,night] [--shots dir] [--recover]
// Never fixes anything and never writes to GitHub. State lives outside the repo; old captures are archived, never deleted.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { run as shoot, VIEWS, PHASES } from './shots.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SIZES = { desktop: [1280, 900], 375: [375, 812] };
export const KEEP_NIGHTS = 14;
const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Decode an 8-bit, non-interlaced RGB/RGBA/gray PNG (what Chrome's captureScreenshot writes) to RGBA.
export function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(SIG)) throw new Error('not a PNG');
  let at = 8, width, height, type, idat = [];
  while (at < buf.length) {
    const len = buf.readUInt32BE(at), kind = buf.toString('latin1', at + 4, at + 8), data = buf.subarray(at + 8, at + 8 + len);
    if (kind === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4); type = data[9];
      if (data[8] !== 8 || data[12] !== 0 || ![0, 2, 4, 6].includes(type)) throw new Error('unsupported PNG format');
    } else if (kind === 'IDAT') idat.push(data);
    else if (kind === 'IEND') break;
    at += 12 + len;
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[type], stride = width * bpp, raw = zlib.inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new Error('truncated image data');
  const px = Buffer.alloc(stride * height), rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, row = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[row + x - bpp] : 0, b = y ? px[row - stride + x] : 0, c = y && x >= bpp ? px[row - stride + x - bpp] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
      if (pred === undefined) throw new Error(`bad PNG filter ${f}`);
      px[row + x] = (raw[src + x] + pred) & 255;
    }
  }
  for (let i = 0; i < width * height; i++) {
    const s = px.subarray(i * bpp, i * bpp + bpp), gray = bpp < 3;
    rgba[i * 4] = s[0]; rgba[i * 4 + 1] = gray ? s[0] : s[1]; rgba[i * 4 + 2] = gray ? s[0] : s[2];
    rgba[i * 4 + 3] = bpp === 4 ? s[3] : bpp === 2 ? s[1] : 255;
  }
  return { width, height, data: rgba };
}

export function encodePng({ width, height, data }) {
  const chunk = (kind, body) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(kind, 4, 'latin1');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), body])), 0);
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) data.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// A pixel counts as changed when any channel moves more than `tolerance` (anti-aliasing stays under it).
// A screen counts as changed when more than `minRatio` of its pixels changed, or its size changed.
export function comparePng(before, after, { tolerance = 24, minRatio = 0.001 } = {}) {
  // Diff on a common canvas: pixels outside either image count as changed, so a size change still gets a diff image.
  const width = Math.max(before.width, after.width), height = Math.max(before.height, after.height);
  const resized = before.width !== after.width || before.height !== after.height;
  const at = (img, x, y) => (x < img.width && y < img.height ? (y * img.width + x) * 4 : -1);
  const diff = Buffer.alloc(width * height * 4);
  let pixels = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4, b = at(before, x, y), a = at(after, x, y);
    let delta = 255;
    if (a >= 0 && b >= 0) { delta = 0; for (let c = 0; c < 4; c++) delta = Math.max(delta, Math.abs(before.data[b + c] - after.data[a + c])); }
    const hit = delta > tolerance, src = a >= 0 ? after.data : before.data, o = Math.max(a, b);
    const grey = o >= 0 ? (src[o] + src[o + 1] + src[o + 2]) / 12 : 0;
    if (hit) pixels++;
    diff[i] = hit ? 255 : grey; diff[i + 1] = hit ? 0 : grey; diff[i + 2] = hit ? 80 : grey; diff[i + 3] = 255;
  }
  const ratio = pixels / (width * height);
  const reason = `${resized ? `size ${before.width}x${before.height} -> ${after.width}x${after.height}, ` : ''}${pixels} pixels (${(ratio * 100).toFixed(2)}%) changed`;
  return { changed: resized || ratio > minRatio, reason, pixels, ratio, diff: { width, height, data: diff } };
}

export function pacificDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

// Layout under --state. Capture folders (<date>, or <date>.01 for a retake) are shot once and never shot again:
//   <capture>/shots/, shots-check/  two passes of every screen; captured.json once both are saved; complete.json once
//                                   every screen was compared (a saved capture without it is resumed, never reshot)
//   reports/<slug>/                 frozen evidence: before, after and diff images, report.md (the job body), meta.json,
//                                   then outcome.json once the queue accepted it. Retention never touches reports/.
//   quarantine/<id>/reason.md       a capture (moved here) or a report's evidence (left in place) that does not decode
const CAPTURE = /^\d{4}-\d{2}-\d{2}(\.\d{2})?$/;
const captures = (state) => (fs.existsSync(state) ? fs.readdirSync(state).filter((d) => CAPTURE.test(d)).sort() : []);
const slugFor = (capture, screen) => `diff-${capture}-${screen}`;
const reports = (state) => {
  const dir = path.join(state, 'reports');
  return (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []).map((slug) => path.join(dir, slug)).filter((d) => fs.existsSync(path.join(d, 'meta.json')));
};
const meta = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));

// Keep the newest `keep` capture folders; move older ones into <state>/archive/. Reports stay where their jobs point.
export function archiveOld(state, keep = KEEP_NIGHTS) {
  const old = captures(state).slice(0, -keep);
  for (const capture of old) {
    fs.mkdirSync(path.join(state, 'archive'), { recursive: true });
    fs.renameSync(path.join(state, capture), path.join(state, 'archive', capture));
  }
  return old;
}

// Compare a capture with each screen's baseline and create one report per changed screen. A screen's capture is stable when
// its two passes agree; an unstable one is `flaky` and is never filed or used as a baseline. The baseline is the newest
// source that decodes, from complete earlier captures newest first: where a capture reported the screen, that report's frozen
// after image, then the capture's own stable pass. A source that does not decode is quarantined and the next one is tried;
// tonight's capture was decoded before this runs, so a bad baseline never quarantines it.
export function compareNight({ state, capture, queue, tolerance, minRatio, log = console.log }) {
  const opts = { tolerance, minRatio }, read = (file) => decodePng(fs.readFileSync(file)), shots = path.join(state, capture, 'shots');
  const passes = (cap, file) => ['shots', 'shots-check'].map((d) => path.join(state, cap, d, file)).filter((f) => fs.existsSync(f));
  const decoded = (file, onBad) => { try { return read(file); } catch (error) { onBad(`${path.relative(state, file)} does not decode (${error.message})`); return null; } };
  const baselineOf = (cap, screen, file) => {
    const frozen = path.join(state, 'reports', slugFor(cap, screen), 'after.png'), held = slugFor(cap, screen);
    if (fs.existsSync(frozen) && !fs.existsSync(path.join(state, 'quarantine', held, 'reason.md'))) {
      const img = decoded(frozen, (why) => quarantine({ state, queue }, held, why));
      if (img) return { path: frozen, img };
    }
    const files = passes(cap, file), imgs = [];
    for (const f of files) {
      const img = decoded(f, (why) => quarantine({ state, queue }, cap, why));
      if (!img) return null; // the whole capture is quarantined; the caller moves on to an earlier one
      imgs.push(img);
    }
    if (!imgs.length || (imgs.length > 1 && comparePng(imgs[0], imgs[1], opts).changed)) return null;
    return { path: files[0], img: imgs[0] };
  };
  const earlier = captures(state).filter((d) => d < capture && fs.existsSync(path.join(state, d, 'complete.json'))).reverse();
  const result = { capture, same: [], changed: [], flaky: [], added: [], filed: [], waiting: [], failed: [] };
  for (const file of fs.readdirSync(shots).filter((f) => f.endsWith('.png')).sort()) {
    const screen = file.slice(0, -4), now = passes(capture, file), slug = slugFor(capture, screen);
    const after = now.map(read);
    if (!after.length || (after.length > 1 && comparePng(after[0], after[1], opts).changed)) { log(`${screen}: flaky (the two passes differ; not filed)`); result.flaky.push(screen); continue; }
    // One path per slug: once a report exists, only replay touches it.
    if (fs.existsSync(path.join(state, 'reports', slug))) { log(`${screen}: ${slug} already has a report`); continue; }
    let prev = null, before = null;
    for (const cap of earlier) if (fs.existsSync(path.join(state, cap)) && (before = baselineOf(cap, screen, file))) { prev = cap; break; }
    if (!prev) { log(`${screen}: no stable baseline yet`); result.added.push(screen); continue; }
    const cmp = comparePng(before.img, after[0], opts);
    log(`${screen}: ${cmp.changed ? 'CHANGED' : 'same'} against ${prev} (${cmp.reason})`);
    if (!cmp.changed) { result.same.push(screen); continue; }
    result.changed.push(screen);
    result[createReport({ state, slug, capture, prev, screen, before: before.path, after: now[0], cmp, queue, log })].push(screen);
  }
  return result;
}

// Freeze the evidence under reports/<slug>/ (built in a temp folder, then renamed into place) and file it.
function createReport({ state, slug, capture, prev, screen, before, after, cmp, queue, log }) {
  const { dir, tmp } = newReport(state, slug);
  fs.copyFileSync(before, path.join(tmp, 'before.png'));
  fs.copyFileSync(after, path.join(tmp, 'after.png'));
  fs.writeFileSync(path.join(tmp, 'diff.png'), encodePng(cmp.diff));
  fs.writeFileSync(path.join(tmp, 'report.md'), [`# Visual regression: ${screen}`, '', `Capture ${capture} against ${prev}: ${cmp.reason}.`, '',
    `- Before: ${path.join(dir, 'before.png')}`, `- After: ${path.join(dir, 'after.png')}`, `- Diff (changed pixels in pink): ${path.join(dir, 'diff.png')}`, '',
    'Filed by scripts/nightly-diff.mjs. It does not fix anything; a worker decides whether this is a regression or an intended change.', ''].join('\n'));
  fs.writeFileSync(path.join(tmp, 'meta.json'), JSON.stringify({ slug, screen, capture, baseline: prev, title: `Visual regression: ${screen} (${capture})` }) + '\n');
  fs.renameSync(tmp, dir);
  return enqueue({ dir, queue, log });
}

function newReport(state, slug) {
  const root = path.join(state, 'reports');
  fs.mkdirSync(root, { recursive: true });
  return { dir: path.join(root, slug), tmp: fs.mkdtempSync(path.join(root, '.new-')) };
}

// File a report under its slug, returning filed, waiting or failed. Only `filed` writes outcome.json; every other report stays
// pending and each run's replay retries it. `waiting` (the queue, or its enqueue command, is not there yet) keeps the
// would-be command in not-filed.md and does not fail the run; `failed` (the queue refused it) does.
function enqueue({ dir, queue, log }) {
  const { slug, title } = meta(dir), outcome = path.join(dir, 'outcome.json');
  if (fs.existsSync(outcome)) return 'filed';
  const args = [queue, 'enqueue', '--kind', 'regression', '--repo', 'trepp-labs/agent-room', '--slug', slug,
    '--title', title, '--body-file', path.join(dir, 'report.md'), '--source', 'agent-room-f3'];
  const done = (state, why) => {
    if (why) fs.writeFileSync(path.join(dir, 'not-filed.md'), `${why}, so the job is not filed yet; the next run retries it. Would run:\n\n\`\`\`\nnode ${args.map((a) => JSON.stringify(a)).join(' ')}\n\`\`\`\n`);
    if (state === 'filed') fs.writeFileSync(outcome, JSON.stringify({ slug, state, at: new Date().toISOString() }) + '\n');
    log(`${slug}: ${state}${why ? ` (${why})` : ''}`);
    return state;
  };
  if (!fs.existsSync(queue)) return done('waiting', `${queue} is missing`);
  const out = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' }), text = (out.stderr + out.stdout).trim();
  // main's queue.mjs predates the enqueue command (Factory Infra's stacked PRs add it) and answers with its usage line.
  if (out.status !== 0 && /usage:/i.test(text) && !/enqueue/.test(text)) return done('waiting', `${queue} has no enqueue command yet`);
  return out.status === 0 ? done('filed') : done('failed', `enqueue failed: ${text}`);
}
export function parseArgs(argv) {
  const opts = { date: pacificDate(), state: path.join(os.homedir(), '.local/state/agent-room-nightly'),
    queue: path.join(ROOT, 'ops/event-service/queue.mjs'), phases: ['morning', 'night'], tolerance: 24, minRatio: 0.001 };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--recover') { opts.recover = true; continue; }
    const value = argv[++i];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === '--date' && DATE.test(value)) opts.date = value;
    else if (flag === '--state' || flag === '--queue' || flag === '--shots') opts[flag.slice(2)] = path.resolve(value);
    else if (flag === '--phases') opts.phases = value.split(',').map((p) => { if (!(p in PHASES)) throw new Error(`unknown phase ${p}`); return p; });
    else if (flag === '--tolerance' || flag === '--min-ratio') opts[flag === '--tolerance' ? 'tolerance' : 'minRatio'] = Number(value);
    else throw new Error(`bad flag ${flag} ${value}`);
  }
  return opts;
}

// Compare a saved capture's screens that have no report yet, then mark it complete. Never takes screenshots.
function finish(opts, capture) {
  const night = path.join(opts.state, capture), result = compareNight({ ...opts, capture });
  fs.writeFileSync(path.join(night, 'summary.json'), JSON.stringify(result, null, 2) + '\n');
  // Only now can the capture be a baseline: a stop before this point leaves it unfinished, and the next run resumes it.
  fs.writeFileSync(path.join(night, 'complete.json'), JSON.stringify({ at: new Date().toISOString() }) + '\n');
  console.log(`${capture}: same ${result.same.length}, changed ${result.changed.length}, flaky ${result.flaky.length}, new ${result.added.length}, filed ${result.filed.length}, waiting for the queue ${result.waiting.length}, failed ${result.failed.length}`);
  if (result.failed.length) process.exitCode = 1;
}

// Why a capture cannot be used (a missing pass, or a screenshot that does not decode), or null when it can.
function unreadable(night) {
  for (const pass of ['shots', 'shots-check']) {
    const files = fs.existsSync(path.join(night, pass)) ? fs.readdirSync(path.join(night, pass)).filter((f) => f.endsWith('.png')) : [];
    if (!files.length) return `${pass}/ has no screenshots`;
    for (const file of files) {
      try { decodePng(fs.readFileSync(path.join(night, pass, file))); } catch (error) { return `${pass}/${file} does not decode (${error.message})`; }
    }
  }
  return null;
}

// Quarantine a source that does not decode, and file one job for Warren under the stable slug quarantine-<id>. A capture
// (<id> is its capture id) moves to quarantine/<id>/; a report's evidence (<id> is its slug) stays where its job points and
// is only marked. Either way it is never compared or used as a baseline again, and the run goes on without it. The alert
// is pending until the queue accepts it, and each run's replay retries it.
function quarantine(opts, id, reason) {
  const dest = path.join(opts.state, 'quarantine', id), slug = `quarantine-${id}`, capture = CAPTURE.test(id);
  const what = capture ? `nightly capture ${id}` : `nightly evidence ${id}`, where = capture ? dest : path.join(opts.state, 'reports', id);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (capture && fs.existsSync(path.join(opts.state, id))) fs.renameSync(path.join(opts.state, id), dest);
  fs.mkdirSync(dest, { recursive: true });
  const body = [`# Needs Warren: ${what} quarantined`, '', `Reason: ${reason}.`, '',
    `It is in ${where}. It is never compared or used as a baseline again, and later nights run without it.`,
    'To clear it, see "Quarantine" in docs/runbooks/nightly-diff.md.', ''].join('\n');
  fs.writeFileSync(path.join(dest, 'reason.md'), body);
  console.log(`${id}: quarantined (${reason})`);
  if (fs.existsSync(path.join(opts.state, 'reports', slug))) return;
  const { dir, tmp } = newReport(opts.state, slug);
  fs.writeFileSync(path.join(tmp, 'report.md'), body);
  fs.writeFileSync(path.join(tmp, 'meta.json'), JSON.stringify({ slug, quarantined: id, title: `Needs Warren: ${what} quarantined` }) + '\n');
  fs.renameSync(tmp, dir);
  if (enqueue({ dir, queue: opts.queue, log: console.log }) === 'failed') process.exitCode = 1;
}

// Finish a saved capture, or quarantine it when it cannot be read or compared: one bad capture never blocks later nights.
function settle(opts, capture) {
  const reason = unreadable(path.join(opts.state, capture));
  if (reason) return quarantine(opts, capture, reason);
  try { finish(opts, capture); } catch (error) { quarantine(opts, capture, `comparison failed (${error.message})`); }
}

// A capture whose screenshots were all saved (captured.json) but that has no complete.json is unfinished: resume it.
export function resumeUnfinished(opts) {
  const unfinished = captures(opts.state).filter((c) => fs.existsSync(path.join(opts.state, c, 'captured.json')) && !fs.existsSync(path.join(opts.state, c, 'complete.json')));
  for (const capture of unfinished) { console.log(`resuming unfinished capture ${capture}`); settle(opts, capture); }
  return unfinished;
}

async function main(opts) {
  // Pin the room's live Board and Deck reads to a closed local port: live data and network timing made a night's two passes
  // disagree on 7 of 12 screens. shots.mjs passes this env to the room server it starts.
  process.env.ROOM_BOARD_URL = process.env.ROOM_DECK_URL = 'http://127.0.0.1:9';
  const resumed = resumeUnfinished(opts); // step 1 of every run; --recover stops after it
  const day = opts.date;
  if (opts.recover) return;
  if (resumed.some((c) => c.slice(0, 10) === day)) return console.log(`${day} was resumed from its saved screenshots; no new capture`);
  // Frozen by Pacific date: once any capture of the date (the base id or a retake) has a report, the date is never shot again.
  if (reports(opts.state).some((d) => meta(d).capture?.slice(0, 10) === day)) return console.log(`${day} has reports, so it is frozen; no new capture`);
  let capture = day;
  const taken = (id) => fs.existsSync(path.join(opts.state, id)) || fs.existsSync(path.join(opts.state, 'quarantine', id));
  for (let n = 1; taken(capture); n++) capture = `${day}.${String(n).padStart(2, '0')}`;
  const night = path.join(opts.state, capture), tmp = path.join(night, 'tmp');
  console.log(`nightly-diff ${capture} -> ${night}`);
  for (const pass of ['shots', 'shots-check']) {
    // --shots <dir> imports an existing capture (its shots/ and shots-check/) instead of starting Chrome.
    if (opts.shots) { fs.cpSync(path.join(opts.shots, pass), path.join(night, pass), { recursive: true }); continue; }
    for (const [size, [width, height]] of Object.entries(SIZES)) {
      for (const file of await shoot({ out: tmp, views: [...VIEWS], phases: opts.phases, ground: null, flood: false, crop: null, width, height })) {
        fs.mkdirSync(path.join(night, pass), { recursive: true });
        fs.renameSync(path.join(tmp, file), path.join(night, pass, `${file.slice(0, -4)}-${size}.png`));
      }
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  // Every screenshot must decode before the capture is saved as resumable; one that does not is quarantined instead.
  const reason = unreadable(night);
  if (reason) quarantine(opts, capture, reason);
  else { fs.writeFileSync(path.join(night, 'captured.json'), JSON.stringify({ at: new Date().toISOString() }) + '\n'); settle(opts, capture); }
  const moved = archiveOld(opts.state);
  if (moved.length) console.log(`archived ${moved.join(' ')}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(parseArgs(process.argv.slice(2))).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
