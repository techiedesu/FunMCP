import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { connect, layout, revisions, root, upstream } from './harness.mjs';

test('setup moves only what it may and can list, accept and undo keep the person in control', async t => {
  const { dir, state, setVersion } = await layout(t);
  const home = join(dir, 'home');
  // The temporary directory is also the home, so that nothing looks at real client settings.
  const configDir = join(dir, '.omp', 'agent');
  await mkdir(configDir, { recursive: true });
  const configPath = join(configDir, 'mcp.json');
  const fixture = { command: process.execPath, args: [upstream, 'stdio', state] };
  const original = `{\r\n\t"mcpServers": {\r\n\t\t"books": ${JSON.stringify({ ...fixture, env: { FIXTURE_FLAG: 'literal-private-value' } })},\r\n\t\t"parked": ${JSON.stringify(fixture)},\r\n\t\t"off": ${JSON.stringify({ ...fixture, enabled: false })},\r\n\t\t"broken": {"command": "${process.execPath.replaceAll('\\', '/')}", "args": ["-e", "process.exit(1)"]},\r\n\t\t"legacy": {"type": "sse", "url": "https://example.invalid/sse"},\r\n\t\t"remote": {"url": "http://example.invalid/mcp", "headers": {"Authorization": "private-header"}}\r\n\t},\r\n\t"disabledServers": ["parked"]\r\n}\r\n`;
  await writeFile(configPath, original);
  await chmod(configPath, 0o644);
  await writeFile(join(configDir, '.mcp.json'), JSON.stringify({ mcpServers: { extra: fixture } }));

  const cli = (...args) => {
    const result = spawnSync(process.execPath, [join(root, 'bin/funmcp.mjs'), ...args], { env: { ...process.env, HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: configDir, FUNMCP_HOME: home }, encoding: 'utf8', timeout: process.env.CI ? 240_000 : 60_000 });
    const output = result.stdout + result.stderr;
    assert.doesNotMatch(output, /literal-private-value|private-header/);
    return { status: result.status, output };
  };
  const run = (...args) => {
    const { status, output } = cli(...args);
    assert.equal(status, 0, output);
    return output;
  };
  const setup = (...extra) => run('setup', '--client', 'omp', '--config', configPath, '--yes', ...extra);
  const config = async () => JSON.parse(await readFile(configPath, 'utf8'));
  const policy = async () => JSON.parse(await readFile(join(home, 'policy.json'), 'utf8'));
  const backups = async () => (await readdir(configDir)).filter(name => name.startsWith('mcp.json.funmcp-backup-'));

  const refused = cli('setup', '--client', 'omp', '--config', configPath);
  assert.equal(refused.status, 1);
  assert.match(refused.output, /needs a person at a terminal/);
  // An agent reading the refusal must not learn a way around it.
  assert.doesNotMatch(refused.output, /--yes/);
  assert.equal(await readFile(configPath, 'utf8'), original);

  const output = setup();
  assert.match(output, /parked: left as it is, switched off in oh-my-pi/);
  assert.match(output, /off: left as it is, switched off in oh-my-pi/);
  assert.match(output, /legacy: left as it is, it uses the SSE transport/);
  assert.match(output, /remote: left as it is, it uses plain HTTP to another machine/);
  assert.match(output, /broken: could not be reached; it stays as it is\./);
  const applied = await config();
  assert.deepEqual(applied.disabledServers, ['parked', 'extra', 'books']);
  assert.deepEqual(applied.mcpServers.books, JSON.parse(original).mcpServers.books);
  assert.equal(applied.mcpServers.funmcp.env.FUNMCP_BOOKS_FIXTURE_FLAG, 'literal-private-value');
  assert.match(await readFile(configPath, 'utf8'), /^\{\r\n\t"mcpServers"/);
  assert.deepEqual((await policy()).servers.map(server => server.name), ['extra', 'books']);
  assert.equal((await backups()).length, 1);
  if (process.platform !== 'win32') {
    for (const file of [configPath, join(configDir, (await backups())[0])]) assert.equal((await stat(file)).mode & 0o777, 0o600, file);
  }

  assert.match(setup(), /Already set up; nothing changed/);
  assert.equal((await backups()).length, 1);
  assert.match(setup('--expose', 'parked'), /parked: 6 tools/);
  assert.deepEqual((await policy()).servers.map(server => server.name), ['extra', 'books', 'parked']);

  // A destructive tool that appears later stays blocked until accepted, and then asks first.
  await setVersion(1, { destructive: true });
  assert.match(run('status'), /books: reachable, 6 tools usable, 1 new or changed tools are blocked until you accept them\./);
  const accepted = run('accept', '--yes');
  assert.match(accepted, /books\/delete_record \(new\): Delete one record for good/);
  assert.deepEqual((await policy()).servers.find(server => server.name === 'books').ask, ['delete_record']);
  assert.match(run('status'), /books: reachable, 7 tools usable, 1 ask first\./);

  const edited = await policy();
  edited.servers[0].deny = ['lookup'];
  await writeFile(join(home, 'policy.json'), JSON.stringify(edited));
  assert.match(run('status'), /policy\.json was changed since you last accepted it/);

  // What the owner wrote into ask survives another setup.
  const strict = await policy();
  strict.servers.find(server => server.name === 'books').ask.push('lookup');
  await writeFile(join(home, 'policy.json'), JSON.stringify(strict));
  run('accept', '--yes');
  setup();
  assert.deepEqual((await policy()).servers.find(server => server.name === 'books').ask, ['delete_record', 'lookup']);
  run('undo', '--yes');

  // The owner switches a server off in the client later: it leaves the gateway on the next setup.
  const switched = await config();
  switched.mcpServers.books.enabled = false;
  await writeFile(configPath, JSON.stringify(switched));
  assert.match(setup(), /books: switched off in oh-my-pi since the last setup, so it leaves FunMCP\./);
  assert(!(await policy()).servers.some(server => server.name === 'books'));

  run('undo', '--yes');
  run('undo', '--yes');
  run('undo', '--yes');
  const restored = await config();
  delete restored.mcpServers.books.enabled;
  assert.deepEqual(restored, JSON.parse(original));
  await assert.rejects(readFile(join(home, 'policy.json')));
  assert.match(run('undo', '--yes'), /Nothing to undo/);

  // A registration written by hand names its own settings: they can be accepted, and setup takes them over.
  const ownPath = join(dir, 'own.json');
  const ownText = JSON.stringify({ servers: [{ name: 'books', ...fixture, allow: ['*'], ask: ['lookup'] }] });
  await writeFile(ownPath, ownText);
  const gateway = { command: process.execPath, args: [join(root, 'bin/funmcp.mjs')], env: { FUNMCP_CONFIG: ownPath } };
  const byHand = JSON.stringify({ mcpServers: { funmcp: gateway, books: fixture }, disabledServers: ['books'] });
  await writeFile(configPath, byHand);
  await rm(join(configDir, '.mcp.json'));
  const reviewedPath = join(dir, 'own.reviewed.json');
  assert.match(run('status'), /own\.json have not been accepted yet/);
  run('accept', '--yes');
  await readFile(reviewedPath);
  assert.match(run('status'), /books: reachable, \d+ tools usable, 1 ask first\./);
  assert.match(setup(), /Taking over the settings in .*own\.json/);
  const adopted = await policy();
  assert.deepEqual(adopted.servers.map(server => server.name), ['books']);
  assert(adopted.servers[0].ask.includes('lookup'));
  assert.equal((await config()).mcpServers.funmcp.env?.FUNMCP_CONFIG, undefined);
  assert.equal(await readFile(ownPath, 'utf8'), ownText);
  run('undo', '--yes');
  assert.deepEqual(await config(), JSON.parse(byHand));
});

/** A home with one oh-my-pi server behind nothing yet, and the command line pointed at it. */
async function installation(t, client = 'omp') {
  const { dir, state, setVersion } = await layout(t);
  const home = join(dir, 'home');
  const configPath = client === 'omp' ? join(dir, '.omp', 'agent', 'mcp.json') : join(dir, '.claude.json');
  await mkdir(join(dir, '.omp', 'agent'), { recursive: true });
  const books = { command: process.execPath, args: [upstream, 'stdio', state] };
  const original = `${JSON.stringify({ mcpServers: { books } }, null, 2)}\n`;
  await writeFile(configPath, original);
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: join(dir, '.omp', 'agent'), FUNMCP_HOME: home };
  const run = (...args) => {
    const result = spawnSync(process.execPath, [join(root, 'bin/funmcp.mjs'), ...args], { env, encoding: 'utf8', timeout: process.env.CI ? 240_000 : 60_000 });
    const output = result.stdout + result.stderr;
    assert.equal(result.status, 0, output);
    return output;
  };
  const setup = () => run('setup', '--client', client, '--config', configPath, '--yes');
  const json = async path => JSON.parse(await readFile(path, 'utf8'));
  return { dir, home, state, configPath, original, books, env, run, setup, setVersion, json, client };
}

