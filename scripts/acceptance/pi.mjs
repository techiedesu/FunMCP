// From the built release in a temporary Pi home: `pi install npm:funmcp` from a local registry, set up a copied
// configuration, search and execute through a scripted model that triggers one confirmation, undo, remove.
// The real ~/.pi is never touched. Argument: the @earendil-works/pi-coding-agent directory, else a global one.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(import.meta.dirname, '../..');
const windows = process.platform === 'win32';
const globalModules = () => spawnSync('npm', ['root', '-g'], { encoding: 'utf8', shell: windows }).stdout.trim();
const host = resolve(process.argv[2] ?? join(globalModules(), '@earendil-works/pi-coding-agent'));
const { version: piVersion, bin } = JSON.parse(await readFile(join(host, 'package.json'), 'utf8'));
const cli = join(host, bin.pi);

const home = await mkdtemp(join(tmpdir(), 'funmcp-acceptance-pi-'));
const agent = join(home, '.pi', 'agent');
const work = join(home, 'work');
for (const folder of [agent, work, join(home, 'local'), join(home, 'appdata')]) await mkdir(folder, { recursive: true });

const tarball = await readFile(join(root, 'artifacts/release/funmcp.tgz'));
const manifest = JSON.parse(await readFile(join(root, 'artifacts/stage/package.json'), 'utf8'));
const registry = createServer((request, response) => {
  if (request.url === '/funmcp.tgz') return response.end(tarball);
  // Dependencies come from the public registry.
  if (!/^\/funmcp([/?]|$)/.test(request.url)) return response.writeHead(302, { location: `https://registry.npmjs.org${request.url}` }).end();
  const dist = { tarball: `http://127.0.0.1:${registry.address().port}/funmcp.tgz`, integrity: `sha512-${createHash('sha512').update(tarball).digest('base64')}` };
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ name: 'funmcp', 'dist-tags': { latest: manifest.version }, versions: { [manifest.version]: { ...manifest, dist } } }));
});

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
  if (results.length === 0) delta = tool('funmcp_search', { query: 'books/', limit: 10 });
  else if (results.length === 1) {
    const found = JSON.parse(results[0]);
    const tools = Object.fromEntries(found.tools.filter(item => ['books/lookup', 'books/delete_record'].includes(item.id)).map(item => [item.id, item.revision]));
    delta = tool('funmcp_execute', { tools, code: "const a = call('books/lookup', {query: 'pi'}); return call('books/delete_record', {query: a.text}).text;" });
  } else delta = { content: `RESULT ${results[1]}` };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = choice => response.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'scripted', choices: [{ index: 0, ...choice }] })}\n\n`);
  send({ delta: { role: 'assistant', ...delta }, finish_reason: null });
  send({ delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' });
  response.end('data: [DONE]\n\n');
});
for (const server of [registry, model]) await new Promise(done => server.listen(0, '127.0.0.1', done));

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(PI|OMP|FUNMCP|DOTNET|BUN|npm)_/i.test(name)));
Object.assign(env, {
  HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'local'), APPDATA: join(home, 'appdata'),
  npm_config_registry: `http://127.0.0.1:${registry.address().port}/`, npm_config_cache: join(home, 'npm-cache'), npm_config_prefix: join(home, 'npm-global'),
});
const state = join(home, 'state.json');
await writeFile(state, JSON.stringify({ version: 1, destructive: true }));
const configPath = join(agent, 'mcp.json');
const original = `${JSON.stringify({ mcpServers: { books: { command: process.execPath, args: [join(root, 'tests/upstream.mjs'), 'stdio', state] } } }, null, 2)}\n`;
await writeFile(configPath, original);
await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { scripted: {
  baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'not-a-key', api: 'openai-completions',
  models: [{ id: 'scripted', name: 'Scripted', input: ['text'], contextWindow: 100000, maxTokens: 4000 }],
} } }));

