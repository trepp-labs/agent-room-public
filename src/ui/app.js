import { createInstantChat, createMessageView, createViewCache, readChatEvents } from './lane11-instant.js';
import { boardActivity, renderAwareness, startLiveStatus } from './live-status.js';
import { createSendError } from './send-error.js';
import { startNowStrip } from './now-strip.js';
import { mcpVia, startMcpFlow } from './mcp-flow.js';
import { archiveRow, leaveIfOpen, renderArchived } from './chat-archive.js';
import { createVoiceUI } from './lane12-voice.js';
import { spokenText } from './chat-visuals.js';
import { api, appendMessageBlocks, createDrafts, createNavigation, createSerialRefresh, replaceKeepingFocus } from './app-core.js';
import { startHouseLight } from './house-light.js';
import { startHouseGlance } from './house-glance.js';
import { pacificClock, phaseOf, startHouseClock, startHouseHours } from './house-hours.js';
import { startCircleJoin } from './circle-join.js';
import { bindCirclePresence } from './circle-presence.js';
import { startMorningLine } from './morning-line.js';
import { bindCircleRing } from './circle-ring.js';
import { bindCircleOpen } from './circle-open.js';
import { paintCircleCount } from './circle-count.js';
import { startShelf } from './shelf.js';
import { startSteer } from './steer.js';
import { startLocalNotice } from './local-notice.js';
import { accompanyBanner, raiseMoment, startBannerLayers } from './banner-layers.js';
import { startEveningVisit } from './evening-visit.js';
import { bindArtifactRoom } from './artifact-room.js';
import { doorSwingOptions } from './door-shut.js';
import { bindSeatLine } from './seat-line.js';
import { atMenu, bindDoorway } from './doorway.js';
import { circleKey, circleStep } from './circle-step.js';
import { canDispatchShortcut } from './keys.js';
import { nextScene, placeStay, stayKind } from './stay.js';
import { bindTransitionFrames } from './transition-frames.js';
import { bindCircleClose } from './circle-close.js';
import { bindCircleEmpty } from './circle-empty.js';
import { noticeForSeat, placeFadeBanner } from './fade-banner.js';
import { startToySlip } from './toy-slip.js';
import { startTableLeases } from './table-lease.js';
import { fillSeats, ROOM_EMPTY } from './house-hearth-night.js';
import { rosterButton } from './roster.js';
import { paintSittingCards } from './sitting-card.js';
import { paintHandoff } from './sitting-handoff.js';
import { bindTableau, readSeed, settleTableau } from './tableau.js';
import { bindHearthSettle } from './hearth-settle.js';
import { paintOffices } from './office-strip.js';
import {
  COMPOSER, EMPTY, NO_WAKE, PLACEHOLDER, QUIET, SOLO_COMPOSER, SOLO_PLACEHOLDER,
  markSpeaker, seatedList, tellLine,
} from './shared-thread.js';
import { renderRoomNav } from './room-threads.js';

const $ = (id) => document.getElementById(id);
let hashMove;

const state = {
  agents: [],
  threads: [],
  projects: [],
  grades: { effort: [], grades: [] },
  unread: new Map(),
  agentId: null,
  view: 'home',
  chat: null,
  profile: null,
};

const voice = createVoiceUI({
  mic: $('voice-mic'),
  composer: $('text'),
  status: $('voice-status'),
  autoRead: $('voice-auto'),
  dialog: $('voice-call'),
  createChat: (agent, signal) => api('/api/chats', {
    method: 'POST', body: { agent, project: { kind: 'new', name: 'Phone calls' } }, signal,
  }),
  streamMessage,
  onSit: (agent) => sitAtHearth(agent.id, true),
  onStand: (agent) => sitAtHearth(agent.id, false),
});

const views = createViewCache();
const drafts = createDrafts();

function loadAgent(id) {
  return Promise.all([
    api(`/api/agents/${id}`),
    api(`/api/agents/${id}/inbox`),
    api(`/api/agents/${id}/threads`),
  ]);
}

const loadThread = (id) => api(`/api/chats/${id}`);

function prefetch(kind, id) {
  views.prefetch(`${kind}/${id}`, () => kind === 'agent' ? loadAgent(id) : loadThread(id));
}

function bindIntent(element, kind, id) {
  element.onpointerenter = element.onfocus = () => prefetch(kind, id);
}

function circleIds(kind) {
  const items = kind === 'seat' || kind === 'agent' ? state.agents : state.threads;
  return items.map((item) => item.id);
}

function prefetchNeighbors(kind, id) {
  const stepKind = kind === 'agent' ? 'seat' : 'thread';
  for (const direction of ['previous', 'next']) {
    const step = circleStep(stepKind, circleIds(stepKind), id, direction);
    if (step) prefetch(kind, step.id);
  }
}

function mountCircle(parent, kind, id) {
  if (!parent) return;
  const next = circleNav(kind, id);
  const current = [...parent.children].find((node) => node.classList?.contains('circle-step'));
  if (!next) {
    current?.remove();
    return;
  }
  if (current) current.replaceWith(next);
  else parent.prepend(next);
}

function circleNav(kind, id) {
  const nav = document.createElement('nav');
  nav.className = 'circle-step';
  nav.setAttribute('aria-label', kind === 'seat' ? 'Seats' : 'Threads');
  const noun = kind === 'seat' ? 'seat' : 'thread';
  for (const direction of ['previous', 'next']) {
    const step = circleStep(kind, circleIds(kind), id, direction);
    if (!step) continue;
    const link = document.createElement('a');
    link.className = 'ghost';
    link.href = step.hash;
    link.dataset.step = direction;
    link.textContent = direction === 'next' ? 'Next' : 'Previous';
    link.setAttribute('aria-label', `${link.textContent} ${noun}`);
    bindIntent(link, kind === 'seat' ? 'agent' : 'thread', step.id);
    nav.append(link);
  }
  return nav.childElementCount ? nav : null;
}

const updateNowInbox = startNowStrip(api);
const refreshGlance = startHouseGlance(api);
startHouseLight(document.documentElement, $('house-light'));

