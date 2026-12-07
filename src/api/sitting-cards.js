// A yes/no on the open chat, which is the current sitting.
// Warren's pick is recorded here. It does not spend, and it does not grant a gate.
// The shared thread and the cast are not this module's.

import { BANNER, DECK_URL } from '../coordinator/decision-cards.js';
import { HttpError, rejectUnknown } from '../coordinator/errors.js';

const CARD_GATE = 'a card cannot grant a gate';
const CLOSED = { spend: false, contact: false, share: false };

function fail(statusCode, message, fields) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (fields) error.fields = fields;
  throw error;
}

function raise(err) {
  if (err instanceof HttpError) fail(err.status, err.message, err.fields);
  throw err;
}

function live(chat) {
  if (!chat) fail(404, 'no such chat');
  if (chat.archivedAt) fail(409, 'that sitting is not open');
  return chat;
}

// The sitting copy always wears the banner. The stored card still cannot grant a gate.
export function sittingView(card) {
  return {
    ...card,
    sittingId: card.sittingId ?? null,
    banner: BANNER,
    deckUrl: card.deckUrl || DECK_URL,
    grantsGate: false,
    gates: { ...CLOSED },
  };
}

export function createSittingCards({ coord }) {
  function owned(chat, cardId) {
    return coord.listCards().find((card) => card.id === cardId && card.sittingId === chat.id && card.kind === 'yesno');
  }

  return {
    list(chat) {
      live(chat);
      const cards = coord.listCards()
        .filter((card) => card.sittingId === chat.id && card.kind === 'yesno')
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(sittingView);
      return { cards };
    },

    open(chat, body) {
      live(chat);
      rejectUnknown(body, ['prompt', 'from'], CARD_GATE);
      if (body.from != null && body.from !== chat.agent) fail(400, 'from is not in this sitting');
      let card;
      try {
        card = coord.openCard(
          { kind: 'yesno', prompt: body.prompt, from: chat.agent, addressedTo: 'warren' },
          { sittingId: chat.id },
        );
      } catch (err) {
        raise(err);
      }
      return sittingView(card);
    },

    answer(chat, cardId, body) {
      live(chat);
      rejectUnknown(body, ['choice'], CARD_GATE);
      if (!owned(chat, cardId)) fail(404, 'no such card');
      let result;
      try {
        // The person at this machine is Warren. The body cannot name a speaker or a gate.
        result = coord.answerCard(cardId, { by: 'warren', choice: body.choice });
      } catch (err) {
        raise(err);
      }
      return {
        card: sittingView(result.card),
        unblocked: result.unblocked,
        ...(result.repeat ? { repeat: true } : {}),
      };
    },
  };
}
