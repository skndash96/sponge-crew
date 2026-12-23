import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test, vi, type TestContext } from 'vitest';
import { publishCombined } from '../src/workers/combinedPublisher.js';
import * as publisher from '../src/workers/scriptPublisher.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function fixture(t: TestContext) {
  const repo = await mkdtemp(join(tmpdir(), 'crew-combined-'));
  t.onTestFinished(() => rm(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q', '-b', 'main');
  await mkdir(join(repo, 'src'));
  await writeFile(join(repo, 'src/app.js'), 'before');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture');
  const files = { 'src/app.js': 'after', 'perf/k6/load.js': 'export default function () {}', 'perf/reports/summary.json': '{}' };
  return { repo, sha: git(repo, 'rev-parse', 'HEAD'), files };
}

afterEach(() => { vi.restoreAllMocks(); });

test('only an exact fix approval and explicit opt-in publish one combined draft, including on replay', async t => {
  const input = await fixture(t);
  let branchCommit: string | null = null;
  let pr: publisher.ScriptPullRequest | null = null;
  const posts: object[] = [];
  const transport = publisher.createGitHubFixTransport({ owner: 'skndash96', repo: 'sponge-demo-app', token: 'fake',
    async fetch(url, init) {
      posts.push({ url, body: JSON.parse(String(init?.body)), method: init?.method });
      return new Response(null, { status: 201 });
    } });
  const create = transport.createPullRequest;
  transport.lookup = async () => ({ branchCommit, pr });
  transport.push = vi.fn(async (intent, worktree) => {
    assert.equal(git(worktree, 'rev-parse', `${intent.commit}^`), input.sha);
    assert.deepEqual(git(worktree, 'diff', '--name-only', input.sha, intent.commit).split('\n'), Object.keys(input.files).sort());
    branchCommit = intent.commit;
  });
  transport.createPullRequest = async intent => {
    await create(intent);
    pr = { url: 'https://example.test/pull/1', state: 'open', headCommit: intent.commit, key: intent.key, baseBranch: 'main' };
  };
  const factory = vi.spyOn(publisher, 'createGitHubFixTransport').mockReturnValue(transport);
  const local = await publishCombined(input, {});
  assert.equal(local.status, 'local');
  assert.equal(local.approval, `${local.intent.key}:${local.intent.commit}`);
  const env = { CREW_PUBLISH: 'true', CREW_FIX_APPROVAL: local.approval, CREW_GITHUB_TOKEN: 'fake' };
  assert.equal((await publishCombined(input, { ...env, CREW_PUBLISH: 'false' })).status, 'local');
  assert.equal((await publishCombined(input, { ...env, CREW_FIX_APPROVAL: '', CREW_SCRIPT_APPROVAL: local.approval })).status, 'approval-required');
  assert.equal((await publishCombined({ ...input, files: { ...input.files, 'src/app.js': 'different' } }, env)).status, 'approval-required');
  await assert.rejects(publishCombined(input, { ...env, CREW_GITHUB_TOKEN: '' }), /CREW_GITHUB_TOKEN/);
  assert.equal(factory.mock.calls.length, 0);
  const result = await publishCombined(input, env);
  assert.equal(result.status, 'published');
  assert.deepEqual(result.intent, local.intent);
  assert.deepEqual(JSON.parse(JSON.stringify(result)).pr, pr);
  assert.deepEqual(await publishCombined(input, env), result);
  assert.equal(vi.mocked(transport.push).mock.calls.length, 1);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0], { url: `${local.intent.target.replace('github.com/', 'api.github.com/repos/')}/pulls`, method: 'POST',
    body: { title: 'Publish app fixes, k6 scripts and report', body: `Review app fixes and performance evidence.\n\n<!-- fix-publication:${local.intent.key} -->`,
      draft: true, head: local.intent.branch, base: 'main' } });
  assert.equal(git(input.repo, 'status', '--porcelain'), '');
});

test('rejects incomplete, unchanged and out-of-scope bundles without widening the script API', async t => {
  const input = await fixture(t);
  for (const missing of Object.keys(input.files)) {
    const files = Object.fromEntries(Object.entries(input.files).filter(([path]) => path !== missing));
    await assert.rejects(publishCombined({ ...input, files }, {}), /requires/);
  }
  for (const path of ['src/nested/file.js', 'src/../file.js', 'perf/k6/nested/load.js', 'perf/reports/extra.json', 'src/app.ts']) {
    await assert.rejects(publishCombined({ ...input, files: { ...input.files, [path]: 'bad' } }, {}), /Invalid combined/);
  }
  await assert.rejects(publishCombined({ ...input, files: { ...input.files, 'src/app.js': 'before' } }, {}), /only changed/);
  await assert.rejects(publisher.publishScripts({ sourceRepo: input.repo, baseCommit: input.sha, baseBranch: 'main', files: input.files }, {
    approve: async () => false, transport: publisher.createGitHubScriptTransport({ owner: 'test', repo: 'app', token: 'fake' }),
  }), /under perf\/k6/);
});
