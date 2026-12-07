// Points the page's tab icon and home-screen icon at the default app icon (assets/icons/default, copied here by
// scripts/build-icons.mjs). It retargets the page's one existing rel=icon link rather than adding a second one,
// and adds an apple-touch-icon link only when the page has none. Nothing else in the DOM changes.
const BASE = '/ui/wave/icon/';
export const FAVICON = `${BASE}favicon-32.png`;
export const TOUCH_ICON = `${BASE}apple-touch-icon.png`;

function point(link, { type, sizes, href }) {
  // Type and sizes first, so a browser that reacts to the href change already sees what the new file is.
  if (type) link.setAttribute('type', type);
  link.setAttribute('sizes', sizes);
  if (link.getAttribute('href') !== href) link.setAttribute('href', href);
}

export default function mount({ doc = globalThis.document } = {}) {
  const head = doc?.head;
  if (!head) return;
  let icon = head.querySelector('link[rel~="icon"]');
  if (!icon) {
    icon = doc.createElement('link');
    icon.setAttribute('rel', 'icon');
    head.append(icon);
  }
  point(icon, { type: 'image/png', sizes: '32x32', href: FAVICON });

  let touch = head.querySelector('link[rel="apple-touch-icon"]');
  if (!touch) {
    touch = doc.createElement('link');
    touch.setAttribute('rel', 'apple-touch-icon');
    head.append(touch);
  }
  point(touch, { sizes: '180x180', href: TOUCH_ICON });
}
