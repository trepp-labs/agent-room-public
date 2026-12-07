import fs from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export function makeKey(dir, name) {
  const { privateKey } = generateKeyPairSync('ed25519');
  const pemPath = `${dir}/${name}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(pemPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.chmodSync(pemPath, 0o600);
  const raw = Buffer.from(privateKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  return { pemPath, privateKey, raw };
}

// True while pid names a process that has not exited. kill(pid, 0) alone also succeeds on a
// zombie: a process that has exited and only waits for its parent to reap it. An orphan is
// reparented to PID 1 (or a subreaper), and some container inits never reap, so a killed
// grandchild can stay a zombie for the rest of the run. A zombie runs no code and holds no
// files or ports, so it counts as gone. Linux reads /proc; macOS asks ps.
export function alive(pid) {
  try { process.kill(pid, 0); } catch (err) { if (err.code !== 'EPERM') return false; }
  let state = '';
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
  } catch {
    try { state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().slice(0, 1); } catch { return false; }
  }
  return state !== '' && state !== 'Z' && state !== 'X';
}

// node:test cancels a test whose promise is still pending once nothing else keeps the event
// loop alive. AbortSignal.timeout() uses an unref'd timer, so a test awaiting only that
// deadline (a fetch stand-in that never answers) is cancelled, with every test after it in
// the file. Hold a ref'd timer until the promise settles; the promise itself is unchanged.
export async function holdOpen(promise) {
  const hold = setInterval(() => {}, 60_000);
  try { return await promise; } finally { clearInterval(hold); }
}

export function stamp(date = new Date()) {
  return date.toISOString().replace('Z', '+00:00');
}

// Just enough DOM to run a browser UI module in Node: elements, text nodes, simple selectors
// (#id, .class, [attr], tag), and window, location and EventSource listeners. No dependency.
class FakeText {
  constructor(data) { this.nodeType = 3; this.nodeName = '#text'; this.data = String(data); this.parentNode = null; }
  get textContent() { return this.data; }
  isEqualNode(other) { return other?.nodeType === 3 && other.data === this.data; }
  remove() { this.parentNode?.removeChild(this); }
  replaceWith(node) { this.parentNode?.replaceChild(node, this); }
}

class FakeElement {
  constructor(tag) {
    this.nodeType = 1;
    this.nodeName = tag.toUpperCase();
    this.attrs = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this.dataset = {};
    this.hidden = false;
    const props = new Map();
    this.style = { getPropertyValue: (k) => props.get(k) ?? '', setProperty: (k, v) => props.set(k, v) };
  }
  get attributes() { return [...this.attrs].map(([name, value]) => ({ name, value })); }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  hasAttribute(name) { return this.attrs.has(name); }
  removeAttribute(name) { this.attrs.delete(name); }
  get className() { return this.getAttribute('class') ?? ''; }
  set className(value) { this.setAttribute('class', value); }
  get id() { return this.getAttribute('id') ?? ''; }
  set id(value) { this.setAttribute('id', value); }
  set dateTime(value) { this.setAttribute('datetime', value); }
  set href(value) { this.setAttribute('href', value); }
  get classList() {
    const list = () => this.className.split(/\s+/).filter(Boolean);
    const set = (names) => { this.className = names.join(' '); };
    return {
      contains: (name) => list().includes(name),
      add: (name) => { if (!list().includes(name)) set([...list(), name]); },
      remove: (name) => set(list().filter((n) => n !== name)),
      toggle: (name, force = !list().includes(name)) => {
        set(force ? [...new Set([...list(), name])] : list().filter((n) => n !== name));
        return force;
      },
    };
  }
  get isConnected() { return true; }
  get children() { return this.childNodes.filter((node) => node.nodeType === 1); }
  get firstElementChild() { return this.children[0] ?? null; }
  get lastElementChild() { return this.children.at(-1) ?? null; }
  get nextElementSibling() {
    const siblings = this.parentNode?.children ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get textContent() { return this.childNodes.map((node) => node.textContent).join(''); }
  set textContent(value) { this.replaceChildren(...(value === '' || value == null ? [] : [String(value)])); }
  adopt(node) {
    const child = typeof node === 'string' ? new FakeText(node) : node;
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    return child;
  }
  append(...nodes) { for (const node of nodes) this.childNodes.push(this.adopt(node)); }
  replaceChildren(...nodes) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  insertBefore(node, ref) {
    const child = this.adopt(node);
    const at = ref ? this.childNodes.indexOf(ref) : -1;
    if (at < 0) this.childNodes.push(child); else this.childNodes.splice(at, 0, child);
    return child;
  }
  removeChild(node) {
    const at = this.childNodes.indexOf(node);
    if (at >= 0) this.childNodes.splice(at, 1);
    node.parentNode = null;
  }
  replaceChild(node, old) {
    const child = this.adopt(node);
    this.childNodes[this.childNodes.indexOf(old)] = child;
    old.parentNode = null;
  }
  remove() { this.parentNode?.removeChild(this); }
  replaceWith(node) { this.parentNode?.replaceChild(node, this); }
  isEqualNode(other) { return serialize(this) === serialize(other); }
  matches(selector) {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('[')) return this.hasAttribute(selector.slice(1, -1));
    return this.nodeName === selector.toUpperCase();
  }
  closest(selector) {
    for (let node = this; node; node = node.parentNode) if (node.matches(selector)) return node;
    return null;
  }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

function serialize(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.data;
  const attrs = [...node.attrs].sort().map(([k, v]) => ` ${k}="${v}"`).join('');
  return `<${node.nodeName}${attrs}>${node.childNodes.map(serialize).join('')}</${node.nodeName}>`;
}

class Listeners {
  constructor() { this.handlers = new Map(); }
  addEventListener(type, handler) { this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]); }
  dispatch(type) { for (const handler of this.handlers.get(type) ?? []) handler({ type }); }
}

// Installs the fake globals for one test and removes them after it. Returns the page body plus
// the window and the latest EventSource so the test can fire events.
export function installDom(t) {
  const body = new FakeElement('body');
  const win = new Listeners();
  const sources = [];
  const globals = {
    document: { body, createElement: (tag) => new FakeElement(tag), getElementById: (id) => body.querySelector(`#${id}`) },
    window: win,
    location: { hash: '' },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    EventSource: class extends Listeners { constructor(url) { super(); this.url = url; sources.push(this); } },
  };
  const saved = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  t.after(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  });
  const add = (tag, id, parent = body) => {
    const node = new FakeElement(tag);
    if (id) node.id = id;
    parent.append(node);
    return node;
  };
  return { body, window: win, sources, add };
}
