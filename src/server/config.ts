import { createPrivateKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { compileBranchPattern } from '../branch-pattern.js';

export interface ServerConfig {
  port: number;
  databasePath: string;
  reviewTimeoutMs: number;
  organization: string;
  branchPatterns: string[];
  branchMatchers: RegExp[];
  appId: string;
  appKey: KeyObject;
  webhookSecret: string;
  llmApiKey: string;
  llmApiUrl: string;
  llmModel: string;
}

export function readServerConfig(env: NodeJS.ProcessEnv): ServerConfig {
  function required(name: string): string {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Set ${name}.`);
    return value;
  }

  function secret(name: string): string {
    const file = env[`${name}_FILE`]?.trim();
    if (!file) return required(name);
    let value: string;
    try {
      value = readFileSync(file, 'utf8').trim();
    } catch {
      throw new Error(`Unable to read ${name}_FILE.`);
    }
    if (!value) throw new Error(`${name}_FILE is empty.`);
    return value;
  }

  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('PORT must be a valid TCP port.');

  const reviewTimeout = env.OPENRABBIT_REVIEW_TIMEOUT_SECONDS?.trim() || '1800';
  const reviewTimeoutSeconds = Number(reviewTimeout);
  // Node's timers support delays up to 2^31 - 1 milliseconds.
  if (!/^\d+$/.test(reviewTimeout) || reviewTimeoutSeconds < 1 || reviewTimeoutSeconds > 2_147_483) {
    throw new Error('OPENRABBIT_REVIEW_TIMEOUT_SECONDS must be an integer from 1 to 2147483.');
  }

  const branchPatterns = (env.OPENRABBIT_BRANCH_PATTERNS ?? 'review*,master*').split(',').map((pattern) => pattern.trim());
  const branchMatchers = branchPatterns.map(compileBranchPattern);
  const organization = required('GITHUB_ORGANIZATION').toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(organization)) throw new Error('Set GITHUB_ORGANIZATION to the GitHub organization login.');
  const appId = required('GITHUB_APP_ID');
  if (!/^\d+$/.test(appId)) throw new Error('GITHUB_APP_ID must be numeric.');

  const privateKey = secret('GITHUB_APP_PRIVATE_KEY');
  let appKey: KeyObject;
  try {
    appKey = createPrivateKey(privateKey.replace(/\\n/g, '\n'));
  } catch {
    throw new Error('GITHUB_APP_PRIVATE_KEY must be a PEM private key.');
  }
  if (appKey.asymmetricKeyType !== 'rsa') throw new Error('GITHUB_APP_PRIVATE_KEY must be an RSA key.');

  let endpoint: URL;
  try {
    endpoint = new URL(env.LLM_API_URL ?? 'https://routerai.ru/api/v1');
  } catch {
    throw new Error('LLM_API_URL must be an HTTPS base URL.');
  }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('LLM_API_URL must be an HTTPS base URL without credentials, query, or fragment.');
  }

  return {
    port,
    databasePath: env.OPENRABBIT_DATABASE?.trim() || 'data/openrabbit.sqlite',
    reviewTimeoutMs: reviewTimeoutSeconds * 1000,
    organization,
    branchPatterns,
    branchMatchers,
    appId,
    appKey,
    webhookSecret: secret('GITHUB_WEBHOOK_SECRET'),
    llmApiKey: secret('LLM_API_KEY'),
    llmApiUrl: endpoint.toString(),
    llmModel: env.LLM_MODEL?.trim() || 'moonshotai/kimi-k2.7-code',
  };
}
