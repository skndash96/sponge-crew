import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { nightlyId } from '../src/pipeline/liveJournal.js';
import { liveRun } from '../src/pipeline/liveRun.js';
import { appGit } from '../src/workers/explorer.js';

test('Omega retries an interrupted live slot with pinned settings and runs once per local day across DST', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'crew-schedule-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const inventory = join(root, 'inventory.json');
  const env = { CREW_RUNS_DIR: root, CREW_APP_DIR: process.cwd(), CREW_INVENTORY_LEDGER: inventory,
    CREW_NIGHTLY_TIMEZONE: 'America/New_York', CREW_NIGHTLY_TIME: '03:00', CREW_BENCH_SECONDS: '7' };
  const sha = (await appGit(env.CREW_APP_DIR, 'rev-parse', 'HEAD')).trim();
  const tick = (time: string) => liveRun(env, nightlyId(new Date(time), env), new AbortController().signal, true);
  const first = '2026-03-07T08:00Z';
  await assert.rejects(tick(first), /ENOENT/);
  await writeFile(inventory, JSON.stringify({ spec: { appHead: sha }, steps: {
    explore: { status: 'completed', result: { appHead: sha, inventory: [] } },
  } }));
  env.CREW_BENCH_SECONDS = '10';
  assert.equal((await tick(first)).status, 'NEEDS_HUMAN');
  const report = JSON.parse(await readFile(join(root, 'live', '2026-03-07', 'morning.json'), 'utf8'));
  assert.equal(report.seconds, 7);
  assert.equal((await tick('2026-03-08T06:59Z')).status, 'NOT_DUE');
  assert.equal((await tick('2026-03-08T07:00Z')).status, 'NEEDS_HUMAN');
  assert.equal((await tick(first)).status, 'NOT_DUE');
});
