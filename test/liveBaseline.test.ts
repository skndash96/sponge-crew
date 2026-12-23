import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { measurements, runLocalBaseline } from '../src/workers/liveBaseline.js';

const metrics = {
  http_reqs: { count: 10, rate: 5 },
  http_req_duration: { avg: 12, med: 10, 'p(95)': 25, 'p(99)': 31 },
  http_req_failed: { value: 0.1 },
  checks: { passes: 8, fails: 2 },
};

test('rejects unbounded runs and unpinned revisions before creating resources', async () => {
  const input = { repo: '/unused', sha: 'a'.repeat(40), route: { id: 'unused', method: 'GET', path: '/' },
    output: '/unused', seconds: 1, vus: 1, signal: new AbortController().signal };
  for (const settings of [{ seconds: 301 }, { seconds: 0 }, { vus: 6 }, { vus: 1.5 }]) {
    await assert.rejects(runLocalBaseline({ ...input, ...settings }), /Local limits/);
  }
  await assert.rejects(runLocalBaseline({ ...input, segments: 21 }), /segments/);
  await assert.rejects(runLocalBaseline({ ...input, sha: 'main' }), /pinned/);
});

test('baseline uses system Git even when inherited PATH points at a substitute', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'crew-path-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'git'), '#!/bin/sh\necho substitute >&2\nexit 9\n', { mode: 0o700 });
  vi.stubEnv('PATH', root);
  try {
    await assert.rejects(runLocalBaseline({ repo: join(root, 'missing'), sha: 'a'.repeat(40),
      route: { id: 'unused', method: 'GET', path: '/' }, output: root, seconds: 1, vus: 1,
      signal: new AbortController().signal }), /fatal: repository .* does not exist/);
  } finally {
    vi.unstubAllEnvs();
  }
});

test('keeps transport errors and failed response checks distinct', () => {
  assert.deepEqual(measurements({ metrics }), {
    requests: 10, requestsPerSecond: 5, failureRate: 0.1, failedChecks: 2,
    latencyMs: { mean: 12, p50: 10, p95: 25, p99: 31 },
  });
});

test('rejects empty, incomplete or non-finite benchmark measurements', () => {
  assert.throws(() => measurements({ metrics: { ...metrics, http_reqs: { count: 0 } } }), /completed response/);
  assert.throws(() => measurements({ metrics: { ...metrics, checks: { passes: 8, fails: 0 } } }), /completed response/);
  assert.throws(() => measurements({ metrics: { ...metrics, http_req_duration: { avg: NaN } } }), /invalid k6 metric/);
});
