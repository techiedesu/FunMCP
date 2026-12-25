// Serves a built release the way GitHub does, so that the published commands can be tried before publishing:
// directly by URL, and as an HTTP proxy that answers for github.com (oh-my-pi passes only such URLs to bun).
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');

export async function release(directory) {
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const path = `/techiedesu/TDesu.FunMCP/releases/download/v${version}/funmcp.tgz`;
  const fetched = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname !== path) return response.writeHead(404).end();
    fetched.push(request.url);
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    createReadStream(join(directory, 'funmcp.tgz')).pipe(response);
  });
  // Dependencies come from the public registry over HTTPS, tunnelled through.
  server.on('connect', (request, socket, head) => {
    const [host, port] = request.url.split(':');
    const upstream = connect(Number(port), host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    for (const end of [upstream, socket]) end.on('error', () => { upstream.destroy(); socket.destroy(); });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const address = `http://127.0.0.1:${server.address().port}`;
  return {
    fetched,
    url: `${address}${path}`,
    githubUrl: `http://github.com${path}`,
    proxy: address,
    close: () => { server.closeAllConnections(); server.close(); },
  };
}
