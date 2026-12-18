import { planOmegaDurableTaskSchedule } from '@future-agi/omega-core';
import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { withWriter, writeAtomic } from './ledger.js';

const DAY = 86_400_000;

export async function tickNightly(root: string, now: Date, run: (date: string) => Promise<void>): Promise<boolean> {
  return withWriter(join(root, '.schedule'), () => tickLocked(root, now, run));
}

async function tickLocked(root: string, now: Date, run: (date: string) => Promise<void>): Promise<boolean> {
  const slot = new Date(now);
  slot.setUTCHours(2, 0, 0, 0);
  if (slot > now) slot.setTime(slot.getTime() - DAY);
  const state = join(root, 'nightly.json');
  let lastRunAt: string;
  try {
    const saved = JSON.parse(await readFile(state, 'utf8')) as { lastRunAt: string };
    lastRunAt = saved.lastRunAt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    lastRunAt = new Date(slot.getTime() - DAY).toISOString();
  }
  const plan = planOmegaDurableTaskSchedule({
    taskId: 'sponge-crew', scheduleId: 'sponge-crew-nightly', cadence: 'daily', lastRunAt, now: slot.toISOString(),
  });
  if (!plan.due) return false;
  await run(slot.toISOString().slice(0, 10));
  await mkdir(root, { recursive: true });
  await writeAtomic(state, { lastRunAt: slot.toISOString() });
  return true;
}
