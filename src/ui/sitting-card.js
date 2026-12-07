// Yes/no painted in the open sitting. Buttons record a pick. They do not approve or spend.

export const SITTING_BANNER = 'Not an approval: approvals happen in the Deck or with Warren directly';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function deckHref(url) {
  if (typeof url !== 'string') return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    if (parsed.username || parsed.password) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

// A card that is not a plain yes/no for this sitting is shown as not answerable.
export function sittingCardReady(card, sittingId) {
  return Boolean(card)
    && card.sittingId === sittingId
    && card.kind === 'yesno'
    && card.addressedTo === 'warren'
    && card.grantsGate === false
    && card.gates?.spend === false
    && card.gates?.contact === false
    && card.gates?.share === false
    && card.banner === SITTING_BANNER
    && Array.isArray(card.options)
    && card.options.length === 2
    && card.options[0] === 'yes'
    && card.options[1] === 'no'
    && (card.status === 'open' || card.status === 'answered')
    && (card.status === 'open' || card.answer === 'yes' || card.answer === 'no');
}

function banner(card) {
  const note = el('p', 'banner', `${SITTING_BANNER} `);
  note.setAttribute('role', 'note');
  const href = deckHref(card.deckUrl);
  if (href) {
    const link = el('a', '', 'Open the Deck');
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    note.append(link);
  }
  return note;
}

function refused() {
  return el('p', 'sitting-state', 'This card is not a yes or no for this sitting.');
}

export function paintSittingCards(root, { sittingId, cards, onAnswer }) {
  const rows = Array.isArray(cards) ? cards : [];
  root.replaceChildren(...rows.map((card) => {
    const article = el('article', 'decision sitting-card');
    article.dataset.card = typeof card?.id === 'string' ? card.id : '';
    article.dataset.sitting = sittingId;
    if (!sittingCardReady(card, sittingId)) {
      article.append(refused());
      return article;
    }
    const prompt = el('h3', '', card.prompt);
    const state = el('p', 'sitting-state');
    article.append(prompt, banner(card), state);
    const verdict = typeof card.prompt === 'string' && card.prompt.startsWith('Verdict.');
    if (card.status === 'answered') {
      state.textContent = verdict && card.answer === 'yes'
        ? 'Warren confirmed this line. Does not grant a gate.'
        : `Answered: ${card.answer}. Does not grant a gate.`;
      return article;
    }
    state.textContent = verdict ? 'Confirm this line. Does not grant a gate.' : 'Yes or no. Does not grant a gate.';
    const choices = el('div', 'choices');
    for (const [choice, label] of [['yes', verdict ? 'Confirm' : 'Yes'], ['no', 'No']]) {
      const button = el('button', '', label);
      button.type = 'button';
      button.setAttribute('aria-label', `${label}. ${card.prompt}`);
      button.onclick = async () => {
        if (root.dataset.busy === '1') return;
        root.dataset.busy = '1';
        for (const control of choices.querySelectorAll('button')) control.disabled = true;
        try {
          await onAnswer(card, choice);
        } catch (err) {
          let alert = article.querySelector('.sitting-error');
          if (!alert) {
            alert = el('p', 'sitting-error');
            alert.setAttribute('role', 'alert');
            article.append(alert);
          }
          alert.textContent = err?.message || 'Could not record the answer';
        } finally {
          // Clear the lock even when a repaint replaced this card mid-answer (onAnswer and the card
          // event both repaint). Left set, it silently disables every later card in every sitting.
          root.dataset.busy = '';
          if (!article.isConnected) return;
          for (const control of choices.querySelectorAll('button')) control.disabled = false;
        }
      };
      choices.append(button);
    }
    article.append(choices);
    return article;
  }));
}
