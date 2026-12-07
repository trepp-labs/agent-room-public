import assert from 'node:assert/strict';
import test from 'node:test';
import { mountOsNoticeSetting } from '../src/ui/wave/banners/index.js';

class Element {
  constructor() {
    this.children = [];
    this.dataset = {};
    this.events = new Map();
  }
  setAttribute() {}
  addEventListener(type, handler) { this.events.set(type, handler); }
  append(...children) {
    for (const child of children) {
      if (child.parentElement) {
        child.parentElement.children = child.parentElement.children.filter((item) => item !== child);
      }
      child.parentElement = this;
      this.children.push(child);
    }
  }
  querySelector(selector) {
    return selector === '.wave-banner-native'
      ? this.children.find((child) => child.className === 'wave-banner-native')
      : null;
  }
}

test('macOS toggle mounts in the Settings slot and only a trusted click enables it', async (t) => {
  globalThis.document = { createElement: () => new Element() };
  globalThis.MutationObserver = class Observer { observe() {} };
  t.after(() => { delete globalThis.document; delete globalThis.MutationObserver; });

  const slot = new Element();
  const dialog = new Element();
  dialog.open = true;
  dialog.querySelector = (selector) => selector.includes(':not(') ? slot : slot.querySelector(selector);
  let enabled = false;
  let reads = 0;
  let subscriber;
  const settings = {
    get: () => enabled,
    set: (key, value) => { enabled = value; subscriber({ key }); },
    subscribe: (fn) => { subscriber = fn; },
  };
  const read = async (url) => {
    assert.equal(url, '/api/today');
    reads++;
    return { ok: true, json: async () => ({ nativeNotices: true }) };
  };
  mountOsNoticeSetting(dialog, settings, read);
  const input = slot.children[0].children[0].children[0];
  assert.equal(input.checked, false);
  assert.equal(input.disabled, true);
  await new Promise(setImmediate);
  assert.equal(input.disabled, false);
  mountOsNoticeSetting(dialog, settings, read);
  assert.equal(reads, 1);
  input.checked = true;
  input.events.get('click')({ isTrusted: false });
  assert.equal(enabled, false);
  assert.equal(input.checked, false);
  input.checked = true;
  input.events.get('click')({ isTrusted: true });
  assert.equal(enabled, true);
});
