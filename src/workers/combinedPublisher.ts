import { resolve } from 'node:path';
import { createGitHubFixTransport, publishFixBundle } from './scriptPublisher.js';

const owner = 'skndash96';
const repo = 'sponge-demo-app';

/** Prepare a reviewable intent offline. Only an exact approval enables even remote reads. */
export async function publishCombined(input: { repo: string; sha: string; files: Record<string, string> }, env: NodeJS.ProcessEnv) {
  const enabled = env.CREW_PUBLISH === 'true';
  const approval = env.CREW_FIX_APPROVAL;
  const result = await publishFixBundle({
    sourceRepo: resolve(input.repo), baseCommit: input.sha, baseBranch: env.CREW_APP_BASE_BRANCH ?? 'main', files: input.files,
  }, `https://github.com/${owner}/${repo}`, async intent => {
    if (!enabled || approval !== `${intent.key}:${intent.commit}`) return undefined;
    if (!env.CREW_GITHUB_TOKEN) throw new Error('CREW_GITHUB_TOKEN is required for publish mode');
    return createGitHubFixTransport({ owner, repo, token: env.CREW_GITHUB_TOKEN });
  });
  const expected = `${result.intent.key}:${result.intent.commit}`;
  if (result.status === 'published') return { ...result, approval: expected };
  return { intent: result.intent, approval: expected,
    status: result.status === 'unchanged' ? 'unchanged' : enabled ? 'approval-required' : 'local' } as const;
}
