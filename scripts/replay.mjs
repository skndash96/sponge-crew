import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const read = async path => JSON.parse(await readFile(path, 'utf8'));
const [mode, dir] = process.argv.slice(2);
if (mode === '--capture') {
  const report = await read(join(dir, 'morning.json'));
  const rows = {};
  for (const name of ['baseline', 'control', `verify-${report.attempts.length}`, `guard-${report.attempts.length}`]) {
    const { result } = await read(join(dir, `.step-${name}.json`));
    assert.equal(result.sha, report.sha);
    rows[name] = result.samples.map(s => ({ startedAt: s.startedAt, finishedAt: s.finishedAt, requests: s.requests,
      requestsPerSecond: s.requestsPerSecond, p95: s.latencyMs.p95, queries: s.profile.queries,
      failureRate: s.failureRate, failedChecks: s.failedChecks }));
  }
  const { sha, route, seconds, vus, attempts, methodology } = report;
  console.log(JSON.stringify({ sha, route: route.path, seconds, vus, attempts, methodology, rows }, null, 2));
} else {
  const data = await read(new URL('./recorded-run.json', import.meta.url));
  const median = values => {
    const ordered = values.sort((a, b) => a - b);
    const mid = Math.floor(ordered.length / 2);
    return (ordered[mid] + ordered[ordered.length - 1 - mid]) / 2;
  };
  const last = data.attempts.at(-1);
  const stages = Object.entries(data.rows);
  const expected = [last.comparison.base, last.other.base, last.comparison.candidate, last.other.candidate];
  console.log('RECORDED EVIDENCE — no live requests or model calls');
  console.log(data.sha, data.route, data.vus, 'VUs,', data.seconds, 'seconds/segment');
  console.log(data.methodology);
  if (mode === '--overnight') console.log('ACCELERATED SIMULATION — six virtual hours, not six hours of traffic');
  for (const [i, [name, rows]] of stages.entries()) {
    assert.ok(rows.length >= 3 && rows.every(s => !s.failureRate && !s.failedChecks && s.requests > 0));
    const p95 = median(rows.map(s => s.p95));
    const sql = median(rows.map(s => s.queries / s.requests));
    const rps = median(rows.map(s => s.requestsPerSecond));
    assert.equal(p95, expected[i].p95);
    assert.equal(sql, expected[i].queriesPerRequest);
    assert.equal(rps, expected[i].requestsPerSecond);
    const label = mode === '--overnight' ? `[sim 0${i * 2}:00] ` : '';
    console.log(`${label}${name} ${rows[0].startedAt} → ${rows.at(-1).finishedAt}: p95 ${p95.toFixed(2)} ms, ${rps.toFixed(1)} req/s, ${sql} SQL calls/request`);
  }
  console.log(last.explanation);
  console.log(`p95 reduction: ${((1 - expected[2].p95 / expected[0].p95) * 100).toFixed(1)}%. Control: ${last.control}.`);
}
