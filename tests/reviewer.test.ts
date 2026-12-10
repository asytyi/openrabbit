import { describe, expect, it, vi } from 'vitest';
import { buildReviewPrompt, parseReviewResponse, runReview } from '../src/reviewer.js';

const { createReview, fetchMock } = vi.hoisted(() => ({
  createReview: vi.fn(),
  fetchMock: vi.fn(),
}));

vi.mock('undici', () => ({ fetch: fetchMock }));

vi.mock('@octokit/rest', () => ({
  Octokit: class {
    rest = {
      pulls: {
        get: async () => ({ data: { title: 'Update parser', body: null, head: { sha: 'pr-head' } } }),
        listFiles: vi.fn(),
        createReview,
      },
      repos: {
        getContent: async () => ({
          data: { content: Buffer.from('return parse(value);\nlog(value);').toString('base64') },
        }),
      },
    };

    paginate = {
      async *iterator() {
        yield { data: [{ filename: 'src/index.ts', patch: '@@ -1,0 +1,2 @@\n+return parse(value);\n+log(value);' }] };
      },
    };
  },
}));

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
  it('sends a generic RouterAI request and publishes prompts for anchored and unplaced findings', async () => {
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

    await runReview({
      owner: 'test', repo: 'openrabbit', pullNumber: 1, githubToken: 'github-test-key',
      llmApiUrl: 'https://routerai.ru/api/v1', llmApiKey: 'routerai-test-key',
      llmModel: 'moonshotai/kimi-k2.7-code', reviewLanguage: 'ru', reviewMode: 'both',
      toneMode: 'balanced', reviewLens: 'default', debiasedMode: false,
    });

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
