// What a person can do to FunMCP's settings: set up, accept new tools, look, and undo. The interface is passed in,
// so the terminal, oh-my-pi and Pi share one implementation.
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { plain, serverChanges, sharedChanges } from './changes.mjs';
import { clientNames, detect, extension, GATEWAY, open, title } from './clients.mjs';
import { backup, readJson, readText, replaceFile } from './files.mjs';
import { install } from './install.mjs';
import { fromNpx, home, inspect, isInsideSession, launcher, registration, typed, version } from './platform.mjs';

export { home };

const files = () => {
  const root = home();
  return { policy: join(root, 'policy.json'), reviewed: join(root, 'policy.reviewed.json'), state: join(root, 'setup.json'), log: join(root, 'activity.log') };
};

const notSetUp = () => `FunMCP is not set up: run ${typed('setup')}.`;
const unfinished = () => `The last setup did not finish: run ${typed('undo')} first.`;
const pretty = value => `${JSON.stringify(value, null, 2)}\n`;
const hash = text => createHash('sha256').update(text).digest('hex');
const readState = async () => (await readJson(files().state))?.value ?? { history: [] };

const IRREVERSIBLE = /(^|[_.-])(delete|remove|destroy|drop|purge|revoke|reset|wipe|prune|truncate|uninstall|merge|transfer|force|kill|terminate|rollback|publish|deploy|execute|exec|eval|shell|terminal|sql|api|logout)([_.-]|$)/i;
const SENSITIVE = /token|secret|variable|member|(ssh|gpg|deploy)[_-]?key|permission|(^|[_.-])auth([_.-]|$)/i;

/**
 * The tools a person is asked about when they chose that. Names decide; destructiveHint counts only for servers
 * that do not put it on most of their writing tools, where it would mean nothing.
 */
export function irreversibleTools(tools) {
  const writing = tools.filter(tool => tool.readOnly !== true);
  const hints = writing.filter(tool => tool.destructive === true).length * 2 < writing.length;
  return writing
    .filter(tool => IRREVERSIBLE.test(tool.name) || SENSITIVE.test(tool.name) || (hints && tool.destructive === true))
    .map(tool => tool.name)
    .sort();
}

const loopback = host => host === 'localhost' || host === '127.0.0.1' || host === '[::1]';

// The gateway's own files and package name; a server merely stored under a "funmcp" directory is not one.
const GATEWAY_PART = /(^|[\\/])(FunMCP\.dll|funmcp\.mjs|funmcp-gateway(\.exe)?)$|^funmcp(@[\w.-]+)?$/i;

/** Why an entry cannot go behind FunMCP, or nothing. */
function unsupported(name, entry) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) return 'its name has characters FunMCP does not accept';
  if (entry.type === 'sse') return 'it uses the SSE transport';
  if (entry.auth || entry.oauth) return 'it signs in through the client';
  // Pi can keep tools from the model; behind FunMCP they would be offered again.
  if ([entry.exposure, ...Object.values(entry.toolExposure ?? {})].includes('hidden')) return 'it hides tools from the model';
  if (typeof entry.url === 'string') {
    let url;
    try { url = new URL(entry.url); } catch { return 'its address is not a URL'; }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url.hostname))) return 'it uses plain HTTP to another machine';
  } else if (typeof entry.command !== 'string') return 'it has neither a command nor a URL';
  if ([entry.command, ...(entry.args ?? [])].some(part => GATEWAY_PART.test(String(part)))) return 'it is a FunMCP gateway itself';
}

const variable = (...parts) => parts.join('_').toUpperCase().replaceAll(/[^A-Z0-9_]/g, '_');

