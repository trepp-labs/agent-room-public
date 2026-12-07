// One notice in the header. Keep writes a single line on this Mac.
// The page alert still clears when the view changes. This line stays. Nothing is pushed.

export const NOTICE_LIMIT = 160;

export function paintLocalNotice(root, notice, { fromServer = false } = {}) {
  const line = typeof notice?.line === 'string' ? notice.line : '';
  const kept = root.querySelector('#local-notice-kept');
  const input = root.querySelector('#local-notice-line');
  if (kept) {
    kept.textContent = line;
    kept.hidden = line.length === 0;
  }
  const active = root.activeElement ?? globalThis.document?.activeElement;
  if (input && (fromServer || active !== input)) input.value = line;
}

// The form talks only to /api/notice. A missing form does nothing.
export function startLocalNotice({ api, root = globalThis.document } = {}) {
  const form = root.querySelector?.('#local-notice');
  if (!form || !api) return Promise.resolve();
  const input = root.querySelector('#local-notice-line');
  const err = root.querySelector('#local-notice-err');
  let busy = false;
  let writes = 0;

  form.onsubmit = async (event) => {
    event?.preventDefault?.();
    if (busy) return;
    busy = true;
    writes += 1;
    try {
      const saved = await api('/api/notice', { method: 'PUT', body: { line: input?.value ?? '' } });
      paintLocalNotice(root, saved, { fromServer: true });
      if (err) err.textContent = '';
    } catch (error) {
      if (err) err.textContent = error.message;
    } finally {
      busy = false;
    }
  };

  const seen = writes;
  return api('/api/notice').then((notice) => {
    if (seen === writes) paintLocalNotice(root, notice, { fromServer: true });
  });
}
