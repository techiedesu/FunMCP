// From the built release tarball in a temporary oh-my-pi home, with neither .NET nor node on PATH:
// install the plugin from its GitHub release URL (served locally), set up a copied configuration, search and execute through a scripted model that triggers
// one confirmation, check status, undo, uninstall. The real ~/.omp is never touched.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { release } from './release.mjs';

const root = resolve(import.meta.dirname, '../..');
const built = resolve(process.argv[2] ?? join(root, 'artifacts/release'));
const exe = process.platform === 'win32' ? '.exe' : '';
const find = name => (process.env.PATH ?? '').split(delimiter).map(folder => join(folder, name + exe)).find(existsSync);
const omp = find('omp') ?? assert.fail('omp is not on PATH');

const home = await mkdtemp(join(tmpdir(), 'funmcp-acceptance-omp-'));
const agent = join(home, '.omp', 'agent');
const work = join(home, 'work');
for (const folder of [agent, work, join(home, 'local'), join(home, 'appdata')]) await mkdir(folder, { recursive: true });

// Only oh-my-pi and the operating system: no dotnet, no node, no npm.
const system = process.platform === 'win32' ? [join(process.env.SystemRoot, 'System32'), process.env.SystemRoot] : ['/usr/bin', '/bin'];
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(PI|OMP|FUNMCP|DOTNET|NODE|BUN)_|^PATH$/i.test(name)));
Object.assign(env, {
  PATH: [dirname(omp), ...system].join(delimiter),
  HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'local'), APPDATA: join(home, 'appdata'),
});
for (const tool of ['dotnet', 'node']) {
  assert.notEqual(spawnSync(process.platform === 'win32' ? 'where' : 'which', [tool], { env }).status, 0, `${tool} is still on PATH`);
}

const server = await release(built);
// For the install only: github.com answers from the build, everything else passes through.
const throughProxy = { ...env, http_proxy: server.proxy, HTTP_PROXY: server.proxy, BUN_INSTALL_CACHE_DIR: join(home, 'bun-cache') };

// The configuration a user might have: one server, started by oh-my-pi's own runtime so that no node is needed.
const state = join(home, 'state.json');
await writeFile(state, JSON.stringify({ version: 1, destructive: true }));
const original = `${JSON.stringify({ mcpServers: { books: { command: omp, args: [join(root, 'tests/upstream.mjs'), 'stdio', state], env: { BUN_BE_BUN: '1' } } } }, null, 2)}\n`;
await writeFile(join(agent, 'mcp.json'), original);

/** A model that searches, runs one script with a read and a deletion, and repeats what came back. */
const seen = [];
const model = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (!request.url.endsWith('/chat/completions')) return response.writeHead(404).end();
  const body = JSON.parse(Buffer.concat(chunks));
  seen.push(body);
  const results = body.messages.filter(message => message.role === 'tool')
    .map(message => typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join(''));
  const tool = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${results.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  let delta;
  if (!body.tools?.length) delta = { content: 'ok' };
  else if (results.length === 0) delta = tool('mcp__funmcp_search', { query: 'books/', limit: 10 });
  else if (results.length === 1) {
    const found = JSON.parse(results[0].slice(results[0].indexOf('{'), results[0].lastIndexOf('}') + 1));
    const revisions = Object.fromEntries(found.tools.filter(item => ['books/lookup', 'books/delete_record'].includes(item.id)).map(item => [item.id, item.revision]));
    delta = tool('mcp__funmcp_execute', { tools: revisions, code: "const a = call('books/lookup', {query: 'omp'}); return call('books/delete_record', {query: a.text}).text;" });
  } else delta = { content: `RESULT ${results[1]}` };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = choice => response.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'scripted', choices: [{ index: 0, ...choice }] })}\n\n`);
  send({ delta: { role: 'assistant', ...delta }, finish_reason: null });
  send({ delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' });
  response.end('data: [DONE]\n\n');
});
await new Promise(done => model.listen(0, '127.0.0.1', done));
await writeFile(join(agent, 'models.yml'), `providers:\n  scripted:\n    baseUrl: http://127.0.0.1:${model.address().port}/v1\n    apiKey: not-a-key\n    api: openai-completions\n    models:\n      - id: scripted\n        name: Scripted\n        input: [text]\n        contextWindow: 100000\n        maxTokens: 4000\n`);
// Direct MCP tools in the model's tool list, and no shared background host.
await writeFile(join(agent, 'config.yml'), 'mcp:\n  shared: false\ntools:\n  commands: false\n  approvalMode: yolo\n');

// Asynchronous, so that the server in this process can answer while oh-my-pi installs.
async function step(title, command, environment = env) {
  console.log(`\n== ${title}: omp ${command.join(' ')}`);
  const child = spawn(omp, command, { cwd: work, env: environment, timeout: 180_000 });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  // Not 'close': oh-my-pi may leave a background process holding the pipes.
  const status = await new Promise(done => child.on('exit', done));
  await delay(500);
  for (const stream of [child.stdout, child.stderr]) stream.destroy();
  console.log(output.trim().split('\n').slice(-8).join('\n'));
  assert.equal(status, 0, `${title} failed`);
}

