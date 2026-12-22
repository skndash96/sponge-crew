import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { FixAttempt, Phase, Results, RunSpec, StepId } from './contracts.js';

export type Status = 'started' | 'completed' | 'failed' | 'interrupted' | 'NEEDS_HUMAN';
export type Step = { [P in Phase]: {
  phase: P;
  status: Status;
  starts: number;
  transitions: Status[];
  artifacts: string[];
  result?: Results[P];
  error?: string;
  attempt?: FixAttempt;
} }[Phase];
export type PhaseStep<P extends Phase> = Extract<Step, { phase: P }>;
export interface Ledger {
  version: 1;
  runId: string;
  date: string;
  lastAnalyzedSha: string | null;
  spec: RunSpec;
  steps: Partial<Record<StepId, Step>>;
  degradationDetectedAtSegment: number | null;
  verifySegmentsTarget: number;
  crashResumeLog: string[];
}

export async function writeAtomic(path: string, value: unknown): Promise<void> {
  await writeAtomicText(path, JSON.stringify(value, null, 2) + '\n');
}

export async function writeAtomicText(path: string, text: string): Promise<void> {
  const dir = dirname(path);
  const temp = join(dir, `.write-${randomUUID()}.tmp`);
  try {
    const file = await open(temp, 'wx', 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, path);
    const parent = await open(dir, 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  } finally {
    await rm(temp, { force: true });
  }
}

export function logLine(time: Date, role: string, message: string): string {
  return `${time.toISOString().slice(11, 16)} ${role}: ${message.replace(/[\r\n]+/g, ' ')}`;
}

// The helper holds a kernel lock until its stdin closes, including when Node is SIGKILLed.
// Do not unlink the lock file: competing callers must lock the same inode.
export async function withWriter<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  await mkdir(directory, { recursive: true });
  const child = spawn('flock', ['-n', '-E', '75', join(directory, '.writer.lock'),
    'sh', '-c', 'printf locked; cat >/dev/null'], { stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => { /* A rejected helper may close before stdin is ended. */ });
  let spawnError: Error | undefined;
  child.on('error', (error) => { spawnError = error; });
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  const acquired = new Promise<boolean>((resolve) => child.stdout.once('data', () => resolve(true)));
  try {
    if (!await Promise.race([acquired, closed.then(() => false)])) {
      if (spawnError) throw spawnError;
      if (await closed === 75) throw new Error(`Run already has an active writer: ${directory}`);
      throw new Error(`Unable to lock run directory: ${directory}`);
    }
    return await operation();
  } finally {
    child.stdin.end();
    await closed;
  }
}

export async function readLedger(directory: string): Promise<Ledger | undefined> {
  let text: string;
  try { text = await readFile(join(directory, 'ledger.json'), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const ledger = JSON.parse(text) as Ledger;
  if (ledger?.version !== 1 || !ledger.spec || !ledger.steps ||
      ledger.date !== ledger.spec.date || ledger.runId !== ledger.spec.runId ||
      !Array.isArray(ledger.crashResumeLog)) throw new Error('Invalid run ledger');
  return ledger;
}

export async function openLedger(directory: string, spec: RunSpec, clock: () => Date) {
  const existing = await readLedger(directory);
  if (existing && existing.date !== spec.date) throw new Error('Run directory date does not match ledger');
  const ledger: Ledger = existing ?? {
    version: 1, runId: spec.runId, date: spec.date, lastAnalyzedSha: spec.lastAnalyzedSha,
    spec, steps: {}, degradationDetectedAtSegment: null, verifySegmentsTarget: 0, crashResumeLog: [],
  };
  const save = () => writeAtomic(join(directory, 'ledger.json'), ledger);
  const log = (role: string, message: string) => appendFile(join(directory, 'night-shift.log'), logLine(clock(), role, message) + '\n');
  if (!existing) await save();
  return { ledger, save, log };
}

async function earlierDates(root: string, today: string) {
  const dates = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return dates.filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && value < today).sort();
}

// A local-only script candidate is not a delivery baseline for publish mode.
export async function previousHead(root: string, today: string, publishing: boolean): Promise<string | null> {
  const dates = await earlierDates(root, today);
  for (const date of dates.reverse()) {
    const ledger = await readLedger(join(root, date));
    if (ledger?.steps.report?.status !== 'completed') continue;
    const prep = ledger.steps['scripts:prepare'];
    if (prep?.phase !== 'scripts:prepare' || prep.result?.gate !== 'GATE_PASSED') continue;
    const { publication } = prep.result;
    if (!publishing || publication === 'unchanged' || publication?.startsWith('https://github.com/')) {
      return ledger.spec.appHead;
    }
  }
  return null;
}

export async function resumeDate(root: string, today: string): Promise<string> {
  for (const date of await earlierDates(root, today)) {
    const old = await readLedger(join(root, date));
    const status = old?.steps.report?.status;
    if (old && status !== 'completed' && !Object.values(old.steps).some((step) => step?.status === 'failed')) return date;
  }
  return today;
}
