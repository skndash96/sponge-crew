import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface ScriptPublication {
  /** Absolute path to a trusted local Git repository containing the pinned commit. */
  sourceRepo: string;
  baseCommit: string;
  baseBranch: string;
  files: Readonly<Record<string, string>>;
}

export interface PublicationApproval {
  readonly target: string;
  readonly key: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly baseCommit: string;
  readonly commit: string;
  readonly paths: readonly string[];
}

export interface ScriptPullRequest {
  url: string;
  state: 'open' | 'closed' | 'merged';
  baseBranch: string;
  headCommit: string;
  key: string | null;
}

export interface ScriptPublisherTransport {
  /** Stable, canonical remote identity; must not contain credentials. */
  readonly target: string;
  lookup(intent: PublicationApproval): Promise<{ branchCommit: string | null; pr: ScriptPullRequest | null }>;
  /** Create only, with a server-enforced absent-ref precondition; never overwrite. */
  push(intent: PublicationApproval, worktree: string): Promise<void>;
  createPullRequest(intent: PublicationApproval): Promise<void>;
}

export type ScriptPublicationResult =
  | { status: 'denied' | 'unchanged'; intent: PublicationApproval }
  | { status: 'published'; intent: PublicationApproval; pr: ScriptPullRequest };

const gitEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
  GIT_AUTHOR_NAME: 'Sponge Crew', GIT_AUTHOR_EMAIL: 'sponge-crew@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'Sponge Crew', GIT_COMMITTER_EMAIL: 'sponge-crew@users.noreply.github.com',
  GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
};

async function git(cwd: string, args: string[], env = gitEnv): Promise<string> {
  // Do not expose subprocess output (remote output and configuration may contain secrets).
  try {
    const { stdout } = await exec('git', args, { cwd, env, timeout: 120_000 });
    return stdout.trim();
  } catch {
    throw new Error(`Git operation failed (${args[0]})`);
  }
}

function checkedFiles(files: ScriptPublication['files'], combined: boolean): [string, string][] {
  const entries = Object.entries(files).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  if (entries.length === 0) throw new Error('At least one perf/k6 file is required');
  for (const [path, text] of entries) {
    const parts = path.split('/');
    const allowed = combined ? /^(?:src|perf\/k6)\/[A-Za-z0-9_][A-Za-z0-9_.-]*\.js$/.test(path) ||
      path === 'perf/reports/summary.json' : path.startsWith('perf/k6/');
    if (!allowed || parts.some(part => !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part) || part.endsWith('.')) ||
        typeof text !== 'string') throw new Error(combined ? 'Invalid combined publication path or content' : 'Only plain relative paths under perf/k6 are allowed');
  }
  if (combined && !['src/', 'perf/k6/', 'perf/reports/'].every(prefix => entries.some(([path]) => path.startsWith(prefix)))) {
    throw new Error('Combined publication requires app fixes, k6 scripts and a report');
  }
  const paths = entries.map(([path]) => path.toLowerCase()).sort();
  const seen = new Set<string>();
  for (const path of paths) {
    const parts = path.split('/');
    if (seen.has(path) || parts.some((_, i) => seen.has(parts.slice(0, i).join('/')))) {
      throw new Error('Overlapping or case-colliding output paths');
    }
    seen.add(path);
  }
  return entries;
}