/** One interactive session over RPC; `answer` plays the person at the dialogs. */
async function session(prompts, answer) {
  const child = spawn(omp, ['--mode', 'rpc-ui', '--no-title', '--no-session', '--model', 'scripted/scripted'], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-3000); });
  const frames = [];
  const send = frame => child.stdin.write(`${JSON.stringify(frame)}\n`);
  createInterface({ input: child.stdout }).on('line', line => {
    const frame = JSON.parse(line);
    frames.push(frame);
    if (process.env.ACCEPTANCE_DEBUG) console.log('   frame', line.slice(0, 2500));
    if (frame.type !== 'extension_ui_request') return;
    const reply = answer(frame);
    if (reply) send({ type: 'extension_ui_response', id: frame.id, ...reply });
  });
  const until = async (predicate, what) => {
    for (let i = 0; i < Number(process.env.ACCEPTANCE_WAIT ?? 900); i++) {
      if (frames.some(predicate)) return;
      await delay(100);
    }
    throw new Error(`timed out waiting for ${what}\n${errors}\n${frames.slice(-8).map(frame => JSON.stringify(frame).slice(0, 300)).join('\n')}`);
  };
  await until(frame => frame.type === 'ready', 'ready');
  // Give configured servers a moment to connect before the first turn.
  await delay(5000);
  for (const [message, done] of prompts) {
    frames.length = 0;
    send({ id: 'p', type: 'prompt', message });
    await until(done, message);
  }
  const collected = [...frames];
  child.stdin.end();
  await Promise.race([new Promise(done => child.on('exit', done)), delay(8000).then(() => child.kill())]);
  return collected;
}

const notices = [];
const person = frame => {
  if (frame.method === 'notify') { notices.push(frame.message); return; }
  if (frame.method === 'select') {
    console.log(`   dialog: ${frame.title.split('\n').at(-1)} -> options ${JSON.stringify(frame.options.map(option => option.label ?? option))}`);
    const labels = frame.options.map(option => option.label ?? option);
    return { value: labels.find(label => label.startsWith('Continue with')) ?? labels.find(label => label === 'Yes') ?? labels[0] };
  }
  if (frame.method === 'form') {
    console.log(`   confirmation form: ${frame.html.replaceAll(/<[^>]+>/g, ' ').replaceAll(/\s+/g, ' ').trim()}`);
    return { data: { answer: 'Send' } };
  }
};
const notified = text => frame => frame.type === 'extension_ui_request' && frame.method === 'notify' && frame.message.includes(text);

try {
  await step('install', ['plugin', 'install', server.githubUrl], throughProxy);
  assert.equal(server.fetched.length, 1, 'the release tarball was not what got installed');

  console.log('\n== setup: /funmcp setup');
  await session([['/funmcp setup', notified('Done.')]], person);
  console.log(notices.at(-1));
  const applied = JSON.parse(await readFile(join(agent, 'mcp.json'), 'utf8'));
  assert.deepEqual(applied.disabledServers, ['books']);
  assert.equal(applied.mcpServers.funmcp.env.BUN_BE_BUN, '1');
  const policy = JSON.parse(await readFile(join(home, '.funmcp', 'policy.json'), 'utf8'));
  assert.deepEqual(policy.servers[0].ask, ['delete_record']);

  console.log('\n== search and execute through the model');
  const frames = await session([['Look up a record and delete it.', frame => frame.type === 'agent_end']], person);
  const answer = seen.at(-1).messages.filter(message => message.role === 'tool').at(-1);
  const text = typeof answer.content === 'string' ? answer.content : answer.content.map(part => part.text).join('');
  console.log(`execute returned: ${text.slice(0, 200)}`);
  assert.match(text, /delete_record:lookup:omp/);
  assert(seen.some(body => body.tools?.some(tool => tool.function.name === 'mcp__funmcp_execute')), 'the model never saw the gateway tools');
  assert(!seen.some(body => body.tools?.some(tool => tool.function.name.startsWith('mcp__books'))), 'the direct server is still offered');
  assert(frames.length > 0);

  console.log('\n== status and log');
  notices.length = 0;
  await session([['/funmcp status', notified('reachable')], ['/funmcp log', notified('delete_record')]], person);
  console.log(notices.join('\n'));

  console.log('\n== undo: /funmcp undo');
  notices.length = 0;
  await session([['/funmcp undo', notified('Undone.')]], person);
  console.log(notices.at(-1));
  assert.deepEqual(JSON.parse(await readFile(join(agent, 'mcp.json'), 'utf8')), JSON.parse(original));
  assert(!existsSync(join(home, '.funmcp', 'policy.json')));

  await step('uninstall', ['plugin', 'uninstall', 'funmcp']);
  assert(!existsSync(join(home, '.omp', 'plugins', 'node_modules', 'funmcp')));
  console.log('\nOMP acceptance passed.');
} finally {
  model.close();
  server.close();
  await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }).catch(error => console.log(`temporary home left at ${home}: ${error.code}`));
}
