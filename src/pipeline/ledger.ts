import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export async function writeAtomic(path: string, value: unknown): Promise<void> {
  const dir = dirname(path);
  const temp = join(dir, `.write-${randomUUID()}.tmp`);
  try {
    const file = await open(temp, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(value, null, 2) + '\n');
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

// The helper holds a kernel lock until its stdin closes, including when Node is SIGKILLed.
// Do not unlink the lock file: competing callers must lock the same inode.
export async function withWriter<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  await mkdir(directory, { recursive: true });
  const child = spawn('/usr/bin/flock', ['-n', '-E', '75', join(directory, '.writer.lock'),
    '/bin/sh', '-c', 'printf locked; exec /bin/cat >/dev/null'], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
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
