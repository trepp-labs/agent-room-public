import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL('..', import.meta.url));
const digest = (value) => createHash('sha256').update(value).digest('hex');

// Follow literal ESM specifiers and the repository's literal fixture path conventions.
// Computed paths and non-file inputs still need the full npm test run.
function dependencies(source, file, directory) {
  const patterns = [
    /\bimport\s*(?:[\w$*{},\s]+\bfrom\s*)?["'](\.\.?\/[^"'\r\n]+)["']/g,
    /\bexport\s*(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?)\s*from\s*["'](\.\.?\/[^"'\r\n]+)["']/g,
    /\bimport\s*\(\s*["'`](\.\.?\/[^"'`\r\n$?#]+)(?=["'`?#])/g,
    /\bnew\s+URL\s*\(\s*["'`](\.\.?\/[^"'`$]+)["'`]\s*,\s*import\.meta\.url\s*\)/g,
  ];
  const files = [];
  for (const pattern of patterns) {
    for (const [, specifier] of source.matchAll(pattern)) {
      const url = new URL(specifier, pathToFileURL(file));
      if (!url.pathname.endsWith('/')) files.push(fileURLToPath(url));
    }
  }

  for (const [, segments] of source.matchAll(/\bpath\.(?:join|resolve)\(\s*root\s*,\s*((?:["'][^"'\r\n]+["']\s*(?:,\s*)?)+)\)/gi)) {
    const parts = Array.from(segments.matchAll(/["']([^"']+)["']/g), ([, part]) => part);
    files.push(resolve(directory, ...parts));
  }
  return files;
}

export function fingerprintTests(directory, tests) {
  const graph = new Map();

  function visit(file, inputs) {
    if (inputs.has(file)) return;
    if (!graph.has(file)) {
      let contents;
      try {
        contents = readFileSync(file);
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) throw error;
      }
      const javascript = contents && /\.[cm]?js$/.test(file);
      graph.set(file, {
        hash: contents ? digest(contents) : null,
        imports: javascript ? dependencies(contents.toString(), file, directory) : [],
      });
    }
    const { hash, imports } = graph.get(file);
    inputs.set(file, hash);
    for (const dependency of imports) visit(dependency, inputs);
  }

  return Object.fromEntries(tests.map((test) => {
    const inputs = new Map();
    visit(resolve(directory, test), inputs);
    const entries = Array.from(inputs, ([file, hash]) => [relative(directory, file), hash]).sort();
    return [test, digest(JSON.stringify(entries))];
  }));
}

export function selectTests(hashes, previous) {
  return Object.keys(hashes).filter((test) => previous[test]?.passed !== true || previous[test].hash !== hashes[test]);
}

function readResults(file, context) {
  try {
    const cache = JSON.parse(readFileSync(file, 'utf8'));
    if (cache?.context === context && cache.results && typeof cache.results === 'object') return cache.results;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return {};
}

function writeResults(file, context, results) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ context, results }, null, 2) + '\n');
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function runTest(directory, file) {
  return new Promise((resolveTest, reject) => {
    const child = spawn(process.execPath, ['--test', file], {
      cwd: directory,
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output = [];
    child.stdout.on('data', (chunk) => output.push(chunk));
    child.stderr.on('data', (chunk) => output.push(chunk));
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code !== 0) console.error(`Failed ${file}${signal ? ` (${signal})` : ''}\n${Buffer.concat(output)}`);
      else console.log(`Passed ${file}`);
      resolveTest(code === 0);
    });
  });
}

async function main() {
  console.log('Test selection is best-effort. `npm test` is still the real gate.');
  const start = performance.now();
  const file = join(root, '.test-cache', 'last-run.json');
  const context = digest(JSON.stringify([
    process.version, process.env.NODE_OPTIONS, digest(readFileSync(scriptPath)), digest(readFileSync(join(root, 'package.json'))),
  ]));
  const tests = readdirSync(join(root, 'test')).filter((name) => name.endsWith('.test.js')).sort().map((name) => `test/${name}`);
  const hashes = fingerprintTests(root, tests);
  const previous = readResults(file, context);
  const selected = selectTests(hashes, previous);
  const outcomes = new Map();
  const queue = selected.values();
  const workers = Math.min(selected.length, Math.max(1, availableParallelism() - 1));

  await Promise.all(Array.from({ length: workers }, async () => {
    for (const test of queue) outcomes.set(test, await runTest(root, test));
  }));

  if (selected.length) {
    // A test that edited its own inputs (or ran during an edit) needs a fresh run.
    const after = fingerprintTests(root, selected);
    const results = Object.fromEntries(tests.map((test) => [test, {
      hash: hashes[test],
      passed: outcomes.has(test) ? outcomes.get(test) && hashes[test] === after[test] : true,
    }]));
    writeResults(file, context, results);
  }

  const failed = Array.from(outcomes.values()).filter((passed) => !passed).length;
  const elapsed = ((performance.now() - start) / 1000).toFixed(2);
  console.log(`Test files: ${selected.length} ran, ${tests.length - selected.length} skipped, ${selected.length - failed} passed, ${failed} failed (${elapsed}s).`);
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) await main();
