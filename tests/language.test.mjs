import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { root } from './harness.mjs';

test('tracked files contain no Cyrillic text', () => {
  const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  const cyrillic = /\p{Script=Cyrillic}/u;
  const found = listed.stdout.split('\0').filter(name => name && existsSync(join(root, name))).filter(name =>
    cyrillic.test(name) || (!name.endsWith('.png') && cyrillic.test(readFileSync(join(root, name), 'utf8'))));
  assert.deepEqual(found, []);
});
