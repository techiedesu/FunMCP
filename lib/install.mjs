// Puts a copy of the running FunMCP in a directory named after its content, beside earlier versions, so that
// sessions using an earlier one keep working and going back is only a matter of the registration.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { gateway, packageRoot, version } from './platform.mjs';

export const versionsRoot = () => join(
  process.platform === 'win32' ? process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local') : process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'),
  'funmcp', 'versions');

const manifest = async directory => JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));

/** The directory of a dependency, found the way Node finds it. */
function locate(name, from) {
  for (let directory = from; ; directory = dirname(directory)) {
    const candidate = join(directory, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dirname(directory) === directory) throw new Error(`The dependency ${name} is not installed.`);
  }
}

/** What to copy: [source, place in the new directory]. */
async function parts() {
  const root = await manifest(packageRoot);
  // Of the gateways a release carries, only this machine's is copied, below.
  const list = [...root.files.filter(path => path !== 'gateway'), 'package.json', 'LICENSE', 'THIRD-PARTY-NOTICES.txt']
    .filter(path => existsSync(join(packageRoot, path)))
    .map(path => [join(packageRoot, path), path]);

  const wanted = Object.keys(root.dependencies ?? {}).map(name => [name, packageRoot]);
  const seen = new Set();
  while (wanted.length > 0) {
    const [name, from] = wanted.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const directory = locate(name, from);
    list.push([directory, join('node_modules', name)]);
    for (const child of Object.keys((await manifest(directory)).dependencies ?? {})) wanted.push([child, directory]);
  }

  const { command, args } = gateway();
  const binary = args[0] ?? command;
  if (binary.endsWith('.dll')) list.push([dirname(binary), 'src/FunMCP/bin/Release/net11.0/publish']);
  else list.push([dirname(binary), join('gateway', `${process.platform}-${process.arch}`)]);
  return list;
}

async function filesUnder(path) {
  const entries = await readdir(path, { recursive: true, withFileTypes: true }).catch(error => {
    if (error.code === 'ENOTDIR') return undefined;
    throw error;
  });
  return entries ? entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort() : [path];
}

/** Returns the directory of this version, creating it when it is not there yet. */
export async function install() {
  const list = await parts();
  const hash = createHash('sha256');
  for (const [source, place] of list) {
    for (const file of await filesUnder(source)) hash.update(`${place}/${relative(source, file).replaceAll('\\', '/')}\0`).update(await readFile(file));
  }
  const directory = join(versionsRoot(), `${version}-${hash.digest('hex').slice(0, 12)}`);
  if (existsSync(directory)) return directory;

  const temporary = `${directory}.${process.pid}.tmp`;
  try {
    for (const [source, place] of list) {
      await mkdir(dirname(join(temporary, place)), { recursive: true });
      await cp(source, join(temporary, place), { recursive: true });
    }
    await rename(temporary, directory);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return directory;
}