// The palette and replay strip load on first use, with their styles; the brief loads with the home view.
function lazyWidget(name) {
  let loading;
  return () => {
    if (loading) return loading;
    const style = document.createElement('link');
    style.rel = 'stylesheet';
    style.href = `/ui/${name}.css`;
    const styled = new Promise((resolve, reject) => {
      style.onload = resolve;
      style.onerror = () => reject(new Error(`Could not load ${name} styles`));
    });
    document.head.append(style);
    loading = Promise.all([import(`./${name}.js`), styled]).then(([module]) => module).catch((error) => {
      style.remove();
      loading = undefined;
      throw error;
    });
    return loading;
  };
}

const loadPalette = lazyWidget('lane4-palette');
const loadReplay = lazyWidget('lane7-replay-strip');
const showWidgetError = (error) => { $('new-err').textContent = error.message; };
const loadMorningBrief = () => import('./morning-brief.js').catch(showWidgetError);
if (!location.hash || location.hash === '#/') loadMorningBrief();

const paletteTrigger = $('palette-trigger');
const openPalette = () => loadPalette().then(({ open }) => open()).catch(showWidgetError);
paletteTrigger.addEventListener('focus', () => loadPalette().catch(showWidgetError));
paletteTrigger.addEventListener('click', openPalette);
paletteTrigger.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  openPalette();
});
document.addEventListener('keydown', (event) => {
  // event.code, so the shortcut holds on every keyboard layout and with macOS Option combos (wave 1 key rule).
  if (!(event.metaKey || event.ctrlKey) || event.code !== 'KeyK') return;
  event.preventDefault();
  if (!event.repeat) loadPalette().then(({ toggle }) => toggle()).catch(showWidgetError);
});

function adopt(home) {
  state.agents = home.agents;
  state.threads = home.threads;
  state.projects = home.projects;
  state.grades = home.grades;
  state.unread = new Map(home.presence.map((row) => [row.id, row.unread]));
  updateNowInbox(home.presence.reduce((total, row) => total + row.unread, 0));
  if (!state.agentId || !state.agents.some((agent) => agent.id === state.agentId)) {
    state.agentId = state.agents[0]?.id ?? null;
  }
}

function agentById(id) {
  return state.agents.find((agent) => agent.id === id);
}

function paint(el, agent) {
  if (!agent) return;
  el.style.setProperty('--agent', agent.color);
  el.style.setProperty('--ink', agent.appearance.ink);
}

const TRANSPORT_LABELS = {
  'hub-ask': 'via Hub',
  'codex-cli': 'via local Codex',
  'mcp-events': 'via Dot events',
  'grok-bot': 'via TOP DAWG',
};

function transportLabel(agent) {
  return TRANSPORT_LABELS[agent.transport] ?? '';
}

function presenceLine(agent) {
  const unread = state.unread.get(agent.id) ?? 0;
  if (unread) return `${agent.presence.status} · ${unread} unread`;
  return agent.presence.detail ? `${agent.presence.status} · ${agent.presence.detail}` : agent.presence.status;
}

function rosterMeta(agent) {
  if (agent.kind === 'guest') return 'Guest · no login';
  return [transportLabel(agent), presenceLine(agent)].filter(Boolean).join(' · ');
}

function renderPills() {
  const box = $('pills');
  replaceKeepingFocus(box, state.agents.filter((agent) => agent.kind !== 'guest').map((agent) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pill';
    button.dataset.key = `pill:${agent.id}`;
    button.setAttribute('aria-pressed', String(agent.id === state.agentId));
    paint(button, agent);
    const mark = document.createElement('span');
    mark.className = 'mini';
    mark.textContent = agent.avatar || agent.initials;
    mark.style.background = agent.color;
    mark.style.color = agent.appearance.ink;
    const name = document.createElement('span');
    name.textContent = agent.name;
    button.append(mark, name);
    button.onclick = () => {
      state.agentId = agent.id;
      renderPills();
    };
    return button;
  }));
}

function fillProjects() {
  const select = $('project');
  const current = select.value;
  const options = [
    new Option('New project', 'new'),
    new Option('Folder on this Mac', 'folder'),
  ];
  for (const project of state.projects) {
    if (project.kind === 'shared' || project.kind === 'thread') continue;
    options.push(new Option(project.name, project.id));
  }
  select.replaceChildren(...options);
  if (options.some((option) => option.value === current)) select.value = current;
  syncTarget();
}

function syncTarget() {
  const folder = $('project').value === 'folder';
  const known = $('project').value !== 'new' && $('project').value !== 'folder';
  $('target-label').textContent = folder ? 'Folder path' : 'Project name';
  $('target').placeholder = folder ? '/Users/you/Projects/repo' : 'e.g. agent-room';
  $('target').required = !known;
  $('target').disabled = known;
  if (known) {
    const project = state.projects.find((item) => item.id === $('project').value);
    $('target').value = project?.kind === 'folder' ? project.path : project?.name ?? '';
  }
}

function renderRoomThreads() {
  const nav = $('room-threads');
  if (!nav) return;
  renderRoomNav(nav, state.threads, {
    currentId: state.view === 'thread' ? state.chat?.id : null,
    query: $('q').value,
    onOpen: (id) => { location.hash = `#/threads/${id}`; },
    bind: (button, id) => bindIntent(button, 'thread', id),
  });
}

