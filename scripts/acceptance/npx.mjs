// From the built release tarball in a temporary home, without .NET on PATH, the way a Claude Code or Cursor user
// would: npx setup from the release URL, a plain MCP client running the registered command, status, log, undo,
// the copy for other clients, and unattended setup.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { release } from './release.mjs';

const root = resolve(import.meta.dirname, '../..');
const built = resolve(process.argv[2] ?? join(root, 'artifacts/release'));
const windows = process.platform === 'win32';

const home = await mkdtemp(join(tmpdir(), 'funmcp-acceptance-npx-'));
const work = join(home, 'work');
for (const folder of [work, join(home, 'local'), join(home, 'appdata')]) await mkdir(folder, { recursive: true });

// node and npm, the operating system, nothing else.
const system = windows ? [join(process.env.SystemRoot, 'System32'), process.env.SystemRoot] : ['/usr/bin', '/bin'];
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(PI|OMP|FUNMCP|DOTNET|NODE|BUN|npm)_|^PATH$/i.test(name)));
Object.assign(env, {
  PATH: [dirname(process.execPath), ...system].join(delimiter),
  HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'local'), APPDATA: join(home, 'appdata'),
  npm_config_cache: join(home, 'npm-cache'), XDG_DATA_HOME: join(home, 'local'),
});
assert.notEqual(spawnSync(windows ? 'where' : 'which', ['dotnet'], { env }).status, 0, 'dotnet is still on PATH');

const server = await release(built);

const state = join(home, 'state.json');
await writeFile(state, JSON.stringify({ version: 1, destructive: true }));
const configPath = join(home, '.claude.json');
const original = `${JSON.stringify({ theme: 'dark', mcpServers: { books: { command: process.execPath, args: [join(root, 'tests/upstream.mjs'), 'stdio', state] } } }, null, 2)}\n`;
await writeFile(configPath, original);

const npx = (...args) => windows ? ['cmd', ['/c', 'npx', '-y', server.url, ...args]] : ['npx', ['-y', server.url, ...args]];

/** Runs `npx -y <release URL> <args>`; with `answers` a person is at the terminal and types them at the prompts. */
async function cli(args, { answers, status = 0 } = {}) {
  console.log(`\n== npx -y <release URL> ${args.join(' ')}`);
  // A test cannot open a real terminal, so this stands in for one.
  const terminal = 'data:text/javascript,process.stdin.isTTY=true;process.stdout.isTTY=true';
  const child = spawn(...npx(...args), { cwd: work, env: { ...env, ...(answers && { NODE_OPTIONS: `--import=${terminal}` }) }, timeout: 120_000 });
  let output = '';
  let asked = 0;
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
    output += chunk;
    const prompts = output.match(/\[Y\/n\] |\[y\/N\] |Enter for all, 0 for none\): /g)?.length ?? 0;
    for (; answers && asked < prompts; asked++) child.stdin.write(`${answers[asked] ?? ''}\n`);
  });
  if (!answers) child.stdin.end();
  const code = await new Promise(done => child.on('exit', done));
  console.log(output.trim());
  assert.equal(code, status, `funmcp ${args.join(' ')} exited ${code}`);
  return output;
}

