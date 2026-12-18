import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPipeline } from '../src/pipeline/run.js';
import { readLedger, writeAtomic, type Step } from '../src/pipeline/ledger.js';
import { publishScripts, type ScriptPullRequest } from '../src/workers/scriptPublisher.js';
import type { Context, Workers } from '../src/pipeline/contracts.js';

const file = fileURLToPath(import.meta.url);
const date = '2026-07-01';
const ids = ['explore', 'scripts:prepare', 'probe:a:1', 'soak:discovery:1', 'fix:f', 'probe_after:a:1', 'soak:verify:1', 'soak:verify:2', 'report'];

async function child(root: string, target?: string) {
  async function park(id: string, ctx: Context) {
    if (id !== target) return;
    await ctx.log('crash harness parking after checkpoint');
    process.send?.(id);
    await new Promise(() => setInterval(() => {}, 1_000));
  }
  const workers: Workers = {
    async explore(ctx) { await park('explore', ctx); return { endpoints: [{ id: 'a', method: 'GET', path: '/a' }], files: [] }; },
    async prepare(ctx) { await park('scripts:prepare', ctx); return { candidate: 'plan', gate: 'GATE_PASSED' }; },
    async probe(ctx, { phase }) {
      await park(phase === 'before' ? 'probe:a:1' : 'probe_after:a:1', ctx);
      return { endpoint: 'a', rep: 1, latencyMs: 20, queryCount: 2 };
    },
    async discovery(ctx) {
      await park('soak:discovery:1', ctx);
      return { degraded: true, elapsedMs: 1, findings: [{ id: 'f', endpoint: 'a', kind: 'seq_scan', evidence: [] }] };
    },
    async fix(ctx) {
      const attempt = ctx.previousAttempt ?? { branch: 'mock/f', attempt: 2, gateFindings: ['fixture retry'] };
      if (target === undefined && expectedFixReplay() && ctx.previousAttempt?.attempt !== 2) throw new Error('Lost gate retry checkpoint');
      await ctx.checkpointAttempt(attempt);
      await park('fix:f', ctx);
      return { ...attempt, gate: 'GATE_PASSED' };
    },
    async verify(ctx, { segment }) { await park(`soak:verify:${segment}`, ctx); return { degraded: false, elapsedMs: 1 }; },
    async report(ctx) { await park('report', ctx); return { verdicts: {}, path: 'mock-report' }; },
  };
  await runPipeline(root, { runId: date, date, appHead: 'fixture', lastAnalyzedSha: null,
    settings: { probeReps: 1, segmentMs: 1, discoveryLimit: 1, maxFixRetries: 3 } }, workers);
  process.disconnect?.();
}

function expectedFixReplay() { return process.env.CRASH_TEST_FIX_REPLAY === '1'; }

