import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'vitest';
import type { RunSpec, Workers } from '../src/pipeline/contracts.js';
import { logLine, openLedger, previousHead, readLedger, withWriter, writeAtomic } from '../src/pipeline/ledger.js';
import { runPipeline } from '../src/pipeline/run.js';

const spec: RunSpec = {
  runId: 'night', date: '2026-07-01', appHead: 'head', lastAnalyzedSha: 'base',
  settings: { probeReps: 2, segmentMs: 1, discoveryLimit: 4, maxFixRetries: 3 },
};
const clock = () => new Date('2026-07-01T03:13:00Z');
async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'crew-pipeline-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}
const endpoints = ['orders', 'products'].map((id) => ({ id, method: 'GET', path: `/api/${id}` }));
function workers(): Workers {
  return {
    async explore() { return { endpoints, files: ['routes.js'] }; },
    async prepare() { return { candidate: 'perf/k6/test.js', gate: 'GATE_PASSED' }; },
    async probe(ctx, { phase, endpoint, rep }) {
      const result = { endpoint: endpoint.id, rep, latencyMs: phase === 'before' ? 100 : 50, queryCount: 2 };
      await ctx.artifact('pg-stats', result);
      return result;
    },
    async discovery(ctx, { segment, before }) {
      assert.equal(before.length, 4);
      return { degraded: segment === 2, elapsedMs: ctx.spec.settings.segmentMs, findings: segment === 2 ? [
        { id: 'scan', endpoint: 'orders', kind: 'seq_scan', evidence: ['probe'] },
      ] : [] };
    },
    async fix(ctx, finding) {
      assert.equal(finding.id, 'scan');
      const attempt = { branch: 'mock/scan', attempt: 1, gateFindings: [] };
      await ctx.checkpointAttempt(attempt);
      return { ...attempt, gate: 'GATE_PASSED' };
    },
    async verify(ctx, { fixes }) {
      assert.equal(fixes[0].branch, 'mock/scan');
      return { degraded: false, elapsedMs: ctx.spec.settings.segmentMs };
    },
    async report(ctx, { before, after }) {
      assert.equal(before.length, after.length);
      return { verdicts: {}, path: await ctx.artifact('summary', { before, after }) };
    },
  };
}

test('orders phases, interleaves probes, persists artifacts and plans 2x verification', async (t) => {
  const root = await workspace(t);
  const ledger = await runPipeline(root, spec, workers(), clock);
  assert.deepEqual(Object.keys(ledger.steps), [
    'explore', 'scripts:prepare', 'probe:orders:1', 'probe:products:1', 'probe:orders:2', 'probe:products:2',
    'soak:discovery:1', 'soak:discovery:2', 'fix:scan', 'probe_after:orders:1', 'probe_after:products:1',
    'probe_after:orders:2', 'probe_after:products:2', 'soak:verify:1', 'soak:verify:2', 'soak:verify:3',
    'soak:verify:4', 'report',
  ]);
  assert.equal(ledger.degradationDetectedAtSegment, 2);
  assert.equal(ledger.verifySegmentsTarget, 4);
  const dir = join(root, spec.date);
  assert.deepEqual(await readLedger(dir), ledger);
  assert.match(await readFile(join(dir, ledger.steps['probe:orders:1']!.artifacts[0]), 'utf8'), /latencyMs/);
  assert.deepEqual(await runPipeline(root, spec, {} as Workers, clock), ledger);
});

test('baseline selection skips blocked runs and distinguishes local review from delivery', async (t) => {
  const root = await workspace(t);
  const today = '2026-07-04';
  assert.equal(await previousHead(root, today, false), null);
  for (const [date, publication] of [['2026-07-01', 'unchanged'], ['2026-07-02', 'local'], ['2026-07-03', 'blocked']]) {
    await runPipeline(root, { ...spec, date, appHead: date }, {
      ...workers(),
      async explore() { return { endpoints: [], files: [] }; },
      async prepare() {
        return { candidate: 'scripts', publication, gate: publication === 'blocked' ? 'NEEDS_HUMAN' : 'GATE_PASSED' };
      },
    }, clock);
  }
  assert.equal(await previousHead(root, today, false), '2026-07-02');
  assert.equal(await previousHead(root, today, true), '2026-07-01');
});

