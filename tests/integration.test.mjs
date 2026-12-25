import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { client, connect, layout, revisions, root, start, upstream } from './harness.mjs';

test('discover schemas, filter and compose actual MCP calls across transports', async t => {
  const { config, state, stdio, configure } = await layout(t);
  const { lines } = start(t, process.execPath, [upstream, 'http', state]);
  const [port] = await once(lines, 'line');
  await configure(stdio, { name: 'remote', url: `http://127.0.0.1:${port}/mcp`, headersFromEnv: { 'X-FunMCP-Fixture': 'FUNMCP_FIXTURE_TOKEN' }, allow: ['lookup'] });
  const c = await client(t, config);
  assert.deepEqual((await c.request('tools/list', {})).tools.map(tool => tool.name).sort(), ['execute', 'search']);
  await c.rejects('search', { limit: 0 }, /limit 1–10/);
  await c.rejects('search', { limit: 11 }, /limit 1–10/);
  await c.rejects('search', { offset: -1 }, /non-negative offset/);
  assert.equal((await c.read('search', { format: 'summary', limit: 10 })).total, 5);

  const compact = await c.read('search', { query: 'Find', limit: 1 });
  assert.deepEqual(compact.tools[0].args, ['query:string!', 'source:?']);
  assert.equal(compact.tools[0].description, undefined);
  assert.equal(compact.schemas, undefined);
  const first = await c.read('search', { query: 'Find', limit: 1, format: 'schema' });
  assert.equal(first.total, 3);
  assert.equal(first.nextOffset, 1);
  assert.equal(first.tools[0].id, 'books/details');
  assert.equal(first.schemas[0].inputSchema.properties.query.type, 'string');
  assert.equal(first.schemas[0].outputSchema.properties.version.const, 1);
  assert.deepEqual(first.warnings, []);
  assert.equal((await c.read('search', { query: 'Find', limit: 1, format: 'schema', ifRevision: first.revision })).unchanged, true);
  assert.equal((await c.read('search', { query: 'Find', limit: 1, offset: first.nextOffset, ifRevision: compact.revision })).tools[0].id, 'books/lookup');

  const page = await c.read('search', { query: 'Find' });
  const result = await c.read('execute', {
    tools: revisions(page),
    code: `const a = await call('remote/lookup', {query: 'na\\u00efve \\u4e66'}); const b = call('books/details', {query: a.text}); return {text: b.text, v: a.version + b.version};`,
  });
  assert.deepEqual(result, { text: 'details:lookup:na\u00efve \u4e66', v: 2 });
  await c.rejects('execute', { tools: revisions(page), code: `return call('books/unlisted', {query: 'x'});` }, /not declared/);
  const summary = await c.read('search', { format: 'summary' });
  assert(!summary.tools.some(tool => tool.id.endsWith('/unlisted')));
});

test('gate revisions by connection, live schema and operator policy', async t => {
  const { config, stdio, setVersion, configure } = await layout(t);
  const a = await client(t, config);
  const b = await client(t, config);
  const page = await a.read('search', { query: 'books/lookup', format: 'schema' });
  const execute = { tools: revisions(page), code: `return call('books/lookup', {query: 'x'});` };
  await b.rejects('execute', execute, /CATALOG_CHANGED/);
  await setVersion(2);
  await a.rejects('execute', execute, /CATALOG_CHANGED/);
  const fresh = await a.read('search', { query: 'books/lookup', format: 'schema', ifRevision: page.revision });
  assert.notEqual(fresh.revision, page.revision);
  assert.equal(fresh.schemas[0].outputSchema.properties.version.const, 2);
  assert.equal((await a.read('execute', { ...execute, tools: revisions(fresh) })).version, 2);

  const notice = await a.read('search', { query: 'books/notice' });
  await a.rejects('execute', { tools: revisions(notice), code: `return call('books/notice', {query: 'x'});` }, /CATALOG_CHANGED: an upstream announced/);
  await configure({ ...stdio, allow: ['details'] });
  assert.equal((await a.read('search', { query: 'books/lookup' })).total, 0);
  await a.rejects('execute', { ...execute, tools: revisions(fresh) }, /'books\/lookup' was not called: the policy blocks it/);
  await configure({ ...stdio, name: 'added', allow: ['lookup'] });
  assert.equal((await a.read('search', { query: 'added/lookup' })).tools[0].id, 'added/lookup');
});

