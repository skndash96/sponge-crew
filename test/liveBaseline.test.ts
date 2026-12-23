import assert from 'node:assert/strict';
import { test } from 'vitest';
import { measurements } from '../src/workers/liveBaseline.js';

const metrics = {
  http_reqs: { count: 10, rate: 5 },
  http_req_duration: { avg: 12, med: 10, 'p(95)': 25, 'p(99)': 31 },
  http_req_failed: { value: 0.1 },
  checks: { passes: 8, fails: 2 },
};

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
