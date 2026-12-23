import { randomBytes } from 'node:crypto';
import { liveRun } from '../src/pipeline/liveRun.js';

const flags = process.argv.slice(2);
if (flags.some(flag => !['--run-now', '--if-changed', '--no-publish'].includes(flag))) {
  throw new Error('Usage: npm start -- [--if-changed] [--no-publish]');
}
if (flags.includes('--no-publish')) {
  process.env.CREW_PUBLISH = 'false';
  delete process.env.CREW_GITHUB_TOKEN;
}
const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
const id = process.env.CREW_RUN_ID || randomBytes(8).toString('hex');
console.log(`Run ID: ${id}`);
try {
  const report = await liveRun(process.env, id, controller.signal, flags.includes('--if-changed'));
  if (report.status === 'NEEDS_HUMAN') process.exitCode = 2;
} catch (error) {
  console.error(controller.signal.aborted ? 'Interrupted; resume with the same run ID' : (error as Error).message);
  process.exitCode = 1;
}
