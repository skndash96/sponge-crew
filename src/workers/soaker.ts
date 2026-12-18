import type { Finding, Workers } from '../pipeline/contracts.js';
import { prepareAppScripts, type ScriptDelivery } from './prepareScripts.js';
import { pause } from './timing.js';

const kinds = ['n_plus_one', 'seq_scan', 'regression', 'suspected_leak'] as const;

export function createSoaker(appDir: string, delivery?: ScriptDelivery): Pick<Workers, 'prepare' | 'discovery' | 'verify'> {
  return {
    async prepare(ctx, exploration) {
      await pause(ctx);
      return prepareAppScripts(ctx, appDir, exploration, delivery);
    },
    discovery,
    verify,
  };
}

const discovery: Workers['discovery'] = async (ctx, { scripts, segment, before }) => {
  await pause(ctx);
  const degraded = segment === (ctx.spec.settings.degradeAtSegment ?? 3);
  const elapsedMs = ctx.spec.settings.segmentMs;
  const k6 = await ctx.artifact('k6-output', {
    simulated: true, phase: 'discovery', segment, elapsedMs, p95Ms: degraded ? 240 : 120, scripts: scripts.candidate,
  });
  const start = { timing: 'before', meanQueryMs: 5, sequentialScans: 2, retainedMb: 32 };
  const during = { timing: 'during', meanQueryMs: degraded ? 20 : 6, sequentialScans: degraded ? 40 : 3, retainedMb: degraded ? 60 : 36 };
  const end = { timing: 'after', meanQueryMs: degraded ? 14 : 5, sequentialScans: degraded ? 36 : 2, retainedMb: degraded ? 56 : 32 };
  const pg = await ctx.artifact('pg-stats', { simulated: true, snapshots: [start, during, end] });
  const endpoints = [...new Set(before.map((sample) => sample.endpoint))];
  const findings = degraded && endpoints.length ? kinds.map((kind, index): Finding => {
    const endpoint = endpoints[index % endpoints.length];
    const samples = before.filter((sample) => sample.endpoint === endpoint);
    const ratios: Record<typeof kind, number> = {
      n_plus_one: Math.max(...samples.map((sample) => sample.queryCount)) / 3,
      seq_scan: during.sequentialScans / start.sequentialScans,
      regression: during.meanQueryMs / start.meanQueryMs,
      suspected_leak: end.retainedMb / start.retainedMb,
    };
    return {
      id: `${endpoint}-${kind}`, endpoint, kind, score: ratios[kind],
      evidence: [k6, pg, ...samples.flatMap((sample) => sample.evidence ? [sample.evidence] : [])],
    };
  }).sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.id.localeCompare(b.id)) : [];
  await ctx.log(`discovery segment ${segment}: ${degraded ? 'fixture degradation detected' : 'stable fixture'}`);
  return { degraded, elapsedMs, findings };
};

const verify: Workers['verify'] = async (ctx, { scripts, segment, fixes }) => {
  await pause(ctx);
  const degraded = fixes.some((fix) => fix.gate !== 'GATE_PASSED');
  const elapsedMs = ctx.spec.settings.segmentMs;
  await ctx.artifact('k6-output', {
    simulated: true, phase: 'verify', segment, elapsedMs, p95Ms: degraded ? 240 : 95, scripts: scripts.candidate,
  });
  await ctx.artifact('pg-stats', { simulated: true, snapshots: [
    { timing: 'before', meanQueryMs: 5 },
    { timing: 'during', meanQueryMs: degraded ? 20 : 5 },
    { timing: 'after', meanQueryMs: 5 },
  ] });
  await ctx.log(`verification segment ${segment}: ${degraded ? 'degraded fixture' : 'stable fixture'}`);
  return { degraded, elapsedMs };
};
