import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'vitest';
import type { Workers } from '../src/pipeline/contracts.js';
import { runPipeline } from '../src/pipeline/run.js';
import { environmentGate, withSonar } from '../src/workers/gatedWorkers.js';

const endpoint = { id: 'route', path: '/example', method: 'GET' };
const condition = { code: 'CONDITION_FAILED', message: 'Below threshold', metricKey: 'new_coverage', actualValue: '62', errorThreshold: '80' } as const;
const spec = { runId: 'gate', date: '2026-07-01', appHead: 'HEAD', lastAnalyzedSha: null,
  settings: { probeReps: 1, discoveryLimit: 1, segmentMs: 1, maxFixRetries: 1 } };

for (const mode of ['pass-after-retry', 'exhausted', 'script-forbidden'] as const) {
  test(`gate orchestration: ${mode}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'crew-gate-'));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const attempts: number[] = [];
    const workers: Workers = {
      async explore() { return { endpoints: [endpoint], files: [] }; },
      async prepare() { return { candidate: 'k6-plan', gate: 'GATE_PASSED' }; },
      async probe(_ctx, { rep }) { return { endpoint: endpoint.id, rep, latencyMs: 1, queryCount: 1 }; },
      async discovery() { return { degraded: false, elapsedMs: 1, findings: [{ id: 'sample', endpoint: endpoint.id, kind: 'regression', evidence: [] }] }; },
      async fix(ctx) {
        const attempt = ctx.previousAttempt?.attempt ?? 1;
        attempts.push(attempt);
        if (attempt > 1) assert.deepEqual(ctx.previousAttempt?.sonarFindings, [condition]);
        return { branch: 'mock/route', gate: 'GATE_PASSED', attempt, gateFindings: [] };
      },
      async verify() { assert.fail('no verification without degradation'); },
      async report() { return { path: 'report.json', verdicts: {} }; },
    };
    const run = await runPipeline(root, spec, withSonar(workers, async (ctx, target) => {
      if (!target.branch && mode === 'script-forbidden') {
        return { target, status: 'NEEDS_HUMAN', findings: [{ code: 'FORBIDDEN', message: 'HTTP 403' }] };
      }
      if (target.branch && (attempts.length === 1 || mode === 'exhausted')) {
        return { target, status: 'NEEDS_HUMAN', findings: [condition] };
      }
      return environmentGate({ SONAR_MOCK: 'true' })(ctx, target);
    }, { projectKey: 'test' }));
    if (mode === 'script-forbidden') {
      assert.deepEqual(Object.keys(run.steps), ['explore', 'scripts:prepare', 'report']);
      assert.deepEqual(attempts, []);
    } else {
      assert.deepEqual(attempts, [1, 2]);
      assert.equal(run.steps['fix:sample']?.status, mode === 'exhausted' ? 'NEEDS_HUMAN' : 'completed');
    }
  });
}
