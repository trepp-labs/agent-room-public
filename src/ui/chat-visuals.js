// Built-in visuals for chat messages. An agent writes a fenced block (```chart, ```flow,
// ```sequence, ```timeline, ```compare, ```stats, ```svg, or a ```mermaid graph) and the room draws it
// in the message. docs/chat-visuals.md has the formats.
//
// Safety: every builder returns a plain node tree ({ tag, attrs, children } with string
// leaves). mountVisual turns the tree into DOM with createElement(NS), setAttribute and text
// only, through tag and attribute allow-lists. Nothing reaches an HTML parser. Agent SVG is
// read by a small strict XML reader and rebuilt from allow-listed elements and attributes;
// anything that could run script or fetch (script, foreignObject, style, links, images, use,
// animation, event handlers, url() outside #fragments) rejects the whole block. A block that
// does not parse, or breaks a limit, gives null and the caller shows its code as text.

export const SVG_NS = 'http://www.w3.org/2000/svg';
export const VISUAL_KINDS = new Set(['chart', 'flow', 'sequence', 'mermaid', 'timeline', 'compare', 'stats', 'svg']);

const SOURCE_LIMIT = 12_000;
const NUMBER = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const PALETTE = 8;
let serial = 0;

const node = (tag, attrs, ...children) => ({
  tag,
  attrs: attrs ?? {},
  children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false && child !== ''),
});

