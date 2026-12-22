import type { Context, FixAttempt, Scripts, Workers } from '../pipeline/contracts.js';
import { createGateClient, type GateReport, type GateTarget } from '../sonar/gateClient.js';

export type GateCheck = (ctx: Context, target: GateTarget) => Promise<GateReport>;

export function configureSonar(workers: Workers, env: NodeJS.ProcessEnv): Workers {
  const projectKey = env.SONAR_PROJECT_KEY ?? 'sponge-demo-app';
  return withSonar(workers, environmentGate(env), {
    projectKey,
    scriptTarget(ctx, scripts) {
      const revision = scripts.revision ?? (env.SONAR_MOCK === 'false' ? 'unpublished' : ctx.spec.appHead);
      const ceTaskId = env.SONAR_REVISION === revision ? env.SONAR_CE_TASK_ID : undefined;
      const target = { revision, ceTaskId, projectKey };
      return scripts.pullRequest ? { ...target, pullRequest: scripts.pullRequest } : { ...target, branch: scripts.branch };
    },
  });
}

export function environmentGate(env: NodeJS.ProcessEnv): GateCheck {
  return async (ctx, target) => {
    if (env.SONAR_MOCK !== 'false') {
      await ctx.log('Sonar response is simulated (SONAR_MOCK)');
      const client = createGateClient({ mode: 'mock', reports: [{ target, status: 'GATE_PASSED', findings: [] }] });
      return client.checkGate(target);
    }
    if (target.branch?.startsWith('mock/') || target.pullRequest?.startsWith('mock/')) {
      return { target, status: 'NEEDS_HUMAN', findings: [{ code: 'IDENTITY_UNVERIFIED', message: 'Simulated fix has no Cloud analysis; no request sent.' }] };
    }
    return createGateClient({
      mode: 'real', baseUrl: 'https://sonarcloud.io', token: env.SONAR_TOKEN,
      onPoll: (event) => ctx.log(`Sonar ${event.phase} poll ${event.attempt}: ${event.state}`),
      onRequest: (phase, status) => ctx.log(`Sonar ${phase} poll HTTP ${status ?? 'unavailable'}`),
    }).checkGate(target);
  };
}

function failureText(report: GateReport) {
  const conditions = report.findings.filter((finding) => finding.metricKey).map((finding) =>
    `${finding.metricKey} ${finding.actualValue ?? '?'} (threshold ${finding.errorThreshold ?? '?'})`);
  return conditions.length ? conditions.join(', ') : report.findings.map((finding) => finding.message).join('; ');
}

export function withSonar(workers: Workers, check: GateCheck, options: {
  projectKey: string;
  scriptTarget?: (ctx: Context, scripts: Scripts) => GateTarget;
}): Workers {
  return {
    ...workers,
    async prepare(ctx, input) {
      const scripts = await workers.prepare(ctx, input);
      if (scripts.gate === 'NEEDS_HUMAN' || input.endpoints.length === 0) return scripts;
      const target = options.scriptTarget?.(ctx, scripts) ?? { projectKey: options.projectKey, revision: ctx.spec.appHead };
      await ctx.log('Sonar gate poll for script candidate');
      const report = await check(ctx, target);
      await ctx.artifact('sonar-gate', report);
      await ctx.log(`Sonar script gate ${report.status}${report.findings.length ? ` (${failureText(report)})` : ''}`);
      return { ...scripts, gate: report.status };
    },
    async fix(ctx, finding) {
      const total = ctx.spec.settings.maxFixRetries + 1;
      let previous: FixAttempt | undefined = ctx.previousAttempt;
      for (let attempt = previous?.attempt ?? 1; attempt <= total; attempt++) {
        const attemptInput: FixAttempt | undefined = previous && { ...previous, attempt };
        const fix = await workers.fix({ ...ctx, previousAttempt: attemptInput }, finding);
        const target: GateTarget = { projectKey: options.projectKey, branch: fix.branch, revision: ctx.spec.appHead };
        await ctx.log(`${fix.branch} Sonar gate poll (attempt ${attempt}/${total})`);
        const report = await check(ctx, target);
        await ctx.artifact(`sonar-attempt-${attempt}`, report);
        if (report.status === 'GATE_PASSED') {
          await ctx.log(`${fix.branch} Sonar gate PASSED`);
          return { ...fix, attempt, gate: report.status, gateFindings: [] };
        }
        const reason = failureText(report);
        previous = { ...fix, attempt, gateFindings: report.findings.map((finding) => finding.message), sonarFindings: report.findings };
        const retry = attempt < total && report.findings.some((finding) => finding.code === 'GATE_FAILED' || finding.code === 'CONDITION_FAILED');
        await ctx.log(`${fix.branch} Sonar gate FAILED (${reason})${retry ? ` — retrying via simulated Tirion (attempt ${attempt + 1}/${total})` : ' — NEEDS_HUMAN'}`);
        if (!retry) return { ...previous, gate: 'NEEDS_HUMAN' };
        await ctx.checkpointAttempt({ ...previous, attempt: attempt + 1 });
      }
      throw new Error('Invalid persisted fix attempt');
    },
  };
}