function renderThreads() {
  renderRoomThreads();
  const query = $('q').value.trim().toLowerCase();
  const nav = $('threads');
  const groups = state.projects.map((project) => ({
    ...project,
    threads: project.threads.filter((thread) => {
      if (!query) return true;
      const agent = agentById(thread.agent);
      return `${project.name} ${project.path ?? ''} ${agent?.name ?? ''} ${thread.title} ${thread.shared ? 'shared' : ''}`.toLowerCase().includes(query);
    }),
  })).filter((project) => project.threads.length);

  if (!groups.length) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = query ? 'Nothing matches.' : 'No project chats yet. Start one above.';
    nav.replaceChildren(empty);
    return;
  }

  replaceKeepingFocus(nav, groups.map((project) => {
    const group = document.createElement('div');
    group.className = 'group';
    const title = document.createElement('div');
    title.className = 'group-name';
    title.append(document.createTextNode(project.name));
    const count = document.createElement('span');
    count.textContent = String(project.threads.length);
    title.append(count);
    group.append(title);
    for (const thread of project.threads) {
      const agent = agentById(thread.agent);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'row';
      button.dataset.key = `thread:${thread.id}`;
      button.setAttribute('aria-current', String(state.view === 'thread' && state.chat?.id === thread.id));
      const name = document.createElement('strong');
      name.textContent = thread.title;
      const meta = document.createElement('small');
      const noun = thread.count === 1 ? 'message' : 'messages';
      const who = thread.shared ? 'Everyone seated' : (agent?.name ?? thread.agent);
      meta.textContent = `${who} · ${thread.count} ${noun}`;
      button.setAttribute('data-door', 'circle');
      button.append(name, meta);
      button.onclick = () => { location.hash = `#/threads/${thread.id}`; };
      bindIntent(button, 'thread', thread.id);
      group.append(archiveRow(button, thread));
    }
    return group;
  }));
}

function renderAgents() {
  const query = $('q').value.trim().toLowerCase();
  const agents = state.agents.filter((agent) => {
    if (!query) return true;
    return `${agent.name} ${agent.tell ?? ''} ${agent.role} ${agent.id} ${agent.presence.status}`.toLowerCase().includes(query);
  });
  replaceKeepingFocus($('agent-list'), agents.map((agent) => {
    const button = rosterButton(agent, rosterMeta(agent));
    button.dataset.key = `agent:${agent.id}`;
    button.setAttribute('aria-current', String(state.view === 'agent' && state.profile?.id === agent.id));
    bindIntent(button, 'agent', agent.id);
    return button;
  }));
}

function renderCount() {
  const seats = state.agents.filter((agent) => agent.kind !== 'guest');
  const guests = state.agents.length - seats.length;
  const online = seats.filter((agent) => agent.presence.status === 'online').length;
  const guestBit = guests === 0 ? '' : ` · ${guests} ${guests === 1 ? 'guest' : 'guests'}`;
  $('count').textContent = `${seats.length} agents · ${online} online${guestBit}`;
}

const ROOMS = ['porch', 'table', 'hearth', 'night-desk'];
const ROOM_LABELS = [
  ['porch', 'Porch'],
  ['table', 'Table'],
  ['hearth', 'Hearth'],
  ['night-desk', 'Night desk'],
];
const ROOM_LIST = {
  porch: 'On the porch',
  table: 'At the table',
  hearth: 'Sitting at the hearth',
  'night-desk': 'At the night desk',
};

function seatRoom(agent) {
  switch (agent.whereabouts) {
    case 'porch':
    case 'table':
    case 'hearth':
    case 'night-desk':
      return agent.whereabouts;
    default:
      return agent.presence?.status === 'online' ? 'table' : 'porch';
  }
}

function seatList(room) {
  const body = document.querySelector(`[data-room-body="${room}"]`);
  if (!body) return null;
  let list = body.querySelector(':scope > .house-seats');
  if (!list) {
    list = document.createElement('ul');
    list.className = 'chips house-seats';
    list.setAttribute('aria-label', ROOM_LIST[room]);
    body.append(list);
  }
  let empty = body.querySelector(':scope > .house-empty');
  if (!empty) {
    empty = document.createElement('p');
    empty.className = 'hint house-empty';
    empty.textContent = ROOM_EMPTY[room];
    body.append(empty);
  }
  return { list, empty };
}

function fillRoom(room, seats) {
  const slot = seatList(room);
  if (!slot) return;
  const line = ROOM_EMPTY[room];
  if (slot.empty.textContent !== line) slot.empty.textContent = line;
  slot.empty.hidden = seats.length > 0;
  slot.list.hidden = seats.length === 0;
  fillSeats(slot.list, seats, Object.fromEntries(state.unread));
}

function renderLivePresence() {
  for (const room of ROOMS) fillRoom(room, state.agents.filter((agent) => seatRoom(agent) === room));
}

const stoodFrom = new Map();

async function sitAtHearth(id, sit) {
  const local = agentById(id);
  let whereabouts = 'hearth';
  if (sit) {
    if (local?.whereabouts && local.whereabouts !== 'hearth') stoodFrom.set(id, local.whereabouts);
  } else {
    whereabouts = stoodFrom.get(id) ?? (local?.presence?.status === 'online' ? 'table' : 'porch');
    stoodFrom.delete(id);
  }
  const updated = await api(`/api/agents/${id}/presence`, {
    method: 'POST',
    body: { whereabouts },
  });
  applySeat(id, updated);
  if (state.profile?.id === id) {
    state.profile.presence = updated.presence;
    state.profile.whereabouts = updated.whereabouts;
  }
  renderChrome();
  return updated;
}

function applySeat(id, updated) {
  const local = agentById(id);
  if (!local) return;
  local.presence = updated.presence;
  local.whereabouts = updated.whereabouts;
}

function renderChrome() {
  renderPills();
  fillProjects();
  renderThreads();
  renderAgents();
  renderCount();
  paintCircleCount(document, state.threads, state.agents);
  renderLivePresence();
  paintOffices(document, state.agents);
  renderAwareness(state.agents);
  refreshGlance();
  // The night desk reads seats from here. The hearth list, when another slice owns it, can listen too.
  document.dispatchEvent(new CustomEvent('agent-room:home', {
    detail: { agents: state.agents, unread: Object.fromEntries(state.unread), threads: state.threads },
  }));
}

