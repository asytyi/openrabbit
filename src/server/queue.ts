import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ReviewJob } from './webhook.js';

export type JobPhase = 'review' | 'notify';

export interface ClaimedJob extends ReviewJob {
  phase: JobPhase;
  attempts: number;
  lease: string;
}

const LEASE_MS = 60_000;

export class ReviewQueue {
  private readonly database: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.database = new DatabaseSync(path, { timeout: 2_000 });
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        repository_id INTEGER NOT NULL,
        pull_number INTEGER NOT NULL,
        payload TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        phase TEXT NOT NULL DEFAULT 'review',
        attempts INTEGER NOT NULL DEFAULT 0,
        available_at INTEGER NOT NULL,
        lease TEXT,
        lease_until INTEGER
      );
      CREATE INDEX IF NOT EXISTS jobs_ready ON jobs(status, available_at, lease_until);
      CREATE INDEX IF NOT EXISTS jobs_pull ON jobs(repository_id, pull_number, status);
    `);
  }

  enqueue(job: ReviewJob, now = Date.now()): void {
    this.database.prepare(`
      INSERT INTO jobs (id, repository_id, pull_number, payload, available_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING
    `).run(job.id, job.repositoryId, job.pullNumber, JSON.stringify(job), now);
  }

  claim(now = Date.now()): ClaimedJob | undefined {
    const lease = randomUUID();
    const row = this.database.prepare(`
      UPDATE jobs
      SET status = 'running', attempts = attempts + 1, lease = ?, lease_until = ?
      WHERE id = (
        SELECT candidate.id FROM jobs candidate
        WHERE ((candidate.status = 'queued' AND candidate.available_at <= ?)
            OR (candidate.status = 'running' AND candidate.lease_until <= ?))
          AND NOT EXISTS (
            SELECT 1 FROM jobs active
            WHERE active.repository_id = candidate.repository_id AND active.pull_number = candidate.pull_number
              AND active.status = 'running' AND active.lease_until > ?
          )
        ORDER BY candidate.available_at, candidate.rowid LIMIT 1
      )
      RETURNING payload, phase, attempts
    `).get(lease, now + LEASE_MS, now, now, now);
    if (!row) return;
    return { ...JSON.parse(String(row.payload)) as ReviewJob, phase: row.phase as JobPhase, attempts: Number(row.attempts), lease };
  }

  renew(job: ClaimedJob, now = Date.now()): boolean {
    const result = this.database.prepare(`
      UPDATE jobs SET lease_until = ? WHERE id = ? AND lease = ? AND lease_until > ?
    `).run(now + LEASE_MS, job.id, job.lease, now);
    return result.changes === 1;
  }

  requeue(job: ClaimedJob, availableAt: number, phase = job.phase, attempts = job.attempts): void {
    this.database.prepare(`
      UPDATE jobs SET status = 'queued', phase = ?, attempts = ?, available_at = ?, lease = NULL, lease_until = NULL
      WHERE id = ? AND lease = ?
    `).run(phase, attempts, availableAt, job.id, job.lease);
  }

  finish(job: ClaimedJob): void {
    this.database.prepare(`
      UPDATE jobs SET status = 'done', payload = NULL, lease = NULL, lease_until = NULL WHERE id = ? AND lease = ?
    `).run(job.id, job.lease);
  }

  close(): void {
    this.database.close();
  }
}
