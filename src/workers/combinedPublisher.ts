import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const owner = 'skndash96';
const slug = `${owner}/sponge-demo-app`;
const target = `https://github.com/${slug}`;
const title = 'Publish app fixes, k6 scripts and report';
const gitEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
  GIT_AUTHOR_NAME: 'Sponge Crew', GIT_AUTHOR_EMAIL: 'sponge-crew@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'Sponge Crew', GIT_COMMITTER_EMAIL: 'sponge-crew@users.noreply.github.com',
  GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
};

async function git(cwd: string, args: string[], env = gitEnv): Promise<string> {
  // Remote output and configuration may contain secrets.
  try {
    const { stdout } = await exec('git', args, { cwd, env, timeout: 120_000 });
    return stdout.trim();
  } catch {
    throw new Error(`Git operation failed (${args[0]})`);
  }
}

function checkedFiles(files: Record<string, string>) {
  const entries = Object.entries(files).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const seen = new Set<string>();
  for (const [path, text] of entries) {
    if (typeof text !== 'string' || (path !== 'perf/reports/summary.json' &&
        !/^(?:src|perf\/k6)\/[A-Za-z0-9_][A-Za-z0-9_.-]*\.js$/.test(path))) {
      throw new Error('Invalid combined publication path or content');
    }
    if (seen.has(path.toLowerCase())) throw new Error('Case-colliding output paths');
    seen.add(path.toLowerCase());
  }
  if (!['src/', 'perf/k6/', 'perf/reports/'].every(prefix => entries.some(([path]) => path.startsWith(prefix)))) {
    throw new Error('Combined publication requires app fixes, k6 scripts and a report');
  }
  return entries;
}

async function checkedWrite(worktree: string, path: string, text: string) {
  let current = worktree;
  const parts = path.split('/');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const leaf = index === parts.length - 1;
    const existing = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing && (leaf ? !existing.isFile() : !existing.isDirectory())) {
      throw new Error('Output path crosses a symlink or incompatible entry');
    }
    if (leaf) await writeFile(current, text);
    else if (!existing) await mkdir(current);
  }
}

