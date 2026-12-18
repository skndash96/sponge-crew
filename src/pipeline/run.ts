import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { phases, stepKey, verificationTarget } from './contracts.js';
import type { Context, FixContext, Phase, ReportInput, Results, RunSpec, StepId, Workers } from './contracts.js';
import { logLine, openLedger, resumeDate, withWriter, writeAtomic, writeAtomicText } from './ledger.js';
import type { PhaseStep, Step } from './ledger.js';

const roles = {
  explore: 'explorer', 'scripts:prepare': 'soaker', probe: 'baseliner',
  'soak:discovery': 'soaker', fix: 'fixer', probe_after: 'baseliner',
  'soak:verify': 'soaker', report: 'reporter',
} as const;

export async function runPipeline(root: string, requested: RunSpec, workers: Workers, clock = () => new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(requested.date)) throw new Error('Invalid run date');
  // A root lock keeps selection and execution together even across a date rollover.
  return withWriter(root, async () => {
    const date = await resumeDate(root, requested.date);
    const directory = join(root, date);
    const artifactDir = join(directory, 'artifacts');
    await mkdir(artifactDir, { recursive: true });
    const { ledger, save, log } = await openLedger(directory, { ...requested, date }, clock);
    const spec = ledger.spec;
    for (const [key, value] of Object.entries(spec.settings)) {
      const min = ['maxFixRetries', 'workerSleepMs', 'degradeAtSegment'].includes(key) ? 0 : 1;
      if (!Number.isSafeInteger(value) || value < min) {
        throw new Error(`Invalid run setting: ${key}`);
      }
    }
    let skipped = 0;

    async function step<P extends Phase>(
      phase: P, id: StepId, perform: (ctx: FixContext) => Promise<Results[P]>,
      finalize?: (result: Results[P]) => void,
    ): Promise<Results[P]> {
      const old = ledger.steps[id];
      if (old && old.phase !== phase) throw new Error(`Step phase mismatch: ${id}`);
      const entry = (old ?? { phase, starts: 0, transitions: [], artifacts: [] }) as PhaseStep<P>;
      if (entry.status === 'completed' || entry.status === 'NEEDS_HUMAN') {
        if (!entry.result) throw new Error(`Missing result for terminal step ${id}`);
        if (entry.status === 'completed') skipped++;
        return entry.result as Results[P];
      }
      async function transition(status: Step['status']) {
        entry.status = status;
        entry.transitions.push(status);
        ledger.steps[id] = entry as Step;
        await save();
      }
      if (entry.status === 'failed') throw new Error(`Previously failed step ${id}: ${entry.error}`);
      if (entry.status === 'started' || entry.status === 'interrupted') {
        const willReplay = entry.starts < 2;
        const message = `resumed at step ${phases.indexOf(phase) + 1} of ${phases.length}, skipped ${skipped} finished steps; ${id} interrupted, ${willReplay ? 'rerunning' : 'replay exhausted'}`;
        if (entry.status === 'started') {
          ledger.crashResumeLog.push(logLine(clock(), 'system', message));
          await transition('interrupted');
        }
        await log('system', message);
        if (!willReplay) {
          entry.error = `Replay exhausted for ${id}`;
          await transition('failed');
          throw new Error(entry.error);
        }
      }
      entry.starts++;
      await transition('started');
      await log(roles[phase], `${id} started`);
      const ctx: Context = {
        spec,
        log: (message) => log(roles[phase], message),
        async artifactText(path, text) {
          if (!/^perf\/k6\/[a-zA-Z0-9_-]+\.js$/.test(path)) throw new Error('Invalid script artifact path');
          const relative = `artifacts/${path}`;
          const output = join(directory, relative);
          await mkdir(join(directory, 'artifacts', 'perf', 'k6'), { recursive: true });
          await writeAtomicText(output, text);
          if (!entry.artifacts.includes(relative)) entry.artifacts.push(relative);
          return relative;
        },
        async artifact(name, data) {
          const relative = `artifacts/${id.replaceAll(':', '.')}.${stepKey(name)}.json`;
          await writeAtomic(join(directory, relative), data);
          if (!entry.artifacts.includes(relative)) entry.artifacts.push(relative);
          return relative;
        },
      };
      let result: Results[P];
      try {
        result = await perform({ ...ctx, previousAttempt: entry.attempt, async checkpointAttempt(attempt) {
          if (phase !== 'fix') throw new Error('Only fix steps can checkpoint attempts');
          entry.attempt = attempt;
          await save();
        } });
      } catch (error) {
        entry.error = error instanceof Error ? error.message : String(error);
        await transition('failed');
        await log(roles[phase], `${id} failed: ${entry.error}`);
        throw error;
      }
      entry.result = result as PhaseStep<P>['result'];
      finalize?.(result);
      const status = 'gate' in result && result.gate === 'NEEDS_HUMAN' ? 'NEEDS_HUMAN' : 'completed';
      await transition(status);
      await log(roles[phase], `${id} ${status}`);
      return result;
    }

    const exploration = await step('explore', 'explore', workers.explore);
    const scripts = await step('scripts:prepare', 'scripts:prepare', (ctx) => workers.prepare(ctx, exploration));
    const input: ReportInput = { exploration, scripts, before: [], after: [], discovery: [], fixes: [], verification: [] };
    async function probe(phase: 'before' | 'after') {
      const ids = new Set<string>();
      for (const endpoint of exploration.endpoints) {
        if (ids.has(stepKey(endpoint.id))) throw new Error(`Duplicate endpoint ID: ${endpoint.id}`);
        ids.add(endpoint.id);
      }
      const prefix = phase === 'before' ? 'probe' : 'probe_after';
      for (let rep = 1; rep <= spec.settings.probeReps; rep++) {
        for (const endpoint of exploration.endpoints) {
          input[phase].push(await step(prefix, `${prefix}:${endpoint.id}:${rep}`,
            (ctx) => workers.probe(ctx, { phase, endpoint, rep, fixes: input.fixes })));
        }
      }
    }
    if (scripts.gate === 'GATE_PASSED' && exploration.endpoints.length > 0) {
      await probe('before');
      const findings = new Map<string, Results['soak:discovery']['findings'][number]>();
      for (let segment = 1; segment <= spec.settings.discoveryLimit; segment++) {
        const result = await step('soak:discovery', `soak:discovery:${segment}`,
          (ctx) => workers.discovery(ctx, { scripts, segment, before: input.before }), (sample) => {
            if (sample.degraded) {
              ledger.degradationDetectedAtSegment = segment;
              ledger.verifySegmentsTarget = verificationTarget(segment);
            }
          });
        input.discovery.push(result);
        for (const finding of result.findings) findings.set(stepKey(finding.id), finding);
        if (result.degraded) break;
      }
      for (const finding of findings.values()) input.fixes.push(await step('fix', `fix:${finding.id}`, (ctx) => workers.fix(ctx, finding)));
      await probe('after');
      for (let segment = 1; segment <= ledger.verifySegmentsTarget; segment++) {
        input.verification.push(await step('soak:verify', `soak:verify:${segment}`,
          (ctx) => workers.verify(ctx, { scripts, segment, fixes: input.fixes })));
      }
    }
    await step('report', 'report', (ctx) => workers.report(ctx, input));
    return ledger;
  });
}