function messageElement({ id, role, agent, text, at, meta, tell, streaming, delivery }) {
  const profile = role === 'user' ? null : agentById(agent);
  const article = document.createElement('article');
  article.className = `msg ${role}`;
  if (id) article.dataset.messageId = id;
  if (profile) paint(article, profile);
  if (role === 'agent' && profile) markSpeaker(article, { name: profile.name, tell });
  const mark = document.createElement('span');
  mark.className = 'avatar';
  if (role === 'user') {
    mark.textContent = 'W';
    mark.style.background = '#3a3a42';
    mark.style.color = '#f4f1ea';
  } else if (profile) {
    mark.textContent = profile.avatar || profile.initials;
    mark.style.background = profile.color;
    mark.style.color = profile.appearance.ink;
  }
  const body = document.createElement('div');
  const head = document.createElement('header');
  const who = document.createElement('b');
  who.textContent = role === 'user' ? 'Warren' : (profile?.name ?? 'Agent');
  head.append(who);
  if (profile) {
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = profile.appearance.badge;
    const grade = document.createElement('span');
    grade.className = 'badge quiet';
    grade.textContent = `${profile.defaultGrade} · ${profile.defaultEffort}`;
    head.append(badge, grade);
  }
  // A group line the room wrote because the seat has no transport, or a real answer that came after the timeout.
  for (const [flag, label, title] of [
    ['canned', 'written line', 'This seat has no transport connected, so the room wrote this line.'],
    ['late', 'late', 'This answer came after the seat timed out.'],
  ]) {
    if (role !== 'agent' || !meta?.[flag]) continue;
    const tag = document.createElement('span');
    tag.className = 'badge quiet';
    tag.textContent = label;
    tag.title = title;
    head.append(tag);
  }
  const via = mcpVia(meta, agentById);
  if (via) head.append(via);
  if (at) {
    const time = document.createElement('time');
    time.dateTime = at;
    time.textContent = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    head.append(time);
    if (role === 'agent') head.append(voice.speaker(agent, spokenText(text)));
  }
  const paragraph = document.createElement('p');
  body.append(head);
  if (role === 'agent' && meta?.error && !streaming && !delivery) {
    article.classList.add('error');
    const status = document.createElement('span');
    status.className = 'message-failure';
    const icon = document.createElement('span');
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = '⚠ ';
    status.append(icon, 'Failed');
    body.append(status);
  }
  if (streaming || delivery) {
    paragraph.textContent = text;
    body.append(paragraph);
  } else {
    appendMessageBlocks(body, text, paragraph);
  }
  if (tell) body.append(tellLine(tell, profile?.color));
  article.append(mark, body);
  return { article, paragraph, head };
}

// Menu mode keeps the house on screen. The hash may move. The page does not.
let priorHash = location.hash || '#/';
let houseScene = atMenu(priorHash);
let keepHouse = false;

function show(view) {
  state.view = view;
  const kind = keepHouse && view === 'agent' ? 'artifact' : keepHouse && view === 'thread' ? 'circle' : '';
  if (!placeStay(document, kind)) {
    $('view-home').hidden = view !== 'home';
    $('view-thread').hidden = view !== 'thread';
    $('view-agent').hidden = view !== 'agent';
  }
  $('view-room-inbox').hidden = view !== 'room-inbox';
  $('view-acp').hidden = view !== 'acp';
  $('panel-coordinator').hidden = view === 'agent';
  $('panel-slate').hidden = view === 'agent';
  $('rail-inbox').hidden = view !== 'agent';
  renderThreads();
  renderAgents();
  hashMove?.sync();
}

async function openThread(id, current) {
  const chat = await views.read(`thread/${id}`, () => loadThread(id));
  if (!current()) return;
  $('text').value = drafts.open(id, $('text').value);
  state.chat = chat;
  show('thread');
  const held = chat.shared || chat.room;
  const agent = held ? null : agentById(chat.agent);
  const head = $('thread-head');
  head.replaceChildren();
  const title = document.createElement('div');
  const heading = document.createElement('h2');
  heading.textContent = chat.room ? chat.project.name : (chat.shared ? 'Shared thread' : (agent?.name ?? chat.agent));
  const meta = document.createElement('p');
  meta.className = 'meta';
  const where = chat.project.kind === 'folder' ? chat.project.path : `${chat.project.name} · new project`;
  const pair = chat.room === 'dot-architect';
  meta.textContent = pair
    ? 'Mention only. This thread holds Dot and Architect.'
    : (held ? `${QUIET} ${NO_WAKE}` : `${where} · ${agent ? `${agent.defaultGrade} · ${agent.defaultEffort}` : ''}`);
  title.append(heading, meta);
  if (chat.shared || pair) title.append(seatedList(chat.seats, agentById));
  $('text').placeholder = held ? PLACEHOLDER : SOLO_PLACEHOLDER;
  $('composer-hint').textContent = held ? COMPOSER : SOLO_COMPOSER;
  const back = document.createElement('a');
  back.href = '#/';
  back.className = 'ghost';
  back.textContent = 'Entrance';
  const actions = document.createElement('div');
  actions.className = 'voice-actions';
  actions.append(voice.callButton(agent, chat.id, () => {
    if (location.hash === `#/threads/${chat.id}`) void openThread(chat.id, pages.guard()).catch(queueRefresh);
  }, () => !delivery.sending), back);
  mountCircle(actions, 'thread', id);
  head.append(title, actions);
  const log = $('log');
  delivery.restore(chat.messages);
  const rows = [...chat.messages, ...delivery.rows(id)];
  if (rows.length) {
    log.replaceChildren(...rows.map((message) => messages.render(message).article));
  } else {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = held ? EMPTY : 'Say hello.';
    log.replaceChildren(empty);
  }
  $('send-err').hidden = true;
  syncSend();
  log.scrollTop = log.scrollHeight;
  $('text').focus();
  if (chat.room && chat.unread) {
    const cleared = await api(`/api/chats/${encodeURIComponent(id)}/read`, { method: 'POST', body: {} });
    chat.unread = cleared.unread ?? 0;
    const thread = state.threads.find((item) => item.id === id);
    if (thread) thread.unread = 0;
    renderRoomThreads();
  }
  const handoff = $('sitting-handoff');
  if (chat.shared && handoff) {
    handoff.hidden = false;
    void paintSittingHandoff(id);
  } else if (handoff) {
    handoff.hidden = true;
  }
  await paintSitting(id);
  prefetchNeighbors('thread', id);
  if (chat.agent) prefetch('agent', chat.agent);
}

