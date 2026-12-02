/*
 * The sequential AI queue, as pure logic.
 *
 * Requirement: at most one GLM request may be in flight, globally, for the one
 * Z.AI account behind this Worker. The queue is therefore owned by a single
 * Durable Object instance; this class is the state machine inside it and is
 * deliberately free of Cloudflare APIs so it can be tested with an in-memory
 * store and a fake provider.
 *
 * Guarantees:
 *  - FIFO order;
 *  - `pump()` never starts a second job while one is running;
 *  - a job's retries happen inside its own slot, never concurrently;
 *  - waiting jobs survive a Worker/DO restart because they are persisted and
 *    re-queued on the next load;
 *  - a job abandoned mid-flight by an eviction is failed as `interrupted`
 *    rather than left `processing` forever;
 *  - a submit with an id that already completed returns that result instead of
 *    running the work twice (safe retry / duplicate protection).
 */

import { GlmError, type GlmUsage } from './glm';

export type AiJobState = 'waiting' | 'processing' | 'completed' | 'failed' | 'cancelled';

export interface AiJobPayload {
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[];
  max_tokens?: number;
  temperature?: number;
  json?: boolean;
}

export interface AiJobRequest {
  id: string;
  userId: string;
  purpose: string;
  payload: AiJobPayload;
  createdAt: number;
}

export interface AiJobResult {
  text: string;
  model: string;
  usage?: GlmUsage;
}

export interface AiJobError {
  reason: string;
  message: string;
  retryAfterMs?: number;
}

export interface AiJobRecord {
  id: string;
  userId: string;
  purpose: string;
  state: AiJobState;
  /** 1 is next in line; omitted once the job is no longer waiting. */
  position?: number;
  /** How many waiting jobs are ahead of this one. */
  ahead?: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  attempts: number;
  result?: AiJobResult;
  error?: AiJobError;
}

interface StoredJob extends AiJobRecord {
  payload: AiJobPayload;
}

export interface QueueStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  entries<T>(prefix: string): Promise<Map<string, T>>;
}

export interface QueueConfig {
  maxWaiting: number;
  maxPendingPerUser: number;
  jobTimeoutMs: number;
  retentionMs: number;
}

export type JobRunner = (job: AiJobRequest, signal: AbortSignal) => Promise<AiJobResult>;

export class QueueRejectedError extends Error {
  readonly code: 'queue_full' | 'user_queue_full';

  constructor(code: 'queue_full' | 'user_queue_full', message: string) {
    super(message);
    this.name = 'QueueRejectedError';
    this.code = code;
  }
}

const KEY_PREFIX = 'job:';
const CLOCK_SKEW_GRACE_MS = 30_000;