async function exercise(target: string) {
  const root = await mkdtemp(join(tmpdir(), 'crew-crash-'));
  const childProcess = fork(file, ['child', root, target]);
  const killed = once(childProcess, 'exit');
  const timeout = setTimeout(() => childProcess.kill('SIGKILL'), 20_000);
  try {
    const message = await Promise.race([once(childProcess, 'message').then(([value]) => value), killed.then(() => null)]);
    assert.equal(message, target);
    const path = join(root, date);
    const before = await readLedger(path);
    assert.ok(before);
    assert.equal(Object.entries(before.steps).find(([id]) => id === target)?.[1]?.status, 'started');
    childProcess.kill('SIGKILL');
    assert.deepEqual(await killed, [null, 'SIGKILL']);
    // Allow the flock helper to observe its closed parent pipe.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const restart = fork(file, ['child', root], { env: { ...process.env, CRASH_TEST_FIX_REPLAY: target === 'fix:f' ? '1' : '0' } });
    const restartTimeout = setTimeout(() => restart.kill('SIGKILL'), 20_000);
    try { assert.deepEqual(await once(restart, 'exit'), [0, null]); }
    finally { clearTimeout(restartTimeout); }
    const after = await readLedger(path);
    assert.ok(after);
    for (const [id, state] of Object.entries(before.steps)) {
      const resumed: Step | undefined = Object.entries(after.steps).find(([key]) => key === id)?.[1];
      if (state?.status === 'completed') assert.deepEqual(resumed, state);
      if (id === target) assert.deepEqual(resumed?.transitions, ['started', 'interrupted', 'started', 'completed']);
    }
    assert.equal(after.steps.report?.status, 'completed');
    assert.ok((await readFile(join(path, 'night-shift.log'), 'utf8')).includes(`${target} interrupted, rerunning`));
    console.log(`Recovered from SIGKILL at ${target}; no completed steps repeated`);
  } finally {
    clearTimeout(timeout);
    if (childProcess.exitCode === null && childProcess.signalCode === null) childProcess.kill('SIGKILL');
    await killed.catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

async function publicationChild(root: string, baseCommit: string, park: boolean) {
  const path = join(root, 'fake-remote.json');
  const state = JSON.parse(await readFile(path, 'utf8')) as { branchCommit: string | null; pr: ScriptPullRequest | null; pushes: number; creates: number };
  const result = await publishScripts({ sourceRepo: root, baseBranch: 'main', baseCommit, files: { 'perf/k6/test.js': 'export default function () {}\n' } }, {
    approve: async () => true,
    transport: { target: 'fake://app',
      lookup: async () => state,
      async push(intent) { state.branchCommit = intent.commit; state.pushes++; await writeAtomic(path, state); },
      async createPullRequest(intent) {
        state.pr = { url: 'fake://app/pull/1', state: 'open', baseBranch: intent.baseBranch, headCommit: intent.commit, key: intent.key };
        state.creates++;
        await writeAtomic(path, state);
        if (park) {
          process.send?.('created');
          await new Promise(() => setInterval(() => {}, 1000));
        }
      },
    },
  });
  assert.equal(result.status, 'published');
  process.disconnect?.();
}

async function exercisePublication() {
  const root = await mkdtemp(join(tmpdir(), 'crew-publication-crash-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    git('init', '-qb', 'main');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'base');
    const sha = git('rev-parse', 'HEAD');
    const remote = join(root, 'fake-remote.json');
    await writeAtomic(remote, { branchCommit: null, pr: null, pushes: 0, creates: 0 });
    const first = fork(file, ['publication', root, sha, 'park'], { env: { ...process.env, TMPDIR: root } });
    const firstExit = once(first, 'exit');
    const timer = setTimeout(() => first.kill('SIGKILL'), 20_000);
    try {
      assert.equal(await Promise.race([once(first, 'message').then(([value]) => value), firstExit.then(() => null)]), 'created');
      first.kill('SIGKILL');
      assert.deepEqual(await firstExit, [null, 'SIGKILL']);
    } finally { clearTimeout(timer); }
    const replay = fork(file, ['publication', root, sha], { env: { ...process.env, TMPDIR: root } });
    const replayTimer = setTimeout(() => replay.kill('SIGKILL'), 20_000);
    try { assert.deepEqual(await once(replay, 'exit'), [0, null]); }
    finally { clearTimeout(replayTimer); }
    const state = JSON.parse(await readFile(remote, 'utf8'));
    assert.equal(state.pushes, 1);
    assert.equal(state.creates, 1);
    console.log('Recovered the existing draft PR after SIGKILL; no duplicate push or PR');
  } finally { await rm(root, { recursive: true, force: true }); }
}

try {
  if (process.argv[2] === 'publication') await publicationChild(process.argv[3], process.argv[4], process.argv[5] === 'park');
  else if (process.argv[2] === 'child') await child(process.argv[3], process.argv[4]);
  else {
    await exercise(ids[Math.floor(Math.random() * ids.length)]);
    await exercise('fix:f');
    await exercisePublication();
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  process.disconnect?.();
}
