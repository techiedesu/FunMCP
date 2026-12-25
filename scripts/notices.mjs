// The licences of what a package carries, read from the dependency lists the build actually resolved.
// A dependency without a licence this file knows how to reproduce fails the build.
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = async path => (await readFile(path, 'utf8')).replace(/^\uFEFF/, '').replaceAll('\r\n', '\n').trim();
const legalFiles = async directory => (await readdir(directory)).filter(name => /^(licen[cs]e|notice|third-?party-?notices)/i.test(name)).sort();

/** Identical texts appear once, under everything they cover. */
function render(title, parts, texts) {
  const sections = [...texts].map(([text, owners]) => `${'='.repeat(78)}\n${[...owners].join('\n')}\n${'='.repeat(78)}\n\n${text}\n`);
  return `${title}\n\nIncluded:\n${parts.map(part => `- ${part}`).join('\n')}\n\n${sections.join('\n')}`;
}

function collector() {
  const texts = new Map();
  return { texts, add: (owner, text) => (texts.get(text) ?? texts.set(text, new Set()).get(text)).add(owner) };
}

/** What `dotnet publish -r <rid> --self-contained` put into the gateway binary. */
export async function gatewayNotices(rid) {
  const assets = JSON.parse(await readFile(join(root, 'src/FunMCP/obj/project.assets.json'), 'utf8'));
  const folders = Object.keys(assets.packageFolders);
  const directory = path => {
    const found = folders.map(folder => join(folder, path)).find(existsSync);
    if (!found) throw new Error(`Package folder ${path} is missing.`);
    return found;
  };
  const [target, libraries] = Object.entries(assets.targets).find(([name]) => name.endsWith(`/${rid}`)) ?? [];
  if (!target) throw new Error(`No restored assets for ${rid}; publish it first.`);
  const { texts, add } = collector();
  const parts = [];
  const standard = {};

  const shipped = Object.entries(libraries).filter(([, entry]) => entry.type === 'package' && (entry.runtime || entry.native));
  for (const [key] of shipped.sort(([a], [b]) => a.localeCompare(b))) {
    const [name, version] = key.split('/');
    const folder = directory(assets.libraries[key].path);
    const manifest = await read(join(folder, (await readdir(folder)).find(file => file.endsWith('.nuspec'))));
    const [, type, license] = /<license[^>]*type="(\w+)"[^>]*>([^<]+)</.exec(manifest) ?? [];
    const holder = /<copyright>([^<]+)</.exec(manifest)?.[1] ?? /<authors>([^<]+)</.exec(manifest)?.[1];
    const owner = `${name} ${version}`;
    if (type === 'expression') {
      const file = join(root, 'licenses', `${license}.txt`);
      if (!existsSync(file)) throw new Error(`${owner} is licensed ${license}; add licenses/${license}.txt.`);
      standard[license] ??= await read(file);
      parts.push(`${owner} (${license}) ${holder ?? ''}`.trim());
      add(`${owner}: ${license}${holder ? `, ${holder}` : ''}`, standard[license]);
    } else if (type === 'file') {
      parts.push(`${owner} ${holder ?? ''}`.trim());
      add(`${owner}: ${license}`, await read(join(folder, license)));
    } else throw new Error(`${owner} declares no licence; decide how to reproduce it in scripts/notices.mjs.`);
    for (const file of await legalFiles(folder)) add(`${owner}: ${file}`, await read(join(folder, file)));
  }

  const framework = Object.values(assets.project.frameworks)[0];
  const runtime = framework.downloadDependencies.find(item => item.name.toLowerCase() === `microsoft.netcore.app.runtime.${rid}`);
  if (!runtime) throw new Error(`No .NET runtime pack listed for ${rid}.`);
  const version = /[\d][\w.-]*/.exec(runtime.version)[0];
  const folder = directory(join(runtime.name.toLowerCase(), version));
  const files = await legalFiles(folder);
  if (!files.some(file => /^license/i.test(file))) throw new Error(`The .NET runtime pack ${version} has no licence file.`);
  parts.unshift(`${runtime.name} ${version} (.NET runtime and host, MIT)`);
  for (const file of files) add(`.NET runtime ${version}: ${file}`, await read(join(folder, file)));

  return render('Third-party software in the FunMCP gateway binary.', parts, texts);
}

/** The npm dependencies installed with the launcher, QuickJS among them. */
export async function launcherNotices() {
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
  const { texts, add } = collector();
  const parts = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path || entry.dev) continue;
    const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
    const folder = join(root, path);
    const files = await legalFiles(folder);
    if (files.length === 0) throw new Error(`${name} ${entry.version} has no licence file.`);
    parts.push(`${name} ${entry.version} (${entry.license})`);
    for (const file of files) add(`${name} ${entry.version}: ${file}`, await read(join(folder, file)));
  }
  return render('Third-party software installed with the FunMCP launcher.', parts, texts);
}
