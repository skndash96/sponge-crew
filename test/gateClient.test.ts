import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createGateClient, type GateClientOptions, type GatePollEvent, type GateReport } from '../src/sonar/gateClient.js';

const target = { projectKey: 'some/project', revision: 'commit-a', ceTaskId: 'task-a' };
const prTarget = { ...target, pullRequest: '42' };
const task = (extra = {}) => ({ task: { id: 'task-a', componentKey: 'some/project', status: 'SUCCESS', analysisId: 'analysis-a', ...extra } });
const history = { analyses: [{ key: 'analysis-b', revision: 'commit-b' }, { key: 'analysis-a', revision: 'commit-a' }] };
const ok = { projectStatus: { status: 'OK' } };

type Reply = [status: number, body?: unknown] | Error;
function harness(replies: Reply[], overrides: Partial<Extract<GateClientOptions, { mode: 'real' }>> = {}) {
  const requests: URL[] = [];
  const delays: number[] = [];
  const polls: GatePollEvent[] = [];
  const auth: (string | null)[] = [];
  const client = createGateClient({
    mode: 'real', baseUrl: 'https://sonar.invalid/prefix/', token: 'test-token',
    fetch: async (url, init) => {
      requests.push(new URL(url));
      auth.push(new Headers(init.headers).get('Authorization'));
      const reply = replies.shift();
      if (!reply || reply instanceof Error) throw reply ?? new Error('Unexpected request');
      return { status: reply[0], json: async () => reply[1] };
    },
    sleep: async (ms) => { delays.push(ms); }, onPoll: (event) => { polls.push(event); },
    maxAttempts: 2, pollIntervalMs: 7, ...overrides,
  });
  return { client, requests, delays, polls, auth };
}

test('CE polling and transport retries precede the gate lookup by exact analysis ID', async () => {
  const { client, requests, delays, polls, auth } = harness([
    [200, task({ status: 'IN_PROGRESS' })], [200, task({ branch: 'feature/x' })], [503], [200, history], [200, ok],
  ]);
  const branchTarget = { ...target, branch: 'feature/x' };
  assert.deepEqual(await client.checkGate(branchTarget), { target: branchTarget, analysisId: 'analysis-a', status: 'GATE_PASSED', findings: [] });
  assert.deepEqual(requests.map((url) => url.pathname), [
    '/prefix/api/ce/task', '/prefix/api/ce/task', '/prefix/api/project_analyses/search',
    '/prefix/api/project_analyses/search', '/prefix/api/qualitygates/project_status',
  ]);
  assert.equal(requests[0].searchParams.get('id'), 'task-a');
  assert.equal(requests[2].searchParams.get('project'), 'some/project');
  assert.equal(requests[2].searchParams.get('branch'), 'feature/x');
  assert.equal(requests[4].search, '?analysisId=analysis-a');
  assert.deepEqual(auth, requests.map(() => 'Bearer test-token'));
  assert.deepEqual(delays, [7, 7]);
  assert.deepEqual(polls.map(({ phase, attempt, state, httpStatus }) => [phase, attempt, state, httpStatus]), [
    ['task', 1, 'pending', undefined], ['analysis', 1, 'retry', 503],
  ]);
});

test('fails closed without CE task or if revision appears under a different analysis', async () => {
  const { client, requests } = harness([[200, task()], [200, { analyses: [
    { key: 'another-analysis', revision: 'commit-a' }, { key: 'analysis-a', revision: 'commit-other' },
  ] }]]);
  assert.equal((await client.checkGate({ ...target, ceTaskId: undefined })).findings[0].code, 'MISSING_TASK');
  assert.equal(requests.length, 0);
  assert.equal((await client.checkGate(target)).findings[0].code, 'IDENTITY_UNVERIFIED');
  assert.equal(requests.length, 2);
});

test('403 and absent PR gate are distinct human decisions and never fall back to latest', async () => {
  for (const [reply, expected] of [ [[403], 'FORBIDDEN'], [[404], 'NO_PR_GATE'],
    [[200, { projectStatus: { status: 'NONE' } }], 'NO_PR_GATE'],
  ] as const) {
    const { client, requests } = harness([[200, task({ pullRequest: '42' })], [200, history], [...reply]]);
    const report = await client.checkGate(prTarget);
    assert.equal(report.status, 'NEEDS_HUMAN');
    assert.equal(report.findings[0].code, expected);
    assert.equal(requests[1].searchParams.get('pullRequest'), '42');
    assert.equal(requests[2].search, '?analysisId=analysis-a');
    assert.equal(requests.length, 3);
  }
});

test('a PR requires a CE task linked to that PR before consulting history', async () => {
  const { client, requests } = harness([[200, task()]]);
  assert.equal((await client.checkGate(prTarget)).findings[0].code, 'IDENTITY_UNVERIFIED');
  assert.equal(requests.length, 1);
});

test('reports failed conditions from a verified gate on a later history page', async () => {
  const { client, requests } = harness([[200, task()], [200, { analyses: [], paging: { total: 101 } }]]);
  // Empty pages are not trusted to indicate any analysis; simulate a filled first page separately.
  assert.equal((await client.checkGate(target)).status, 'NEEDS_HUMAN');
  assert.equal(requests.length, 2);
  const paged = harness([[200, task()], [200, { analyses: [{ key: 'analysis-b' }], paging: { total: 101 } }], [200, history],
    [200, { projectStatus: { status: 'ERROR', conditions: [{ status: 'ERROR', metricKey: 'new_coverage', actualValue: '20', errorThreshold: '80' }] } }]]);
  const report = await paged.client.checkGate(target);
  assert.equal(paged.requests[2].searchParams.get('p'), '2');
  assert.equal(report.status, 'NEEDS_HUMAN');
  assert.deepEqual(report.findings.map(({ code, metricKey, actualValue, errorThreshold }) => [code, metricKey, actualValue, errorThreshold]), [
    ['GATE_FAILED', undefined, undefined, undefined], ['CONDITION_FAILED', 'new_coverage', '20', '80'],
  ]);
});

test('bounds pending polling and request retries independently', async () => {
  const pending = harness([[200, task({ status: 'PENDING' })], [200, task({ status: 'IN_PROGRESS' })]]);
  assert.equal((await pending.client.checkGate(target)).findings[0].code, 'POLL_EXHAUSTED');
  assert.deepEqual(pending.delays, [7]);
  const retry = harness([new Error('private transport diagnostics'), [429]]);
  assert.equal((await retry.client.checkGate(target)).findings[0].code, 'REQUEST_FAILED');
  assert.deepEqual(retry.delays, [7]);
});

test('mock reports are deterministic, isolated, and fail closed for unspecified targets', async () => {
  const fixture: GateReport = { target, analysisId: 'fake', status: 'GATE_PASSED', findings: [] };
  const client = createGateClient({ mode: 'mock', reports: [fixture] });
  const first = await client.checkGate(target);
  assert.deepEqual(first, fixture);
  assert.notEqual(first, await client.checkGate(target));
  assert.equal((await client.checkGate(prTarget)).findings[0].code, 'NO_MOCK_REPORT');
});
