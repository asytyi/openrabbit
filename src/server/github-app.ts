import { sign, type KeyObject } from 'node:crypto';
import { Octokit } from '@octokit/rest';

function client(token: string, signal: AbortSignal): Octokit {
  return new Octokit({
    auth: token,
    request: {
      fetch: (url: string, options?: RequestInit) => fetch(url, {
        ...options,
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000), ...(options?.signal ? [options.signal] : [])]),
      }),
    },
  });
}

export class GitHubApp {
  private login?: string;

  constructor(private readonly appId: string, private readonly key: KeyObject) {}

  private appClient(signal: AbortSignal): Octokit {
    const time = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ iat: time - 60, exp: time + 540, iss: this.appId })).toString('base64url');
    const unsigned = `${header}.${payload}`;
    const signature = sign('RSA-SHA256', Buffer.from(unsigned), this.key).toString('base64url');
    return client(`${unsigned}.${signature}`, signal);
  }

  async install(installationId: number, repositoryId: number, signal: AbortSignal): Promise<{
    token: string;
    octokit: Octokit;
    botLogin: string;
  }> {
    const app = this.appClient(signal);
    if (!this.login) {
      const { data } = await app.request('GET /app');
      if (!data?.slug) throw new Error('GitHub did not return the application slug.');
      this.login = `${data.slug}[bot]`;
    }
    const { data } = await app.rest.apps.createInstallationAccessToken({
      installation_id: installationId,
      repository_ids: [repositoryId],
    });
    return { token: data.token, octokit: client(data.token, signal), botLogin: this.login };
  }
}
