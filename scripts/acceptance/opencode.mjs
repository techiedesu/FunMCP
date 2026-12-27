// The staged release in a temporary OpenCode 2 home, driven through its server with a scripted model: a deletion is
// sent only after a person chose Send. OpenCode accepted forms without fields by itself, so this is worth repeating.
// Argument: the @opencode/cli directory, else a global one.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(import.meta.dirname, '../..');
const windows = process.platform === 'win32';
const globalModules = () => spawnSync('npm', ['root', '-g'], { encoding: 'utf8', shell: windows }).stdout.trim();
const host = resolve(process.argv[2] ?? join(globalModules(), '@opencode/cli'));
const { version, bin } = JSON.parse(await readFile(join(host, 'package.json'), 'utf8'));
const opencode = join(host, typeof bin === 'string' ? bin : bin.opencode);
const run = opencode.endsWith('.exe') ? [opencode] : [process.execPath, opencode];
const launcher = join(root, 'artifacts/stage/bin/funmcp.mjs');

const home = await mkdtemp(join(tmpdir(), 'funmcp-acceptance-opencode-'));
const work = join(home, 'work');
for (const folder of [work, join(home, '.funmcp')]) await mkdir(folder);
const state = join(home, 'state.json');
await writeFile(state, JSON.stringify({ version: 1, destructive: true }));
await writeFile(join(home, '.funmcp', 'policy.json'), JSON.stringify({ servers: [
  { name: 'books', command: process.execPath, args: [join(root, 'tests/upstream.mjs'), 'stdio', state], allow: ['*'], ask: ['delete_record'] },
] }));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(FUNMCP|OPENCODE)_/i.test(name)));
Object.assign(env, {
  HOME: home, USERPROFILE: home, APPDATA: join(home, 'appdata'), LOCALAPPDATA: join(home, 'local'),
  XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'), XDG_STATE_HOME: join(home, 'state'),
  PWD: work, SCRIPTED_KEY: 'not-a-key', OPENCODE_SERVER_PASSWORD: 'local',
});

/** A model that searches, then deletes, and repeats what came back. */
const model = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (!request.url.endsWith('/chat/completions')) return response.writeHead(404).end();
  const body = JSON.parse(Buffer.concat(chunks));
  const results = body.messages.filter(message => message.role === 'tool')
    .map(message => typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join(''));
  const offered = body.tools?.some(tool => tool.function.name === 'funmcp_execute');
  const tool = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${results.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  let delta = { content: 'Title' };
  if (offered && results.length === 0) delta = tool('funmcp_search', { query: 'books/delete_record' });
  else if (offered && results.length === 1) {
    const [{ id, revision }] = JSON.parse(results[0]).tools;
    delta = tool('funmcp_execute', { tools: { [id]: revision }, code: "return call('books/delete_record', {query: 'x'}).text;" });
  } else if (offered) {
    outcome = results[1];
    delta = { content: `RESULT ${results[1]}` };
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = choice => response.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'scripted', choices: [{ index: 0, ...choice }] })}\n\n`);
  send({ delta: { role: 'assistant', ...delta }, finish_reason: null });
  send({ delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' });
  response.end('data: [DONE]\n\n');
});
let outcome;
await new Promise(done => model.listen(0, '127.0.0.1', done));
await writeFile(join(work, 'opencode.json'), JSON.stringify({
  providers: { scripted: {
    env: ['SCRIPTED_KEY'], package: '@opencode/ai/providers/openai-compatible',
    settings: { baseURL: `http://127.0.0.1:${model.address().port}/v1` }, models: { scripted: { name: 'Scripted' } },
  } },
  // OpenCode's own permissions allow everything: only FunMCP stands between the model and the deletion.
  permissions: [{ action: '*', resource: '*', effect: 'allow' }],
  mcp: { servers: { funmcp: { type: 'local', command: [process.execPath, launcher], codemode: false } } },
}));

const port = 20_000 + process.pid % 20_000;
let server;
async function api(method, path, body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, body: body && JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from('opencode:local').toString('base64')}` },
  });
  const text = await response.text();
  assert(response.ok, `${method} ${path}: ${response.status} ${text.slice(0, 500)}`);
  return text ? JSON.parse(text).data : undefined;
}
async function until(what, probe) {
  for (let i = 0; i < 300; i++) {
    const found = await probe();
    if (found) return found;
    await delay(200);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const deletions = async () => (await readFile(`${state}.calls`, 'utf8').catch(() => '')).split('\n').filter(line => line.includes('delete_record')).length;

// The gateway serves the directory, so its forms belong to no session.
const openForms = () => api('GET', `/api/form?location[directory]=${encodeURIComponent(work)}`);

/** Asks for the deletion in a new session; `answer` settles the form that must appear. */
async function deletion(answer) {
  outcome = undefined;
  const { id } = await api('POST', '/api/session', { model: { providerID: 'scripted', id: 'scripted' }, location: { directory: work } });
  await api('POST', `/api/session/${id}/prompt`, { text: 'Delete the record.' });
  const [form] = await until('the confirmation', async () => {
    assert.equal(outcome, undefined, `the call ended without a question: ${outcome}`);
    const forms = await openForms();
    return forms.length > 0 && forms;
  });
  assert.equal(await deletions(), 0, 'deleted before anybody answered');
  await answer(`/api/session/${form.sessionID}/form/${form.id}`);
  await until('the result', async () => outcome);
  return { form, outcome };
}

try {
  console.log(`OpenCode ${version}`);
  const accepted = spawnSync(process.execPath, [launcher, 'accept', '--yes'], { env, encoding: 'utf8' });
  assert.equal(accepted.status, 0, accepted.stderr);
  server = spawn(run[0], [...run.slice(1), 'serve', '--port', String(port)], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { log += chunk; });
  await until('the server', async () => {
    assert.equal(server.exitCode, null, log);
    return log.includes('listening');
  });
  // The first prompt goes ahead without servers that are still connecting.
  await openForms();
  await delay(6000);

  const dismissed = await deletion(path => api('DELETE', path));
  console.log(`form: ${JSON.stringify(dismissed.form).slice(0, 700)}`);
  assert.match(JSON.stringify(dismissed.form), /delete_record/);
  assert.match(dismissed.outcome, /was not called/);
  const declined = await deletion(path => api('POST', `${path}/reply`, { answer: { answer: 'Do not send' } }));
  assert.match(declined.outcome, /was not called: the person did not confirm it/);
  assert.equal(await deletions(), 0);
  const sent = await deletion(path => api('POST', `${path}/reply`, { answer: { answer: 'Send' } }));
  console.log(`dismissed: ${dismissed.outcome}\ndeclined: ${declined.outcome}\nsent: ${sent.outcome}`);
  assert.match(sent.outcome, /delete_record:x/);
  assert.equal(await deletions(), 1);
  console.log('\nOpenCode acceptance passed.');
} finally {
  if (server?.pid) windows ? spawnSync('taskkill', ['/T', '/F', '/PID', String(server.pid)]) : server.kill();
  model.closeAllConnections();
  model.close();
  await delay(500);
  await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }).catch(error => console.log(`temporary home left at ${home}: ${error.code}`));
}
