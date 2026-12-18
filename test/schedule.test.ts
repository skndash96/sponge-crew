import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { tickNightly } from '../src/pipeline/schedule.js';

test('one Omega due tick per UTC slot, with retry after a failed invocation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'crew-schedule-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const runDates: string[] = [];
  const run = async (date: string) => { runDates.push(date); };
  const first = new Date('2026-07-01T02:15:00Z');
  await assert.rejects(tickNightly(root, first, async () => { throw new Error('retry'); }), /retry/);
  assert.equal(await tickNightly(root, first, run), true);
  assert.equal(await tickNightly(root, new Date('2026-07-02T01:59:59Z'), run), false);
  assert.equal(await tickNightly(root, new Date('2026-07-02T02:00:00Z'), run), true);
  assert.deepEqual(runDates, ['2026-07-01', '2026-07-02']);
});
