import assert from 'node:assert/strict';
import { test } from 'vitest';
import { crewLine, crewMessages, emit, stepAgent } from '../src/pipeline/crewLog.js';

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
