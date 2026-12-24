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
const serverEnv = {
  GITHUB_ORGANIZATION: 'ExampleOrg',
  GITHUB_APP_ID: '12345',
  GITHUB_APP_PRIVATE_KEY: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  GITHUB_WEBHOOK_SECRET: 'test-webhook-secret',
  LLM_API_KEY: 'test-model-key',
};
const config = readServerConfig(serverEnv);

test('reads the review timeout in seconds and defaults to 30 minutes', () => {
  assert.equal(config.reviewTimeoutMs, 1_800_000);
  for (const [value, expected] of [['', 1_800_000], [' 2700 ', 2_700_000], ['2147483', 2_147_483_000]]) {
    assert.equal(readServerConfig({ ...serverEnv, OPENRABBIT_REVIEW_TIMEOUT_SECONDS: value }).reviewTimeoutMs, expected);
  }
  for (const value of ['0', '-1', '1.5', '30m', '2147484']) {
    assert.throws(() => readServerConfig({ ...serverEnv, OPENRABBIT_REVIEW_TIMEOUT_SECONDS: value }), /OPENRABBIT_REVIEW_TIMEOUT_SECONDS/);
  }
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

test('updates the first review and keeps OpenRabbit threads across commands and retries', async (t) => {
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
  const bot = { login: 'org-reviewer[bot]', type: 'Bot' };
  const author = { login: 'maintainer', type: 'User' };
  const reviews = [];
  const notices = [];
  const progressComments = new Map();
  const acknowledgments = [];
  const inlineComments = [];
  const threadReplies = [];
  const newFindings = [];
  let code = 'return parse(input);';
  let modelCalls = 0;
  let largeDiff = false;
  let failProgressDelete = false;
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
  githubJson({ path: `${prPath}/comments?per_page=100`, headers }).reply(200, () => inlineComments).persist();
  githubJson({ path: prPath, headers }).reply(200, () => repo.pull).persist();
  githubJson({ path: `${base}/collaborators/maintainer/permission`, headers }).reply(200, { permission: 'write' }).persist();
  githubJson({ path: `${base}/collaborators/reader/permission`, headers }).reply(200, { permission: 'read' }).persist();
  githubJson({ path: `${prPath}/files?per_page=100`, headers }).reply(200, () => {
    if (largeDiff) {
      const patch = `@@ -0,0 +1,550 @@\n${'+const value = 1;\n'.repeat(550)}`;
      return ['src/one.ts', 'src/two.ts'].map((filename) => ({ filename, patch }));
    }
    return [{ filename: 'src/parse.ts', patch: `@@ -1,0 +1,1 @@\n+${code}` }];
  }).persist();
  githubJson({ path: `${base}/issues/6`, headers }).reply(200, { number: 6, title: 'Handle null', body: 'Issue context', state: 'open' }).persist();
  githubJson({ path: new RegExp(`${base}/contents/src(?:/|%2F)parse\\.ts`), headers })
    .reply(200, { content: Buffer.from('return parse(input);').toString('base64') }).persist();
  githubJson({ method: 'POST', path: `${prPath}/reviews`, headers }).reply(200, (request) => {
    assert.equal(progressComments.size, 0, 'progress was removed before publishing the review');
    const review = { ...jsonBody(request), id: 1, user: bot };
    reviews.push(review);
    return review;
  });
  githubJson({ method: 'PUT', path: `${prPath}/reviews/1`, headers }).reply(503, { message: 'Temporary failure' });
  githubJson({ method: 'PUT', path: `${prPath}/reviews/1`, headers }).reply(200, (request) => {
    assert.equal(progressComments.size, 0, 'progress was removed before updating the summary');
    reviews[0].body = jsonBody(request).body;
    return reviews[0];
  });
  githubJson({ method: 'POST', path: `${prPath}/comments`, headers }).reply(201, (request) => {
    const finding = { ...jsonBody(request), id: 108, user: bot, line: 1 };
    inlineComments.push(finding);
    newFindings.push(finding);
    return finding;
  });
  githubJson({ method: 'POST', path: `${prPath}/comments/100/replies`, headers }).reply(201, (request) => {
    const reply = { ...jsonBody(request), id: 102, in_reply_to_id: 100, user: bot };
    inlineComments.push(reply);
    threadReplies.push(reply);
    return reply;
  });
  githubJson({ path: `${base}/issues/7/comments?per_page=100`, headers })
    .reply(200, () => [...progressComments.values(), ...notices]).persist();
  githubJson({ method: 'POST', path: `${base}/issues/7/comments`, headers }).reply(201, (request) => {
    const comment = { id: 300 + acknowledgments.length + notices.length, ...jsonBody(request), user: bot };
    if (comment.body.includes('<!-- openrabbit-review-progress:')) {
      assert.equal(progressComments.size, 0);
      acknowledgments.push(comment.body);
      progressComments.set(comment.id, comment);
    } else {
      assert.equal(progressComments.size, 0, 'progress was removed before publishing the failure notice');
      notices.push(comment);
    }
    return comment;
  }).persist();
  const progressPath = new RegExp(`^${base}/issues/comments/(\\d+)$`);
  githubJson({ method: 'PATCH', path: progressPath, headers }).reply(200, (request) => {
    const comment = progressComments.get(Number(progressPath.exec(request.path)[1]));
    assert.ok(comment);
    comment.body = jsonBody(request).body;
    return comment;
  }).persist();
  githubJson({ method: 'DELETE', path: progressPath, headers }).reply((request) => {
    if (failProgressDelete) return { statusCode: 503, data: { message: 'Temporary deletion failure' } };
    assert.ok(progressComments.delete(Number(progressPath.exec(request.path)[1])));
    return { statusCode: 204 };
  }).persist();
  llm.intercept({ method: 'POST', path: '/api/v1/chat/completions', headers: { authorization: 'Bearer test-model-key' } })
    .reply(200, (request) => {
      modelCalls++;
      const { model, messages } = jsonBody(request);
      assert.equal(model, 'moonshotai/kimi-k2.7-code');
      const prompt = messages[1].content;
      if (prompt.includes('Message to answer:')) {
        assert.equal(progressComments.size, 0);
        assert.match(prompt, /Нужно обработать пустое значение/);
        assert.match(prompt, /Проверишь исправление/);
        assert.match(prompt, /input == null/);
        return { choices: [{ message: { content: JSON.stringify({ summary: { overview: 'Да, проверка теперь есть.' } }) } }] };
      }
      assert.match(prompt, /Issue context/);
      assert.equal(progressComments.size, 1);
      const [progress] = progressComments.values();
      if (largeDiff) {
        if (prompt.includes('Synthesis pass')) assert.match(progress.body, /Готовлю итоговую сводку\./);
        if (prompt.includes('Pass 1 of 2')) assert.match(progress.body, /Проверяю группу файлов 1 из 2\./);
        return { choices: [{ message: { content: '{"summary":{"overview":"Готово."}}' } }] };
      }
      assert.match(progress.body, /Запрос принял\. Проверяю изменения\./);
      if (prompt.includes('Previous inline review discussions')) {
        assert.match(prompt, /input == null/);
        assert.match(prompt, /Проверишь исправление/);
        assert.match(prompt, /Нужно обработать пустое значение/);
        assert.match(prompt, /Omit fixed findings/);
        assert.match(prompt, /"threadId":105/);
        assert.match(prompt, /"openRabbit":true/);
        return { choices: [{ message: { content: JSON.stringify({
          summary: { verdict: 'needs changes', overview: 'По-прежнему нужно обработать ошибку parse и проверить тип входа.' },
          comments: [
            { path: 'src/parse.ts', line: 1, body: 'Исключение из parse останется необработанным.', type: 'bug', existingThreadId: 105 },
            { path: 'src/parse.ts', line: 1, body: 'Пробелы нужно удалить перед разбором.', type: 'bug' },
            { path: 'src/parse.ts', line: 1, body: 'Нужно проверить тип входа.', type: 'bug' },
          ],
        }) } }] };
      }
      assert.match(prompt, /return parse\(input\)/);
      return { choices: [{ message: { content: JSON.stringify({
        summary: { verdict: 'needs changes', overview: 'Нужно обработать пустое значение.' },
        comments: [{ path: 'src/parse.ts', line: 1, body: 'Нужно обработать пустое значение.', type: 'bug' }],
      }) } }] };
    }).persist();

  const process = createJobProcessor(new GitHubApp(config.appId, config.appKey), config);
  assert.equal(await send('pull_request', repo.opened), 202);
  async function processNext() {
    const job = queue.claim();
    assert.ok(job);
    await process(job, AbortSignal.timeout(2000));
    await process(job, AbortSignal.timeout(2000)); // Simulate recovery after GitHub accepted the POST.
    queue.finish(job);
  }
  await processNext();
  assert.equal(reviews[0].comments.length, 1);
  assert.equal(acknowledgments.length, 1);
  assert.match(acknowledgments[0], /^Запрос принял\. Начинаю ревью\./);

  repo.pull.head.sha = 'fixed-sha';
  code = 'return input == null ? null : parse(input);';
  const root = { id: 100, path: 'src/parse.ts', line: null, original_line: 1, user: bot, body: 'Нужно обработать пустое значение.' };
  const question = { id: 101, in_reply_to_id: 100, user: author, body: 'Проверишь исправление?' };
  const otherQuestion = { ...question, id: 104, in_reply_to_id: 103 };
  const stillOpen = { ...root, id: 105, body: '**Ошибка**. Ошибка parse не перехватывается.' };
  const unchangedFinding = { ...root, id: 106, body: '**Ошибка**. Пробелы нужно удалить перед разбором.\n\n**Промт для ИИ-агента**\n\nИсправь ввод.' };
  inlineComments.push(root, question, { id: 103, path: root.path, user: author, body: 'Замечание другого ревьюера.' }, otherQuestion, stillOpen, unchangedFinding);
  const replyEvent = 'pull_request_review_comment';
  const replyPayload = (comment) => ({ ...repo.opened, action: 'created', comment });
  assert.equal(await send(replyEvent, replyPayload(root)), 204);
  assert.equal(await send(replyEvent, replyPayload({ ...question, user: bot })), 204);
  assert.equal(await send(replyEvent, replyPayload(otherQuestion)), 202);
  await processNext();
  assert.equal(await send(replyEvent, replyPayload(question)), 202);
  assert.equal(await send(replyEvent, replyPayload(question)), 202);
  await processNext();
  assert.equal(queue.claim(), undefined);
  assert.equal(threadReplies.length, 1);
  assert.match(threadReplies[0].body, /Да, проверка теперь есть/);

  const laterReview = { id: 2, user: bot, body: `Поздняя сводка\n\n<!-- openrabbit-review:${'f'.repeat(64)} -->` };
  const unrelatedReview = { id: 0, user: author, body: reviews[0].body };
  reviews.push(laterReview, unrelatedReview);
  assert.equal(await send('issue_comment', repo.command(90)), 202);
  assert.equal(await send('issue_comment', repo.command(91, 'reader')), 202);
  const refresh = queue.claim();
  assert.ok(refresh);
  const operations = [];
  await assert.rejects(process(refresh, AbortSignal.timeout(2000), (operation) => operations.push(operation)), { status: 503 });
  assert.equal(operations.at(-1), 'GitHub update review summary');
  assert.equal(newFindings.length, 1, 'the new thread was posted before the summary update failed');
  await process(refresh, AbortSignal.timeout(2000));
  await process(refresh, AbortSignal.timeout(2000));
  queue.finish(refresh);
  await processNext();
  assert.equal(reviews.length, 3, 'no additional review was submitted');
  assert.equal(modelCalls, 4);
  assert.equal(reviews[0].commit_id, 'head-sha');
  assert.match(reviews[0].body, /fixed-sha/);
  assert.match(reviews[0].body, /По-прежнему нужно обработать ошибку/);
  assert.doesNotMatch(reviews[0].body, /Нужно обработать пустое значение/);
  assert.match(reviews[1].body, /Поздняя сводка/);
  assert.equal(newFindings.length, 1);
  assert.equal(newFindings[0].commit_id, 'fixed-sha');
  assert.match(newFindings[0].body, /Нужно проверить тип входа/);
  assert.ok(inlineComments.includes(root));
  assert.ok(inlineComments.includes(question));
  assert.ok(inlineComments.includes(threadReplies[0]));
  assert.equal(acknowledgments.length, 3, 'thread replies, skipped commands and recovered publications did not start new reviews');

  largeDiff = true;
  failProgressDelete = true;
  assert.equal(await send('issue_comment', repo.command(92)), 202);
  const firstAttempt = queue.claim();
  const earlierSummary = reviews[0].body;
  await assert.rejects(process(firstAttempt, AbortSignal.timeout(2000)), { status: 503 });
  const [progressId] = progressComments.keys();
  assert.ok(progressId);
  assert.match(progressComments.get(progressId).body, /Готовлю итоговую сводку\./);
  queue.requeue(firstAttempt, Date.now());

  const retry = queue.claim();
  await assert.rejects(process(retry, AbortSignal.timeout(2000)), { status: 503 });
  assert.equal(acknowledgments.length, 4, 'retry reused the existing acknowledgment');
  assert.match(progressComments.get(progressId).body, /^Повторяю ревью\. Попытка 2 из 3\./);
  assert.equal(reviews[0].body, earlierSummary, 'summary was not updated while progress deletion failed');

  failProgressDelete = false;
  queue.requeue(retry, Date.now(), 'notify', 0);
  const failed = queue.claim();
  await process(failed, AbortSignal.timeout(2000));
  await process(failed, AbortSignal.timeout(2000));
  queue.finish(failed);
  assert.equal(modelCalls, 10, 'both attempts reviewed two groups and synthesized a summary');
  assert.equal(progressComments.size, 0);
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
  const dnsFailure = Object.assign(new Error('getaddrinfo ENOTFOUND private-host'), { code: 'ENOTFOUND' });
  const failures = [
    new Error('Model rejected the request', { cause: Object.assign(new Error('Echoed request with private-key'), { status: 503 }) }),
    new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    new Error('Upstream request failed', { cause: new TypeError('fetch failed', { cause: dnsFailure }) }),
  ];
  const { reviewTimeoutMs } = readServerConfig({ ...serverEnv, OPENRABBIT_REVIEW_TIMEOUT_SECONDS: '2700' });
  const timeout = t.mock.method(AbortSignal, 'timeout', () => (
    phases.length === 1 ? AbortSignal.abort(failures[1]) : new AbortController().signal
  ));
  const warn = t.mock.method(console, 'warn', () => {});
  await runWorker(queue, async (job, signal, reportOperation) => {
    phases.push([job.phase, job.attempts]);
    if (job.phase === 'notify') return stop.abort();
    reportOperation('LLM generate review');
    signal.throwIfAborted();
    throw failures[job.attempts - 1];
  }, stop.signal, reviewTimeoutMs);
  assert.deepEqual(phases, [['review', 1], ['review', 2], ['review', 3], ['notify', 1]]);
  assert.deepEqual(timeout.mock.calls.map(({ arguments: [delay] }) => delay), [2_700_000, 2_700_000, 2_700_000, 240_000]);
  assert.ok(delays[0] >= 14_900 && delays[1] >= 59_900);
  assert.equal(queue.claim(), undefined);
  const logs = warn.mock.calls.map(({ arguments: [message] }) => message);
  assert.match(logs[0], /Retrying OpenRabbit job retry \(exampleorg\/repo#7, review, attempt 1\/3, \d+ms, LLM generate review\): HTTP 503 Service Unavailable/);
  assert.match(logs[1], /attempt 2\/3, \d+ms, LLM generate review\): Attempt deadline exceeded \(2700s\)/);
  assert.match(logs[2], /Review failed for OpenRabbit job retry .*attempt 3\/3, \d+ms, LLM generate review\): Network request failed \(ENOTFOUND\)/);
  assert.doesNotMatch(logs.join('\n'), /private-key|private-host|Echoed request/);
});
