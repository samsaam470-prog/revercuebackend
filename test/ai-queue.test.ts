import { describe, expect, it, vi } from 'vitest';
import {
  AiQueueCore,
  QueueRejectedError,
  type AiJobRecord,
  type AiJobRequest,
  type JobRunner,
  type QueueConfig,
  type QueueStorage,
} from '../src/services/ai-queue-core';
import { GlmError } from '../src/services/glm';

class MemoryStorage implements QueueStorage {
  private readonly data = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    const value = this.data.get(key);
    return value === undefined ? undefined : (structuredClone(value) as T);
  }

  async put(key: string, value: unknown): Promise<void> {
    this.data.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }

  async entries<T>(prefix: string): Promise<Map<string, T>> {
    const map = new Map<string, T>();
    for (const [key, value] of this.data) {
      if (key.startsWith(prefix)) map.set(key, structuredClone(value) as T);
    }
    return map;
  }
}

const CONFIG: QueueConfig = {
  maxWaiting: 10,
  maxPendingPerUser: 3,
  jobTimeoutMs: 2_000,
  retentionMs: 60_000,
};

function job(id: string, userId = 'user_a'): AiJobRequest {
  return {
    id,
    userId,
    purpose: 'rewrite',
    payload: { messages: [{ role: 'user', content: 'hello' }] },
    createdAt: Date.now(),
  };
}

/** A runner that records overlap and resolves after a short delay. */
function trackingRunner(delayMs = 5) {
  const active: string[] = [];
  let maxActive = 0;
  const order: string[] = [];
  const runner: JobRunner = async (request) => {
    active.push(request.id);
    maxActive = Math.max(maxActive, active.length);
    order.push(request.id);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    active.splice(active.indexOf(request.id), 1);
    return { text: `done:${request.id}`, model: 'glm-4.7-flash' };
  };
  return { runner, order, maxActive: () => maxActive };
}

