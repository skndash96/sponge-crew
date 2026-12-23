import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { liveRun } from '../src/pipeline/liveRun.js';
import { appGit } from '../src/workers/explorer.js';

test('one-shot runs resume pinned settings and skip only previously processed revisions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'crew-schedule-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const inventory = join(root, 'inventory.json');
  const env = { CREW_RUNS_DIR: root, CREW_APP_DIR: process.cwd(), CREW_INVENTORY_LEDGER: inventory,
    CREW_BENCH_SECONDS: '7' };
  const sha = (await appGit(env.CREW_APP_DIR, 'rev-parse', 'HEAD')).trim();
  const tick = (id: string) => liveRun(env, id, new AbortController().signal, true);
  const first = 'first';
  await assert.rejects(tick(first), /ENOENT/);
  await writeFile(inventory, JSON.stringify({ spec: { appHead: sha }, steps: {
    explore: { status: 'completed', result: { appHead: sha, inventory: [] } },
  } }));
  env.CREW_BENCH_SECONDS = '10';
  assert.equal((await tick(first)).status, 'NEEDS_HUMAN');
  const report = JSON.parse(await readFile(join(root, 'live', first, 'morning.json'), 'utf8'));
  assert.equal(report.seconds, 7);
  assert.equal((await tick('retry')).status, 'NEEDS_HUMAN');
  await writeFile(join(root, 'live', 'last.json'), JSON.stringify({ sha }));
  assert.equal((await tick('unchanged')).status, 'UNCHANGED');
  assert.equal((await liveRun(env, 'manual', new AbortController().signal)).status, 'NEEDS_HUMAN');
});
