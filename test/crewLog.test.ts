import assert from 'node:assert/strict';
import { test } from 'vitest';
import { crewLine, crewMessages, emit, setLogSink, stepAgent } from '../src/pipeline/crewLog.js';

test('canonical log lines carry timestamp, agent and message', () => {
  const at = new Date('2026-12-22T12:32:00.000Z');
  assert.equal(crewLine(crewMessages.runId('night-01'), at), '2026-12-22T12:32:00.000Z crew: Run ID: night-01');
  const lines: string[] = [];
  emit(crewMessages.resume('night-01', '.step-verify-1-segment-2.json'), at, line => lines.push(line));
  assert.deepEqual(lines, ['2026-12-22T12:32:00.000Z crew: resumed night-01 from checkpoint .step-verify-1-segment-2.json']);
});

test('step names map to the agent that performs them', () => {
  assert.equal(stepAgent('pin'), 'explorer');
  assert.equal(stepAgent('explore'), 'explorer');
  assert.equal(stepAgent('baseline'), 'soaker');
  assert.equal(stepAgent('baseline-segment-1'), 'baseliner');
  assert.equal(stepAgent('control-segment-2'), 'baseliner');
  assert.equal(stepAgent('fix-1'), 'fixer');
  assert.equal(stepAgent('verify-1'), 'soaker');
  assert.equal(stepAgent('guard-1-segment-3'), 'baseliner');
  assert.equal(stepAgent('unknown'), 'crew');
});

test('signal, crash and recovery messages share the same emitter', () => {
  const at = new Date('2026-12-22T12:32:00.000Z');
  assert.equal(crewLine(crewMessages.signal('SIGINT'), at), '2026-12-22T12:32:00.000Z crew: received SIGINT; aborting after current checkpoint');
  assert.equal(crewLine(crewMessages.interrupted(), at), '2026-12-22T12:32:00.000Z crew: Interrupted; resume with the same run ID');
  assert.equal(crewLine(crewMessages.kill('night-02', 'guard-1-segment-2'), at),
    '2026-12-22T12:32:00.000Z crew: SIGKILL sent to night-02 during guard-1-segment-2; journal lock released');
  assert.equal(crewLine(crewMessages.replayed('.step-pin.json'), at),
    '2026-12-22T12:32:00.000Z crew: replayed checkpoint .step-pin.json');
});

test('formats remaining crew messages and forwards emitted lines to the log sink', () => {
  const sunk: string[] = [];
  const printed: string[] = [];
  const at = new Date('2026-12-22T12:32:00.000Z');
  setLogSink(line => sunk.push(line));
  try {
    emit(crewMessages.verified('FIXED'), at, line => printed.push(line));
  } finally {
    setLogSink(null);
  }
  assert.deepEqual(sunk, printed);
  assert.deepEqual(crewMessages.primary('/orders'), ['explorer', 'selected primary /orders']);
  assert.deepEqual(crewMessages.control('/health'), ['explorer', 'selected control /health']);
  assert.deepEqual(crewMessages.workload('/orders', 10, 30), ['soaker', 'prepared k6 workload for /orders (10 VUs, 30s segments)']);
  assert.deepEqual(crewMessages.smokePassed(), ['baseliner', 'smoke passed; starting bounded segments']);
  assert.deepEqual(crewMessages.segmentStart('s1', 30, 10), ['baseliner', 's1 started (30s, 10 VUs)']);
  assert.deepEqual(crewMessages.segmentDone('s1', 12.345, 50.67, 2), ['baseliner', 's1 p95 12.35 ms, 50.7 req/s, 2 SQL calls/request']);
  assert.deepEqual(crewMessages.baseline('/orders', 15.2, 4), ['baseliner', 'Baseline /orders: p95 15.20 ms, 4 SQL calls/request']);
  assert.deepEqual(crewMessages.stable('/orders'), ['baseliner', '/orders stable within noise; no fix required']);
  assert.deepEqual(crewMessages.fixProposed(1), ['fixer', 'fix-1: tirion proposed a candidate patch']);
  assert.deepEqual(crewMessages.fixTests(), ['fixer', 'lint and unit tests passed on candidate patch']);
  assert.deepEqual(crewMessages.controlClean('/health'), ['baseliner', 'control /health clean; no regression']);
  assert.deepEqual(crewMessages.pr('https://example.invalid/pr/1'), ['reporter', 'Pull request: https://example.invalid/pr/1']);
});
