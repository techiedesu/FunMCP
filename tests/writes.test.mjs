import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { client, layout, review, revisions, upstream } from './harness.mjs';

const everything = stdio => ({ ...stdio, allow: ['*'] });
const invoke = (tool, query) => `return call('books/${tool}', {query: '${query}'});`;
const alive = pid => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
async function until(condition, message) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await delay(100);
  }
  assert.fail(message);
}
const declare = async (c, ...ids) => Object.assign({}, ...await Promise.all(ids.map(async id => revisions(await c.read('search', { query: id, limit: 1 })))));

test('the policy alone decides: wildcard, deny precedence and unknown deny names', async t => {
  const { config, stdio, configure, calls } = await layout(t);
  const c = await client(t, config);
  const tools = await declare(c, 'books/edit', 'books/lookup');

  await configure({ ...everything(stdio), deny: ['edit', 'ghost'] });
  const page = await c.read('search', { limit: 10 });
  assert.deepEqual(page.tools.map(tool => tool.id).sort(), ['books/append', 'books/details', 'books/lookup', 'books/notice', 'books/unlisted']);
  assert.deepEqual(page.warnings, ["Upstream 'books': deny names tools the server does not offer: ghost."]);

  // Declaring a denied tool, with a revision issued while it was allowed or an invented one, does not reach it.
  for (const revision of [tools['books/edit'], '0'.repeat(32)])
    assert.match(await c.fails('execute', { tools: { 'books/edit': revision }, code: invoke('edit', 'x') }), /'books\/edit' was not called: the policy blocks it\..*No tool was called\./);
  await configure({ ...stdio, allow: ['lookup'] });
  assert.match(await c.fails('execute', { tools: { 'books/unlisted': '0'.repeat(32) }, code: invoke('unlisted', 'x') }), /the policy blocks it/);
  assert.match(await c.fails('execute', { tools: { 'books/lookup': tools['books/lookup'] }, code: invoke('edit', 'x') }), /'books\/edit' was not called: it is not declared.*No tool was called\./);
  assert.deepEqual(await calls(), []);
});

test('policy validation is strict and explains the mistake', async t => {
  const { config, stdio, configure, policy } = await layout(t);
  const c = await client(t, config);
  for (const [server, expected] of [
    [{ allow: ['*', 'lookup'] }, /allow must contain exact MCP tool names, or the single entry "\*"/],
    [{ allow: ['look*'] }, /allow must contain exact/],
    [{ allow: [] }, /allow must contain exact/],
    [{ deny: ['edit*'] }, /deny must contain exact MCP tool names/],
    [{ description: 'two\nlines' }, /description must be one line/],
    [{ description: 'x'.repeat(161) }, /description must be one line/],
    [{ denied: ['edit'] }, /Invalid upstream configuration at/],
  ]) {
    await configure({ ...stdio, ...server });
    await c.rejects('search', {}, expected);
  }
  for (const [limits, expected] of [
    [{ calls: 129 }, /limits\.calls must be 1–128/],
    [{ deadlineSeconds: 0 }, /limits\.deadlineSeconds must be 1–300/],
    [{ upstreamResultKiB: 4096 }, /limits\.upstreamResultKiB must be 16–2048/],
    [{ connectionIdleSeconds: 0 }, /limits\.connectionIdleSeconds must be 1–3600/],
    [{ timeout: 1 }, /Invalid upstream configuration at/],
  ]) {
    await policy(limits, stdio);
    await c.rejects('search', {}, expected);
  }
  await writeFile(config, `{"servers": [{"name": "books", "command": "x", "allow": ["*"], "deny": ["edit"], "deny": []}]}`);
  await c.rejects('search', {}, /Invalid upstream configuration/);
});

test('tools that may write are marked, and the annotation is part of the revision', async t => {
  const { config, stdio, configure, setVersion } = await layout(t);
  await configure(everything(stdio));
  const c = await client(t, config);
  const marks = page => Object.fromEntries(page.tools.map(tool => [tool.id.split('/')[1], tool.writes]));
  const expected = { append: true, details: false, edit: true, lookup: false, notice: false, unlisted: false };
  assert.deepEqual(marks(await c.read('search', { limit: 10 })), expected);
  assert.deepEqual(marks(await c.read('search', { limit: 10, format: 'summary' })), expected);

  const tools = await declare(c, 'books/lookup');
  await setVersion(1, { lookupReadOnly: false });
  assert.match((await c.read('search', { query: 'books/lookup' })).warnings[0], /new or changed tools of 'books' are blocked.*: lookup\./);
  await review(config);
  assert.equal((await c.read('search', { query: 'books/lookup' })).tools[0].writes, true);
  assert.match(await c.fails('execute', { tools, code: invoke('lookup', 'x') }), /CATALOG_CHANGED: 'books\/lookup' has a different revision/);

  const listed = Object.fromEntries((await c.request('tools/list', {})).tools.map(tool => [tool.name, tool.annotations]));
  assert.equal(listed.search.readOnlyHint, true);
  assert.deepEqual(
    [listed.execute.readOnlyHint, listed.execute.destructiveHint, listed.execute.idempotentHint, listed.execute.openWorldHint],
    [false, true, false, true]);
});

