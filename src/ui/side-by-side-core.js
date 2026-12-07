// Side by side: pure helpers shared by the page (side-by-side.js) and the route
// (src/api/extra/side-by-side.js). No DOM, no network, no model call. Everything here is local
// arithmetic on text Warren already has, so the summary costs nothing and leaks nothing.

export const MIN_SEATS = 2;
export const MAX_SEATS = 8;
export const TASK_MAX = 8000;

const STOP = new Set(`a about above after again all also am an and any are as at be because been before
being below between both but by can could did do does doing done down during each else even every few
for from further get got had has have having he her here hers him his how however i if in into is it its
itself just let like make made may me might more most much must my need no nor not now of off on once
one only or other our out over own per please same she should so some such than that the their them
then there these they this those through to too under until up upon us use used using very via want
was we well were what when where which while who whom why will with without would yes yet you your
able sure thing things way ways really still lot lots also etc time times add put`.split(/\s+/));

const NUMBER = /(?<![\w.])-?\d+(?:[.,]\d+)?%?(?![\w])/g;

// Lower-case content words of three letters or more, stopwords out, light plural folding so
// "tests" and "test" count as one term.
export function terms(text) {
  const out = [];
  for (const raw of String(text ?? '').toLowerCase().match(/[a-z][a-z0-9_'-]{2,}/g) ?? []) {
    const word = raw.replace(/'s$/, '').replace(/^[-']+|[-']+$/g, '');
    if (word.length < 3 || STOP.has(word)) continue;
    out.push(word.length > 4 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word);
  }
  return out;
}

export function numbersIn(text) {
  return [...new Set(String(text ?? '').match(NUMBER) ?? [])];
}

function counts(list) {
  const map = new Map();
  for (const item of list) map.set(item, (map.get(item) ?? 0) + 1);
  return map;
}

// Most used first; a tie keeps the order the words first appeared in (sort is stable).
function top(map, limit) {
  return [...map].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([word]) => word);
}

function jaccard(a, b) {
  if (!a.size && !b.size) return 1;
  let both = 0;
  for (const item of a) if (b.has(item)) both += 1;
  return both / (a.size + b.size - both);
}

function wordCount(text) {
  return (String(text ?? '').match(/\S+/g) ?? []).length;
}

const listOf = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

// answers: [{ seat, name?, text }]. Only answers with text count. Returns where they agree and
// differ: terms every answer uses, terms most use, each answer's own terms, numbers that disagree,
// pairwise overlap (0..1), and the answer closest to all the others.
export function compareAnswers(answers) {
  const rows = (answers ?? []).filter((row) => row && typeof row.text === 'string' && row.text.trim())
    .map((row) => {
      const list = terms(row.text);
      return { seat: row.seat, name: row.name ?? row.seat, list, set: new Set(list), freq: counts(list),
        numbers: numbersIn(row.text), words: wordCount(row.text), code: /```|^ {4}\S/m.test(row.text) };
    });
  const result = {
    count: rows.length, shared: [], mostly: [], unique: {}, numbers: {}, numbersDiffer: false,
    similarity: [], closest: null, words: {}, code: {}, lines: [],
  };
  if (!rows.length) return result;
  for (const row of rows) {
    result.words[row.seat] = row.words;
    result.code[row.seat] = row.code;
    result.numbers[row.seat] = row.numbers;
  }
  if (rows.length < 2) return result;

  const docFreq = new Map();
  const totalFreq = new Map();
  for (const row of rows) {
    for (const word of row.set) docFreq.set(word, (docFreq.get(word) ?? 0) + 1);
    for (const [word, n] of row.freq) totalFreq.set(word, (totalFreq.get(word) ?? 0) + n);
  }
  const pick = (test, limit) => top(new Map([...totalFreq].filter(([word]) => test(docFreq.get(word)))), limit);
  result.shared = pick((n) => n === rows.length, 8);
  result.mostly = rows.length > 2 ? pick((n) => n > rows.length / 2 && n < rows.length, 6) : [];
  for (const row of rows) {
    result.unique[row.seat] = top(new Map([...row.freq].filter(([word]) => docFreq.get(word) === 1)), 5);
  }

  const numberSets = rows.map((row) => row.numbers.slice().sort().join('|'));
  result.numbersDiffer = rows.some((row) => row.numbers.length) && new Set(numberSets).size > 1;

  const mean = new Map(rows.map((row) => [row.seat, 0]));
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      const score = Math.round(jaccard(rows[i].set, rows[j].set) * 100) / 100;
      result.similarity.push({ a: rows[i].seat, b: rows[j].seat, score });
      mean.set(rows[i].seat, mean.get(rows[i].seat) + score);
      mean.set(rows[j].seat, mean.get(rows[j].seat) + score);
    }
  }
  let best = null;
  for (const row of rows) {
    const score = mean.get(row.seat) / (rows.length - 1);
    if (!best || score > best.score) best = { seat: row.seat, name: row.name, score: Math.round(score * 100) / 100 };
  }
  // Two answers are equally "closest" to each other, so naming one would be noise.
  result.closest = rows.length > 2 ? best : null;

  const scores = result.similarity.map((pair) => pair.score);
  const avg = scores.reduce((sum, n) => sum + n, 0) / scores.length;
  const lines = [];
  lines.push(avg >= 0.5 ? 'The answers mostly agree.' : avg >= 0.25 ? 'The answers partly overlap.' : 'The answers go different ways.');
  if (result.shared.length) lines.push(`All ${rows.length} talk about ${listOf(result.shared.slice(0, 5))}.`);
  for (const row of rows) {
    const own = result.unique[row.seat];
    if (own.length) lines.push(`Only ${row.name} brings up ${listOf(own.slice(0, 3))}.`);
  }
  if (result.numbersDiffer) {
    lines.push(`The numbers differ: ${rows.map((row) => `${row.name} ${row.numbers.slice(0, 4).join(', ') || 'none'}`).join('; ')}.`);
  }
  const withCode = rows.filter((row) => row.code);
  if (withCode.length && withCode.length < rows.length) lines.push(`Code from ${listOf(withCode.map((row) => row.name))} only.`);
  const lengths = rows.map((row) => row.words);
  if (Math.max(...lengths) >= 3 * Math.max(1, Math.min(...lengths))) {
    const long = rows.reduce((a, b) => (b.words > a.words ? b : a));
    const short = rows.reduce((a, b) => (b.words < a.words ? b : a));
    lines.push(`${long.name} is the longest (${long.words} words); ${short.name} the shortest (${short.words}).`);
  }
  if (result.closest) lines.push(`${result.closest.name} is closest to the others.`);
  result.lines = lines;
  return result;
}

// "850 ms", "2.4 s", "1 min 5 s". Never negative.
export function formatMs(ms) {
  const n = Math.max(0, Math.round(Number(ms) || 0));
  if (n < 1000) return `${n} ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)} s`;
  const min = Math.floor(n / 60_000);
  const sec = Math.round((n % 60_000) / 1000);
  return sec ? `${min} min ${sec} s` : `${min} min`;
}

// Reads Server-Sent Events from a fetch body. Feed text in; get whole events back plus the rest.
export function parseSse(buffer) {
  const events = [];
  const blocks = String(buffer).replace(/\r\n/g, '\n').split('\n\n');
  const rest = blocks.pop();
  for (const block of blocks) {
    const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
    if (!data) continue;
    try { events.push(JSON.parse(data)); } catch { /* a malformed frame is skipped, never fatal */ }
  }
  return { events, rest };
}

// The page state: one column per seat. applyEvent folds one stream event into it and returns
// a new state, so the page and the tests share one reducer.
export function emptyRun() {
  return { id: null, text: '', seats: [], columns: {}, pick: null, done: false, summary: null };
}

export function applyEvent(state, event) {
  if (!event || typeof event !== 'object') return state;
  const next = { ...state, columns: { ...state.columns } };
  const column = (seat) => {
    const prev = next.columns[seat] ?? { seat, name: seat, status: 'waiting', text: '', ms: null, startedAt: null };
    next.columns[seat] = { ...prev };
    return next.columns[seat];
  };
  switch (event.type) {
    case 'open': {
      const run = event.run ?? {};
      next.id = run.id ?? null;
      next.text = run.text ?? '';
      next.seats = (run.lanes ?? []).map((lane) => lane.seat);
      next.columns = {};
      for (const lane of run.lanes ?? []) {
        next.columns[lane.seat] = {
          seat: lane.seat, name: lane.name ?? lane.seat, color: lane.color ?? null,
          status: lane.status ?? 'waiting', text: lane.text ?? '', ms: lane.ms ?? null,
          startedAt: lane.startedAt ?? null, error: lane.error ?? null, chatId: lane.chatId ?? null,
        };
      }
      next.pick = run.pick ?? null;
      next.done = Boolean(run.finishedAt);
      next.summary = run.summary ?? null;
      return next;
    }
    case 'seat.start': {
      const col = column(event.seat);
      col.status = 'running';
      col.startedAt = event.at ?? col.startedAt;
      return next;
    }
    case 'token': {
      const col = column(event.seat);
      col.status = 'running';
      col.text += String(event.text ?? '');
      return next;
    }
    case 'seat.done': {
      const col = column(event.seat);
      col.status = 'done';
      col.text = typeof event.text === 'string' ? event.text : col.text;
      col.ms = event.ms ?? col.ms;
      return next;
    }
    case 'seat.error': {
      const col = column(event.seat);
      col.status = 'failed';
      col.error = String(event.error ?? 'failed');
      col.ms = event.ms ?? col.ms;
      return next;
    }
    case 'done':
      next.done = true;
      next.summary = event.summary ?? next.summary;
      return next;
    case 'pick':
      next.pick = event.pick ?? null;
      return next;
    default:
      return state;
  }
}

// Which seat a number key picks: "1" is the first column. Only finished answers can be picked.
export function seatForKey(state, key) {
  if (!/^[1-9]$/.test(String(key))) return null;
  const seat = state.seats[Number(key) - 1];
  return seat && state.columns[seat]?.status === 'done' ? seat : null;
}