test('isolate worker globals and bound scripts and output', async t => {
  const { config } = await layout(t);
  const c = await client(t, config);
  const initial = await c.read('execute', { code: `globalThis.local = 'value'; return [typeof process, typeof require, typeof fetch, typeof local];` });
  assert.deepEqual(initial, ['undefined', 'undefined', 'undefined', 'string']);
  assert.equal(await c.read('execute', { code: `return typeof local;` }), 'undefined');
  await c.rejects('execute', { code: `return 'x'.repeat(17_000);` }, /result exceeds/);
  await c.rejects('execute', { code: `return 'x'.repeat(4096);` }, /exceeds maxBytes \(4096\)/);
  await c.rejects('execute', { maxBytes: 255, code: `return 0;` }, /maxBytes 256–16384/);
  await c.rejects('execute', { maxBytes: 16385, code: `return 0;` }, /maxBytes 256–16384/);
  assert.equal(await c.read('execute', { maxBytes: 256, code: `return '\\u00e9'.repeat(127);` }), '\u00e9'.repeat(127));
  await c.rejects('execute', { maxBytes: 256, code: `return '\\u00e9'.repeat(128);` }, /exceeds maxBytes \(256\)/);
  await c.rejects('execute', { code: `return new Promise(() => {});` }, /pending/);
  await c.rejects('execute', { code: `while (true) {}` }, /execution limit|deadline/);
  const page = await c.read('search', { query: 'books/lookup' });
  await c.rejects('execute', { tools: revisions(page), code: `for(let i = 0; i < 33; i++) call('books/lookup', {query: 'x'}); return 'done';` }, /32-call budget; 'books\/lookup' was not called\. Tools already called: books\/lookup x32/);
  assert.equal(await c.read('execute', { code: `return 42;` }), 42);
});

test('generated TypeScript and Python bindings invoke the exact tool id', async t => {
  const { config, dir, state } = await layout(t);
  const c = await client(t, config);
  const ts = await c.read('search', { query: 'books/lookup', format: 'typescript' });
  assert.match(ts.bindings, /"query": string/);
  const modulePath = join(dir, 'generated.mjs');
  await writeFile(modulePath, stripTypeScriptTypes(ts.bindings, { mode: 'transform' }));
  const { createTools } = await import(pathToFileURL(modulePath));
  const { createCall } = await import(pathToFileURL(join(root, 'clients/typescript/funmcp-client.ts')));
  const direct = await connect(t, process.execPath, [upstream, 'stdio', state]);
  const api = createTools(createCall(new Map([['books', { callTool: params => direct.request('tools/call', params) }]])));
  assert.deepEqual(await api['books/lookup']({ query: 'book' }), { text: 'lookup:book', version: 1 });

  const py = await c.read('search', { query: 'books/lookup', format: 'python' });
  const probe = `${py.bindings}
import asyncio, json, subprocess, sys
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
from funmcp_client import create_call
with subprocess.Popen([sys.argv[2], sys.argv[3], 'stdio', sys.argv[4]], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8') as server:
    def request(method, params, id=None):
        frame = dict(jsonrpc='2.0', method=method, params=params)
        if id is not None: frame['id'] = id
        server.stdin.write(json.dumps(frame) + '\\n')
        server.stdin.flush()
        if id is not None: return json.loads(server.stdout.readline())['result']
    request('initialize', dict(protocolVersion='2025-11-25', capabilities={}, clientInfo=dict(name='python-proxy', version='1')), 1)
    request('notifications/initialized', {})
    class Session:
        async def call_tool(self, name, arguments):
            result = request('tools/call', dict(name=name, arguments=arguments), 2)
            return SimpleNamespace(isError=result.get('isError'), structuredContent=result.get('structuredContent'), model_fields_set=set(result), content=result['content'])
    api = Bindings(create_call({'books': Session()}))
    assert asyncio.run(api.execute('books/lookup', {'query':'book'})) == {'text':'lookup:book','version':1}
    server.stdin.close()
`;
  const python = spawnSync(process.env.PYTHON || 'python', ['-', join(root, 'clients/python'), process.execPath, upstream, state], { input: probe, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, timeout: process.env.CI ? 60_000 : 8000 });
  assert.equal(python.status, 0, python.stderr || String(python.error));
});