/** A policy server for a client entry; values stay with the client, the policy only names variables. */
function convert(name, entry, env) {
  const carry = (values, prefix) => Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) => {
    const source = variable('FUNMCP', name, ...prefix, key);
    env[source] = String(value);
    return [key, source];
  }));
  if (typeof entry.url === 'string') {
    return { name, url: entry.url, ...(entry.headers && { headersFromEnv: carry(entry.headers, ['HEADER']) }), allow: ['*'] };
  }
  return {
    name,
    command: entry.command,
    ...(entry.args?.length && { args: entry.args }),
    // Direct servers start in a project; the gateway has none, so relative work starts at home.
    cwd: entry.cwd ?? homedir(),
    ...(entry.env && { envFromEnv: carry(entry.env, []) }),
    allow: ['*'],
  };
}

/** The gateway's environment as the client would build it, so that inspection sees what agents will see. */
function resolved(view, env) {
  const result = { ...process.env, FUNMCP_HOME: home() };
  for (const [name, value] of Object.entries(env)) {
    const actual = view.resolve(value);
    if (actual !== undefined) result[name] = actual;
  }
  return result;
}

/** The gateway keeps the accepted record beside the settings file it belongs to. */
const reviewedPath = policy => policy.replace(/(\.[^.\\/]*)?$/, '.reviewed.json');

/** What was accepted last; a damaged record accepts nothing, as the gateway reads it. */
async function readRecord(path) {
  try {
    const value = (await readJson(path))?.value;
    return { settings: value?.settings, servers: value?.servers ?? {} };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { settings: undefined, servers: {} };
  }
}

