import { test, expect } from 'vitest';
import { compare, degraded } from '../src/workers/performance.js';
import type { Sample } from '../src/workers/liveBaseline.js';

function sample(ms: number, rate = 100): Sample {
  return { startedAt: '', finishedAt: '', latencyMs: { p50: ms, p95: ms, p99: ms, mean: ms },
    requests: 100, requestsPerSecond: rate, failureRate: 0, failedChecks: 0,
    profile: { cpuMs: 10, rssBytes: 200, databaseMs: 15, statements: [], queries: 100 } };
}

test('a spike is not sustained degradation and a late pair identifies its detection segment', () => {
  expect(degraded([10, 10, 18, 10].map(ms => sample(ms)))).toBeNull();
  expect(degraded([10, 10, 18, 10, 14, 16].map(ms => sample(ms)))).toBe(6);
});

test('rejects throughput regressions, insufficient data and noisy improvements', () => {
  const baseline = [100, 101, 99].map(ms => sample(ms));
  expect(compare(baseline, [sample(55), sample(54), sample(53)]).improved).toBe(true);
  expect(compare(baseline, [sample(30)]).improved).toBe(false);
  expect(compare(baseline, [sample(45), sample(80), sample(130)]).improved).toBe(false);
  expect(compare(baseline, Array(3).fill(sample(45, 50))).regression).toBe(true);
  expect(compare(baseline, Array(3).fill({ ...sample(30), failedChecks: 1 })).improved).toBe(false);
});
