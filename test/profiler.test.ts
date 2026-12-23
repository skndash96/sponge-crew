import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { test } from 'vitest';
import { profile, type Profile } from '../src/workers/profiler.js';

test('requests a profile sample from the child process', async () => {
  const sample: Profile = {
    cpuMs: 12.5,
    rssBytes: 64_000,
    queries: 3,
    databaseMs: 4.2,
    statements: [{ fingerprint: 'FROM orders#abc', calls: 3, totalMs: 4.2, maxMs: 2.1 }],
  };
  const emitter = new EventEmitter();
  const sent: unknown[] = [];
  const server = Object.assign(emitter, {
    send(message: unknown) {
      sent.push(message);
      queueMicrotask(() => emitter.emit('message', sample));
      return true;
    },
  }) as unknown as ChildProcess;

  const result = await profile(server, new AbortController().signal);
  assert.deepEqual(sent, ['sample']);
  assert.deepEqual(result, sample);
});