let sittingGeneration = 0;
let handoffGeneration = 0;

async function paintSittingHandoff(chatId) {
  const root = $('sitting-handoff');
  if (!root) return;
  const generation = ++handoffGeneration;
  try {
    const tasks = await api('/api/coordinator/tasks');
    if (generation !== handoffGeneration || !inThread(chatId)) return;
    paintHandoff(root, tasks);
  } catch {
    if (generation !== handoffGeneration || !inThread(chatId)) return;
    paintHandoff(root, []);
  }
}

function clearSitting() {
  sittingGeneration += 1;
  handoffGeneration += 1;
  const root = $('sitting-cards');
  if (root) root.replaceChildren();
}

async function paintSitting(chatId) {
  const generation = ++sittingGeneration;
  const root = $('sitting-cards');
  if (!root || !inThread(chatId)) return;
  try {
    const data = await api(`/api/chats/${encodeURIComponent(chatId)}/cards`);
    if (generation !== sittingGeneration || !inThread(chatId)) return;
    paintSittingCards(root, {
      sittingId: chatId,
      cards: Array.isArray(data.cards) ? data.cards : [],
      onAnswer: async (card, choice) => {
        await api(`/api/chats/${encodeURIComponent(chatId)}/cards/${encodeURIComponent(card.id)}/answer`, {
          method: 'POST',
          body: { choice },
        });
        await paintSitting(chatId);
      },
    });
  } catch (err) {
    if (generation !== sittingGeneration || !inThread(chatId)) return;
    root.replaceChildren();
    const note = document.createElement('p');
    note.className = 'hint sitting-error';
    note.setAttribute('role', 'alert');
    note.textContent = err.message;
    root.append(note);
  }
}

function renderInbox(inbox, rail = $('rail-inbox')) {
  rail.replaceChildren();
  const heading = document.createElement('h2');
  heading.id = inbox.agent ? 'inbox-title' : 'room-inbox-title';
  heading.textContent = `${inbox.agent ? 'Inbox' : 'Room inbox'} · ${inbox.unread} unread`;
  rail.append(heading);
  if (!inbox.items.length) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = inbox.agent ? 'Nothing queued. A new chat or an @mention lands here.' : 'No unacked messages.';
    rail.append(empty);
    return;
  }
  for (const item of inbox.items) {
    const card = document.createElement('article');
    card.className = 'card inbox-item';
    const head = document.createElement('header');
    head.textContent = `${item.unread ? 'unread' : 'read'} · ${item.reason}`;
    if (!inbox.agent) head.prepend(`${agentById(item.agent)?.name ?? item.agent} · `);
    const paragraph = document.createElement('p');
    paragraph.textContent = item.text;
    card.append(head, paragraph);
    if (item.threadId) {
      const link = document.createElement('a');
      link.className = 'thread-link';
      link.href = `#/threads/${item.threadId}`;
      bindIntent(link, 'thread', item.threadId);
      link.textContent = 'Open thread';
      card.append(link);
    }
    if (item.unread) {
      const ack = document.createElement('button');
      ack.type = 'button';
      ack.className = 'ghost';
      ack.textContent = 'Ack';
      ack.onclick = async () => {
        try {
          await api(`/api/agents/${inbox.agent ?? item.agent}/inbox/${item.id}/ack`, { method: 'POST', body: {} });
        } catch (err) {
          ack.textContent = 'Ack failed, try again';
          ack.title = err.message;
          return;
        }
        // Redraw only through the one-at-a-time refresh, so an older inbox read cannot bring the item back.
        await queueRefresh();
        // The redraw removed the clicked button; keep keyboard focus in the inbox instead of the page top.
        const title = $(heading.id);
        if (title && document.activeElement === document.body) {
          title.tabIndex = -1;
          title.focus();
        }
      };
      card.append(ack);
    }
    rail.append(card);
  }
}

async function loadRoomInbox(current = () => location.hash === '#/inbox') {
  const { readInbox, renderRoomInbox } = await import('./inbox-count.js');
  const inbox = await readInbox(api);
  if (!current()) return;
  if (state.view !== 'room-inbox') show('room-inbox');
  renderRoomInbox($('view-room-inbox'), inbox);
}

