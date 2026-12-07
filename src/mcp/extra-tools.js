import { readExtraFactories } from '../extra-modules.js';

const factories = await readExtraFactories(new URL('./extra/', import.meta.url));

export function loadExtraTools(ctx) {
  const tools = factories.flatMap((factory) => factory(ctx));
  const names = new Set();
  for (const { name } of tools) {
    if (typeof name !== 'string' || !name.startsWith('room_')) {
      throw new Error(`Extra MCP tool name must start with room_: ${name}`);
    }
    if (names.has(name)) throw new Error(`Duplicate extra MCP tool: ${name}`);
    names.add(name);
  }
  return tools;
}