const HTML_TAGS = new Set(['a', 'caption', 'code', 'del', 'details', 'div', 'em', 'figcaption', 'figure', 'li', 'ol',
  'span', 'strong', 'summary', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul']);
const SVG_TAGS = new Set(['circle', 'clipPath', 'defs', 'desc', 'ellipse', 'g', 'line', 'linearGradient', 'marker',
  'mask', 'path', 'pattern', 'polygon', 'polyline', 'radialGradient', 'rect', 'stop', 'svg', 'text', 'title', 'tspan']);
const HTML_ATTRS = new Set(['aria-hidden', 'aria-label', 'class', 'data-state', 'data-tone', 'href', 'rel', 'role',
  'scope', 'tabindex', 'target']);
// Presentation and geometry attributes. No href, style, class, event handler or animation attribute.
const SVG_ATTRS = new Set(['aria-hidden', 'aria-label', 'class', 'clip-path', 'clip-rule', 'clipPathUnits', 'cx', 'cy',
  'd', 'dominant-baseline', 'dx', 'dy', 'fill', 'fill-opacity', 'fill-rule', 'font-family', 'font-size', 'font-style',
  'font-weight', 'fx', 'fy', 'gradientTransform', 'gradientUnits', 'height', 'id', 'lengthAdjust', 'letter-spacing',
  'marker-end', 'marker-mid', 'marker-start', 'markerHeight', 'markerUnits', 'markerWidth', 'mask', 'maskContentUnits',
  'maskUnits', 'offset', 'opacity', 'orient', 'patternContentUnits', 'patternTransform', 'patternUnits', 'points',
  'preserveAspectRatio', 'r', 'refX', 'refY', 'role', 'rotate', 'rx', 'ry', 'spreadMethod', 'stop-color',
  'stop-opacity', 'stroke', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin',
  'stroke-miterlimit', 'stroke-opacity', 'stroke-width', 'text-anchor', 'textLength', 'transform', 'viewBox',
  'visibility', 'width', 'word-spacing', 'x', 'x1', 'x2', 'y', 'y1', 'y2']);

export function safeHref(href) {
  const value = String(href).trim();
  if (/[\s\\<>"'`]/.test(value) || value.length > 2000) return '';
  if (/^https?:\/\/[^/?#]+/i.test(value) || /^mailto:[^:]+@/i.test(value)) return value;
  if (/^#\/?[\w\-/.?=&%]*$/.test(value)) return value;
  return '';
}

// Defense in depth: even a builder bug cannot set a handler, a style or a script URL.
function checkAttribute(name, value, svg) {
  if (!(svg ? SVG_ATTRS : HTML_ATTRS).has(name)) throw new Error(`attribute ${name} is not allowed`);
  if (name === 'href' && !safeHref(value)) throw new Error('unsafe link');
  if (name !== 'aria-label' && /url\s*\(/i.test(value) && !/^url\(#[A-Za-z_][\w.-]*\)$/.test(value)) throw new Error('external url()');
}

export function mountVisual(document, tree, inSvg = false) {
  if (typeof tree === 'string') return tree;
  const svg = inSvg || tree.tag === 'svg';
  if (!(svg ? SVG_TAGS : HTML_TAGS).has(tree.tag)) throw new Error(`element ${tree.tag} is not allowed`);
  const element = svg ? document.createElementNS(SVG_NS, tree.tag) : document.createElement(tree.tag);
  for (const [name, raw] of Object.entries(tree.attrs)) {
    if (raw === undefined || raw === null || raw === false) continue;
    const value = String(raw);
    checkAttribute(name, value, svg);
    element.setAttribute(name, value);
  }
  for (const child of tree.children) element.append(mountVisual(document, child, svg));
  return element;
}

export function visualKind(language) {
  const word = String(language ?? '').trim().split(/\s+/)[0].toLowerCase();
  return VISUAL_KINDS.has(word) ? word : '';
}

// The tree for a fenced block, or null when the block should stay code.
export function buildVisual(language, source) {
  const kind = visualKind(language);
  if (!kind || typeof source !== 'string' || source.length > SOURCE_LIMIT || !source.trim()) return null;
  const hint = String(language).trim().split(/\s+/)[1]?.toLowerCase();
  try {
    const built = BUILDERS[kind](source, hint);
    return built ?? null;
  } catch {
    return null;
  }
}

export function renderVisual(document, language, source) {
  const tree = buildVisual(language, source);
  if (!tree) return null;
  try {
    return mountVisual(document, tree);
  } catch {
    return null;
  }
}

// What a screen reader or the voice reads for a block: its text alternative, or the source.
export function describeVisual(language, source) {
  const tree = buildVisual(language, source);
  return tree?.alt ?? null;
}

// Replace visual fences in a message with their short descriptions, for reading aloud.
export function spokenText(text) {
  if (typeof text !== 'string' || !text.includes('```')) return text;
  return text.replace(/^(`{3,})([^`\n]*)\n([\s\S]*?)\n\1[ \t]*$/gm, (block, _fence, language, body) => {
    return visualKind(language) ? (describeVisual(language, body) ?? block) : block;
  });
}

// ---------- shared pieces ----------

const clean = (value, limit = 80) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
const round = (value) => Math.round(value * 10) / 10;

function truncate(text, chars) {
  if (text.length <= chars) return text;
  return `${text.slice(0, Math.max(1, chars - 1)).trimEnd()}…`;
}

export function formatNumber(value, unit = '') {
  const text = Math.abs(value) >= 100_000 ? COMPACT.format(value) : NUMBER.format(value);
  return unit ? `${text}${/^[%°]/.test(unit) ? '' : ' '}${unit}` : text;
}

const axisNumber = (value) => (Math.abs(value) >= 10_000 ? COMPACT.format(value) : NUMBER.format(value));

export function niceTicks(lo, hi, count = 5) {
  if (!(hi > lo)) hi = lo + 1;
  const raw = (hi - lo) / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw) ?? raw;
  const start = Math.floor(lo / step + 1e-9) * step;
  const ticks = [];
  for (let t = start; t <= hi + step * 1e-6 + 1e-12 && ticks.length < 30; t += step) ticks.push(Number(t.toPrecision(12)));
  if (ticks.at(-1) < hi) ticks.push(Number((ticks.at(-1) + step).toPrecision(12)));
  return ticks;
}

function textLines(source) {
  return source.split(/\r\n?|\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('//'));
}

// "title: X" style settings at the top of a line format, and the remaining lines.
function settings(lines, keys) {
  const found = {};
  const rest = [];
  for (const line of lines) {
    const match = /^([a-z]+)\s*:\s*(.*)$/i.exec(line);
    if (match && keys.includes(match[1].toLowerCase()) && !(match[1].toLowerCase() in found)) {
      found[match[1].toLowerCase()] = match[2].trim();
    } else rest.push(line);
  }
  return { found, rest };
}

function figure(kind, { title, body, after = [], alt }) {
  const tree = node('figure', { class: `cv cv-${kind}` },
    title ? node('figcaption', { class: 'cv-title' }, title) : null,
    body,
    after);
  tree.alt = alt;
  return tree;
}

function svgRoot(width, height, alt, ...children) {
  return node('svg', {
    class: 'cv-svg', viewBox: `0 0 ${round(width)} ${round(height)}`, width: round(width), height: round(height),
    role: 'img', 'aria-label': alt,
  }, children);
}

function dataTable(caption, headers, rows) {
  return node('details', { class: 'cv-data' },
    node('summary', null, caption),
    node('div', { class: 'cv-scroll', tabindex: 0, role: 'region', 'aria-label': caption },
      node('table', { class: 'cv-table' },
        node('thead', null, node('tr', null, headers.map((head) => node('th', { scope: 'col' }, head)))),
        node('tbody', null, rows.map((row) => node('tr', null,
          row.map((cell, i) => (i === 0 ? node('th', { scope: 'row' }, cell) : node('td', null, cell)))))))));
}

function legend(items) {
  return node('ul', { class: 'cv-legend' }, items.map(({ name, tone, value }) => node('li', null,
    node('span', { class: `cv-swatch cv-c${tone % PALETTE}`, 'aria-hidden': 'true' }),
    node('span', null, name),
    value ? node('span', { class: 'cv-legend-value' }, value) : null)));
}

// ---------- chart ----------

const CHART_TYPES = new Set(['bar', 'hbar', 'line', 'area', 'pie', 'donut']);
const CHART_NAMES = { bar: 'Bar', hbar: 'Bar', line: 'Line', area: 'Area', pie: 'Pie', donut: 'Donut' };

function chartNumber(token) {
  const text = token.trim().replace(/^\$/, '').replace(/%$/, '');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(text)) return undefined;
  return Number(text);
}

function lineChart(source) {
  const { found, rest } = settings(textLines(source), ['title', 'type', 'unit', 'series']);
  const labels = [];
  const rows = [];
  for (const line of rest) {
    const at = line.lastIndexOf(':');
    if (at <= 0) return null;
    const values = line.slice(at + 1).split(/[,|]/).map(chartNumber);
    if (!values.length || values.some((value) => value === undefined)) return null;
    labels.push(line.slice(0, at).replace(/^[-*]\s+/, ''));
    rows.push(values);
  }
  const width = Math.max(...rows.map((row) => row.length));
  const names = found.series ? found.series.split(',').map((name) => name.trim()) : [];
  const series = Array.from({ length: width }, (_, j) => ({
    name: names[j] ?? (width > 1 ? `Series ${j + 1}` : ''),
    values: rows.map((row) => row[j] ?? null),
  }));
  return { title: found.title, type: found.type, unit: found.unit, labels, series };
}

export function parseChart(source, hint) {
  const text = source.trim();
  let spec;
  if (text.startsWith('{')) {
    spec = JSON.parse(text);
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  } else {
    spec = lineChart(text);
    if (!spec) return null;
  }
  const type = String(spec.type ?? hint ?? 'bar').toLowerCase();
  if (!CHART_TYPES.has(type)) return null;
  let { labels, series } = spec;
  if (!labels && Array.isArray(spec.data)) {
    labels = spec.data.map((item) => item?.label);
    series = [{ name: spec.name ?? '', values: spec.data.map((item) => item?.value) }];
  }
  if (!series && Array.isArray(spec.values)) series = [{ name: spec.name ?? '', values: spec.values }];
  if (!Array.isArray(labels) || !Array.isArray(series)) return null;
  if (labels.length < 1 || labels.length > 60 || series.length < 1 || series.length > 8) return null;
  if (labels.some((label) => !['string', 'number'].includes(typeof label))) return null;
  const out = {
    type,
    title: clean(spec.title, 120),
    unit: clean(spec.unit, 12),
    labels: labels.map((label) => clean(label) || '–'),
    series: [],
  };
  for (const item of series) {
    if (!item || typeof item !== 'object' || !Array.isArray(item.values) || item.values.length !== labels.length) return null;
    const values = item.values.map((value) => (value === null ? null : Number(value)));
    if (values.some((value) => value !== null && (typeof value !== 'number' || !Number.isFinite(value)))) return null;
    if (item.values.some((value) => value !== null && typeof value !== 'number')) return null;
    out.series.push({ name: clean(item.name, 60), values });
  }
  if (!out.series.some((item) => item.values.some((value) => value !== null))) return null;
  if (type === 'pie' || type === 'donut') {
    if (out.series.length !== 1 || labels.length > 12) return null;
    const values = out.series[0].values;
    if (values.some((value) => value === null || value < 0) || !(values.reduce((a, b) => a + b, 0) > 0)) return null;
  }
  return out;
}

function chartAlt(spec) {
  const { type, title, labels, series, unit } = spec;
  const parts = [`${CHART_NAMES[type]} chart${title ? `: ${title}` : ''}.`];
  parts.push(`${labels.length} ${labels.length === 1 ? 'category' : 'categories'}${series.length > 1 ? `, ${series.length} series` : ''}.`);
  for (const item of series.slice(0, 3)) {
    let best = -1;
    item.values.forEach((value, i) => { if (value !== null && (best < 0 || value > item.values[best])) best = i; });
    if (best >= 0) parts.push(`${item.name ? `${item.name} ` : ''}highest: ${labels[best]} (${formatNumber(item.values[best], unit)}).`);
  }
  return parts.join(' ');
}

function chartData(spec) {
  const { labels, series, unit, type } = spec;
  if (type === 'pie' || type === 'donut') {
    const total = series[0].values.reduce((a, b) => a + b, 0);
    return dataTable('Data', ['', 'Value', 'Share'], labels.map((label, i) => [label,
      formatNumber(series[0].values[i], unit), `${NUMBER.format(round((series[0].values[i] / total) * 100))}%`]));
  }
  const heads = series.map((item, j) => item.name || (series.length > 1 ? `Series ${j + 1}` : 'Value'));
  return dataTable('Data', ['', ...heads], labels.map((label, i) => [label,
    ...series.map((item) => (item.values[i] === null ? '–' : formatNumber(item.values[i], unit)))]));
}

function valueTitle(spec, i, j) {
  const name = spec.series.length > 1 && spec.series[j].name ? ` · ${spec.series[j].name}` : '';
  return node('title', null, `${spec.labels[i]}${name}: ${formatNumber(spec.series[j].values[i], spec.unit)}`);
}

function domain(spec) {
  const values = spec.series.flatMap((item) => item.values).filter((value) => value !== null);
  const ticks = niceTicks(Math.min(0, ...values), Math.max(0, ...values), 5);
  return { ticks, lo: ticks[0], hi: ticks.at(-1) };
}

function columnChart(spec, alt) {
  const { labels, series } = spec;
  const W = 560;
  const H = 260;
  const { ticks, lo, hi } = domain(spec);
  const left = Math.max(...ticks.map((t) => axisNumber(t).length)) * 7 + 12;
  const top = 14;
  const bottom = 30;
  const pw = W - left - 8;
  const ph = H - top - bottom;
  const y = (value) => top + ((hi - value) / (hi - lo)) * ph;
  const n = labels.length;
  const m = series.length;
  const band = pw / n;
  const group = band * (m > 1 ? 0.82 : 0.68);
  const bar = group / m;
  const shapes = [];
  for (const t of ticks) {
    shapes.push(node('line', { class: t === 0 ? 'cv-axis' : 'cv-grid', x1: left, x2: W - 8, y1: round(y(t)), y2: round(y(t)) }));
    shapes.push(node('text', { class: 'cv-tick', x: left - 6, y: round(y(t) + 4), 'text-anchor': 'end' }, axisNumber(t)));
  }
  const showValues = n * m <= 16 && bar >= 20;
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < m; j += 1) {
      const value = series[j].values[i];
      if (value === null) continue;
      const x = left + i * band + (band - group) / 2 + j * bar;
      const top0 = Math.min(y(0), y(value));
      const height = Math.max(Math.abs(y(0) - y(value)), value === 0 ? 0 : 1);
      shapes.push(node('rect', {
        class: `cv-fill cv-c${j % PALETTE}`, x: round(x + 1), y: round(top0), width: round(Math.max(1, bar - (m > 1 ? 2 : 0))),
        height: round(height), rx: 2,
      }, valueTitle(spec, i, j)));
      if (showValues) {
        const ty = value >= 0 ? y(value) - 5 : y(value) + 13;
        shapes.push(node('text', { class: 'cv-value', x: round(x + bar / 2), y: round(ty), 'text-anchor': 'middle' }, axisNumber(value)));
      }
    }
  }
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(pw / 44))));
  const chars = Math.max(3, Math.floor((band * every) / 7));
  for (let i = 0; i < n; i += every) {
    const short = truncate(labels[i], chars);
    shapes.push(node('text', { class: 'cv-tick cv-label', x: round(left + i * band + band / 2), y: H - bottom + 18, 'text-anchor': 'middle' },
      short, short === labels[i] ? null : node('title', null, labels[i])));
  }
  return svgRoot(W, H, alt, shapes);
}

function rowChart(spec, alt) {
  const { labels, series } = spec;
  const n = labels.length;
  const m = series.length;
  const row = m * 14 + 12;
  const W = 560;
  const top = 6;
  const bottom = 24;
  const H = top + n * row + bottom;
  const { ticks, lo, hi } = domain(spec);
  const longest = Math.max(...labels.map((label) => label.length));
  const left = Math.min(180, longest * 7 + 14);
  const chars = Math.max(4, Math.floor((left - 14) / 7));
  const pw = W - left - 40;
  const x = (value) => left + ((value - lo) / (hi - lo)) * pw;
  const shapes = [];
  for (const t of ticks) {
    shapes.push(node('line', { class: t === 0 ? 'cv-axis' : 'cv-grid', x1: round(x(t)), x2: round(x(t)), y1: top, y2: H - bottom }));
    shapes.push(node('text', { class: 'cv-tick', x: round(x(t)), y: H - bottom + 16, 'text-anchor': 'middle' }, axisNumber(t)));
  }
  for (let i = 0; i < n; i += 1) {
    const short = truncate(labels[i], chars);
    shapes.push(node('text', { class: 'cv-tick cv-label', x: left - 8, y: round(top + i * row + row / 2 + 4), 'text-anchor': 'end' },
      short, short === labels[i] ? null : node('title', null, labels[i])));
    for (let j = 0; j < m; j += 1) {
      const value = series[j].values[i];
      if (value === null) continue;
      const by = top + i * row + 6 + j * 14;
      const x0 = Math.min(x(0), x(value));
      shapes.push(node('rect', {
        class: `cv-fill cv-c${j % PALETTE}`, x: round(x0), y: by, width: round(Math.max(Math.abs(x(value) - x(0)), value === 0 ? 0 : 1)), height: 12, rx: 2,
      }, valueTitle(spec, i, j)));
      if (n * m <= 30) {
        const after = value >= 0 ? x(value) + 4 : x(value) - 4;
        shapes.push(node('text', { class: 'cv-value', x: round(after), y: by + 10, 'text-anchor': value >= 0 ? 'start' : 'end' }, axisNumber(value)));
      }
    }
  }
  return svgRoot(W, H, alt, shapes);
}

function trendChart(spec, alt) {
  const { labels, series, type } = spec;
  const W = 560;
  const H = 260;
  const { ticks, lo, hi } = domain(spec);
  const left = Math.max(...ticks.map((t) => axisNumber(t).length)) * 7 + 12;
  const top = 14;
  const bottom = 30;
  const pw = W - left - 20;
  const ph = H - top - bottom;
  const n = labels.length;
  const x = (i) => left + 8 + (n === 1 ? pw / 2 : (i * (pw - 8)) / (n - 1));
  const y = (value) => top + ((hi - value) / (hi - lo)) * ph;
  const shapes = [];
  for (const t of ticks) {
    shapes.push(node('line', { class: t === 0 ? 'cv-axis' : 'cv-grid', x1: left, x2: W - 8, y1: round(y(t)), y2: round(y(t)) }));
    shapes.push(node('text', { class: 'cv-tick', x: left - 6, y: round(y(t) + 4), 'text-anchor': 'end' }, axisNumber(t)));
  }
  const base = y(Math.min(Math.max(0, lo), hi));
  series.forEach((item, j) => {
    const runs = [];
    let run = [];
    item.values.forEach((value, i) => {
      if (value === null) { if (run.length) runs.push(run); run = []; } else run.push([round(x(i)), round(y(value))]);
    });
    if (run.length) runs.push(run);
    for (const points of runs) {
      const line = points.map(([px, py], k) => `${k ? 'L' : 'M'}${px} ${py}`).join(' ');
      if (type === 'area' && points.length > 1) {
        shapes.push(node('path', { class: `cv-area cv-c${j % PALETTE}`, d: `${line} L${points.at(-1)[0]} ${round(base)} L${points[0][0]} ${round(base)} Z` }));
      }
      shapes.push(node('path', { class: `cv-stroke cv-c${j % PALETTE}`, d: line }));
    }
    if (n * series.length <= 120) {
      item.values.forEach((value, i) => {
        if (value === null) return;
        shapes.push(node('circle', { class: `cv-dot cv-c${j % PALETTE}`, cx: round(x(i)), cy: round(y(value)), r: 3.5 }, valueTitle(spec, i, j)));
      });
    }
  });
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(pw / 52))));
  const chars = Math.max(3, Math.floor((((pw - 8) / Math.max(1, n - 1)) * every) / 7));
  for (let i = 0; i < n; i += every) {
    const short = truncate(labels[i], chars);
    shapes.push(node('text', { class: 'cv-tick cv-label', x: round(x(i)), y: H - bottom + 18, 'text-anchor': 'middle' },
      short, short === labels[i] ? null : node('title', null, labels[i])));
  }
  return svgRoot(W, H, alt, shapes);
}

