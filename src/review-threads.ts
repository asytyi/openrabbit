import type { Octokit, RestEndpointMethodTypes } from '@octokit/rest';

type ReviewComment = RestEndpointMethodTypes['pulls']['listReviewComments']['response']['data'][number];

export async function listReviewComments(octokit: Octokit, pr: { owner: string; repo: string; pull_number: number }) {
  const comments: ReviewComment[] = [];
  for await (const response of octokit.paginate.iterator(octokit.rest.pulls.listReviewComments, { ...pr, per_page: 100 })) {
    comments.push(...response.data);
  }
  return comments;
}

export function formatReviewThread(root: ReviewComment, replies: ReviewComment[]) {
  const message = (comment: ReviewComment) => ({
    author: comment.user?.login,
    body: comment.body.slice(0, 1500),
  });
  return {
    threadId: root.id,
    path: root.path,
    line: root.line,
    originalLine: root.original_line,
    commit: root.commit_id,
    originalCommit: root.original_commit_id,
    originalDiffHunk: root.diff_hunk?.slice(-1200),
    remark: message(root),
    replies: replies.slice(-6).map(message),
  };
}

export function formatReviewHistory(comments: ReviewComment[], paths?: ReadonlySet<string>, botLogin?: string): string {
  const repliesByThread = new Map<number, ReviewComment[]>();
  for (const comment of comments) {
    if (comment.in_reply_to_id === undefined) continue;
    const replies = repliesByThread.get(comment.in_reply_to_id) ?? [];
    replies.push(comment);
    repliesByThread.set(comment.in_reply_to_id, replies);
  }

  const threads: string[] = [];
  let remainingChars = 16000;
  const roots = comments.slice().reverse().filter((comment) => comment.in_reply_to_id === undefined);
  if (botLogin) roots.sort((a, b) => Number(b.user?.login === botLogin) - Number(a.user?.login === botLogin));
  for (const root of roots) {
    if (paths && !paths.has(root.path)) continue;
    const thread = JSON.stringify({
      ...formatReviewThread(root, repliesByThread.get(root.id) ?? []),
      openRabbit: botLogin ? root.user?.login === botLogin : undefined,
    });
    if (thread.length + 1 > remainingChars) continue;
    threads.push(thread);
    remainingChars -= thread.length + 1;
  }
  return threads.join('\n');
}