/** Prepare offline. Only exact approval enables even remote reads. */
export async function publishCombined(input: { repo: string; sha: string; files: Record<string, string> }, env: NodeJS.ProcessEnv) {
  const sourceRepo = resolve(input.repo);
  const baseCommit = input.sha;
  const baseBranch = env.CREW_APP_BASE_BRANCH ?? 'main';
  const enabled = env.CREW_PUBLISH === 'true';
  const approved = env.CREW_FIX_APPROVAL;
  if (!sha.test(baseCommit) || !/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(baseBranch)) {
    throw new Error('Expected full pinned commit and base branch');
  }
  const entries = checkedFiles(input.files);
  const scratch = await mkdtemp(join(tmpdir(), 'sponge-fix-publisher-'));
  const worktree = join(scratch, 'app');
  try {
    await git(scratch, ['check-ref-format', `refs/heads/${baseBranch}`]);
    await git(scratch, ['clone', '--local', '--no-hardlinks', '--no-checkout', '--template=', '--', await realpath(sourceRepo), worktree]);
    if (await git(worktree, ['cat-file', '-t', baseCommit]) !== 'commit') throw new Error('Pin is not a commit');
    await git(worktree, ['checkout', '--detach', baseCommit]);
    const key = createHash('sha256').update(JSON.stringify(['fix-publisher/v1', target, baseCommit, baseBranch, entries])).digest('hex');
    for (const [path, text] of entries) {
      await checkedWrite(worktree, path, text);
      const blob = await git(worktree, ['hash-object', '-w', '--no-filters', '--', path]);
      await git(worktree, ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`]);
    }
    const tree = await git(worktree, ['write-tree']);
    const paths = Object.freeze(entries.map(([path]) => path));
    const diff = await git(worktree, ['diff-tree', '-r', '--no-renames', '--no-commit-id', '--name-only', '-z', baseCommit, tree]);
    const changed = new Set(diff.split('\0').filter(Boolean));
    if (changed.size !== paths.length || paths.some(path => !changed.has(path))) {
      throw new Error('Combined publication must contain only changed files matching the requested paths');
    }
    const commit = await git(worktree, ['commit-tree', tree, '-p', baseCommit, '-m', `${title}\n\nFix-Publication: ${key}`]);
    if (!sha.test(commit)) throw new Error('Invalid publication commit');
    const intent = Object.freeze({ target, key, branch: `sponge/fix/${key}`, baseCommit, baseBranch, commit, paths });
    const approval = `${key}:${commit}`;
    if (!enabled || approved !== approval) return { intent, approval, status: enabled ? 'approval-required' : 'local' } as const;
    const token = env.CREW_GITHUB_TOKEN;
    if (!token) throw new Error('CREW_GITHUB_TOKEN is required for publish mode');
    if (!/^[A-Za-z0-9_]+$/.test(token)) throw new Error('Invalid GitHub transport configuration');
    const pr = await publishDraft(intent, worktree, token);
    return { status: 'published', intent, pr, approval } as const;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

interface GitHubPull {
  html_url: string;
  state: 'open' | 'closed';
  merged_at: string | null;
  body: string | null;
  base: { ref: string };
  head: { ref: string; sha: string; repo: { full_name: string } | null };
}

async function publishDraft(intent: { key: string; branch: string; baseBranch: string; commit: string }, worktree: string, token: string) {
  const { key, branch, baseBranch, commit } = intent;
  const marker = `<!-- fix-publication:${key} -->`;
  async function call(path: string, body?: object, missing = false) {
    const response = await fetch(`https://api.github.com/repos/${slug}${path}`, {
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
    });
    if (!response.ok && !(missing && response.status === 404)) throw new Error(`GitHub API returned ${response.status}`);
    return response;
  }

  async function lookup() {
    const ref = await call(`/git/ref/heads/${branch}`, undefined, true);
    const absent = ref.status === 404;
    if (!absent && (await ref.json()).object.sha !== commit) throw new Error('Publication branch collision');
    const query = new URLSearchParams({ state: 'all', head: `${owner}:${branch}`, per_page: '100' });
    const response = await call(`/pulls?${query}`);
    const pulls: GitHubPull[] = await response.json();
    if (!Array.isArray(pulls) || pulls.length > 1 || response.headers.get('link')?.includes('rel="next"')) {
      throw new Error('Multiple GitHub pull requests for publication branch');
    }
    if (!pulls.length) return { absent, pr: null };
    const [pull] = pulls;
    // A matching closed or merged PR is terminal, even after its branch is deleted.
    const deleted = pull.head.repo === null && pull.state === 'closed' && absent;
    if (pull.head.ref !== branch || (!deleted && pull.head.repo?.full_name.toLowerCase() !== slug) ||
        pull.head.sha !== commit || pull.base.ref !== baseBranch || !pull.body?.split(/\r?\n/).includes(marker)) {
      throw new Error('Publication pull request collision');
    }
    const state = pull.merged_at ? 'merged' as const : pull.state;
    return { absent, pr: { url: pull.html_url, state, baseBranch, headCommit: commit, key } };
  }

  let current = await lookup();
  if (current.pr) return current.pr;
  // Re-read after each write, even on a lost response. Never replace an existing ref.
  if (current.absent) {
    const ref = `refs/heads/${branch}`;
    const credential = Buffer.from(`x-access-token:${token}`).toString('base64');
    const pushed = await git(worktree, ['push', `--force-with-lease=${ref}:`, `${target}.git`, `${commit}:${ref}`], {
      ...gitEnv, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${credential}`,
      GIT_CONFIG_KEY_1: 'http.followRedirects', GIT_CONFIG_VALUE_1: 'false',
    }).then(() => true, () => false);
    current = await lookup();
    if (current.pr) return current.pr;
    if (current.absent) throw new Error(pushed ? 'Pushed branch was not observed' : 'Push failed and branch was not reconciled');
  }
  const created = await call('/pulls', { title, body: `Review app fixes and performance evidence.\n\n${marker}`,
    head: branch, base: baseBranch, draft: true }).then(async response => { await response.body?.cancel(); return true; }).catch(() => false);
  const { pr } = await lookup();
  if (!pr) throw new Error(created ? 'Created PR was not observed' : 'PR creation failed and was not reconciled');
  return pr;
}
