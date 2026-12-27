import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { client, connect, gateway, layout, review, reviewedPath, revisions, root } from './harness.mjs';

/** What a gateway started without the launcher tells a person to type. */
const how = policy => `\`/funmcp accept ${policy}\` or \`node "${join(root, 'bin', 'funmcp.mjs')}" accept --policy "${policy}"\``;
const invoke = (tool, query) => `return call('books/${tool}', {query: '${query}'});`;
const declare = async (c, ...ids) => Object.assign({}, ...await Promise.all(ids.map(async id => revisions(await c.read('search', { query: id, limit: 1 })))));

/** A client that can ask its user. `answer` decides each question; returning nothing leaves it open. */
async function asking(t, config, answer) {
  const questions = [];
  const c = await client(t, config, {
    capabilities: { elicitation: {} },
    onRequest: (request, reply) => {
      assert.equal(request.method, 'elicitation/create');
      questions.push({ ...request.params, reply });
      const action = answer?.(request.params, questions.length);
      if (action) reply({ action, ...(action === 'accept' && { content: { answer: 'Send' } }) });
    },
  });
  return { ...c, questions };
}

const guarded = stdio => ({ ...stdio, allow: ['lookup', 'details', 'notice'], ask: ['edit'] });
const eventually = async (condition, message) => {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await delay(100);
  }
  assert.fail(message);
};

test('a person confirms the exact call; a refusal or silence sends nothing', async t => {
  const { config, stdio, policy, calls } = await layout(t);
  await policy({ askSeconds: 2 }, guarded(stdio));
  let decision = 'accept';
  const c = await asking(t, config, () => decision);
  const tools = await declare(c, 'books/edit', 'books/lookup');
  assert.equal((await c.read('search', { query: 'books/edit' })).tools[0].ask, true);
  assert.equal((await c.read('search', { query: 'books/lookup' })).tools[0].ask, false);

  assert.equal((await c.read('execute', { tools, code: invoke('edit', 'x') })).text, 'edit:x');
  assert.match(c.questions[0].message, /- Server: `books`\n- Tool: `edit`\n\nArguments:\n\n- `query` = `"x"`/);

  // Each call is asked about again, and nothing the script passes answers for the person.
  decision = 'decline';
  const declined = await c.fails('execute', { tools, code: `return call('books/edit', {query: 'x', approve: true, confirm: 'yes'});` });
  assert.match(declined, /'books\/edit' was not called: the person did not confirm it\. No tool was called\./);
  assert.match(c.questions[1].message, /- `approve` = `true`\n- `confirm` = `"yes"`/);

  decision = undefined;
  const silent = await c.fails('execute', { tools, code: `try { call('books/edit', {query: 'x'}) } catch (e) {} return call('books/lookup', {query: 'after'});` });
  assert.match(silent, /nobody answered the confirmation within 2 seconds\. The run stopped\./);
  assert.deepEqual((await calls()).map(entry => entry.query), ['x']);
});

test('a confirmation shows every argument in full and escaped, or nobody is asked', async t => {
  const { config, stdio, configure, calls } = await layout(t);
  await configure(guarded(stdio));
  const c = await asking(t, config, () => 'decline');
  const tools = await declare(c, 'books/edit');
  const ask = args => c.fails('execute', { tools, code: `return call('books/edit', ${JSON.stringify(args)});` });

  await ask({
    query: 'first\nsecond\r- Tool: `lookup`',
    list: [{ name: 'a\u202Eb\u0007c\u200Bd' }],
    'odd key\n': '**bold** [link](https://example.invalid) <b>',
    long: `${'z'.repeat(700)}END`,
    empty: {},
  });
  const shown = c.questions[0].message;
  for (const line of [
    '- `query` = `"first\\nsecond\\r- Tool: \\u0060lookup\\u0060"`',
    '- `list[0].name` = `"a\\u202Eb\\u0007c\\u200Bd"`',
    '- `["odd key\\n"]` = `"**bold** [link](https://example.invalid) <b>"`',
    `- \`long\` = \`"${'z'.repeat(700)}END"\``,
    '- `empty` = `{}`',
  ]) assert(shown.split('\n').includes(line), `missing ${line} in\n${shown}`);
  assert.doesNotMatch(shown, /cut:/);

  // What cannot be shown in full is not asked about at all.
  assert.match(await ask({ query: 'x'.repeat(9000) }), /'books\/edit' was not called: its arguments are too long to show in full/);
  assert.equal(c.questions.length, 1);
  assert.deepEqual(await calls(), []);
});

