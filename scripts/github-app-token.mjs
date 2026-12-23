import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';

// Prints a short-lived GitHub App installation access token on stdout.
// Metadata goes to stderr so stdout can be captured directly as CREW_GITHUB_TOKEN.
const appId = process.env.GITHUB_APP_ID;
const repo = process.env.GITHUB_APP_REPO ?? 'skndash96/sponge-demo-app';
const keyPath = process.env.GITHUB_APP_PRIVATE_KEY_PATH;
if (!appId || !/^[0-9]+$/.test(appId)) throw new Error('Set GITHUB_APP_ID to the numeric GitHub App ID');
if (!keyPath) throw new Error('Set GITHUB_APP_PRIVATE_KEY_PATH to the App private key file');

const privateKey = await readFile(keyPath, 'utf8');
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const jwt = [encode({ alg: 'RS256', typ: 'JWT' }), encode({ iat: now - 60, exp: now + 540, iss: appId })].join('.');
const signature = createSign('RSA-SHA256').update(jwt).sign(privateKey, 'base64url');
const auth = `${jwt}.${signature}`;

async function api(path, body) {
  const response = await fetch(`https://api.github.com${path}`, {
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: `Bearer ${auth}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub API returned ${response.status} for ${path}`);
  return response.json();
}

const installation = process.env.GITHUB_APP_INSTALLATION_ID
  ? { id: Number(process.env.GITHUB_APP_INSTALLATION_ID) }
  : await api(`/repos/${repo}/installation`);
if (!Number.isInteger(installation.id)) throw new Error('No GitHub App installation found for repository');
const token = await api(`/app/installations/${installation.id}/access_tokens`, {});
if (typeof token.token !== 'string' || !token.token) throw new Error('GitHub did not return an installation token');
console.error(`Installation ${installation.id} for ${repo}; expires ${token.expires_at}; permissions: ${Object.entries(token.permissions ?? {}).map(([k, v]) => `${k}=${v}`).join(', ')}`);
process.stdout.write(`${token.token}\n`);
