import { createVad, wavBlob } from './lane12-vad.js';

export function createPhone({ dialog, player, microphone, voiceMode, transcribe, createChat, streamMessage }) {
  const title = dialog.querySelector('h2');
  const status = dialog.querySelector('[role="status"]');
  const transcript = dialog.querySelector('[role="log"]');
  const threadLink = dialog.querySelector('a');
  let active;

  function end() {
    if (!active) return;
    const session = active;
    active = null;
    session.controller.abort();
    session.vad.close();
    player.stop();
    if (session.sent) session.onEnd?.();
  }

  function close() {
    end();
    if (dialog.open) dialog.close();
  }

  dialog.querySelector('button').onclick = close;
  dialog.addEventListener('cancel', end);
  dialog.addEventListener('close', () => { if (!dialog.open) end(); });
  threadLink.addEventListener('click', close);

  function line(name, text = '') {
    const row = document.createElement('p');
    const label = document.createElement('strong');
    label.textContent = name;
    const words = document.createElement('span');
    words.textContent = text;
    row.append(label, words);
    transcript.append(row);
    return words;
  }

  function scroll() {
    transcript.scrollTop = transcript.scrollHeight;
  }

  async function start(agent, threadId, onEnd) {
    if (active) return;
    const controller = new AbortController();
    const { signal } = controller;
    let sendAbort;
    let latest = 0;
    let queue = Promise.resolve();
    let pending = 0;
    let context;
    let stream;
    let node;

    function statusFor(id, label) {
      if (vad.canSpeak(id)) status.textContent = label;
    }

    async function sendTurn(id, frames) {
      if (signal.aborted || id !== latest) return;
      sendAbort = new AbortController();
      try {
        await sendCurrent(id, frames, AbortSignal.any([signal, sendAbort.signal]));
      } finally {
        sendAbort = null;
      }
    }

    // A newer speech onset supersedes this turn, so re-check before anything is shown or sent.
    async function sendCurrent(id, frames, turnSignal) {
      const text = await transcribe(wavBlob(frames, context.sampleRate), turnSignal);
      turnSignal.throwIfAborted();
      if (id !== latest) return;
      if (!text) {
        statusFor(id, 'No speech recognized. Listening again.');
        return;
      }
      // The call signal, not turnSignal: aborting a create mid-flight could orphan a chat.
      if (!threadId) threadId = (await createChat(agent.id, signal)).id;
      signal.throwIfAborted();
      if (id !== latest) return;
      line('You', text);
      scroll();
      threadLink.href = `#/threads/${threadId}`;
      threadLink.hidden = false;
      session.sent = true;
      statusFor(id, `${agent.name} is replying…`);
      let words;
      let reply;
      await streamMessage(threadId, text, (event) => {
        if (event.type === 'token') {
          words ??= line(agent.name);
          words.textContent += event.text;
          scroll();
        }
        if (event.type === 'done') {
          reply = event.message.text;
          if (reply) {
            words ??= line(agent.name);
            words.textContent = reply;
            scroll();
          }
        }
      }, turnSignal);
      if (reply && vad.canSpeak(id)) {
        status.textContent = `${agent.name} is speaking…`;
        void player.play(agent.id, reply).then(() => {
          statusFor(id, 'Listening for speech…');
        }).catch((err) => {
          statusFor(id, `${err.message} Listening again.`);
        });
      } else {
        statusFor(id, 'Listening for speech…');
      }
    }

    const vad = createVad({
      onSpeech(id) {
        latest = id;
        const interrupted = player.stop() || sendAbort;
        sendAbort?.abort();
        status.textContent = interrupted ? 'Interrupted. Listening to you…' : 'Listening to you…';
      },
      onTurn(id, frames) {
        if (pending >= 3) {
          status.textContent = 'Voice is busy. Please repeat that in a moment.';
          return;
        }
        status.textContent = 'Transcribing…';
        pending++;
        queue = queue.then(() => sendTurn(id, frames)).catch((err) => {
          if (err.name !== 'AbortError') statusFor(id, `${err.message} Listening again.`);
        }).finally(() => { pending--; });
      },
    });
    const session = { controller, vad, onEnd, sent: false };
    active = session;
    title.textContent = `Call ${agent.name}`;
    status.textContent = 'Connecting microphone…';
    transcript.replaceChildren();
    threadLink.hidden = true;
    if (threadId) {
      threadLink.href = `#/threads/${threadId}`;
      threadLink.hidden = false;
    }
    dialog.showModal();

    const releaseMic = () => {
      if (node) {
        node.port.onmessage = null;
        node.port.close();
        node.disconnect();
      }
      stream?.getTracks().forEach((track) => track.stop());
      if (context && context.state !== 'closed') void context.close().catch(() => {});
    };
    signal.addEventListener('abort', releaseMic, { once: true });
    try {
      context = new AudioContext({ sampleRate: 16000 });
      if (!context.audioWorklet) throw new Error('This browser cannot stream microphone audio for calls.');
      await Promise.all([player.unlock(), context.resume()]);
      signal.throwIfAborted();
      if (await voiceMode(signal) !== 'whisper') {
        throw new Error('Phone calls require local Whisper. Set WHISPER_MODEL to a base.en or small.en model.');
      }
      signal.throwIfAborted();
      stream = await microphone(signal);
      signal.throwIfAborted();
      await context.audioWorklet.addModule('/ui/lane12-mic-worklet.js');
      signal.throwIfAborted();
      node = new AudioWorkletNode(context, 'call-microphone', { channelCount: 1, channelCountMode: 'explicit' });
      node.port.onmessage = ({ data }) => vad.push(data);
      node.onprocessorerror = () => {
        end();
        status.textContent = 'The microphone stream stopped. Close the call and try again.';
      };
      for (const track of stream.getAudioTracks()) track.addEventListener('ended', node.onprocessorerror);
      context.createMediaStreamSource(stream).connect(node).connect(context.destination);
      if (!signal.aborted && status.textContent === 'Connecting microphone…') {
        status.textContent = 'Listening for speech…';
      }
    } catch (err) {
      if (!signal.aborted) {
        end();
        status.textContent = err.name === 'NotAllowedError'
          ? 'Allow microphone access in this browser to make a call.' : err.message;
      }
    }
  }

  return { start, close };
}
