import type { Workers } from '../pipeline/contracts.js';
import { pause } from './timing.js';

export const probe: Workers['probe'] = async (ctx, { phase, endpoint, rep, fixes }) => {
  await pause(ctx);
  const appliedFixes = phase === 'after'
    ? fixes.filter((fix) => fix.endpoint === endpoint.id && fix.gate === 'GATE_PASSED')
    : [];
  const improved = appliedFixes.length > 0;
  const sample = { endpoint: endpoint.id, rep, latencyMs: (improved ? 70 : 110) + rep, queryCount: improved ? 3 : 12 };
  const evidence = await ctx.artifact('pg-stats', {
    simulated: true, phase, source: 'pg_stat_statements fixture',
    simulatedFixes: appliedFixes.map((fix) => fix.findingId), ...sample,
  });
  const label = phase === 'after' ? 'after probe' : 'probe';
  await ctx.log(`${label} ${endpoint.id} rep ${rep}/${ctx.spec.settings.probeReps} done (simulated)`);
  return { ...sample, evidence };
};
