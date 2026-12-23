import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderCombinedReport, renderReport } from '../scripts/report-html.mjs';

const report = {
  id: 'night-04',
  sha: '37d9559ce7cf29d1e8d110c8b583140d0b3cd1e5',
  status: 'PUBLISHED',
  seconds: 300,
  vus: 5,
  seed: 'small',
  route: { method: 'GET', path: '/api/customers/:id/orders' },
  before: { p95: 49.73, noise: 0.4, requestsPerSecond: 61.23, queriesPerRequest: 42, error: false },
  statements: [{ fingerprint: 'FROM products#f5b44e2f7b16', calls: 5310, totalMs: 2817.65, maxMs: 12.17 }],
  attempts: [{
    explanation: 'Batched <script>alert(1)</script> queries',
    comparison: {
      base: { p95: 49.73, noise: 0.4, requestsPerSecond: 61.23, queriesPerRequest: 42, error: false },
      candidate: { p95: 5.75, noise: 0.4, requestsPerSecond: 438.83, queriesPerRequest: 3, error: false },
      improved: true, regression: false, latencyReduction: 0.8844,
    },
    other: {
      base: { p95: 1.22, noise: 0.2, requestsPerSecond: 2167.12, queriesPerRequest: 1, error: false },
      candidate: { p95: 1.08, noise: 0.2, requestsPerSecond: 2369.31, queriesPerRequest: 1, error: false },
      improved: false, regression: false,
    },
    control: '/api',
  }],
  methodology: 'Median of segment p95s.',
  delivery: {
    status: 'published',
    intent: { branch: 'sponge/fix/abc', paths: ['src/orders.js'] },
    pr: { url: 'https://github.com/skndash96/sponge-demo-app/pull/6' },
    approval: 'abc:def',
  },
};

test('renders a self-contained HTML report with headline numbers and PR link', () => {
  const html = renderReport(report);
  assert.match(html, /^<!doctype html>/);
  assert.ok(!html.includes('http://') && !html.includes('<link') && !html.includes('<script'));
  for (const expected of ['GET /api/customers/:id/orders', '49.73', '5.75', '88.4%', '42', 'No regression',
    'https://github.com/skndash96/sponge-demo-app/pull/6', 'FROM products#f5b44e2f7b16', 'src/orders.js']) {
    assert.ok(html.includes(expected), `Missing ${expected}`);
  }
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'Model text must be escaped');
});

test('handles local-only reports without a delivery block', () => {
  const html = renderReport({ ...report, status: 'LOCAL_ONLY', delivery: undefined, attempts: undefined });
  assert.ok(html.includes('LOCAL_ONLY'));
  assert.ok(html.includes('p95 latency'));
  assert.ok(!html.includes('Draft PR'));
});

test('renders combined night-shift HTML with comparison table, inventory, recovery, and open published card', () => {
  const localRun = {
    ...report,
    id: 'night-01',
    status: 'LOCAL_ONLY',
    route: { id: 'route-1', method: 'GET', path: '/api/admin/dashboard' },
    delivery: undefined,
    attempts: [{
      explanation: 'Local <img src=x onerror=alert(1)> patch',
      comparison: {
        base: { p95: 68.42, noise: 0.4, requestsPerSecond: 142.6, queriesPerRequest: 17, error: false },
        candidate: { p95: 55.31, noise: 0.4, requestsPerSecond: 168.2, queriesPerRequest: 13, error: false },
        improved: false, regression: false, latencyReduction: 0.1916,
      },
      other: {
        base: { p95: 1.22, noise: 0.2, requestsPerSecond: 2167.12, queriesPerRequest: 1, error: false },
        candidate: { p95: 1.08, noise: 0.2, requestsPerSecond: 2369.31, queriesPerRequest: 1, error: false },
        improved: false, regression: false,
      },
      control: '/api',
    }],
  };
  const html = renderCombinedReport({
    schemaVersion: 1,
    generatedAt: '2026-12-23T00:00:00.000Z',
    sourceLog: 'runs/2026-12-22-night-shift/night-shift.log',
    sha: report.sha,
    shas: [report.sha],
    window: { start: '2026-12-22T12:32:00.000Z', end: '2026-12-22T18:54:00.000Z' },
    counts: {
      runs: 2, published: 1, localOnly: 1, stable: 0, needsHuman: 0, other: 0,
      missing: 0, discoveredRoutes: 3, testedRoutes: 2,
    },
    highlights: {
      bestRunId: 'night-04',
      bestRoute: 'GET /api/customers/:id/orders',
      bestP95Reduction: 0.8844,
      totalSqlSavedPerReq: 43,
      prs: ['https://github.com/skndash96/sponge-demo-app/pull/6'],
    },
    inventory: [
      { id: 'route-1', method: 'GET', path: '/api/admin/dashboard', source: 'src/app.js', fixture: null, tested: true, runId: 'night-01', status: 'LOCAL_ONLY' },
      { id: 'route-2', method: 'GET', path: '/api/customers/:id/orders', source: 'src/app.js', fixture: '/api/customers/1/orders', tested: true, runId: 'night-04', status: 'PUBLISHED' },
      { id: 'route-3', method: 'GET', path: '/healthz', source: 'src/app.js', fixture: null, tested: false, runId: null, status: null },
    ],
    recoveryEvents: [
      { runId: 'night-01', type: 'SIGINT', at: '2026-12-22T13:28:55.000Z', checkpoint: '.step-verify-1-segment-2.json' },
    ],
    missingRuns: [],
    runs: [localRun, report],
  });

  assert.match(html, /^<!doctype html>/);
  assert.ok(!html.includes('http://') && !html.includes('<link') && !html.includes('<script'));
  for (const expected of [
    'Night Shift Report',
    '2 / 3',
    '/api/admin/dashboard',
    '/api/customers/:id/orders',
    '/healthz',
    'not targeted',
    '.step-verify-1-segment-2.json',
    'href="#run-night-01"',
    'href="#run-night-04"',
    '&lt;img src=x onerror=alert(1)&gt;',
    '&lt;script&gt;alert(1)&lt;/script&gt;',
  ]) {
    assert.ok(html.includes(expected), `Missing ${expected}`);
  }
  assert.ok(html.includes('id="run-night-04" open'), 'Published route card should be open by default');
  assert.ok(!html.includes('id="run-night-01" open'), 'Local-only route card should start collapsed');
});
