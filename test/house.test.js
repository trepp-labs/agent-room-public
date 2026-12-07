import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { litRoom, paintHouse, phaseOf } from '../src/ui/house-hours.js';

function litButton() {
  const names = new Set(['ghost']);
  return {
    classList: {
      contains: (name) => names.has(name),
      toggle(name, on) {
        if (on) names.add(name);
        else names.delete(name);
      },
    },
  };
}

function housePage() {
  const rooms = ['porch', 'table', 'hearth', 'night-desk'].map((name) => ({
    dataset: { room: name },
    body: `${name} seat`,
    litMark: { hidden: true },
    querySelector(selector) {
      return selector === '.house-lit' ? this.litMark : null;
    },
  }));
  const note = { textContent: 'Nothing on the table.' };
  const open = litButton();
  const last = litButton();
  const lamp = { textContent: 'Lamp out' };
  const root = {
    dataset: {},
    note,
    open,
    last,
    lamp,
    rooms,
    querySelector(selector) {
      if (selector === '#house-clock') return { textContent: '', dateTime: '' };
      if (selector === '#house-phase') return { textContent: '' };
      if (selector === '#night-desk-lamp') return lamp;
      if (selector === '#house-note') return note;
      if (selector === '#open-the-house') return open;
      if (selector === '#last-light') return last;
      return null;
    },
    querySelectorAll(selector) {
      return selector === '[data-room]' ? rooms : [];
    },
  };
  return root;
}

test('home is one house: clock, four rooms, note, and both buttons', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const html = await (await fetch(`${base}/`)).text();
    const once = (id) => {
      const found = html.match(new RegExp(`id="${id}"`, 'g')) ?? [];
      assert.equal(found.length, 1, id);
    };
    for (const id of [
      'house', 'house-clock', 'house-phase', 'house-watcher', 'live-presence', 'house-note-form', 'house-note',
      'house-note-line', 'open-the-house', 'last-light', 'porch-title', 'table-title',
      'hearth-title', 'night-desk-title', 'table-papers', 'night-desk-papers', 'night-desk-lamp', 'panel-room',
    ]) once(id);
    for (const room of ['porch', 'table', 'hearth', 'night-desk']) {
      assert.match(html, new RegExp(`data-room="${room}"`));
      assert.match(html, new RegExp(`data-room-body="${room}"`));
      assert.match(html, new RegExp(`data-hook="${room}"`));
    }
    assert.match(html, /data-hook="table-note"/);
    assert.match(html, /data-hook="open-the-house"/);
    assert.match(html, /data-hook="last-light"/);
    assert.match(html, /Arrival and rest/);
    assert.match(html, /The day's work/);
    assert.match(html, /Talk or decide/);
    assert.match(html, /After dark/);
    assert.match(html, /No one is on the porch\./);
    assert.match(html, /No one is at the table\./);
    assert.match(html, /No one is sitting\./);
    assert.match(html, /No one is at the desk\./);
    assert.doesNotMatch(html, /house-room-body chips/);
    assert.match(html, /Table note/);
    assert.match(html, /Leave the note/);
    assert.match(html, /One line for whoever is home/);
    assert.match(html, />Open the house</);
    assert.match(html, />Last light</);
    assert.match(html, /The watcher is watching this project only\. Landed: Nothing landed\. Still open: Nothing open\./);
    const watcher = html.match(/<p id="house-watcher"[^>]*>[^<]*<\/p>/);
    assert.ok(watcher);
    assert.doesNotMatch(watcher[0], /\?|<button|<form|setInterval|launchd/);
    assert.match(html, /Pressed by hand\. Nothing here runs on a timer\./);
    assert.match(html, /<morning-brief><\/morning-brief>/);
    assert.doesNotMatch(html, /<house-hearth|<house-night-desk/);
    assert.equal(html.includes('setInterval'), false);
    const js = await fetch(`${base}/ui/house-hours.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    assert.match(await js.text(), /export function phaseOf/);
    const css = await fetch(`${base}/ui/house-hours.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /css/);
    const style = await css.text();
    assert.match(style, /\.house-rooms/);
    assert.match(style, /grid-template-columns: 1fr 1fr/);
    const house = html.slice(html.indexOf('id="house"'), html.indexOf('id="panel-room"'));
    let at = -1;
    for (const token of [
      'data-room="porch"', 'data-room="table"', 'data-room="hearth"', 'data-room="night-desk"',
      'id="house-note"', 'id="open-the-house"', 'id="last-light"',
    ]) {
      const next = house.indexOf(token);
      assert.ok(next > at, token);
      at = next;
    }
    const porch = house.slice(house.indexOf('data-room="porch"'), house.indexOf('data-room="table"'));
    assert.match(porch, /data-dim="true"/);
    assert.doesNotMatch(porch, /data-lit="true"/);
    const clock = house.match(/datetime="(\d{2}):(\d{2})"/);
    assert.ok(clock);
    const lit = litRoom(phaseOf(Number(clock[1]), Number(clock[2])));
    assert.match(house, new RegExp(`data-room="${lit}" data-lit="true"`));
    assert.equal((house.match(/data-lit="true"/g) ?? []).length, 1);
    const litRule = style.indexOf('.house-room[data-lit="true"]');
    const nightRule = style.indexOf('.house[data-phase="night"] .house-room[data-lit="true"]');
    const porchRule = style.indexOf('.house[data-phase] .house-room[data-room="porch"][data-lit="true"]');
    assert.ok(litRule >= 0 && nightRule > litRule && porchRule > nightRule);
    assert.equal((style.match(/inset 3px 0 0 var\(--gold\)/g) ?? []).length, 1);
    assert.doesNotMatch(style, /\.is-lit|\.house-hearth\[data-lit/);
    const extra = await (await fetch(`${base}/ui/house-hearth-night.css`)).text();
    assert.doesNotMatch(extra, /data-lit|box-shadow|is-lit/);

    const page = housePage();
    paintHouse(page, new Date('2026-12-02T20:05:00Z')); // 12:05 PM PST, table
    assert.deepEqual(page.rooms.map((room) => room.dataset.lit), ['false', 'true', 'false', 'false']);
    assert.equal(page.rooms[0].dataset.dim, 'true');
    assert.equal(page.rooms[0].litMark.hidden, true);
    assert.equal(page.lamp.textContent, 'Lamp out');
    assert.equal(page.open.classList.contains('go'), true);
    assert.equal(page.last.classList.contains('ghost'), true);
    assert.deepEqual(page.rooms.map((room) => room.body), ['porch seat', 'table seat', 'hearth seat', 'night-desk seat']);
    paintHouse(page, new Date('2026-12-03T02:10:00Z')); // 6:10 PM PST, night desk
    assert.equal(page.dataset.phase, 'night');
    assert.deepEqual(page.rooms.map((room) => room.dataset.lit), ['false', 'false', 'false', 'true']);
    assert.equal(page.rooms[0].dataset.dim, 'true');
    assert.equal(page.rooms[0].dataset.lit, 'false');
    assert.equal(page.rooms[0].litMark.hidden, true);
    assert.equal(page.lamp.textContent, 'Lamp on');
    assert.equal(page.note.textContent, 'Nothing on the table.');
    assert.equal(page.open.classList.contains('ghost'), true);
    assert.equal(page.last.classList.contains('go'), true);
  } finally {
    server.close();
  }
});