function pieChart(spec, alt) {
  const values = spec.series[0].values;
  const total = values.reduce((a, b) => a + b, 0);
  const size = 220;
  const c = size / 2;
  const r = 100;
  const inner = spec.type === 'donut' ? 60 : 0;
  const point = (angle, radius) => [round(c + radius * Math.cos(angle)), round(c + radius * Math.sin(angle))];
  const shapes = [];
  let angle = -Math.PI / 2;
  values.forEach((value, i) => {
    if (value === 0) return;
    const sweep = (value / total) * Math.PI * 2;
    const tip = node('title', null, `${spec.labels[i]}: ${formatNumber(value, spec.unit)} (${NUMBER.format(round((value / total) * 100))}%)`);
    let d;
    if (sweep >= Math.PI * 2 - 1e-9) {
      d = `M${c - r} ${c} a${r} ${r} 0 1 0 ${2 * r} 0 a${r} ${r} 0 1 0 ${-2 * r} 0 Z`;
      if (inner) d += ` M${c - inner} ${c} a${inner} ${inner} 0 1 0 ${2 * inner} 0 a${inner} ${inner} 0 1 0 ${-2 * inner} 0 Z`;
    } else {
      const large = sweep > Math.PI ? 1 : 0;
      const [x0, y0] = point(angle, r);
      const [x1, y1] = point(angle + sweep, r);
      if (inner) {
        const [x2, y2] = point(angle + sweep, inner);
        const [x3, y3] = point(angle, inner);
        d = `M${x0} ${y0} A${r} ${r} 0 ${large} 1 ${x1} ${y1} L${x2} ${y2} A${inner} ${inner} 0 ${large} 0 ${x3} ${y3} Z`;
      } else {
        d = `M${c} ${c} L${x0} ${y0} A${r} ${r} 0 ${large} 1 ${x1} ${y1} Z`;
      }
    }
    shapes.push(node('path', { class: `cv-fill cv-slice cv-c${i % PALETTE}`, d, 'fill-rule': 'evenodd' }, tip));
    if (value / total >= 0.07) {
      const [lx, ly] = point(angle + sweep / 2, inner ? (r + inner) / 2 : r * 0.62);
      shapes.push(node('text', { class: 'cv-slice-label', x: lx, y: round(ly + 4), 'text-anchor': 'middle' },
        `${Math.round((value / total) * 100)}%`));
    }
    angle += sweep;
  });
  if (inner) {
    shapes.push(node('text', { class: 'cv-center', x: c, y: c + 2, 'text-anchor': 'middle' }, axisNumber(total)));
    shapes.push(node('text', { class: 'cv-tick', x: c, y: c + 18, 'text-anchor': 'middle' }, spec.unit ? `total ${spec.unit}` : 'total'));
  }
  return svgRoot(size, size, alt, shapes);
}

function buildChart(source, hint) {
  const spec = parseChart(source, hint);
  if (!spec) return null;
  const alt = chartAlt(spec);
  const { type, series, labels } = spec;
  const pie = type === 'pie' || type === 'donut';
  const body = pie ? pieChart(spec, alt) : type === 'hbar' ? rowChart(spec, alt) : type === 'bar' ? columnChart(spec, alt) : trendChart(spec, alt);
  const total = pie ? series[0].values.reduce((a, b) => a + b, 0) : 0;
  const key = pie
    ? legend(labels.map((name, i) => ({ name, tone: i, value: `${formatNumber(series[0].values[i], spec.unit)} · ${NUMBER.format(round((series[0].values[i] / total) * 100))}%` })))
    : series.length > 1 ? legend(series.map((item, j) => ({ name: item.name || `Series ${j + 1}`, tone: j }))) : null;
  return figure('chart', {
    title: spec.title,
    body: pie ? node('div', { class: 'cv-pie' }, body, key) : body,
    after: [pie ? null : key, chartData(spec)],
    alt,
  });
}

// ---------- flow ----------

const SHAPES = [['((', '))', 'circle'], ['([', '])', 'round'], ['[[', ']]', 'box'], ['[(', ')]', 'box'], ['{{', '}}', 'box'],
  ['[', ']', 'box'], ['(', ')', 'round'], ['{', '}', 'diamond'], ['>', ']', 'box']];
const ARROW = /\s*(?:(--|==|-\.)\s*([^\s>|.=-][^>|]*?)\s*(-->|==>|\.->)|(<-->|-->|==>|-\.->|---|->|→)(?:\s*\|([^|\n]*)\|)?)\s*/y;
const ARROW_STYLE = { '-->': 'arrow', '->': 'arrow', '→': 'arrow', '---': 'line', '-.->': 'dotted', '.->': 'dotted', '==>': 'thick', '<-->': 'both' };
const NODE_LIMIT = 60;
const EDGE_LIMIT = 150;

function unquote(text) {
  const t = text.trim();
  return /^".*"$/s.test(t) ? t.slice(1, -1) : t;
}

