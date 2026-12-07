import test from 'node:test';
import assert from 'node:assert/strict';
import { postHouseLine, shortHouseLine, speakHouseLine } from '../src/ui/house-voice.js';
import { startHouseHours } from '../src/ui/house-hours.js';
import { installDom } from './helpers.js';

const OPEN = 'The house is open. The brief is on the table.';
const VOICE = { agent: 'grok', path: '/api/voice/speak' };

test('a short line is the same text the voice and the transcript share', () => {
  assert.equal(shortHouseLine(`  ${OPEN}  `), OPEN);
  assert.equal(shortHouseLine(''), '');
  assert.equal(shortHouseLine(null), '');
  assert.equal(shortHouseLine(`a\0  b ${'c'.repeat(200)}`).length, 160);
  assert.equal(shortHouseLine(`a\0  b ${'c'.repeat(200)}`).includes('\0'), false);
});

test('the line is spoken only through the voice path the house already returns', async () => {
  const spoken = [];
  const speak = async (agent, text) => { spoken.push([agent, text]); };
  assert.equal(await speakHouseLine(`  ${OPEN}  `, { speak, voice: VOICE }), true);
  assert.deepEqual(spoken, [['grok', OPEN]]);

  spoken.length = 0;
  assert.equal(await speakHouseLine(OPEN, { speak, voice: { agent: 'grok' } }), false);
  assert.equal(await speakHouseLine(OPEN, { speak, voice: { agent: 'grok', path: '/api/voice/other' } }), false);
  assert.equal(await speakHouseLine(OPEN, { speak, voice: { agent: 'gpt', path: '/api/voice/speak' } }), false);
  assert.equal(await speakHouseLine(OPEN, { voice: VOICE }), false);
  assert.equal(await speakHouseLine('   ', { speak, voice: VOICE }), false);
  assert.deepEqual(spoken, []);
});

test('a voice failure stays with the caller', async () => {
  await assert.rejects(
    () => speakHouseLine(OPEN, { speak: async () => { throw new Error('Local read-aloud requires macOS say.'); }, voice: VOICE }),
    /macOS say/,
  );
});

test('the same line is posted into the room transcript as TOP DAWG', (t) => {
  const dom = installDom(t);
  const log = dom.add('div', 'log');
  log.setAttribute('role', 'log');
  const article = postHouseLine(`  ${OPEN}  `, log);
  assert.equal(article.className, 'msg agent house-voice');
  assert.equal(article.dataset.speaker, 'TOP DAWG');
  assert.equal(article.querySelector('p').textContent, OPEN);
  assert.equal(log.textContent.includes('Warren'), false);
  assert.equal(postHouseLine('   ', log), null);
  assert.equal(postHouseLine(OPEN, null), null);
  assert.equal(log.children.length, 1);
});

test('a ritual posts the spoken line, and a missing voice still posts it', async (t) => {
  const dom = installDom(t);
  const home = dom.add('section', 'view-home');
  const hours = dom.add('div', 'house-hours', home);
  dom.add('form', 'house-note-form', hours);
  dom.add('input', 'house-note', hours);
  dom.add('p', 'house-note-line', hours);
  dom.add('p', 'house-brief-place', hours);
  const open = dom.add('button', 'open-the-house', hours);
  const last = dom.add('button', 'last-light', hours);
  const status = dom.add('p', 'house-status', hours);
  const log = dom.add('div', 'log');
  const spoken = [];
  const house = {
    brief: { place: null },
    note: { label: 'table', value: '', limit: 160, read_only: true, place: 'table' },
  };
  await startHouseHours({
    root: dom.body,
    prepareVoice: () => Promise.resolve(),
    speak: async (agent, text) => { spoken.push([agent, text]); },
    api: async (url) => {
      if (url === '/api/house') return house;
      if (url === '/api/house/open') {
        return { brief: { place: 'table' }, note: house.note, speech: OPEN, voice: { ...VOICE } };
      }
      return {
        brief: { place: 'night-desk' },
        note: { ...house.note, place: 'night-desk' },
        speech: 'The brief and the note are on the night desk.',
      };
    },
  });
  await open.onclick();
  assert.deepEqual(spoken, [['grok', OPEN]]);
  assert.equal(log.querySelector('p').textContent, OPEN);
  assert.equal(status.textContent, OPEN);
  await last.onclick();
  assert.deepEqual(spoken, [['grok', OPEN]]);
  assert.equal(log.children.length, 2);
  assert.equal(log.children[1].querySelector('p').textContent, 'The brief and the note are on the night desk.');
  assert.equal(log.textContent.includes('@'), false);
});

test('a ritual posts into the house transcript and leaves the thread log alone', async (t) => {
  const dom = installDom(t);
  const home = dom.add('section', 'view-home');
  const hours = dom.add('div', 'house-hours', home);
  dom.add('form', 'house-note-form', hours);
  dom.add('input', 'house-note', hours);
  dom.add('p', 'house-note-line', hours);
  dom.add('p', 'house-brief-place', hours);
  const open = dom.add('button', 'open-the-house', hours);
  dom.add('button', 'last-light', hours);
  dom.add('p', 'house-status', hours);
  const transcript = dom.add('div', 'house-transcript', hours);
  const log = dom.add('div', 'log');
  const house = {
    brief: { place: null },
    note: { label: 'table', value: '', limit: 160, read_only: true, place: 'table' },
  };
  await startHouseHours({
    root: dom.body,
    api: async (url) => {
      if (url === '/api/house') return house;
      if (url === '/api/house/open') {
        return { brief: { place: 'table' }, note: house.note, speech: OPEN, voice: null };
      }
      return house;
    },
  });
  await open.onclick();
  assert.equal(transcript.querySelector('p').textContent, OPEN);
  assert.equal(log.children.length, 0);
});
