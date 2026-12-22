import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { stepKey, verificationTarget, type Finding, type ReportInput, type RunSpec, type Workers } from './contracts.js';
import { openLedger, resumeDate, withWriter } from './ledger.js';
import { createStepRunner } from './steps.js';

function validateSettings(settings: RunSpec['settings']) {
  for (const [key, value] of Object.entries(settings)) {
    const min = ['maxFixRetries', 'workerSleepMs', 'degradeAtSegment'].includes(key) ? 0 : 1;
    if (!Number.isSafeInteger(value) || value < min) throw new Error(`Invalid run setting: ${key}`);
  }
}

export async function runPipeline(root: string, requested: RunSpec, workers: Workers, clock = () => new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(requested.date)) throw new Error('Invalid run date');
  // Lock selection and execution together, even across midnight.
  return withWriter(root, async () => {
    const date = await resumeDate(root, requested.date);
    const directory = join(root, date);
    await mkdir(join(directory, 'artifacts'), { recursive: true });
    const run = await openLedger(directory, { ...requested, date }, clock);
    const { ledger } = run;
    const { settings } = ledger.spec;
    validateSettings(settings);
    const step = createStepRunner(run, directory, clock);

    const exploration = await step('explore', 'explore', workers.explore);
    const scripts = await step('scripts:prepare', 'scripts:prepare', (ctx) => workers.prepare(ctx, exploration));
    const input: ReportInput = { exploration, scripts, before: [], after: [], discovery: [], fixes: [], verification: [] };
    if (scripts.gate === 'GATE_PASSED' && exploration.endpoints.length > 0) {
      const ids = new Set<string>();
      for (const endpoint of exploration.endpoints) {
        if (ids.has(stepKey(endpoint.id))) throw new Error(`Duplicate endpoint ID: ${endpoint.id}`);
        ids.add(endpoint.id);
      }
      await probe('before');
      const findings = await discover();
      for (const finding of findings) {
        input.fixes.push(await step('fix', `fix:${finding.id}`, (ctx) => workers.fix(ctx, finding)));
      }
      await probe('after');
      for (let segment = 1; segment <= ledger.verifySegmentsTarget; segment++) {
        input.verification.push(await step('soak:verify', `soak:verify:${segment}`,
          (ctx) => workers.verify(ctx, { scripts, segment, fixes: input.fixes })));
      }
    }
    await step('report', 'report', (ctx) => workers.report(ctx, input));
    return ledger;

    async function probe(phase: 'before' | 'after') {
      const prefix = phase === 'before' ? 'probe' : 'probe_after';
      for (let rep = 1; rep <= settings.probeReps; rep++) {
        for (const endpoint of exploration.endpoints) {
          input[phase].push(await step(prefix, `${prefix}:${endpoint.id}:${rep}`,
            (ctx) => workers.probe(ctx, { phase, endpoint, rep, fixes: input.fixes })));
        }
      }
    }

    async function discover() {
      const findings = new Map<string, Finding>();
      for (let segment = 1; segment <= settings.discoveryLimit; segment++) {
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
      return findings.values();
    }
  });
}
