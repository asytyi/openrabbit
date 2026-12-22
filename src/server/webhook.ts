import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';

export interface ReviewJob {
  id: string;
  installationId: number;
  repositoryId: number;
  owner: string;
  repo: string;
  pullNumber: number;
  requester?: string;
  reply?: { commentId: number; threadId: number };
}

interface WebhookOptions {
  organization: string;
  branchMatchers: readonly RegExp[];
  webhookSecret: string;
  enqueue: (job: ReviewJob) => void;
}

const MAX_PAYLOAD_BYTES = 25 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function reviewJob(event: string, value: unknown, options: WebhookOptions): ReviewJob | undefined {
  const payload = record(value);
  const repository = record(payload.repository);
  const owner = record(repository.owner).login;
  const organization = record(payload.organization).login;
  const installationId = record(payload.installation).id;
  const { id: repositoryId, name: repo } = repository;
  if (
    typeof owner !== 'string' || owner.toLowerCase() !== options.organization ||
    typeof organization !== 'string' || organization.toLowerCase() !== options.organization ||
    typeof repo !== 'string' || !repo || !isId(repositoryId) || !isId(installationId)
  ) return;

  let pullNumber: unknown;
  let requester: string | undefined;
  let reply: ReviewJob['reply'];
  let trigger: string;

  if (event === 'pull_request' && payload.action === 'opened') {
    const pull = record(payload.pull_request);
    const base = record(pull.base);
    const head = record(pull.head);
    const target = base.ref;
    if (
      pull.state !== 'open' || record(base.repo).id !== repositoryId || record(head.repo).id !== repositoryId ||
      typeof target !== 'string' || !options.branchMatchers.some((pattern) => pattern.test(target))
    ) return;
    pullNumber = pull.number;
    trigger = 'opened';
  } else if (event === 'issue_comment' && payload.action === 'created') {
    const issue = record(payload.issue);
    const comment = record(payload.comment);
    const actor = record(comment.user);
    if (
      issue.state !== 'open' || !record(issue.pull_request).url || comment.body !== '/review' ||
      !isId(comment.id) || actor.type !== 'User' || typeof actor.login !== 'string' || !actor.login
    ) return;
    pullNumber = issue.number;
    requester = actor.login;
    trigger = `comment:${comment.id}`;
  } else if (event === 'pull_request_review_comment' && payload.action === 'created') {
    const pull = record(payload.pull_request);
    const comment = record(payload.comment);
    const { id: commentId, in_reply_to_id: threadId } = comment;
    if (pull.state !== 'open' || record(comment.user).type !== 'User' || !isId(commentId) || !isId(threadId)) return;
    pullNumber = pull.number;
    reply = { commentId, threadId };
    trigger = `reply:${commentId}`;
  } else {
    return;
  }

  if (!isId(pullNumber)) return;
  const id = createHash('sha256').update(`${repositoryId}:${pullNumber}:${trigger}`).digest('hex');
  return { id, installationId, repositoryId, owner, repo, pullNumber, requester, reply };
}

function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_PAYLOAD_BYTES) chunks.push(chunk);
      else resolve(undefined);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
    request.on('aborted', () => reject(new Error('Webhook connection closed.')));
  });
}

export function createWebhookServer(options: WebhookOptions) {
  return createServer({ requestTimeout: 10_000 }, async (request, response) => {
    if (request.method === 'GET' && request.url === '/healthz') {
      response.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n');
      return;
    }
    if (request.method !== 'POST' || request.url !== '/webhooks/github') {
      response.writeHead(404).end();
      return;
    }
    const signature = request.headers['x-hub-signature-256'];
    const event = request.headers['x-github-event'];
    if (typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/.test(signature)) {
      response.writeHead(401).end();
      return;
    }
    if (typeof event !== 'string') {
      response.writeHead(400).end();
      return;
    }

    let body: Buffer | undefined;
    try {
      body = await readBody(request);
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (!body) {
      response.writeHead(413, { connection: 'close' }).end();
      return;
    }
    const digest = createHmac('sha256', options.webhookSecret).update(body).digest();
    if (!timingSafeEqual(digest, Buffer.from(signature.slice(7), 'hex'))) {
      response.writeHead(401).end();
      return;
    }

    let job: ReviewJob | undefined;
    try {
      job = reviewJob(event, JSON.parse(body.toString('utf8')), options);
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (!job) {
      response.writeHead(204).end();
      return;
    }
    try {
      options.enqueue(job);
      response.writeHead(202).end();
    } catch {
      console.error('Unable to persist a GitHub webhook job.');
      response.writeHead(503).end();
    }
  });
}