test('a lost result is reported as a possible action and the call is never repeated', async t => {
  const { config, stdio, policy, calls } = await layout(t);
  await policy({ upstreamResultKiB: 16 }, everything(stdio));
  const c = await client(t, config);
  const tools = await declare(c, 'books/edit', 'books/append');
  const lost = /may have happened/;

  const died = await c.fails('execute', { tools, code: invoke('edit', 'die') });
  assert.match(died, /Tool 'books\/edit' was sent, but no result arrived/);
  assert.match(died, /Tools already called: books\/edit x1\. Do not rerun writes; only re-read\. Result unknown for books\/edit x1: the action may have happened/);
  assert.equal((await calls()).length, 1);
  // The dead connection is replaced for the next run.
  assert.equal((await c.read('execute', { tools, code: invoke('edit', 'x') })).text, 'edit:x');

  const big = await c.fails('execute', { tools, code: invoke('edit', 'big:32') });
  assert.match(big, /'books\/edit' was called, but its result exceeds the 16 KiB bridge limit/);
  assert.match(big, lost);

  // A script that swallows the error still cannot hide it from the model.
  const swallowed = await c.call('execute', { tools, code: `try { call('books/append', {query: 'big:32'}) } catch (e) {} return 'ok';` });
  assert.notEqual(swallowed.isError, true);
  assert.equal(swallowed.content[0].text, '"ok"');
  assert.match(swallowed.content[1].text, /Result unknown for books\/append x1: the action may have happened/);

  assert.match(await c.fails('execute', { tools, code: `return callJson('books/append', {query: 'plain-text'});` }),
    /'books\/append' was called, but it returned text that is not valid JSON\. The action may have happened/);
  const refused = await c.fails('execute', { tools, code: invoke('edit', 'fail') });
  assert.match(refused, /Upstream tool 'books\/edit' reported an error; it may have taken effect\. Check state before repeating it\. Error: record is locked/);
  assert.doesNotMatch(refused, /Result unknown/);
  // A writing tool's error stays visible even when the script swallows it; a read-only one is just an error.
  const caught = await c.call('execute', { tools: { ...tools, ...await declare(c, 'books/lookup') }, code: `
    for (const name of ['books/edit', 'books/lookup']) try { call(name, {query: 'fail'}) } catch (e) {}
    return 'ok';` });
  assert.match(caught.content[1].text, /^Reported an error: books\/edit x1; it may have taken effect\./);
  assert.match(await c.fails('execute', { tools: await declare(c, 'books/lookup'), code: invoke('lookup', 'fail') }),
    /^Upstream tool 'books\/lookup' reported an error: record is locked Tools already called: books\/lookup x1\.$/);
  assert.deepEqual((await calls()).map(entry => entry.query), ['die', 'x', 'big:32', 'big:32', 'plain-text', 'fail', 'fail', 'fail', 'fail']);
});

test('a failure after completed calls lists them without arguments or results', async t => {
  const { config, stdio, configure } = await layout(t);
  await configure(everything(stdio));
  const c = await client(t, config);
  const tools = await declare(c, 'books/edit', 'books/lookup', 'books/notice');
  const two = `call('books/edit', {query: 'secret-argument'}); call('books/edit', {query: 'again'}); call('books/lookup', {query: 'z'});`;
  const listed = /Tools already called: books\/edit x2, books\/lookup x1\. Do not rerun writes; only re-read\.$/;

  for (const [code, reason] of [
    [`${two} throw new Error('script bug');`, /^script bug /],
    [`${two} return 'x'.repeat(5000);`, /^Result exceeds maxBytes/],
    [`${two} return 'x'.repeat(17000);`, /^Script result exceeds 16 KiB/],
  ]) {
    const message = await c.fails('execute', { tools, code });
    assert.match(message, reason);
    assert.match(message, listed);
    assert.doesNotMatch(message, /secret-argument|edit:/);
  }

  const changed = await c.fails('execute', { tools, code: invoke('notice', 'x') });
  assert.match(changed, /^CATALOG_CHANGED: an upstream announced/);
  assert.match(changed, /Result unknown for books\/notice x1/);
});

test('a deadline names the call that was in flight, a cancellation logs it', async t => {
  const { config, stdio, policy, calls } = await layout(t);
  await policy({ deadlineSeconds: 2 }, everything(stdio));
  const c = await client(t, config);
  const tools = await declare(c, 'books/edit');

  const late = await c.fails('execute', { tools, code: invoke('edit', 'hang') });
  assert.match(late, /^Execution exceeded its 2-second deadline\. Tools already called: books\/edit x1\. Do not rerun writes; only re-read\. Result unknown for books\/edit x1: the action may have happened/);
  assert.match(await c.fails('execute', { tools, code: 'while (true) {}' }), /2-second deadline\. No tool was called\.|execution limit exceeded No tool was called\./);

  await policy({ deadlineSeconds: 15 }, everything(stdio));
  const pending = c.begin('execute', { tools, code: invoke('edit', 'hang') });
  const abandoned = assert.rejects(pending.result, /cancelled/);
  while ((await calls()).length < 2) await delay(50);
  c.cancel(pending.id);
  await abandoned;
  await until(() => /execution was cancelled\. Tools already called: books\/edit x1\..*Result unknown for books\/edit x1/.test(c.stderr()), 'the cancelled call was not logged');
  assert.equal((await calls()).length, 2);
});

