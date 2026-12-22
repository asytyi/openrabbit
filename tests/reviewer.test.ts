import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildReviewPrompt, parseReviewResponse, runReview } from '../src/reviewer.js';
import type { ReviewContext } from '../src/types.js';

const { createReview, fetchMock, getPullRequest, getPermission, listReviewComments } = vi.hoisted(() => ({
  createReview: vi.fn(),
  fetchMock: vi.fn(),
  getPullRequest: vi.fn(),
  getPermission: vi.fn(),
  listReviewComments: vi.fn(),
}));

vi.mock('undici', () => ({ fetch: fetchMock }));

vi.mock('@octokit/rest', () => ({
  Octokit: class {
    rest = {
      pulls: {
        get: getPullRequest,
        listFiles: vi.fn(),
        listReviewComments,
        createReview,
      },
      repos: {
        getCollaboratorPermissionLevel: getPermission,
        getContent: async () => ({
          data: { content: Buffer.from('return parse(value);\nlog(value);').toString('base64') },
        }),
      },
    };

    paginate = {
      async *iterator(endpoint: unknown) {
        if (endpoint === listReviewComments) return;
        yield { data: [{ filename: 'src/index.ts', patch: '@@ -1,0 +1,2 @@\n+return parse(value);\n+log(value);' }] };
      },
    };
  },
}));

const pullRequest = {
  title: 'Update parser', body: null, state: 'open',
  head: { sha: 'pr-head', repo: { id: 1 } },
  base: { ref: 'review-test', sha: 'pr-base', repo: { id: 1 } },
};

const reviewContext: ReviewContext = {
  owner: 'test', repo: 'openrabbit', pullNumber: 1, githubToken: 'github-test-key',
  llmApiUrl: 'https://routerai.ru/api/v1', llmApiKey: 'routerai-test-key',
  llmModel: 'moonshotai/kimi-k2.7-code', reviewLanguage: 'ru', reviewMode: 'both',
  toneMode: 'balanced', reviewLens: 'default', debiasedMode: false,
};

beforeEach(() => {
  vi.resetAllMocks();
  getPullRequest.mockResolvedValue({ data: pullRequest });
  getPermission.mockResolvedValue({ data: { permission: 'write' } });
});

describe('reviewer prompt', () => {
  it('generates a prompt with title and patch snippets', () => {
    const prompt = buildReviewPrompt({
      title: 'Feature update',
      body: 'Adds new validation',
      reviewMode: 'both',
      toneMode: 'balanced',
      changedFiles: [
        { path: 'src/index.ts', patch: '+const x = 1\n' },
      ],
      repositoryFiles: ['src/index.ts'],
    });
    expect(prompt).toContain('Feature update');
    expect(prompt).toContain('src/index.ts');
    expect(prompt).toContain('REVIEW MODE: both');
    expect(prompt).toContain('Write all review prose in English');
  });
});

