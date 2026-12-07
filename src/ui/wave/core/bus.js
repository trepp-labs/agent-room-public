/**
 * @typedef {{'mode:change': {from: 'place'|'work', to: 'place'|'work', reason: string},
 *   'settings:change': {key: string, value: boolean|string|number|null, previous: boolean|string|number|null},
 *   'room:navigate': {from: string, to: string}, 'help:open': undefined, 'tour:start': undefined,
 *   'agent:focus': {seat: string}, 'scene:update': {snapshot: unknown, seq: number},
 *   'scene:refresh': undefined}} WaveEvents
 */

export function createBus() {
  const events = new EventTarget();
  return {
    /**
     * @template {keyof WaveEvents} T
     * @param {T} type
     * @param {(detail: WaveEvents[T]) => void} fn
     * @returns {() => void}
     */
    on(type, fn) {
      const listener = (event) => fn(event.detail);
      events.addEventListener(type, listener);
      return () => events.removeEventListener(type, listener);
    },
    /**
     * @template {keyof WaveEvents} T
     * @param {T} type
     * @param {WaveEvents[T]} [detail]
     */
    emit(type, detail) {
      events.dispatchEvent(new CustomEvent(type, { detail }));
    },
  };
}
