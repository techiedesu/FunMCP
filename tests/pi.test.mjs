// The Pi extension with a stand-in for Pi: tools, confirmations and setup against the real gateway.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { layout, root, upstream } from './harness.mjs';

/** A home with one Pi server; `run(body)` executes a script with `host`, a Pi that records what the extension does. */
async function installation(t, servers) {
  const { dir, state, setVersion, calls } = await layout(t);
  await setVersion(1, { destructive: true });
  const agent = join(dir, '.pi', 'agent');
  await mkdir(agent, { recursive: true });
  const configPath = join(agent, 'mcp.json');
  const books = { command: process.execPath, args: [upstream, 'stdio', state] };
  const original = `${JSON.stringify({ mcpServers: { books, ...servers?.(books) } }, null, 2)}\n`;
  await writeFile(configPath, original);
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: agent, FUNMCP_HOME: join(dir, 'home') };
  const run = async (body, extra) => {
    const script = `
      const extension = (await import(${JSON.stringify(pathToFileURL(join(root, 'pi/funmcp.ts')).href)})).default;
      const host = { tools: {}, notices: [], dialogs: [], handlers: {}, answer: labels => labels.find(label => ['Next page', 'Continue', 'Yes', 'Send'].includes(label)) ?? labels[0] };
      const ctx = { hasUI: true, ui: {
        notify: text => host.notices.push(text),
        select: async (title, options, given) => { host.dialogs.push({ title, options }); return host.answer(options, title, given?.signal); },
      } };
      extension({ on: (name, handler) => { host.handlers[name] = handler; }, registerTool: tool => { host.tools[tool.name] = tool; }, registerCommand: (_, command) => { host.command = command.handler; } });
      const start = (own = ctx) => host.handlers.session_start({}, own);
      const use = async (name, input, signal, own = ctx) => host.tools[name].execute('id', input, signal, undefined, own);
      const revisions = async () => Object.fromEntries(JSON.parse((await use('funmcp_search', { query: 'books/', limit: 10 })).content[0].text).tools.map(tool => [tool.id, tool.revision]));
      const result = await (async () => { ${body} })();
      await host.handlers.session_shutdown();
      process.stdout.write('\\n' + JSON.stringify({ result, notices: host.notices, dialogs: host.dialogs, tools: Object.keys(host.tools) }));`;
    // Without a forced exit: a gateway that outlives the session would keep this process, and the test, waiting.
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...env, ...extra }, timeout: process.env.CI ? 240_000 : 90_000 });
    let out = '';
    let errors = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { errors += chunk; });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, out + errors);
    return JSON.parse(out.trim().split('\n').at(-1));
  };
  return { dir, configPath, original, run, calls, json: async path => JSON.parse(await readFile(path, 'utf8')) };
}

const remove = "{ tools, code: \"return call('books/delete_record', {query: 'x'}).text;\" }";

test('Pi: setup moves servers behind the extension and undo gives them back', async t => {
  const { dir, configPath, original, run, json } = await installation(t, books => ({
    parked: { ...books, enabled: false },
    partly: { ...books, toolExposure: { edit: 'hidden' } },
    keyed: { ...books, env: { FIXTURE_FLAG: 'cost-$$5-${PI_TEST_SECRET}' } },
    missing: { ...books, env: { FIXTURE_FLAG: '$PI_TEST_ABSENT' } },
  }));
  const before = await run('await start();');
  assert.deepEqual(before.tools, []);
  assert.match(before.notices[0], /not set up yet: run \/funmcp setup/);

  // The person leaves one server out: the choice starts with everything marked.
  const { notices, dialogs } = await run(`
    let left = false;
    host.answer = labels => {
      const missing = labels.find(label => label === '[x] missing');
      if (missing && !left) { left = true; return missing; }
      return labels.find(label => label.startsWith('Continue') || label === 'Next page' || label === 'Yes') ?? labels[0];
    };
    await host.command('setup', ctx);`, { PI_TEST_SECRET: 'value' });
  const report = notices.at(-1);
  assert.match(report, /parked: left as it is, switched off in Pi/);
  assert.match(report, /partly: left as it is, it hides tools from the model/);
  assert.match(report, /Done\. Agents in Pi now reach books, keyed through FunMCP/);
  assert.match(report, /Run \/reload\./);
  assert.match(report, /Undo with \/funmcp undo/);
  assert(dialogs.some(dialog => dialog.options.includes('[ ] missing')));

  const { mcpServers } = await json(configPath);
  assert.deepEqual(Object.keys(mcpServers).sort(), ['funmcp', 'missing', 'parked', 'partly']);
  // Pi must not start a second gateway from the entry that only carries the values.
  assert.equal(mcpServers.funmcp.enabled, false);
  assert.equal(mcpServers.funmcp.env.FUNMCP_KEYED_FIXTURE_FLAG, 'cost-$$5-${PI_TEST_SECRET}');
  assert.deepEqual((await json(join(dir, 'home', 'policy.json'))).servers[0].ask, ['delete_record']);

  const status = await run("await host.command('status', ctx);", { PI_TEST_SECRET: 'value' });
  assert.match(status.notices[0], /books: reachable/);
  const undone = await run("await host.command('undo', ctx);");
  assert.match(undone.notices[0], /Undone\. Run \/reload\./);
  assert.deepEqual(await json(configPath), JSON.parse(original));
});

