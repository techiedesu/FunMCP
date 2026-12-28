// The terminal front end. Anything that changes settings needs a person at a terminal, or an explicit --yes.
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { install } from './install.mjs';
import { serve, version } from './platform.mjs';
import { accept, log, setup, status, undo, upgrade } from './setup.mjs';

const usage = `funmcp ${version}
  funmcp                 run the MCP server on stdin and stdout
  funmcp setup           put your MCP servers behind FunMCP
  funmcp status [file]   which servers are reachable
  funmcp accept [file]   look at new or changed tools and allow them
  funmcp upgrade         move an existing funmcp registration to this version
  funmcp install         copy this version to a permanent place and print its server command
  funmcp undo            reverse the last setup or upgrade
  funmcp log [--count N] recent calls

  --client omp|claude|cursor|pi  --config <file>  --expose <name>
  --policy <file>  the settings file status and accept act on, the same as naming it after the command
  --yes    unattended installs run by a person: take the default answers without a terminal`;

function terminal(unattended, accepting) {
  const print = text => console.log(text);
  if (unattended) {
    // Unattended takes the defaults, and accepting what changed is never one; `accept --yes` asks for exactly that.
    return { print, confirm: async (_, fallback) => accepting || fallback, choose: async (_, names) => names, pick: async (_, options) => options[0].value };
  }
  const input = createInterface({ input: process.stdin, output: process.stdout });
  input.on('SIGINT', () => process.exit(130));
  const question = text => input.question(`${text} `);
  return {
    print,
    close: () => input.close(),
    async confirm(text, fallback) {
      const answer = (await question(`${text} ${fallback ? '[Y/n]' : '[y/N]'}`)).trim().toLowerCase();
      return answer === '' ? fallback : answer === 'y' || answer === 'yes';
    },
    async choose(text, names) {
      print(text);
      names.forEach((name, index) => print(`  ${index + 1}. ${name}`));
      for (;;) {
        const answer = (await question('Numbers, separated by spaces (Enter for all, 0 for none):')).trim();
        if (answer === '') return names;
        if (answer === '0') return [];
        const picked = answer.split(/[\s,]+/).map(part => names[Number(part) - 1]);
        if (picked.every(Boolean)) return [...new Set(picked)];
        print('Use the numbers from the list.');
      }
    },
    async pick(text, options) {
      print(text);
      options.forEach((option, index) => print(`  ${index + 1}. ${option.label}`));
      for (;;) {
        const option = options[Number((await question('Number:')).trim()) - 1];
        if (option) return option.value;
      }
    },
  };
}

export async function main(argv) {
  if (argv.length === 0 || argv[0] === 'serve') return serve(argv.slice(1));
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      client: { type: 'string' },
      config: { type: 'string' },
      policy: { type: 'string' },
      expose: { type: 'string', multiple: true },
      count: { type: 'string' },
      yes: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  const [command, file, ...rest] = positionals;
  if (values.version) return console.log(version);
  if (file !== undefined && !values.help) {
    // Acting on other settings than the ones named would look like success.
    if (!['status', 'accept'].includes(command) || values.policy || rest.length > 0) {
      throw new Error(`Unexpected argument: ${rest[0] ?? file}. Nothing changed. Only status and accept take one settings file; quote a path with spaces.`);
    }
    values.policy = file;
  }
  if (command === 'install' && !values.help) {
    const script = join(await install(), 'bin', 'funmcp.mjs');
    console.log(`Installed FunMCP ${version}. Add this stdio server to your client:\n  command: node\n  argument: "${script}"`);
    return;
  }
  const changes = { setup, accept, undo, upgrade }[command];
  const reads = { status, log: ui => log(ui, values.count ? Number(values.count) : undefined) }[command];
  if (values.help || (!changes && !reads)) {
    console.log(usage);
    process.exitCode = values.help ? 0 : 2;
    return;
  }
  if (changes && !values.yes && !(process.stdin.isTTY && process.stdout.isTTY)) {
    throw new Error(`funmcp ${command} changes settings and needs a person at a terminal: run it in your own terminal.`);
  }
  const ui = terminal(Boolean(values.yes) || !changes, command === 'accept');
  try {
    await (changes ?? reads)(ui, values);
  } finally {
    ui.close?.();
  }
}