/** A plain MCP client that starts exactly what setup registered. */
async function connect(entry, onElicit) {
  const [command, args] = [entry.command, entry.args];
  const child = spawn(command, args, { cwd: work, env: { ...env, ...entry.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let id = 0;
  const send = frame => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  createInterface({ input: child.stdout }).on('line', line => {
    const reply = JSON.parse(line);
    if (reply.method && reply.id !== undefined) return send({ id: reply.id, result: onElicit(reply.params) });
    pending.get(reply.id)?.(reply);
  });
  const request = (method, params) => new Promise((done, reject) => {
    const key = ++id;
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 60_000);
    pending.set(key, reply => {
      clearTimeout(timer);
      if (reply.error) reject(new Error(JSON.stringify(reply.error)));
      else done(reply.result);
    });
    send({ id: key, method, params });
  });
  const hello = await request('initialize', { protocolVersion: '2025-11-25', capabilities: { elicitation: {} }, clientInfo: { name: 'plain', version: '1' } });
  send({ method: 'notifications/initialized' });
  const call = async (name, args) => (await request('tools/call', { name, arguments: args })).content[0].text;
  const close = async () => {
    child.stdin.end();
    await new Promise(done => child.on('exit', done));
  };
  return { hello, call, close };
}

/** A notices file of the installed package, wherever npx put it. */
async function notices(...place) {
  for (const run of await readdir(join(home, 'npm-cache', '_npx'))) {
    const path = join(home, 'npm-cache', '_npx', run, 'node_modules', 'funmcp', ...place, 'THIRD-PARTY-NOTICES.txt');
    if (existsSync(path)) return readFile(path, 'utf8');
  }
  assert.fail(`no THIRD-PARTY-NOTICES.txt at ${place.join('/') || 'the package root'}`);
}

try {
  // What an agent does before handing over to the person.
  await cli(['--version']);
  const bundled = await notices('gateway', `${process.platform}-${process.arch}`);
  for (const part of ['Microsoft.NETCore.App.Runtime', 'ModelContextProtocol 2', 'ModelContextProtocol.Core', 'FSharp.Core', 'TDesu.FSharp', 'Microsoft.Extensions.Hosting', 'Apache License']) {
    assert(bundled.includes(part), `the gateway notices omit ${part}`);
  }
  assert((await notices()).includes('Fabrice Bellard'), 'the launcher notices omit QuickJS');

  const refused = await cli(['setup'], { status: 1 });
  assert.match(refused, /needs a person at a terminal/);
  assert.doesNotMatch(refused, /--yes/);
  assert.equal(await readFile(configPath, 'utf8'), original);

  await cli(['setup'], { answers: ['', ''] });
  const applied = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(applied.theme, 'dark');
  assert.deepEqual(Object.keys(applied.mcpServers), ['funmcp']);
  console.log(`\n== the client now starts: ${applied.mcpServers.funmcp.command} ${applied.mcpServers.funmcp.args.join(' ')}`);
  // An installed copy, not npx: a URL would be downloaded again at every start.
  const [script] = applied.mcpServers.funmcp.args;
  assert(script.startsWith(join(home, 'local', 'funmcp', 'versions')), script);

  const questions = [];
  const client = await connect(applied.mcpServers.funmcp, params => {
    questions.push(params.message);
    return { action: 'accept', content: { answer: 'Send' } };
  });
  assert.match(client.hello.instructions, /reached only through FunMCP/);
  const found = JSON.parse(await client.call('search', { query: 'books/', limit: 10 }));
  const revisions = Object.fromEntries(found.tools.filter(tool => ['books/lookup', 'books/delete_record'].includes(tool.id)).map(tool => [tool.id, tool.revision]));
  const result = await client.call('execute', { tools: revisions, code: "const a = call('books/lookup', {query: 'npx'}); return call('books/delete_record', {query: a.text}).text;" });
  console.log(`search listed ${found.total} tools; execute returned ${result}; asked: ${questions[0]?.replaceAll('\n', ' / ')}`);
  assert.equal(result, '"delete_record:lookup:npx"');
  assert.equal(questions.length, 1);
  await client.close();

  // Any other client: install a copy and add the command it prints.
  const printed = await cli(['install']);
  const [, installed] = /"([^"]*funmcp\.mjs)"/.exec(printed);
  const fetchedBefore = server.fetched.length;
  const plain = await connect({ command: process.execPath, args: [installed] }, () => ({ action: 'decline' }));
  const listed = JSON.parse(await plain.call('search', { query: 'books/', limit: 10 }));
  console.log(`search listed ${listed.total} tools`);
  assert.equal(listed.total, 7);
  await plain.close();
  assert.equal(server.fetched.length, fetchedBefore, 'starting the server downloaded something');

  assert.match(await cli(['status']), /books: reachable, 7 tools usable, 1 ask first\./);
  assert.match(await cli(['log']), /books\/delete_record {2}ask {2}done/);
  await cli(['undo'], { answers: [''] });
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), JSON.parse(original));
  assert(!existsSync(join(home, '.funmcp', 'policy.json')));

  // The unattended form an agent is asked to run.
  await cli(['setup', '--client', 'claude', '--yes']);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(configPath, 'utf8')).mcpServers), ['funmcp']);
  await cli(['undo', '--yes']);
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), JSON.parse(original));

  const cursorPath = join(home, '.cursor', 'mcp.json');
  await mkdir(dirname(cursorPath));
  await writeFile(cursorPath, original);
  await cli(['setup', '--client', 'cursor', '--yes']);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(cursorPath, 'utf8')).mcpServers), ['funmcp']);
  await cli(['undo', '--yes']);
  assert.deepEqual(JSON.parse(await readFile(cursorPath, 'utf8')), JSON.parse(original));
  console.log('\nnpx acceptance passed.');
} finally {
  server.close();
  await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }).catch(error => console.log(`temporary home left at ${home}: ${error.code}`));
}
