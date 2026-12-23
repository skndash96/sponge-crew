import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, vi, type TestContext } from 'vitest';
import { withJournal } from '../src/pipeline/liveJournal.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'crew-live-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('lock spans run IDs and releases on failure; only successful steps replay', async (t) => {
  const root = await fixture(t);
  await assert.rejects(withJournal(root, 'a', async (step, dir) => {
    assert.equal(dir, join(root, 'a'));
    await assert.rejects(withJournal(root, 'b', async () => 1), /active writer/);
    await step('ready', async () => undefined);
    await step('retry', async () => { throw new Error('failed'); });
  }), /failed/);
  const value = await withJournal(root, 'a', async (step) => {
    assert.equal(await step('ready', async () => assert.fail()), undefined);
    return step('retry', async () => false);
  });
  assert.equal(value, false);
  assert.equal(await withJournal(root, 'b', async (step) => step('ready', async () => 1)), 1);
});

test('writer lock ignores executables on the inherited PATH', async (t) => {
  const root = await fixture(t);
  for (const command of ['flock', 'sh', 'cat']) {
    await writeFile(join(root, command), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  }
  vi.stubEnv('PATH', root);
  try {
    assert.equal(await withJournal(root, 'safe', async () => 42), 42);
  } finally {
    vi.unstubAllEnvs();
  }
});

test('SIGKILL leaves a replayable checkpoint and releases the process lock', async (t) => {
  const root = await fixture(t);
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { withJournal } from './src/pipeline/liveJournal.ts';
    await withJournal(process.argv[1], 'a', async (step) => {
      await step('done', async () => ({ n: 42 }));
      await step('baseline', async () => {
        await step('baseline-segment-1', async () => ({ p95: 101 }));
        await step('baseline-segment-2', async () => process.kill(process.pid, 'SIGKILL'));
      });
    });
  `, root], { stdio: 'inherit' });
  assert.deepEqual(await once(child, 'close'), [null, 'SIGKILL']);
  await withJournal(root, 'a', async (step) => {
    assert.deepEqual(await step('done', async () => assert.fail()), { n: 42 });
    const samples = await step('baseline', async () => [
      await step('baseline-segment-1', async () => assert.fail('completed segment reran')),
      await step('baseline-segment-2', async () => ({ p95: 115 })),
    ]);
    assert.deepEqual(samples, [{ p95: 101 }, { p95: 115 }]);
    assert.deepEqual(await step('baseline', async () => assert.fail('completed baseline reran')), samples);
  });
});

test('reject traversal, symlinks and malformed checkpoints rather than executing actions', async (t) => {
  const root = await fixture(t);
  await assert.rejects(withJournal(root, '../unsafe', async () => 1), /Invalid run ID/);
  await symlink(root, join(root, 'link'));
  await assert.rejects(withJournal(root, 'link', async () => 1), /Invalid run directory/);
  await withJournal(root, 'safe', async (step, dir) => {
    const action = async () => assert.fail();
    await assert.rejects(step('../unsafe', action), /Invalid step name/);
    await symlink(root, join(dir, '.step-link.json'));
    await assert.rejects(step('link', action), /Invalid checkpoint path/);
    await writeFile(join(dir, '.step-bad.json'), '{}');
    await assert.rejects(step('bad', action), /Invalid checkpoint/);
  });
});
