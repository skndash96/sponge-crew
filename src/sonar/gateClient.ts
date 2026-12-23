export type GateTarget = Readonly<{
  projectKey: string;
  revision: string;
  ceTaskId?: string;
} & ({ branch?: string; pullRequest?: never } | { branch?: never; pullRequest: string })>;

export type GateStatus = 'GATE_PASSED' | 'NEEDS_HUMAN';
export type GateFinding = Readonly<{
  code: 'INVALID_TARGET' | 'MISSING_TASK' | 'NO_MOCK_REPORT' | 'FORBIDDEN' | 'NO_PR_GATE' |
    'REQUEST_FAILED' | 'INVALID_RESPONSE' | 'TASK_FAILED' | 'POLL_EXHAUSTED' |
    'IDENTITY_UNVERIFIED' | 'GATE_FAILED' | 'CONDITION_FAILED';
  message: string;
  metricKey?: string;
  actualValue?: string;
  errorThreshold?: string;
}>;
export interface GateReport {
  readonly status: GateStatus;
  readonly target: GateTarget;
  readonly analysisId?: string;
  readonly findings: readonly GateFinding[];
}
export interface GateClient {
  checkGate(target: GateTarget): Promise<GateReport>;
}
export interface GatePollEvent {
  readonly target: GateTarget;
  readonly phase: 'task' | 'analysis' | 'gate';
  readonly attempt: number;
  readonly state: 'pending' | 'retry';
  readonly delayMs: number;
  readonly httpStatus?: number;
}
export type GateFetch = (url: string, init: RequestInit) => Promise<Pick<Response, 'status' | 'json'>>;
export type GateClientOptions = {
  mode: 'mock';
  reports?: readonly GateReport[];
} | {
  mode: 'real';
  baseUrl: string;
  token?: string;
  fetch?: GateFetch;
  sleep?: (ms: number) => Promise<void>;
  onPoll?: (event: GatePollEvent) => void | Promise<void>;
  onRequest?: (phase: GatePollEvent['phase'], httpStatus?: number) => void | Promise<void>;
  maxAttempts?: number;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  maxAnalysisPages?: number;
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;

class GateProblem extends Error {
  constructor(readonly code: GateFinding['code'], message: string) { super(message); }
}

function integer(value: number, min: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < min || value > 2_147_483_647) throw new RangeError(`Invalid ${name}`);
  return value;
}

