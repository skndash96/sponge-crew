import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { appGit } from '../workers/explorer.js';
import { parseInventory, readRouteInventory, type InventoryRoute } from '../workers/routeInventory.js';
import { analyzeWithTirion } from '../workers/tirionExplorer.js';
import { runLocalBaseline, type Step } from '../workers/liveBaseline.js';
import { compare, summarize } from '../workers/performance.js';
import { repair } from '../workers/liveFixer.js';
import { publishCombined } from '../workers/combinedPublisher.js';
import { writeAtomic } from './ledger.js';
import { withJournal } from './liveJournal.js';
import { crewMessages, emit } from './crewLog.js';
import type { Sample } from '../workers/liveBaseline.js';

function limit(value: string | undefined, fallback: number, max: number) {
  const number = Number(value ?? fallback);
  if (!Number.isInteger(number) || number < 1 || number > max) throw new Error(`Expected integer within 1–${max}`);
  return number;
}

export interface LiveRunOptions {
  skipLastUpdate?: boolean;
  lastAnalyzedSha?: string | null;
}

async function discover(repo: string, sha: string, env: NodeJS.ProcessEnv, lastAnalyzedSha: string | null = null) {
  if (!env.CREW_INVENTORY_LEDGER) {
    return (await readRouteInventory({ appRepo: repo, appHead: sha, lastAnalyzedSha },
      input => analyzeWithTirion(input, env.CREW_EXPLORER_CONFIG_SET))).inventory;
  }
  const ledger = JSON.parse(await readFile(env.CREW_INVENTORY_LEDGER, 'utf8'));
  const step = ledger.steps?.explore;
  if (ledger.spec?.appHead !== sha || step?.status !== 'completed' || step.result?.appHead !== sha) {
    throw new Error('Saved exploration must be completed at the pinned SHA');
  }
  return parseInventory(step.result.inventory);
}

