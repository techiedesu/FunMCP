// Builds a release: a self-contained gateway per platform, then one tarball holding the launcher and all of them,
// with the licence notices and SHA256SUMS beside it. Nothing is published.
// package.json stays private: a checkout has no gateways, so only the package staged here may go to npm.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gatewayNotices, launcherNotices } from './notices.mjs';

const root = resolve(import.meta.dirname, '..');
const platforms = { 'win-x64': 'win32-x64', 'linux-x64': 'linux-x64', 'osx-arm64': 'darwin-arm64' };
const current = `${{ win32: 'win', linux: 'linux', darwin: 'osx' }[process.platform]}-${process.arch}`;
const { values } = parseArgs({
  options: {
    rid: { type: 'string', multiple: true, default: [current] },
    'no-build': { type: 'boolean' },
    'no-pack': { type: 'boolean' },
    'require-all': { type: 'boolean' },
  },
});
const gateways = join(root, 'artifacts', 'gateway');
const stage = join(root, 'artifacts', 'stage');
const out = join(root, 'artifacts', 'release');
const NOTICES = 'THIRD-PARTY-NOTICES.txt';
const binary = platform => platform.startsWith('win32') ? 'funmcp-gateway.exe' : 'funmcp-gateway';

function run(command, args, cwd = root) {
  // npm is a batch file on Windows and needs its interpreter.
  const [file, list] = command === 'npm' && process.platform === 'win32' ? ['cmd', ['/c', command, ...args]] : [command, args];
  const result = spawnSync(file, list, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

// npm shows the README without the repository around it, so files are addressed at the released tag.
function absoluteLinks(markdown, tag) {
  const repository = 'techiedesu/FunMCP';
  const relative = '(?![a-z][a-z0-9+.-]*:|[#/])';
  return markdown
    .replace(new RegExp(`\\b(src|srcset)="${relative}`, 'gi'), `$1="https://raw.githubusercontent.com/${repository}/${tag}/`)
    .replace(new RegExp(`\\]\\(${relative}`, 'gi'), `](https://github.com/${repository}/blob/${tag}/`);
}

async function build(rid) {
  const platform = platforms[rid];
  if (!platform) throw new Error(`Unknown platform ${rid}; use ${Object.keys(platforms).join(', ')}.`);
  const published = join(root, 'artifacts', 'publish', rid);
  const directory = join(gateways, platform);
  await rm(published, { recursive: true, force: true });
  await rm(directory, { recursive: true, force: true });
  run('dotnet', ['publish', 'src/FunMCP', '-c', 'Release', '-r', rid, '--self-contained', '-o', published,
    '-p:PublishSingleFile=true', '-p:EnableCompressionInSingleFile=true', '-p:IncludeNativeLibrariesForSelfExtract=true',
    '-p:InvariantGlobalization=true', '-p:DebugType=none',
    // Partial trimming passes the whole test suite; MCP and policy JSON still need reflection.
    '-p:PublishTrimmed=true', '-p:TrimMode=partial', '-p:JsonSerializerIsReflectionEnabledByDefault=true', '-p:SuppressTrimAnalysisWarnings=true']);
  await mkdir(directory, { recursive: true });
  await cp(join(published, rid.startsWith('win') ? 'FunMCP.exe' : 'FunMCP'), join(directory, binary(platform)));
  await chmod(join(directory, binary(platform)), 0o755);
  // Right after publishing: the restored assets describe this platform.
  await writeFile(join(directory, NOTICES), await gatewayNotices(rid));
  console.log(`Built ${platform}.`);
}

async function pack() {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const present = (await readdir(gateways)).filter(platform => existsSync(join(gateways, platform, binary(platform)))).sort();
  const missing = Object.values(platforms).filter(platform => !present.includes(platform));
  if (values['require-all'] && missing.length > 0) throw new Error(`A release needs every platform; missing ${missing.join(', ')}.`);
  await rm(stage, { recursive: true, force: true });
  await rm(out, { recursive: true, force: true });
  await mkdir(stage, { recursive: true });
  await mkdir(out, { recursive: true });
  for (const path of [...manifest.files, 'LICENSE']) await cp(join(root, path), join(stage, path), { recursive: true });
  await writeFile(join(stage, 'README.md'), absoluteLinks(await readFile(join(root, 'README.md'), 'utf8'), `v${manifest.version}`));
  for (const platform of present) {
    await cp(join(gateways, platform), join(stage, 'gateway', platform), { recursive: true });
    // Passing a binary between build machines drops the executable bit.
    await chmod(join(stage, 'gateway', platform, binary(platform)), 0o755);
  }
  const launcher = await launcherNotices();
  await writeFile(join(stage, NOTICES), launcher);
  const { scripts, devDependencies, private: _, ...published } = manifest;
  await writeFile(join(stage, 'package.json'), `${JSON.stringify({ ...published, files: [...manifest.files, 'gateway', NOTICES] }, null, 2)}\n`);

  const [{ filename, size, unpackedSize }] = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', out], stage));
  // The same name in every release, so that the download address differs only by its tag.
  await rename(join(out, filename), join(out, 'funmcp.tgz'));
  const notices = [launcher, ...await Promise.all(present.map(platform => readFile(join(gateways, platform, NOTICES), 'utf8')))];
  await writeFile(join(out, NOTICES), notices.join('\n\n'));
  const sums = [];
  for (const file of ['funmcp.tgz', NOTICES]) sums.push(`${createHash('sha256').update(await readFile(join(out, file))).digest('hex')}  ${file}`);
  await writeFile(join(out, 'SHA256SUMS'), `${sums.join('\n')}\n`);
  console.log(`funmcp.tgz (${present.join(', ')}): ${(size / 1e6).toFixed(1)} MB, ${(unpackedSize / 1e6).toFixed(1)} MB unpacked.`);
}

if (!values['no-build']) for (const rid of values.rid) await build(rid);
if (!values['no-pack']) await pack();
