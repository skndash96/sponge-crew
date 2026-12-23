import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test, vi, type TestContext } from 'vitest';
import { publishCombined } from '../src/workers/combinedPublisher.js';

// Exercise real local Git but never allow an actual push or API call.
const push = vi.hoisted(() => vi.fn<(args: string[], cwd: string) => void>());
vi.mock('node:child_process', async importOriginal => {
  const child = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const exec = promisify(child.execFile);
  const execFile = Object.assign(() => assert.fail(), {
    [promisify.custom]: async (cmd: string, args: string[], options: { cwd: string }) => {
      if (args[0] !== 'push') return exec(cmd, args, options);
      push(args, options.cwd);
      return { stdout: '' };
    },
  });
  return { ...child, execFile };
});

afterEach(() => { vi.unstubAllGlobals(); push.mockReset(); });

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function fixture(t: TestContext, unsafe = false) {
  const repo = await mkdtemp(join(tmpdir(), 'crew-combined-'));
  t.onTestFinished(() => rm(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q', '-b', 'main');
  await mkdir(join(repo, 'src'));
  if (unsafe) await symlink('src', join(repo, 'perf'));
  await writeFile(join(repo, 'src/app.js'), 'before');
  const commit = () => git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qam', 'fixture');
  git(repo, 'add', '.');
  commit();
  const sha = git(repo, 'rev-parse', 'HEAD');
  await writeFile(join(repo, 'src/app.js'), 'newer');
  commit();
  const files = { 'src/app.js': 'after', 'perf/k6/load.js': 'export default function () {}', 'perf/reports/summary.json': '{}' };
  return { repo, sha, files };
}

test('resumes a matching branch but rejects duplicate PRs and collisions', async t => {
  const { state, intent, pull, publish } = await remote(t);
  state.branch = 'a'.repeat(40);
  await assert.rejects(publish(), /branch collision/);
  state.branch = intent.commit;
  state.pulls = [pull, pull];
  await assert.rejects(publish(), /Multiple GitHub pull requests/);
  state.pulls = [{ ...pull, body: 'wrong marker' }];
  await assert.rejects(publish(), /pull request collision/);
  assert.equal(state.posts.length, 0);
  state.pulls = [];
  assert.equal((await publish()).status, 'published');
  assert.equal(state.posts.length, 1);
  assert.equal(push.mock.calls.length, 0);
});

test('failed push without an observed branch never creates a PR', async t => {
  const { state, publish, api } = await remote(t);
  push.mockImplementation(() => { throw new Error('timeout'); });
  await assert.rejects(publish(), /Push failed and branch was not reconciled/);
  assert.equal(push.mock.calls.length, 1);
  assert.equal(api.mock.calls.length, 4);
  assert.equal(state.posts.length, 0);
});

test('rejects incomplete, unchanged, out-of-scope and unsafe bundles', async t => {
  const input = await fixture(t);
  for (const missing of Object.keys(input.files)) {
    const files = Object.fromEntries(Object.entries(input.files).filter(([path]) => path !== missing));
    await assert.rejects(publishCombined({ ...input, files }, {}), /requires/);
  }
  for (const path of ['src/nested/file.js', 'src/../file.js', 'perf/k6/nested/load.js', 'perf/reports/extra.json', 'src/app.ts', 'perf/k6/.git/config']) {
    await assert.rejects(publishCombined({ ...input, files: { ...input.files, [path]: 'bad' } }, {}), /Invalid combined/);
  }
  await assert.rejects(publishCombined({ ...input, files: { ...input.files, 'src/app.js': 'before' } }, {}), /only changed/);
  await assert.rejects(publishCombined({ ...input, files: { ...input.files, 'src/APP.js': 'other' } }, {}), /colliding/);
  await assert.rejects(publishCombined({ ...input, sha: 'main' }, {}), /full pinned commit/);
  await assert.rejects(publishCombined(await fixture(t, true), {}), /symlink/);
});

async function remote(t: TestContext) {
  const input = await fixture(t);
  const api = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', api);
  const local = await publishCombined(input, {});
  assert.equal(local.status, 'local');
  const { intent, approval } = local;
  assert.equal(approval, `${intent.key}:${intent.commit}`);
  assert.match(intent.branch, /^sponge\/fix\/[a-f0-9]{64}$/);
  assert.ok(Object.isFrozen(intent.paths));
  const env = { CREW_PUBLISH: 'true', CREW_FIX_APPROVAL: approval, CREW_GITHUB_TOKEN: 'fake' };
  const pull = { html_url: 'https://example.test/pull/1', state: 'open', merged_at: null,
    body: `Review app fixes and performance evidence.\n\n<!-- fix-publication:${intent.key} -->`, base: { ref: 'main' },
    head: { ref: intent.branch, sha: intent.commit, repo: { full_name: 'skndash96/sponge-demo-app' } } };
  const state = { branch: '', pulls: [] as unknown[], posts: [] as object[] };
  api.mockImplementation(async (url, init) => {
    if (init?.method === 'POST') {
      state.posts.push(JSON.parse(String(init.body)));
      state.pulls = [pull];
      throw new Error('lost create response');
    }
    if (String(url).includes('/git/ref/')) return state.branch ? Response.json({ object: { sha: state.branch } }) : new Response(null, { status: 404 });
    return Response.json(state.pulls);
  });
  return { input, env, api, state, intent, pull, publish: () => publishCombined(input, env) };
}

test('exact opt-in only; reconciles lost responses and replay of a single combined draft', async t => {
  const { input, env, api, intent, state, pull, publish } = await remote(t);
  assert.equal((await publishCombined(input, { ...env, CREW_PUBLISH: 'false' })).status, 'local');
  assert.equal((await publishCombined(input, { ...env, CREW_FIX_APPROVAL: '', CREW_SCRIPT_APPROVAL: env.CREW_FIX_APPROVAL })).status, 'approval-required');
  assert.equal((await publishCombined({ ...input, files: { ...input.files, 'src/app.js': 'different' } }, env)).status, 'approval-required');
  await assert.rejects(publishCombined(input, { ...env, CREW_GITHUB_TOKEN: '' }), /CREW_GITHUB_TOKEN/);
  assert.equal(api.mock.calls.length, 0);
  push.mockImplementation((_, cwd) => {
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), input.sha);
    assert.equal(git(cwd, 'rev-parse', `${intent.commit}^`), input.sha);
    assert.deepEqual(git(cwd, 'diff', '--name-only', input.sha, intent.commit).split('\n'), Object.keys(input.files).sort());
    state.branch = intent.commit;
    throw new Error('lost push response');
  });
  const result = await publish();
  assert.equal(result.status, 'published');
  assert.deepEqual(result.intent, intent);
  assert.deepEqual(await publish(), result);
  state.branch = '';
  state.pulls = [{ ...pull, state: 'closed', head: { ...pull.head, repo: null } }];
  const replay = await publish();
  assert.equal(replay.status === 'published' && replay.pr.state, 'closed');
  assert.equal(push.mock.calls.length, 1);
  const [args, cwd] = push.mock.calls[0];
  const ref = `refs/heads/${intent.branch}`;
  assert.deepEqual(args, ['push', `--force-with-lease=${ref}:`, `${intent.target}.git`, `${intent.commit}:${ref}`]);
  await assert.rejects(access(cwd), { code: 'ENOENT' });
  assert.equal(git(input.repo, 'status', '--porcelain'), '');
  assert.deepEqual(state.posts, [{ title: 'Publish app fixes, k6 scripts and report', body: pull.body, draft: true, head: intent.branch, base: 'main' }]);
  assert.equal(new URL(String(api.mock.calls[1][0])).searchParams.get('head'), `skndash96:${intent.branch}`);
  assert.ok(api.mock.calls.every(([url, init]) => String(url).startsWith('https://api.github.com/repos/skndash96/sponge-demo-app/') && init?.redirect === 'error'));
});
