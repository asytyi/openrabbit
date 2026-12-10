import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { readServerConfig } from '../dist/server/config.js';
import { GitHubApp } from '../dist/server/github-app.js';
import { ReviewQueue } from '../dist/server/queue.js';
import { createWebhookServer } from '../dist/server/webhook.js';
import { createJobProcessor, runWorker } from '../dist/server/worker.js';

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const config = readServerConfig({
  GITHUB_ORGANIZATION: 'ExampleOrg',
  GITHUB_APP_ID: '12345',
  GITHUB_APP_PRIVATE_KEY: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  GITHUB_WEBHOOK_SECRET: 'test-webhook-secret',
  LLM_API_KEY: 'test-model-key',
});

function fixture(name, id, branch = 'review-docs') {
  const owner = { login: 'exampleorg' };
  const repo = { name, id, owner };
  const pull = {
    number: 7, state: 'open', title: 'Update parser', body: 'Fixes #6', draft: true,
    base: { ref: branch, sha: 'base-sha', repo },
    head: { ref: 'feature', sha: 'head-sha', repo },
  };
  const payload = { organization: owner, installation: { id: 11 }, repository: repo };
  return {
    pull, opened: { ...payload, action: 'opened', pull_request: pull },
    command: (commentId, login = 'maintainer') => ({
      ...payload, action: 'created', issue: { number: 7, state: 'open', pull_request: { url: 'https://api.github.com/pull/7' } },
      comment: { id: commentId, body: '/review', user: { type: 'User', login } },
    }),
  };
}

