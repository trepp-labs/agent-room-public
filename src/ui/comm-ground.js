// The one place a later settings screen picks the conversation ground.
// 'glass' turns glass on. 'black' or 'gunmetal' turns it off.
// Link /ui/comm-ground.css for the paint. This module sets the theme.

export const COMM_GROUND_THEMES = Object.freeze(['black', 'gunmetal', 'glass']);

function armChair(item) {
  if (item.dataset?.commChair === 'ready') return;
  if (item.dataset) item.dataset.commChair = 'ready';
  item.setAttribute?.('role', 'button');
  item.tabIndex = 0;
  if (!item.hasAttribute?.('aria-pressed')) item.setAttribute?.('aria-pressed', 'false');
  const name = item.textContent?.trim();
  if (name && !item.getAttribute?.('aria-label')) item.setAttribute?.('aria-label', `Choose ${name}`);
  const hue = item.style?.color;
  if (hue && item.style) item.style.boxShadow = `inset 3px 0 0 ${hue}`;
}

function chooseChair(panel, chair) {
  const name = chair.textContent?.trim();
  if (!name) return;
  for (const item of panel.querySelectorAll('.shared-seats li')) {
    item.setAttribute('aria-pressed', item === chair ? 'true' : 'false');
  }
  const field = panel.querySelector('#text');
  if (!field) return;
  const mention = `@${name}`;
  const lower = field.value.toLowerCase();
  const needle = mention.toLowerCase();
  let seen = false;
  let index = 0;
  while (index < lower.length) {
    const at = lower.indexOf(needle, index);
    if (at < 0) break;
    const after = lower[at + needle.length];
    if (!after || !/[\w-]/.test(after)) {
      seen = true;
      break;
    }
    index = at + 1;
  }
  if (!seen) {
    const gap = field.value && !/\s$/.test(field.value) ? ' ' : '';
    field.value = `${field.value}${gap}${mention} `;
  }
  field.focus?.();
}

function bindChairs(panel) {
  if (typeof panel.addEventListener !== 'function') return;
  if (panel.getAttribute('data-comm-chairs') === 'on') return;
  panel.setAttribute('data-comm-chairs', 'on');
  const arm = () => {
    for (const item of panel.querySelectorAll('.shared-seats li')) armChair(item);
  };
  arm();
  if (typeof MutationObserver === 'function') {
    try {
      const observer = new MutationObserver(arm);
      observer.observe(panel, { childList: true, subtree: true });
    } catch {
      // A stand-in panel is not a node. Chairs already in it are still armed.
    }
  }
  const chairOf = (event) => {
    const chair = event.target?.closest?.('.shared-seats li');
    if (!chair || !panel.contains(chair)) return null;
    return chair;
  };
  panel.addEventListener('click', (event) => {
    const chair = chairOf(event);
    if (chair) chooseChair(panel, chair);
  });
  panel.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const chair = chairOf(event);
    if (!chair) return;
    event.preventDefault?.();
    chooseChair(panel, chair);
  });
}

export function applyCommGround(theme, doc = globalThis.document) {
  switch (theme) {
    case 'black':
    case 'gunmetal':
    case 'glass':
      break;
    default: {
      const unexpected = theme;
      throw new Error(`unknown communication ground ${unexpected}`);
    }
  }
  const panel = doc?.getElementById?.('view-thread');
  if (!panel) throw new Error('communication panel missing');
  panel.setAttribute('data-comm-ground', theme);
  bindChairs(panel);
  return theme;
}