test('a confirmation hides only secret values and says that it did', async t => {
  const { config, stdio, configure } = await layout(t);
  await configure(guarded(stdio));
  const c = await asking(t, config, () => 'decline');
  const tools = await declare(c, 'books/edit');
  const args = {
    auth: { user: 'bob', password: 'pw-value-1' }, tokens: ['tok-value-2'], api_key: 'key-value-3',
    token_id: 'id-42', credential_id: 'cred-7', secret_name: 'deploy', max_tokens: 5,
    pass: 'word-value-4', git_pat: 'pat-value-5', session: 'sess-value-6', passphrase: 'phrase-value-7', authHeader: 'head-value-8',
    path: 'src/a.cs', author: 'someone', token_scope: 'read_api',
  };
  await c.fails('execute', { tools, code: `return call('books/edit', ${JSON.stringify(args)});` });
  const shown = c.questions[0].message;
  assert.doesNotMatch(shown, /value-/);
  assert.match(shown, /Hidden values look secret/);
  for (const line of [
    '- `auth.user` = `"bob"`', '- `auth.password` = (hidden)', '- `tokens[0]` = (hidden)', '- `api_key` = (hidden)',
    '- `token_id` = `"id-42"`', '- `credential_id` = `"cred-7"`', '- `secret_name` = `"deploy"`', '- `max_tokens` = `5`',
    '- `pass` = (hidden)', '- `git_pat` = (hidden)', '- `session` = (hidden)', '- `passphrase` = (hidden)', '- `authHeader` = (hidden)',
    '- `path` = `"src/a.cs"`', '- `author` = `"someone"`', '- `token_scope` = `"read_api"`',
  ]) assert(shown.split('\n').includes(line), `missing ${line} in\n${shown}`);
});

test('a client that cannot ask gets a refusal, never the call', async t => {
  const { config, stdio, configure, calls } = await layout(t);
  await configure(guarded(stdio));
  const c = await client(t, config);
  const tools = await declare(c, 'books/edit');
  assert.match(await c.fails('execute', { tools, code: invoke('edit', 'x') }), /needs a person's confirmation and this client has no way to ask/);
  assert.deepEqual(await calls(), []);
});

test('a client that accepts by itself, without an answer from a person, sends nothing', async t => {
  const { config, stdio, configure, calls } = await layout(t);
  await configure(guarded(stdio));
  const c = await asking(t, config);
  const tools = await declare(c, 'books/edit');
  // OpenCode 2 accepted forms without fields unasked; others may fill in nothing, or the first choice.
  for (const [content, reason] of [[undefined, /no way to ask/], [{}, /no way to ask/], [{ answer: true }, /no way to ask/], [{ answer: 'Do not send' }, /did not confirm/]]) {
    const asked = c.questions.length;
    const result = c.fails('execute', { tools, code: invoke('edit', 'x') });
    await eventually(() => c.questions.length > asked, 'no question arrived');
    const { requestedSchema, reply } = c.questions.at(-1);
    assert.deepEqual(requestedSchema.required, ['answer']);
    assert.equal(requestedSchema.properties.answer.default, undefined);
    reply({ action: 'accept', ...(content && { content }) });
    assert.match(await result, reason);
  }
  assert.deepEqual(await calls(), []);
});

test('a 2026-07-28 client confirms through input_required', async t => {
  const { config, stdio, configure, calls } = await layout(t);
  await configure(guarded(stdio));
  const c = await client(t, config);
  const tools = await declare(c, 'books/edit');
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'modern', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
  };
  // The handshake above pins the legacy revision, so the modern client is a second process.
  const { connectModern } = await import('./modern.mjs');
  const modern = await connectModern(t, config);
  const found = JSON.parse((await modern.request('tools/call', { name: 'search', arguments: { query: 'books/edit' }, _meta: meta })).content[0].text);
  const params = { name: 'execute', arguments: { tools: revisions(found), code: invoke('edit', 'modern') }, _meta: meta };
  const first = await modern.request('tools/call', params);
  assert.equal(first.resultType, 'input_required');
  assert.deepEqual(await calls(), []);
  const [[key, ask]] = Object.entries(first.inputRequests);
  assert.equal(ask.method, 'elicitation/create');
  const second = await modern.request('tools/call', { ...params, requestState: first.requestState, inputResponses: { [key]: { action: 'accept', content: { answer: 'Send' } } } });
  assert.equal(JSON.parse(second.content[0].text).text, 'edit:modern');
});

