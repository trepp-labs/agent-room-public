// Longest label at each @ wins, so "@ChatGPT Dot" does not also match a shorter "@ChatGPT".
export function findMentions(text, agents) {
  const source = String(text ?? '');
  if (/@all(?=$|[^\w-])/i.test(source)) return agents.map((agent) => agent.id);
  const labels = [];
  for (const agent of agents) {
    labels.push({ id: agent.id, label: agent.name });
    if (agent.id.toLowerCase() !== agent.name.toLowerCase()) labels.push({ id: agent.id, label: agent.id });
  }
  labels.sort((a, b) => b.label.length - a.label.length);
  const lower = source.toLowerCase();
  const hits = [];
  let index = 0;
  while (index < source.length) {
    if (source[index] !== '@') {
      index += 1;
      continue;
    }
    const rest = lower.slice(index + 1);
    const match = labels.find((item) => {
      const needle = item.label.toLowerCase();
      if (!rest.startsWith(needle)) return false;
      const after = rest[needle.length];
      return !after || !/[\w-]/.test(after);
    });
    if (!match) {
      index += 1;
      continue;
    }
    if (!hits.includes(match.id)) hits.push(match.id);
    index += 1 + match.label.length;
  }
  return hits;
}