async function openAgent(id, current) {
  const [profile, inbox, threads] = await views.read(`agent/${id}`, () => loadAgent(id));
  if (!current()) return;
  state.profile = profile;
  show('agent');
  const root = $('profile');
  root.replaceChildren();
  paint(root, profile);
  mountCircle(root, 'seat', id);

  const identity = document.createElement('article');
  identity.className = 'identity';
  paint(identity, profile);
  const mark = document.createElement('span');
  mark.className = 'avatar';
  mark.textContent = profile.avatar || profile.initials;
  mark.style.background = profile.color;
  mark.style.color = profile.appearance.ink;
  const about = document.createElement('div');
  const heading = document.createElement('h2');
  heading.textContent = profile.name;
  const role = document.createElement('p');
  role.className = 'hint';
  role.textContent = profile.kind === 'guest'
    ? 'Guest · no login'
    : [profile.role, transportLabel(profile)].filter(Boolean).join(' · ');
  const line = document.createElement('p');
  line.id = 'profile-presence';
  line.textContent = presenceLine(profile);
  const badge = document.createElement('span');
  badge.className = 'badge';
  paint(badge, profile);
  badge.textContent = profile.appearance.badge;
  line.append(' ', badge);
  const presence = document.createElement('select');
  presence.setAttribute('aria-label', 'Presence');
  for (const status of ['online', 'asleep', 'idle', 'away']) {
    const option = new Option(status.charAt(0).toUpperCase() + status.slice(1), status);
    option.selected = status === profile.presence.status;
    presence.append(option);
  }
  const room = document.createElement('select');
  room.setAttribute('aria-label', 'Room');
  for (const [value, label] of ROOM_LABELS) {
    const option = new Option(label, value);
    option.selected = value === profile.whereabouts;
    room.append(option);
  }
  const controls = document.createElement('div');
  controls.className = 'seat-controls';
  controls.append(presence, room);
  presence.onchange = async () => {
    const current = pages.guard();
    const updated = await api(`/api/agents/${id}/presence`, {
      method: 'POST',
      body: { status: presence.value, detail: profile.presence.detail },
    });
    applySeat(id, updated);
    renderChrome();
    views.invalidate(`agent/${id}`);
    await openAgent(id, current);
  };
  room.onchange = async () => {
    const current = pages.guard();
    const updated = await api(`/api/agents/${id}/presence`, {
      method: 'POST',
      body: { whereabouts: room.value },
    });
    applySeat(id, updated);
    renderChrome();
    views.invalidate(`agent/${id}`);
    await openAgent(id, current);
  };
  about.append(heading, role, line, controls);
  identity.append(mark, about);
  if (profile.kind === 'guest') {
    const note = document.createElement('p');
    note.className = 'hint';
    note.textContent = 'Named on the roster. No login.';
    root.append(identity, note);
    return;
  }

  const grades = document.createElement('div');
  grades.className = 'grades';
  for (const grade of profile.grades) {
    const chip = document.createElement('span');
    chip.className = 'grade';
    chip.textContent = grade === profile.defaultGrade ? `${grade} · default` : grade;
    grades.append(chip);
  }
  const effort = document.createElement('span');
  effort.className = 'hint';
  effort.textContent = `effort ${profile.defaultEffort}`;
  grades.append(effort);
  const binding = document.createElement('p');
  binding.className = 'hint';
  binding.textContent = 'Grade letters only. Bindings stay in config/grades.yaml, and Warren picks them.';

  const rulesTitle = document.createElement('h2');
  rulesTitle.textContent = 'Room rules in this prompt';
  const rules = document.createElement('ul');
  rules.className = 'rules';
  for (const lineText of [
    'Reply only when @mentioned or @all, unless everyone-responds is on. It defaults to off.',
    'No bare acknowledgements. Answer, result, question, or blocker.',
    'Point, don\'t repeat. Link to the other agent\'s message.',
    'A decision card never grants a spend, contact, or share gate.',
  ]) {
    const item = document.createElement('li');
    item.textContent = lineText;
    rules.append(item);
  }
  const prompt = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'System prompt';
  prompt.append(summary);
  prompt.addEventListener('toggle', async () => {
    if (!prompt.open || prompt.dataset.loaded) return;
    const body = await api(`/api/agents/${id}/prompt`);
    const pre = document.createElement('pre');
    pre.textContent = body.systemPrompt;
    prompt.append(pre);
    prompt.dataset.loaded = '1';
  });

  const appearTitle = document.createElement('h2');
  appearTitle.textContent = 'How this bot appears';
  const sample = messageElement({
    role: 'agent',
    agent: profile.id,
    text: 'Same color, same badge, every time I show up in a thread.',
  }).article;

  const threadTitle = document.createElement('h2');
  threadTitle.textContent = 'Threads';
  const threadList = document.createElement('div');
  if (!threads.length) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = 'No threads with this bot yet.';
    threadList.append(empty);
  } else {
    for (const thread of threads) {
      const link = document.createElement('a');
      link.className = 'row thread-link';
      link.href = `#/threads/${thread.id}`;
      bindIntent(link, 'thread', thread.id);
      const name = document.createElement('strong');
      name.textContent = thread.project.name;
      const meta = document.createElement('small');
      meta.textContent = `${thread.count} messages`;
      link.append(name, meta);
      threadList.append(link);
    }
  }

  const chat = document.createElement('button');
  chat.type = 'button';
  chat.className = 'go';
  chat.textContent = `New chat with ${profile.name}`;
  chat.onclick = () => {
    state.agentId = profile.id;
    renderPills();
    $('project').value = 'new';
    syncTarget();
    $('target').focus();
  };

  const actions = document.createElement('div');
  actions.className = 'voice-actions';
  actions.append(chat, voice.callButton(profile));
  const replay = document.createElement('div');
  root.append(identity, boardActivity(id), replay, grades, binding, actions, rulesTitle, rules, prompt, appearTitle, sample, threadTitle, threadList);
  loadReplay().then(({ replayStrip }) => {
    if (replay.isConnected && location.hash === `#/agents/${id}`) replay.replaceWith(replayStrip(id, api));
  }).catch(() => { replay.textContent = 'Replay unavailable'; });
  renderInbox(inbox);
  prefetchNeighbors('agent', id);
  if (threads[0]) prefetch('thread', threads[0].id);
}

function showHome() {
  state.chat = null;
  state.profile = null;
  show('home');
  loadMorningBrief();
  renderLivePresence();
  if (state.threads[0]) prefetch('thread', state.threads[0].id);
  if (state.agents[0]) prefetch('agent', state.agents[0].id);
}

let streamStopped = false;
function notice(text) {
  const box = $('notice');
  box.textContent = text || (streamStopped ? 'Live updates stopped. Reload the page to see new messages.' : '');
  box.hidden = !box.textContent;
}

const pages = createNavigation(() => location.hash || '#/');
const syncSend = () => { $('send').disabled = pages.loading || delivery.sending; };

