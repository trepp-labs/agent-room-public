// A small YAML reader for our config files: maps, lists, nested blocks, flow lists, quotes.
// It is not a general parser. Config that needs more than this should stay this simple.

function stripComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return text.slice(0, i);
  }
  return text;
}

function splitFlow(inner) {
  const parts = [];
  let current = '';
  let quote = null;
  for (const ch of inner) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseScalar(raw) {
  const text = raw.trim();
  if (text === 'null' || text === '~' || text === '') return null;
  if (text === 'true') return true;
  if (text === 'false') return false;
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    return inner ? splitFlow(inner).map(parseScalar) : [];
  }
  return text;
}

function splitKey(text) {
  const idx = text.indexOf(':');
  if (idx === -1) throw new Error(`expected "key: value" but got "${text}"`);
  const key = text.slice(0, idx).trim();
  if (!key) throw new Error(`empty key in "${text}"`);
  const rest = text.slice(idx + 1).trim();
  return { key, raw: rest, hasValue: rest.length > 0 };
}

function preprocess(source) {
  const lines = [];
  for (const [number, rawLine] of source.split(/\r?\n/).entries()) {
    if (rawLine.includes('\t')) throw new Error(`tabs are not allowed in config (line ${number + 1})`);
    const indent = rawLine.match(/^ */)?.[0].length ?? 0;
    const text = stripComment(rawLine.slice(indent)).trim();
    if (!text) continue;
    lines.push({ indent, text, line: number + 1 });
  }
  return lines;
}

function parseBlock(lines, index, indent) {
  if (index >= lines.length || lines[index].indent < indent) return { value: null, index };
  if (lines[index].text.startsWith('- ')) return parseList(lines, index, lines[index].indent);
  return parseMap(lines, index, lines[index].indent);
}

function parseList(lines, index, indent) {
  const list = [];
  while (index < lines.length && lines[index].indent === indent && lines[index].text.startsWith('- ')) {
    const content = lines[index].text.slice(2).trim();
    index++;
    if (!content) {
      const nested = parseBlock(lines, index, indent + 1);
      list.push(nested.value);
      index = nested.index;
      continue;
    }
    if (content.includes(':')) {
      const item = {};
      index = assignKey(item, content, lines, index, indent);
      while (index < lines.length && lines[index].indent > indent && !lines[index].text.startsWith('- ')) {
        const keyLine = lines[index].text;
        const keyIndent = lines[index].indent;
        index++;
        index = assignKey(item, keyLine, lines, index, keyIndent);
      }
      list.push(item);
      continue;
    }
    list.push(parseScalar(content));
  }
  return { value: list, index };
}

function assignKey(obj, text, lines, index, keyIndent) {
  const { key, raw, hasValue } = splitKey(text);
  if (Object.prototype.hasOwnProperty.call(obj, key)) throw new Error(`duplicate key "${key}"`);
  if (hasValue) {
    obj[key] = parseScalar(raw);
    return index;
  }
  if (index < lines.length && lines[index].indent > keyIndent) {
    const nested = parseBlock(lines, index, lines[index].indent);
    obj[key] = nested.value;
    return nested.index;
  }
  obj[key] = null;
  return index;
}

function parseMap(lines, index, indent) {
  const map = {};
  while (index < lines.length && lines[index].indent === indent && !lines[index].text.startsWith('- ')) {
    const text = lines[index].text;
    index++;
    index = assignKey(map, text, lines, index, indent);
  }
  return { value: map, index };
}

export function parseYaml(source) {
  const lines = preprocess(String(source));
  if (!lines.length) return null;
  const { value, index } = parseBlock(lines, 0, lines[0].indent);
  if (index !== lines.length) {
    throw new Error(`config could not be read near line ${lines[index].line}`);
  }
  return value;
}
