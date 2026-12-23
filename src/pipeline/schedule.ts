import { planOmegaDurableTaskSchedule } from '@future-agi/omega-core';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAtomic } from './ledger.js';

// Called under the live journal lock. Project local calendar IDs onto UTC
// midnights so Omega's fixed daily interval also works on 23/25-hour days.
export async function planNightly(root: string, id: string) {
  const path = join(root, 'nightly.json');
  const now = `${id}T00:00:00.000Z`;
  let lastRunAt: string | undefined;
  try {
    const saved = JSON.parse(await readFile(path, 'utf8'));
    if (typeof saved?.lastRunAt !== 'string' || new Date(saved.lastRunAt).toISOString() !== saved.lastRunAt) {
      throw new Error('Invalid nightly checkpoint');
    }
    lastRunAt = saved.lastRunAt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const plan = planOmegaDurableTaskSchedule({
    taskId: 'sponge-crew', scheduleId: 'sponge-crew-nightly', cadence: 'daily', lastRunAt, now,
  });
  return { due: plan.due, complete: () => writeAtomic(path, { lastRunAt: now }) };
}
