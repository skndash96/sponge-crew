import type { Workers } from '../pipeline/contracts.js';
import { pause } from './timing.js';

export const fix: Workers['fix'] = async (ctx, finding) => {
  await pause(ctx);
  const attempt = ctx.previousAttempt ?? {
    branch: `mock/${ctx.spec.runId}/${finding.id}`, attempt: 1, gateFindings: [],
  };
  await ctx.checkpointAttempt(attempt);
  const result = { ...attempt, simulated: true, findingId: finding.id, endpoint: finding.endpoint, gate: 'GATE_PASSED' } as const;
  await ctx.artifact('draft-pr', { ...result, finding, draft: true, merged: false });
  await ctx.log(`simulated draft PR ${attempt.branch} (no PR was opened)`);
  return result;
};