describe('AI sequential queue', () => {
  it('runs one request to completion', async () => {
    const { runner } = trackingRunner(1);
    const core = new AiQueueCore(new MemoryStorage(), runner, CONFIG);
    const record = await core.submit(job('job_one'));
    expect(record.state).toBe('waiting');
    expect(record.position).toBe(1);
    await core.pump();
    const final = await core.status('job_one');
    expect(final?.state).toBe('completed');
    expect(final?.result?.text).toBe('done:job_one');
    expect(final?.result?.model).toBe('glm-4.7-flash');
  });

  it('never overlaps two simultaneous requests', async () => {
    const { runner, order, maxActive } = trackingRunner(20);
    const core = new AiQueueCore(new MemoryStorage(), runner, CONFIG);
    await core.submit(job('job_first'));
    await core.submit(job('job_second'));
    // Both callers pump at once: the second call must not start a second loop.
    await Promise.all([core.pump(), core.pump()]);
    expect(maxActive()).toBe(1);
    expect(order).toEqual(['job_first', 'job_second']);
    expect((await core.status('job_second'))?.state).toBe('completed');
  });

  it('keeps FIFO order for a rapid burst', async () => {
    const { runner, order, maxActive } = trackingRunner(2);
    const core = new AiQueueCore(new MemoryStorage(), runner, { ...CONFIG, maxPendingPerUser: 10 });
    for (const id of ['job_a', 'job_b', 'job_c', 'job_d', 'job_e']) {
      await core.submit(job(id));
    }
    await core.pump();
    expect(order).toEqual(['job_a', 'job_b', 'job_c', 'job_d', 'job_e']);
    expect(maxActive()).toBe(1);
  });

  it('reports positions while requests wait', async () => {
    const { runner } = trackingRunner(20);
    const core = new AiQueueCore(new MemoryStorage(), runner, CONFIG);
    await core.submit(job('job_a'));
    const second = await core.submit(job('job_b'));
    const third = await core.submit(job('job_c'));
    expect(second.position).toBe(2);
    expect(second.ahead).toBe(1);
    expect(third.position).toBe(3);
    const pumping = core.pump();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const stats = await core.stats();
    expect(stats.processing).toBe(1);
    await pumping;
  });

  it('does not run the same id twice', async () => {
    let calls = 0;
    const runner: JobRunner = async (request) => {
      calls += 1;
      return { text: request.id, model: 'glm-4.7-flash' };
    };
    const core = new AiQueueCore(new MemoryStorage(), runner, CONFIG);
    await core.submit(job('job_same'));
    await core.submit(job('job_same'));
    await core.pump();
    await core.submit(job('job_same'));
    await core.pump();
    expect(calls).toBe(1);
  });

  it('fails a request that exceeds the job timeout and continues the queue', async () => {
    const { runner, order } = trackingRunner(1);
    const slowThenFast: JobRunner = async (request, signal) => {
      if (request.id === 'job_slow') {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      return runner(request, signal);
    };
    const core = new AiQueueCore(new MemoryStorage(), slowThenFast, { ...CONFIG, jobTimeoutMs: 40 });
    await core.submit(job('job_slow'));
    await core.submit(job('job_fast'));
    await core.pump();
    const slow = await core.status('job_slow');
    expect(slow?.state).toBe('failed');
    expect(slow?.error?.reason).toEqual(expect.any(String));
    expect((await core.status('job_fast'))?.state).toBe('completed');
    expect(order).toContain('job_fast');
  });

  it('records a provider failure and allows a safe retry with the same id', async () => {
    let attempts = 0;
    const runner: JobRunner = async (request) => {
      attempts += 1;
      if (attempts === 1) throw new GlmError('rate_limited', 'too many requests');
      return { text: request.id, model: 'glm-4.7-flash' };
    };
    const core = new AiQueueCore(new MemoryStorage(), runner, CONFIG);
    await core.submit(job('job_retry'));
    await core.pump();
    const failed = await core.status('job_retry');
    expect(failed?.state).toBe('failed');
    expect(failed?.error?.reason).toBe('rate_limited');

    await core.submit(job('job_retry'));
    await core.pump();
    const retried = await core.status('job_retry');
    expect(retried?.state).toBe('completed');
    expect(attempts).toBe(2);
  });

  it('cancels a waiting request without running it', async () => {
    const seen: string[] = [];
    const runner: JobRunner = async (request) => {
      seen.push(request.id);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { text: request.id, model: 'glm-4.7-flash' };
    };
    const core = new AiQueueCore(new MemoryStorage(), runner, CONFIG);
    await core.submit(job('job_a'));
    await core.submit(job('job_b'));
    // Cancel while the first request is in flight, before the second starts.
    const pumping = core.pump();
    await new Promise((resolve) => setTimeout(resolve, 2));
    const cancelled = await core.cancel('job_b');
    await pumping;
    expect(cancelled?.state).toBe('cancelled');
    expect(seen).toEqual(['job_a']);
  });

  it('refuses to cancel a request already sent to the provider', async () => {
    const runner: JobRunner = async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { text: request.id, model: 'glm-4.7-flash' };
    };
    const core = new AiQueueCore(new MemoryStorage(), runner, CONFIG);
    await core.submit(job('job_live'));
    const pumping = core.pump();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const result = await core.cancel('job_live');
    expect(result?.state).toBe('processing');
    await pumping;
  });

  it('enforces a per-user pending limit', async () => {
    const { runner } = trackingRunner(10);
    const core = new AiQueueCore(new MemoryStorage(), runner, { ...CONFIG, maxPendingPerUser: 1 });
    await core.submit(job('job_a', 'user_a'));
    await expect(core.submit(job('job_b', 'user_a'))).rejects.toBeInstanceOf(QueueRejectedError);
    // Another user is unaffected: the limit is per requester, not global.
    await expect(core.submit(job('job_c', 'user_b'))).resolves.toMatchObject({ state: 'waiting' });
  });

  it('recovers waiting jobs after the worker instance changes', async () => {
    const storage = new MemoryStorage();
    const first = new AiQueueCore(storage, async () => ({ text: 'first', model: 'glm-4.7-flash' }), CONFIG);
    await first.submit(job('job_persisted'));

    // A new object over the same storage stands in for a fresh DO instance.
    const seen: string[] = [];
    const second = new AiQueueCore(
      storage,
      async (request) => {
        seen.push(request.id);
        return { text: request.id, model: 'glm-4.7-flash' };
      },
      CONFIG,
    );
    await second.pump();
    expect(seen).toEqual(['job_persisted']);
    expect((await second.status('job_persisted'))?.state).toBe('completed');
  });

  it('fails a job abandoned mid-flight instead of leaving it processing', async () => {
    const storage = new MemoryStorage();
    await storage.put('job:job_stale', {
      id: 'job_stale',
      userId: 'user_a',
      purpose: 'rewrite',
      payload: { messages: [{ role: 'user', content: 'x' }] },
      state: 'processing',
      createdAt: Date.now() - 120_000,
      startedAt: Date.now() - 120_000,
      attempts: 1,
    });
    const core = new AiQueueCore(storage, async () => ({ text: 'unused', model: 'glm-4.7-flash' }), CONFIG);
    const record: AiJobRecord | null = await core.status('job_stale');
    expect(record?.state).toBe('failed');
    expect(record?.error?.reason).toBe('interrupted');
  });

  it('prunes old finished jobs', async () => {
    const storage = new MemoryStorage();
    await storage.put('job:job_old', {
      id: 'job_old',
      userId: 'user_a',
      purpose: 'rewrite',
      payload: { messages: [{ role: 'user', content: 'x' }] },
      state: 'completed',
      createdAt: Date.now() - 600_000,
      finishedAt: Date.now() - 600_000,
      attempts: 1,
      result: { text: 'old', model: 'glm-4.7-flash' },
    });
    const core = new AiQueueCore(storage, async () => ({ text: '', model: 'glm-4.7-flash' }), CONFIG);
    await core.status('job_old');
    expect(await storage.get('job:job_old')).toBeUndefined();
  });
});