test('compile and use the F# proxy with a direct MCP session', async t => {
  const { config, dir, state } = await layout(t);
  const c = await client(t, config);
  const generated = await c.read('search', { query: 'books/lookup', format: 'fsharp' });
  const xml = text => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  await Promise.all([
    writeFile(join(dir, 'Generated.fs'), generated.bindings),
    writeFile(join(dir, 'Proxy.fsproj'), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework><OutputType>Exe</OutputType></PropertyGroup><ItemGroup><Compile Include="Generated.fs"/><Compile Include="Program.fs"/><ProjectReference Include="${xml(join(root, 'src/FunMCP.Client/FunMCP.Client.fsproj'))}" /></ItemGroup></Project>`),
    writeFile(join(dir, 'Program.fs'), `
open System.Threading
open ModelContextProtocol.Client
open TDesu.FunMCP.Client
open TDesu.FunMCP.Generated.Tools

let run = task {
    let options = StdioClientTransportOptions(Command = ${JSON.stringify(process.execPath)}, Arguments = [| ${JSON.stringify(upstream)}; "stdio"; ${JSON.stringify(state)} |])
    use! session = McpClient.CreateAsync(StdioClientTransport(options))
    let client = ToolClient [ "books", session ]
    let! result = Tool_books_u002F_lookup client { Field_query = "book"; Field_source = None } CancellationToken.None
    printfn "%s:%d" result.Field_text result.Field_version
}
run.GetAwaiter().GetResult()
`),
  ]);
  const dotnet = spawnSync('dotnet', ['run', '--project', join(dir, 'Proxy.fsproj'), '-c', 'Release'], { cwd: root, encoding: 'utf8', timeout: process.env.CI ? 120_000 : 30_000 });
  assert.equal(dotnet.status, 0, `${dotnet.stdout}\n${dotnet.stderr}\n${dotnet.error ?? ''}`);
  assert.match(dotnet.stdout, /lookup:book:1/);
});

test('export OpenAPI components with relocated JSON Schema references', async t => {
  const { config } = await layout(t);
  const c = await client(t, config);
  const { openapi } = await c.read('search', { query: 'books/lookup', format: 'openapi' });
  assert.equal(openapi.openapi, '3.1.0');
  assert.equal(openapi.paths, undefined);
  const schema = openapi.components.schemas['books.lookup.Input'];
  assert.equal(openapi['x-mcp-tools']['books/lookup'].input, '#/components/schemas/books.lookup.Input');
  assert.equal(schema.properties.source.$ref, '#/components/schemas/books.lookup.Input/$defs/Source');
  assert.equal(schema.$defs.Source.type, 'string');
  assert.equal(openapi.components.schemas['books.lookup.Output'].properties.version.const, 1);
});

test('callJson parses only one JSON text block and preserves structured results', async t => {
  const { config } = await layout(t);
  const c = await client(t, config);
  const tools = revisions(await c.read('search', { query: 'books/lookup' }));
  const code = (query, helper = 'callJson') => `return ${helper}('books/lookup', {query: '${query}'});`;
  assert.deepEqual(await c.read('execute', { tools, code: code('json-text') }), { items: [1, 2] });
  assert.deepEqual(await c.read('execute', { tools, code: code('json-text', 'call') }), ['{\n  "items": [1, 2]\n}']);
  assert.deepEqual(await c.read('execute', { tools, code: code('book') }), { text: 'lookup:book', version: 1 });
  await c.rejects('execute', { tools, code: code('plain-text') }, /not valid JSON/);
  await c.rejects('execute', { tools, code: code('mixed') }, /single JSON text block/);
});

test('Python composes authorized MCP calls without host filesystem or network access', async t => {
  const { config } = await layout(t);
  const c = await client(t, config);
  const tools = revisions(await c.read('search', { query: 'books/', format: 'compact' }));
  const listener = createServer(socket => socket.end());
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const port = listener.address().port;
  const result = await c.read('execute', { language: 'python', tools, code: `
try:
    import socket
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as connection:
        connection.settimeout(1)
        connection.connect(("127.0.0.1", ${port}))
        reached_host = True
except (ImportError, OSError):
    reached_host = False
import os
a = call_json("books/lookup", {"query": "book"})
b = call("books/details", {"query": a["text"]})
def allowed(path, mode):
    try:
        with open(path, mode):
            return True
    except OSError:
        return False
return {
    "text": b["text"],
    "workspace": allowed("package.json", "rb"),
    "stdlib_write": allowed("/runtime/lib/python3.15/json/__init__.py", "ab"),
    "host_config": "FUNMCP_CONFIG" in os.environ,
    "network": reached_host,
}` });
  assert.deepEqual(result, { text: 'details:lookup:book', workspace: false, stdlib_write: false, host_config: false, network: false });
  await c.rejects('execute', { language: 'python', code: 'return call("books/lookup", {"query":"book"})' }, /not declared/);
  await c.rejects('execute', { language: 'python', code: 'while True:\n    pass' }, /fuel budget|deadline/);
});

test('Python worker frames cannot exceed the host argument and error budgets', async t => {
  const { config } = await layout(t);
  const c = await client(t, config);
  const tools = revisions(await c.read('search', { query: 'books/lookup' }));
  const code = `
import json
import sys
print(json.dumps({"type":"call","name":"books/lookup","args":{"query":"x" * 17000},"json":False}), file=sys.__stdout__, flush=True)
return json.loads(sys.stdin.readline())["error"]`;
  assert.match(await c.read('execute', { language: 'python', tools, code }), /arguments exceed 16 KiB/);
  await c.rejects('execute', { language: 'python', code: `
import json
import sys
print(json.dumps({"type":"error","error":"x" * 5000}), file=sys.__stdout__, flush=True)` }, /oversized diagnostic/);
});
