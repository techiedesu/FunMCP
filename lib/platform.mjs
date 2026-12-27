// Finds the gateway binary for this machine and the JavaScript runtime that runs its sandbox.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

export const packageRoot = resolve(import.meta.dirname, '..');
export const { version } = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
export const launcher = join(packageRoot, 'bin', 'funmcp.mjs');

/** Settings, reviewed tools and the activity log. The gateway is told, so that both always mean the same place. */
export const home = () => process.env.FUNMCP_HOME ? resolve(process.env.FUNMCP_HOME) : join(homedir(), '.funmcp');

let session = false;
/** Says that this runs inside an agent, where a person types /funmcp instead of a shell command. */
export const insideSession = () => { session = true; };
export const isInsideSession = () => session || underOmp();

const underOmp = () => Boolean(process.versions.bun) && basename(process.execPath).toLowerCase().startsWith('omp');

export function gateway() {
  if (process.env.FUNMCP_GATEWAY) return command(process.env.FUNMCP_GATEWAY);
  // The release carries one self-contained gateway per platform.
  const bundled = join(packageRoot, 'gateway', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'funmcp-gateway.exe' : 'funmcp-gateway');
  if (existsSync(bundled)) {
    // An archive made on Windows loses the executable bit.
    if (process.platform !== 'win32' && !(statSync(bundled).mode & 0o100)) chmodSync(bundled, 0o755);
    return command(bundled);
  }
  const checkout = join(packageRoot, 'src/FunMCP/bin/Release/net11.0/publish/FunMCP.dll');
  if (existsSync(checkout)) return command(checkout);
  throw new Error(`FunMCP has no build for ${process.platform}-${process.arch}. Releases cover Windows x64, Linux x64 and Apple silicon; elsewhere build it from source.`);
}

const command = path => path.endsWith('.dll') ? { command: 'dotnet', args: [path] } : { command: path, args: [] };

/** What a person types to run a command of this installation; the gateway and the messages name it. */
export const typed = (name, script = launcher) => isInsideSession() ? `/funmcp ${name}` : `node "${script}" ${name}`;

/** npx keeps what a URL installs in a cache and fetches it again each time: not a place a client can start from. */
export const fromNpx = () => launcher.includes(`${sep}_npx${sep}`);

/** Environment the gateway needs to find its sandbox and run it without a separate node under oh-my-pi. */
export function runtimeEnv(env = process.env) {
  return {
    ...env,
    FUNMCP_ROOT: env.FUNMCP_ROOT ?? packageRoot,
    FUNMCP_HOME: env.FUNMCP_HOME ?? home(),
    FUNMCP_JS: process.execPath,
    FUNMCP_CLI: isInsideSession() ? 'slash' : `node "${launcher}"`,
    ...(process.versions.bun && { BUN_BE_BUN: '1' }),
  };
}

/** How a client should start FunMCP so that it keeps working after this command exits. */
export function registration(env, script = launcher) {
  if (underOmp()) return { command: process.execPath, args: [script], env: { ...env, BUN_BE_BUN: '1' } };
  return { command: process.execPath, args: [script], env };
}

/** Runs the gateway on this process's standard streams and ends with its exit code. */
export function serve(args = []) {
  const { command: file, args: first } = gateway();
  const child = spawn(file, [...first, ...args], { stdio: 'inherit', env: runtimeEnv(), windowsHide: true });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  child.on('error', error => { console.error(`FunMCP cannot start its gateway: ${error.message}`); process.exit(1); });
  child.on('exit', code => process.exit(code ?? 1));
}

/** The gateway's read-only report of what the upstreams of one policy offer. */
export async function inspect(policyPath, env) {
  const { command: file, args } = gateway();
  const child = spawn(file, [...args, 'inspect'], { env: runtimeEnv({ ...env, FUNMCP_CONFIG: policyPath }), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  let errors = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-4000); });
  const code = await new Promise((done, reject) => {
    child.on('error', reject);
    child.on('close', done);
  });
  if (code !== 0) throw new Error(`FunMCP could not read the settings: ${errors.trim() || `exit ${code}`}`);
  return JSON.parse(out).servers;
}