describe('Russian GitHub review', () => {
  it.each<ReviewContext['scope']>([
    undefined,
    { baseBranchPattern: 'review*' },
    { baseBranchPattern: 'review*', requester: 'maintainer' },
  ])('publishes the summary and inline findings with scope %j', async (scope) => {
    const review = {
      summary: { verdict: 'needs changes', overview: 'Обновлён разбор входных данных.' },
      comments: [
        {
          path: 'src/index.ts', line: 1, type: 'bug',
          body: 'Пустое значение передаётся в `parse`.',
          fix: 'Обработайте пустое значение перед вызовом `parse`.',
          suggestion: 'return value == null ? null : parse(value);',
        },
        {
          path: 'src/index.ts', line: 2, type: 'question',
          body: 'Зачем здесь нужен вызов `log`?',
        },
        {
          path: 'src/index.ts', line: 40, type: 'reuse',
          body: 'Обработка дублирует существующую функцию.\n\n```ts\nparse(value);\n```',
          fix: 'Вызовите существующую функцию разбора.',
        },
      ],
    };
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(review) } }] }),
    });

    await runReview({ ...reviewContext, scope });

    if (scope?.requester) {
      expect(getPermission).toHaveBeenCalledWith({ owner: 'test', repo: 'openrabbit', username: 'maintainer' });
    } else {
      expect(getPermission).not.toHaveBeenCalled();
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe('https://routerai.ru/api/v1/chat/completions');
    expect(request.headers.Authorization).toBe('Bearer routerai-test-key');
    expect(JSON.parse(request.body)).toEqual({
      model: 'moonshotai/kimi-k2.7-code',
      messages: [
        { role: 'system', content: expect.any(String) },
        { role: 'user', content: expect.stringContaining('Write all review prose in Russian') },
      ],
    });

    expect(createReview).toHaveBeenCalledTimes(1);
    const [published] = createReview.mock.calls[0];
    expect(published.body).toContain('### Вердикт\n**Нужны исправления**');
    expect(published.body).toContain('### Обзор\nОбновлён разбор входных данных.');
    expect(published.body).toContain('### Замечания, которые не удалось привязать к строке');
    expect(published.body).toContain('````text\nМесто в коде: src/index.ts:40');
    expect(published.body).toContain('Исправление: Вызовите существующую функцию разбора.\n````');
    expect(published.comments).toHaveLength(2);
    expect(published.comments[0].body).toContain('```suggestion\nreturn value == null ? null : parse(value);\n```');
    expect(published.comments[0].body).toContain('**Промт для ИИ-агента**\n\n```text\nМесто в коде: src/index.ts:1');
    expect(published.comments[0].body).toContain('Исправление: Обработайте пустое значение перед вызовом `parse`.');
    expect(published.comments[1].body).toBe('**Вопрос**. Зачем здесь нужен вызов `log`?');
  });
});

describe('scoped reviews', () => {
  const scope = { baseBranchPattern: 'review*', requester: 'maintainer' };

  it.each([
    { ...pullRequest, base: { ...pullRequest.base, ref: 'review/nested' } },
    { ...pullRequest, base: { ...pullRequest.base, ref: 'main' } },
    { ...pullRequest, state: 'closed' },
    { ...pullRequest, head: { ...pullRequest.head, repo: { id: 2 } } },
  ])('skips an out-of-scope PR before calling the model', async (data) => {
    getPullRequest.mockResolvedValue({ data });
    await runReview({ ...reviewContext, scope });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createReview).not.toHaveBeenCalled();
  });

  it('skips /review from a user with read access', async () => {
    getPermission.mockResolvedValue({ data: { permission: 'read' } });
    await runReview({ ...reviewContext, scope });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createReview).not.toHaveBeenCalled();
  });

  it('detects a head change during diff collection', async () => {
    getPullRequest.mockResolvedValueOnce({ data: pullRequest }).mockResolvedValueOnce({
      data: { ...pullRequest, head: { ...pullRequest.head, sha: 'updated-head' } },
    });
    await expect(runReview({ ...reviewContext, scope })).rejects.toThrow('changed during review');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createReview).not.toHaveBeenCalled();
  });
});

describe('review response parser', () => {
  it('parses a valid JSON review response', () => {
    const response = parseReviewResponse('{"summary":{"verdict":"question","overview":"Looks good","reuseNotes":[],"actionItems":[]},"comments":[{"path":"src/index.ts","line":5,"type":"question","body":"Fix this."}],"separate_pr_suggestions":["Split config changes"]}');
    expect(response.summary.overview).toBe('Looks good');
    expect(response.comments).toHaveLength(1);
    expect(response.comments[0].path).toBe('src/index.ts');
    expect(response.comments[0].type).toBe('question');
    expect(response.separatePrSuggestions).toEqual(['Split config changes']);
  });

  it('falls back gracefully for plain text responses', () => {
    const response = parseReviewResponse('Some review without JSON');
    expect(response.summary.overview).toBe('Some review without JSON');
    expect(response.comments).toEqual([]);
  });
});