function parseNode(token) {
  const text = token.trim();
  if (!text) return null;
  const match = /^([A-Za-z0-9_][\w.-]*)?([[({>].*)$/s.exec(text);
  if (match) {
    for (const [open, close, shape] of SHAPES) {
      const body = match[2];
      if (body.startsWith(open) && body.endsWith(close) && body.length >= open.length + close.length) {
        const label = clean(unquote(body.slice(open.length, body.length - close.length)).replace(/<br\s*\/?>/gi, '\n'), 120)
          || match[1] || '';
        if (!label) return null;
        return { id: match[1] ?? label, label, shape, declared: true };
      }
    }
  }
  const label = clean(unquote(text), 120);
  return label ? { id: label, label, shape: 'box', declared: false } : null;
}

// Split one line into node groups and arrows; arrows inside brackets are part of a label.
function chain(line) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if ('[({'.includes(ch)) depth += 1;
    else if ('])}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && /[\s\-=.<→]/.test(ch)) {
      ARROW.lastIndex = i;
      const arrow = ARROW.exec(line);
      if (arrow && arrow[0].trim()) {
        parts.push(line.slice(start, i));
        const kind = arrow[3] ? (arrow[1] === '==' ? '==>' : arrow[1] === '-.' ? '-.->' : '-->') : arrow[4];
        parts.push({ style: ARROW_STYLE[kind], label: clean(arrow[2] ?? arrow[5] ?? '', 60) });
        i = ARROW.lastIndex - 1;
        start = ARROW.lastIndex;
      }
    }
  }
  parts.push(line.slice(start));
  return parts;
}

export function parseFlow(source, mermaid = false) {
  let lines = source.split(/\r\n?|\n/).map((line) => line.trim().replace(/;$/, '').trim()).filter(Boolean);
  let direction = '';
  let title = '';
  if (mermaid) {
    lines = lines.filter((line) => !line.startsWith('%%'));
    const head = /^(graph|flowchart)(?:\s+(TD|TB|LR|RL|BT))?$/i.exec(lines[0] ?? '');
    if (!head) return null;
    direction = /^(LR|RL)$/i.test(head[2] ?? '') ? 'LR' : head[2] ? 'TB' : '';
    lines = lines.slice(1);
  }
  const nodes = new Map();
  const edges = [];
  const add = (item) => {
    const known = nodes.get(item.id);
    if (!known) {
      if (nodes.size >= NODE_LIMIT) throw new Error('too many nodes');
      nodes.set(item.id, { id: item.id, label: item.label, shape: item.shape });
    } else if (item.declared) {
      known.label = item.label;
      known.shape = item.shape;
    }
    return item.id;
  };
  for (const line of lines) {
    if (line.startsWith('#') || line.startsWith('//')) continue;
    const setting = /^(title|direction)\s*:\s*(.+)$/i.exec(line);
    if (setting && !mermaid) {
      if (setting[1].toLowerCase() === 'title') title = clean(setting[2], 120);
      else direction = /^(LR|RL)$/i.test(setting[2].trim()) ? 'LR' : 'TB';
      continue;
    }
    if (mermaid && /^(classDef|class|style|linkStyle|click|subgraph|end|direction)\b/.test(line)) continue;
    const parts = chain(line);
    const groups = [];
    for (let i = 0; i < parts.length; i += 2) {
      const ids = parts[i].split(/\s+&\s+/).map(parseNode);
      if (ids.some((item) => !item)) return null;
      groups.push(ids.map(add));
    }
    for (let i = 1; i < parts.length; i += 2) {
      const arrow = parts[i];
      for (const from of groups[(i - 1) / 2]) {
        for (const to of groups[(i + 1) / 2]) {
          if (edges.length >= EDGE_LIMIT) throw new Error('too many edges');
          edges.push({ from, to, label: arrow.label, style: arrow.style });
        }
      }
    }
  }
  if (!nodes.size) return null;
  return { title, direction, nodes, edges };
}

function wrap(label, width = 20, most = 3) {
  const lines = [];
  for (const paragraph of label.split('\n')) {
    let line = '';
    for (let word of paragraph.split(/\s+/).filter(Boolean)) {
      while (word.length > width) {
        if (line) { lines.push(line); line = ''; }
        lines.push(word.slice(0, width));
        word = word.slice(width);
      }
      if (!line) line = word;
      else if (line.length + 1 + word.length <= width) line += ` ${word}`;
      else { lines.push(line); line = word; }
    }
    if (line) lines.push(line);
  }
  if (lines.length > most) {
    const kept = lines.slice(0, most);
    kept[most - 1] = truncate(`${kept[most - 1]} ${lines[most]}`, width);
    if (!kept[most - 1].endsWith('…')) kept[most - 1] = `${truncate(kept[most - 1], width - 1)}…`;
    return kept;
  }
  return lines.length ? lines : [''];
}

function measure(item) {
  const lines = wrap(item.label);
  const textW = Math.max(...lines.map((line) => line.length)) * 7.2;
  const textH = lines.length * 16;
  let w = Math.min(180, Math.max(64, textW + 24));
  let h = textH + 16;
  if (item.shape === 'diamond') { w = Math.max(90, textW * 1.45 + 28); h = Math.max(56, textH * 1.6 + 24); }
  if (item.shape === 'circle') { w = Math.max(textW + 20, textH + 20, 56); h = w; }
  return { lines, w: round(w), h: round(h) };
}

// Layered layout: break cycles, rank by longest path, order by barycenter, place by medians.
export function layoutFlow(graph, direction = 'TB') {
  const ids = [...graph.nodes.keys()];
  const n = ids.length;
  const index = new Map(ids.map((id, i) => [id, i]));
  const edges = graph.edges.map((edge) => ({ ...edge, a: index.get(edge.from), b: index.get(edge.to), back: false, via: [] }));
  const out = ids.map(() => []);
  edges.forEach((edge, k) => out[edge.a].push(k));
  // Depth-first search marks the edges that close a cycle; they are drawn as return loops.
  const state = new Uint8Array(n);
  for (let root = 0; root < n; root += 1) {
    if (state[root]) continue;
    const stack = [[root, 0]];
    state[root] = 1;
    while (stack.length) {
      const top = stack.at(-1);
      const [at, next] = top;
      if (next >= out[at].length) {
        state[at] = 2;
        stack.pop();
        continue;
      }
      top[1] += 1;
      const edge = edges[out[at][next]];
      if (state[edge.b] === 1) edge.back = true;
      else if (state[edge.b] === 0) {
        state[edge.b] = 1;
        stack.push([edge.b, 0]);
      }
    }
  }
  const indegree = new Array(n).fill(0);
  for (const edge of edges) if (!edge.back) indegree[edge.b] += 1;
  const rank = new Array(n).fill(0);
  const queue = ids.map((_, i) => i).filter((i) => indegree[i] === 0);
  for (let q = 0; q < queue.length; q += 1) {
    const at = queue[q];
    for (const k of out[at]) {
      const edge = edges[k];
      if (edge.back) continue;
      rank[edge.b] = Math.max(rank[edge.b], rank[at] + 1);
      if ((indegree[edge.b] -= 1) === 0) queue.push(edge.b);
    }
  }
  const sizes = ids.map((id) => measure(graph.nodes.get(id)));
  // A link that skips ranks runs through one waypoint per skipped rank, so it gets its own lane.
  const preds = ids.map(() => []);
  const succs = ids.map(() => []);
  const link = (a, b) => { preds[b].push(a); succs[a].push(b); };
  for (const edge of edges) {
    if (edge.back) continue;
    let from = edge.a;
    const middle = Math.floor((rank[edge.b] - rank[edge.a]) / 2);
    for (let r = rank[edge.a] + 1; r < rank[edge.b]; r += 1) {
      const v = rank.length;
      rank.push(r);
      preds.push([]);
      succs.push([]);
      const wide = edge.label && r - rank[edge.a] === middle ? edge.label.length * 6.4 + 12 : 10;
      sizes.push({ lines: [], w: wide, h: direction === 'LR' ? 18 : 10, virtual: true });
      edge.via.push(v);
      link(from, v);
      from = v;
    }
    link(from, edge.b);
  }
  const total = rank.length;
  const depth = Math.max(...rank) + 1;
  const layers = Array.from({ length: depth }, () => []);
  for (let i = 0; i < total; i += 1) layers[rank[i]].push(i);
  const position = new Array(total).fill(0);
  const fraction = (i) => {
    const layer = layers[rank[i]];
    return layer.length === 1 ? 0.5 : position[i] / (layer.length - 1);
  };
  layers.forEach((layer) => layer.forEach((i, p) => { position[i] = p; }));
  for (let pass = 0; pass < 6; pass += 1) {
    const down = pass % 2 === 0;
    const order = down ? layers.slice(1) : layers.slice(0, -1).reverse();
    for (const layer of order) {
      const bary = new Map(layer.map((i) => {
        const near = down ? preds[i] : succs[i];
        return [i, near.length ? near.reduce((sum, j) => sum + fraction(j), 0) / near.length : fraction(i)];
      }));
      layer.sort((p, q) => bary.get(p) - bary.get(q));
      layer.forEach((i, p) => { position[i] = p; });
    }
  }
  const across = direction === 'LR' ? (i) => sizes[i].h : (i) => sizes[i].w;
  const along = direction === 'LR' ? (i) => sizes[i].w : (i) => sizes[i].h;
  const gap = direction === 'LR' ? 20 : 26;
  const rankGap = direction === 'LR' ? 64 : 52;
  const center = new Array(total).fill(0);
  for (const layer of layers) {
    let cursor = 0;
    layer.forEach((i) => { center[i] = cursor + across(i) / 2; cursor += across(i) + gap; });
    const shift = (cursor - gap) / 2;
    layer.forEach((i) => { center[i] -= shift; });
  }
  // Pull each node toward its neighbours, keeping order and spacing: average of a left and a right packing.
  const settle = (layer, wanted) => {
    const k = layer.length;
    const min = (p) => (across(layer[p - 1]) + across(layer[p])) / 2 + gap;
    const ltr = new Array(k);
    const rtl = new Array(k);
    for (let p = 0; p < k; p += 1) ltr[p] = p ? Math.max(wanted[p], ltr[p - 1] + min(p)) : wanted[p];
    for (let p = k - 1; p >= 0; p -= 1) rtl[p] = p < k - 1 ? Math.min(wanted[p], rtl[p + 1] - min(p + 1)) : wanted[p];
    layer.forEach((i, p) => { center[i] = (ltr[p] + rtl[p]) / 2; });
  };
  for (let pass = 0; pass < 4; pass += 1) {
    const down = pass % 2 === 0;
    const order = down ? layers.slice(1) : layers.slice(0, -1).reverse();
    for (const layer of order) {
      settle(layer, layer.map((i) => {
        const near = down ? preds[i] : succs[i];
        return near.length ? near.reduce((sum, j) => sum + center[j], 0) / near.length : center[i];
      }));
    }
  }
  const layerSize = layers.map((layer) => Math.max(...layer.map(along)));
  const layerStart = [];
  let cursor = 0;
  for (let r = 0; r < depth; r += 1) { layerStart.push(cursor); cursor += layerSize[r] + rankGap; }
  const lowest = Math.min(...rank.map((_, i) => center[i] - across(i) / 2));
  const box = rank.map((r, i) => {
    const mid = layerStart[r] + layerSize[r] / 2;
    const cross = center[i] - lowest;
    const [cx, cy] = direction === 'LR' ? [mid, cross] : [cross, mid];
    return { id: ids[i], cx, cy, ...sizes[i], rank: r };
  });
  return { box, edges, direction, count: n };
}

// Cubic segments through a list of points, leaving and entering along the flow direction.
function smooth(points, direction) {
  let d = `M${points[0][0]} ${points[0][1]}`;
  for (let k = 1; k < points.length; k += 1) {
    const [x0, y0] = points[k - 1];
    const [x1, y1] = points[k];
    if (direction === 'LR') {
      const dx = (x1 - x0) / 2;
      d += ` C${round(x0 + dx)} ${y0} ${round(x1 - dx)} ${y1} ${x1} ${y1}`;
    } else {
      const dy = (y1 - y0) / 2;
      d += ` C${x0} ${round(y0 + dy)} ${x1} ${round(y1 - dy)} ${x1} ${y1}`;
    }
  }
  return d;
}

function flowSvg(graph, layout, alt, prefix) {
  const { box, edges, direction, count } = layout;
  const pad = 12;
  const routes = [];
  let loop = 0;
  for (const edge of edges) {
    const s = box[edge.a];
    const t = box[edge.b];
    if (!edge.back) {
      const start = direction === 'LR' ? [s.cx + s.w / 2, s.cy] : [s.cx, s.cy + s.h / 2];
      const end = direction === 'LR' ? [t.cx - t.w / 2, t.cy] : [t.cx, t.cy - t.h / 2];
      const points = [start, ...edge.via.map((v) => [box[v].cx, box[v].cy]), end];
      let label = null;
      if (edge.label) {
        if (edge.via.length) {
          const v = box[edge.via[Math.floor((edge.via.length - 1) / 2)]];
          label = [v.cx, v.cy];
        } else label = midpoint([start, ...control(start, end, direction), end]);
      }
      routes.push({ edge, points, label });
      continue;
    }
    const off = 34 + 12 * (loop % 4);
    loop += 1;
    const self = edge.a === edge.b ? 7 : 0;
    let p0; let p1; let p2; let p3;
    // A return loop runs outside everything in the ranks it spans, so it crosses no step.
    const lo = Math.min(s.rank, t.rank);
    const hi = Math.max(s.rank, t.rank);
    const span = box.filter((item) => item.rank >= lo && item.rank <= hi);
    if (direction === 'LR') {
      p0 = [s.cx - self, s.cy + s.h / 2]; p3 = [t.cx + self, t.cy + t.h / 2];
      const low = Math.max(...span.map((item) => item.cy + item.h / 2)) + off;
      p1 = [p0[0], low]; p2 = [p3[0], low];
    } else {
      p0 = [s.cx + s.w / 2, s.cy - self]; p3 = [t.cx + t.w / 2, t.cy + self];
      const far = Math.max(...span.map((item) => item.cx + item.w / 2)) + off;
      p1 = [far, p0[1]]; p2 = [far, p3[1]];
    }
    routes.push({ edge, points: [p0, p1, p2, p3], cubic: true, label: edge.label ? midpoint([p0, p1, p2, p3]) : null });
  }
  const xs = [];
  const ys = [];
  for (const item of box) { xs.push(item.cx - item.w / 2, item.cx + item.w / 2); ys.push(item.cy - item.h / 2, item.cy + item.h / 2); }
  for (const { points, edge, label } of routes) {
    for (const [x, y] of points) { xs.push(x); ys.push(y); }
    if (label) {
      const half = (edge.label.length * 6.4 + 10) / 2;
      xs.push(label[0] - half, label[0] + half); ys.push(label[1] - 10, label[1] + 10);
    }
  }
  const minX = Math.min(...xs) - pad;
  const minY = Math.min(...ys) - pad;
  const width = Math.max(...xs) + pad - minX;
  const height = Math.max(...ys) + pad - minY;
  const move = ([x, y]) => [round(x - minX), round(y - minY)];
  const arrow = `${prefix}-arrow`;
  const shapes = [node('defs', null, node('marker', {
    id: arrow, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse',
  }, node('path', { class: 'cv-arrowhead', d: 'M0 0 L10 5 L0 10 Z' })))];
  const name = (id) => graph.nodes.get(id).label.replace(/\n/g, ' ');
  for (const { edge, points, cubic } of routes) {
    const ends = edge.style === 'line' ? {} : { 'marker-end': `url(#${arrow})` };
    if (edge.style === 'both') ends['marker-start'] = `url(#${arrow})`;
    const local = points.map(move);
    const d = cubic ? `M${local[0].join(' ')} C${local[1].join(' ')} ${local[2].join(' ')} ${local[3].join(' ')}` : smooth(local, direction);
    shapes.push(node('path', { class: `cv-edge cv-edge-${edge.style}${edge.back ? ' cv-edge-back' : ''}`, d, ...ends },
      node('title', null, `${name(edge.from)} → ${name(edge.to)}${edge.label ? ` (${edge.label})` : ''}`)));
  }
  for (const { edge, label } of routes) {
    if (!label) continue;
    const [mx, my] = move(label);
    const w = edge.label.length * 6.4 + 10;
    shapes.push(node('g', { class: 'cv-edge-label' },
      node('rect', { x: round(mx - w / 2), y: round(my - 9), width: round(w), height: 18, rx: 4 }),
      node('text', { x: mx, y: round(my + 4), 'text-anchor': 'middle' }, edge.label)));
  }
  for (const item of box.slice(0, count)) {
    const [cx, cy] = move([item.cx, item.cy]);
    const { shape, label } = graph.nodes.get(item.id);
    let outline;
    if (shape === 'diamond') {
      outline = node('polygon', { points: `${cx},${round(cy - item.h / 2)} ${round(cx + item.w / 2)},${cy} ${cx},${round(cy + item.h / 2)} ${round(cx - item.w / 2)},${cy}` });
    } else if (shape === 'circle') {
      outline = node('circle', { cx, cy, r: round(item.w / 2) });
    } else {
      outline = node('rect', { x: round(cx - item.w / 2), y: round(cy - item.h / 2), width: item.w, height: item.h, rx: shape === 'round' ? round(Math.min(item.h / 2, 18)) : 6 });
    }
    const first = cy - ((item.lines.length - 1) * 16) / 2 + 4.5;
    shapes.push(node('g', { class: `cv-node cv-node-${shape}` },
      outline,
      node('text', { x: cx, y: round(first), 'text-anchor': 'middle' },
        item.lines.map((line, k) => node('tspan', { x: cx, dy: k ? 16 : 0 }, line))),
      node('title', null, label.replace(/\n/g, ' '))));
  }
  return svgRoot(width, height, alt, shapes);
}

function control(p0, p3, direction) {
  if (direction === 'LR') {
    const dx = (p3[0] - p0[0]) / 2;
    return [[p0[0] + dx, p0[1]], [p3[0] - dx, p3[1]]];
  }
  const dy = (p3[1] - p0[1]) / 2;
  return [[p0[0], p0[1] + dy], [p3[0], p3[1] - dy]];
}

function midpoint([p0, p1, p2, p3]) {
  return [(p0[0] + 3 * p1[0] + 3 * p2[0] + p3[0]) / 8, (p0[1] + 3 * p1[1] + 3 * p2[1] + p3[1]) / 8];
}

function buildFlow(source, _hint, mermaid = false) {
  const graph = parseFlow(source, mermaid);
  if (!graph) return null;
  const prefix = `cv${++serial}`;
  let layout;
  if (graph.direction) layout = layoutFlow(graph, graph.direction);
  else {
    // Pick the direction that needs the least shrinking in a chat column.
    const fit = (candidate) => {
      const xs = candidate.box.flatMap((item) => [item.cx - item.w / 2, item.cx + item.w / 2]);
      return Math.min(1, 600 / (Math.max(...xs) - Math.min(...xs) + 24));
    };
    const tall = layoutFlow(graph, 'TB');
    const wide = layoutFlow(graph, 'LR');
    const ranks = Math.max(...tall.box.map((item) => item.rank)) + 1;
    layout = ranks <= 4 && fit(wide) >= fit(tall) ? wide : tall;
  }
  const labelOf = (id) => graph.nodes.get(id).label.replace(/\n/g, ' ');
  const linked = new Set(graph.edges.flatMap((edge) => [edge.from, edge.to]));
  const steps = graph.nodes.size;
  const alt = `Flow diagram${graph.title ? `: ${graph.title}` : ''}. ${steps} ${steps === 1 ? 'step' : 'steps'}, ${graph.edges.length} ${graph.edges.length === 1 ? 'link' : 'links'}. `
    + graph.edges.slice(0, 12).map((edge) => `${labelOf(edge.from)} to ${labelOf(edge.to)}${edge.label ? ` (${edge.label})` : ''}`).join('; ')
    + (graph.edges.length > 12 ? '; …' : '') + (graph.edges.length ? '.' : [...graph.nodes.keys()].map(labelOf).join(', '));
  const rows = graph.edges.map((edge) => [labelOf(edge.from), labelOf(edge.to), edge.label || '']);
  for (const id of graph.nodes.keys()) if (!linked.has(id)) rows.push([labelOf(id), '', '']);
  return figure('flow', {
    title: graph.title,
    body: node('div', { class: 'cv-scroll', tabindex: 0, role: 'region', 'aria-label': graph.title || 'Flow diagram' },
      flowSvg(graph, layout, alt, prefix)),
    after: dataTable('Steps', ['From', 'To', 'When'], rows),
    alt,
  });
}

// ---------- sequence ----------

const SEQ_ARROW = /^(.+?)\s*(-->>|->>|-->|->|→)\s*[+-]?\s*([^:]+?)\s*(?::\s?(.*))?$/;
const PARTY_LIMIT = 12;
const STEP_LIMIT = 80;

export function parseSequence(source, mermaid = false) {
  let lines = source.split(/\r\n?|\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('%%') && !line.startsWith('//') && !line.startsWith('#'));
  if (mermaid) {
    if (!/^sequenceDiagram$/i.test(lines[0] ?? '')) return null;
    lines = lines.slice(1);
  }
  let title = '';
  const parties = new Map();
  const steps = [];
  const party = (raw, label) => {
    const id = clean(raw, 60);
    if (!id) throw new Error('empty participant');
    if (!parties.has(id)) {
      if (parties.size >= PARTY_LIMIT) throw new Error('too many participants');
      parties.set(id, { id, label: clean(label ?? id, 60), index: parties.size });
    } else if (label) parties.get(id).label = clean(label, 60);
    return id;
  };
  for (const line of lines) {
    if (steps.length >= STEP_LIMIT) return null;
    const setting = /^title\s*:?\s+(.+)$/i.exec(line);
    if (setting) { title = clean(setting[1], 120); continue; }
    const declared = /^(participant|actor)\s+(.+?)(?:\s+as\s+(.+))?$/i.exec(line);
    if (declared) { party(declared[2], declared[3]); continue; }
    const note = /^note\s+(?:(over|left of|right of)\s+)?([^:]+?)\s*:\s*(.+)$/i.exec(line);
    if (note) {
      const who = note[2].split(',').map((name) => party(name));
      steps.push({ kind: 'note', side: (note[1] ?? 'over').toLowerCase(), who, text: clean(note[3], 120) });
      continue;
    }
    if (/^(autonumber|activate|deactivate|loop|alt|else|opt|par|and|critical|break|rect|end|box)\b/i.test(line)) continue;
    const message = SEQ_ARROW.exec(line);
    if (!message) return null;
    const from = party(message[1]);
    const to = party(message[3]);
    steps.push({ kind: 'message', from, to, reply: message[2].startsWith('--'), text: clean(message[4] ?? '', 120) });
  }
  if (!steps.some((step) => step.kind === 'message')) return null;
  return { title, parties, steps };
}

function sequenceSvg(spec, alt, prefix) {
  const list = [...spec.parties.values()];
  const pad = 12;
  const colW = list.map((item) => Math.max(88, item.label.length * 7.2 + 26));
  const gaps = list.slice(1).map((_, i) => (colW[i] + colW[i + 1]) / 2 + 28);
  const width = (text) => Math.min(text.length, 60) * 6.6 + 24;
  for (const step of spec.steps) {
    if (step.kind !== 'message') continue;
    const a = spec.parties.get(step.from).index;
    const b = spec.parties.get(step.to).index;
    if (a === b) {
      if (a < gaps.length) gaps[a] = Math.max(gaps[a], width(step.text) + 40);
      continue;
    }
    const [lo, hi] = a < b ? [a, b] : [b, a];
    const need = width(step.text);
    const have = gaps.slice(lo, hi).reduce((sum, gap) => sum + gap, 0);
    if (need > have) for (let k = lo; k < hi; k += 1) gaps[k] += (need - have) / (hi - lo);
  }
  const x = [pad + colW[0] / 2];
  for (const gap of gaps) x.push(x.at(-1) + gap);
  const lastSelf = spec.steps.some((step) => step.kind === 'message' && step.from === step.to && spec.parties.get(step.from).index === list.length - 1);
  const extra = lastSelf ? Math.max(...spec.steps.filter((s) => s.kind === 'message' && s.from === s.to).map((s) => width(s.text) + 40)) : 0;
  const headH = 30;
  let y = pad + headH + 22;
  const arrow = `${prefix}-arrow`;
  const shapes = [node('defs', null, node('marker', {
    id: arrow, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse',
  }, node('path', { class: 'cv-arrowhead cv-arrowhead-strong', d: 'M0 0 L10 5 L0 10 Z' })))];
  const rows = [];
  let minX = 0;
  let maxX = x.at(-1) + colW.at(-1) / 2 + pad + extra;
  spec.steps.forEach((step, k) => {
    if (step.kind === 'note') {
      const xs = step.who.map((id) => x[spec.parties.get(id).index]);
      const w = Math.max(width(step.text), 80);
      let left = (Math.min(...xs) + Math.max(...xs)) / 2 - Math.max(w, Math.max(...xs) - Math.min(...xs) + 40) / 2;
      let span = Math.max(w, Math.max(...xs) - Math.min(...xs) + 40);
      if (step.side === 'left of') { left = Math.min(...xs) - 10 - w; span = w; }
      if (step.side === 'right of') { left = Math.max(...xs) + 10; span = w; }
      minX = Math.min(minX, left - pad);
      maxX = Math.max(maxX, left + span + pad);
      rows.push(node('g', { class: 'cv-note' },
        node('rect', { x: round(left), y: round(y - 14), width: round(span), height: 24, rx: 4 }),
        node('text', { x: round(left + span / 2), y: round(y + 2), 'text-anchor': 'middle' }, truncate(step.text, 60))));
      y += 34;
      return;
    }
    const a = x[spec.parties.get(step.from).index];
    const b = x[spec.parties.get(step.to).index];
    const name = (id) => spec.parties.get(id).label;
    const tip = node('title', null, `${k + 1}. ${name(step.from)} → ${name(step.to)}${step.text ? `: ${step.text}` : ''}`);
    const kind = `cv-msg${step.reply ? ' cv-msg-reply' : ''}`;
    if (a === b) {
      rows.push(node('path', { class: kind, d: `M${round(a)} ${round(y)} H${round(a + 32)} V${round(y + 18)} H${round(a + 2)}`, 'marker-end': `url(#${arrow})` }, tip));
      if (step.text) rows.push(node('text', { class: 'cv-msg-label', x: round(a + 38), y: round(y + 13) }, truncate(step.text, 60)));
      y += 44;
      return;
    }
    const dir = b > a ? 1 : -1;
    rows.push(node('line', { class: kind, x1: round(a), y1: round(y), x2: round(b - dir * 2), y2: round(y), 'marker-end': `url(#${arrow})` }, tip));
    if (step.text) rows.push(node('text', { class: 'cv-msg-label', x: round((a + b) / 2), y: round(y - 6), 'text-anchor': 'middle' }, truncate(step.text, 60)));
    y += 38;
  });
  const bottom = y - 10;
  list.forEach((item, i) => {
    shapes.push(node('line', { class: 'cv-life', x1: round(x[i]), x2: round(x[i]), y1: pad + headH, y2: round(bottom) }));
    shapes.push(node('g', { class: `cv-actor cv-c${i % PALETTE}` },
      node('rect', { x: round(x[i] - colW[i] / 2), y: pad, width: round(colW[i]), height: headH, rx: 6 }),
      node('text', { x: round(x[i]), y: pad + 19, 'text-anchor': 'middle' }, truncate(item.label, 30)),
      item.label.length > 30 ? node('title', null, item.label) : null));
  });
  shapes.push(...rows);
  const shift = -minX;
  const body = shift ? [node('g', { transform: `translate(${round(shift)} 0)` }, shapes.slice(1))] : shapes.slice(1);
  return svgRoot(maxX + shift, bottom + pad, alt, shapes[0], body);
}

function buildSequence(source, _hint, mermaid = false) {
  const spec = parseSequence(source, mermaid);
  if (!spec) return null;
  const prefix = `cv${++serial}`;
  const name = (id) => spec.parties.get(id).label;
  const messages = spec.steps.filter((step) => step.kind === 'message');
  const alt = `Sequence diagram${spec.title ? `: ${spec.title}` : ''}. ${messages.length} ${messages.length === 1 ? 'message' : 'messages'} between ${[...spec.parties.values()].map((p) => p.label).join(', ')}. `
    + messages.slice(0, 12).map((step, k) => `${k + 1}. ${name(step.from)} to ${name(step.to)}${step.text ? `: ${step.text}` : ''}`).join('; ')
    + (messages.length > 12 ? '; …' : '') + '.';
  const rows = spec.steps.map((step, k) => (step.kind === 'note'
    ? [String(k + 1), step.who.map(name).join(', '), '', `Note: ${step.text}`]
    : [String(k + 1), name(step.from), name(step.to), step.text]));
  return figure('sequence', {
    title: spec.title,
    body: node('div', { class: 'cv-scroll', tabindex: 0, role: 'region', 'aria-label': spec.title || 'Sequence diagram' },
      sequenceSvg(spec, alt, prefix)),
    after: dataTable('Messages', ['#', 'From', 'To', 'Message'], rows),
    alt,
  });
}

// ---------- timeline ----------

const STATES = { done: 'done', x: 'done', '✓': 'done', now: 'now', '>': 'now', next: 'next', ' ': 'next', '': 'next', todo: 'next' };

export function parseTimeline(source) {
  const { found, rest } = settings(textLines(source), ['title']);
  if (!rest.length || rest.length > 60) return null;
  const items = rest.map((line) => {
    let text = line.replace(/^[-*]\s+/, '');
    let state = '';
    const mark = /^\[([^\]]{0,4})\]\s*/.exec(text);
    if (mark && Object.hasOwn(STATES, mark[1].toLowerCase())) { state = STATES[mark[1].toLowerCase()]; text = text.slice(mark[0].length); }
    const [main, ...more] = text.split(/\s+\|\s+/);
    const at = main.search(/:\s/);
    return {
      state,
      when: at > 0 ? clean(main.slice(0, at), 40) : '',
      what: clean(at > 0 ? main.slice(at + 1) : main, 160),
      detail: clean(more.join(' | '), 240),
    };
  });
  if (items.some((item) => !item.what)) return null;
  return { title: clean(found.title, 120), items };
}