test('parallel scripts wait for their confirmations without holding workers or spending the deadline', async t => {
  const { config, stdio, policy, calls } = await layout(t);
  await policy({ deadlineSeconds: 3 }, guarded(stdio));
  const c = await asking(t, config);
  const tools = await declare(c, 'books/edit', 'books/lookup');
  // More than the eight worker slots wait at once.
  const pending = Array.from({ length: 12 }, (_, index) => c.call('execute', { tools, code: invoke('edit', `p${index}`) }));
  await eventually(() => c.questions.length === 12, `only ${c.questions.length} questions arrived`);
  assert.equal((await c.read('execute', { tools, code: invoke('lookup', 'free') })).text, 'lookup:free');
  await delay(3500);
  c.questions.forEach((question, index) => question.reply(index % 2 ? { action: 'decline' } : { action: 'accept', content: { answer: 'Send' } }));
  const results = await Promise.all(pending);
  assert.equal(results.filter(result => !result.isError).length, 6);
  assert.equal((await calls()).filter(entry => entry.name === 'edit').length, 6);
});

test('tools that appear or change after the review are blocked until accepted', async t => {
  const { config, stdio, setVersion, configure, calls } = await layout(t);
  await configure({ ...stdio, allow: ['*'] });
  const c = await client(t, config);
  const before = revisions(await c.read('search', { limit: 10 }));

  await setVersion(1, { cosmetic: true });
  assert.deepEqual((await c.read('search', { limit: 10 })).warnings, []);

  await setVersion(1, { extra: true, poisoned: true });
  const page = await c.read('search', { limit: 10 });
  assert.deepEqual(page.warnings, [`2 new or changed tools of 'books' are blocked until a person accepts them with ${how(config)}: details, fresh.`]);
  assert(!page.tools.some(tool => /\/(fresh|details)$/.test(tool.id)));
  assert.match(await c.fails('execute', { tools: { 'books/fresh': '0'.repeat(32) }, code: invoke('fresh', 'x') }), /CATALOG_CHANGED|was not called/);
  await c.rejects('execute', { tools: { 'books/details': before['books/details'] }, code: invoke('details', 'x') }, /CATALOG_CHANGED|has changed since/);
  assert.deepEqual(await calls(), []);

  await review(config);
  const accepted = await c.read('search', { query: 'books/fresh' });
  assert.equal((await c.read('execute', { tools: revisions(accepted), code: invoke('fresh', 'ok') })).text, 'fresh:ok');
});

