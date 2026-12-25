import { readSync, writeSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { getQuickJS } from 'quickjs-emscripten';

const MIN_LINE_BYTES = 512 * 1024;
const MIN_HEAP_BYTES = 16 * 1024 * 1024;
const MAX_ARGS_BYTES = 16 * 1024;
const MAX_RESULT_BYTES = 16 * 1024;
const MAX_ERROR_BYTES = 1024;
const MAX_NAME_BYTES = 1024;
const CPU_LIMIT_MICROSECONDS = 2_000_000;
const input = Buffer.allocUnsafe(8192);
const utf8 = new TextDecoder('utf-8', { fatal: true });
let line = Buffer.allocUnsafe(64 * 1024);
let lineLimit = MIN_LINE_BYTES;
let buffered = 0;
let offset = 0;

function readLine() {
  let length = 0;
  for (;;) {
    if (offset === buffered) {
      buffered = readSync(0, input, 0, input.length, null);
      offset = 0;
      if (buffered === 0) throw new Error('Unexpected end of input');
    }
    const newline = input.indexOf(10, offset);
    const end = newline < 0 || newline >= buffered ? buffered : newline;
    const count = end - offset;
    if (length + count > lineLimit) throw new Error('Protocol line exceeds the limit');
    if (length + count > line.length) {
      const grown = Buffer.allocUnsafe(Math.min(lineLimit, Math.max(line.length * 2, length + count)));
      line.copy(grown, 0, 0, length);
      line = grown;
    }
    input.copy(line, length, offset, end);
    length += count;
    offset = end + (newline === end ? 1 : 0);
    if (newline === end) return utf8.decode(line.subarray(0, length));
  }
}

function receive() {
  const value = JSON.parse(readLine());
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid protocol message');
  return value;
}

function send(message) {
  const bytes = Buffer.from(`${JSON.stringify(message)}\n`, 'utf8');
  let written = 0;
  while (written < bytes.length) written += writeSync(1, bytes, written, bytes.length - written);
}

function boundedError(error) {
  const text = error instanceof Error ? error.message : String(error);
  let result = '';
  for (const character of text) {
    const next = result + character;
    if (Buffer.byteLength(JSON.stringify(next), 'utf8') > MAX_ERROR_BYTES) break;
    result = next;
  }
  return result || 'Script failed';
}

function guestError(vm, error) {
  try {
    if (vm.typeof(error) === 'string') return vm.getString(error);
    const message = vm.getProp(error, 'message');
    try {
      if (vm.typeof(message) === 'string') return vm.getString(message);
    } finally {
      message.dispose();
    }
  } catch {
    // An interrupted or exhausted VM may not be able to inspect its exception.
  }
  return 'Script failed';
}

async function run() {
  const request = receive();
  if (typeof request.code !== 'string') throw new Error('Expected a code string');
  const { wallMs, replyBytes } = request;
  if (!Number.isInteger(wallMs) || !Number.isInteger(replyBytes)) throw new Error('Expected execution limits');
  lineLimit = Math.max(MIN_LINE_BYTES, replyBytes + 16);

  const QuickJS = await getQuickJS();
  const runtime = QuickJS.newRuntime();
  let vm;
  const handles = [];
  const retain = (handle) => {
    handles.push(handle);
    return handle;
  };
  const start = performance.now();
  const cpuStart = process.cpuUsage();
  let expired = false;
  // Time spent waiting for the gateway is the gateway's deadline to enforce; a person may be deciding.
  let waited = 0;
  const overLimit = () => {
    const cpu = process.cpuUsage(cpuStart);
    return performance.now() - start - waited >= wallMs || cpu.user + cpu.system >= CPU_LIMIT_MICROSECONDS;
  };

  try {
    // One reply of the largest allowed size must fit as text and as parsed objects.
    runtime.setMemoryLimit(Math.max(MIN_HEAP_BYTES, replyBytes * 16));
    runtime.setMaxStackSize(512 * 1024);
    runtime.setInterruptHandler(() => {
      if (expired || overLimit()) expired = true;
      return expired;
    });
    vm = runtime.newContext();
    const checked = (result) => {
      if (result.error) {
        const message = guestError(vm, result.error);
        result.error.dispose();
        throw new Error(message);
      }
      return retain(result.value);
    };

    const hostCall = retain(vm.newFunction('hostCall', (nameHandle, argsHandle, modeHandle) => {
      if (expired || overLimit()) {
        expired = true;
        throw new Error('Script execution limit exceeded');
      }
      if (!nameHandle || !argsHandle || vm.typeof(nameHandle) !== 'string' || vm.typeof(argsHandle) !== 'string') throw new TypeError('Expected a tool name and JSON object');
      const name = vm.getString(nameHandle);
      const argsText = vm.getString(argsHandle);
      if (!/^[^\s/]+\/[^\s/]+$/u.test(name) || Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) throw new TypeError('Expected a server/tool name');
      if (Buffer.byteLength(argsText, 'utf8') > MAX_ARGS_BYTES) throw new RangeError('Tool arguments exceed 16 KiB');
      const args = JSON.parse(argsText);
      if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('Tool arguments must be a JSON object');
      send({ type: 'call', name, args, json: modeHandle !== undefined && vm.getString(modeHandle) === 'json' });
      const sent = performance.now();
      const response = receive();
      waited += performance.now() - sent;
      if (expired || overLimit()) {
        expired = true;
        throw new Error('Script execution limit exceeded');
      }
      if (response.ok === false && typeof response.error === 'string') throw new Error(boundedError(response.error));
      if (response.ok !== true || !Object.hasOwn(response, 'value')) throw new Error('Invalid upstream response');
      return vm.newString(JSON.stringify(response.value));
    }));

    const callFactory = checked(vm.evalCode(`(hostCall, mode) => {
      const stringify = JSON.stringify;
      const parse = JSON.parse;
      return function call(name, args = {}) {
        if (typeof name !== 'string' || typeof args !== 'object' || args === null || Array.isArray(args)) throw new TypeError('Expected a server/tool name and JSON object');
        return parse(hostCall(name, stringify(args), mode));
      };
    }`, 'worker-bootstrap.js', { type: 'global' }));
    const call = checked(vm.callFunction(callFactory, vm.undefined, hostCall, retain(vm.newString('text'))));
    const callJson = checked(vm.callFunction(callFactory, vm.undefined, hostCall, retain(vm.newString('json'))));
    const stringify = checked(vm.evalCode('((stringify) => (value) => stringify(value))(JSON.stringify)', 'worker-serialize.js', { type: 'global' }));
    const asyncConstructor = checked(vm.evalCode('(async function () {}).constructor', 'worker-constructor.js', { type: 'global' }));
    const parameter = retain(vm.newString('call'));
    const jsonParameter = retain(vm.newString('callJson'));
    const body = retain(vm.newString(`"use strict";\n${request.code}`));
    const script = checked(vm.callFunction(asyncConstructor, vm.undefined, parameter, jsonParameter, body));
    const promise = checked(vm.callFunction(script, vm.undefined, call, callJson));

    let state = vm.getPromiseState(promise);
    while (state.type === 'pending') {
      if (expired || overLimit()) {
        expired = true;
        throw new Error('Script execution limit exceeded');
      }
      if (!runtime.hasPendingJob()) throw new Error('Script promise remained pending without runnable work');
      const jobs = runtime.executePendingJobs(1);
      if (jobs.error) {
        const message = guestError(vm, jobs.error);
        jobs.error.dispose();
        throw new Error(message);
      }
      state = vm.getPromiseState(promise);
    }
    if (state.type === 'fulfilled' && state.value !== promise) retain(state.value);
    if (state.type === 'rejected') retain(state.error);
    if (expired || overLimit()) throw new Error('Script execution limit exceeded');
    if (state.type === 'rejected') {
      const message = guestError(vm, state.error);
      throw new Error(message);
    }
    const value = state.value;
    const serialized = checked(vm.callFunction(stringify, vm.undefined, value));
    if (vm.typeof(serialized) !== 'string') throw new TypeError('Script result is not JSON-serializable');
    const text = vm.getString(serialized);
    if (Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES) throw new RangeError('Script result exceeds 16 KiB');
    send({ type: 'result', value: JSON.parse(text) });
  } finally {
    for (let i = handles.length - 1; i >= 0; i--) handles[i].dispose();
    if (vm) vm.dispose();
    runtime.dispose();
  }
}

try {
  await run();
} catch (error) {
  send({ type: 'error', error: boundedError(error) });
}