test('atomic replacement leaves the prior snapshot on serialization failure', async (t) => {
  const dir = await workspace(t);
  const path = join(dir, 'ledger.json');
  await writeAtomic(path, { count: 1 });
  await assert.rejects(writeAtomic(path, { bad: BigInt(1) }), TypeError);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).count, 1);
  await writeAtomic(path, { count: 2 });
  assert.equal(JSON.parse(await readFile(path, 'utf8')).count, 2);
  assert.deepEqual(await readdir(dir), ['ledger.json']);
});

test('resumes an interrupted step with pinned inputs across midnight', async (t) => {
  const root = await workspace(t);
  const dir = join(root, spec.date);
  await mkdir(dir);
  const { ledger, save } = await openLedger(dir, spec, clock);
  ledger.steps.explore = { phase: 'explore', status: 'completed', starts: 1, transitions: ['started', 'completed'], artifacts: [], result: { endpoints, files: [] } };
  ledger.steps['scripts:prepare'] = { phase: 'scripts:prepare', status: 'started', starts: 1, transitions: ['started'], artifacts: [] };
  await save();
  const stub = workers();
  const result = await runPipeline(root, { ...spec, date: '2026-07-02', appHead: 'changed' }, {
    ...stub,
    async explore() { assert.fail('completed step repeated'); },
    async prepare(ctx, input) {
      assert.equal(ctx.spec.appHead, 'head');
      return stub.prepare(ctx, input);
    },
  }, clock);
  assert.equal(result.date, spec.date);
  assert.deepEqual(result.steps['scripts:prepare']?.transitions, ['started', 'interrupted', 'started', 'completed']);
  const message = '03:13 system: resumed at step 2 of 8, skipped 1 finished steps; scripts:prepare interrupted, rerunning';
  assert.deepEqual(result.crashResumeLog, [message]);
  assert.ok((await readFile(join(dir, 'night-shift.log'), 'utf8')).includes(message));
});

test('a failed script gate blocks probes, soaks, and fixes but still reports', async (t) => {
  const root = await workspace(t);
  const ledger = await runPipeline(root, spec, {
    ...workers(),
    async prepare() { return { candidate: 'rejected', gate: 'NEEDS_HUMAN' }; },
  }, clock);
  assert.deepEqual(Object.keys(ledger.steps), ['explore', 'scripts:prepare', 'report']);
  assert.equal(ledger.steps['scripts:prepare']?.status, 'NEEDS_HUMAN');
});

test('a terminal fix is not rerun on restart', async (t) => {
  const root = await workspace(t);
  const ledger = await runPipeline(root, spec, {
    ...workers(),
    async fix() { return { branch: 'mock/scan', attempt: 4, gateFindings: ['coverage'], gate: 'NEEDS_HUMAN' }; },
  }, clock);
  assert.deepEqual(ledger.steps['fix:scan']?.transitions, ['started', 'NEEDS_HUMAN']);
  assert.deepEqual(await runPipeline(root, spec, {} as Workers, clock), ledger);
});

test('a second interruption exhausts the replay budget', async (t) => {
  const root = await workspace(t);
  const dir = join(root, spec.date);
  await mkdir(dir);
  const { ledger, save } = await openLedger(dir, spec, clock);
  ledger.steps.explore = { phase: 'explore', status: 'started', starts: 2, transitions: ['started', 'interrupted', 'started'], artifacts: [] };
  await save();
  await assert.rejects(runPipeline(root, spec, {} as Workers, clock), /Replay exhausted/);
  assert.deepEqual((await readLedger(dir))?.steps.explore?.transitions, ['started', 'interrupted', 'started', 'interrupted', 'failed']);
});

test('serializes writers and formats single-line UTC logs', async (t) => {
  const root = await workspace(t);
  await withWriter(root, async () => {
    await assert.rejects(withWriter(root, async () => assert.fail('accepted another writer')), /active writer/);
  });
  assert.equal(await withWriter(root, async () => 42), 42);
  assert.equal(logLine(clock(), 'baseliner', 'probe done\r\nnext'), '03:13 baseliner: probe done next');
});