async function route() {
  voice.leave();
  clearSitting();
  const current = pages.begin();
  syncSend();
  notice('');
  const hash = location.hash || '#/';
  const from = priorHash;
  priorHash = hash;
  const kind = stayKind(from, hash, houseScene);
  keepHouse = kind !== '';
  const agent = hash.match(/^#\/agents\/([a-z][a-z0-9-]*)$/);
  const thread = hash.match(/^#\/threads\/([\w-]+)$/);
  try {
    if (agent) await openAgent(agent[1], current);
    else if (thread) await openThread(thread[1], current);
    else if (hash === '#/inbox') await loadRoomInbox(current);
    else if (hash.startsWith('#/acp')) show('acp'); // acp.js renders the content
    else showHome();
  } catch (err) {
    if (!current()) return;
    keepHouse = false;
    showHome();
    notice(`Could not open that page: ${err.message}.`);
  } finally {
    if (current()) houseScene = nextScene(keepHouse ? kind : '', state.view, hash);
    current.end();
    syncSend();
  }
}

function projectBody() {
  const selected = $('project').value;
  if (selected === 'new') return { kind: 'new', name: $('target').value };
  if (selected === 'folder') return { kind: 'folder', path: $('target').value };
  const project = state.projects.find((item) => item.id === selected);
  if (!project) throw new Error('pick a project');
  return project.kind === 'folder'
    ? { kind: 'folder', path: project.path }
    : { kind: 'new', name: project.name };
}

const inThread = (id) => state.view === 'thread' && state.chat?.id === id;
const messages = createMessageView(messageElement, (id) => delivery.retry(id));

async function streamMessage(chatId, text, onEvent, signal) {
  const response = await fetch(`/api/chats/${chatId}/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ text }),
    signal,
  });
  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.error || response.statusText);
  }
  await readChatEvents(response, (event) => {
    if (event.type === 'error') throw new Error(event.error);
    onEvent(event);
  });
}

const sendError = createSendError($('send-err'));
const delivery = createInstantChat({
  onRow(threadId, row) {
    if (!row.delivery && !row.streaming && !row.discard) views.invalidate(`thread/${threadId}`);
    if (inThread(threadId)) {
      sendError.row(row);
      messages.update($('log'), row);
      const text = noticeForSeat(row, agentById(row.agent)?.name);
      const article = text && $('log').querySelector(`[data-message-id="${CSS.escape(row.id)}"]`);
      if (article && article.previousElementSibling?.className !== 'fade-banner') {
        const kind = row.meta.toy === 'deal' ? 'fight' : 'seat';
        const banner = placeFadeBanner(article, text, { kind });
        accompanyBanner(text, { kind, banner, color: agentById(row.agent)?.color });
      }
    }
    if (row.role === 'agent' && row.at && delivery.sending && inThread(threadId)) voice.reply(row.agent, spokenText(row.text));
  },
  onError(threadId, message) {
    if (inThread(threadId)) sendError.show(message);
  },
  onSending(threadId, sending) {
    syncSend();
    if (!sending && inThread(threadId)) {
      $('text').focus();
      if (state.chat?.room) {
        void api(`/api/chats/${encodeURIComponent(threadId)}/read`, { method: 'POST', body: {} }).then(() => {
          const thread = state.threads.find((item) => item.id === threadId);
          if (thread) thread.unread = 0;
          renderRoomThreads();
        }).catch(() => {});
      }
    }
  },
  async post(threadId, body, receive) {
    const response = await fetch(`/api/chats/${threadId}/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const data = await response.json();
      throw new Error(data.error || response.statusText);
    }
    await readChatEvents(response, receive);
  },
});

function sendMessage(event) {
  event.preventDefault();
  const text = $('text').value.trim();
  if (!text || !state.chat || delivery.sending || pages.loading) return;
  $('text').value = '';
  void delivery.send(state.chat.id, text);
}

function slug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
}

function fillAddGrades() {
  const box = $('add-grades');
  box.replaceChildren(...state.grades.grades.map((grade) => {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = grade;
    input.checked = grade === 'B';
    label.append(input, document.createTextNode(` ${grade}`));
    box.append(label);
    return label;
  }));
  $('add-grade').replaceChildren(...state.grades.grades.map((grade) => new Option(grade, grade)));
  $('add-grade').value = 'B';
  $('add-effort').replaceChildren(...state.grades.effort.map((effort) => new Option(effort, effort)));
  $('add-effort').value = 'medium';
}

function openAdd() {
  $('add-err').textContent = '';
  $('add-name').value = '';
  $('add-id').value = '';
  $('add-role').value = '';
  $('add-guest').checked = false;
  syncGuestFields();
  fillAddGrades();
  $('add-dialog').showModal();
  $('add-name').focus();
}

function syncGuestFields() {
  const guest = $('add-guest').checked;
  $('add-role').closest('label').hidden = guest;
  $('add-bot').hidden = guest;
}

let idTouched = false;