test('Pi: a call that asks is sent only when the person sends it', async t => {
  const { run, calls } = await installation(t);
  await run("await host.command('setup', ctx);");

  const { result, dialogs, tools } = await run(`
    await start();
    const tools = await revisions();
    const accepted = await use('funmcp_execute', ${remove});
    // Enter on what is selected first, and leaving the dialog, both mean no.
    host.answer = labels => labels.includes('Next page') ? 'Next page' : labels[0];
    const refused = await use('funmcp_execute', ${remove});
    host.answer = () => undefined;
    const left = await use('funmcp_execute', ${remove});
    return { accepted, refused, left, description: host.tools.funmcp_search.description, readOnly: host.tools.funmcp_search.annotations.readOnlyHint };`);
  assert.deepEqual(tools.sort(), ['funmcp_execute', 'funmcp_search']);
  assert.match(result.description, /reached only through FunMCP search and execute.*books/s);
  assert.equal(result.readOnly, true);
  assert.match(result.accepted.content[0].text, /delete_record:x/);
  for (const answer of [result.refused, result.left]) {
    assert.equal(answer.isError, true);
    assert.match(answer.content[0].text, /was not called/);
  }
  const shown = dialogs.map(dialog => dialog.title).join('\n');
  assert.match(shown, /Tool: `delete_record`/);
  // The answer is given on the page that shows the arguments.
  for (const dialog of dialogs.filter(dialog => dialog.options.includes('Send'))) assert.match(dialog.title, /`query` = `"x"`/);
  assert.equal(dialogs.filter(dialog => dialog.options.includes('Send')).length, 3);
  assert.equal((await calls()).filter(call => call.name === 'delete_record').length, 1);

  // Without a screen nobody can be asked.
  const silent = await run(`
    const alone = { hasUI: false, ui: { notify() {}, select() { throw new Error('asked'); } } };
    await start(alone);
    const tools = await revisions();
    return use('funmcp_execute', ${remove}, undefined, alone);`);
  assert.equal(silent.result.isError, true);
  assert.equal(silent.dialogs.length, 0);
  assert.equal((await calls()).filter(call => call.name === 'delete_record').length, 1);
});

test('Pi: cancelling a call closes its question and the gateway goes on', async t => {
  const { run, calls } = await installation(t);
  await run("await host.command('setup', ctx);");
  const { result } = await run(`
    await start();
    const tools = await revisions();
    const controller = new AbortController();
    let closed = false;
    host.answer = (labels, title, signal) => new Promise(done => {
      signal.addEventListener('abort', () => { closed = true; done(undefined); });
      setTimeout(() => controller.abort(), 100);
    });
    const cancelled = await use('funmcp_execute', ${remove}, controller.signal).then(() => 'answered', error => error.message);
    await new Promise(done => setTimeout(done, 300));
    const next = await use('funmcp_execute', { code: 'return 6 * 7;' });
    return { cancelled, closed, next: next.content[0].text };`);
  assert.match(result.cancelled, /^Cancelled\./);
  assert.equal(result.closed, true);
  assert.equal(result.next, '42');
  assert.equal((await calls()).filter(call => call.name === 'delete_record').length, 0);
});

test('Pi: a gateway that dies says the outcome is unknown and is replaced, never the call repeated', async t => {
  const { run, calls } = await installation(t);
  await run("await host.command('setup', ctx);");
  const { result } = await run(`
    const { default: processes } = await import('node:child_process');
    const { syncBuiltinESMExports } = await import('node:module');
    const { spawn } = processes;
    const started = [];
    processes.spawn = (...args) => { const child = spawn(...args); started.push(child); return child; };
    syncBuiltinESMExports();
    await start();
    const tools = await revisions();
    host.answer = () => { started.at(-1).kill(); return new Promise(() => {}); };
    const lost = await use('funmcp_execute', ${remove}).then(() => 'answered', error => error.message);
    const next = await use('funmcp_execute', { code: 'return 1 + 1;' });
    return { lost, next: next.content[0].text, gateways: started.length };`);
  // The whole message: a log or stack trace would bury the warning.
  assert.match(result.lost, /^The FunMCP gateway stopped \([^)]*\)\. If a script was running, its calls may have happened: read the current state before repeating anything\.$/);
  assert.equal(result.next, '2');
  assert.equal(result.gateways, 2);
  assert.equal((await calls()).filter(call => call.name === 'delete_record').length, 0);
});

test('Pi cannot be set up from a terminal, which would leave it without confirmations', async t => {
  const { run, configPath, original } = await installation(t);
  const { result } = await run(`
    const { spawnSync } = await import('node:child_process');
    const setup = (...args) => spawnSync(process.execPath, [${JSON.stringify(join(root, 'bin/funmcp.mjs'))}, 'setup', '--yes', ...args], { encoding: 'utf8', env: { ...process.env, PI_CODING_AGENT_DIR: '' } });
    const named = setup('--client', 'pi');
    return { status: named.status, output: named.stderr };`);
  assert.equal(result.status, 1);
  assert.match(result.output, /pi install npm:funmcp, then \/funmcp setup/);
  assert.equal(await readFile(configPath, 'utf8'), original);
});
