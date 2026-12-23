export type Agent = 'crew' | 'explorer' | 'soaker' | 'baseliner' | 'fixer' | 'reporter';
export type CrewEvent = readonly [Agent, string];

export function stepAgent(name: string): Agent {
  if (name === 'pin' || name === 'explore') return 'explorer';
  if (name.startsWith('fix-')) return 'fixer';
  if (/segment/.test(name)) return 'baseliner';
  if (/^(baseline|control|verify-|guard-)/.test(name)) return 'soaker';
  return 'crew';
}

export function event(agent: Agent, text: string): CrewEvent {
  return [agent, text] as const;
}

export function crewLine([agent, text]: CrewEvent, at: Date = new Date()): string {
  return `${at.toISOString()} ${agent}: ${text}`;
}

let logSink: ((line: string) => void) | null = null;

export function setLogSink(sink: ((line: string) => void) | null): void {
  logSink = sink;
}

export function emit(entry: CrewEvent, at?: Date, out: (line: string) => void = console.log): void {
  const line = crewLine(entry, at);
  out(line);
  logSink?.(line);
}

export const crewMessages = {
  runId: (id: string) => event('crew', `Run ID: ${id}`),
  step: (name: string) => event(stepAgent(name), name),
  resume: (id: string, checkpoint: string) => event('crew', `resumed ${id} from checkpoint ${checkpoint}`),
  replayed: (checkpoint: string) => event('crew', `replayed checkpoint ${checkpoint}`),
  signal: (name: string) => event('crew', `received ${name}; aborting after current checkpoint`),
  interrupted: () => event('crew', 'Interrupted; resume with the same run ID'),
  kill: (id: string, step: string) => event('crew', `SIGKILL sent to ${id} during ${step}; journal lock released`),
  verified: (status: string) => event('crew', `Verified: first segment retained, run resumed, report status ${status}`),
  pinned: (sha: string) => event('explorer', `pinned app ${sha}`),
  inventory: (count: number, sha: string) => event('explorer', `tirion route inventory confirmed ${count} routes at ${sha.slice(0, 12)}`),
  primary: (path: string) => event('explorer', `selected primary ${path}`),
  control: (path: string) => event('explorer', `selected control ${path}`),
  workload: (path: string, vus: number, seconds: number) => event('soaker', `prepared k6 workload for ${path} (${vus} VUs, ${seconds}s segments)`),
  smokePassed: () => event('baseliner', 'smoke passed; starting bounded segments'),
  segmentStart: (name: string, seconds: number, vus: number) => event('baseliner', `${name} started (${seconds}s, ${vus} VUs)`),
  segmentDone: (name: string, p95: number, rps: number, qpr: number) =>
    event('baseliner', `${name} p95 ${p95.toFixed(2)} ms, ${rps.toFixed(1)} req/s, ${qpr} SQL calls/request`),
  baseline: (path: string, p95: number, qpr: number) => event('baseliner', `Baseline ${path}: p95 ${p95.toFixed(2)} ms, ${qpr} SQL calls/request`),
  stable: (path: string) => event('baseliner', `${path} stable within noise; no fix required`),
  fixProposed: (n: number) => event('fixer', `fix-${n}: tirion proposed a candidate patch`),
  fixTests: () => event('fixer', 'lint and unit tests passed on candidate patch'),
  controlClean: (path: string) => event('baseliner', `control ${path} clean; no regression`),
  review: () => event('crew', 'reviewing segment p95 and SQL call deltas'),
  report: (status: string, path: string) => event('reporter', `morning report written to ${path} (${status})`),
  pr: (url: string) => event('reporter', `Pull request: ${url}`),
};