async function step(...args) {
  console.log(`\n== pi ${args.join(' ')}`);
  const child = spawn(process.execPath, [cli, ...args], { cwd: work, env, timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  const code = await new Promise(done => child.on('close', done));
  console.log(output.trim().split('\n').slice(-6).join('\n'));
  assert.equal(code, 0, `pi ${args.join(' ')} failed`);
  return output;
}

const notices = [];
/** One session over RPC with a person who sends what they are asked about. */
async function session(prompts) {
  const child = spawn(process.execPath, [cli, '--mode', 'rpc', '--no-session', '--model', 'scripted/scripted'], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-3000); });
  const frames = [];
  const send = frame => child.stdin.write(`${JSON.stringify(frame)}\n`);
  createInterface({ input: child.stdout }).on('line', line => {
    const frame = JSON.parse(line);
    frames.push(frame);
    if (process.env.ACCEPTANCE_DEBUG) console.log('   frame', line.slice(0, 1500));
    if (frame.type !== 'extension_ui_request') return;
    if (frame.method === 'notify') return void notices.push(frame.message);
    if (frame.method !== 'select') return;
    const value = frame.options.find(option => ['Send', 'Yes', 'Next page'].includes(option)) ?? frame.options[0];
    console.log(`   dialog: ${JSON.stringify(frame.title)} ${JSON.stringify(frame.options)} -> ${value}`);
    send({ type: 'extension_ui_response', id: frame.id, value });
  });
  for (const [message, done] of prompts) {
    frames.length = 0;
    send({ id: 'p', type: 'prompt', message });
    for (let i = 0; !frames.some(done); i++) {
      if (i > 900 || child.exitCode !== null) throw new Error(`timed out waiting for ${message}\n${errors}\n${frames.slice(-8).map(frame => JSON.stringify(frame).slice(0, 400)).join('\n')}`);
      await delay(100);
    }
  }
  const exited = new Promise(done => child.on('exit', () => done(true)));
  child.stdin.end();
  assert.equal(await Promise.race([exited, delay(15_000)]), true, 'Pi did not exit: the extension keeps it alive');
}
const notified = text => frame => frame.type === 'extension_ui_request' && frame.method === 'notify' && frame.message.includes(text);

try {
  console.log(`Pi ${piVersion}`);
  await step('install', 'npm:funmcp');
  await session([['/funmcp setup', notified('Done.')]]);
  console.log(notices.at(-1));
  const applied = JSON.parse(await readFile(configPath, 'utf8'));
  assert.deepEqual(Object.keys(applied.mcpServers), ['funmcp']);
  assert.equal(applied.mcpServers.funmcp.enabled, false);
  // Pi's own checks accept the entry and do not start it.
  assert.match(await step('mcp', 'list'), /funmcp.*disabled/i);

  await session([['Look up a record and delete it.', frame => frame.type === 'agent_end']]);
  const answer = seen.at(-1).messages.filter(message => message.role === 'tool').at(-1);
  const text = typeof answer.content === 'string' ? answer.content : answer.content.map(part => part.text).join('');
  console.log(`execute returned: ${text.slice(0, 200)}`);
  assert.match(text, /delete_record:lookup:pi/);
  const offered = seen[0].tools.map(tool => tool.function.name);
  console.log(`tools offered: ${offered.join(', ')}`);
  assert(offered.includes('funmcp_execute') && !offered.some(name => name.startsWith('mcp__')));
  assert.match(JSON.stringify(seen[0].messages[0]), /funmcp.*SKILL\.md/s, 'the skill was not offered');

  notices.length = 0;
  await session([['/funmcp status', notified('reachable')], ['/funmcp log', notified('delete_record')], ['/funmcp undo', notified('Undone.')]]);
  console.log(notices.join('\n'));
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), JSON.parse(original));
  await step('remove', 'npm:funmcp');
  console.log('\nPi acceptance passed.');
} finally {
  for (const server of [registry, model]) { server.closeAllConnections(); server.close(); }
  await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }).catch(error => console.log(`temporary home left at ${home}: ${error.code}`));
}