export function createGateClient(options: GateClientOptions): GateClient {
  if (options.mode === 'mock') {
    const reports = structuredClone(options.reports ?? []);
    return {
      async checkGate(target) {
        const report = reports.find(({ target: fixture }) => fixture.projectKey === target.projectKey &&
          fixture.revision === target.revision && fixture.branch === target.branch &&
          fixture.pullRequest === target.pullRequest && fixture.ceTaskId === target.ceTaskId);
        return report ? structuredClone(report) : {
          target, status: 'NEEDS_HUMAN', findings: [{ code: 'NO_MOCK_REPORT', message: 'No matching mock gate report.' }],
        };
      },
    };
  }

  const base = new URL(options.baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new TypeError('Expected a Sonar HTTP(S) base URL without credentials, query or fragment.');
  }
  const pathname = base.pathname;
  let end = pathname.length;
  while (end > 0 && pathname[end - 1] === '/') end--;
  base.pathname = `${pathname.slice(0, end)}/`;
  const fetcher = options.fetch ?? globalThis.fetch;
  const { onPoll, onRequest } = options;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const maxAttempts = integer(options.maxAttempts ?? 10, 1, 'maxAttempts');
  const pollIntervalMs = integer(options.pollIntervalMs ?? 1000, 0, 'pollIntervalMs');
  const requestTimeoutMs = integer(options.requestTimeoutMs ?? 10_000, 1, 'requestTimeoutMs');
  const maxAnalysisPages = integer(options.maxAnalysisPages ?? 5, 1, 'maxAnalysisPages');
  const headers = { Accept: 'application/json', ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}) };

  return { async checkGate(input) {
    const target = { ...input };
    let analysisId: string | undefined;
    try {
      if (!nonempty(target.projectKey) || !nonempty(target.revision) ||
          (target.branch !== undefined && !nonempty(target.branch)) ||
          (target.pullRequest !== undefined && !nonempty(target.pullRequest)) ||
          (target.branch !== undefined && target.pullRequest !== undefined)) {
        throw new GateProblem('INVALID_TARGET', 'Expected a project, exact revision and at most one branch or PR selector.');
      }
      const taskId = target.ceTaskId;
      if (!nonempty(taskId)) throw new GateProblem('MISSING_TASK', 'An exact revision check requires a CE task ID.');

      async function wait(phase: GatePollEvent['phase'], attempt: number, state: GatePollEvent['state'], httpStatus?: number) {
        await onPoll?.({ target: { ...target }, phase, attempt, state, delayMs: pollIntervalMs, httpStatus });
        await sleep(pollIntervalMs);
      }

      async function get(phase: GatePollEvent['phase'], api: string, params: Record<string, string>): Promise<unknown> {
        const url = new URL(api, base);
        url.search = new URLSearchParams(params).toString();
        for (let attempt = 1; ; attempt++) {
          let response: Awaited<ReturnType<GateFetch>> | undefined;
          try {
            response = await fetcher(url.href, { headers, redirect: 'error', signal: AbortSignal.timeout(requestTimeoutMs) });
          } catch { /* transport errors can be retried; do not retain request or credential details */ }
          const status = response?.status;
          await onRequest?.(phase, status);
          if (status === 401 || status === 403) throw new GateProblem('FORBIDDEN', `Sonar denied access during ${phase} (HTTP ${status}).`);
          if ((status === 404 || status === 204) && phase === 'gate' && target.pullRequest !== undefined) {
            throw new GateProblem('NO_PR_GATE', 'No quality gate was available for the verified PR analysis.');
          }
          if (response && status === 200) {
            try { return await response.json(); }
            catch { throw new GateProblem('INVALID_RESPONSE', `Invalid JSON during ${phase}.`); }
          }
          const retryable = status === undefined || status === 408 || status === 429 || (status >= 500 && status <= 599);
          if (!retryable || attempt >= maxAttempts) {
            throw new GateProblem('REQUEST_FAILED', `Sonar ${phase} request failed${status === undefined ? '' : ` (HTTP ${status})`}.`);
          }
          await wait(phase, attempt, 'retry', status);
        }
      }

      let candidate: string | undefined;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const task = record(record(await get('task', 'api/ce/task', { id: taskId }))?.task);
        if (!task || task.id !== taskId || task.componentKey !== target.projectKey) {
          throw new GateProblem('IDENTITY_UNVERIFIED', 'CE task did not identify the requested task and project.');
        }
        if (task.status === 'SUCCESS') {
          if (!nonempty(task.analysisId) || (target.pullRequest !== undefined
              ? task.pullRequest !== target.pullRequest
              : task.pullRequest != null || task.branchType === 'PULL_REQUEST' ||
                (target.branch !== undefined && task.branch !== undefined && task.branch !== target.branch))) {
            throw new GateProblem('IDENTITY_UNVERIFIED', 'CE task did not identify an analysis in the requested scope.');
          }
          candidate = task.analysisId;
          break;
        }
        if (task.status !== 'PENDING' && task.status !== 'IN_PROGRESS') {
          throw new GateProblem('TASK_FAILED', 'CE task did not complete successfully.');
        }
        if (attempt < maxAttempts) await wait('task', attempt, 'pending');
      }
      if (!candidate) throw new GateProblem('POLL_EXHAUSTED', 'CE task remained pending after the polling limit.');

      // The task gives the immutable analysis ID, not a trustworthy commit SHA.
      // A branch/PR query only locates revision metadata; never use its first/latest result as proof.
      const scope: Record<string, string> = {};
      if (target.branch !== undefined) scope.branch = target.branch;
      if (target.pullRequest !== undefined) scope.pullRequest = target.pullRequest;
      for (let page = 1; page <= maxAnalysisPages; page++) {
        const result = record(await get('analysis', 'api/project_analyses/search', {
          project: target.projectKey, ...scope, p: String(page), ps: '100',
        }));
        if (!Array.isArray(result?.analyses)) throw new GateProblem('INVALID_RESPONSE', 'Missing analysis history.');
        const matches = result.analyses.map(record).filter((row) => row?.key === candidate);
        if (matches.length) {
          if (matches.length === 1 && matches[0]?.revision === target.revision) analysisId = candidate;
          break;
        }
        const total = record(result.paging)?.total;
        if (result.analyses.length === 0 || (typeof total === 'number' && total <= page * 100) ||
            (typeof total !== 'number' && result.analyses.length < 100)) break;
      }
      if (!analysisId) throw new GateProblem('IDENTITY_UNVERIFIED', 'Could not verify the exact revision for the CE analysis ID.');

      // Deliberately omit branch, PR, and project selectors: they can read a newer analysis.
      const gate = record(record(await get('gate', 'api/qualitygates/project_status', { analysisId }))?.projectStatus);
      if (gate?.status === 'OK') return { target, analysisId, status: 'GATE_PASSED', findings: [] };
      if ((gate?.status === 'NONE' || gate?.status === undefined) && target.pullRequest !== undefined) {
        throw new GateProblem('NO_PR_GATE', 'No quality gate was available for the verified PR analysis.');
      }
      const findings: GateFinding[] = [{ code: 'GATE_FAILED', message: 'Sonar did not report a passing quality gate.' }];
      for (const condition of Array.isArray(gate?.conditions) ? gate.conditions : []) {
        const row = record(condition);
        if (row?.status === 'ERROR' || row?.status === 'WARN') findings.push({
          code: 'CONDITION_FAILED', message: 'A Sonar quality gate condition did not pass.',
          metricKey: text(row.metricKey), actualValue: text(row.actualValue), errorThreshold: text(row.errorThreshold),
        });
      }
      return { target, analysisId, status: 'NEEDS_HUMAN', findings };
    } catch (error) {
      const finding: GateFinding = error instanceof GateProblem ? { code: error.code, message: error.message } :
        { code: 'REQUEST_FAILED', message: 'The gate check could not be completed.' };
      return { target, ...(analysisId ? { analysisId } : {}), status: 'NEEDS_HUMAN', findings: [finding] };
    }
  } };
}
