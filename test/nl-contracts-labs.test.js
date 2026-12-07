import assert from 'node:assert/strict';
import test from 'node:test';
import mount, { LAB_IDS, isBool, labsFromUrl, labsOn, listLabs, registerLab } from '../src/ui/wave/labs/index.js';
import { fakeBus, fakeDoc, fakeSettings } from './helpers/wave-fakes.js';

const page = (search = '') => ({ location: { search }, document: fakeDoc() });

test('the flag helpers', () => {
  assert.ok(Array.isArray(LAB_IDS) && Object.isFrozen(LAB_IDS));
  assert.deepEqual([isBool(false), isBool('1')], [true, false]);
  assert.deepEqual([labsFromUrl('?labs=1'), labsFromUrl('?labs=0&x=1'), labsFromUrl()], [true, false, false]);
  assert.equal(labsOn(), false, 'off before the lane mounts');
});

test('registerLab validates and mounts only while labs is on, with its stylesheet', () => {
  for (const bad of [{ id: 'Bad', name: 'x', mount() {} }, { id: 'ok', name: '', mount() {} }]) assert.throws(() => registerLab(bad), TypeError);
  const bus = fakeBus();
  const settings = fakeSettings({}, { bus });
  const where = page();
  const calls = [];
  const lab = { id: 'garden', name: 'Garden', mount: (ctx) => { calls.push(['mount', ctx.settings === settings]); return () => calls.push(['teardown']); } };
  registerLab(lab);
  const loads = [];
  const stop = mount({ bus, settings }, { page: where, ids: ['fixture'], load: (id) => { loads.push(id); return Promise.resolve(); } });
  assert.equal(labsOn(), false, 'default false');
  assert.deepEqual([calls, loads], [[], []], 'nothing mounts or loads while labs is off');
  settings.set('labs', true);
  assert.equal(labsOn(), true);
  assert.deepEqual(calls, [['mount', true]]);
  assert.deepEqual(where.document.querySelectorAll('link[data-lab="garden"]').map((l) => l.href), ['/ui/wave/labs/garden.css']);
  assert.deepEqual(listLabs(), [{ id: 'garden', name: 'Garden', mounted: true }]);
  registerLab(lab);
  assert.equal(calls.length, 1, 'registering again neither remounts nor throws');
  assert.throws(() => registerLab({ ...lab, mount() {} }), /already registered/);
  settings.set('labs', false);
  assert.deepEqual(calls.at(-1), ['teardown']);
  assert.equal(where.document.querySelectorAll('link[data-lab]').length, 0, 'the stylesheet goes with it');
  assert.deepEqual(loads, ['fixture'], 'the catalog loads once, only after labs turned on');
  assert.throws(() => settings.set('sound', 'false'), TypeError, 'core validators, as in core settings');
  stop();
});

test('?labs=1 turns labs on for the page without saving, and a broken lab stays contained', () => {
  const bus = fakeBus();
  const settings = fakeSettings({}, { bus });
  const stop = mount({ bus, settings }, { page: page('?labs=1') });
  assert.equal(labsOn(), true);
  assert.equal(settings.get('labs'), false, 'nothing saved');
  const warn = console.warn;
  console.warn = () => {};
  try {
    registerLab({ id: 'broken', name: 'Broken', mount() { throw new Error('boom'); } });
  } finally {
    console.warn = warn;
  }
  assert.equal(listLabs().find((l) => l.id === 'broken').mounted, false);
  stop();
  assert.equal(labsOn(), false, 'unmounted lane reads off');
});