function bind() {
  $('project').onchange = syncTarget;
  $('new-chat').onsubmit = async (event) => {
    event.preventDefault();
    $('new-err').textContent = '';
    try {
      if (!state.agentId) throw new Error('pick an agent');
      const chat = await api('/api/chats', {
        method: 'POST',
        body: { agent: state.agentId, project: projectBody() },
      });
      $('target').value = '';
      location.hash = `#/threads/${chat.id}`;
      queueRefresh();
    } catch (err) {
      $('new-err').textContent = err.message;
    }
  };
  $('open-shared').onclick = async () => {
    try {
      const chat = await api('/api/chats', { method: 'POST', body: { shared: true } });
      location.hash = `#/threads/${chat.id}`;
      queueRefresh();
    } catch (err) {
      notice(err.message);
    }
  };
  $('composer').onsubmit = sendMessage;
  $('text').onkeydown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $('composer').requestSubmit();
    }
  };
  // Pages are routed by the hash, so the skip link moves focus itself instead of changing the page.
  document.querySelector('.skip').onclick = (event) => {
    event.preventDefault();
    $('main').focus();
  };
  $('q').oninput = () => {
    renderThreads();
    renderAgents();
  };
  $('open-add').onclick = openAdd;
  $('add-cancel').onclick = () => $('add-dialog').close();
  $('add-guest').onchange = syncGuestFields;
  $('add-name').oninput = () => {
    if (!idTouched) $('add-id').value = slug($('add-name').value);
  };
  $('add-id').oninput = () => { idTouched = true; };
  $('add-form').onsubmit = async (event) => {
    event.preventDefault();
    $('add-err').textContent = '';
    const guest = $('add-guest').checked;
    const grades = [...$('add-grades').querySelectorAll('input:checked')].map((input) => input.value);
    try {
      const profile = await api('/api/agents', {
        method: 'POST',
        body: guest ? {
          kind: 'guest',
          id: $('add-id').value.trim(),
          name: $('add-name').value.trim(),
          color: $('add-color').value,
        } : {
          id: $('add-id').value.trim(),
          name: $('add-name').value.trim(),
          role: $('add-role').value.trim(),
          color: $('add-color').value,
          grades,
          defaultGrade: $('add-grade').value,
          defaultEffort: $('add-effort').value,
          presence: 'idle',
        },
      });
      idTouched = false;
      $('add-dialog').close();
      await queueRefresh();
      location.hash = `#/agents/${profile.id}`;
    } catch (err) {
      $('add-err').textContent = err.message;
    }
  };
  window.addEventListener('hashchange', route);
  window.addEventListener('pagehide', voice.leave);
  document.addEventListener('keydown', (event) => {
    const direction = circleKey(event.key);
    if (!direction) return;
    if (!canDispatchShortcut(event, {
      blockedByDialog: Boolean(document.querySelector('dialog[open]')),
    })) return;
    const hash = location.hash || '#/';
    const seat = hash.match(/^#\/agents\/([a-z][a-z0-9-]*)$/);
    const thread = hash.match(/^#\/threads\/([\w-]+)$/);
    if (!seat && !thread) return;
    const kind = seat ? 'seat' : 'thread';
    const step = circleStep(kind, circleIds(kind), seat ? seat[1] : thread[1], direction);
    if (!step || step.hash === hash) return;
    event.preventDefault();
    location.hash = step.hash;
  });
}

const queueRefresh = createSerialRefresh(refresh);

async function refresh() {
  adopt(await api('/api/home'));
  renderChrome();
  if (state.view === 'thread' && state.chat) {
    mountCircle($('thread-head')?.querySelector('.voice-actions'), 'thread', state.chat.id);
  }
  if (state.view === 'room-inbox') await loadRoomInbox();
  if (state.view === 'agent' && state.profile) {
    mountCircle($('profile'), 'seat', state.profile.id);
    const id = state.profile.id;
    const agent = agentById(id);
    const line = $('profile-presence');
    if (line && agent && line.firstChild) line.firstChild.textContent = `${presenceLine(agent)} `;
    const inbox = await api(`/api/agents/${id}/inbox`);
    if (state.view === 'agent' && state.profile?.id === id) renderInbox(inbox);
  }
}

function connect() {
  const source = new EventSource('/api/events');
  startMcpFlow(source, api, () => state.agents);
  const on = (type, receive) => source.addEventListener(type, (event) => receive(JSON.parse(event.data)));
  on('thread', ({ thread }) => {
    views.invalidate(`agent/${thread.agent}`);
    queueRefresh();
  });
  on('agent', queueRefresh);
  on('presence', ({ agent }) => {
    views.invalidate(`agent/${agent}`);
    queueRefresh();
  });
  on('inbox', ({ agentId }) => {
    views.invalidate(`agent/${agentId}`);
    queueRefresh();
  });
  // Archive and delete change thread lists the view cache holds, and the event names no agent.
  on('chat', () => {
    views.clear();
    queueRefresh();
  });
  // Repaint Archived only when the archive changes, so other events never wipe an open delete confirm.
  for (const type of ['ready', 'chat']) source.addEventListener(type, () => renderArchived().catch(() => {}));
  // A chat deleted in another tab must not stay open here with a live composer.
  source.addEventListener('chat', (event) => {
    const { action, chatId } = JSON.parse(event.data);
    if (action === 'deleted') leaveIfOpen(chatId);
  });
  for (const type of ['message', 'token', 'reply.discard']) {
    on(type, (event) => delivery.consume(event.threadId, event));
  }
  on('card', ({ card }) => {
    if (card?.sittingId && inThread(card.sittingId)) void paintSitting(card.sittingId);
  });
  // The browser gives up after a refused connection; say so instead of showing a room that looks live.
  source.addEventListener('error', () => {
    if (source.readyState !== EventSource.CLOSED) return;
    streamStopped = true;
    notice('');
  });
  let connected = false;
  on('ready', () => {
    if (connected) {
      delivery.resetReplies();
      views.clear();
      void route();
    }
    connected = true;
    queueRefresh();
  });
}

startHouseClock();
startMorningLine();
bindTableau($('tableau'), {
  onEnter() { $('main').focus(); },
});
bindHearthSettle($('tableau'));

(async function boot() {
  adopt(await api('/api/home'));
  if (document.documentElement.classList.contains('tableau-open')) {
    const clock = pacificClock();
    settleTableau($('tableau'), state.agents, readSeed(document.documentElement), phaseOf(clock.hour, clock.minute));
  }
  bind();
  renderChrome();
  connect();
  startLiveStatus(() => state.agents);
  startHouseHours({
    api,
    prepareVoice: () => voice.prepare(),
    speak: (agent, text) => voice.speak(agent, text),
  });
  await startCircleJoin({ api }).catch((err) => {
    const line = $('circle-status');
    if (line) line.textContent = err.message;
  });
  bindCirclePresence(document, { api });
  bindCircleRing(document);
  startShelf({ api });
  startSteer({ api });
  await startLocalNotice({ api }).catch((err) => {
    const box = $('local-notice-err');
    if (box) box.textContent = err.message;
  });
  startBannerLayers(document);
  startEveningVisit(document);
  bindArtifactRoom(document, { api });
  bindSeatLine(document);
  bindDoorway(document, doorSwingOptions(document, {
    onEnter(entry) {
      raiseMoment(entry.title, { kind: entry.kind, color: entry.color });
    },
  }));
  bindCircleOpen(document);
  hashMove = bindTransitionFrames(document);
  bindCircleClose(document);
  bindCircleEmpty(document, { api });
  startToySlip({ api });
  startTableLeases({
    api,
    onTasks(tasks) {
      const root = $('sitting-handoff');
      if (!root || root.hidden) return;
      handoffGeneration += 1;
      paintHandoff(root, tasks);
    },
  });
  await route();
})().catch((err) => {
  notice(`Could not load the room: ${err.message}.`);
});
