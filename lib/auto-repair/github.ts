import 'server-only';

/**
 * GitHub access of the auto-repair on the site: the bot's buttons and the start of incident
 * repairs. AUTOREPAIR_GITHUB_TOKEN (or GITHUB_TOKEN) needs Pull requests, Issues and Actions: write.
 */
export type GithubRepo = { token: string; owner: string; repo: string; base: string };

export function githubRepo(): GithubRepo | null {
  const token = (process.env.AUTOREPAIR_GITHUB_TOKEN || process.env.GITHUB_TOKEN)?.trim();
  const repository = process.env.GITHUB_REPOSITORY?.trim() || 'jchub';
  const [owner, repo] = repository.includes('/')
    ? repository.split('/')
    : [process.env.GITHUB_OWNER?.trim() || 'jchubassistance-collab', repository];
  if (!token || !/^[\w.-]+$/.test(owner || '') || !/^[\w.-]+$/.test(repo || '')) return null;
  return { token, owner, repo, base: process.env.AUTOREPAIR_BASE_BRANCH?.trim() || 'main' };
}

export async function github<T>(config: GithubRepo, path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const response = await fetch(`https://api.github.com/repos/${config.owner}/${config.repo}${path}`, {
    method: init.method || 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'jchub-auto-repair',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: 'no-store',
    signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
  });
  if (response.status === 204) return undefined as T;
  const data = await response.json().catch(() => null) as { message?: string } | null;
  if (!response.ok) throw new Error(`GitHub ${response.status} : ${String(data?.message || 'erreur inconnue').slice(0, 200)}`);
  return data as T;
}
