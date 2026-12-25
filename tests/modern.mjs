// A minimal MCP 2026-07-28 client: no handshake, every request carries its own metadata.
import { createInterface } from 'node:readline';
import { gatewayCommand, gatewayEnv, start } from './harness.mjs';

export async function connectModern(t, config) {
  const { child, stderr } = start(t, ...gatewayCommand, gatewayEnv(config));
  const pending = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on('line', line => {
    const reply = JSON.parse(line);
    pending.get(reply.id)?.(reply);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => reject(new Error(`${method} timed out: ${stderr()}`)), 18_000);
    pending.set(key, reply => {
      clearTimeout(timer);
      if (reply.error) reject(new Error(`${JSON.stringify(reply.error)}\n${stderr()}`));
      else resolve(reply.result);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: key, method, params })}\n`);
  });
  return { request };
}
