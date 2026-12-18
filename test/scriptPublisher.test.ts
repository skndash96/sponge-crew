import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'vitest';
import { createGitHubScriptTransport, publishScripts, type PublicationApproval, type ScriptPublisherTransport,
  type ScriptPullRequest } from '../src/workers/scriptPublisher.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function fixture(t: TestContext, unsafe = false) {
  const root = await mkdtemp(join(tmpdir(), 'sponge-publisher-test-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  git(root, 'init', '--quiet', '-b', 'main');
  await writeFile(join(root, 'README'), 'pinned');
  if (unsafe) {
    await mkdir(join(root, 'perf'));
    await symlink('..', join(root, 'perf', 'k6'));
  }
  git(root, 'add', '.');
  const commit = () => git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture');
  commit();
  const baseCommit = git(root, 'rev-parse', 'HEAD');
  await writeFile(join(root, 'README'), 'not pinned');
  git(root, 'add', '.');
  commit();
  return { sourceRepo: root, baseBranch: 'main', baseCommit, files: { 'perf/k6/load.js': 'export default function () {}\n' } };
}

class Fake implements ScriptPublisherTransport {
  target = 'fake://app';
  events: string[] = [];
  branchCommit: string | null = null;
  pr: ScriptPullRequest | null = null;
  worktree?: string;
  losePushResponse = false;
  loseCreateResponse = false;
  async lookup() {
    this.events.push('lookup');
    return { branchCommit: this.branchCommit, pr: this.pr };
  }
  async push(intent: PublicationApproval, worktree: string) {
    this.events.push('push');
    this.worktree = worktree;
    assert.equal(this.branchCommit, null);
    assert.equal(git(worktree, 'rev-parse', 'HEAD'), intent.baseCommit);
    assert.equal(git(worktree, 'rev-parse', `${intent.commit}^`), intent.baseCommit);
    assert.equal(git(worktree, 'show', `${intent.commit}:README`), 'pinned');
    assert.equal(git(worktree, 'diff', '--name-only', intent.baseCommit, intent.commit), 'perf/k6/load.js');
    assert.equal(await readFile(join(worktree, 'perf/k6/load.js'), 'utf8'), 'export default function () {}\n');
    this.branchCommit = intent.commit;
    if (this.losePushResponse) throw new Error('lost push response');
  }
  async createPullRequest(intent: PublicationApproval) {
    this.events.push('create');
    assert.equal(this.branchCommit, intent.commit);
    this.pr = { key: intent.key, state: 'open', url: 'https://example.test/pr/1', baseBranch: intent.baseBranch, headCommit: intent.commit };
    if (this.loseCreateResponse) throw new Error('lost create response');
  }
}

const approve = async () => true;

test('denial performs no remote reads or writes', async t => {
  const input = await fixture(t);
  const transport = new Fake();
  const result = await publishScripts(input, { transport, approve: async intent => {
    assert.match(intent.branch, /^sponge\/perf-k6\/[a-f0-9]{64}$/);
    assert.ok(Object.isFrozen(intent.paths));
    assert.deepEqual(transport.events, []);
    return false;
  } });
  assert.equal(result.status, 'denied');
  assert.deepEqual(transport.events, []);
});

test('reconciles ambiguous effects and replay, leaves source untouched and cleans worktree', async t => {
  const input = await fixture(t);
  const transport = new Fake();
  transport.losePushResponse = transport.loseCreateResponse = true;
  const result = await publishScripts(input, { transport, approve });
  assert.equal(result.status, 'published');
  assert.deepEqual(transport.events, ['lookup', 'push', 'lookup', 'create', 'lookup']);
  await assert.rejects(access(transport.worktree!), { code: 'ENOENT' });
  assert.equal(await readFile(join(input.sourceRepo, 'README'), 'utf8'), 'not pinned');
  assert.equal(git(input.sourceRepo, 'status', '--porcelain'), '');
  transport.events.length = 0;
  transport.pr!.state = 'closed';
  transport.branchCommit = null;
  const replay = await publishScripts(input, { transport, approve });
  assert.deepEqual(replay.intent, result.intent);
  assert.equal(replay.status === 'published' && replay.pr.state, 'closed');
  assert.deepEqual(transport.events, ['lookup']);
});

test('resumes an existing matching branch and refuses a collision', async t => {
  const input = await fixture(t);
  const transport = new Fake();
  const denied = await publishScripts(input, { transport, approve: async () => false });
  transport.branchCommit = denied.intent.commit;
  await publishScripts(input, { transport, approve });
  assert.deepEqual(transport.events, ['lookup', 'create', 'lookup']);
  transport.events.length = 0;
  transport.branchCommit = input.baseCommit;
  await assert.rejects(publishScripts(input, { transport, approve }), /branch collision/);
  assert.deepEqual(transport.events, ['lookup']);
});

test('unchanged output skips approval and remote access', async t => {
  const input = await fixture(t);
  await mkdir(join(input.sourceRepo, 'perf/k6'), { recursive: true });
  await writeFile(join(input.sourceRepo, 'perf/k6/load.js'), input.files['perf/k6/load.js']);
  git(input.sourceRepo, 'add', 'perf/k6/load.js');
  git(input.sourceRepo, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'existing script');
  const transport = new Fake();
  const result = await publishScripts({ ...input, baseCommit: git(input.sourceRepo, 'rev-parse', 'HEAD') }, {
    transport, approve: async () => assert.fail('unexpected approval'),
  });
  assert.equal(result.status, 'unchanged');
  assert.deepEqual(transport.events, []);
});

test('does not create a PR when an ambiguous push leaves no observable branch', async t => {
  const input = await fixture(t);
  const transport = new Fake();
  transport.push = async () => { transport.events.push('push'); throw new Error('timeout'); };
  await assert.rejects(publishScripts(input, { transport, approve }), /Push failed and branch was not reconciled/);
  assert.deepEqual(transport.events, ['lookup', 'push', 'lookup']);
});

test('rejects unsafe paths, symlink ancestors, and non-pins without calling approval', async t => {
  const input = await fixture(t, true);
  const transport = new Fake();
  const deps = { transport, approve: async () => assert.fail('unexpected approval') };
  await assert.rejects(publishScripts(input, deps), /symlink/);
  for (const path of ['README', 'perf/k6/../out', 'perf/k6/dir\\out', 'perf/k6/.git/config']) {
    await assert.rejects(publishScripts({ ...input, files: { [path]: 'unsafe' } }, deps), /relative paths/);
  }
  await assert.rejects(publishScripts({ ...input, baseCommit: 'main' }, deps), /full pinned commit/);
  assert.deepEqual(transport.events, []);
});

test('GitHub lookup and PR create use scoped endpoints and deterministic marker, with no network', async () => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const sha = 'a'.repeat(40);
  const key = 'b'.repeat(64);
  const branch = `sponge/perf-k6/${key}`;
  const transport = createGitHubScriptTransport({ owner: 'Example', repo: 'App', token: 'fake_token',
    fetch: async (url, init) => {
      requests.push({ url: String(url), init });
      if (init?.method === 'POST') return new Response('{}', { status: 201 });
      return Response.json(String(url).includes('/git/ref/') ? { object: { sha } } : [{
        html_url: 'https://github.com/example/app/pull/1', state: 'open', merged_at: null,
        body: `body\n\n<!-- script-publication:${key} -->`, base: { ref: 'main' },
        head: { ref: branch, sha, repo: { full_name: 'Example/App' } },
      }]);
    } });
  const intent = { target: transport.target, key, branch, baseCommit: sha, commit: sha, baseBranch: 'main', paths: [] };
  const state = await transport.lookup(intent);
  assert.equal(state.branchCommit, sha);
  assert.equal(state.pr?.key, key);
  await transport.createPullRequest(intent);
  assert.deepEqual(requests.map(req => new URL(req.url).pathname), [
    `/repos/example/app/git/ref/heads/${branch}`, '/repos/example/app/pulls', '/repos/example/app/pulls',
  ]);
  assert.equal(new URL(requests[1].url).searchParams.get('head'), `Example:${branch}`);
  assert.equal(requests[2].init?.redirect, 'error');
  const payload = JSON.parse(String(requests[2].init?.body));
  assert.equal(payload.base, 'main');
  assert.equal(payload.head, branch);
  assert.match(payload.body, /script-publication:/);
});
