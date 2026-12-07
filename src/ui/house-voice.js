// One short line from the house. Speak it through the voice path the ritual
// already returns, when that path is present. Post the same line into the room
// transcript. The room does not speak as Warren, and the line names nobody.

export const LINE_LIMIT = 160;
export const VOICE_PATH = '/api/voice/speak';
export const VOICE_AGENT = 'grok';

export function shortHouseLine(text) {
  if (typeof text !== 'string') return '';
  return text.replaceAll('\0', ' ').replace(/\s+/g, ' ').trim().slice(0, LINE_LIMIT);
}

// speak is the page voice. A missing path, a missing speak, or any other path leaves the line unspoken.
export async function speakHouseLine(line, { speak, voice } = {}) {
  const text = shortHouseLine(line);
  if (!text || voice?.path !== VOICE_PATH || voice?.agent !== VOICE_AGENT || typeof speak !== 'function') {
    return false;
  }
  await speak(VOICE_AGENT, text);
  return true;
}

// The room transcript is the message log. The line is TOP DAWG's.
export function postHouseLine(line, transcript) {
  const text = shortHouseLine(line);
  if (!text || typeof transcript?.append !== 'function') return null;
  const doc = transcript.ownerDocument ?? globalThis.document;
  if (typeof doc?.createElement !== 'function') return null;
  const article = doc.createElement('article');
  article.className = 'msg agent house-voice';
  article.dataset.speaker = 'TOP DAWG';
  const who = doc.createElement('b');
  who.textContent = 'TOP DAWG';
  const paragraph = doc.createElement('p');
  paragraph.textContent = text;
  article.append(who, paragraph);
  transcript.append(article);
  return article;
}
