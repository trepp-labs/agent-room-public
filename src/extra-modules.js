import fs from 'node:fs';

export async function readExtraFactories(directory) {
  const files = fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js') && !entry.name.startsWith('_'))
    .map((entry) => entry.name)
    .sort();
  const factories = [];
  for (const file of files) {
    const { default: factory } = await import(new URL(encodeURIComponent(file), directory));
    factories.push(factory);
  }
  return factories;
}