test('a dead worker after a call still reports the call', async t => {
  const { config, dir, stdio, configure, calls } = await layout(t);
  await configure(everything(stdio));
  await mkdir(join(dir, 'sandbox'));
  // Stands in for a crashed guest: makes one call and exits.
  await writeFile(join(dir, 'sandbox', 'run.mjs'), `
import { readSync, writeSync } from 'node:fs';
const buffer = Buffer.alloc(65536);
readSync(0, buffer);
writeSync(1, JSON.stringify({ type: 'call', name: 'books/edit', args: { query: 'x' }, json: false }) + '\\n');
readSync(0, buffer);
process.exit(3);
`);
  const c = await client(t, config, { fixtureRoot: dir });
  const tools = await declare(c, 'books/edit');
  assert.match(await c.fails('execute', { tools, code: 'return 1;' }), /JS worker exited before returning a result.*Tools already called: books\/edit x1\./);
  assert.equal((await calls()).length, 1);
});

test('operator limits raise the call budget', async t => {
  const { config, stdio, policy, calls } = await layout(t);
  await policy({ calls: 40 }, everything(stdio));
  const c = await client(t, config);
  const tools = await declare(c, 'books/lookup');
  assert.equal(await c.read('execute', { tools, code: `for (let i = 0; i < 40; i++) call('books/lookup', {query: 'x'}); return 40;` }), 40);
  assert.equal((await calls()).length, 40);
});

test('results larger than the old 256 KiB bridge, in non-ASCII text, reach the script', async t => {
  const { config, stdio, configure } = await layout(t);
  await configure(everything(stdio));
  const c = await client(t, config);
  const tools = await declare(c, 'books/lookup');
  assert.equal(await c.read('execute', { tools, code: `return call('books/lookup', {query: 'big:400'}).text.length;` }), 400 * 512);
});

test('connections are reused, expire when idle and close with the gateway', async t => {
  const { config, stdio, policy } = await layout(t);
  await policy({ connectionIdleSeconds: 1 }, everything(stdio));
  const c = await client(t, config);
  const tools = await declare(c, 'books/lookup');
  const pid = async () => Number((await c.read('execute', { tools, code: invoke('lookup', 'pid') })).text);

  const first = await pid();
  assert.equal(await pid(), first);
  await until(() => !alive(first), 'the idle upstream was not closed');
  const second = await pid();
  assert.notEqual(second, first);

  c.child.stdin.end();
  await until(() => !alive(second) && c.child.exitCode !== null, 'the upstream outlived the gateway');
});

test('search lists healthy upstreams while another is slow or down', async t => {
  const { config, state, stdio, configure } = await layout(t);
  const slow = { name: 'slow', command: process.execPath, args: [upstream, 'stdio', state, '6500'], allow: ['lookup'] };
  const down = { name: 'down', command: process.execPath, args: ['-e', 'process.exit(1)'], allow: ['*'] };
  await configure({ ...stdio, allow: ['lookup'] }, slow, down);
  const c = await client(t, config);

  const first = await c.read('search', { limit: 10 });
  assert.deepEqual(first.tools.map(tool => tool.id), ['books/lookup']);
  assert(first.warnings.some(warning => /'slow': catalog deadline exceeded/.test(warning)), first.warnings.join());
  assert(first.warnings.some(warning => /'down': catalog unavailable/.test(warning)), first.warnings.join());
  // The slow server kept starting in the background instead of being restarted.
  const second = await c.read('search', { limit: 10 });
  assert.deepEqual(second.tools.map(tool => tool.id), ['books/lookup', 'slow/lookup']);
});

test('server instructions name the upstreams and survive an unreadable policy', async t => {
  const { config, stdio, configure } = await layout(t);
  await configure(
    { ...stdio, description: 'catalogue records' },
    { name: 'remote', url: 'http://127.0.0.1:1/mcp', headersFromEnv: { 'X-Key': 'SECRET_VARIABLE' }, allow: ['lookup'] });
  const { instructions } = (await client(t, config)).initialized;
  assert.match(instructions, /only through FunMCP search and execute.*: books \(catalogue records\); remote\./);
  assert.doesNotMatch(instructions, /127\.0\.0\.1|SECRET_VARIABLE|details|upstream\.mjs/);

  await writeFile(config, '{ not json');
  const broken = await client(t, config);
  assert.match(broken.initialized.instructions, /policy could not be loaded/);
  await broken.rejects('search', {}, /Invalid upstream configuration/);
  assert.equal(await broken.read('execute', { code: 'return 1;' }), 1);
});