async function webhook(t, queue) {
  const server = createWebhookServer({ ...config, enqueue: (job) => queue.enqueue(job) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/webhooks/github`;
  return async (event, payload, secret = config.webhookSecret) => {
    const body = JSON.stringify(payload);
    const digest = createHmac('sha256', secret).update(body).digest('hex');
    const response = await fetch(url, {
      method: 'POST', headers: { 'x-github-event': event, 'x-hub-signature-256': `sha256=${digest}` }, body,
    });
    return response.status;
  };
}

test('accepts eligible signed events from any installed organization repository', async (t) => {
  const queue = new ReviewQueue(':memory:');
  t.after(() => queue.close());
  const send = await webhook(t, queue);
  const a = fixture('existing', 21);
  const b = fixture('new-repo', 22, 'master-release');
  const otherBranch = fixture('existing', 21, 'main');
  const fork = fixture('existing', 21);
  fork.pull.head.repo = { id: 333 };

  assert.equal(await send('pull_request', a.opened, 'wrong-secret'), 401);
  assert.equal(await send('pull_request', { ...a.opened, organization: { login: 'external' } }), 204);
  assert.equal(await send('pull_request', { ...a.opened, action: 'synchronize' }), 204);
  assert.equal(await send('pull_request', otherBranch.opened), 204);
  assert.equal(await send('pull_request', fork.opened), 204);
  assert.equal(await send('pull_request', fixture('nested', 23, 'master/release').opened), 204);
  const ordinaryComment = a.command(101);
  delete ordinaryComment.issue.pull_request;
  assert.equal(await send('issue_comment', ordinaryComment), 204);
  assert.equal(queue.claim(), undefined);

  assert.equal(await send('pull_request', a.opened), 202);
  assert.equal(await send('pull_request', a.opened), 202);
  assert.equal(await send('pull_request', b.opened), 202);
  assert.equal(await send('issue_comment', a.command(102)), 202);
  assert.equal(await send('issue_comment', a.command(102)), 202);
  assert.equal(await send('issue_comment', a.command(103)), 202);

  const claimed = [queue.claim(), queue.claim()];
  assert.deepEqual(claimed.map((job) => job.repo), ['existing', 'new-repo']);
  assert.equal(queue.claim(), undefined, 'jobs for the same PR are serialized');
  claimed.forEach((job) => queue.finish(job));
  for (let i = 0; i < 2; i++) {
    const job = queue.claim();
    assert.equal(job.requester, 'maintainer');
    queue.finish(job);
  }
  assert.equal(queue.claim(), undefined);
});

test('keeps accepted jobs and deduplication across service restarts', () => {
  const directory = mkdtempSync(join(tmpdir(), 'openrabbit-queue-'));
  const path = join(directory, 'queue.sqlite');
  let queue = new ReviewQueue(path);
  const job = { id: 'example-id', owner: 'exampleorg', repo: 'repo', repositoryId: 21, installationId: 11, pullNumber: 7 };
  try {
    queue.enqueue(job, 1000);
    const original = queue.claim(1000);
    queue.close();
    queue = new ReviewQueue(path);
    assert.equal(queue.claim(2000), undefined);
    const recovered = queue.claim(62_000);
    assert.equal(recovered.id, job.id);
    assert.equal(recovered.attempts, 2);
    assert.notEqual(recovered.lease, original.lease);
    queue.finish(original);
    assert.equal(queue.renew(recovered, 62_002), true, 'a stale worker cannot finalize a recovered job');
    queue.finish(recovered);
    queue.enqueue(job, 63_000);
    assert.equal(queue.claim(63_000), undefined);
  } finally {
    queue.close();
    assert.match(relative(realpathSync(tmpdir()), realpathSync(directory)), /^openrabbit-queue-[a-zA-Z0-9]+$/);
    rmSync(directory, { recursive: true, maxRetries: 5, retryDelay: 100 });
  }
});

function jsonBody(options) {
  return JSON.parse(typeof options.body === 'string' ? options.body : Buffer.from(options.body).toString());
}

test('reads the PR with an installation token and publishes distinct, idempotent reviews', async (t) => {
  const mock = new MockAgent();
  const dispatcher = getGlobalDispatcher();
  mock.disableNetConnect();
  mock.enableNetConnect(/^127\.0\.0\.1:\d+$/);
  setGlobalDispatcher(mock);
  t.after(async () => { setGlobalDispatcher(dispatcher); await mock.close(); });
  const github = mock.get('https://api.github.com');
  const githubJson = (options) => github.intercept(options).defaultReplyHeaders({ 'content-type': 'application/json' });
  const llm = mock.get('https://routerai.ru');
  const queue = new ReviewQueue(':memory:');
  t.after(() => queue.close());
  const send = await webhook(t, queue);
  const repo = fixture('payment', 23, 'master');
  const base = '/repos/exampleorg/payment';
  const prPath = `${base}/pulls/7`;
  const bot = { login: 'org-reviewer[bot]' };
  const reviews = [];
  const notices = [];
  let modelCalls = 0;
  const jwtHeader = /^bearer [\w-]+\.[\w-]+\.[\w-]+$/i;
  const appToken = /^(?:token|bearer) ghs_mock_installation$/i;
  const headers = { authorization: appToken };

  githubJson({ path: '/app', headers: { authorization: jwtHeader } }).reply(200, (request) => {
    const auth = Array.isArray(request.headers) ? request.headers[request.headers.indexOf('authorization') + 1] : request.headers.authorization;
    const [header, payload, signature] = auth.split(' ')[1].split('.');
    assert.equal(JSON.parse(Buffer.from(payload, 'base64url')).iss, '12345');
    assert.equal(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), keys.publicKey, Buffer.from(signature, 'base64url')), true);
    return { slug: 'org-reviewer' };
  });
  githubJson({ method: 'POST', path: '/app/installations/11/access_tokens', headers: { authorization: jwtHeader } })
    .reply(201, (request) => {
      assert.deepEqual(jsonBody(request).repository_ids, [23]);
      return { token: 'ghs_mock_installation' };
    }).persist();
  githubJson({ path: `${prPath}/reviews?per_page=100`, headers }).reply(200, () => reviews).persist();
  githubJson({ path: prPath, headers }).reply(200, repo.pull).persist();
  githubJson({ path: `${base}/collaborators/maintainer/permission`, headers }).reply(200, { permission: 'write' }).persist();
  githubJson({ path: `${base}/collaborators/reader/permission`, headers }).reply(200, { permission: 'read' }).persist();
  githubJson({ path: `${prPath}/files?per_page=100`, headers }).reply(200, [{
    filename: 'src/parse.ts', patch: '@@ -1,0 +1,1 @@\n+return parse(input);',
  }]).persist();
  githubJson({ path: `${base}/issues/6`, headers }).reply(200, { number: 6, title: 'Handle null', body: 'Issue context', state: 'open' }).persist();
  githubJson({ path: new RegExp(`${base}/contents/src(?:/|%2F)parse\\.ts`), headers })
    .reply(200, { content: Buffer.from('return parse(input);').toString('base64') }).persist();
  githubJson({ method: 'POST', path: `${prPath}/reviews`, headers }).reply(200, (request) => {
    const review = jsonBody(request);
    reviews.push({ ...review, user: bot });
    return review;
  }).persist();
  githubJson({ path: `${base}/issues/7/comments?per_page=100`, headers }).reply(200, () => notices).persist();
  githubJson({ method: 'POST', path: `${base}/issues/7/comments`, headers }).reply(201, (request) => {
    const notice = jsonBody(request);
    notices.push({ ...notice, user: bot });
    return notice;
  }).persist();
  llm.intercept({ method: 'POST', path: '/api/v1/chat/completions', headers: { authorization: 'Bearer test-model-key' } })
    .reply(200, (request) => {
      modelCalls++;
      const { model, messages } = jsonBody(request);
      assert.equal(model, 'moonshotai/kimi-k2.7-code');
      assert.match(messages[1].content, /Issue context/);
      assert.match(messages[1].content, /return parse\(input\)/);
      return { choices: [{ message: { content: JSON.stringify({
        summary: { verdict: 'needs changes', overview: 'Нужно уточнить обработку входа.' },
        comments: [{ path: 'src/parse.ts', line: 1, body: 'Нужно обработать пустое значение.', type: 'bug' }],
      }) } }] };
    }).persist();

  const process = createJobProcessor(new GitHubApp(config.appId, config.appKey), config);
  assert.equal(await send('pull_request', repo.opened), 202);
  assert.equal(await send('issue_comment', repo.command(90)), 202);
  assert.equal(await send('issue_comment', repo.command(91, 'reader')), 202);
  for (let i = 0; i < 3; i++) {
    const job = queue.claim();
    await process(job, AbortSignal.timeout(2000));
    await process(job, AbortSignal.timeout(2000)); // Simulate recovery after GitHub accepted the POST.
    queue.finish(job);
  }
  assert.equal(reviews.length, 2);
  assert.equal(modelCalls, 2);
  for (const review of reviews) {
    assert.equal(review.event, 'COMMENT');
    assert.equal(review.commit_id, 'head-sha');
    assert.equal(review.comments.length, 1);
  }

  assert.equal(await send('issue_comment', repo.command(92)), 202);
  const failed = { ...queue.claim(), phase: 'notify' };
  await process(failed, AbortSignal.timeout(2000));
  await process(failed, AbortSignal.timeout(2000));
  assert.equal(notices.length, 1);
  assert.match(notices[0].body, /\/review/);
});

test('retries temporary API errors, then schedules one notification', async (t) => {
  const queue = new ReviewQueue(':memory:');
  t.after(() => queue.close());
  queue.enqueue({ id: 'retry', owner: 'exampleorg', repo: 'repo', repositoryId: 21, installationId: 11, pullNumber: 7 });
  const reschedule = queue.requeue.bind(queue);
  const delays = [];
  queue.requeue = (job, availableAt, ...rest) => {
    delays.push(availableAt - Date.now());
    reschedule(job, Date.now(), ...rest);
  };
  const stop = new AbortController();
  const phases = [];
  await runWorker(queue, async (job) => {
    phases.push([job.phase, job.attempts]);
    if (job.phase === 'notify') return stop.abort();
    throw Object.assign(new Error('temporary error'), { status: 503 });
  }, stop.signal);
  assert.deepEqual(phases, [['review', 1], ['review', 2], ['review', 3], ['notify', 1]]);
  assert.ok(delays[0] >= 14_900 && delays[1] >= 59_900);
  assert.equal(queue.claim(), undefined);
});
