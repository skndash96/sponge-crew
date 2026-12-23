import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';

export type Profile = {
  cpuMs: number; rssBytes: number; queries: number; databaseMs: number;
  statements: Array<{ fingerprint: string; calls: number; totalMs: number; maxMs: number }>;
};

export async function profile(server: ChildProcess, signal: AbortSignal): Promise<Profile> {
  const reply = once(server, 'message', { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
  server.send('sample');
  const [sample] = await reply;
  return sample;
}

// Instrument the demo's database adapter, not request parameters or returned data.
export const instrumentation = `
import { createHash } from 'node:crypto';
const statements = new Map();
const original = db.query;
db.query = async (...args) => {
  const text = String(args[0]?.text ?? args[0]);
  const key = createHash('sha256').update(text).digest('hex').slice(0, 12);
  const fingerprint = (text.match(/\\b(?:FROM|JOIN)\\s+[a-z_]+/gi) ?? []).join(' ').slice(0, 120) + '#' + key;
  const row = statements.get(key) ?? { fingerprint, calls: 0, totalMs: 0, maxMs: 0 };
  statements.set(key, row);
  const start = performance.now();
  try { return await original(...args); }
  finally {
    const elapsed = performance.now() - start;
    row.calls++;
    row.totalMs += elapsed;
    row.maxMs = Math.max(row.maxMs, elapsed);
  }
};
let cpu = process.cpuUsage();
process.on('message', () => {
  const used = process.cpuUsage(cpu);
  cpu = process.cpuUsage();
  const rows = [...statements.values()].sort((a, b) => b.totalMs - a.totalMs);
  process.send({ cpuMs: (used.user + used.system) / 1000, rssBytes: process.memoryUsage.rss(),
    queries: rows.reduce((sum, row) => sum + row.calls, 0),
    databaseMs: rows.reduce((sum, row) => sum + row.totalMs, 0), statements: rows.slice(0, 20) });
  statements.clear();
});
`;
