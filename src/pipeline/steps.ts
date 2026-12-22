import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { phases, stepKey, type FixContext, type Phase, type Results, type StepId } from './contracts.js';
import { logLine, writeAtomic, writeAtomicText, type openLedger, type PhaseStep, type Status, type Step } from './ledger.js';

const roles = {
  explore: 'explorer', 'scripts:prepare': 'soaker', probe: 'baseliner',
  'soak:discovery': 'soaker', fix: 'fixer', probe_after: 'baseliner',
  'soak:verify': 'soaker', report: 'reporter',
} satisfies Record<Phase, string>;

type Run = Awaited<ReturnType<typeof openLedger>>;

function artifactWriters(directory: string, id: StepId, entry: Step) {
  function record(path: string) {
    if (!entry.artifacts.includes(path)) entry.artifacts.push(path);
    return path;
  }
  return {
    async artifactText(path: string, text: string) {
      if (!/^perf\/k6\/[a-zA-Z0-9_-]+\.js$/.test(path)) throw new Error('Invalid script artifact path');
      const relative = `artifacts/${path}`;
      await mkdir(join(directory, 'artifacts', 'perf', 'k6'), { recursive: true });
      await writeAtomicText(join(directory, relative), text);
      return record(relative);
    },
    async artifact(name: string, data: unknown) {
      const relative = `artifacts/${id.replaceAll(':', '.')}.${stepKey(name)}.json`;
      await writeAtomic(join(directory, relative), data);
      return record(relative);
    },
  };
}

export function createStepRunner(run: Run, directory: string, clock: () => Date) {
  const { ledger, save, log } = run;
  let skipped = 0;

  async function transition(entry: Step, status: Status) {
    entry.status = status;
    entry.transitions.push(status);
    await save();
  }

  async function resume(id: StepId, entry: Step) {
    const canReplay = entry.starts < 2;
    const position = phases.indexOf(entry.phase) + 1;
    const message = `resumed at step ${position} of ${phases.length}, skipped ${skipped} finished steps; ${id} interrupted, ${canReplay ? 'rerunning' : 'replay exhausted'}`;
    if (entry.status === 'started') {
      ledger.crashResumeLog.push(logLine(clock(), 'system', message));
      await transition(entry, 'interrupted');
    }
    await log('system', message);
    if (!canReplay) {
      entry.error = `Replay exhausted for ${id}`;
      await transition(entry, 'failed');
      throw new Error(entry.error);
    }
  }

  return async function step<P extends Phase>(
    phase: P, id: StepId, perform: (ctx: FixContext) => Promise<Results[P]>,
    finalize?: (result: Results[P]) => void,
  ): Promise<Results[P]> {
    const old = ledger.steps[id];
    if (old && old.phase !== phase) throw new Error(`Step phase mismatch: ${id}`);
    if (old?.status === 'completed' || old?.status === 'NEEDS_HUMAN') {
      if (!old.result) throw new Error(`Missing result for terminal step ${id}`);
      if (old.status === 'completed') skipped++;
      return old.result as Results[P];
    }
    if (old?.status === 'failed') throw new Error(`Previously failed step ${id}: ${old.error}`);
    if (old) await resume(id, old);

    const entry = (old ?? { phase, starts: 0, transitions: [], artifacts: [] }) as PhaseStep<P>;
    ledger.steps[id] = entry;
    entry.starts++;
    await transition(entry, 'started');
    const roleLog = (message: string) => log(roles[phase], message);
    await roleLog(`${id} started`);
    let result: Results[P];
    try {
      result = await perform({
        spec: ledger.spec, log: roleLog, ...artifactWriters(directory, id, entry),
        previousAttempt: entry.attempt,
        async checkpointAttempt(attempt) {
          if (phase !== 'fix') throw new Error('Only fix steps can checkpoint attempts');
          entry.attempt = attempt;
          await save();
        },
      });
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error);
      await transition(entry, 'failed');
      await roleLog(`${id} failed: ${entry.error}`);
      throw error;
    }
    entry.result = result as PhaseStep<P>['result'];
    // Save derived targets and the result in the same snapshot as completion.
    finalize?.(result);
    const status = 'gate' in result && result.gate === 'NEEDS_HUMAN' ? 'NEEDS_HUMAN' : 'completed';
    await transition(entry, status);
    await roleLog(`${id} ${status}`);
    return result;
  };
}
