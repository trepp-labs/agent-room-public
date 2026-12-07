// The layers the rooms paint into. Light and weather only: no text but the sky word, the advisory and the Outside line; no controls.
// Hosts, first match wins, so the stage lane can offer its own:
//   atmosphere [data-room-atmosphere] or .tableau-room   (the room light, shafts, dust, cloud shadow, fog, water)
//   glass      [data-room-window] or .tableau-window     (the window: the metaphor sky only)
//   advisory   [data-room-advisory] or #tableau          (the flood advisory, outside the aria-hidden scenery)
//   outside    [data-room-outside] or #room-porch        (the real sky outside, labelled Outside, when live weather is on)
// On home: an advisory after #house-flood. The header room pill (controls.js) carries the sky chip.
// Every layer is built once per host and only changes by class-free data attributes on <html>; CSS does the rest.

export const ROOMS = Object.freeze(['morning', 'afternoon', 'evening', 'night']);

const MARK = 'roomFx';

function el(doc, tag, className, children = []) {
  const node = doc.createElement(tag);
  node.className = className;
  for (const child of children) node.append(child);
  return node;
}

function host(doc, ...selectors) {
  for (const selector of selectors) {
    const found = doc.querySelector(selector);
    if (found) return found;
  }
  return null;
}

function once(target, build, where = 'append') {
  if (!target || target.dataset[MARK] === '1') return null;
  target.dataset[MARK] = '1';
  const node = build();
  target[where](node);
  return node;
}

function atmosphere(doc) {
  const lights = ROOMS.map((room) => {
    const light = el(doc, 'div', 'room-light', [el(doc, 'div', 'room-lamp')]);
    light.dataset.for = room;
    return light;
  });
  const fog = el(doc, 'div', 'room-fog', [el(doc, 'i', ''), el(doc, 'i', '')]);
  const layer = el(doc, 'div', 'room-atmos', [
    ...lights,
    el(doc, 'div', 'room-cloud'),
    fog,
    el(doc, 'div', 'room-cast'),
    el(doc, 'div', 'room-water', [el(doc, 'i', '')]),
  ]);
  layer.setAttribute('aria-hidden', 'true');
  return layer;
}

// Sun shafts hang from the window, so they follow it wherever a layout puts it.
function beams(doc) {
  return ['morning', 'afternoon'].map((room) => {
    const beam = el(doc, 'div', 'room-beam', [el(doc, 'div', 'room-dust', Array.from({ length: 6 }, () => el(doc, 'i', '')))]);
    beam.dataset.for = room;
    beam.setAttribute('aria-hidden', 'true');
    return beam;
  });
}

function glass(doc) {
  const panes = ROOMS.map((room) => {
    const pane = el(doc, 'div', 'room-pane');
    pane.dataset.for = room;
    return pane;
  });
  const layer = el(doc, 'div', 'room-glass', [
    ...panes,
    el(doc, 'div', 'room-moon'),
    el(doc, 'div', 'room-overcast'),
    el(doc, 'div', 'room-rain', [el(doc, 'i', ''), el(doc, 'i', '')]),
    el(doc, 'div', 'room-mist'),
    el(doc, 'div', 'room-mullion'),
  ]);
  layer.setAttribute('aria-hidden', 'true');
  return layer;
}

function advisory(doc, place) {
  const kicker = el(doc, 'span', 'room-advisory-kicker');
  kicker.textContent = 'Weather alert';
  const plate = el(doc, 'div', 'room-advisory-plate', [kicker, el(doc, 'span', 'room-advisory-line')]);
  plate.hidden = true;
  const box = el(doc, 'div', 'room-advisory', [plate]);
  box.dataset.place = place;
  // One persistent polite status per surface, always exposed so the first flood is announced.
  // Its text changes only when the advisory does.
  box.setAttribute('role', 'status');
  return box;
}

export function skyChip(doc) {
  const label = el(doc, 'span', 'sr');
  label.textContent = 'Weather: ';
  const pane = el(doc, 'span', 'room-sky-pane');
  pane.setAttribute('aria-hidden', 'true');
  return el(doc, 'span', 'room-sky', [pane, label, el(doc, 'span', 'room-sky-word')]);
}

// The real sky outside lives on the porch, labelled, never on the window glass.
function outside(doc) {
  const label = el(doc, 'span', 'room-outside-label');
  label.textContent = 'Outside';
  const box = el(doc, 'p', 'room-outside', [label, el(doc, 'span', 'room-outside-word')]);
  box.hidden = true;
  return box;
}

// Idempotent: call again when a lane adds its scene later.
export function buildFx(doc, fx = { chips: [], advisories: [], outsides: [] }) {
  const porch = once(host(doc, '[data-room-outside]', '#room-porch'), () => outside(doc));
  if (porch) fx.outsides.push(porch);
  if (fx.outside !== undefined) paintOutside(fx, fx.outside);
  once(host(doc, '[data-room-atmosphere]', '.tableau-room'), () => atmosphere(doc), 'prepend');
  const pane = once(host(doc, '[data-room-window]', '.tableau-window'), () => glass(doc));
  if (pane) pane.after(...beams(doc));
  const entrance = once(host(doc, '[data-room-advisory]', '#tableau'), () => advisory(doc, 'entrance'));
  // The visible sky word sits where the house always showed it, in place of the evidence-free "Sun".
  const word = doc.querySelector('#house-weather');
  if (word && word.dataset[MARK] !== '1') {
    word.dataset[MARK] = '1';
    const chip = skyChip(doc);
    chip.classList.add('room-sky--house');
    word.after(chip);
    fx.chips.push(chip);
  }
  const flood = doc.querySelector('#house-flood');
  const home = flood && flood.dataset[MARK] !== '1' ? (flood.dataset[MARK] = '1', advisory(doc, 'home')) : null;
  if (home) flood.after(home);

  for (const box of [entrance, home]) if (box) fx.advisories.push(box);
  if (fx.word) paintChip(fx, fx.word);
  if (fx.line !== undefined) paintAdvisory(fx, fx.line);
  return fx;
}

export function paintChip(fx, word) {
  fx.word = word;
  for (const node of fx.chips) {
    const text = node.querySelector('.room-sky-word');
    if (text && text.textContent !== word) text.textContent = word;
  }
}

export function paintOutside(fx, reading) {
  fx.outside = reading ?? null;
  for (const box of fx.outsides) {
    const text = box.querySelector('.room-outside-word');
    const word = reading?.word ?? '';
    if (text && text.textContent !== word) text.textContent = word;
    if (box.hidden !== !reading) box.hidden = !reading;
  }
}

export function paintAdvisory(fx, line) {
  fx.line = line ?? null;
  for (const box of fx.advisories) {
    const plate = box.querySelector('.room-advisory-plate');
    const text = box.querySelector('.room-advisory-line');
    if (!plate || !text) continue;
    // Show the plate before writing the line, and clear the line before hiding it, so the live region hears the change.
    if (line && plate.hidden) plate.hidden = false;
    const next = line ?? '';
    if (text.textContent !== next) text.textContent = next;
    if (!line && !plate.hidden) plate.hidden = true;
  }
}
