import { spawn } from 'node:child_process';
import { once } from 'node:events';

// A killed JS process cannot run finally. EOF on a private pipe is delivered even
// after SIGKILL. Only the cluster created under this invocation's mkdtemp is owned.
export async function guardDatabase(root: string, data: string, path = process.env.PATH) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { spawnSync } from 'node:child_process';
    import { existsSync, rmSync } from 'node:fs';
    const [root, data] = process.argv.slice(1);
    let released = false;
    process.stdin.on('data', () => { released = true; });
    process.stdin.on('end', () => {
      if (released) return;
      if (existsSync(data + '/postmaster.pid')) {
        const stop = spawnSync('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop'], { timeout: 30000 });
        if (stop.status !== 0) return;
      }
      rmSync(root, { force: true, recursive: true });
    });
    process.stdout.write('ready');
  `, root, data], { env: { PATH: path, HOME: root }, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = once(child, 'close');
  child.stdin.on('error', () => {});
  await Promise.race([once(child.stdout, 'data'), closed.then(() => { throw new Error('Database watchdog failed to start'); })]);
  return async () => {
    child.stdin.end('release');
    await closed;
  };
}
