// Speaks MCP to the gateway for an agent whose own MCP support cannot ask a person (Pi has no elicitation).
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { gateway, runtimeEnv, version } from './platform.mjs';

const START_LIMIT = 20_000;

/**
 * Starts the gateway. `approve(message, signal)` answers a confirmation; without it the gateway is told that nobody
 * can be asked, and refuses the calls that need it.
 */
export async function connect(env, approve) {
  const { command, args } = gateway();
  const child = spawn(command, args, { env: runtimeEnv(env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const pending = new Map();
  const asking = new Map();
  let id = 0;
  let errors = '';
  let closed = false;
  let started = false;
  // One dialog at a time: parallel calls would otherwise put theirs over each other.
  let turn = Promise.resolve();

  const send = frame => { if (!closed) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`); };
  const settle = key => {
    const waiting = pending.get(key);
    pending.delete(key);
    waiting?.done();
    // A question whose call is over has nobody left to answer to.
    if (pending.size === 0) for (const question of asking.values()) question.abort();
    return waiting;
  };
  const end = reason => {
    if (closed) return;
    closed = true;
    for (const key of [...pending.keys()]) settle(key).reject(new Error(reason));
  };

  child.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-2000); });
  child.stdin.on('error', () => {});
  child.on('error', error => end(`FunMCP cannot start its gateway: ${error.message}`));
  // Its log explains a gateway that never started; later it is only a stack trace that would bury the warning.
  child.on('close', code => end(started
    ? `The FunMCP gateway stopped (${code}). If a script was running, its calls may have happened: read the current state before repeating anything.`
    : `The FunMCP gateway did not start (${code}): ${errors.trim() || 'it gave no reason'}`));

  async function answer({ id: key, method, params }) {
    if (method === 'ping') return send({ id: key, result: {} });
    if (method !== 'elicitation/create' || !approve) return send({ id: key, error: { code: -32601, message: 'Not supported' } });
    const question = new AbortController();
    asking.set(key, question);
    const asked = turn.then(() => !question.signal.aborted && approve(params.message, question.signal));
    turn = asked.catch(() => {});
    let agreed = false;
    try { agreed = await asked; } catch { /* A dialog that failed is not a yes. */ }
    asking.delete(key);
    if (!question.signal.aborted) send({ id: key, result: agreed ? { action: 'accept', content: { answer: 'Send' } } : { action: 'decline' } });
  }

  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    if (frame.method === 'notifications/cancelled') asking.get(frame.params?.requestId)?.abort();
    else if (frame.method && frame.id !== undefined) void answer(frame);
    else if (frame.error) settle(frame.id)?.reject(new Error(frame.error.message));
    else if (frame.id !== undefined) settle(frame.id)?.resolve(frame.result);
  });

  function request(method, params, signal) {
    if (closed) return Promise.reject(new Error('The FunMCP gateway is not running. Nothing was sent.'));
    if (signal?.aborted) return Promise.reject(new Error('Cancelled. Nothing was sent.'));
    const key = ++id;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        send({ method: 'notifications/cancelled', params: { requestId: key } });
        // No reply follows a cancellation.
        settle(key)?.reject(new Error('Cancelled. Calls already sent may have happened: read the current state before repeating anything.'));
      };
      pending.set(key, { resolve, reject, done: () => signal?.removeEventListener('abort', cancel) });
      signal?.addEventListener('abort', cancel, { once: true });
      send({ id: key, method, params });
    });
  }

  /** End of input is the normal shutdown: the gateway closes its upstreams before exiting. */
  function close() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 5000);
    timer.unref();
    child.on('exit', () => clearTimeout(timer));
  }

  const slow = setTimeout(() => { end(`The FunMCP gateway did not start within ${START_LIMIT / 1000} seconds.`); child.kill(); }, START_LIMIT);
  try {
    const { instructions } = await request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: approve ? { elicitation: { form: {} } } : {},
      clientInfo: { name: 'funmcp-pi', version },
    });
    send({ method: 'notifications/initialized' });
    const { tools } = await request('tools/list', {});
    started = true;
    return { instructions, tools, call: (name, input, signal) => request('tools/call', { name, arguments: input }, signal), close, closed: () => closed };
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    clearTimeout(slow);
  }
}