function defaultConfig(): QueueConfig {
  return { maxWaiting: 20, maxPendingPerUser: 2, jobTimeoutMs: 45_000, retentionMs: 10 * 60_000 };
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

/** Reads the queue limits from Worker variables, with safe defaults. */
export function readQueueConfig(env: Partial<Record<string, unknown>> | undefined): QueueConfig {
  const base = defaultConfig();
  return {
    maxWaiting: boundedInt(env?.AI_QUEUE_MAX_WAITING, base.maxWaiting, 1, 200),
    maxPendingPerUser: boundedInt(env?.AI_QUEUE_MAX_PENDING_PER_USER, base.maxPendingPerUser, 1, 20),
    jobTimeoutMs: boundedInt(env?.AI_JOB_TIMEOUT_MS, base.jobTimeoutMs, 5_000, 120_000),
    retentionMs: boundedInt(env?.AI_QUEUE_RETENTION_MS, base.retentionMs, 60_000, 24 * 60 * 60_000),
  };
}

function errorFrom(reason: unknown): AiJobError {
  if (reason instanceof GlmError) {
    return {
      reason: reason.reason,
      message: reason.message.slice(0, 300),
      ...(reason.retryAfterMs !== undefined ? { retryAfterMs: reason.retryAfterMs } : {}),
    };
  }
  if (reason instanceof Error && reason.name === 'AbortError') {
    return { reason: 'timeout', message: 'The AI request timed out.' };
  }
  const message = reason instanceof Error ? reason.message : String(reason ?? 'unknown');
  return { reason: 'failed', message: message.slice(0, 300) };
}

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('queue_job_timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export class AiQueueCore {
  private readonly queue: string[] = [];
  private activeId: string | null = null;
  private pumping = false;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private mutation: Promise<unknown> = Promise.resolve();
  private readonly waiters = new Map<string, (record: AiJobRecord) => void>();

  constructor(
    private readonly storage: QueueStorage,
    private readonly runner: JobRunner,
    private readonly config: QueueConfig = defaultConfig(),
    private readonly now: () => number = () => Date.now(),
  ) {}

  /* ------------------------------------------------------------- reading */

  private key(id: string): string {
    return `${KEY_PREFIX}${id}`;
  }

  private publicRecord(stored: StoredJob): AiJobRecord {
    const { payload: _payload, ...record } = stored;
    const index = this.queue.indexOf(stored.id);
    if (stored.state === 'waiting' && index >= 0) {
      return { ...record, position: index + 1, ahead: index };
    }
    const { position: _position, ahead: _ahead, ...rest } = record;
    return rest;
  }

  /* -------------------------------------------------------------- locking */

  /** Serialises state mutations so two submits cannot both take the last slot. */
  private mutate<T>(work: () => Promise<T>): Promise<T> {
    const next = this.mutation.then(work, work);
    this.mutation = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = this.recover().then(() => {
        this.loaded = true;
      });
    }
    await this.loadPromise;
  }

  /**
   * Rebuilds the in-memory queue from persisted state. Waiting jobs are put
   * back in their original order; a job that was `processing` when the previous
   * instance disappeared is reported as interrupted so a polling client is
   * never left waiting forever.
   */
  private async recover(): Promise<void> {
    let entries: Map<string, StoredJob>;
    try {
      entries = await this.storage.entries<StoredJob>(KEY_PREFIX);
    } catch {
      return;
    }
    const now = this.now();
    const waiting: StoredJob[] = [];
    for (const [key, stored] of entries) {
      if (!stored || typeof stored !== 'object' || !stored.id) continue;
      if (stored.state === 'processing') {
        const started = Number(stored.startedAt ?? 0);
        if (!started || now - started > this.config.jobTimeoutMs + CLOCK_SKEW_GRACE_MS) {
          const interrupted: StoredJob = {
            ...stored,
            state: 'failed',
            finishedAt: now,
            error: {
              reason: 'interrupted',
              message: 'The AI worker restarted while this request was running. Please retry.',
            },
          };
          await this.storage.put(key, interrupted);
        } else {
          // A live instance is still working on it; do not duplicate the job.
          this.activeId = stored.id;
        }
        continue;
      }
      if (stored.state === 'waiting') waiting.push(stored);
      if (
        (stored.state === 'completed' || stored.state === 'failed' || stored.state === 'cancelled') &&
        stored.finishedAt &&
        now - stored.finishedAt > this.config.retentionMs
      ) {
        await this.storage.delete(key);
      }
    }
    waiting.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    for (const job of waiting) {
      if (!this.queue.includes(job.id)) this.queue.push(job.id);
    }
  }

  /* ------------------------------------------------------------- writing */

  async submit(job: AiJobRequest): Promise<AiJobRecord> {
    await this.ensureLoaded();
    return this.mutate(async () => {
      const existing = await this.storage.get<StoredJob>(this.key(job.id));
      if (existing) {
        // Completed work is never repeated; a live job is not duplicated.
        if (
          existing.state === 'completed' ||
          existing.state === 'waiting' ||
          existing.state === 'processing'
        ) {
          if (existing.state === 'waiting' && !this.queue.includes(existing.id)) this.queue.push(existing.id);
          return this.publicRecord(existing);
        }
        // A failed or cancelled job may be retried with the same id; the old
        // record is replaced rather than run twice.
      }

      const entries = await this.storage.entries<StoredJob>(KEY_PREFIX);
      let waiting = 0;
      let mine = 0;
      for (const stored of entries.values()) {
        if (stored?.state === 'waiting') {
          waiting += 1;
          if (stored.userId === job.userId) mine += 1;
        }
        if (stored?.state === 'processing' && stored.userId === job.userId) mine += 1;
      }
      if (waiting >= this.config.maxWaiting) {
        throw new QueueRejectedError('queue_full', 'The AI queue is full. Please try again shortly.');
      }
      if (mine >= this.config.maxPendingPerUser) {
        throw new QueueRejectedError(
          'user_queue_full',
          'You already have AI requests waiting. Wait for one to finish before starting another.',
        );
      }

      const stored: StoredJob = {
        id: job.id,
        userId: job.userId,
        purpose: job.purpose,
        payload: job.payload,
        state: 'waiting',
        createdAt: job.createdAt || this.now(),
        attempts: existing?.attempts ?? 0,
      };
      await this.storage.put(this.key(job.id), stored);
      if (!this.queue.includes(job.id)) this.queue.push(job.id);
      return this.publicRecord(stored);
    });
  }

  async status(id: string): Promise<AiJobRecord | null> {
    await this.ensureLoaded();
    const stored = await this.storage.get<StoredJob>(this.key(id));
    return stored ? this.publicRecord(stored) : null;
  }

  async cancel(id: string): Promise<AiJobRecord | null> {
    await this.ensureLoaded();
    return this.mutate(async () => {
      const stored = await this.storage.get<StoredJob>(this.key(id));
      if (!stored) return null;
      if (stored.state === 'waiting') {
        const index = this.queue.indexOf(id);
        if (index >= 0) this.queue.splice(index, 1);
        const cancelled: StoredJob = { ...stored, state: 'cancelled', finishedAt: this.now() };
        await this.storage.put(this.key(id), cancelled);
        const waiter = this.waiters.get(id);
        if (waiter) {
          this.waiters.delete(id);
          waiter(this.publicRecord(cancelled));
        }
        return this.publicRecord(cancelled);
      }
      // A request already sent to the provider cannot be cancelled without
      // abandoning its result, so it is reported as still running.
      return this.publicRecord(stored);
    });
  }

  async stats(): Promise<{ waiting: number; processing: number; activeId?: string }> {
    await this.ensureLoaded();
    return {
      waiting: this.queue.length,
      processing: this.activeId ? 1 : 0,
      ...(this.activeId ? { activeId: this.activeId } : {}),
    };
  }

  /* --------------------------------------------------------------- runner */

  /**
   * Drains the queue. Safe to call from any request: a second call returns
   * immediately while the first loop is running, and the loop picks up jobs
   * that arrived in the meantime.
   */
  async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      await this.ensureLoaded();
      for (;;) {
        const id = this.queue.shift();
        if (!id) break;
        const stored = await this.storage.get<StoredJob>(this.key(id));
        if (!stored || stored.state !== 'waiting') continue;

        const startedAt = this.now();
        const running: StoredJob = { ...stored, state: 'processing', startedAt };
        this.activeId = id;
        await this.storage.put(this.key(id), running);

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.config.jobTimeoutMs);
        let finished: StoredJob;
        try {
          const result = await withDeadline(
            this.runner(
              {
                id,
                userId: running.userId,
                purpose: running.purpose,
                payload: running.payload,
                createdAt: running.createdAt,
              },
              controller.signal,
            ),
            this.config.jobTimeoutMs + 2_000,
          );
          finished = {
            ...running,
            state: 'completed',
            result,
            attempts: running.attempts + 1,
            finishedAt: this.now(),
          };
        } catch (error) {
          finished = {
            ...running,
            state: 'failed',
            error: errorFrom(error),
            attempts: running.attempts + 1,
            finishedAt: this.now(),
          };
        } finally {
          clearTimeout(timer);
          this.activeId = null;
        }

        await this.storage.put(this.key(id), finished);
        const waiter = this.waiters.get(id);
        if (waiter) {
          this.waiters.delete(id);
          waiter(this.publicRecord(finished));
        }
      }
    } finally {
      this.pumping = false;
    }
    // A job submitted while the final storage write was in flight is not lost.
    if (this.queue.length) await this.pump();
  }

  /**
   * Enqueues and waits for the result. Used by server-side features (document
   * organisation) that need the answer inside the same request. The job is
   * still serialised through the same global queue.
   */
  async submitAndWait(job: AiJobRequest, waitMs: number): Promise<AiJobRecord> {
    const submitted = await this.submit(job);
    if (submitted.state !== 'waiting' && submitted.state !== 'processing') return submitted;

    const wait = new Promise<AiJobRecord>((resolve) => {
      this.waiters.set(job.id, resolve);
    });
    void this.pump();
    try {
      return await withDeadline(wait, waitMs);
    } finally {
      this.waiters.delete(job.id);
    }
  }

  /**
   * Housekeeping: expires old records and fails jobs abandoned by a previous
   * instance. The Durable Object also calls this on its alarm.
   */
  async sweep(): Promise<void> {
    await this.ensureLoaded();
    await this.mutate(async () => {
      let entries: Map<string, StoredJob>;
      try {
        entries = await this.storage.entries<StoredJob>(KEY_PREFIX);
      } catch {
        return;
      }
      const now = this.now();
      for (const [key, stored] of entries) {
        if (!stored || typeof stored !== 'object') continue;
        if (
          stored.state === 'processing' &&
          stored.startedAt &&
          now - stored.startedAt > this.config.jobTimeoutMs + CLOCK_SKEW_GRACE_MS
        ) {
          await this.storage.put(key, {
            ...stored,
            state: 'failed',
            finishedAt: now,
            error: {
              reason: 'interrupted',
              message: 'The AI worker restarted while this request was running. Please retry.',
            },
          } satisfies StoredJob);
          continue;
        }
        if (
          (stored.state === 'completed' || stored.state === 'failed' || stored.state === 'cancelled') &&
          stored.finishedAt &&
          now - stored.finishedAt > this.config.retentionMs
        ) {
          await this.storage.delete(key);
        }
      }
    });
  }
}