function buildTimeline(source) {
  const spec = parseTimeline(source);
  if (!spec) return null;
  const said = { done: 'done', now: 'in progress', next: 'not started' };
  const alt = `Timeline${spec.title ? `: ${spec.title}` : ''}. `
    + spec.items.map((item) => `${item.when ? `${item.when}, ` : ''}${item.what}${item.state ? ` (${said[item.state]})` : ''}`).join('; ') + '.';
  return figure('timeline', {
    title: spec.title,
    body: node('ol', { class: 'cv-timeline' }, spec.items.map((item) => node('li', { class: 'cv-tl', 'data-state': item.state || null },
      node('span', { class: 'cv-tl-dot', 'aria-hidden': 'true' }),
      node('div', { class: 'cv-tl-body' },
        item.when ? node('span', { class: 'cv-tl-when' }, item.when) : null,
        node('span', { class: 'cv-tl-what' }, item.what),
        item.state ? node('span', { class: 'cv-sr' }, ` (${said[item.state]})`) : null,
        item.detail ? node('span', { class: 'cv-tl-detail' }, item.detail) : null)))),
    alt,
  });
}

// ---------- compare and tables ----------

const YES = /^(yes|y|true|✓|✔|✅)$/i;
const NO = /^(no|n|false|✗|✘|❌|x)$/i;
const PARTIAL = /^(partial|partly|some|~|◐)$/i;