async function inspectText(text, record, env) {
  const directory = await mkdtemp(join(tmpdir(), 'funmcp-inspect-'));
  try {
    const path = join(directory, 'policy.json');
    await writeFile(path, text, { mode: 0o600 });
    await writeFile(reviewedPath(path), pretty(record), { mode: 0o600 });
    return await inspect(path, env);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const fingerprints = tools => Object.fromEntries(tools.map(tool => [tool.name, tool.fingerprint]));

const unsafeNote = (name, count) => `${name}: ${count} tools have names outside A-Z a-z 0-9 _ . - and are unavailable.`;

/** Prints what a person has not seen on these servers and returns the names that need their word. */
function unseen(ui, names, report, record, policy) {
  const found = [];
  let tools = 0;
  for (const name of names) {
    const pending = (report[name]?.tools ?? []).filter(tool => tool.level !== 'deny' && tool.review !== 'ok');
    const edited = report[name]?.settings !== 'ok';
    if (report[name]?.unsafe) ui.print(unsafeNote(name, report[name].unsafe));
    // Never accepted: every name, without the descriptions.
    if (!record.servers[name] && pending.length > 0) ui.print(`${name}: ${pending.length} tools never accepted: ${pending.map(tool => tool.name).join(', ')}`);
    // The description is the upstream's text: it must not move or hide anything on the screen.
    else for (const tool of pending) ui.print(`${name}/${tool.name} (${tool.review}): ${plain(tool.summary)}`);
    if (edited) {
      ui.print(`The settings of '${name}' are not the ones you accepted.`);
      const before = record.settings?.servers.find(server => server.name === name);
      for (const line of serverChanges(before, policy.servers.find(server => server.name === name))) ui.print(`  ${line}`);
    }
    tools += pending.length;
    if (edited || pending.length > 0) found.push(name);
  }
  if (found.length > 0) for (const line of sharedChanges(record.settings, policy)) ui.print(`  ${line}`);
  return { names: found, tools };
}

/** The accepted record after a person decided: servers they did not accept keep what they had. */
function recordFor(policy, before, declined, servers) {
  const previous = new Map((before.settings?.servers ?? []).map(server => [server.name, server]));
  const { servers: list, ...shared } = declined.size > 0 && before.settings ? before.settings : policy;
  return {
    settings: { ...shared, servers: policy.servers.map(server => declined.has(server.name) ? previous.get(server.name) : server).filter(Boolean) },
    servers,
  };
}

/** A rerun never drops what someone wrote by hand; answering "no" only takes back what setup itself added. */
function asks(written, suggested, wanted, wantedBefore) {
  if (written.includes('*')) return written;
  if (wanted) return [...new Set([...written, ...suggested])].sort();
  return wantedBefore ? written.filter(name => !suggested.includes(name)) : written;
}

const fromTerminal = kind => !extension(kind);
const refresh = kind => ({ omp: 'Restart oh-my-pi or run /mcp reload.', pi: 'Run /reload.' })[kind] ?? `Restart ${title(kind)}.`;
const needsExtension = kind => `${title(kind)} needs the FunMCP extension: run ${extension(kind)}, then /funmcp setup in a session.`;

async function chooseClient(ui, options) {
  if (options.client) {
    if (!fromTerminal(options.client) && !isInsideSession()) throw new Error(needsExtension(options.client));
    return options.client;
  }
  if (options.config) return 'omp';
  const found = detect().filter(fromTerminal);
  if (found.length === 0) {
    throw new Error(`No MCP configuration found (looked for ${clientNames.filter(fromTerminal).map(title).join(', ')}). Pass --client and --config. ${needsExtension('pi')}`);
  }
  return found.length === 1 ? found[0] : ui.pick('Which client should use FunMCP?', found.map(kind => ({ value: kind, label: title(kind) })));
}

export async function setup(ui, options = {}) {
  const kind = await chooseClient(ui, options);
  if (!kind) return ui.print('Nothing changed.');
  const view = await open(kind, options.config);
  const paths = files();
  const state = await readState();
  if (state.history.at(-1)?.pending) throw new Error(unfinished());
  const env = { ...view.config.mcpServers?.[GATEWAY]?.env };
  delete env.BUN_BE_BUN;
  // A registration written by hand may name its own policy: take it over, so that what it served stays served.
  const own = env.FUNMCP_CONFIG && resolved(view, env).FUNMCP_CONFIG;
  delete env.FUNMCP_CONFIG;
  const current = await readJson(own || paths.policy);
  if (own && !current) throw new Error(`The FunMCP registration names a missing settings file: ${own}. Nothing changed.`);
  if (own) ui.print(`Taking over the settings in ${own}; that file is left as it is.`);
  // Setup never writes enabled: false, so on a server behind FunMCP it is the owner switching it off since.
  const withdrawn = (current?.value.servers ?? [])
    .filter(server => view.entries[server.name]?.enabled === false && !options.expose?.includes(server.name))
    .map(server => server.name);
  for (const name of withdrawn) ui.print(`${name}: switched off in ${title(kind)} since the last setup, so it leaves FunMCP.`);
  const managed = (current?.value.servers ?? []).filter(server => !withdrawn.includes(server.name));

  // A server this setup switched off earlier is not one the owner switched off.
  const ours = new Set(state.history.filter(record => record.configPath === view.path).flatMap(record => record.switchedOff));
  const candidates = [];
  for (const [name, entry] of Object.entries(view.entries)) {
    if (name === GATEWAY || withdrawn.includes(name) || managed.some(server => server.name === name)) continue;
    const reason = view.isOff(name) && !ours.has(name) && !options.expose?.includes(name) ? `switched off in ${title(kind)}` : unsupported(name, entry);
    if (reason) ui.print(`${name}: left as it is, ${reason}.`);
    else candidates.push(name);
  }
  if (managed.length > 0) ui.print(`Already behind FunMCP: ${managed.map(server => server.name).join(', ')}.`);
  if (candidates.length === 0 && managed.length === 0) return ui.print(`No server in ${view.path} can go behind FunMCP. Nothing changed.`);

  const chosen = candidates.length === 0 ? [] : await ui.choose('Which servers should agents reach through FunMCP?', candidates);
  if (!chosen) return ui.print('Nothing changed.');
  const ask = await ui.confirm('Ask before deleting and other irreversible actions?', state.ask ?? true);
  if (ask === undefined) return ui.print('Nothing changed.');

  const added = chosen.map(name => convert(name, view.entries[name], env));
  const policy = { ...current?.value, servers: [...structuredClone(managed), ...added] };
  if (policy.servers.length === 0) return ui.print('No server chosen. Nothing changed.');
  ui.print('Asking each server for its tools...');
  const before = await readRecord(own ? reviewedPath(own) : paths.reviewed);
  const report = await inspectText(pretty(policy), before, resolved(view, env));

  // Only what this setup adds is accepted by running it; the rest needs its own word.
  const changed = unseen(ui, managed.map(server => server.name), report, before, policy);
  let declined = new Set();
  if (changed.names.length > 0) {
    const accepted = await ui.confirm(`Accept ${changed.tools} new or changed tools and the settings of ${changed.names.join(', ')}?`, false);
    if (accepted === undefined) return ui.print('Nothing changed.');
    if (!accepted) {
      declined = new Set(changed.names);
      ui.print(`${changed.names.join(', ')}: what you have not accepted stays blocked.`);
    }
  }

  const reviewed = { ...before.servers };
  const covered = [];
  for (const server of [...policy.servers]) {
    if (declined.has(server.name)) continue;
    const found = report[server.name];
    const fresh = chosen.includes(server.name);
    if (fresh && found?.unsafe) ui.print(unsafeNote(server.name, found.unsafe));
    if (!found?.tools?.length) {
      ui.print(`${server.name}: ${found?.error ?? 'offers no tools'}${fresh ? '; it stays as it is.' : '.'}`);
      if (fresh) policy.servers.splice(policy.servers.indexOf(server), 1);
      continue;
    }
    if (fresh) covered.push(server.name);
    reviewed[server.name] = fingerprints(found.tools);
    const asked = asks(server.ask ?? [], irreversibleTools(found.tools), ask, state.ask);
    if (asked.length > 0) server.ask = asked;
    else delete server.ask;
    const count = asked.includes('*') ? found.tools.length : asked.length;
    ui.print(`${server.name}: ${found.tools.length} tools${count ? `, ${count} ask first` : ''}.`);
  }
  if (policy.servers.length === 0) return ui.print('No server could be reached. Nothing changed.');

  const used = new Set(policy.servers.flatMap(server => Object.values({ ...server.envFromEnv, ...server.headersFromEnv })));
  for (const name of Object.keys(env)) if (name.startsWith('FUNMCP_') && name !== 'FUNMCP_HOME' && !used.has(name)) delete env[name];
  if (process.env.FUNMCP_HOME) env.FUNMCP_HOME = home();
  const script = fromNpx() ? join(await install(), 'bin', 'funmcp.mjs') : launcher;
  const entry = { type: 'stdio', ...registration(env, script) };
  const { next, removed, switchedOff, unblocked } = view.plan(entry, covered.filter(name => view.entries[name]));

  const policyText = pretty(policy);
  const reviewedText = pretty(recordFor(policy, before, declined, reviewed));
  if (policyText === current?.text && reviewedText === await readText(paths.reviewed) && JSON.stringify(next) === JSON.stringify(view.config)) {
    return ui.print('Already set up; nothing changed.');
  }
  if (await readText(own || paths.policy) !== current?.text) return ui.print('The settings file changed while you were deciding; nothing was changed. Run setup again.');
  const record = {
    at: new Date().toISOString(),
    written: hash(policyText),
    client: kind,
    configPath: view.path,
    previous: view.config.mcpServers?.[GATEWAY] ?? null,
    switchedOff,
    removed,
    unblocked,
    hadDisabled: view.config.disabledServers !== undefined,
    policyBackup: await backup(paths.policy) ?? null,
    reviewedBackup: await backup(paths.reviewed) ?? null,
  };
  // The way back is recorded before anything changes, so that undo works even after a crash.
  const save = history => replaceFile(paths.state, pretty({ ask, history }));
  await save([...state.history, { ...record, pending: true }]);
  try {
    options.checkpoint?.('record');
    await replaceFile(paths.policy, policyText);
    options.checkpoint?.('policy');
    await replaceFile(paths.reviewed, reviewedText);
    options.checkpoint?.('reviewed');
    record.backup = await view.write(next) ?? null;
    options.checkpoint?.('client');
  } catch (error) {
    await revert(record);
    await replaceFile(paths.state, pretty(state));
    throw error;
  }
  await save([...state.history, record]);

  ui.print(`Done. Agents in ${title(kind)} now reach ${policy.servers.map(server => server.name).join(', ')} through FunMCP.`);
  ui.print(`Listing tools does not prove that a server's sign-in works: try one read. ${refresh(kind)}`);
  ui.print(`Changed: ${view.path}${record.backup ? ` (copy: ${record.backup})` : ''} and ${paths.policy}. Undo with ${typed('undo', script)}.`);
}

/** Whether two paths name one file, through links, short names and, on Windows, letter case. */
function samePath(a, b) {
  const real = path => {
    try { return realpathSync.native(path); } catch { return resolve(path); }
  };
  return process.platform === 'win32' ? real(a).toLowerCase() === real(b).toLowerCase() : real(a) === real(b);
}

/** Which settings to act on: a file named by flag, the chosen client, the environment, or what is registered. */
async function locate(state, options) {
  const last = state.history.at(-1);
  const chosen = options.client || options.config;
  const named = options.policy ?? (chosen ? undefined : process.env.FUNMCP_CONFIG);
  const places = chosen ? [[options.client ?? 'omp', options.config]] : last ? [[last.client, last.configPath]] : detect().map(kind => [kind]);
  // A named file may be read by a registration in any client, not only the one last set up.
  if (named && !chosen && last) places.push(...detect().map(kind => [kind]));
  const views = [];
  for (const [kind, path] of places) views.push(await open(kind, path));
  if (named) {
    const path = resolve(named);
    // A registration reading this file knows the variables its servers need.
    for (const view of views) {
      for (const entry of Object.values(view.entries)) {
        const env = entry.env?.FUNMCP_CONFIG && resolved(view, entry.env);
        if (env && samePath(env.FUNMCP_CONFIG, path)) return { path, env };
      }
    }
    return { path, env: { ...process.env, FUNMCP_HOME: home() } };
  }
  for (const view of views) {
    const entry = view.config.mcpServers?.[GATEWAY];
    if (!entry) continue;
    const env = resolved(view, entry.env ?? {});
    return { path: env.FUNMCP_CONFIG || files().policy, env };
  }
  if (chosen) throw new Error(`No funmcp registration in ${views[0].path}.`);
  return { path: files().policy, env: { ...process.env, FUNMCP_HOME: home() } };
}

/** What the registration in a client's configuration gives the gateway, for an extension that starts it itself. */
export async function registered(kind) {
  const view = await open(kind);
  const entry = view.config.mcpServers?.[GATEWAY];
  const env = resolved(view, entry?.env ?? {});
  return { entry, env, policy: env.FUNMCP_CONFIG || files().policy, direct: Boolean(entry) && !view.isOff(GATEWAY) };
}

async function examine(options) {
  const state = await readState();
  if (state.history.at(-1)?.pending) return { unfinished: true };
  const { path, env } = await locate(state, options);
  const policy = await readJson(path);
  if (!policy) return { missing: samePath(path, files().policy) ? notSetUp() : `There is no settings file at ${path}.` };
  const paths = { policy: path, reviewed: reviewedPath(path) };
  const record = await readRecord(paths.reviewed);
  const report = await inspect(path, env);
  const held = policy.value.servers.some(server => report[server.name]?.settings !== 'ok');
  const unaccepted = !held ? undefined
    : record.settings ? `The settings file ${path} was changed since you last accepted it.`
    : `The settings in ${path} have not been accepted yet.`;
  return { paths, policy, state, record, report, unaccepted, env };
}

const unreachable = (name, error) => `${name}: not reachable, ${(error ?? 'no answer').replace(/\.$/, '')}.`;

export async function status(ui, options = {}) {
  const found = await examine(options);
  if (found.unfinished) return ui.print(unfinished());
  if (found.missing) return ui.print(found.missing);
  ui.print(`Settings: ${found.paths.policy}`);
  for (const server of found.policy.value.servers) {
    const { tools, error, settings, unsafe } = found.report[server.name] ?? {};
    if (unsafe) ui.print(unsafeNote(server.name, unsafe));
    if (settings !== 'ok') {
      ui.print(`${server.name}: blocked until you accept its settings.`);
      continue;
    }
    if (!tools) {
      ui.print(unreachable(server.name, error));
      continue;
    }
    const usable = tools.filter(tool => tool.level !== 'deny' && tool.review === 'ok');
    const asking = usable.filter(tool => tool.level === 'ask').length;
    const waiting = tools.filter(tool => tool.level !== 'deny' && tool.review !== 'ok').length;
    ui.print(`${server.name}: reachable, ${usable.length} tools usable${asking ? `, ${asking} ask first` : ''}${waiting ? `, ${waiting} new or changed tools are blocked until you accept them` : ''}.`);
  }
  if (found.unaccepted) ui.print(`${found.unaccepted} Look at the file, then run accept.`);
}

export async function accept(ui, options = {}) {
  const found = await examine(options);
  if (found.unfinished) return ui.print(unfinished());
  if (found.missing) return ui.print(found.missing);
  const { paths, policy, state, record, report, unaccepted, env } = found;
  ui.print(`Settings: ${paths.policy}`);
  const silent = policy.value.servers.map(server => server.name).filter(name => !report[name]?.tools);
  for (const name of silent) ui.print(`${unreachable(name, report[name]?.error)} Its tools cannot be looked at or accepted now.`);
  const again = silent.length > 0 ? ` Run accept again when ${silent.join(', ')} can be reached.` : '';
  const changed = unseen(ui, policy.value.servers.map(server => server.name), report, record, policy.value);
  if (changed.names.length === 0) return ui.print(again ? `Nothing else to accept.${again}` : 'Nothing to accept.');
  if (unaccepted) ui.print(unaccepted);
  if (!await ui.confirm(`Accept ${changed.tools} new or changed tools and the settings of ${changed.names.join(', ')}?`, false)) return ui.print('Nothing accepted.');
  if (await readText(paths.policy) !== policy.text) return ui.print('The settings file changed while you were deciding; nothing was accepted. Run accept again.');

  const next = structuredClone(policy.value);
  const servers = { ...record.servers };
  // A file is only edited for a preference that a setup still in effect recorded about it.
  const preferred = state.ask && state.history.length > 0 && samePath(paths.policy, files().policy);
  for (const server of next.servers) {
    const tools = report[server.name]?.tools;
    if (!tools) continue;
    if (preferred) {
      const added = irreversibleTools(tools).filter(name => tools.some(tool => tool.name === name && tool.review !== 'ok'));
      if (added.length > 0 && !server.ask?.includes('*')) server.ask = [...new Set([...(server.ask ?? []), ...added])].sort();
    }
    servers[server.name] = fingerprints(tools);
  }
  const text = JSON.stringify(next) === JSON.stringify(policy.value) ? policy.text : pretty(next);
  if (text !== policy.text) await replaceFile(paths.policy, text);
  await replaceFile(paths.reviewed, pretty({ settings: next, servers }));
  ui.print(`Accepted.${again}`);
  if (changed.tools === 0) return;

  // Some servers describe a tool differently each time they start: accepting that never lasts.
  const restarted = await inspect(paths.policy, env);
  for (const name of changed.names) {
    const unstable = (restarted[name]?.tools ?? []).filter(tool => tool.level !== 'deny' && tool.review === 'changed').map(tool => tool.name);
    if (unstable.length > 0) ui.print(`${name}: ${unstable.join(', ')} changed again when the server was started once more, so they stay blocked. Accepting again will not help if the server describes them differently at every start: update the server or report it to its author.`);
  }
}

/** Puts back what one recorded setup or upgrade changed; safe when it changed only part of it. */
async function revert(record) {
  const paths = files();
  const view = await open(record.client, record.configPath);
  const kept = await view.revert(record);
  // An upgrade only moved the registration: its settings are in the directory it installed.
  if (record.upgrade) return { kept };
  const restored = record.policyBackup && existsSync(record.policyBackup) ? await readText(record.policyBackup) : undefined;
  const now = await readText(paths.policy);
  // What someone wrote since is about to be replaced.
  const copy = now !== undefined && now !== restored && hash(now) !== record.written ? await backup(paths.policy) : undefined;
  for (const [path, previous] of [[paths.policy, record.policyBackup], [paths.reviewed, record.reviewedBackup]]) {
    if (previous && existsSync(previous)) await replaceFile(path, await readText(previous));
    else await rm(path, { force: true });
  }
  return { kept, copy };
}

export async function undo(ui) {
  const paths = files();
  const state = await readState();
  const record = state.history.at(-1);
  if (!record) return ui.print('Nothing to undo.');
  const names = [...record.switchedOff];
  const question = record.upgrade ? `Go back to the FunMCP registered before the upgrade of ${record.at}?`
    : `Undo the setup of ${record.at}${names.length ? ` and give ${names.join(', ')} back to ${title(record.client)}` : ''}?`;
  if (!await ui.confirm(question, true)) return ui.print('Nothing changed.');

  const { kept, copy } = await revert(record);
  for (const name of kept) {
    ui.print(`${name}: kept the entry you added since; the earlier one is in ${record.backup ? `the copy of ${record.configPath} beside it` : 'the undo record'}.`);
  }
  if (copy) ui.print(`Your settings as they were are kept in ${copy}`);
  await replaceFile(paths.state, pretty({ ...state, history: state.history.slice(0, -1) }));
  ui.print(`Undone. ${refresh(record.client)}`);
}

/**
 * Moves an existing registration, however it was made, to the running version: installed beside the old one, with
 * the same settings, and only after the person accepted what it will serve.
 */
export async function upgrade(ui, options = {}) {
  const state = await readState();
  if (state.history.at(-1)?.pending) throw new Error(unfinished());
  const views = [];
  for (const kind of options.client ? [options.client] : options.config ? ['omp'] : detect().filter(fromTerminal)) {
    const view = await open(kind, options.config);
    if (view.config.mcpServers?.[GATEWAY]) views.push(view);
  }
  if (views.length === 0) return ui.print('No funmcp registration to upgrade: run setup instead.');
  const view = views.length === 1 ? views[0] : await ui.pick('Which client should be upgraded?', views.map(value => ({ value, label: title(value.kind) })));
  if (!view) return ui.print('Nothing changed.');

  const previous = view.config.mcpServers[GATEWAY];
  const env = { ...previous.env };
  delete env.FUNMCP_ROOT;
  delete env.BUN_BE_BUN;
  const seen = resolved(view, env);
  const source = seen.FUNMCP_CONFIG || files().policy;
  const current = await readJson(source);
  if (!current) throw new Error(`The funmcp registration has no settings file to take over: ${source}. Nothing changed.`);
  ui.print(`Installing FunMCP ${version} beside the current one...`);
  const directory = await install();
  const script = join(directory, 'bin', 'funmcp.mjs');
  if (previous.args?.includes(script)) return ui.print(`Already on this version: ${directory}`);
  ui.print(`Installed in ${directory}. Settings are copied from ${source}, which stays as it is.`);

  const policy = structuredClone(current.value);
  // Relative places meant places beside the old file.
  for (const server of policy.servers) {
    if (server.cwd && !isAbsolute(server.cwd)) server.cwd = resolve(dirname(source), server.cwd);
    if (/[\\/]/.test(server.command ?? '') && !isAbsolute(server.command)) server.command = resolve(server.cwd ?? dirname(source), server.command);
  }
  const record = await readRecord(reviewedPath(source));
  ui.print('Asking each server for its tools...');
  const report = await inspectText(pretty(policy), record, seen);
  for (const server of policy.servers) {
    const error = report[server.name]?.error;
    if (error) ui.print(`${server.name}: not reachable, ${error.replace(/\.$/, '')}.`);
  }

  const suggested = policy.servers.flatMap(server => {
    const tools = report[server.name]?.tools ?? [];
    if (server.ask?.includes('*')) return [];
    const allowed = irreversibleTools(tools).filter(name => tools.some(tool => tool.name === name && tool.level === 'allow'));
    return allowed.length > 0 ? [{ server, names: allowed }] : [];
  });
  if (suggested.length > 0) {
    for (const { server, names } of suggested) for (const name of names) ui.print(`${server.name}/${name}`);
    const wanted = await ui.confirm(`Ask before these ${suggested.reduce((sum, item) => sum + item.names.length, 0)} deleting and other irreversible actions?`, true);
    if (wanted === undefined) return ui.print('Nothing changed; the old version still runs.');
    if (wanted) for (const { server, names } of suggested) server.ask = [...new Set([...(server.ask ?? []), ...names])].sort();
  }

  const changed = unseen(ui, policy.servers.map(server => server.name), report, record, policy);
  const accepted = await ui.confirm(`Accept these settings and ${changed.tools} tools, and switch ${title(view.kind)} to FunMCP ${version}?`, false);
  if (!accepted) return ui.print('Nothing changed; the old version still runs.');
  if (await readText(source) !== current.text) return ui.print('The settings file changed while you were deciding; nothing was changed. Run upgrade again.');

  const policyPath = join(directory, 'policy.json');
  const servers = { ...record.servers };
  for (const server of policy.servers) if (report[server.name]?.tools) servers[server.name] = fingerprints(report[server.name].tools);
  // Left by an earlier upgrade to this version, and perhaps edited since.
  const before = await readText(policyPath);
  if (before !== undefined && before !== pretty(policy)) ui.print(`Your edited settings are kept in ${await backup(policyPath)}`);
  await replaceFile(policyPath, pretty(policy));
  await replaceFile(reviewedPath(policyPath), pretty({ settings: policy, servers }));

  env.FUNMCP_CONFIG = policyPath;
  if (process.env.FUNMCP_HOME) env.FUNMCP_HOME = home();
  const next = structuredClone(view.config);
  next.mcpServers[GATEWAY] = { ...previous, ...registration(env, script) };
  const change = {
    at: new Date().toISOString(),
    upgrade: true,
    client: view.kind,
    configPath: view.path,
    previous,
    switchedOff: [],
    removed: {},
    unblocked: [],
    hadDisabled: view.config.disabledServers !== undefined,
  };
  const save = history => replaceFile(files().state, pretty({ ...state, history }));
  await save([...state.history, { ...change, pending: true }]);
  try {
    change.backup = await view.write(next) ?? null;
  } catch (error) {
    await save(state.history);
    throw error;
  }
  await save([...state.history, change]);
  ui.print(`Done. ${title(view.kind)} now starts FunMCP ${version} from ${directory}; the old registration is in ${change.backup}.`);
  ui.print(`${refresh(view.kind)} To go back: ${typed('undo', script)}`);
}

export async function log(ui, count = 30) {
  const { log: path } = files();
  const lines = `${await readText(`${path}.1`) ?? ''}${await readText(path) ?? ''}`.split('\n').filter(Boolean).slice(-count);
  if (lines.length === 0) return ui.print('No calls recorded yet.');
  for (const line of lines) {
    try {
      const { time, server, tool, level, outcome } = JSON.parse(line);
      ui.print(`${time}  ${server}/${tool}  ${level}  ${outcome}`);
    } catch {
      // A line cut by a crash says nothing.
    }
  }
}
