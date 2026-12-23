import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { repair } from '../src/workers/liveFixer.js';

const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const input = { repo: process.cwd(), sha, evidence: { endpoint: '/api/orders', token: 'not-for-review' }, signal: new AbortController().signal };
const path = 'src/workers/performance.ts';
const content = 'export const improved = true;\n';
let bin: string;

async function stub(name: string, script: string) {
  await writeFile(join(bin, name), `#!/bin/sh\nset -eu\n${script}\n`, { mode: 0o755 });
}

async function answer(files: unknown) {
  const response = { exit_classification: 'success', structured_output: { explanation: 'Batch orders', files } };
  await stub('tirion', `test -z "\${GITHUB_TOKEN:-}"
test ! -e .git && test ! -e package.json && test -f ${path} || exit 1
case "$*" in *'--build-base-model gpt-6.2-sol'*) ;; *) exit 1;; esac
case "$(cat evidence.json)" in *not-for-review*) exit 1;; esac
printf '%s' '${JSON.stringify(response)}'`);
}

beforeEach(async () => {
  bin = await mkdtemp(join(tmpdir(), 't'));
  vi.stubEnv('TMPDIR', bin);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  vi.stubEnv('GITHUB_TOKEN', 'private-value');
  for (const cmd of ['npm', 'node']) await stub(cmd, 'exit 0');
  await stub('initdb', 'mkdir "$2"');
  await stub('pg_ctl', `echo "$*" >> '${bin}/commands'`);
  await stub('bwrap', `test "$(cat ${path})" = 'export const improved = true;'
echo "$*" >> '${bin}/commands'`);
  await answer([{ path, content }]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const remaining = await readdir(bin);
  await rm(bin, { recursive: true, force: true });
  expect(remaining.filter(entry => entry.startsWith('crew-fix-'))).toEqual([]);
});

it('checks out a local SHA and gates replacements on isolated lint and tests', async () => {
  await expect(repair(input)).resolves.toEqual({ files: { [path]: content }, explanation: 'Batch orders' });
  const commands = await readFile(join(bin, 'commands'), 'utf8');
  expect(commands).toMatch(/--unshare-all .*npm run lint\n--unshare-all .*npm run test\n/);
  expect(commands).toContain('fast -w stop');
});

it.each([[], [{ path, content: '' }], [{ path, content: 'binary\0' }],
  [{ path, content: '-----BEGIN RSA PRIVATE KEY-----' }],
  [{ path, content: '-----BEGIN foo\n-----BEGIN bar PRIVATE KEY' }],
  [{ path, content: 'https://user:pass@example.com' }],
  [{ path, content: 'https://::pass@example.com' }],
  [{ path, content: 'https://a://b:c@example.com' }],
  [{ path: 'src/../package.json', content }],
  [{ path: 'src/new.test.js', content }], [{ path: 'benchmarks/api.js', content }], [{ path, content }, { path, content }]]
  .map(files => ({ files })))('rejects invalid replacements: $files', async ({ files }) => {
  await answer(files);
  await expect(repair(input)).rejects.toThrow('Tirion proposal');
});

it('allows non-sensitive repeated header and URL-like strings without catastrophic backtracking', async () => {
  await stub('bwrap', 'exit 0');
  const benign = `${'-----BEGIN '.repeat(4000)}\n-----BEGIN foo\nPRIVATE KEY\nhttp://:pass@example.com\nhttp://user:@example.com\n://${'a:'.repeat(4000)}\n`;
  await answer([{ path, content: benign }]);
  await expect(repair(input)).resolves.toEqual({ files: { [path]: benign }, explanation: 'Batch orders' });
});

it('fails closed on validation errors and discards child diagnostics', async () => {
  await stub('bwrap', 'echo private-value >&2; exit 1');
  await expect(repair(input)).rejects.toThrow(/^Repair failed during sandboxed lint$/);
  expect(await readFile(join(bin, 'commands'), 'utf8')).toContain('fast -w stop');
});

it.each([true, false])('preserves the primary failure when cleanup fails (lint fails: %s)', async lintFails => {
  await stub('pg_ctl', `case "$*" in *'fast -w stop') exit 1;; esac`);
  if (lintFails) await stub('bwrap', 'echo "cannot find module private-value" >&2; exit 1');
  try {
    await expect(repair(input)).rejects.toThrow(lintFails
      ? /^Repair failed during sandboxed lint \(Cannot find module\)$/
      : /^Repair database cleanup failed$/);
    expect((await readdir(bin)).some(entry => entry.startsWith('crew-fix-'))).toBe(true);
  } finally {
    for (const entry of await readdir(bin)) {
      if (entry.startsWith('crew-fix-')) await rm(join(bin, entry), { recursive: true, force: true });
    }
  }
});

it('rejects moving refs and respects cancellation', async () => {
  await expect(repair({ ...input, sha: 'main' })).rejects.toThrow('pinned');
  await expect(repair({ ...input, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
});
