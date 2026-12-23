import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { crewMessages, emit } from '../src/pipeline/crewLog.js';

// Interrupt a child owned by this demo only. Never target a user-supplied PID.
const id = `recovery-${randomUUID()}`;
const dir = join(process.env.CREW_RUNS_DIR ?? 'runs', 'live', id);
const env = { ...process.env, CREW_RUN_ID: id, CREW_PUBLISH: 'false' };
const checkpoint = join(dir, '.step-baseline-segment-1.json');
async function launch(interrupt: boolean) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/live.ts', '--run-now'], {
    stdio: ['ignore', 'pipe', 'inherit'], env,
  });
  let buffer = '';
  child.stdout.on('data', bytes => {
    process.stdout.write(bytes);
    buffer = (buffer + bytes.toString()).slice(-4096);
    if (interrupt && buffer.includes('baseline-segment-2')) {
      emit(crewMessages.kill(id, 'baseline-segment-2'));
      child.kill('SIGKILL');
    }
  });
  const [code, signal] = await once(child, 'close');
  if (interrupt) assert.equal(signal, 'SIGKILL', 'Expected to interrupt segment two');
  else assert.ok(code === 0 || code === 2, 'Resume failed');
}
await launch(true);
const recorded = await stat(checkpoint);
await sleep(1500);
await launch(false);
assert.equal((await stat(checkpoint)).mtimeMs, recorded.mtimeMs);
const report = JSON.parse(await readFile(join(dir, 'morning.json'), 'utf8'));
emit(crewMessages.verified(report.status));
