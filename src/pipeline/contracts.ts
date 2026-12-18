import type { GateFinding } from '../sonar/gateClient.js';

export interface RunSpec {
  readonly runId: string;
  readonly date: string;
  readonly appHead: string;
  readonly lastAnalyzedSha: string | null;
  readonly settings: Readonly<{ probeReps: number; segmentMs: number; discoveryLimit: number; maxFixRetries: number; workerSleepMs?: number; degradeAtSegment?: number }>;
}

export interface Endpoint { id: string; method: string; path: string; source?: string; fixture?: unknown }
export interface Exploration { endpoints: Endpoint[]; files: string[]; previous?: Endpoint[] | null; removed?: Endpoint[]; unresolved?: string[] }
export interface Scripts { candidate: string; gate: 'GATE_PASSED' | 'NEEDS_HUMAN'; revision?: string; branch?: string; pullRequest?: string; publication?: string }
export interface Probe { endpoint: string; rep: number; latencyMs: number; queryCount: number; evidence?: string }
export interface Segment { degraded: boolean; elapsedMs: number }
export interface Finding {
  id: string;
  endpoint: string;
  kind: 'n_plus_one' | 'seq_scan' | 'regression' | 'suspected_leak';
  evidence: string[];
  score?: number;
}
export interface Discovery extends Segment { findings: Finding[] }
export interface FixAttempt { branch: string; pr?: number; attempt: number; gateFindings: string[]; sonarFindings?: readonly GateFinding[] }
export interface Fix extends FixAttempt { gate: 'GATE_PASSED' | 'NEEDS_HUMAN'; findingId?: string; endpoint?: string }
export type Verdict = 'CONFIRMED' | 'NOT_CONFIRMED' | 'NEEDS_HUMAN';
export interface Summary { verdicts: Record<string, Verdict>; path: string }

export interface Results {
  explore: Exploration;
  'scripts:prepare': Scripts;
  probe: Probe;
  'soak:discovery': Discovery;
  fix: Fix;
  probe_after: Probe;
  'soak:verify': Segment;
  report: Summary;
}
export type Phase = keyof Results;
export type StepId = 'explore' | 'scripts:prepare' | `probe:${string}:${number}` |
  `soak:discovery:${number}` | `fix:${string}` | `probe_after:${string}:${number}` |
  `soak:verify:${number}` | 'report';
export interface Context {
  spec: RunSpec;
  artifact(name: string, data: unknown): Promise<string>;
  artifactText(path: string, text: string): Promise<string>;
  log(message: string): Promise<void>;
}
export interface FixContext extends Context {
  previousAttempt: FixAttempt | undefined;
  checkpointAttempt(attempt: FixAttempt): Promise<void>;
}
export interface ReportInput {
  exploration: Exploration;
  scripts: Scripts;
  before: Probe[];
  after: Probe[];
  discovery: Discovery[];
  fixes: Fix[];
  verification: Segment[];
}
export interface Workers {
  explore(ctx: Context): Promise<Exploration>;
  prepare(ctx: Context, input: Exploration): Promise<Scripts>;
  probe(ctx: Context, input: { phase: 'before' | 'after'; endpoint: Endpoint; rep: number; fixes: Fix[] }): Promise<Probe>;
  discovery(ctx: Context, input: { scripts: Scripts; segment: number; before: Probe[] }): Promise<Discovery>;
  fix(ctx: FixContext, finding: Finding): Promise<Fix>;
  verify(ctx: Context, input: { scripts: Scripts; segment: number; fixes: Fix[] }): Promise<Segment>;
  report(ctx: Context, input: ReportInput): Promise<Summary>;
}
export const phases = ['explore', 'scripts:prepare', 'probe', 'soak:discovery', 'fix', 'probe_after', 'soak:verify', 'report'] as const satisfies readonly Phase[];
export function verificationTarget(degradedAt: number | null): number {
  return degradedAt === null ? 0 : 2 * degradedAt;
}

export function stepKey(value: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error(`Invalid step key: ${value}`);
  return value;
}
