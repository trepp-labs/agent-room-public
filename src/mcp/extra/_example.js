// Example extra tool. Files starting with an underscore are skipped.
export default function example() {
  return [{
    name: 'room_example',
    description: 'Return the calling seat.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler(_args, agent) {
      return { text: agent, out: { agent } };
    },
  }];
}
