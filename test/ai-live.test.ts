/*
 * Opt-in live check against the real Z.AI API.
 *
 * It is skipped unless both a key and `AI_LIVE_TESTS=1` are present, so the
 * normal suite never spends the account's quota or depends on the network.
 *
 *   AI_LIVE_TESTS=1 npx vitest run test/ai-live.test.ts
 */

import { describe, expect, it } from 'vitest';
import { GLM_MODEL, completeGlm, readGlmConfig } from '../src/services/glm';
import { AiQueueCore, type JobRunner } from '../src/services/ai-queue-core';

const enabled = process.env.AI_LIVE_TESTS === '1' && Boolean(process.env.ZAI_API_KEY);
const config = enabled ? readGlmConfig(process.env as unknown as Record<string, string>) : null;

class MemoryStorage {
  private readonly data = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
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
      if (key.startsWith(prefix)) map.set(key, value as T);
    }
    return map;
  }
}

describe.skipIf(!enabled)('Z.AI live integration', () => {
  it('answers with glm-4.7-flash', async () => {
    expect(config).not.toBeNull();
    const result = await completeGlm(
      // Z.AI answers 429/1305 intermittently when its flash tier is busy; the
      // live check allows more sequential attempts than production's default.
      { ...config!, timeoutMs: 60_000, maxRetries: 6 },
      {
        messages: [
          { role: 'system', content: 'Answer with one word only.' },
          { role: 'user', content: 'Reply with exactly: pong' },
        ],
        max_tokens: 64,
        temperature: 0,
      },
    );
    expect(result.model).toBe(GLM_MODEL);
    expect(result.text.toLowerCase()).toContain('pong');
    expect(result.usage?.total_tokens).toBeGreaterThan(0);
  }, 240_000);

  // The provider's free flash tier rate-limits bursts with 429/1305; retrying
  // the whole scenario is a test-harness concern, not a queue failure.
  it('serialises two live requests through the queue', { retry: 2 }, async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const runner: JobRunner = async (job, signal) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(job.id);
      try {
        const completion = await completeGlm(
          { ...config!, timeoutMs: 60_000, maxRetries: 8 },
          {
            messages: [{ role: 'user', content: `Reply with the number ${job.id === 'job_live_a' ? '1' : '2'} only.` }],
            max_tokens: 16,
            temperature: 0,
          },
          { signal },
        );
        return { text: completion.text, model: completion.model };
      } finally {
        active -= 1;
      }
    };
    const core = new AiQueueCore(
      new MemoryStorage(),
      runner,
      { maxWaiting: 5, maxPendingPerUser: 3, jobTimeoutMs: 90_000, retentionMs: 60_000 },
    );
    await core.submit({
      id: 'job_live_a',
      userId: 'live_test',
      purpose: 'rewrite',
      payload: { messages: [{ role: 'user', content: 'a' }] },
      createdAt: Date.now(),
    });
    await core.submit({
      id: 'job_live_b',
      userId: 'live_test',
      purpose: 'rewrite',
      payload: { messages: [{ role: 'user', content: 'b' }] },
      createdAt: Date.now(),
    });
    await Promise.all([core.pump(), core.pump()]);
    const first = await core.status('job_live_a');
    const second = await core.status('job_live_b');
    expect(order).toEqual(['job_live_a', 'job_live_b']);
    expect(maxActive).toBe(1);
    if (first?.state !== 'completed') {
      console.error('LIVE_QUEUE_FIRST_FAILED', JSON.stringify(first?.error));
    }
    if (second?.state !== 'completed') {
      console.error('LIVE_QUEUE_SECOND_FAILED', JSON.stringify(second?.error));
    }
    expect(first?.state).toBe('completed');
    expect(second?.state).toBe('completed');
  }, 300_000);
});