async function checkedWrite(worktree: string, path: string, text: string): Promise<void> {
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

function matchedPr(intent: PublicationApproval, state: Awaited<ReturnType<ScriptPublisherTransport['lookup']>>): ScriptPullRequest | null {
  if (state.branchCommit !== null && state.branchCommit !== intent.commit) throw new Error('Publication branch collision');
  if (state.pr && (state.pr.key !== intent.key || state.pr.baseBranch !== intent.baseBranch || state.pr.headCommit !== intent.commit)) {
    throw new Error('Publication pull request collision');
  }
  // A closed or merged matching PR is a terminal publication, not permission to reopen it.
  return state.pr;
}

/** Materialize locally, then publish only after the caller explicitly approves this exact intent. */
export async function publishScripts(
  input: ScriptPublication,
  dependencies: { transport: ScriptPublisherTransport; approve: (intent: PublicationApproval) => Promise<boolean> },
): Promise<ScriptPublicationResult> {
  return publish(input, dependencies.transport.target, false, async intent =>
    await dependencies.approve(intent) === true ? dependencies.transport : undefined);
}

export function publishFixBundle(input: ScriptPublication, target: string,
  authorize: (intent: PublicationApproval) => Promise<ScriptPublisherTransport | undefined>) {
  return publish(input, target, true, authorize);
}

async function publish(input: ScriptPublication, target: string, combined: boolean,
  authorize: (intent: PublicationApproval) => Promise<ScriptPublisherTransport | undefined>): Promise<ScriptPublicationResult> {
  const { baseBranch, baseCommit, sourceRepo } = input;
  if (!target || !sha.test(baseCommit) || !isAbsolute(sourceRepo) || !/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(baseBranch)) {
    throw new Error('Expected target, full pinned commit, local absolute repository path, and base branch');
  }
  const entries = checkedFiles(input.files, combined);
  const scratch = await mkdtemp(join(tmpdir(), 'sponge-script-publisher-'));
  const worktree = join(scratch, 'app');
  try {
    await git(scratch, ['check-ref-format', `refs/heads/${baseBranch}`]);
    await git(scratch, ['clone', '--local', '--no-hardlinks', '--no-checkout', '--template=', '--', await realpath(sourceRepo), worktree]);
    // Only an exact commit object is accepted, not an annotated tag or a moving ref.
    if (await git(worktree, ['cat-file', '-t', baseCommit]) !== 'commit') throw new Error('Pin is not a commit');
    await git(worktree, ['checkout', '--detach', baseCommit]);
    const key = createHash('sha256').update(JSON.stringify([combined ? 'fix-publisher/v1' : 'script-publisher/v1', target, baseCommit, baseBranch, entries])).digest('hex');
    for (const [path, text] of entries) {
      await checkedWrite(worktree, path, text);
      const blob = await git(worktree, ['hash-object', '-w', '--no-filters', '--', path]);
      await git(worktree, ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`]);
    }
    const tree = await git(worktree, ['write-tree']);
    const unchanged = tree === await git(worktree, ['rev-parse', `${baseCommit}^{tree}`]);
    const allowedPaths = new Set(entries.map(([path]) => path));
    const changed = await git(worktree, ['diff-tree', '-r', '--no-renames', '--no-commit-id', '--name-only', '-z', baseCommit, tree]);
    if (changed.split('\0').some(path => path && !allowedPaths.has(path))) {
      throw new Error('Publication would change unexpected paths');
    }
    if (combined && changed.split('\0').filter(Boolean).length !== entries.length) {
      throw new Error('Combined publication must contain only changed files');
    }
    const title = combined ? 'Publish app fixes, k6 scripts and report' : 'Publish k6 scripts';
    const commit = unchanged ? baseCommit : await git(worktree, ['commit-tree', tree, '-p', baseCommit, '-m', `${title}\n\n${combined ? 'Fix' : 'Script'}-Publication: ${key}`]);
    const intent: PublicationApproval = Object.freeze({ target, key, branch: `sponge/${combined ? 'fix' : 'perf-k6'}/${key}`, baseCommit, baseBranch, commit,
      paths: Object.freeze(entries.map(([path]) => path)) });
    if (unchanged) return { status: 'unchanged', intent };
    const transport = await authorize(intent);
    if (!transport) return { status: 'denied', intent };
    if (transport.target !== target) throw new Error('Publication target mismatch');
    let state = await transport.lookup(intent);
    let pr = matchedPr(intent, state);
    if (pr) return { status: 'published', intent, pr };
    if (state.branchCommit === null) {
      let pushFailed = false;
      try { await transport.push(intent, worktree); } catch { pushFailed = true; }
      state = await transport.lookup(intent);
      pr = matchedPr(intent, state);
      if (pr) return { status: 'published', intent, pr };
      if (state.branchCommit !== commit) throw new Error(pushFailed ? 'Push failed and branch was not reconciled' : 'Pushed branch was not observed');
    }
    let createFailed = false;
    try { await transport.createPullRequest(intent); } catch { createFailed = true; }
    state = await transport.lookup(intent);
    pr = matchedPr(intent, state);
    if (!pr) throw new Error(createFailed ? 'PR creation failed and was not reconciled' : 'Created PR was not observed');
    return { status: 'published', intent, pr };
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

/** Explicit opt-in for github.com only. Use a token with Contents and Pull requests write access. */
interface GitHubOptions {
  owner: string;
  repo: string;
  token: string;
  fetch?: typeof fetch;
}

export function createGitHubScriptTransport(options: GitHubOptions): ScriptPublisherTransport {
  return githubTransport(options, false);
}

export function createGitHubFixTransport(options: GitHubOptions): ScriptPublisherTransport {
  return githubTransport(options, true);
}

function githubTransport(options: GitHubOptions, combined: boolean): ScriptPublisherTransport {
  const { owner, repo, token } = options;
  const request = options.fetch ?? fetch;
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(repo) ||
      !/^[A-Za-z0-9_]+$/.test(token)) throw new Error('Invalid GitHub transport configuration');
  const slug = `${owner}/${repo}`.toLowerCase();
  const target = `https://github.com/${slug}`;
  const api = `https://api.github.com/repos/${slug}`;
  const marker = (intent: PublicationApproval) => `<!-- ${combined ? 'fix' : 'script'}-publication:${intent.key} -->`;
  function check(intent: PublicationApproval) {
    if (intent.target !== target || !/^[0-9a-f]{64}$/.test(intent.key) || intent.branch !== `sponge/${combined ? 'fix' : 'perf-k6'}/${intent.key}` ||
        !sha.test(intent.commit)) throw new Error('Invalid GitHub publication intent');
  }
  async function call(path: string, body?: object, missing = false) {
    const response = await request(`${api}${path}`, {
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
    });
    if (!response.ok && !(missing && response.status === 404)) throw new Error(`GitHub API returned ${response.status}`);
    return response;
  }
  return {
    target,
    async lookup(intent) {
      check(intent);
      const ref = await call(`/git/ref/heads/${intent.branch}`, undefined, true);
      const branchCommit: string | null = ref.status === 404 ? null : (await ref.json()).object.sha;
      if (branchCommit !== null && !sha.test(branchCommit)) throw new Error('Invalid GitHub branch response');
      const query = new URLSearchParams({ state: 'all', head: `${owner}:${intent.branch}`, per_page: '100' });
      const response = await call(`/pulls?${query}`);
      const pulls: GitHubPull[] = await response.json();
      if (pulls.length > 1 || response.headers.get('link')?.includes('rel="next"')) {
        throw new Error('Multiple GitHub pull requests for publication branch');
      }
      const pull = pulls[0];
      if (!pull) return { branchCommit, pr: null };
      // A deleted branch may leave a PR without a head repo; it cannot authorize a new write.
      if (pull.head.ref !== intent.branch || (pull.head.repo?.full_name.toLowerCase() !== slug &&
          !(pull.head.repo === null && pull.state === 'closed' && branchCommit === null))) {
        throw new Error('Unexpected GitHub pull request head');
      }
      return { branchCommit, pr: { url: pull.html_url, state: pull.merged_at ? 'merged' : pull.state,
        baseBranch: pull.base.ref, headCommit: pull.head.sha,
        key: pull.body?.split(/\r?\n/).includes(marker(intent)) ? intent.key : null } };
    },
    async push(intent, worktree) {
      check(intent);
      const ref = `refs/heads/${intent.branch}`;
      const credential = Buffer.from(`x-access-token:${token}`).toString('base64');
      await git(worktree, ['push', `--force-with-lease=${ref}:`, `${target}.git`, `${intent.commit}:${ref}`], {
        ...gitEnv, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${credential}`,
        GIT_CONFIG_KEY_1: 'http.followRedirects', GIT_CONFIG_VALUE_1: 'false',
      });
    },
    async createPullRequest(intent) {
      check(intent);
      const title = combined ? 'Publish app fixes, k6 scripts and report' : 'Publish k6 scripts';
      const response = await call('/pulls', { title, body: `${combined ? 'Review app fixes and performance evidence.' : 'Generated k6 scripts.'}\n\n${marker(intent)}`,
        head: intent.branch, base: intent.baseBranch, draft: true });
      await response.body?.cancel();
    },
  };
}
