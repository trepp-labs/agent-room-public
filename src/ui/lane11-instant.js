export function createViewCache({ limit = 8, ttl = 15_000, now = Date.now } = {}) {
  const entries = new Map();
  function read(key, load) {
    const hit = entries.get(key);
    if (hit && (!hit.expires || hit.expires > now())) {
      entries.delete(key);
      entries.set(key, hit);
      return hit.promise;
    }
    const entry = {};
    entry.promise = Promise.resolve().then(load).then((value) => {
      entry.expires = now() + ttl;
      return entry.invalid ? read(key, load) : value;
    }, (error) => {
      if (entries.get(key) === entry) entries.delete(key);
      throw error;
    });
    entries.delete(key);
    entries.set(key, entry);
    if (entries.size > limit) entries.delete(entries.keys().next().value);
    return entry.promise;
  }
  return {
    read,
    prefetch(key, load) { void read(key, load).catch(() => {}); },
    invalidate(key) {
      const entry = entries.get(key);
      if (entry) entry.invalid = true;
      entries.delete(key);
    },
    clear() {
      for (const entry of entries.values()) entry.invalid = true;
      entries.clear();
    },
  };
}

export function createReplyAssembly() {
  const streams = new Map();
  const finished = new Set();
  function finish(id) {
    streams.delete(id);
    finished.add(id);
    if (finished.size > 128) finished.delete(finished.values().next().value);
  }
  return {
    chunk({ threadId, replyId, agent, seq, text }) {
      if (!replyId || finished.has(replyId)) return;
      if (!streams.has(replyId)) {
        streams.set(replyId, {
          threadId,
          row: { id: replyId, role: 'agent', agent, text: '', streaming: true },
          next: 0,
          waiting: new Map(),
        });
      }
      const stream = streams.get(replyId);
      if (seq < stream.next) return;
      stream.waiting.set(seq, text);
      if (!stream.waiting.has(stream.next)) return;
      let nextText = stream.row.text;
      while (stream.waiting.has(stream.next)) {
        nextText += stream.waiting.get(stream.next);
        stream.waiting.delete(stream.next++);
      }
      stream.row = { ...stream.row, text: nextText };
      return stream.row;
    },
    finish,
    restore(id) {
      if (streams.has(id)) finish(id);
    },
    reset(discard) {
      for (const [id, { threadId }] of streams) {
        finish(id);
        discard(threadId, { id, discard: true });
      }
    },
    rows(threadId) {
      return [...streams.values()].filter((entry) => entry.threadId === threadId).map((entry) => entry.row);
    },
  };
}

export function createInstantChat({ onRow, onError, onSending, post, clientId = () => crypto.randomUUID() }) {
  const deliveries = new Map();
  const replies = createReplyAssembly();
  const confirmed = new Set();
  let sending = false;

  function confirm(message) {
    if (message.clientId) deliveries.delete(message.clientId);
    if (message.role === 'agent') replies.finish(message.id);
  }

  function consume(threadId, event) {
    const { message } = event;
    if (message) {
      confirm(message);
      if (confirmed.has(message.id)) return;
      confirmed.add(message.id);
      if (confirmed.size > 256) confirmed.delete(confirmed.values().next().value);
      onRow(threadId, message);
    } else if (event.type === 'token') {
      const row = replies.chunk({ ...event, threadId });
      if (row) onRow(threadId, row);
    } else if (event.type === 'reply.discard') {
      replies.finish(event.replyId);
      onRow(threadId, { id: event.replyId, discard: true });
    }
  }

  async function deliver(job) {
    if (sending) return;
    const { threadId } = job;
    const { id, text } = job.row;
    sending = true;
    job.row = { ...job.row, delivery: 'pending' };
    onRow(threadId, job.row);
    onSending(threadId, true);
    onError(threadId, '');
    try {
      await post(threadId, { text, clientId: id }, (event) => {
        if (event.type === 'error') throw new Error(event.error);
        consume(threadId, event);
      });
      if (deliveries.has(id)) throw new Error('The room did not confirm delivery.');
    } catch (error) {
      if (deliveries.has(id)) {
        job.row = { ...job.row, delivery: 'failed' };
        onRow(threadId, job.row);
      } else {
        onError(threadId, error.message);
      }
    } finally {
      sending = false;
      onSending(threadId, false);
    }
  }

  return {
    get sending() { return sending; },
    consume,
    resetReplies() { replies.reset(onRow); },
    restore(messages) {
      for (const message of messages) {
        if (message.clientId) deliveries.delete(message.clientId);
        if (message.role === 'agent') replies.restore(message.id);
      }
    },
    send(threadId, text) {
      if (sending) return;
      const id = clientId();
      const job = { threadId, row: { id, role: 'user', text, at: new Date().toISOString() } };
      deliveries.set(id, job);
      return deliver(job);
    },
    retry(id) {
      const job = deliveries.get(id);
      if (job?.row.delivery === 'failed') return deliver(job);
    },
    rows(threadId) {
      const unsent = [...deliveries.values()].filter((job) => job.threadId === threadId);
      return [...unsent.map((job) => job.row), ...replies.rows(threadId)];
    },
  };
}

export async function readChatEvents(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
        if (data) onEvent(JSON.parse(data));
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createMessageView(messageElement, onRetry) {
  function render(row) {
    const rendered = messageElement(row);
    const { article } = rendered;
    article.dataset.messageId = row.id;
    if (row.streaming) article.classList.add('pending');
    if (row.delivery) {
      article.dataset.delivery = row.delivery;
      const status = document.createElement('span');
      status.className = 'delivery-status';
      status.textContent = row.delivery === 'pending' ? 'Sending…' : 'Send failed';
      const header = article.querySelector('header');
      header.append(status);
      if (row.delivery === 'failed') {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'ghost delivery-retry';
        retry.textContent = 'Retry';
        retry.onclick = () => onRetry(row.id);
        header.append(retry);
      }
    }
    return rendered;
  }

  function update(log, row) {
    const previousId = CSS.escape(row.clientId ?? row.id);
    const previous = log.querySelector(`[data-message-id="${previousId}"]`);
    const confirmed = log.querySelector(`[data-message-id="${CSS.escape(row.id)}"]`);
    // The log is aria-live: hold announcements while a reply streams so it is read once, finished.
    if (row.streaming) log.setAttribute('aria-busy', 'true');
    else log.removeAttribute('aria-busy');
    if (row.discard) {
      previous?.remove();
      return;
    }
    if (confirmed && !confirmed.dataset.delivery && !confirmed.classList.contains('pending')) {
      if (previous !== confirmed) previous?.remove();
      return;
    }

    if (row.streaming && previous) {
      previous.querySelector('p').textContent = row.text;
    } else {
      log.querySelector('.hint')?.remove();
      const { article } = render(row);
      if (previous) previous.replaceWith(article);
      else log.append(article);
    }
    log.scrollTop = log.scrollHeight;
  }

  return { render, update };
}
