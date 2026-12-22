import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Context, Exploration, Scripts } from '../pipeline/contracts.js';
import { appGit } from './explorer.js';
import { k6ScriptFilename, prepareK6Scripts } from './k6Scripts.js';
import { createGitHubScriptTransport, publishScripts, type ScriptPublisherTransport } from './scriptPublisher.js';
import type { InventoryRoute } from './routeInventory.js';

export interface ScriptDelivery {
  transport: ScriptPublisherTransport;
  baseBranch: string;
  approval?: string;
}

export function deliveryFromEnvironment(env: NodeJS.ProcessEnv): ScriptDelivery | undefined {
  if (env.CREW_PUBLISH !== 'true') return undefined;
  if (!env.CREW_GITHUB_TOKEN) throw new Error('CREW_GITHUB_TOKEN is required for publish mode');
  return {
    transport: createGitHubScriptTransport({ owner: 'skndash96', repo: 'sponge-demo-app', token: env.CREW_GITHUB_TOKEN }),
    baseBranch: env.CREW_APP_BASE_BRANCH ?? 'main', approval: env.CREW_SCRIPT_APPROVAL,
  };
}

export async function prepareAppScripts(ctx: Context, appDir: string, exploration: Exploration & {
  previous?: InventoryRoute[] | null;
  removed?: InventoryRoute[];
}, delivery?: ScriptDelivery): Promise<Scripts> {
  const stage = await mkdtemp(join(tmpdir(), 'crew-script-stage-'));
  try {
    const pin = ctx.spec.appHead;
    const existing = await appGit(appDir, 'ls-tree', '-r', '-z', pin, '--', 'perf/k6/');
    for (const entry of existing.split('\0')) {
      const match = /^(100644|100755) blob [0-9a-f]+\t(perf\/k6\/([^/]+))$/.exec(entry);
      if (!match || !k6ScriptFilename.test(match[3])) continue;
      const path = match[2];
      await mkdir(join(stage, 'perf/k6'), { recursive: true });
      await writeFile(join(stage, path), await appGit(appDir, 'show', `${pin}:${path}`));
    }
    const generated = await prepareK6Scripts({ crewRoot: stage, endpoints: exploration.endpoints, previous: exploration.previous ?? [] });
    const files: Record<string, string> = {};
    const artifactPaths: string[] = [];
    for (const script of generated.scripts) {
      const content = await readFile(join(stage, script.path), 'utf8');
      artifactPaths.push(await ctx.artifactText(script.path, content));
      if (script.status !== 'unchanged') files[script.path] = content;
    }
    const candidate = await ctx.artifact('k6-plan', { ...generated, artifactPaths, removed: exploration.removed ?? [], appHead: pin });
    await ctx.log(`prepared ${generated.scripts.length} k6 scripts, ${generated.skipped.length} uncovered routes`);
    const blocked = exploration.endpoints.length > 0 && generated.scripts.length === 0;
    const result: Scripts = { candidate, gate: blocked ? 'NEEDS_HUMAN' : 'GATE_PASSED', revision: pin, publication: 'local' };
    if (!Object.keys(files).length) return { ...result, publication: 'unchanged' };
    if (!delivery) return { ...result, revision: undefined };
    if (generated.scripts.some((script) => script.validation !== 'passed')) {
      await ctx.log('Publication blocked: k6 inspect is required before publishing');
      return { ...result, gate: 'NEEDS_HUMAN', publication: 'validation-unavailable' };
    }
    const published = await publishScripts({ sourceRepo: resolve(appDir), baseCommit: pin, baseBranch: delivery.baseBranch, files }, {
      transport: delivery.transport,
      async approve(intent) {
        await ctx.artifact('publication-intent', intent);
        await ctx.log(`Script publication requires exact approval ${intent.key}:${intent.commit} for ${intent.target}`);
        return delivery.approval === `${intent.key}:${intent.commit}`;
      },
    });
    await ctx.artifact('publication', published);
    if (published.status !== 'published') return published.status === 'denied'
      ? { ...result, gate: 'NEEDS_HUMAN', publication: 'approval-required' }
      : { ...result, publication: 'unchanged' };
    return { ...result, publication: published.pr.url, revision: published.intent.commit, branch: published.intent.branch,
      pullRequest: /\/pull\/(\d+)$/.exec(published.pr.url)?.[1] };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
