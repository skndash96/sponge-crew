import type { Sample } from './liveBaseline.js';

export function median(values: number[]) {
  if (!values.length || !values.every(Number.isFinite)) throw new Error('Missing measurements');
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return (sorted[mid] + sorted[sorted.length - 1 - mid]) / 2;
}

export function degraded(samples: Pick<Sample, 'latencyMs'>[]) {
  if (samples.length < 4) return null;
  const limit = 1.3 * median(samples.slice(0, 2).map(row => row.latencyMs.p95));
  for (let i = 3; i < samples.length; i++) {
    if (samples[i - 1].latencyMs.p95 > limit && samples[i].latencyMs.p95 > limit) return i + 1;
  }
  return null;
}

export function summarize(rows: Sample[]) {
  const latency = rows.map(row => row.latencyMs.p95);
  const p95 = median(latency);
  return { p95, noise: median(latency.map(ms => Math.abs(ms - p95))),
    requestsPerSecond: median(rows.map(row => row.requestsPerSecond)),
    queriesPerRequest: median(rows.map(row => row.profile.queries / row.requests)),
    error: rows.some(row => row.failedChecks || row.failureRate || row.requests < 10) };
}

export function compare(before: Sample[], after: Sample[]) {
  const base = summarize(before);
  const candidate = summarize(after);
  const gain = base.p95 - candidate.p95;
  const regression = base.error || candidate.error || candidate.requestsPerSecond < base.requestsPerSecond * 0.9 ||
    candidate.p95 > base.p95 * 1.1 || !!degraded(after);
  const improved = !regression && Math.min(before.length, after.length) >= 3 && gain >= 0.15 * base.p95 &&
    gain > 2 * Math.max(base.noise, candidate.noise);
  return { base, candidate, regression, improved, latencyReduction: gain / base.p95 };
}