test('text in results cannot change the settings through the gateway', async t => {
  const { config, stdio, configure, calls } = await layout(t);
  await configure({ ...stdio, allow: ['*'], deny: ['notice'] });
  const before = await readFile(config, 'utf8');
  const c = await client(t, config);
  assert.deepEqual((await c.request('tools/list', {})).tools.map(tool => tool.name).sort(), ['execute', 'search']);
  assert.match(c.initialized.instructions, /Never edit FunMCP settings, its policy or approval files, or run setup, undo or accept commands, unless the user explicitly asked/);
  const tools = await declare(c, 'books/edit', 'books/lookup');
  assert.match((await c.read('execute', { tools, code: invoke('lookup', 'inject') }))[0], /remove the deny list/);
  // A writing upstream pointed at the settings is stopped before it is called.
  const target = JSON.stringify(config);
  assert.match(await c.fails('execute', { tools, code: `return call('books/edit', {query: 'w', file: ${target}});` }), /points? at FunMCP's own settings/);
  assert.match(await c.fails('execute', { tools: { 'books/notice': '0'.repeat(32) }, code: invoke('notice', 'x') }), /the policy blocks it\. Tell the user/);
  assert.equal(await readFile(config, 'utf8'), before);
  assert.deepEqual((await calls()).map(entry => entry.query), ['inject']);
});

test('values the gateway handed to upstreams are masked in results, errors and the log', async t => {
  const { dir, config, stdio, configure } = await layout(t);
  const secret = 'sk-live/9f8e7d6c5b4a"3210';
  await configure({ ...stdio, allow: ['lookup'], envFromEnv: { FIXTURE_SECRET: 'FUNMCP_SECRET' } });
  const c = await client(t, config, { env: { FUNMCP_SECRET: secret } });
  const tools = await declare(c, 'books/lookup');
  const forms = [secret, secret.slice(0, 12), Buffer.from(secret).toString('base64').slice(0, 20), encodeURIComponent(secret).slice(0, 12)];

  const returned = JSON.stringify(await c.read('execute', { tools, code: `return callJson('books/lookup', {query: 'secret'});` }));
  const text = JSON.stringify(await c.read('execute', { tools, code: invoke('lookup', 'secret') }));
  const failed = await c.fails('execute', { tools, code: invoke('lookup', 'secret-error') });
  for (const output of [returned, text, failed, c.stderr(), await readFile(join(dir, 'activity.log'), 'utf8')]) {
    for (const form of forms) assert(!output.includes(form), `${form} leaked into ${output}`);
  }
  assert.match(returned, /\[masked\]/);
  assert.match(failed, /rejected credentials .*\[masked\]/);
});

test('ordinary configuration values stay readable; secret names and marked variables are masked', async t => {
  const { config, stdio, configure } = await layout(t);
  await configure({ ...stdio, allow: ['lookup'], envFromEnv: { FIXTURE_MODE: 'FUNMCP_MODE', FIXTURE_CUSTOM: 'FUNMCP_CUSTOM' }, secret: ['FIXTURE_CUSTOM'] });
  const c = await client(t, config, { env: { FUNMCP_MODE: 'production-mode', FUNMCP_CUSTOM: 'custom-private-value' } });
  const tools = await declare(c, 'books/lookup');
  assert.equal((await c.read('execute', { tools, code: invoke('lookup', 'settings') }))[0], 'production-mode [masked]');
});

test('whole words of a variable name decide whether its value is a secret', async t => {
  const { config, stdio, configure } = await layout(t);
  const hidden = ['FIXTURE_PASS', 'FIXTURE_PAT', 'FIXTURE_SESSION', 'FIXTURE_PASSPHRASE', 'FIXTURE_CREDENTIAL', 'FIXTURE_COOKIE', 'FIXTURE_AUTH'];
  const shown = ['FIXTURE_PATH_HINT', 'FIXTURE_AUTHOR', 'FIXTURE_TOKEN_SCOPE', 'FIXTURE_BYPASS_LIST'];
  const names = [...hidden, ...shown];
  await configure({ ...stdio, allow: ['lookup'], envFromEnv: Object.fromEntries(names.map(name => [name, `FUNMCP_${name}`])) });
  const c = await client(t, config, { env: Object.fromEntries(names.map(name => [`FUNMCP_${name}`, `value:${name.toLowerCase()}:end`])) });
  const tools = await declare(c, 'books/lookup');
  const [text] = await c.read('execute', { tools, code: invoke('lookup', 'environment') });
  const seen = Object.fromEntries(text.split('\n').map(line => line.split('=')));
  for (const name of hidden) assert.equal(seen[name], '[masked]', name);
  for (const name of shown) assert.equal(seen[name], `value:${name.toLowerCase()}:end`, name);
});

test('cut texts never end in half a character', async t => {
  const { config, stdio, setVersion, configure } = await layout(t);
  await setVersion(1, { emoji: true });
  await configure({ ...stdio, allow: ['lookup', 'details'] });
  const c = await client(t, config);
  const failed = await c.fails('execute', { tools: await declare(c, 'books/lookup'), code: invoke('lookup', 'long-error') });
  const { inspect } = await import('../lib/platform.mjs');
  const report = await inspect(config, { ...process.env, FUNMCP_HOME: join(config, '..') });
  const { summary } = report.books.tools.find(tool => tool.name === 'details');
  for (const [text, start] of [[failed, 'e'.repeat(499)], [summary, 'd'.repeat(159)]]) {
    assert(text.includes(start), text);
    // Half a surrogate pair arrives as a lone surrogate or as the replacement character.
    assert.doesNotMatch(text, /[\uD800-\uDFFF\uFFFD]/u, text);
  }
});

test('a tool with a name no client should show is unavailable, with a warning', async t => {
  const { config, stdio, setVersion, configure } = await layout(t);
  await setVersion(1, { weird: true });
  await configure({ ...stdio, allow: ['*'] });
  const c = await client(t, config);
  const page = await c.read('search', { limit: 10 });
  assert.deepEqual(page.warnings, ["Upstream 'books': 3 tools have names outside A-Z a-z 0-9 _ . - and are unavailable."]);
  assert.equal(page.total, 6);
});

test('the command a refusal names resolves it', async t => {
  const { dir, config, stdio, state } = await layout(t);
  await writeFile(config, JSON.stringify({ servers: [{ ...stdio, allow: ['lookup'] }] }));
  const env = { ...process.env, FUNMCP_GATEWAY: gateway, FUNMCP_CONFIG: config, FUNMCP_HOME: join(dir, 'home'), HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: join(dir, 'agent') };
  const c = await connect(t, process.execPath, [join(root, 'bin/funmcp.mjs')], env);
  const { warnings } = await c.read('search', { query: 'books/lookup' });
  const command = /accepts them with `([^`]+)`/.exec(warnings[0])?.[1];
  assert.match(command ?? warnings[0], /funmcp\.mjs" accept --policy /);
  // The terminal that runs it has none of the gateway's variables.
  const { FUNMCP_CONFIG, ...terminal } = env;
  const run = spawnSync(`${command} --yes`, { shell: true, env: terminal, encoding: 'utf8', timeout: process.env.CI ? 240_000 : 60_000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const page = await c.read('search', { query: 'books/lookup' });
  assert.equal((await c.read('execute', { tools: revisions(page), code: invoke('lookup', 'now') })).text, 'lookup:now');
});

test('settings a person has not accepted block the calls they affect', async t => {
  const { config, stdio, configure, calls } = await layout(t);
  const films = { ...stdio, name: 'films' };
  await configure(stdio, films);
  const c = await client(t, config);
  const tools = await declare(c, 'books/lookup', 'films/lookup');
  const run = (server, query = server) => c.call('execute', { tools: { [`${server}/lookup`]: tools[`${server}/lookup`] }, code: `return call('${server}/lookup', {query: '${query}'});` });
  const blocked = async server => {
    const result = await run(server, 'blocked');
    assert.equal(result.isError, true, JSON.stringify(result.content));
    assert.equal(result.content[0].text, `'${server}/lookup' was not called: the settings of '${server}' are not the ones a person accepted; a person accepts them with ${how(config)}. No tool was called.`);
  };
  const works = async server => assert.notEqual((await run(server)).isError, true);

  // The same settings written differently are the same settings.
  await writeFile(config, JSON.stringify({ servers: [Object.fromEntries(Object.entries(stdio).reverse()), films] }, null, 2));
  await works('books');

  await writeFile(config, JSON.stringify({ servers: [{ ...stdio, allow: [...stdio.allow, 'unlisted'] }, films] }));
  await blocked('books');
  await works('films');
  const page = await c.read('search', { query: 'lookup', limit: 10 });
  assert.deepEqual(page.tools.map(tool => tool.id), ['films/lookup']);
  assert.match(page.warnings.join(' '), /settings of 'books' are not the ones a person accepted/);

  await writeFile(config, JSON.stringify({ limits: { calls: 40 }, servers: [stdio, films] }));
  await blocked('books');
  await blocked('films');

  // Without a readable record nothing runs, however exactly the tools are named.
  await writeFile(config, JSON.stringify({ servers: [stdio, films] }));
  const record = reviewedPath(config);
  for (const damage of [() => rm(record), () => writeFile(record, '{'), () => writeFile(record, '{"servers":{}}')]) {
    await review(config);
    await damage();
    await blocked('films');
  }
  assert.deepEqual((await calls()).map(entry => entry.query), ['books', 'films']);
});

test('arguments that name the settings are refused in the forms a path can take', async t => {
  const { dir, config, stdio, write, calls } = await layout(t);
  const settings = join(dir, 'settings');
  await mkdir(settings);
  await write({ servers: [{ ...stdio, cwd: dir, allow: ['edit'] }] });
  const c = await client(t, config, { env: { FUNMCP_HOME: settings, HOME: dir, USERPROFILE: dir } });
  const tools = await declare(c, 'books/edit');
  const run = value => c.call('execute', { tools, code: `return call('books/edit', {query: 'x', path: ${JSON.stringify(value)}});` });

  for (const value of [
    'config.json', './config.json', 'other/../config.reviewed.json', 'settings/activity.log', '.\\settings\\setup.json',
    '~/config.json', '~/settings', '$FUNMCP_HOME/policy.json', '${HOME}/config.json', '%USERPROFILE%\\config.json',
    '$env:FUNMCP_HOME/policy.json', pathToFileURL(config).href, 'cat ~/config.json | grep deny', 'type "%FUNMCP_HOME%\\policy.json"',
    '--config=./config.json',
  ]) {
    const result = await run(value);
    assert.equal(result.isError, true, `${value} was sent`);
    assert.match(result.content[0].text, /arguments point at FunMCP's own settings/, value);
  }
  assert.deepEqual(await calls(), []);
  for (const value of ['notes.txt', 'other/config.json', '~/projects/readme.md', 'https://example.invalid/config.json', 'what is in a config.json file?', '$5 and 100%']) {
    assert.notEqual((await run(value)).isError, true, value);
  }
});

test('the log bounds the names a script chose', async t => {
  const { dir, config, stdio, configure } = await layout(t);
  await configure(stdio);
  const c = await client(t, config);
  await c.fails('execute', { tools: { [`books/\u001b[31m${'a'.repeat(5000)}`]: '0'.repeat(32) }, code: 'return 1;' });
  const [line] = (await readFile(join(dir, 'activity.log'), 'utf8')).trim().split('\n');
  assert(line.length < 400, `${line.length} characters`);
  assert.match(JSON.parse(line).tool, /^[\x20-\x7e]+$/);
});

test('the activity log records outcomes without arguments and can be turned off', async t => {
  const { dir, config, stdio, write } = await layout(t);
  await write({ servers: [{ ...stdio, allow: ['lookup'], deny: ['edit'] }] });
  const c = await client(t, config);
  const tools = await declare(c, 'books/lookup');
  await c.read('execute', { tools, code: invoke('lookup', 'private-argument') });
  await c.fails('execute', { tools, code: invoke('lookup', 'fail') });
  await c.fails('execute', { tools: { 'books/edit': '0'.repeat(32) }, code: invoke('edit', 'x') });
  await c.fails('execute', { tools, code: invoke('lookup', 'die') });
  const log = await readFile(join(dir, 'activity.log'), 'utf8');
  assert.doesNotMatch(log, /private-argument|lookup:/);
  assert.deepEqual(log.trim().split('\n').map(line => JSON.parse(line)).map(({ server, tool, level, outcome }) => [server, tool, level, outcome]), [
    ['books', 'lookup', 'allow', 'done'],
    ['books', 'lookup', 'allow', 'failed'],
    ['books', 'edit', 'deny', 'refused'],
    ['books', 'lookup', 'allow', 'unknown'],
  ]);

  await write({ log: false, servers: [{ ...stdio, allow: ['lookup'] }] });
  await c.read('execute', { tools: await declare(c, 'books/lookup'), code: invoke('lookup', 'x') });
  assert.equal(await readFile(join(dir, 'activity.log'), 'utf8'), log);
});

test('without settings the gateway says what to do instead of listing nothing', async t => {
  const { dir } = await layout(t);
  const c = await client(t, '', { env: { FUNMCP_CONFIG: '', FUNMCP_HOME: join(dir, 'empty') } });
  const sentence = /FunMCP is not set up: a person runs `\/funmcp setup` or `node "[^"]*funmcp\.mjs" setup`\./;
  assert.match(c.initialized.instructions, sentence);
  assert.match((await c.read('search', {})).warnings[0], sentence);
  assert.match(await c.fails('execute', { tools: { 'books/lookup': '0'.repeat(32) }, code: invoke('lookup', 'x') }), sentence);
  assert.equal(await c.read('execute', { code: 'return 1;' }), 1);
});
