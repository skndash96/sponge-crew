import type { Probe, ReportInput, Verdict, Workers } from '../pipeline/contracts.js';
import { pause } from './timing.js';

const average = (samples: Probe[]) => samples.reduce((sum, sample) => sum + sample.latencyMs, 0) / samples.length;

function summary(input: ReportInput, findingCount: number): string {
  if (input.scripts.gate !== 'GATE_PASSED') return 'Script gate blocked the simulated run.';
  if (!input.exploration.endpoints.length) return input.exploration.unresolved?.length
    ? 'No verified affected routes; see unresolved route evidence.' : 'No affected API endpoints.';
  return findingCount ? `${findingCount} simulated findings reviewed.` : 'No degradation detected in the simulated discovery window.';
}

function classify(gatePassed: boolean, beforeMean: number | null, afterMean: number | null, verification: ReportInput['verification']): Verdict {
  if (!gatePassed || beforeMean === null || afterMean === null || verification.length === 0) return 'NEEDS_HUMAN';
  return afterMean < beforeMean && verification.every((segment) => !segment.degraded) ? 'CONFIRMED' : 'NOT_CONFIRMED';
}

function compareFindings(input: ReportInput) {
  const findings = new Map(input.discovery.flatMap((segment) => segment.findings).map((finding) => [finding.id, finding]));
  return [...findings.values()].map((finding) => {
    const fix = input.fixes.find((item) => item.findingId === finding.id);
    const before = input.before.filter((sample) => sample.endpoint === finding.endpoint);
    const after = input.after.filter((sample) => sample.endpoint === finding.endpoint);
    const paired = before.length > 0 && before.length === after.length && before.every((sample, i) => after[i].rep === sample.rep);
    const beforeMeanMs = paired ? average(before) : null;
    const afterMeanMs = paired ? average(after) : null;
    const verdict = classify(fix?.gate === 'GATE_PASSED', beforeMeanMs, afterMeanMs, input.verification);
    return { finding, verdict, beforeMeanMs, afterMeanMs, probeEvidence: [...before, ...after].map((sample) => sample.evidence) };
  });
}

export const report: Workers['report'] = async (ctx, input) => {
  await pause(ctx);
  const comparisons = compareFindings(input);
  const verdicts = Object.fromEntries(comparisons.map(({ finding, verdict }) => [finding.id, verdict]));
  const path = await ctx.artifact('morning-summary', {
    title: 'Sponge Crew morning summary (simulation only)',
    date: ctx.spec.date,
    summary: summary(input, comparisons.length),
    scriptPlan: input.scripts,
    unresolvedRoutes: input.exploration.unresolved ?? [],
    comparisons,
    verificationSegments: input.verification.length,
    simulatedPrs: input.fixes.map((fix) => ({
      branch: fix.branch, findingId: fix.findingId, gate: fix.gate, retries: Math.max(0, fix.attempt - 1),
    })),
  });
  await ctx.log(`morning summary written to ${path} (simulated)`);
  return { verdicts, path };
};
