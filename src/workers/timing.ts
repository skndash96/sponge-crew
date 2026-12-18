import { setTimeout } from 'node:timers/promises';
import type { Context } from '../pipeline/contracts.js';

export function pause(ctx: Context) {
  return setTimeout(ctx.spec.settings.workerSleepMs ?? 20);
}
