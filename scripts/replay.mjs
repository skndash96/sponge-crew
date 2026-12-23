import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { findLatestLog } from './shift-report.mjs';

const args = process.argv.slice(2);
const summaryOnly = args.includes('--summary-only');
const given = args.find(arg => !arg.startsWith('--')) || process.env.CREW_RUN_ID;
const runsRoot = resolve(process.env.CREW_RUNS_DIR ?? 'runs');

if (!summaryOnly) {
  const logPath = await findLatestLog(runsRoot);
  if (!logPath) {
    console.error('No matching log. Run npm start first.');
    process.exitCode = 1;
    process.exit();
  }
  const requested = Number(process.env.DEMO_DELAY ?? 80);
  const delay = Number.isFinite(requested) && requested >= 0 ? Math.min(requested, 5000) : 80;
  const lines = (await readFile(logPath, 'utf8')).split('\n').filter(Boolean);
  for (const line of lines) {
    process.stdout.write(`${line}\n`);
    if (delay) await sleep(delay);
  }
  process.exit();
}

const root = join(runsRoot, 'live');
let reportPath;
if (given) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(given)) throw new Error('Invalid run ID');
  reportPath = join(root, given, 'morning.json');
} else {
  let latest = '';
  let mtime = 0;
  for (const name of await readdir(root).catch(() => [])) {
    const candidate = join(root, name, 'morning.json');
    const info = await stat(candidate).catch(() => null);
    if (info?.isFile() && info.mtimeMs > mtime) {
      mtime = info.mtimeMs;
      latest = candidate;
    }
  }
  if (!latest) {
    console.error('No matching report. Run npm start first.');
    process.exitCode = 1;
    process.exit();
  }
  reportPath = latest;
}

const read = async path => JSON.parse(await readFile(path, 'utf8'));
const median = values => {
  const ordered = [...values].sort((a, b) => a - b);
  const mid = Math.floor(ordered.length / 2);
  return (ordered[mid] + ordered[ordered.length - 1 - mid]) / 2;
};

const report = await read(reportPath);
const dir = reportPath.slice(0, -'morning.json'.length);
const { sha, route, seconds, vus, methodology, attempts = [], status } = report;
console.log('RECORDED EVIDENCE — no live requests or model calls');
console.log(`${sha} ${typeof route === 'string' ? route : route?.path ?? '(no route)'} ${vus} VUs, ${seconds} seconds/segment`);
if (methodology) console.log(methodology);

const stages = ['baseline', 'control'];
if (attempts.length) stages.push(`verify-${attempts.length}`, `guard-${attempts.length}`);
const last = attempts.at(-1);
const expected = last ? [last.comparison.base, last.other.base, last.comparison.candidate, last.other.candidate] : [];

for (const [i, name] of stages.entries()) {
  const step = await read(join(dir, `.step-${name}.json`)).catch(() => null);
  const rows = step?.result?.samples;
  if (!Array.isArray(rows) || rows.length === 0) continue;
  assert.ok(rows.every(s => !s.failureRate && !s.failedChecks && s.requests > 0), `Invalid samples in ${name}`);
  const p95 = median(rows.map(s => s.latencyMs.p95));
  const sql = median(rows.map(s => s.profile.queries / s.requests));
  const rps = median(rows.map(s => s.requestsPerSecond));
  if (expected[i]) {
    assert.equal(p95, expected[i].p95);
    assert.equal(sql, expected[i].queriesPerRequest);
    assert.equal(rps, expected[i].requestsPerSecond);
  }
  console.log(`${name} ${rows[0].startedAt} → ${rows.at(-1).finishedAt}: p95 ${p95.toFixed(2)} ms, ${rps.toFixed(1)} req/s, ${sql} SQL calls/request`);
}

if (last?.explanation) console.log(last.explanation);
if (last?.comparison) {
  const reduction = (1 - last.comparison.candidate.p95 / last.comparison.base.p95) * 100;
  console.log(`p95 reduction: ${reduction.toFixed(1)}%. Control: ${last.control}.`);
}
if (status && status !== 'PUBLISHED' && status !== 'LOCAL_ONLY') console.log(`Status: ${status}`);
