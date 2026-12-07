// Reads `codex exec --json` stdout (one JSON event per line) and turns it into the Dot's visible text.
// codex is not installed in CI, so this reads defensively: unknown lines and events are skipped,
// and nothing here decides success or failure; the process exit status still does.
//
// Shapes read (all optional):
//   current exec:  {"type":"item.started"|"item.updated"|"item.completed","item":{"id","type":"agent_message","text"}}
//                  {"type":"turn.completed"}
//   legacy exec:   {"msg":{"type":"agent_message_delta","delta"}}  {"msg":{"type":"agent_message","message"}}
//                  {"msg":{"type":"task_complete","last_agent_message"}}
// Agent messages show in order, separated by a blank line. The final answer is the last completed
// agent message, the same text `codex exec -o` writes.

const LINE_LIMIT = 1024 * 1024;

export function createCodexEventReader({ onText = () => {}, onTurnDone = () => {} } = {}) {
  const shown = new Map(); // message key -> text shown so far
  let open; // key of the newest message that is still growing
  let current; // legacy delta stream's message key
  let legacyCount = 0;
  let final;
  let done = false;
  let buffer = '';
  let skipping = false;

  function show(key, text, { append = false } = {}) {
    if (typeof text !== 'string' || !text) return key;
    // One message can arrive as deltas of one shape and complete in another: keep it one message.
    if (!shown.has(key) && open !== undefined && !append && text.startsWith(shown.get(open))) key = open;
    const before = shown.get(key);
    open = key;
    if (before === undefined) {
      const lead = shown.size ? '\n\n' : '';
      shown.set(key, text);
      onText(lead + text);
    } else if (append) {
      shown.set(key, before + text);
      onText(text);
    } else if (text.length > before.length && text.startsWith(before)) {
      shown.set(key, text);
      onText(text.slice(before.length));
    }
    // A completed text that is not an extension of what showed only changes the final answer.
    return key;
  }

  function completed(key, text) {
    if (typeof text !== 'string') return;
    if (show(key, text) === open) open = undefined;
    final = text;
  }

  function event(value) {
    if (!value || typeof value !== 'object') return;
    const item = value.item;
    if (typeof value.type === 'string' && item && typeof item === 'object' && item.type === 'agent_message') {
      const key = 'item:' + String(item.id ?? '');
      if (value.type === 'item.completed') completed(key, item.text);
      else if (value.type === 'item.started' || value.type === 'item.updated') show(key, item.text);
      return;
    }
    if (value.type === 'turn.completed') {
      turnDone();
      return;
    }
    const msg = value.msg;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'agent_message_delta' && typeof msg.delta === 'string') {
      current ??= 'legacy:' + legacyCount++;
      show(current, msg.delta, { append: shown.has(current) });
    } else if (msg.type === 'agent_message') {
      current ??= 'legacy:' + legacyCount++;
      completed(current, msg.message);
      current = undefined;
    } else if (msg.type === 'task_complete') {
      if (typeof msg.last_agent_message === 'string') final = msg.last_agent_message;
      turnDone();
    }
  }

  function turnDone() {
    if (done) return;
    done = true;
    onTurnDone(final);
  }

  function line(text) {
    const trimmed = text.trim();
    if (!trimmed.startsWith('{')) return;
    try {
      event(JSON.parse(trimmed));
    } catch {
      // Not JSON: a warning or a partial line. The -o file still has the answer.
    }
  }

  return {
    write(chunk) {
      let text = buffer + chunk;
      buffer = '';
      let end;
      while ((end = text.indexOf('\n')) !== -1) {
        if (!skipping) line(text.slice(0, end));
        skipping = false;
        text = text.slice(end + 1);
      }
      if (skipping) return;
      if (text.length > LINE_LIMIT) skipping = true; // an overlong line is dropped up to its newline
      else buffer = text;
    },
    end() {
      if (!skipping && buffer) line(buffer);
      buffer = '';
    },
    get final() {
      return final;
    },
    get done() {
      return done;
    },
  };
}
