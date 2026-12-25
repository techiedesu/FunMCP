// Writes that a crash, a scanner or another user cannot turn into a broken or readable configuration.
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const readText = path => existsSync(path) ? readFile(path, 'utf8') : undefined;

export const parseJson = text => JSON.parse(text.replace(/^\uFEFF/, ''));

export async function readJson(path) {
  const text = await readText(path);
  return text === undefined ? undefined : { text, value: parseJson(text) };
}

// Windows refuses a rename while a scanner or watcher briefly holds either side open.
async function move(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (attempt === 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await delay(100);
    }
  }
}

/** The owner's bits of an existing file, or owner read and write: these files can hold tokens. */
export async function privateMode(path) {
  return existsSync(path) ? (await stat(path)).mode & 0o600 : 0o600;
}

async function create(path, text, mode) {
  await writeFile(path, text, { flag: 'wx', mode });
  // The umask may have narrowed the requested mode.
  await chmod(path, mode);
}

export async function replaceFile(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await create(temporary, text, await privateMode(path));
  try {
    await move(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Copies the current content beside the file; returns the copy's path, or undefined when there was no file. */
export async function backup(path) {
  const text = await readText(path);
  if (text === undefined) return undefined;
  const copy = `${path}.funmcp-backup-${new Date().toISOString().replaceAll(/[-:.Z]/g, '')}`;
  await create(copy, text, await privateMode(path));
  return copy;
}

/** JSON with the indentation, line ends and byte order mark of the text it replaces. */
export function formatLike(original, value) {
  const indent = /\n([ \t]+)"/.exec(original ?? '')?.[1] ?? 2;
  let text = JSON.stringify(value, null, indent) + (original === undefined || original.endsWith('\n') ? '\n' : '');
  if (original?.includes('\r\n')) text = text.replaceAll('\n', '\r\n');
  if (original?.startsWith('\uFEFF')) text = `\uFEFF${text}`;
  return text;
}
