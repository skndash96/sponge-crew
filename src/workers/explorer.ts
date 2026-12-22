import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RunSpec, Workers } from '../pipeline/contracts.js';
import { pause } from './timing.js';
import { readRouteInventory } from './routeInventory.js';
import { analyzeWithTirion, type RouteAnalyzer } from './tirionExplorer.js';

const exec = promisify(execFile);
export async function appGit(appDir: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['--no-optional-locks', '-C', appDir, ...args], { maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

export function createExplorer(appDir: string, analyze?: RouteAnalyzer): Workers['explore'] {
  return async (ctx) => {
    await pause(ctx);
    const configSet = process.env.CREW_EXPLORER_CONFIG_SET?.trim() || undefined;
    const runAnalyzer: RouteAnalyzer = analyze ?? (async (input) => {
      const started = performance.now();
      let outcome = 'failed';
      await ctx.log(`Tirion analysis started (${configSet ? 'configured model set' : 'default Ask model'})`);
      try {
        const result = await analyzeWithTirion(input, configSet);
        outcome = 'succeeded';
        return result;
      } finally {
        await ctx.log(`Tirion analysis ${outcome} in ${Math.round(performance.now() - started)} ms`);
      }
    });
    const exploration = await exploreApp(appDir, ctx.spec, runAnalyzer);
    await ctx.artifact('app-diff', exploration);
    const label = exploration.previous === null ? 'first-run route inventory' : 'committed app diff';
    await ctx.log(`${label}: ${exploration.files.length} files, ${exploration.endpoints.length} endpoints`);
    return exploration;
  };
}

export async function exploreApp(appDir: string, spec: RunSpec, analyze?: RouteAnalyzer) {
  for (const sha of [spec.appHead, spec.lastAnalyzedSha]) {
    if (sha === null) continue;
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new Error(`Invalid pinned app SHA: ${sha}`);
    await appGit(appDir, 'cat-file', '-e', `${sha}^{commit}`).catch(() => { throw new Error(`Pinned app commit is unavailable: ${sha}`); });
  }
  if (spec.lastAnalyzedSha !== null) {
    await appGit(appDir, 'merge-base', '--is-ancestor', spec.lastAnalyzedSha, spec.appHead).catch(() => {
      throw new Error(`Baseline ${spec.lastAnalyzedSha} is not an ancestor of ${spec.appHead}`);
    });
  }
  return readRouteInventory({ appRepo: appDir, appHead: spec.appHead, lastAnalyzedSha: spec.lastAnalyzedSha }, analyze);
}