export async function liveRun(
  env: NodeJS.ProcessEnv,
  id: string,
  signal: AbortSignal,
  ifChanged = false,
  options: LiveRunOptions = {},
) {
  const root = resolve(env.CREW_RUNS_DIR ?? 'runs', 'live');
  return withJournal(root, id, async (checkpoint, dir) => {
    const step: Step = (name, action) => checkpoint(name, async () => {
      signal.throwIfAborted();
      emit(crewMessages.step(name));
      const segment = /segment-\d+$/.test(name);
      const seconds = Number(env.CREW_BENCH_SECONDS ?? 3);
      const vus = Number(env.CREW_BENCH_VUS ?? 2);
      if (segment) emit(crewMessages.segmentStart(name, seconds, vus));
      const result = await action();
      if (segment && result && typeof result === 'object' && 'latencyMs' in result) {
        const sample = result as unknown as Sample;
        emit(crewMessages.segmentDone(name, sample.latencyMs.p95, sample.requestsPerSecond,
          sample.profile.queries / sample.requests));
      }
      return result;
    });
    const spec = await step('pin', async () => {
      const repo = resolve(env.CREW_APP_DIR ?? '../sponge-demo-app');
      const sha = (await appGit(repo, 'rev-parse', 'HEAD^{commit}')).trim();
      const last = ifChanged ? await readFile(join(root, 'last.json'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '{}';
      }) : '{}';
      return { repo, sha, skip: JSON.parse(last).sha === sha, seconds: limit(env.CREW_BENCH_SECONDS, 3, 300),
        vus: limit(env.CREW_BENCH_VUS, 2, 5), segments: limit(env.CREW_LIVE_SEGMENTS, 4, 10),
        retries: limit(env.CREW_FIX_ATTEMPTS, 1, 3), routeId: env.CREW_ROUTE_ID, saved: !!env.CREW_INVENTORY_LEDGER };
    });
    const { repo, sha, seconds, vus } = spec;
    emit(crewMessages.pinned(sha));
    const finish = async (status: string, details: object) => {
      emit(crewMessages.review());
      const report = { id, sha, status, seconds, vus, ...details };
      await writeAtomic(join(dir, 'morning.json'), report);
      if (ifChanged && !options.skipLastUpdate && ['PUBLISHED', 'STABLE', 'LOCAL_ONLY'].includes(status)) {
        await writeAtomic(join(root, 'last.json'), { sha });
      }
      emit(crewMessages.report(status, join(dir, 'morning.json')));
      return report;
    };
    if (spec.skip) return finish('UNCHANGED', {});
    const routes = await step('explore', () => discover(repo, sha, env, options.lastAnalyzedSha ?? null));
    emit(crewMessages.inventory(routes.length, sha));
    const eligible = routes.filter(r => r.method === 'GET' && (r.fixture || !/[:{[]/.test(r.path)));
    const primary = spec.routeId ? eligible.find(r => r.id === spec.routeId) : eligible.find(r => r.fixture) ?? eligible[0];
    if (!primary) return finish('NEEDS_HUMAN', { reason: 'No eligible GET route' });
    emit(crewMessages.primary(primary.path));
    const control = eligible.find(r => r.id !== primary.id && !r.fixture);
    if (control) emit(crewMessages.control(control.path));
    const measure = (name: string, route: InventoryRoute, segments: number, files?: Record<string, string>) => step(name, async () => {
      emit(crewMessages.workload(route.path, vus, seconds));
      const output = join(dir, name);
      await mkdir(output, { recursive: true });
      return runLocalBaseline({ repo, sha, route, seconds, vus, signal, files, segments, output,
        adaptive: name === 'baseline', checkpoint: (key, action) => step(`${name}-${key}`, action) });
    });
    const baseline = await measure('baseline', primary, spec.segments);
    const before = summarize(baseline.samples);
    const evidence = { route: primary, before, degradationAt: baseline.degradationAt, statements: baseline.profile.statements };
    emit(crewMessages.baseline(primary.path, before.p95, before.queriesPerRequest));
    if (!baseline.degradationAt && before.queriesPerRequest < 5 && before.p95 < 100) {
      emit(crewMessages.stable(primary.path));
      return finish('STABLE', evidence);
    }
    if (baseline.samples.length < 3 || before.error || !control) return finish('NEEDS_HUMAN', { ...evidence, reason: 'Insufficient baseline or control' });
    const reference = await measure('control', control, 3);
    const attempts: object[] = [];
    for (let i = 1; i <= spec.retries; i++) {
      const fix = await step(`fix-${i}`, () => repair({ repo, sha, evidence: { ...evidence, attempts }, signal }));
      emit(crewMessages.fixProposed(i));
      emit(crewMessages.fixTests());
      const verify = await measure(`verify-${i}`, primary, baseline.degradationAt ? 2 * baseline.degradationAt : spec.segments, fix.files);
      const comparison = compare(baseline.samples, verify.samples);
      const guard = await measure(`guard-${i}`, control, 3, fix.files);
      const other = compare(reference.samples, guard.samples);
      emit(crewMessages.controlClean(control.path));
      const explanation = fix.explanation.split(/No files were edited and no commands were run\.|\nCarry out in:/)[0].trim();
      attempts.push({ explanation, comparison, control: control.path, other });
      if (!comparison.improved || other.regression) continue;
      const summary = { sha, seconds, vus, seed: baseline.seed, ...evidence, attempts,
        methodology: 'Median of segment p95s; smoke then bounded k6 on fresh small seeds. SQL calls measured at db.query.',
        baselineSegments: baseline.samples.length, verificationSegments: verify.samples.length };
      const workload = await readFile(join(dir, 'baseline/workload.js'), 'utf8');
      if (workload !== await readFile(join(dir, `verify-${i}/workload.js`), 'utf8')) throw new Error('Workload changed during verification');
      const files = { ...fix.files, [baseline.script.path]: workload, 'perf/reports/summary.json': JSON.stringify(summary, null, 2) + '\n' };
      const delivery = await publishCombined({ repo, sha, files }, env);
      if (delivery.status === 'published') emit(crewMessages.pr(delivery.pr.url));
      return finish(delivery.status === 'published' ? 'PUBLISHED' : 'LOCAL_ONLY', { ...summary, delivery });
    }
    return finish('NEEDS_HUMAN', { ...evidence, attempts });
  });
}
