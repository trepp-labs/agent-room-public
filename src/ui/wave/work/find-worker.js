export function findOffsets(texts, { query, regex, matchCase }) {
  const pattern = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(pattern, matchCase ? 'gu' : 'giu');
  return texts.map((text) => {
    const offsets = [];
    for (const match of text.matchAll(re)) offsets.push(match.index, match.index + match[0].length);
    return Uint32Array.from(offsets);
  });
}

export function findInText(texts, options) {
  return findOffsets(texts, options).map((offsets) => Array.from({ length: offsets.length / 2 }, (_, i) => [offsets[2 * i], offsets[2 * i + 1]]));
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = ({ data: { texts, options } }) => {
    try {
      const matches = findOffsets(texts, options);
      self.postMessage({ matches }, matches.map((offsets) => offsets.buffer));
    }
    catch { self.postMessage({ error: 'Invalid regular expression.' }); }
  };
}
