import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { nightlyId } from '../src/pipeline/liveJournal.js';
import { liveRun } from '../src/pipeline/liveRun.js';

const env = process.env;
const mode = process.argv[2] ?? '--run-now';
if (!['--run-now', '--tick', '--nightly', '--overnight'].includes(mode)) throw new Error('Unknown live mode');
const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
const { signal } = controller;
const scheduled = mode === '--tick' || mode === '--nightly';
const accelerated = mode === '--overnight';
if (accelerated) console.log('ACCELERATED SIMULATION: 00:00 → 06:00; measurements and timestamps use real elapsed time.');
try {
  let last = '';
  do {
    const id = scheduled ? nightlyId(new Date(), env) : env.CREW_RUN_ID ?? randomUUID();
    if (id !== last) {
      console.log(`Run ID: ${id}`);
      const report = await liveRun(env, id, signal, scheduled);
      if (report.status === 'NEEDS_HUMAN') process.exitCode = 2;
      last = id;
    }
    if (mode !== '--nightly') break;
    await sleep(60000, undefined, { signal });
  } while (!signal.aborted);
} catch (error) {
  console.error(signal.aborted ? 'Interrupted; resume with the same run ID' : (error as Error).message);
  process.exitCode = 1;
}
