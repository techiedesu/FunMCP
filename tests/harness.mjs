import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const root = join(import.meta.dirname, '..');
export const gateway = process.env.FUNMCP_TEST_GATEWAY ?? join(root, 'src/FunMCP/bin/Release/net11.0/publish/FunMCP.dll');
export const gatewayCommand = gateway.endsWith('.dll') ? ['dotnet', [gateway]] : [gateway, []];
// The shared JavaScript reads the same build and never the real user settings.
// A developer's session may name real settings; a test that accepts or undoes must never reach them.
for (const name of Object.keys(process.env)) if (/^FUNMCP_/i.test(name)) delete process.env[name];
process.env.FUNMCP_GATEWAY = gateway;
process.env.FUNMCP_HOME = join(tmpdir(), `funmcp-home-unused-${process.pid}`);
const { inspect } = await import('../lib/platform.mjs');

export const reviewedPath = config => config.replace(/\.json$/, '.reviewed.json');

/** What a person accepting everything records beside the policy: these settings and these tool definitions. */
export async function review(config) {
  const settings = JSON.parse(await readFile(config, 'utf8'));
  let servers = {};
  // Only a wildcard needs the definitions; asking the upstreams for nothing would slow every test.
  if (settings.servers.some(server => server.allow?.includes('*') || server.ask?.includes('*'))) {
    const report = await inspect(config, { ...process.env, FUNMCP_FIXTURE_TOKEN: 'fixture-token', FUNMCP_HOME: join(config, '..') });
    servers = Object.fromEntries(Object.entries(report).filter(([, found]) => found.tools)
      .map(([name, found]) => [name, Object.fromEntries(found.tools.map(tool => [tool.name, tool.fingerprint]))]));
  }
  await writeFile(reviewedPath(config), JSON.stringify({ settings, servers }));
}
export const upstream = join(root, 'tests/upstream.mjs');

const stacks = new WeakMap();

// Teardown runs in reverse order: processes must exit before their directory can be removed.
export function defer(t, action) {
  let stack = stacks.get(t);
  if (!stack) {
    stacks.set(t, stack = []);
    t.after(async () => { while (stack.length) await stack.pop()(); });
  }
  stack.push(action);
}

export function start(t, command, args, env = process.env) {
  const child = spawn(command, args, { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-16_384); });
  defer(t, async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    // End of input is the normal shutdown: the gateway closes its upstreams before exiting.
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 3000);
    await exited;
    clearTimeout(timer);
  });
  return { child, stderr: () => stderr, lines: createInterface({ input: child.stdout, crlfDelay: Infinity }) };
}

export async function connect(t, command, args, env = process.env, { capabilities = {}, onRequest } = {}) {
  const { child, lines, stderr } = start(t, command, args, env);
  const pending = new Map();
  let id = 0;
  const send = frame => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  child.on('close', (code, signal) => {
    const error = new Error(`Gateway exited (${signal ?? code}): ${stderr()}`);
    for (const receive of pending.values()) receive(null, error);
    pending.clear();
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => { pending.delete(key); reject(new Error(`${method} timed out: ${stderr()}`)); }, process.env.CI ? 90_000 : 18_000); // Hosted Intel Macs need over 15 s for one Python run.
    pending.set(key, (reply, error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else if (reply.error) reject(new Error(JSON.stringify(reply.error)));
      else resolve(reply.result);
    });
    send({ id: key, method, params });
  });
  lines.on('line', line => {
    const reply = JSON.parse(line);
    // A request from the server, such as an elicitation: the test answers it, or leaves it unanswered.
    if (reply.method && reply.id !== undefined) {
      onRequest?.(reply, result => send({ id: reply.id, result }));
      return;
    }
    const receive = pending.get(reply.id);
    if (receive) {
      pending.delete(reply.id);
      receive(reply);
    }
  });
  const initialized = await request('initialize', { protocolVersion: '2025-11-25', capabilities, clientInfo: { name: 'integration', version: '1' } });
  assert.equal(initialized.protocolVersion, '2025-11-25');
  send({ method: 'notifications/initialized' });
  // The request id is exposed so that a test can cancel a call in flight.
  const call = (name, args) => request('tools/call', { name, arguments: args });
  const begin = (name, args) => ({ id: id + 1, result: call(name, args) });
  const cancel = requestId => {
    send({ method: 'notifications/cancelled', params: { requestId } });
    // No reply follows a cancellation.
    pending.get(requestId)?.(null, new Error('cancelled'));
    pending.delete(requestId);
  };
  const read = async (name, args) => {
    const result = await call(name, args);
    assert.notEqual(result.isError, true, `${JSON.stringify(result.content)}\n${stderr()}`);
    return JSON.parse(result.content[0].text);
  };
  const rejects = async (name, args, expected) => {
    const result = await call(name, args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, expected);
  };
  const fails = async (name, args) => {
    const result = await call(name, args);
    assert.equal(result.isError, true, JSON.stringify(result.content));
    return result.content[0].text;
  };
  return { child, stderr, initialized, request, call, begin, cancel, read, rejects, fails };
}

export function gatewayEnv(config, fixtureRoot = root, extra = {}) {
  return { ...process.env, FUNMCP_ROOT: fixtureRoot, FUNMCP_CONFIG: config, FUNMCP_HOME: join(config, '..'), FUNMCP_FIXTURE_TOKEN: 'fixture-token', ...extra };
}

export function client(t, config, { fixtureRoot, env, ...options } = {}) {
  return connect(t, ...gatewayCommand, gatewayEnv(config, fixtureRoot, env), options);
}

export const revisions = page => Object.fromEntries(page.tools.map(({ id, revision }) => [id, revision]));

export async function layout(t) {
  // The real name: a runner's TEMP is an 8.3 alias and macOS reaches it through a link; messages show where files are.
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'funmcp-')));
  defer(t, () => rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  const config = join(dir, 'config.json');
  const state = join(dir, 'state.json');
  const setVersion = (version, extra) => writeFile(state, JSON.stringify({ version, ...extra }));
  const stdio = { name: 'books', command: process.execPath, args: [upstream, 'stdio', state], allow: ['lookup', 'details', 'edit', 'notice'] };
  const write = async document => {
    await writeFile(config, JSON.stringify(document));
    // Nothing runs until a person accepted it. An invalid policy cannot be inspected; its test asks the gateway why.
    await review(config).catch(() => {});
  };
  const configure = (...servers) => write({ servers });
  await setVersion(1);
  await configure(stdio);
  const calls = async () => (await readFile(`${state}.calls`, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const policy = (limits, ...servers) => write({ limits, servers });
  return { dir, config, state, stdio, setVersion, configure, policy, write, calls };
}
