// Every place the entrance can take you, and the objects in the room that open them.
// Each area has its own route, so it deep-links: `#/inbox` and `#/acp` are app views; the
// places that live on the home view are `#/?area=<id>`, which the app shows as home and the stage
// lands on (focus there, or the overlay a lane owns: `event`). Crossing performs every move.

export const AREAS = [
  { id: 'inbox', key: '1', label: 'Inbox', hash: '#/inbox' },
  { id: 'steer', key: '2', label: 'Steer desk', focus: '#steer' },
  { id: 'threads', key: '3', label: 'Threads', focus: '#room-threads' },
  { id: 'shelf', key: '4', label: 'Shelf', focus: '#shelf' },
  { id: 'flow', key: '5', label: 'Flow', focus: '#mcp-flow' },
  { id: 'acp', key: '6', label: 'ACP', hash: '#/acp' },
  { id: 'settings', key: '7', label: 'Settings', event: 'settings:open' },
  { id: 'help', key: '8', label: 'Help', event: 'help:open' },
  { id: 'today', key: '9', label: 'Today', focus: 'morning-brief' },
];

// Places only the props open. On phones, where props hide, they join the shortcut row unnumbered.
const EXTRA = [
  { id: 'board', label: 'Board activity', focus: '#house-glance' },
  { id: 'hearth', label: 'Hearth paper', focus: '#hearth-paper' },
  { id: 'dot', label: 'Dot’s thread', seat: 'gpt' },
];

export const PROP_ONLY = EXTRA.map((area) => area.id);

export function areaById(id) {
  return AREAS.find((area) => area.id === id) ?? EXTRA.find((area) => area.id === id) ?? null;
}

/** The route for an area that lives on the home view (or an app view of its own). */
export function routeOf(area) {
  return area.hash ?? `#/?area=${encodeURIComponent(area.id)}`;
}

/** The home-view area a route lands on, or null. */
export function areaOfRoute(hash) {
  const match = /^#\/\?area=([a-z]+)$/.exec(hash ?? '');
  const area = match ? areaById(match[1]) : null;
  return area && !area.hash && !area.seat ? area : null;
}

// Props as doors, in world space. `art` is drawn in the button; the label is always visible.
export const DOORS = [
  { id: 'shelf', area: 'shelf', label: 'Shelf', x: 74, y: 372 },
  { id: 'book', area: 'threads', label: 'Threads', x: 360, y: 478,
    art: '<path d="M2 14 Q14 6 20 13 Q26 6 38 14 V26 Q26 20 20 27 Q14 20 2 26z" fill="#efe6cf"/><path d="M1 14 V27 Q14 21 20 28 Q26 21 39 27 V14" fill="none" stroke="#6b2a22" stroke-width="2.4"/>' },
  { id: 'blueprints', area: 'acp', label: 'ACP', x: 262, y: 606 },
  { id: 'dial', area: 'settings', label: 'Settings', x: 402, y: 300,
    art: '<circle cx="20" cy="20" r="13" fill="#6b7380"/><circle cx="20" cy="20" r="10" fill="#2a2d33"/><path d="M20 20 L26 13" stroke="#e8e2d0" stroke-width="2.2" stroke-linecap="round"/><g stroke="#c8c6d0" stroke-width="1.4"><path d="M20 11 v2 M29 20 h-2 M11 20 h2"/></g>' },
  { id: 'binoculars', area: 'board', label: 'Board activity', x: 664, y: 356,
    art: '<rect x="6" y="10" width="12" height="16" rx="4" fill="#1b1b1e"/><rect x="22" y="10" width="12" height="16" rx="4" fill="#1b1b1e"/><rect x="16" y="14" width="8" height="5" fill="#55565c"/><circle cx="12" cy="24" r="3" fill="#7a8ea6"/><circle cx="28" cy="24" r="3" fill="#7a8ea6"/>' },
  { id: 'clock', area: 'today', label: 'Today', x: 930, y: 128 },
  { id: 'plan', area: 'help', label: 'Help', x: 1115, y: 144 },
  { id: 'tablet', area: 'dot', label: 'Dot’s thread', x: 880, y: 540,
    art: '<g transform="rotate(-70 20 20)"><rect x="8" y="4" width="24" height="32" rx="3" fill="#15171a"/><rect x="10" y="6" width="20" height="28" rx="2" fill="#237a5a"/><path d="M13 12 h12 M13 17 h9 M13 22 h11" stroke="#d8f5e7" stroke-width="1.6" opacity=".8"/></g>' },
  { id: 'egg', area: 'flow', label: 'Flow', x: 1196, y: 386,
    art: '<ellipse cx="20" cy="20" rx="11" ry="14" fill="#f1efe8"/><ellipse cx="21" cy="17" rx="7" ry="4" fill="#1c2a33"/><circle cx="23" cy="17" r="2" fill="#7ee6f2"/><path d="M8 32 h24" stroke="#9aa2a8" stroke-width="3" stroke-linecap="round"/>' },
  { id: 'clipboard', area: 'inbox', label: 'Inbox', x: 1122, y: 618,
    art: '<g transform="rotate(-8 20 20)"><rect x="8" y="4" width="24" height="32" rx="2" fill="#3c424b"/><rect x="11" y="8" width="18" height="25" fill="#efe9da"/><rect x="16" y="2" width="8" height="5" rx="1" fill="#9aa0a6"/><path d="M13 14 h13 M13 19 h11 M13 24 h13" stroke="#80858d" stroke-width="1.4"/></g>' },
  { id: 'quill', area: 'steer', label: 'Steer desk', x: 1296, y: 204,
    art: '<rect x="12" y="24" width="14" height="10" rx="2" fill="#1d1f24"/><path d="M19 26 C22 14 28 6 34 3 C30 10 26 18 21 27z" fill="#e9e4d6"/><path d="M19 26 L31 6" stroke="#9a948a" stroke-width="1"/>' },
  { id: 'paper', area: 'hearth', label: 'Hearth paper', x: 1418, y: 210,
    art: '<path d="M10 6 h20 l4 4 v24 h-24z" fill="#e9e5da"/><path d="M14 14 h14 M14 19 h12 M14 24 h14" stroke="#7a808a" stroke-width="1.5"/>' },
];

// Bare digits jump only from the entrance, never while typing or with a modifier held.
// Matched on event.code so keyboard layouts and macOS Option combos never remap them.
export function digitArea(event) {
  if (!event || event.defaultPrevented || event.repeat || event.isComposing) return null;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  const target = event.target;
  const editable = target?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]');
  if (editable) return null;
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code ?? '')?.[1];
  return digit ? AREAS.find((area) => area.key === digit) ?? null : null;
}
