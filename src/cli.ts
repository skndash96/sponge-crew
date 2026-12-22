import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { previousHead } from './pipeline/ledger.js';
import { runPipeline } from './pipeline/run.js';
import { tickNightly } from './pipeline/schedule.js';
import { appGit } from './workers/explorer.js';
import { configureSonar } from './workers/gatedWorkers.js';
import { deliveryFromEnvironment } from './workers/prepareScripts.js';
import { createStubWorkers } from './workers/stubWorkers.js';

function numberSetting(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min) {
    throw new Error(`${name} must be an integer >= ${min}`);
  }
  return value;
}

async function main(args: string[]) {
  const [mode] = args;
  if (args.length > 1 || (mode !== undefined && mode !== '--run-now' && mode !== '--tick')) {
    throw new Error('Usage: npm start [-- --run-now|--tick]');
  }
  const appDir = resolve(process.env.CREW_APP_DIR ?? '../sponge-demo-app');
  const root = resolve(process.env.CREW_RUNS_DIR ?? 'runs');
  const settings = {
    probeReps: numberSetting('CREW_PROBE_REPS', 3),
    segmentMs: numberSetting('CREW_SEGMENT_MS', 15 * 60_000),
    discoveryLimit: numberSetting('CREW_DISCOVERY_LIMIT', 4),
    maxFixRetries: numberSetting('MAX_FIX_RETRIES', 3, 0),
    workerSleepMs: numberSetting('CREW_WORKER_SLEEP_MS', 20, 0),
    degradeAtSegment: numberSetting('CREW_DEGRADE_AT_SEGMENT', 3, 0),
  };

  async function run(date: string) {
    const appHead = (await appGit(appDir, 'rev-parse', '--verify', 'HEAD^{commit}')).trim();
    const delivery = deliveryFromEnvironment(process.env);
    const lastAnalyzedSha = process.env.CREW_LAST_ANALYZED_SHA ?? await previousHead(root, date, !!delivery);
    const workers = configureSonar(createStubWorkers(appDir, delivery), process.env);
    const ledger = await runPipeline(root, { date, runId: date, appHead, lastAnalyzedSha, settings }, workers);
    const report = ledger.steps.report;
    if (report?.phase === 'report' && report.result) {
      console.log(`Simulated overnight run: ${join(root, ledger.date, report.result.path)}`);
    }
  }

  if (mode === '--run-now') return run(new Date().toISOString().slice(0, 10));
  if (mode === '--tick') return tickNightly(root, new Date(), run);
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
