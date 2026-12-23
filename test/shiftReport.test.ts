import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  buildCombinedReport,
  findLatestLog,
  parseShiftLog,
} from '../scripts/shift-report.mjs';

test('parseShiftLog deduplicates run IDs, tracks window, and pairs recovery events', () => {
  const parsed = parseShiftLog([
    '2026-12-22T12:32:00.000Z crew: Run ID: night-01',
    '2026-12-22T13:28:55.000Z crew: received SIGINT; aborting after current checkpoint',
    '2026-12-22T13:30:55.000Z crew: resumed night-01 from checkpoint .step-verify-1-segment-2.json',
    '2026-12-22T14:07:30.000Z crew: Run ID: night-02',
    '2026-12-22T15:22:33.000Z crew: SIGKILL sent to night-02 during guard-1-segment-2; journal lock released',
    '2026-12-22T15:24:43.000Z crew: resumed night-02 from checkpoint .step-guard-1-segment-1.json',
    '2026-12-22T15:30:00.000Z crew: Run ID: night-01',
  ].join('\n'));

  assert.deepEqual(parsed.runIds, ['night-01', 'night-02']);
  assert.deepEqual(parsed.window, {
    start: '2026-12-22T12:32:00.000Z',
    end: '2026-12-22T15:30:00.000Z',
  });
  assert.equal(parsed.recoveryEvents.length, 2);
  assert.equal(parsed.recoveryEvents[0].type, 'SIGINT');
  assert.equal(parsed.recoveryEvents[0].checkpoint, '.step-verify-1-segment-2.json');
  assert.equal(parsed.recoveryEvents[1].type, 'SIGKILL');
  assert.equal(parsed.recoveryEvents[1].step, 'guard-1-segment-2');
  assert.equal(parsed.recoveryEvents[1].checkpoint, '.step-guard-1-segment-1.json');
});

test('parseShiftLog rejects unsafe run IDs', () => {
  assert.throws(
    () => parseShiftLog('2026-12-22T12:00:00.000Z crew: Run ID: ../etc/passwd'),
    /Invalid run ID/,
  );
});

test('findLatestLog selects the newest log across run directories', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sponge-shift-'));
  try {
    const oldDir = join(dir, '2026-12-20-old');
    const newDir = join(dir, '2026-12-22-new');
    await mkdir(oldDir, { recursive: true });
    await mkdir(newDir, { recursive: true });
    const oldLog = join(oldDir, 'old.log');
    const newLog = join(newDir, 'new.log');
    await writeFile(oldLog, 'old\n', 'utf8');
    await writeFile(newLog, 'new\n', 'utf8');
    await utimes(oldLog, new Date('2026-12-20T00:00:00Z'), new Date('2026-12-20T00:00:00Z'));
    await utimes(newLog, new Date('2026-12-22T00:00:00Z'), new Date('2026-12-22T00:00:00Z'));
    assert.equal(await findLatestLog(dir), newLog);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildCombinedReport merges morning reports, inventory, and missing runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sponge-merge-'));
  try {
    const shiftDir = join(dir, '2026-12-22-shift');
    const run1Dir = join(dir, 'live', 'r1');
    const run2Dir = join(dir, 'live', 'r2');
    await mkdir(shiftDir, { recursive: true });
    await mkdir(run1Dir, { recursive: true });
    await mkdir(run2Dir, { recursive: true });

    const logPath = join(shiftDir, 'night-shift.log');
    await writeFile(logPath, [
      '2026-12-22T12:00:00.000Z crew: Run ID: r1',
      '2026-12-22T13:00:00.000Z crew: Run ID: r2',
      '2026-12-22T14:00:00.000Z crew: Run ID: missing-run',
    ].join('\n'), 'utf8');

    await writeFile(join(run1Dir, '.step-explore.json'), JSON.stringify({
      step: 'explore',
      result: [
        { id: 'route-a', method: 'GET', path: '/api/a', source: 'src/app.js' },
        { id: 'route-b', method: 'POST', path: '/api/b', source: 'src/app.js' },
        { id: 'route-c', method: 'GET', path: '/api/c', source: 'src/app.js' },
      ],
    }), 'utf8');

    await writeFile(join(run1Dir, 'morning.json'), JSON.stringify({
      id: 'r1',
      sha: 'abc123def456',
      status: 'LOCAL_ONLY',
      route: { id: 'route-a', method: 'GET', path: '/api/a' },
      attempts: [{
        comparison: {
          base: { p95: 100, queriesPerRequest: 10, requestsPerSecond: 50 },
          candidate: { p95: 80, queriesPerRequest: 8, requestsPerSecond: 60 },
        },
        other: { base: { p95: 1 }, candidate: { p95: 1 }, regression: false },
      }],
    }), 'utf8');

    await writeFile(join(run2Dir, 'morning.json'), JSON.stringify({
      id: 'r2',
      sha: 'abc123def456',
      status: 'PUBLISHED',
      route: { id: 'route-b', method: 'POST', path: '/api/b' },
      delivery: { pr: { url: 'https://github.com/example/repo/pull/1' } },
      attempts: [{
        comparison: {
          base: { p95: 50, queriesPerRequest: 40, requestsPerSecond: 20 },
          candidate: { p95: 10, queriesPerRequest: 4, requestsPerSecond: 100 },
        },
        other: { base: { p95: 1 }, candidate: { p95: 1 }, regression: false },
      }],
    }), 'utf8');

    const combined = await buildCombinedReport({
      runsRoot: dir,
      logPath,
      now: new Date('2026-12-23T00:00:00.000Z'),
    });

    assert.equal(combined.counts.runs, 2);
    assert.equal(combined.counts.published, 1);
    assert.equal(combined.counts.localOnly, 1);
    assert.equal(combined.counts.missing, 1);
    assert.equal(combined.counts.discoveredRoutes, 3);
    assert.equal(combined.counts.testedRoutes, 2);
    assert.equal(combined.highlights.bestRunId, 'r2');
    assert.equal(combined.highlights.bestRoute, 'POST /api/b');
    assert.equal(combined.highlights.totalSqlSavedPerReq, 38);
    assert.deepEqual(combined.highlights.prs, ['https://github.com/example/repo/pull/1']);
    assert.deepEqual(combined.missingRuns, [{ id: 'missing-run', reason: 'missing morning.json' }]);

    const byId = Object.fromEntries(combined.inventory.map(item => [item.id, item]));
    assert.equal(byId['route-a'].tested, true);
    assert.equal(byId['route-b'].tested, true);
    assert.equal(byId['route-b'].status, 'PUBLISHED');
    assert.equal(byId['route-c'].tested, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
