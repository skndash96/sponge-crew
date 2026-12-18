import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readLedger } from './pipeline/ledger.js';
import { runPipeline } from './pipeline/run.js';
import { tickNightly } from './pipeline/schedule.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { appGit } from './workers/explorer.js';
import { createStubWorkers } from './workers/stubWorkers.js';
import { environmentGate, withSonar } from './workers/gatedWorkers.js';
import { deliveryFromEnvironment } from './workers/prepareScripts.js';

function numberSetting(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min) throw new Error(`${name} must be an integer >= ${min}`);
  return value;
}

async function previousHead(root: string, today: string, publishing: boolean): Promise<string | null> {
  const entries = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const date of entries.filter((entry) => /^\d{4}-\d{2}-\d{2}$/.test(entry) && entry < today).sort().reverse()) {
    const ledger = await readLedger(join(root, date));
    const prep = ledger?.steps['scripts:prepare'];
    if (ledger?.steps.report?.status === 'completed' && prep?.phase === 'scripts:prepare' && prep.result?.gate === 'GATE_PASSED' &&
        (!publishing || prep.result.publication === 'unchanged' || prep.result.publication?.startsWith('https://github.com/'))) {
      return ledger.spec.appHead;
    }
  }
  return null;
}

async function main(args: string[]) {
  if (args.length > 1 || (args.length === 1 && !['--run-now', '--tick'].includes(args[0]))) {
    throw new Error('Usage: npm start [-- --run-now|--tick]');
  }
  const appDir = resolve(process.env.CREW_APP_DIR ?? '../sponge-demo-app');
  const root = resolve(process.env.CREW_RUNS_DIR ?? 'runs');
  const settings = {
    probeReps: numberSetting('CREW_PROBE_REPS', 3), segmentMs: numberSetting('CREW_SEGMENT_MS', 15 * 60_000),
    discoveryLimit: numberSetting('CREW_DISCOVERY_LIMIT', 4), maxFixRetries: numberSetting('MAX_FIX_RETRIES', 3, 0),
    workerSleepMs: numberSetting('CREW_WORKER_SLEEP_MS', 20, 0), degradeAtSegment: numberSetting('CREW_DEGRADE_AT_SEGMENT', 3, 0),
  };
  async function run(date: string) {
    const appHead = (await appGit(appDir, 'rev-parse', '--verify', 'HEAD^{commit}')).trim();
    const lastAnalyzedSha = process.env.CREW_LAST_ANALYZED_SHA ?? await previousHead(root, date, process.env.CREW_PUBLISH === 'true');
    const workers = withSonar(createStubWorkers(appDir, deliveryFromEnvironment(process.env)), environmentGate(process.env), {
      projectKey: process.env.SONAR_PROJECT_KEY ?? 'sponge-demo-app',
      scriptTarget(ctx, scripts) {
        const revision = scripts.revision ?? (process.env.SONAR_MOCK === 'false' ? 'unpublished' : ctx.spec.appHead);
        const ceTaskId = process.env.SONAR_REVISION === revision ? process.env.SONAR_CE_TASK_ID : undefined;
        const target = { revision, ceTaskId, projectKey: process.env.SONAR_PROJECT_KEY ?? 'sponge-demo-app' };
        return scripts.pullRequest ? { ...target, pullRequest: scripts.pullRequest } : { ...target, branch: scripts.branch };
      },
    });
    const ledger = await runPipeline(root, { date, runId: date, appHead, lastAnalyzedSha, settings }, workers);
    const report = ledger.steps.report;
    if (report?.phase === 'report' && report.result) console.log(`Simulated overnight run: ${join(root, ledger.date, report.result.path)}`);
  }
  if (args[0] === '--run-now') return run(new Date().toISOString().slice(0, 10));
  if (args[0] === '--tick') { await tickNightly(root, new Date(), run); return; }
  while (true) {
    try { await tickNightly(root, new Date(), run); }
    catch (error) { console.error(`Nightly tick failed: ${error instanceof Error ? error.message : String(error)}`); }
    await sleep(60_000);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(`sponge-crew: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
