import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { withWriter, writeAtomic } from './ledger.js';
import { crewMessages, emit } from './crewLog.js';

async function existing(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// Completed steps return their JSON result on replay. Actions must tolerate
// retries if the process dies after a side effect but before its checkpoint.
export async function withJournal<T>(root: string, id: string, run: (
  step: <R>(name: string, action: () => Promise<R>) => Promise<R>, dir: string,
) => Promise<T>): Promise<T> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id)) throw new Error('Invalid run ID');
  const base = resolve(root);
  await mkdir(base, { recursive: true });
  if (!(await lstat(base)).isDirectory()) throw new Error('Invalid journal root');
  const lock = await existing(join(base, '.writer.lock'));
  if (lock && !lock.isFile()) throw new Error('Invalid journal lock');
  return withWriter(base, async () => {
    const dir = join(base, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory()) throw new Error('Invalid run directory');
    const active = new Set<string>();
    let resumed = false;
    async function step<R>(name: string, action: () => Promise<R>): Promise<R> {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(name)) throw new Error('Invalid step name');
      if (active.has(name)) throw new Error(`Step already active: ${name}`);
      active.add(name);
      try {
        const path = join(dir, `.step-${name}.json`);
        const saved = await existing(path);
        if (saved) {
          if (!saved.isFile()) throw new Error('Invalid checkpoint path');
          const entry = JSON.parse(await readFile(path, 'utf8'));
          if (entry?.step !== name || (!Object.hasOwn(entry, 'result') && entry.void !== true)) {
            throw new Error('Invalid checkpoint');
          }
          emit(resumed ? crewMessages.replayed(`.step-${name}.json`) : crewMessages.resume(id, `.step-${name}.json`));
          resumed = true;
          return entry.result as R;
        }
        const result = await action();
        await writeAtomic(path, result === undefined ? { step: name, void: true } : { step: name, result });
        return result;
      } finally {
        active.delete(name);
      }
    }
    return run(step, dir);
  });
}