function cells(line) {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);
  return text.split('|').map((cell) => clean(cell, 200));
}

const SEPARATOR = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/;

export function parseTable(lines) {
  const rows = lines.filter((line) => !SEPARATOR.test(line.trim())).map(cells);
  if (rows.length < 2 || rows.length > 41) return null;
  // A header with one cell fewer than the rows leaves the corner over the criteria empty.
  const width = Math.max(...rows.map((row) => row.length));
  if (width < 2 || width > 8) return null;
  const head = rows[0].length === width - 1 ? ['', ...rows[0]] : rows[0];
  return { head, rows: rows.slice(1).map((row) => Array.from({ length: width }, (_, i) => row[i] ?? '')) };
}

function markCell(text, tag, attrs) {
  const tone = YES.test(text) ? 'yes' : NO.test(text) ? 'no' : PARTIAL.test(text) ? 'partial' : null;
  if (!tone) return node(tag, attrs, text);
  const glyph = { yes: '✓', no: '✗', partial: '◐' }[tone];
  const word = { yes: 'Yes', no: 'No', partial: 'Partial' }[tone];
  const spelled = /^(yes|no|true|false|partial|partly|some)$/i.test(text);
  return node(tag, { ...attrs, 'data-tone': tone },
    node('span', { 'aria-hidden': 'true', class: 'cv-mark' }, glyph),
    spelled ? node('span', null, ` ${text}`) : node('span', { class: 'cv-sr' }, word));
}

