import { button, closeOnEscape, element, portrait } from './toast.js';

export function replayFrames({ title, detail, lines = [] }) {
  return [...new Set([title, ...lines, detail].filter(Boolean))];
}

export function mountReplay({ record, bus, reduced, getFigures, focusRoom, inPlace }) {
  const dialog = element('dialog', 'wave-banner-replay');
  dialog.setAttribute('aria-labelledby', 'wave-banner-replay-title');
  document.body.append(dialog);
  let stop;
  let opener;
  let openerId;

  function restoreFocus() {
    if (dialog.open || (document.activeElement !== document.body && !dialog.contains(document.activeElement))) return;
    const today = document.querySelector('.wave-today[open]');
    const replacement = openerId && today?.querySelector(`[data-event-id="${CSS.escape(openerId)}"]`);
    const target = replacement || (opener?.isConnected && opener !== document.body ? opener : null) ||
      today?.querySelector('.wave-banner-dialog-head button');
    if (target) target.focus();
    else focusRoom();
  }

  function dismiss() {
    dialog.close();
    restoreFocus();
  }
  closeOnEscape(dialog, dismiss);

  function open(event, view) {
    clearTimeout(stop);
    if (!dialog.open) {
      opener = document.activeElement;
      openerId = opener?.dataset.eventId;
    }
    dialog.dataset.layer = view;
    dialog.style.setProperty('--moment-ink', event.color);
    const close = button('Close', dismiss);
    close.autofocus = true;
    const title = element('h2', 'wave-banner-replay-title', view === 'scene' ? 'Scene replay' : event.title);
    title.id = 'wave-banner-replay-title';
    const head = element('header', 'wave-banner-dialog-head');
    head.append(title, close);

    if (view === 'pop') {
      const image = element('img', 'wave-banner-pop-image');
      image.alt = '';
      image.src = event.layers.pop.image;
      dialog.replaceChildren(head, image);
      record(event, 'image');
    } else {
      const stage = element('div', 'wave-banner-replay-stage');
      const figure = element('div', 'wave-banner-replay-figure');
      const place = inPlace();
      const kit = place ? getFigures() : null;
      const cast = event.seat && kit?.figure?.(event.seat, { pose: 'standing', size: 110, still: true, label: false });
      figure.append(cast || portrait(place ? event : { initials: event.initials }, kit));
      const script = element('ol', 'wave-banner-script');
      const frames = replayFrames(event);
      const step = event.layers.scene.duration / frames.length;
      for (const [index, line] of frames.entries()) {
        const frame = element('li', 'wave-banner-frame', line);
        frame.style.setProperty('--frame-delay', `${index * step}ms`);
        frame.style.setProperty('--frame-length', `${step}ms`);
        script.append(frame);
      }
      stage.append(figure, script);
      dialog.replaceChildren(head, stage);
      if (!reduced()) dialog.append(element('div', 'wave-banner-replay-progress'));
      if (place) bus.emit('banner:replay', { event, stage: figure });
      record(event, 'replay');
      stop = setTimeout(dismiss, event.layers.scene.duration);
    }
    if (!dialog.open) dialog.showModal();
    else close.focus();
  }

  dialog.addEventListener('close', () => {
    clearTimeout(stop);
    queueMicrotask(restoreFocus);
  });

  return { pop: (event) => open(event, 'pop'), play: (event) => open(event, 'scene') };
}
