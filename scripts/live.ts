import { randomBytes } from 'node:crypto';
import { liveRun } from '../src/pipeline/liveRun.js';
import { isMasterRunId, runMaster } from '../src/pipeline/masterRun.js';
import { crewMessages, emit } from '../src/pipeline/crewLog.js';

const flags = process.argv.slice(2);
if (flags.some(flag => !['--run-now', '--if-changed', '--no-publish'].includes(flag))) {
  throw new Error('Usage: npm start -- [--if-changed] [--no-publish]');
}
if (flags.includes('--no-publish')) {
  process.env.CREW_PUBLISH = 'false';
  delete process.env.CREW_GITHUB_TOKEN;
}
const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    emit(crewMessages.signal(signal));
    controller.abort();
  });
}
const ifChanged = flags.includes('--if-changed');
const envRunId = process.env.CREW_RUN_ID || undefined;
const singleMode = Boolean(process.env.CREW_ROUTE_ID) || (envRunId !== undefined && !isMasterRunId(envRunId));

try {
  if (singleMode) {
    const id = envRunId || randomBytes(8).toString('hex');
    emit(crewMessages.runId(id));
    const report = await liveRun(process.env, id, controller.signal, ifChanged);
    if (report.status === 'NEEDS_HUMAN') process.exitCode = 2;
  } else {
    const result = await runMaster(process.env, controller.signal, { ifChanged, id: envRunId });
    if (result.status === 'NEEDS_HUMAN') process.exitCode = 2;
  }
} catch (error) {
  if (controller.signal.aborted) emit(crewMessages.interrupted(), undefined, console.error);
  else console.error((error as Error).message);
  process.exitCode = 1;
}