export function tableTree(table, label) {
  return node('div', { class: 'cv-scroll', tabindex: 0, role: 'region', 'aria-label': label || 'Table' },
    node('table', { class: 'cv-table cv-compare-table' },
      node('thead', null, node('tr', null, table.head.map((head) => node('th', { scope: 'col' }, head)))),
      node('tbody', null, table.rows.map((row) => node('tr', null,
        row.map((cell, i) => (i === 0 ? node('th', { scope: 'row' }, cell) : markCell(cell, 'td', {}))))))));
}

function buildCompare(source) {
  const { found, rest } = settings(textLines(source), ['title']);
  const table = parseTable(rest);
  if (!table) return null;
  const title = clean(found.title, 120);
  const options = table.head.slice(1).filter(Boolean);
  const alt = `Comparison${title ? `: ${title}` : ''} of ${options.join(', ')} across ${table.rows.length} ${table.rows.length === 1 ? 'row' : 'rows'}.`;
  return figure('compare', { title, body: tableTree(table, title || 'Comparison'), alt });
}

// ---------- stats ----------

export function parseStats(source) {
  const { found, rest } = settings(textLines(source), ['title']);
  if (!rest.length || rest.length > 12) return null;
  const tiles = [];
  for (const line of rest) {
    const at = line.indexOf(':');
    if (at <= 0) return null;
    const [value, delta = '', ...note] = line.slice(at + 1).split('|').map((part) => clean(part, 60));
    if (!value) return null;
    const share = /^(\d+(?:\.\d+)?)\s*%$/.exec(value);
    const part = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(value);
    let meter = null;
    if (share && Number(share[1]) <= 100) meter = Number(share[1]) / 100;
    else if (part && Number(part[2]) > 0) meter = Math.min(1, Number(part[1]) / Number(part[2]));
    tiles.push({
      label: clean(line.slice(0, at).replace(/^[-*]\s+/, ''), 60),
      value: clean(value, 24),
      delta,
      tone: /^[+▲↑]/.test(delta) ? 'up' : /^[-−▼↓]/.test(delta) ? 'down' : null,
      note: clean(note.join(' | '), 80),
      meter,
    });
  }
  return { title: clean(found.title, 120), tiles };
}

function buildStats(source) {
  const spec = parseStats(source);
  if (!spec) return null;
  const alt = `Key figures${spec.title ? `: ${spec.title}` : ''}. `
    + spec.tiles.map((tile) => `${tile.label} ${tile.value}${tile.delta ? ` (${tile.delta})` : ''}`).join('; ') + '.';
  return figure('stats', {
    title: spec.title,
    body: node('ul', { class: 'cv-stats' }, spec.tiles.map((tile) => node('li', { class: 'cv-stat' },
      node('span', { class: 'cv-stat-label' }, tile.label),
      node('span', { class: 'cv-stat-value' }, tile.value),
      tile.meter === null ? null : node('svg', { class: 'cv-meter', viewBox: '0 0 100 6', preserveAspectRatio: 'none', 'aria-hidden': 'true' },
        node('rect', { class: 'cv-meter-track', x: 0, y: 0, width: 100, height: 6, rx: 3 }),
        node('rect', { class: 'cv-meter-fill', x: 0, y: 0, width: round(tile.meter * 100), height: 6, rx: 3 })),
      tile.delta ? node('span', { class: 'cv-stat-delta', 'data-tone': tile.tone },
        tile.tone ? node('span', { 'aria-hidden': 'true' }, tile.tone === 'up' ? '▲ ' : '▼ ') : null, tile.delta.replace(/^[▲▼↑↓]\s*/, '')) : null,
      tile.note ? node('span', { class: 'cv-stat-note' }, tile.note) : null))),
    alt,
  });
}

