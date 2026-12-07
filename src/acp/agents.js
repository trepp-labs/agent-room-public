import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '../agents/yaml.js';

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
export const CATALOG_FILE = path.join(ROOT, 'config', 'acp-agents.yaml');

// The agent must use its own local login, never a key that bills an API account.
export const STRIPPED_ENV = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'AWS_BEARER_TOKEN_BEDROCK',
  'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY',
  'CURSOR_API_KEY', 'CURSOR_AUTH_TOKEN',
];

export function agentEnv(env = process.env) {
  const clean = { ...env };
  for (const name of STRIPPED_ENV) delete clean[name];
  return clean;
}

// Finds a bare command on PATH the way spawn will. A path with a slash is checked as given.
export function which(command, env = process.env) {
  const candidates = command.includes('/')
    ? [path.resolve(command)]
    : (env.PATH ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, command));
  return candidates.find((file) => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch { return false; }
  }) ?? null;
}

export function loadCatalog({ file = CATALOG_FILE, env = process.env } = {}) {
  const entries = parseYaml(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(entries)) throw new Error(`${file}: expected a list of agents`);
  return entries.map((entry) => {
    const command = Array.isArray(entry.command) ? entry.command.map(String) : null;
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(entry.id ?? '') || !command?.length) {
      throw new Error(`${file}: agent ${entry.id ?? '?'} needs an id and a command list`);
    }
    return {
      id: entry.id,
      name: String(entry.name ?? entry.id),
      command,
      install: String(entry.install ?? ''),
      note: String(entry.note ?? ''),
      auth: entry.auth ? String(entry.auth) : null, // an auth method that reuses a login the user already did
      mode: entry.mode ? String(entry.mode) : null, // the session mode the room sets, so the agent asks first
      installed: Boolean(which(command[0], env)),
    };
  });
}
