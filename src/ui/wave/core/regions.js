const definitions = [
  ['entrance', 'Entrance', 'Enter Agent Room from the tableau.', '#tableau'],
  ['header', 'Header and search', 'Find projects and threads or check the room summary.', '.room-header'],
  ['seats', 'Seats', 'See the agents and open a seat profile.', '.agents-block, #panel-room'],
  ['new-chat', 'New chat', 'Pick an agent and start a chat in a project or folder.', '#new-chat'],
  ['threads', 'Threads', 'Reopen room threads and project conversations.', '#room-threads, #threads, #archived-chats'],
  ['conversation', 'Conversation', 'Read the current thread and its replies.', '#view-thread'],
  ['composer', 'Composer', 'Write or dictate a message in the current thread.', '#composer, #composer-hint'],
  ['flow', 'Flow', 'See the room’s recent activity and handoffs.', '#mcp-flow'],
  ['awareness', 'Awareness and agent cards', 'See Board activity and what each agent is doing.', '.live-status-awareness, #house-glance, #view-agent'],
  ['steer', 'Steer desk', 'Read or leave a steer note for a seat.', '#steer'],
  ['inbox', 'Inbox', 'Review room items that need attention.', '#lane9-open, #lane9-inbox, #view-room-inbox, #rail-inbox'],
  ['acp', 'ACP workspace', 'Work with ACP agents and read their live session output.', '#view-acp'],
  ['terminal', 'Terminal', 'Read command output from an ACP session.', '.acp-term'],
];

const list = Object.freeze(definitions.map(([id, name, description, selector]) =>
  Object.freeze({ id, name, description, selector })));
const byId = new Map(list.map((region) => [region.id, region]));
const selector = ['[data-region]', ...list.map((region) => region.selector)].join(', ');

function regionOf(el) {
  for (let match = el?.closest?.(selector); match; match = match.parentElement?.closest(selector)) {
    const explicit = byId.get(match.dataset.region);
    const region = explicit ?? list.find((item) => match.matches(item.selector));
    if (region) return region;
  }
  return null;
}

export const regions = Object.freeze({ list, regionOf });
