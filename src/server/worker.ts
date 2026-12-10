import { setTimeout as sleep } from 'node:timers/promises';
import { getReviewPullRequest, runReview } from '../reviewer.js';
import type { ReviewScope } from '../types.js';
import type { ServerConfig } from './config.js';
import type { GitHubApp } from './github-app.js';
import type { ClaimedJob, ReviewQueue } from './queue.js';

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = [15_000, 60_000];

export function createJobProcessor(app: GitHubApp, config: ServerConfig) {
  return async (job: ClaimedJob, signal: AbortSignal): Promise<void> => {
    const { octokit, token, botLogin } = await app.install(job.installationId, job.repositoryId, signal);
    const pr = { owner: job.owner, repo: job.repo, pull_number: job.pullNumber };
    const scope: ReviewScope = {
      baseBranchPattern: config.branchPatterns, repositoryId: job.repositoryId,
      organization: config.organization, requester: job.requester,
    };
    const reviewMarker = `<!-- openrabbit-review:${job.id} -->`;
    const failureMarker = `<!-- openrabbit-review-failed:${job.id} -->`;

    // A previous attempt may have posted the review before its response reached the worker.
    for await (const response of octokit.paginate.iterator(octokit.rest.pulls.listReviews, { ...pr, per_page: 100 })) {
      if (response.data.some((review) => review.user?.login === botLogin && review.body?.endsWith(reviewMarker))) return;
    }

    if (job.phase === 'review') {
      await runReview({
        owner: job.owner, repo: job.repo, pullNumber: job.pullNumber, githubToken: token,
        scope, hosted: { marker: reviewMarker, signal },
        llmApiKey: config.llmApiKey, llmApiUrl: config.llmApiUrl, llmModel: config.llmModel,
        reviewMode: 'both', reviewLanguage: 'ru', toneMode: 'balanced', reviewLens: 'default', debiasedMode: false,
      }, octokit);
      return;
    }

    if (!await getReviewPullRequest(octokit, pr, scope)) return;
    const issue = { owner: job.owner, repo: job.repo, issue_number: job.pullNumber };
    for await (const response of octokit.paginate.iterator(octokit.rest.issues.listComments, { ...issue, per_page: 100 })) {
      if (response.data.some((comment) => comment.user?.login === botLogin && comment.body?.endsWith(failureMarker))) return;
    }
    signal.throwIfAborted();
    await octokit.rest.issues.createComment({
      ...issue,
      body: `OpenRabbit не смог завершить ревью. Чтобы запустить проверку повторно, оставьте новый комментарий \`/review\`.\n\n${failureMarker}`,
    });
  };
}

function retryDetails(error: unknown): { retryable: boolean; delay: number; status?: number } {
  interface ApiError {
    status?: number;
    cause?: ApiError;
    retryAfter?: string | null;
    response?: { headers?: Record<string, string | undefined> };
  }
  const outer = error as ApiError | undefined;
  const failure = outer?.status ? outer : outer?.cause ?? outer;
  const status = failure?.status;
  const headers = failure?.response?.headers;
  const retryAfter = failure?.retryAfter ?? headers?.['retry-after'];
  const rateLimited = status === 429 || (status === 403 && (Boolean(retryAfter) || headers?.['x-ratelimit-remaining'] === '0'));
  const retryable = status === undefined || rateLimited || status === 408 || status >= 500;
  const now = Date.now();
  const retryAfterMs = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter ?? '') - now;
  const resetMs = headers?.['x-ratelimit-remaining'] === '0' ? Number(headers['x-ratelimit-reset']) * 1000 - now : 0;
  const delay = Math.max(0, Number.isFinite(retryAfterMs) ? retryAfterMs : 0, Number.isFinite(resetMs) ? resetMs : 0);
  return { retryable, delay, status };
}

export async function runWorker(
  queue: ReviewQueue,
  processJob: (job: ClaimedJob, signal: AbortSignal) => Promise<void>,
  stopping: AbortSignal,
): Promise<void> {
  while (!stopping.aborted) {
    const job = queue.claim();
    if (!job) {
      await sleep(350);
      continue;
    }

    const lease = new AbortController();
    const deadline = AbortSignal.timeout(240_000);
    const signal = AbortSignal.any([stopping, lease.signal, deadline]);
    const heartbeat = setInterval(() => {
      try {
        if (!queue.renew(job)) lease.abort();
      } catch {
        lease.abort();
      }
    }, 10_000);

    try {
      await processJob(job, signal);
      queue.finish(job);
    } catch (error) {
      if (stopping.aborted) {
        queue.requeue(job, Date.now(), job.phase, job.attempts - 1);
        continue;
      }
      if (lease.signal.aborted) continue;

      const { retryable, delay, status } = retryDetails(error);
      if (retryable && job.attempts < MAX_ATTEMPTS) {
        queue.requeue(job, Date.now() + Math.max(delay, RETRY_DELAY_MS[job.attempts - 1]));
        console.warn(`Retrying OpenRabbit job ${job.id} (${job.phase}, HTTP ${status ?? 'unknown'}).`);
      } else if (job.phase === 'review') {
        queue.requeue(job, Date.now(), 'notify', 0);
        console.warn(`Review failed for OpenRabbit job ${job.id} (HTTP ${status ?? 'unknown'}).`);
      } else {
        queue.finish(job);
        console.error(`Unable to notify about OpenRabbit job ${job.id} (HTTP ${status ?? 'unknown'}).`);
      }
    } finally {
      clearInterval(heartbeat);
    }
  }
}
