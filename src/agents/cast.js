// The cast sits on the seat. An empty prompt slot gets this block after the room rules.

const WARREN_LINE = 'Only Warren speaks as Warren; a card that needs his pick is left blank.';

function line(label, value) {
  const text = String(value ?? '').trim();
  return text ? `${label}: ${text}` : '';
}

export function castBlock(seat) {
  const lines = [
    line('Side', seat?.side),
    line('Tell', seat?.tell),
    line('Fight', seat?.fight),
    line('Toy', seat?.toy),
  ].filter(Boolean);
  if (!lines.length) return '';
  lines.push(WARREN_LINE);
  return lines.join('\n');
}
