// The Settings dialog. Every control applies and saves on change; there is no Save button.
// Text is set with textContent only. Built on first open, then reused.
import {
  DENSITIES, fontInstalled, MONO_FONTS, PREF_DEFAULTS, resolveTheme, THEMES, UI_FONTS,
} from './index.js';
import { checkName, ROOM, YOU } from './names.js';
import { isKokoroVoice, KOKORO_DEFAULT_VOICE, KOKORO_VOICES } from './speak.js';

const SECTIONS = [
  ['names', 'Names'],
  ['theme', 'Theme'],
  ['fonts', 'Fonts'],
  ['motion', 'Sound and motion'],
  ['voice', 'Voice'],
  // Extension slot: other lanes append their own h3 and controls here (see the PR's Integration notes).
  ['more', 'Room and alerts'],
];
const ANNOUNCE_GAP_MS = 1500;

export function createPanel({
  doc, page = doc.defaultView, ctx, prefs, names, speak, notice = () => '',
  fetchFn = (...args) => page.fetch(...args), detect = (family) => fontInstalled(doc, family),
}) {
  const { bus, settings } = ctx;
  const offs = [];
  const el = (tag, props = {}, ...children) => {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || (value === false && !(key in node))) continue;
      if (key === 'text') node.textContent = value;
      else if (key === 'class') node.className = value;
      else if (key in node && !key.includes('-')) node[key] = value;
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    node.append(...children.filter(Boolean));
    return node;
  };

  // Status line: polite, at most one announcement per 1.5 s, last message wins.
  const status = el('p', { class: 'ws-status', role: 'status' });
  let lastSaid = 0;
  let pending = null;
  function say(message) {
    clearTimeout(pending);
    const wait = lastSaid + ANNOUNCE_GAP_MS - Date.now();
    const speakNow = () => { lastSaid = Date.now(); status.textContent = message; };
    if (wait <= 0) speakNow(); else pending = setTimeout(speakNow, wait);
  }

  const dialog = el('dialog', { class: 'wave-settings', 'aria-labelledby': 'ws-title', 'aria-describedby': 'ws-hint' });
  const close = el('button', { type: 'button', class: 'ws-close', text: 'Close' });
  close.append(el('kbd', { 'aria-hidden': 'true', text: 'Esc' }));
  const head = el('header', { class: 'ws-head' },
    el('h2', { id: 'ws-title', text: 'Settings' }),
    el('p', { id: 'ws-hint', class: 'ws-hint', text: 'Changes apply and save as you make them.' }),
    close);
  const noticeLine = el('p', { class: 'ws-notice', role: 'alert', hidden: true });
  const nav = el('div', { class: 'ws-nav', role: 'tablist', 'aria-label': 'Settings sections', 'aria-orientation': 'vertical' });
  const panels = el('div', { class: 'ws-panels' });
  const tabs = new Map();
  const sections = new Map();
  for (const [id, label] of SECTIONS) {
    const tab = el('button', {
      type: 'button', role: 'tab', id: `ws-tab-${id}`, class: 'ws-tab', text: label,
      'aria-controls': `ws-panel-${id}`, 'aria-selected': 'false', tabIndex: -1,
    });
    tab.addEventListener('click', () => select(id));
    const section = el('section', {
      // No tabindex: every panel holds focusable controls, so Tab goes straight to them (APG tabs).
      role: 'tabpanel', id: `ws-panel-${id}`, class: 'ws-panel', 'aria-labelledby': `ws-tab-${id}`, hidden: true,
    });
    tabs.set(id, tab);
    sections.set(id, section);
    nav.append(tab);
    panels.append(section);
  }
  dialog.append(el('div', { class: 'ws-shell' }, head, noticeLine, el('div', { class: 'ws-body' }, nav, panels), status));

  // The slot is the last panel. Its tab shows only once a lane has put something in it.
  const slot = sections.get('more');
  slot.setAttribute('data-wave-settings-slot', '');
  const paintSlot = () => {
    const empty = !slot.children.length;
    tabs.get('more').hidden = empty;
    if (empty && current === 'more') select('names');
  };
  if (typeof page.MutationObserver === 'function') new page.MutationObserver(paintSlot).observe(slot, { childList: true });

  let current = 'names';
  function select(id, { focus = false } = {}) {
    current = id;
    for (const [key, tab] of tabs) {
      const on = key === id;
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      sections.get(key).hidden = !on;
    }
    if (focus) tabs.get(id).focus();
    // On phones the tabs scroll sideways; keep the chosen one, ring included, in view.
    tabs.get(id).scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    if (id === 'fonts') paintFontChoices();
    if (id === 'names' || id === 'voice') loadSeats();
    if (id === 'motion') void loadLanes();
  }
  nav.addEventListener('keydown', (event) => {
    const ids = SECTIONS.map(([id]) => id).filter((id) => !tabs.get(id).hidden);
    const at = ids.indexOf(current);
    const to = { ArrowDown: at + 1, ArrowRight: at + 1, ArrowUp: at - 1, ArrowLeft: at - 1, Home: 0, End: ids.length - 1 }[event.code];
    if (to === undefined) return;
    event.preventDefault();
    select(ids[(to + ids.length) % ids.length], { focus: true });
  });

  // ---- Names -------------------------------------------------------------------------------
  const namesPanel = sections.get('names');
  const nameRows = new Map();
  const roomGroup = el('div', { class: 'ws-group', role: 'group', 'aria-labelledby': 'ws-names-room' });
  const seatGroup = el('div', { class: 'ws-group', role: 'group', 'aria-labelledby': 'ws-names-seats' });
  const seatState = el('p', { class: 'ws-note' });
  const retry = el('button', { type: 'button', class: 'ws-button', text: 'Retry', hidden: true });
  // The roster state and its Retry show in both Names and Voice, which list the same seats.
  const voiceSeatState = el('p', { class: 'ws-note' });
  const voiceRetry = el('button', { type: 'button', class: 'ws-button', text: 'Retry', hidden: true });
  const seatStatus = (text, canRetry) => {
    seatState.textContent = text;
    voiceSeatState.textContent = text;
    retry.hidden = !canRetry;
    voiceRetry.hidden = !canRetry;
  };
  const resetAll = el('button', { type: 'button', class: 'ws-button', text: 'Reset all names' });
  const confirmLine = el('p', { class: 'ws-confirm-text' });
  const confirmYes = el('button', { type: 'button', class: 'ws-button ws-danger', text: 'Reset all' });
  const confirmNo = el('button', { type: 'button', class: 'ws-button', text: 'Cancel' });
  const confirm = el('div', { class: 'ws-confirm', hidden: true }, confirmLine, confirmYes, confirmNo);
  namesPanel.append(
    el('p', { class: 'ws-lede', text: 'Display names only. Seat ids never change.' }),
    el('h3', { id: 'ws-names-room', text: 'Room' }), roomGroup,
    el('h3', { id: 'ws-names-seats', text: 'Seats' }), el('div', { class: 'ws-inline' }, seatState, retry), seatGroup,
    el('div', { class: 'ws-actions' }, resetAll), confirm,
  );

  function nameRow(id, label, detail) {
    const input = el('input', {
      id: `ws-name-${id.replace('@', '_')}`, class: 'ws-input', type: 'text', autocomplete: 'off', spellcheck: false,
      maxLength: 256, value: names.get(id) ?? '', placeholder: names.defaultOf(id) ?? '',
      'aria-describedby': `ws-name-${id.replace('@', '_')}-err`,
    });
    const reset = el('button', { type: 'button', class: 'ws-button', text: 'Reset', 'aria-label': `Reset ${label}` });
    const error = el('p', { id: `ws-name-${id.replace('@', '_')}-err`, class: 'ws-err' });
    const row = el('div', { class: 'ws-row' },
      el('label', { for: input.id, class: 'ws-label' }, el('span', { text: label }), detail && el('code', { text: detail })),
      input, reset, error);
    const sync = () => {
      reset.disabled = !names.isCustom(id);
      input.placeholder = names.defaultOf(id) ?? '';
      if (doc.activeElement !== input) {
        input.value = names.get(id) ?? '';
        input.removeAttribute('aria-invalid');
        error.textContent = '';
      }
    };
    input.addEventListener('input', () => {
      const check = checkName(input.value);
      if (!check.ok) {
        input.setAttribute('aria-invalid', 'true');
        error.textContent = check.error;
        return;
      }
      input.removeAttribute('aria-invalid');
      error.textContent = '';
      names.set(id, check.value);
    });
    // Leaving a field that never became valid shows the name that is actually saved.
    input.addEventListener('blur', () => sync());
    reset.addEventListener('click', () => {
      names.reset(id);
      sync();
      say(`${label} reset to ${names.get(id)}.`);
      input.focus();
    });
    nameRows.set(id, sync);
    sync();
    return row;
  }
  roomGroup.append(nameRow(ROOM, 'Room title'), nameRow(YOU, 'Your name'));

  // A read that has not answered in 3 s settles into its honest failure line instead of
  // "Loading…" forever.
  const settleIn = (request, ms = 3000) => Promise.race([
    request, new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), ms)),
  ]);
  let seatsSeq = 0;
  let seatsLoaded = false;
  let shownSeats = ''; // the seat list the rows were built for; same list, same rows (and any typing in them)
  async function loadSeats() {
    if (seatsLoaded) return;
    const mine = ++seatsSeq;
    seatStatus('Loading seats…', false);
    try {
      const response = await settleIn(fetchFn('/api/agents'));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const list = await response.json();
      if (mine !== seatsSeq) return;
      if (!Array.isArray(list)) throw new Error('unexpected reply');
      const seats = list.filter((agent) => typeof agent?.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(agent.id));
      names.setDefaults(Object.fromEntries(seats.map((agent) => [agent.id, String(agent.name ?? agent.id)])));
      const key = JSON.stringify(seats.map((agent) => [agent.id, agent.name]));
      if (key !== shownSeats) {
        shownSeats = key;
        for (const id of [...nameRows.keys()]) if (id !== ROOM && id !== YOU) nameRows.delete(id);
        voiceRows.clear();
        seatGroup.replaceChildren(...seats.map((agent) => nameRow(agent.id, String(agent.name ?? agent.id), agent.id)));
        voiceGroup.replaceChildren(...seats.map((agent) => voiceRow(agent.id)));
      }
      seatStatus(seats.length ? '' : 'No seats in the room.', false);
      seatsLoaded = true;
    } catch {
      if (mine !== seatsSeq) return;
      seatStatus('Seats unavailable. The room could not list its agents.', true);
    }
  }
  retry.addEventListener('click', () => { void loadSeats(); });
  voiceRetry.addEventListener('click', () => { void loadSeats(); });

  // The prompt names a count; Reset all applies to exactly those names, nothing renamed since.
  let confirmed = [];
  resetAll.addEventListener('click', () => {
    confirmed = [...nameRows.keys()].filter((id) => names.isCustom(id));
    const count = confirmed.length;
    if (!count) { say('Every name is already the default.'); return; }
    confirmLine.textContent = `Reset ${count} custom ${count === 1 ? 'name' : 'names'}?`;
    confirm.hidden = false;
    resetAll.hidden = true;
    confirmNo.focus();
  });
  const endConfirm = () => { confirmed = []; confirm.hidden = true; resetAll.hidden = false; resetAll.focus(); };
  confirmNo.addEventListener('click', endConfirm);
  confirmYes.addEventListener('click', () => {
    names.resetAll(confirmed);
    for (const sync of nameRows.values()) sync();
    endConfirm();
    say('All names reset.');
  });
  offs.push(names.subscribe(({ id }) => nameRows.get(id)?.()));

  // ---- Theme and density ---------------------------------------------------------------------
  function radios(name, legend, options, read, write, note) {
    const set = el('fieldset', { class: 'ws-fieldset' }, el('legend', { text: legend }));
    const inputs = new Map();
    for (const option of options) {
      const input = el('input', { type: 'radio', name, value: option.id, id: `ws-${name}-${option.id}` });
      input.addEventListener('change', () => { if (input.checked) write(option.id); });
      inputs.set(option.id, input);
      const label = el('label', { for: input.id, class: 'ws-choice' }, input, el('span', { class: 'ws-choice-name', text: option.name }));
      if (option.swatch) label.append(option.swatch);
      if (option.note) label.append(el('span', { class: 'ws-choice-note', text: option.note }));
      set.append(label);
    }
    if (note) set.append(el('p', { class: 'ws-note', text: note }));
    const sync = () => { for (const [id, input] of inputs) input.checked = id === read(); };
    sync();
    return { set, sync };
  }
  const swatch = (theme) => el('span', { class: 'ws-swatch', 'data-swatch': theme, 'aria-hidden': 'true' },
    el('i'), el('i'), el('i'), el('i'));
  const theme = radios('theme', 'Theme', THEMES.map((t) => ({ ...t, swatch: swatch(t.id) })),
    () => resolveTheme(prefs.get('theme')), (id) => prefs.set('theme', id),
    'Themes color the work views: threads and ACP. The room keeps the light of the hour.');
  const density = radios('density', 'Density', DENSITIES, () => prefs.get('density'), (id) => prefs.set('density', id),
    'Compact tightens spacing and row heights.');
  sections.get('theme').append(
    theme.set,
    density.set,
    el('section', { class: 'ws-slot', 'data-settings-slot': 'labs', 'aria-label': 'Labs' }),
  );

  // ---- Fonts ---------------------------------------------------------------------------------
  const uiSelect = el('select', { id: 'ws-font-ui', class: 'ws-select' });
  const monoSelect = el('select', { id: 'ws-font-mono', class: 'ws-select' });
  const size = el('input', { id: 'ws-font-size', class: 'ws-range', type: 'range', min: 12, max: 18, step: 0.5 });
  const sizeOut = el('output', { for: 'ws-font-size', class: 'ws-output' });
  const resetFonts = el('button', { type: 'button', class: 'ws-button', text: 'Reset fonts' });
  const preview = el('div', { class: 'ws-preview', 'aria-label': 'Preview', role: 'group' },
    el('p', { class: 'ws-preview-ui', text: 'The quick brown fox jumps over the lazy dog. 0123456789' }),
    el('p', { class: 'ws-preview-mono', text: 'git log --oneline -3  # 0O 1lI {}[] => !=' }));
  sections.get('fonts').append(
    el('div', { class: 'ws-row ws-row-wide' }, el('label', { for: uiSelect.id, class: 'ws-label', text: 'UI font' }), uiSelect),
    el('div', { class: 'ws-row ws-row-wide' }, el('label', { for: monoSelect.id, class: 'ws-label', text: 'Code font' }), monoSelect),
    el('div', { class: 'ws-row ws-row-wide' }, el('label', { for: size.id, class: 'ws-label', text: 'Base size' }), size, sizeOut),
    preview,
    el('div', { class: 'ws-actions' }, resetFonts),
  );
  const installed = new Map();
  const offered = (font) => {
    if (!font.family) return true;
    if (!installed.has(font.family)) installed.set(font.family, Boolean(detect(font.family)));
    return installed.get(font.family);
  };
  function fillSelect(select, list, key) {
    const chosen = prefs.get(key);
    select.replaceChildren(...list.filter((font) => offered(font) || font.id === chosen).map((font) =>
      el('option', { value: font.id, text: offered(font) ? font.name : `${font.name} (not installed)` })));
    select.value = chosen;
  }
  function paintFontChoices() {
    fillSelect(uiSelect, UI_FONTS, 'fontUi');
    fillSelect(monoSelect, MONO_FONTS, 'fontMono');
    size.value = String(prefs.get('fontSize'));
    sizeOut.textContent = `${prefs.get('fontSize')} px`;
  }
  uiSelect.addEventListener('change', () => prefs.set('fontUi', uiSelect.value));
  monoSelect.addEventListener('change', () => prefs.set('fontMono', monoSelect.value));
  size.addEventListener('input', () => {
    const value = Number(size.value);
    prefs.set('fontSize', value);
    sizeOut.textContent = `${value} px`;
  });
  resetFonts.addEventListener('click', () => {
    for (const key of ['fontUi', 'fontMono', 'fontSize']) prefs.set(key, PREF_DEFAULTS[key]);
    paintFontChoices();
    say('Fonts reset.');
  });

  // ---- Sound and motion (core settings) -------------------------------------------------------
  const motionPanel = sections.get('motion');
  const checks = new Map();
  const check = (key, label) => {
    const input = el('input', { type: 'checkbox', id: `ws-${key}` });
    input.addEventListener('change', () => settings.set(key, input.checked));
    checks.set(key, input);
    return el('label', { for: input.id, class: 'ws-choice ws-check' }, input, el('span', { class: 'ws-choice-name', text: label }));
  };
  const reduceQuery = page.matchMedia?.('(prefers-reduced-motion: reduce)');
  const systemNote = el('p', { class: 'ws-note' });
  const paintSystemNote = () => {
    systemNote.textContent = `System follows your Mac, which asks for ${reduceQuery?.matches ? 'reduced' : 'full'} motion.`;
  };
  const motion = radios('motion', 'Motion', [
    { id: 'system', name: 'System' }, { id: 'full', name: 'Full' }, { id: 'reduced', name: 'Reduced' },
  ], () => settings.get('motion'), (id) => settings.set('motion', id));
  motion.set.append(systemNote);
  paintSystemNote();
  reduceQuery?.addEventListener?.('change', paintSystemNote);
  const tour = el('button', { type: 'button', class: 'ws-button', text: 'Replay tour' });
  tour.addEventListener('click', () => {
    panel.close({ restore: false });
    bus.emit('tour:start');
  });
  // Which lane acts on each control. A control whose lane is not installed is disabled and says
  // so, instead of saving a choice that nothing uses.
  const USED_BY = { sound: 'crossing', music: 'crossing', transitions: 'crossing', skipEntrance: 'crossing', tour: 'help' };
  const LANE_NAME = { crossing: 'the room crossing', help: 'the help corner' };
  const soundNote = el('p', { class: 'ws-note', id: 'ws-note-crossing' });
  const moveNote = el('p', { class: 'ws-note', id: 'ws-note-crossing-2' });
  const tourNote = el('p', { class: 'ws-note', id: 'ws-note-help' });
  motionPanel.append(
    el('fieldset', { class: 'ws-fieldset' }, el('legend', { text: 'Sound' }),
      check('sound', 'Click sounds'), check('music', 'Transition music'), soundNote),
    el('section', { class: 'ws-slot', 'data-settings-slot': 'sounds', 'aria-label': 'Sounds' }),
    motion.set,
    el('fieldset', { class: 'ws-fieldset' }, el('legend', { text: 'Transitions' }),
      check('transitions', 'Themed room transitions'), check('skipEntrance', 'Skip entrance on load'), moveNote),
    el('div', { class: 'ws-actions' }, tour), tourNote,
  );
  let lanesSeq = 0;
  async function loadLanes() {
    const mine = ++lanesSeq;
    let mounted;
    try {
      const response = await settleIn(fetchFn('/api/wave/manifest'));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      mounted = new Set(((await response.json())?.mounts ?? []).filter((m) => m?.js).map((m) => m.dir));
    } catch {
      return; // Unknown: leave every control as it is.
    }
    if (mine !== lanesSeq) return;
    const missing = (lane) => !mounted.has(lane);
    for (const [key, input] of checks) {
      const off = missing(USED_BY[key]);
      input.disabled = off;
      if (off) input.setAttribute('aria-describedby', key === 'sound' || key === 'music' ? soundNote.id : moveNote.id);
      else input.removeAttribute('aria-describedby');
    }
    const crossingNote = missing('crossing') ? `Not in use yet: ${LANE_NAME.crossing} is not installed.` : '';
    soundNote.textContent = crossingNote;
    moveNote.textContent = crossingNote;
    tour.disabled = missing(USED_BY.tour);
    tourNote.textContent = tour.disabled ? `Not in use yet: ${LANE_NAME.help} is not installed.` : '';
    if (tour.disabled) tour.setAttribute('aria-describedby', tourNote.id); else tour.removeAttribute('aria-describedby');
  }
  const syncCore = () => {
    for (const [key, input] of checks) input.checked = Boolean(settings.get(key));
    motion.sync();
  };
  syncCore();
  offs.push(settings.subscribe(syncCore));

  // ---- Voice ---------------------------------------------------------------------------------
  const engine = el('dd', { class: 'ws-engine' });
  const voiceGroup = el('div', { class: 'ws-group', role: 'group', 'aria-labelledby': 'ws-voices-seats' });
  const voiceList = el('datalist', { id: 'ws-voice-list' });
  sections.get('voice').append(
    el('dl', { class: 'ws-facts' }, el('dt', { text: 'Voice engine' }), engine),
    el('h3', { id: 'ws-voices-seats', text: 'Seat voices' }),
    el('p', { class: 'ws-lede', text: `Each seat speaks through Kokoro in its own voice; an empty seat uses ${KOKORO_DEFAULT_VOICE}. Test speaks one short line.` }),
    el('div', { class: 'ws-inline' }, voiceSeatState, voiceRetry), voiceGroup, voiceList,
  );
  const paintEngine = () => { engine.textContent = speak.engine(); };
  paintEngine();
  offs.push(bus.on('speak:engine', paintEngine));

  // Kokoro's own voice ids. The room server's status route does not list voices, and nothing else is asked.
  voiceList.replaceChildren(...KOKORO_VOICES.map((value) => el('option', { value })));
  const voiceRows = new Map();
  let lastTest = null;
  function voiceRow(id) {
    const key = `ws-voice-${id}`;
    const input = el('input', {
      id: key, class: 'ws-input', type: 'text', autocomplete: 'off', spellcheck: false, maxLength: 40,
      'aria-describedby': `${key}-err`,
    });
    input.setAttribute('list', 'ws-voice-list');
    const test = el('button', { type: 'button', class: 'ws-button', text: 'Test' });
    const error = el('p', { id: `${key}-err`, class: 'ws-err' });
    const label = el('label', { for: key, class: 'ws-label' }, el('span'), el('code', { text: id }));
    const sync = () => {
      label.firstChild.textContent = names.get(id) ?? id;
      test.setAttribute('aria-label', `Test ${names.get(id) ?? id} voice`);
      input.placeholder = `${KOKORO_DEFAULT_VOICE} (default)`;
      if (doc.activeElement !== input) {
        const saved = prefs.get('voices')[id] ?? '';
        input.value = saved;
        // A voice saved before Kokoro (a macOS name such as Rishi) stays saved but reads as af_heart.
        if (saved && !isKokoroVoice(saved)) {
          input.setAttribute('aria-invalid', 'true');
          error.textContent = `${saved} is not a Kokoro voice, so this seat speaks as ${KOKORO_DEFAULT_VOICE}.`;
        } else {
          input.removeAttribute('aria-invalid');
          error.textContent = '';
        }
      }
    };
    input.addEventListener('input', () => {
      const value = input.value.trim();
      if (value && !isKokoroVoice(value)) {
        input.setAttribute('aria-invalid', 'true');
        error.textContent = 'Use a Kokoro voice id from the list, such as af_heart or bm_george.';
        return;
      }
      input.removeAttribute('aria-invalid');
      error.textContent = '';
      prefs.setVoice(id, value || null);
    });
    input.addEventListener('blur', sync);
    test.setAttribute('aria-pressed', 'false');
    test.addEventListener('click', async () => {
      // A second click stops the line.
      if (test.getAttribute('aria-pressed') === 'true') { speak.cancel(); return; }
      const who = names.get(id) ?? id;
      for (const other of voiceGroup.querySelectorAll('button[aria-pressed="true"]')) other.setAttribute('aria-pressed', 'false');
      const attempt = {};
      lastTest = attempt;
      test.setAttribute('aria-pressed', 'true');
      say(`Speaking a test line as ${who}.`);
      try {
        const done = await speak.speak(`This is ${who}.`, { seatId: id });
        if (done) say(`Test line done through ${speak.spokenBy() ?? speak.engine()}.`);
      } catch (error) {
        say(`Test failed: ${error.message}`);
      } finally {
        // A newer Test owns the pressed state; an older line settling late leaves it alone.
        if (lastTest === attempt) test.setAttribute('aria-pressed', 'false');
      }
    });
    voiceRows.set(id, sync);
    sync();
    return el('div', { class: 'ws-row' }, label, input, test, error);
  }

  offs.push(bus.on('prefs:change', ({ key }) => { if (key === 'voices') for (const sync of voiceRows.values()) sync(); }));
  offs.push(names.subscribe(({ id }) => voiceRows.get(id)?.()));

  offs.push(bus.on('prefs:change', () => { theme.sync(); density.sync(); if (dialog.open) paintFontChoices(); }));

  // ---- Dialog behavior -----------------------------------------------------------------------
  // Real Tab stops only: roving tabs at -1 are skipped, and a radio group is one stop (its checked
  // radio, or its first when none is checked), as the browser does.
  const radioStop = (node) => {
    if (node.type !== 'radio') return true;
    const group = [...dialog.querySelectorAll('input[type="radio"]')].filter((radio) => radio.name === node.name);
    return node.checked || (!group.some((radio) => radio.checked) && group[0] === node);
  };
  const focusable = () => [...dialog.querySelectorAll('button, input, select, textarea, [tabindex]')]
    .filter((node) => node.tabIndex >= 0 && !node.disabled && !node.closest('[hidden]') && node.getClientRects().length > 0 && radioStop(node));
  // showModal keeps focus out of the page but still lets Tab leave for the browser's own UI.
  dialog.addEventListener('keydown', (event) => {
    if (event.code !== 'Tab') return;
    const list = focusable();
    if (!list.length) return;
    const first = list[0];
    const last = list.at(-1);
    if (event.shiftKey && doc.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && doc.activeElement === last) { event.preventDefault(); first.focus(); }
  });
  close.addEventListener('click', () => panel.close());

  let opener = null;
  let restore = true;
  dialog.addEventListener('close', () => {
    confirmed = [];
    confirm.hidden = true;
    resetAll.hidden = false;
    const back = restore && opener?.isConnected && !opener.closest('[hidden], [inert]') && opener.getClientRects().length
      ? opener : (restore ? doc.getElementById('wave-settings-open') : null);
    opener = null;
    back?.focus();
  });
  doc.body.append(dialog);
  paintSlot();

  const panel = {
    dialog,
    open(from = doc.activeElement) {
      if (dialog.open) { tabs.get(current).focus(); return; }
      opener = from && from !== doc.body ? from : null;
      restore = true;
      panel.showNotice(notice());
      seatsLoaded = false; // a seat added since the last open shows up now
      syncCore();
      theme.sync();
      density.sync();
      dialog.showModal();
      select(current, { focus: true });
    },
    close({ restore: back = true } = {}) {
      if (!dialog.open) return;
      restore = back;
      dialog.close();
    },
    showNotice(message) {
      noticeLine.textContent = message;
      noticeLine.hidden = !message;
    },
    isOpen: () => dialog.open,
    select,
    destroy() { for (const off of offs) off(); dialog.remove(); },
  };
  return panel;
}
