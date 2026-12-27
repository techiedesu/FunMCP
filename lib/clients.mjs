// Where each MCP client keeps its servers, how it switches one off, and how it fills in variables.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { backup, formatLike, readJson, readText, replaceFile } from './files.mjs';

export const GATEWAY = 'funmcp';

/** What a `!command` value prints, or nothing when it fails. */
function output(command) {
  const result = spawnSync(command, { shell: true, encoding: 'utf8', timeout: 10_000, windowsHide: true });
  return result.status === 0 ? result.stdout.trim() || undefined : undefined;
}

const expand = (value, pattern) => value.replace(pattern, (_, name, fallback) => process.env[name] ?? fallback ?? '');

const kinds = {
  omp: {
    title: 'oh-my-pi',
    path: () => join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.omp', 'agent'), 'mcp.json'),
    // oh-my-pi also reads .mcp.json beside mcp.json; mcp.json wins for a name defined in both.
    sibling: path => join(dirname(path), '.mcp.json'),
    isOff: (config, name, entry) =>
      (config.disabledServers ?? []).includes(name) || (entry.enabled === false && !(config.enabledServers ?? []).includes(name)),
    // !command, environment variable name, or literal.
    resolve(value) {
      return value.startsWith('!') ? output(value.slice(1)) : process.env[value] || value;
    },
    // A denylist entry hides the server whatever file defines it; the entry itself stays.
    switchOff(config, names) {
      config.disabledServers = [...(config.disabledServers ?? []).filter(name => name !== GATEWAY), ...names];
      return {};
    },
    switchOn(config, record) {
      const names = (config.disabledServers ?? []).filter(name => !record.switchedOff.includes(name));
      const disabled = [...names, ...record.unblocked.filter(name => !names.includes(name))];
      if (disabled.length > 0 || record.hadDisabled) config.disabledServers = disabled;
      else delete config.disabledServers;
    },
  },
  claude: {
    title: 'Claude Code',
    path: () => join(homedir(), '.claude.json'),
    isOff: () => false,
    resolve: value => expand(value, /\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g),
  },
  cursor: {
    title: 'Cursor',
    path: () => join(homedir(), '.cursor', 'mcp.json'),
    isOff: (_, __, entry) => entry.disabled === true,
    resolve: value => expand(value, /\$\{env:([A-Za-z_]\w*)\}/g),
  },
  pi: {
    title: 'Pi',
    // Its extension starts the gateway: Pi's own MCP support cannot ask a person to confirm a call.
    extension: 'pi install npm:funmcp',
    path: () => join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent'), 'mcp.json'),
    isOff: (_, __, entry) => entry.enabled === false,
    // !command, or text with $NAME and ${NAME}, where $$ and $! stand for themselves; a missing variable leaves no value.
    resolve(value) {
      if (value.startsWith('!')) return output(value.slice(1));
      let missing = false;
      const text = value.replace(/\$(?:([$!])|\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (_, literal, braced, bare) => {
        if (literal) return literal;
        const found = process.env[braced ?? bare];
        missing ||= !found;
        return found;
      });
      return missing ? undefined : text;
    },
    entry: ({ command, args, cwd, ...rest }) => ({
      ...rest,
      ...(command !== undefined && { command: underHome(command) }),
      ...(args && { args: args.map(underHome) }),
      ...(cwd !== undefined && { cwd: underHome(cwd) }),
    }),
    // The entry keeps the values the servers need; switched off, so that Pi does not start a second gateway.
    register: entry => ({ ...entry, enabled: false, description: 'Started by the FunMCP extension. Leave it switched off.' }),
  },
};

function underHome(value) {
  return typeof value === 'string' && /^~[\\/]/.test(value) ? join(homedir(), value.slice(2)) : value;
}

/** Clients without a switch lose the entry; it is kept in FunMCP's undo record. */
function moveOut(config, names) {
  const removed = Object.fromEntries(names.filter(name => config.mcpServers?.[name]).map(name => [name, config.mcpServers[name]]));
  for (const name of Object.keys(removed)) delete config.mcpServers[name];
  return removed;
}

export const clientNames = Object.keys(kinds);
export const title = kind => kinds[kind].title;
/** How to install the extension a client needs, for a client that cannot be set up from a terminal. */
export const extension = kind => kinds[kind]?.extension;

export function detect() {
  return clientNames.filter(kind => existsSync(kinds[kind].path()));
}

export async function open(kind, configPath) {
  const client = kinds[kind];
  if (!client) throw new Error(`Unknown client '${kind}'. Choose ${clientNames.join(', ')}.`);
  const path = resolve(configPath ?? client.path());
  const current = await readJson(path);
  const sibling = client.sibling ? await readJson(client.sibling(path)) : undefined;
  const config = current?.value ?? {};
  const written = { ...sibling?.value.mcpServers, ...config.mcpServers };
  const entries = client.entry ? Object.fromEntries(Object.entries(written).map(([name, entry]) => [name, client.entry(entry)])) : written;

  return {
    kind,
    path,
    config,
    entries,
    isOff: name => client.isOff(config, name, entries[name] ?? {}),
    resolve: value => client.resolve(String(value)),
    /** The configuration with FunMCP registered and these servers switched off or moved out. */
    plan(registration, names) {
      const next = structuredClone(config);
      next.mcpServers = { ...next.mcpServers, [GATEWAY]: client.register?.(registration) ?? registration };
      const unblocked = (config.disabledServers ?? []).includes(GATEWAY) ? [GATEWAY] : [];
      // What the owner had already switched off is not ours to switch back on by undo.
      const switchedOff = names.filter(name => !client.isOff(config, name, entries[name] ?? {}));
      const removed = client.switchOff ? client.switchOff(next, switchedOff) : moveOut(next, switchedOff);
      return { next, removed, switchedOff, unblocked };
    },
    async write(next) {
      if ((await readText(path)) !== current?.text) throw new Error(`${path} changed while FunMCP was working; run the command again.`);
      const copy = await backup(path);
      await replaceFile(path, formatLike(current?.text, next));
      return copy;
    },
    /**
     * Reverses one recorded change and nothing else, so later edits by the user survive.
     * Returns the names whose entry the user has added again meanwhile.
     */
    async revert(record) {
      const next = structuredClone(config);
      next.mcpServers ??= {};
      if (record.previous) next.mcpServers[GATEWAY] = record.previous;
      else delete next.mcpServers[GATEWAY];
      const kept = [];
      if (client.switchOn) client.switchOn(next, record);
      else {
        for (const [name, entry] of Object.entries(record.removed)) {
          if (!(name in next.mcpServers)) next.mcpServers[name] = entry;
          else if (JSON.stringify(next.mcpServers[name]) !== JSON.stringify(entry)) kept.push(name);
        }
      }
      // A file that already reads as before keeps its bytes.
      if (JSON.stringify(next) !== JSON.stringify(config)) await this.write(next);
      return kept;
    },
  };
}