// ---------- svg ----------

// Elements that could run script, load something, or change the page: any of these rejects the block.
const SVG_DENY = new Set(['script', 'foreignobject', 'style', 'image', 'a', 'use', 'animate', 'animatemotion',
  'animatetransform', 'animatecolor', 'set', 'iframe', 'object', 'embed', 'feimage', 'handler', 'listener', 'discard',
  'audio', 'video', 'canvas', 'link', 'meta', 'base', 'html', 'body', 'filter', 'switch', 'cursor', 'font', 'font-face']);
const STYLE_PROPS = new Set(['fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap',
  'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit', 'opacity', 'font-size', 'font-family',
  'font-weight', 'font-style', 'text-anchor', 'stop-color', 'stop-opacity', 'letter-spacing', 'dominant-baseline']);
const SVG_TAG_CASE = new Map([...SVG_TAGS].map((tag) => [tag.toLowerCase(), tag]));
const SVG_NODE_LIMIT = 2000;
const SVG_DEPTH_LIMIT = 24;

class Reject extends Error {}

function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi, (whole, entity) => {
    const named = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[entity.toLowerCase()];
    if (named) return named;
    if (entity[0] === '#') {
      const code = entity[1].toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
      if (code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) return String.fromCodePoint(code);
    }
    throw new Reject('unknown entity');
  });
}

// A strict reader for the XML subset SVG drawings use. No DTD, no CDATA, no processing instructions.
export function readXml(source) {
  const text = source.trim().replace(/^<\?xml[^?]*\?>\s*/, '');
  const root = { tag: '#root', attrs: {}, children: [] };
  const stack = [root];
  let count = 0;
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    const end = lt === -1 ? text.length : lt;
    if (end > i) {
      const chunk = text.slice(i, end);
      if (chunk.trim()) stack.at(-1).children.push(decode(chunk));
    }
    if (lt === -1) break;
    if (text.startsWith('<!--', lt)) {
      const close = text.indexOf('-->', lt + 4);
      if (close === -1) throw new Reject('open comment');
      i = close + 3;
      continue;
    }
    if (text[lt + 1] === '!' || text[lt + 1] === '?') throw new Reject('declarations are not allowed');
    if (text[lt + 1] === '/') {
      const close = /^<\/([A-Za-z][\w:.-]*)\s*>/.exec(text.slice(lt, lt + 200));
      if (!close || stack.length < 2 || stack.at(-1).tag !== close[1]) throw new Reject('mismatched close');
      stack.pop();
      i = lt + close[0].length;
      continue;
    }
    const open = /^<([A-Za-z][\w:.-]*)/.exec(text.slice(lt, lt + 200));
    if (!open) throw new Reject('bad tag');
    const element = { tag: open[1], attrs: {}, children: [] };
    let at = lt + open[0].length;
    const attribute = /\s+([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
    const finish = /\s*(\/?)>/y;
    for (;;) {
      finish.lastIndex = at;
      const done = finish.exec(text);
      if (done) {
        at = finish.lastIndex;
        if (++count > SVG_NODE_LIMIT || stack.length > SVG_DEPTH_LIMIT) throw new Reject('too large');
        stack.at(-1).children.push(element);
        if (!done[1]) stack.push(element);
        break;
      }
      attribute.lastIndex = at;
      const pair = attribute.exec(text);
      if (!pair) throw new Reject('bad attribute');
      if (Object.hasOwn(element.attrs, pair[1])) throw new Reject('duplicate attribute');
      element.attrs[pair[1]] = decode(pair[2] ?? pair[3]);
      at = attribute.lastIndex;
    }
    i = at;
  }
  if (stack.length !== 1) throw new Reject('unclosed element');
  return root;
}

const COLOR_ATTRS = new Set(['fill', 'stroke', 'stop-color', 'clip-path', 'mask', 'marker-start', 'marker-mid', 'marker-end']);

function cleanValue(name, value, prefix) {
  if (value.length > 20_000) throw new Reject('value too long');
  if (/[\\<>`]|&#|javascript:|data:|expression\s*\(|@import/i.test(value)) throw new Reject('unsafe value');
  if (/url\s*\(/i.test(value)) {
    const local = /^url\(\s*['"]?#([A-Za-z_][\w.-]{0,63})['"]?\s*\)$/.exec(value.trim());
    if (!local || !COLOR_ATTRS.has(name)) throw new Reject('external url()');
    return `url(#${prefix}-${local[1]})`;
  }
  return value;
}

function sanitizeElement(element, prefix, depth) {
  if (typeof element === 'string') return element.slice(0, 2000);
  const lower = element.tag.toLowerCase();
  const local = lower.includes(':') ? lower.split(':').pop() : lower;
  if (SVG_DENY.has(local)) throw new Reject(`${element.tag} is not allowed`);
  const tag = lower.includes(':') ? null : SVG_TAG_CASE.get(lower);
  if (!tag) return null; // metadata, editor namespaces and other inert extras are dropped
  const attrs = {};
  for (const [rawName, rawValue] of Object.entries(element.attrs)) {
    const name = rawName.trim();
    const lowerName = name.toLowerCase();
    if (lowerName.startsWith('on')) throw new Reject('event handler');
    if (lowerName === 'href' || lowerName.endsWith(':href')) throw new Reject('links are not allowed');
    if (lowerName === 'style') {
      for (const declaration of rawValue.split(';')) {
        const colon = declaration.indexOf(':');
        if (colon < 0) { if (declaration.trim()) throw new Reject('bad style'); continue; }
        const prop = declaration.slice(0, colon).trim().toLowerCase();
        const value = declaration.slice(colon + 1).trim();
        if (STYLE_PROPS.has(prop) && value && !(prop in attrs)) attrs[prop] = cleanValue(prop, value, prefix);
        else if (/url\s*\(|expression|javascript:|@import|\\/i.test(value)) throw new Reject('unsafe style');
      }
      continue;
    }
    if (lowerName === 'id') {
      if (/^[A-Za-z_][\w.-]{0,63}$/.test(rawValue)) attrs.id = `${prefix}-${rawValue}`;
      continue;
    }
    if (!SVG_ATTRS.has(name) || name === 'class' || name === 'role' || name.startsWith('aria-')) continue;
    attrs[name] = cleanValue(name, rawValue, prefix);
  }
  const children = [];
  for (const child of element.children) {
    if (typeof child !== 'string' && depth >= SVG_DEPTH_LIMIT) throw new Reject('too deep');
    const kept = sanitizeElement(child, prefix, depth + 1);
    if (kept !== null) children.push(kept);
  }
  // Text belongs in text, tspan, title and desc only.
  const keepsText = ['text', 'tspan', 'title', 'desc'].includes(tag);
  return { tag, attrs, children: children.filter((child) => typeof child !== 'string' || keepsText) };
}

export function sanitizeSvg(source) {
  try {
    const root = readXml(source);
    const top = root.children.filter((child) => typeof child !== 'string');
    if (root.children.some((child) => typeof child === 'string') || top.length !== 1 || top[0].tag.toLowerCase() !== 'svg') return null;
    const prefix = `cv${++serial}`;
    const svg = sanitizeElement(top[0], prefix, 0);
    const { attrs } = svg;
    for (const name of ['width', 'height']) {
      if (attrs[name] !== undefined && !(Number.parseFloat(attrs[name]) > 0 && Number.parseFloat(attrs[name]) <= 4000)) delete attrs[name];
    }
    if (!attrs.viewBox && !(attrs.width && attrs.height)) return null;
    if (!attrs.viewBox) attrs.viewBox = `0 0 ${Number.parseFloat(attrs.width)} ${Number.parseFloat(attrs.height)}`;
    const named = svg.children.find((child) => typeof child !== 'string' && child.tag === 'title');
    const label = named ? clean(named.children.filter((c) => typeof c === 'string').join(' '), 160) : '';
    svg.attrs = { ...attrs, class: 'cv-svg cv-drawn', role: 'img', 'aria-label': label ? `Drawing: ${label}` : 'Drawing' };
    return svg;
  } catch (error) {
    if (error instanceof Reject) return null;
    throw error;
  }
}

function buildSvg(source) {
  const svg = sanitizeSvg(source);
  if (!svg) return null;
  return figure('svg', { body: svg, alt: svg.attrs['aria-label'] });
}

const BUILDERS = {
  chart: buildChart,
  flow: (source, hint) => buildFlow(source, hint, false),
  sequence: (source, hint) => buildSequence(source, hint, false),
  mermaid: (source) => buildFlow(source, undefined, true) ?? buildSequence(source, undefined, true),
  timeline: buildTimeline,
  compare: buildCompare,
  stats: buildStats,
  svg: buildSvg,
};
