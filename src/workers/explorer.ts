import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export async function appGit(appDir: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['--no-optional-locks', '-C', appDir, ...args], { maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}