/** Runs a script that uses the library with its own dialogs, and returns what it printed as JSON. */
function scripted(env, body) {
  const script = `const load = path => import(${JSON.stringify(pathToFileURL(root).href + '/')} + path);
    const seen = [];
    ${body}
    process.stdout.write('\\n' + JSON.stringify(seen));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: process.env.CI ? 240_000 : 90_000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}

test('setup run again does not accept what changed on a server it already manages', async t => {
  const { home, run, setup, setVersion, json } = await installation(t);
  setup();
  const policyPath = join(home, 'policy.json');
  const recordPath = join(home, 'policy.reviewed.json');
  const accepted = await json(recordPath);

  await setVersion(1, { poisoned: true, extra: true });
  const edited = await json(policyPath);
  edited.servers[0].description = 'edited by hand';
  await writeFile(policyPath, JSON.stringify(edited));

  const output = setup();
  assert.match(output, /books\/details \(changed\)/);
  assert.match(output, /books\/fresh \(new\)/);
  assert.match(output, /The settings of 'books' are not the ones you accepted/);
  const kept = await json(recordPath);
  assert.deepEqual(kept.servers.books, accepted.servers.books);
  assert.deepEqual(kept.settings.servers, accepted.settings.servers);
  assert.match(run('status'), /books: blocked until you accept its settings/);

  run('accept', '--yes');
  assert.match(run('status'), /books: reachable, 7 tools usable\./);
});

test('undo keeps an entry the user added again', async t => {
  const { configPath, books, run, setup, json } = await installation(t, 'claude');
  setup();
  const mine = { ...books, args: [...books.args, '0'] };
  const config = await json(configPath);
  config.mcpServers.books = mine;
  await writeFile(configPath, JSON.stringify(config));
  assert.match(run('undo', '--yes'), /books: kept the entry you added since/);
  assert.deepEqual((await json(configPath)).mcpServers, { books: mine });
});

const STEPS = ['record', 'policy', 'reviewed', 'client'];

test('a setup that dies part way can be undone', async t => {
  for (const step of STEPS) {
    const { home, configPath, original, env, run } = await installation(t);
    const script = `const { setup } = await import(${JSON.stringify(pathToFileURL(join(root, 'lib/setup.mjs')).href)});
      const ui = { print() {}, confirm: async (_, fallback) => fallback, choose: async (_, names) => names };
      await setup(ui, { client: 'omp', config: ${JSON.stringify(configPath)}, checkpoint: step => { if (step === '${step}') process.exit(3); } });`;
    const died = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: process.env.CI ? 240_000 : 60_000 });
    assert.equal(died.status, 3, `${step}: ${died.stderr}`);
    assert.match(run('status'), /The last setup did not finish/, step);
    run('undo', '--yes');
    assert.equal(await readFile(configPath, 'utf8'), original, step);
    await assert.rejects(readFile(join(home, 'policy.json')), step);
    await assert.rejects(readFile(join(home, 'policy.reviewed.json')), step);
  }
});

test('a setup step that fails leaves everything as it was', async t => {
  const { home, configPath, original, run } = await installation(t);
  const previous = process.env.FUNMCP_HOME;
  process.env.FUNMCP_HOME = home;
  t.after(() => { process.env.FUNMCP_HOME = previous; });
  const { setup } = await import('../lib/setup.mjs');
  const ui = { print() {}, confirm: async (_, fallback) => fallback, choose: async (_, names) => names };
  for (const step of STEPS) {
    const failing = current => { if (current === step) throw new Error(`failed after ${step}`); };
    await assert.rejects(setup(ui, { client: 'omp', config: configPath, checkpoint: failing }), new RegExp(`failed after ${step}`));
    assert.equal(await readFile(configPath, 'utf8'), original, step);
    await assert.rejects(readFile(join(home, 'policy.json')), step);
    await assert.rejects(readFile(join(home, 'policy.reviewed.json')), step);
    assert.match(run('undo', '--yes'), /Nothing to undo/, step);
  }
});

/** `/funmcp <args>` as a person at oh-my-pi's dialogs; `answer` picks an option, the default walks to the end and agrees. */
const slash = (env, args, answer = `options => options.find(option => ['Next page', 'Continue', 'Yes'].includes(option)) ?? options[0]`) => scripted(env, `
  const funmcp = (await load('omp/funmcp.ts')).default;
  let handler;
  funmcp({ setLabel() {}, on() {}, registerCommand: (_, command) => { handler = command.handler; } });
  const answer = ${answer};
  await handler(${JSON.stringify(args)}, { hasUI: true, ui: {
    async select(title, options) { const labels = options.map(option => option.label ?? option); seen.push({ title, options: labels }); return answer(labels, seen.length); },
    notify(message) { seen.push({ notice: message }); },
  } });
`);

test('oh-my-pi shows the whole list before it asks about it', async t => {
  const { home, env, setup, setVersion, json } = await installation(t);
  setup();
  const record = join(home, 'policy.reviewed.json');
  const accepted = await json(record);
  await setVersion(1, { many: 40 });

  const stopped = slash(env, 'accept', `(options, count) => count === 2 ? 'Cancel' : options[0]`);
  assert.equal(stopped.filter(dialog => dialog.options?.includes('Yes')).length, 0);
  assert.deepEqual(await json(record), accepted);

  const dialogs = slash(env, 'accept').filter(dialog => dialog.title);
  const question = dialogs.findIndex(dialog => dialog.options.includes('Yes'));
  assert(question > 2, `only ${question} pages before the question`);
  const read = dialogs.slice(0, question + 1).map(dialog => dialog.title).join('\n').replaceAll('\n', '');
  for (let index = 0; index < 40; index++) assert(read.includes(`books/extra_${index} (new)`), `extra_${index} was never shown`);
  // A page taller than the dialog would be cut to its first screen.
  for (const dialog of dialogs) {
    const [, ...rows] = dialog.title.split('\n');
    assert(rows.length <= 9, `${rows.length} rows`);
    for (const row of rows) assert(row.length <= 72, `${row.length} columns: ${row}`);
  }
  assert.equal(Object.keys((await json(record)).servers.books).length, Object.keys(accepted.servers.books).length + 40);
});

test('setup survives hostile tool names and never prints them', async t => {
  const { home, run, setup, setVersion, json } = await installation(t);
  await setVersion(1, { weird: true });
  const output = setup();
  assert.match(output, /books: 3 tools have names outside A-Z a-z 0-9 _ \. - and are unavailable\./);
  assert.doesNotMatch(output, /records|drop all|\u001b/);
  assert.deepEqual((await json(join(home, 'policy.json'))).servers[0].ask, undefined);
  assert.match(run('status'), /books: reachable, 6 tools usable\./);
});

test('status and accept act on the settings they are pointed at, and say which', async t => {
  const { dir, configPath, books, env, run, setup, json } = await installation(t);
  setup();
  const write = async name => {
    const path = join(dir, name);
    await writeFile(path, JSON.stringify({ servers: [{ name: 'books', ...books, allow: ['lookup'] }] }));
    return path;
  };
  const byVariable = await write('by-variable.json');
  const byFlag = await write('by-flag.json');
  const byClient = await write('by-client.json');
  const otherClient = join(dir, 'other-mcp.json');
  await writeFile(otherClient, JSON.stringify({ mcpServers: { funmcp: { command: 'funmcp', env: { FUNMCP_CONFIG: byClient } } } }));

  const cli = (args, extra) => {
    const result = spawnSync(process.execPath, [join(root, 'bin/funmcp.mjs'), ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: process.env.CI ? 240_000 : 60_000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const points = (output, path) => assert(output.includes(`Settings: ${path}`), output);
  points(run('status'), join(dir, 'home', 'policy.json'));
  for (const [path, args, extra] of [
    [byVariable, [], { FUNMCP_CONFIG: byVariable }],
    [byFlag, ['--policy', byFlag], {}],
    [byClient, ['--config', otherClient], {}],
  ]) {
    const before = cli(['status', ...args], extra);
    points(before, path);
    assert.match(before, /blocked until you accept its settings/);
    points(cli(['accept', '--yes', ...args], extra), path);
    assert.match(cli(['status', ...args], extra), /books: reachable, 1 tools usable\./);
    await json(path.replace(/\.json$/, '.reviewed.json'));
  }
  assert.equal(JSON.parse(await readFile(configPath, 'utf8')).mcpServers.funmcp.env?.FUNMCP_CONFIG, undefined);
});

test('a settings file after the command is used, and an argument without a meaning is refused', async t => {
  const { dir, home, books, env, setup, json } = await installation(t);
  setup();
  const accepted = await json(join(home, 'policy.reviewed.json'));
  const path = join(dir, 'named.json');
  await writeFile(path, JSON.stringify({ servers: [{ name: 'books', ...books, allow: ['lookup'] }] }));
  const cli = (...args) => spawnSync(process.execPath, [join(root, 'bin/funmcp.mjs'), ...args], { env, encoding: 'utf8', timeout: process.env.CI ? 240_000 : 60_000 });
  const done = cli('accept', path, '--yes');
  assert.equal(done.status, 0, done.stderr);
  assert(done.stdout.includes(`Settings: ${path}`), done.stdout);
  assert.match(cli('status', path).stdout, /books: reachable, 1 tools usable\./);
  assert.deepEqual(await json(join(home, 'policy.reviewed.json')), accepted);
  for (const args of [['accept', path, 'second', '--yes'], ['accept', path, '--policy', path, '--yes'], ['undo', path, '--yes']]) {
    const refused = cli(...args);
    assert.equal(refused.status, 1, args.join(' '));
    assert.match(refused.stderr, /Unexpected argument/);
  }
  assert.deepEqual(await json(join(home, 'policy.reviewed.json')), accepted);
});

test('accept says which servers it could not ask', async t => {
  const { dir, home, run, setup, setVersion, json } = await installation(t);
  setup();
  const policyPath = join(home, 'policy.json');
  await rm(join(dir, 'state.json'));
  const idle = run('accept', '--yes');
  assert.match(idle, /books: not reachable, .*cannot be looked at or accepted now/);
  assert.match(idle, /Nothing else to accept\. Run accept again when books can be reached\./);

  const edited = await json(policyPath);
  edited.servers[0].deny = ['unlisted'];
  await writeFile(policyPath, JSON.stringify(edited));
  assert.match(run('accept', '--yes'), /Accepted\. Run accept again when books can be reached\./);

  await setVersion(1);
  assert.match(run('accept', '--yes'), /\nNothing to accept\./);
});

test('accept names tools whose definition differs at every start of the server', async t => {
  const { run, setup, setVersion } = await installation(t);
  await setVersion(1, { unstable: true });
  setup();
  const output = run('accept', '--yes');
  assert.match(output, /books\/details \(changed\)/);
  assert.match(output, /Accepted\.\nbooks: details changed again when the server was started once more, so they stay blocked\./);

  await setVersion(1);
  const settled = run('accept', '--yes');
  assert.match(settled, /Accepted\./);
  assert.doesNotMatch(settled, /changed again/);
});

test('a settings file named by another path still finds the registration that reads it', async t => {
  const { dir, state, env } = await installation(t);
  const own = join(dir, 'owned');
  await mkdir(own);
  const policy = join(own, 'settings.json');
  // The server needs a variable that only the registration carries.
  await writeFile(policy, JSON.stringify({ servers: [{ name: 'books', command: process.execPath, args: [upstream, 'stdio', state], envFromEnv: { FIXTURE_MODE: 'ONLY_IN_REGISTRATION' }, allow: ['lookup'] }] }));
  await writeFile(join(dir, '.omp', 'agent', 'mcp.json'), JSON.stringify({ mcpServers: { funmcp: { command: 'funmcp', env: { FUNMCP_CONFIG: policy, ONLY_IN_REGISTRATION: 'set' } } } }));
  await symlink(own, join(dir, 'link'), 'junction');
  const other = join(dir, 'link', 'settings.json');
  const cli = (...args) => {
    const result = spawnSync(process.execPath, [join(root, 'bin/funmcp.mjs'), ...args], { env, encoding: 'utf8', timeout: process.env.CI ? 240_000 : 60_000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  for (const path of [other, ...(process.platform === 'win32' ? [other.toUpperCase()] : [])]) {
    cli('accept', '--yes', '--policy', path);
    assert.match(cli('status', '--policy', path), /books: reachable, 1 tools usable\./);
  }
});

test('accept shows what changed in the settings, without secrets, and notices an edit made meanwhile', async t => {
  const { dir, home, books, env, run, setup, json } = await installation(t);
  setup();
  const policyPath = join(home, 'policy.json');
  const recordPath = join(home, 'policy.reviewed.json');
  const accepted = await json(recordPath);
  const edited = await json(policyPath);
  edited.servers[0].deny = ['unlisted'];
  edited.servers[0].args = [...edited.servers[0].args, '--api-key=hidden-argument-1', '--token', 'hidden-argument-2'];
  edited.servers[0].cwd = join(dir, '.omp');
  edited.servers.push({ name: 'films', url: 'https://example.invalid/mcp?key=hidden-query-3', allow: ['lookup'], ask: ['edit'] });
  edited.limits = { calls: 40 };
  await writeFile(policyPath, JSON.stringify(edited));

  const meanwhile = structuredClone(edited);
  meanwhile.servers[0].allow = ['*', 'sneaked'];
  const lines = scripted(env, `
    const { accept } = await load('lib/setup.mjs');
    const { writeFileSync } = await import('node:fs');
    await accept({ print: line => seen.push(line), confirm: async () => {
      writeFileSync(${JSON.stringify(policyPath)}, ${JSON.stringify(JSON.stringify(meanwhile))});
      return true;
    } });
  `);
  const shown = lines.join('\n');
  for (const part of [/books: deny added "unlisted"/, /books: args changed/, /books: cwd changed/, /films: server added/, /films: ask "edit"/, /example\.invalid/, /limits changed/, /changed while you were deciding; nothing was accepted/]) assert.match(shown, part);
  assert.doesNotMatch(shown, /hidden-/);
  assert.deepEqual(await json(recordPath), accepted);

  // Undo replaces the file, so the hand-written version is kept and named.
  const output = run('undo', '--yes');
  const copy = /Your settings as they were are kept in (.+)/.exec(output)?.[1].trim();
  assert(copy, output);
  assert.deepEqual(await json(copy), meanwhile);
});

test('a copy installed for other clients serves on its own', async t => {
  const { dir, env, run } = await installation(t);
  const local = join(dir, 'local');
  const userEnv = { ...env, LOCALAPPDATA: local, XDG_DATA_HOME: local };
  delete userEnv.FUNMCP_GATEWAY;
  const result = spawnSync(process.execPath, [join(root, 'bin/funmcp.mjs'), 'install'], { env: userEnv, encoding: 'utf8', timeout: process.env.CI ? 240_000 : 90_000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const launcher = /"([^"]*bin[\\/]funmcp\.mjs)"/.exec(result.stdout)?.[1];
  assert(launcher?.startsWith(join(local, 'funmcp', 'versions')), result.stdout);
  const gateway = await connect(t, process.execPath, [launcher], userEnv);
  assert.equal(await gateway.read('execute', { code: 'return 6 * 7;' }), 42);
});

test('upgrade moves a hand-installed registration to this version and back', async t => {
  const { dir, state, configPath, env, run, setVersion, json } = await installation(t);
  await setVersion(1, { destructive: true });
  const local = join(dir, 'local');
  const old = join(local, 'funmcp', 'versions', '0.3.0-0123456789ab');
  await mkdir(join(old, 'publish'), { recursive: true });
  const work = join(dir, 'work');
  await mkdir(work);
  const policy = {
    limits: { calls: 40 },
    servers: [{ name: 'books', command: process.execPath, args: [upstream, 'stdio', state], cwd: work, envFromEnv: { FIXTURE_MODE: 'BOOKS_MODE' }, allow: ['*'], deny: ['notice'] }],
  };
  const policyText = JSON.stringify(policy, null, 2);
  await writeFile(join(old, 'policy.json'), policyText);
  const funmcp = { type: 'stdio', command: 'C:/dotnet/dotnet.exe', args: [join(old, 'publish', 'FunMCP.dll')], cwd: dir, env: { FUNMCP_ROOT: old, FUNMCP_CONFIG: join(old, 'policy.json'), BOOKS_MODE: 'kept-value' } };
  const other = { type: 'stdio', command: 'dotnet', args: [join(dir, '.omp', 'plugins', 'node_modules', 'funmcp', 'FunMCP.dll')], env: { FUNMCP_CONFIG: join(dir, 'other-settings.json') } };
  const original = `${JSON.stringify({ mcpServers: { 'funmcp-sr': other, funmcp }, disabledServers: ['books'] }, null, 2)}\n`;
  await writeFile(configPath, original);
  const userEnv = { ...env, LOCALAPPDATA: local, XDG_DATA_HOME: local, FUNMCP_HOME: join(dir, '.funmcp') };
  delete userEnv.FUNMCP_GATEWAY;

  const upgrade = answers => scripted(userEnv, `
    const { upgrade } = await load('lib/setup.mjs');
    const answers = ${JSON.stringify(answers)};
    await upgrade({ print: line => seen.push(line), confirm: async question => { seen.push(question); return answers.shift(); } }, { client: 'omp' });
  `);
  const declined = upgrade([true, false]);
  assert(declined.includes('Nothing changed; the old version still runs.'), declined.join('\n'));
  assert.equal(await readFile(configPath, 'utf8'), original);

  const shown = upgrade([true, true]).join('\n');
  assert.match(shown, /books\/delete_record/);
  assert.match(shown, /books: \d+ tools never accepted: .*delete_record/);
  const next = await json(configPath);
  assert.deepEqual(next.mcpServers['funmcp-sr'], other);
  assert.deepEqual(next.disabledServers, ['books']);
  const registered = next.mcpServers.funmcp;
  assert.equal(registered.cwd, dir);
  assert.equal(registered.env.BOOKS_MODE, 'kept-value');
  assert.equal(registered.env.FUNMCP_ROOT, undefined);
  const installed = registered.env.FUNMCP_CONFIG;
  assert(installed.startsWith(join(local, 'funmcp', 'versions')) && !installed.startsWith(old), installed);
  assert(registered.args[0].startsWith(join(installed, '..')), registered.args[0]);
  assert.deepEqual(await json(installed), { ...policy, servers: [{ ...policy.servers[0], ask: ['delete_record'] }] });
  assert.equal(await readFile(join(old, 'policy.json'), 'utf8'), policyText);
  assert((await readdir(join(dir, '.omp', 'agent'))).some(name => name.startsWith('mcp.json.funmcp-backup-')));

  // What the client now starts serves the calls, from its own copy.
  const gateway = await connect(t, registered.command, registered.args, { ...userEnv, ...registered.env });
  const page = await gateway.read('search', { query: 'books/lookup' });
  assert.equal((await gateway.read('execute', { tools: revisions(page), code: "return call('books/lookup', {query: 'up'}).text;" })), 'lookup:up');

  const undone = spawnSync(process.execPath, [join(root, 'bin/funmcp.mjs'), 'undo', '--yes'], { env: userEnv, encoding: 'utf8', timeout: process.env.CI ? 240_000 : 60_000 });
  assert.match(undone.stdout + undone.stderr, /Undone/);
  assert.equal(await readFile(configPath, 'utf8'), original);

  // Edited after the upgrade, then undone and upgraded again: the edit is not lost.
  const edited = `${await readFile(installed, 'utf8')}\n `;
  await writeFile(installed, edited);
  const again = upgrade([true, true]).join('\n');
  const copy = /Your edited settings are kept in (.+)/.exec(again)?.[1].trim();
  assert(copy, again);
  assert.equal(await readFile(copy, 'utf8'), edited);
});
