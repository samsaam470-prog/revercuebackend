/*
 * The single global GLM queue.
 *
 * Cloudflare creates one Durable Object per name; this Worker always uses the
 * name `glm-4.7-flash`, so every Worker instance and every user in the account
 * shares one object. Durable Objects process their own storage serially, and
 * the queue inside this class runs one provider request at a time, so two GLM
 * requests can never overlap.
 *
 * The object is reached only through the `AI_QUEUE` binding from the Worker's
 * own routes; it is not a public endpoint.
 */

import type { Bindings } from '../types';
import {
  AiQueueCore,
  QueueRejectedError,
  readQueueConfig,
  type AiJobPayload,
  type QueueStorage,
} from '../services/ai-queue-core';
import { GlmError, completeGlm, readGlmConfig } from '../services/glm';

class DurableQueueStorage implements QueueStorage {
  constructor(private readonly storage: DurableObjectStorage) {}

  get<T>(key: string): Promise<T | undefined> {
    return this.storage.get<T>(key);
  }

  put(key: string, value: unknown): Promise<void> {
    return this.storage.put(key, value);
  }

  async delete(key: string): Promise<void> {
    await this.storage.delete(key);
  }

  entries<T>(prefix: string): Promise<Map<string, T>> {
    return this.storage.list<T>({ prefix });
  }
}

interface RawJobBody {
  id?: unknown;
  userId?: unknown;
  purpose?: unknown;
  payload?: unknown;
}

const ROLES = new Set(['system', 'user', 'assistant']);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function readPayload(value: unknown): AiJobPayload | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.messages) || record.messages.length === 0 || record.messages.length > 6) {
    return null;
  }
  const messages: AiJobPayload['messages'] = [];
  let total = 0;
  for (const raw of record.messages) {
    if (!raw || typeof raw !== 'object') return null;
    const item = raw as Record<string, unknown>;
    const role = String(item.role ?? '');
    const content = typeof item.content === 'string' ? item.content : '';
    if (!ROLES.has(role) || !content.trim()) return null;
    total += content.length;
    if (total > 24_000) return null;
    messages.push({ role: role as 'system' | 'user' | 'assistant', content });
  }
  const maxTokens = Number(record.max_tokens);
  const temperature = Number(record.temperature);
  return {
    messages,
    max_tokens: Number.isFinite(maxTokens) ? Math.min(4_000, Math.max(32, Math.floor(maxTokens))) : 700,
    temperature: Number.isFinite(temperature) ? Math.min(1, Math.max(0, temperature)) : 0.4,
    json: record.json === true,
  };
}

function readJob(body: RawJobBody, now: number) {
  const id = String(body.id ?? '').trim();
  const userId = String(body.userId ?? '').trim();
  const purpose = String(body.purpose ?? '').trim();
  const payload = readPayload(body.payload);
  if (!/^[A-Za-z0-9_-]{8,120}$/.test(id)) return null;
  if (!userId || userId.length > 120) return null;
  if (!/^[a-z_]{2,40}$/.test(purpose)) return null;
  if (!payload) return null;
  return { id, userId, purpose, payload, createdAt: now };
}

export class AiQueue implements DurableObject {
  private readonly core: AiQueueCore;

  constructor(
    private readonly state: DurableObjectState,
    env: Bindings,
  ) {
    this.core = new AiQueueCore(
      new DurableQueueStorage(state.storage),
      async (job, signal) => {
        const config = readGlmConfig(env);
        if (!config) {
          throw new GlmError('not_configured', 'Z.AI is not configured for this deployment.');
        }
        // The model is fixed inside the client; nothing from the job can change
        // it, and nothing is substituted when the provider is unavailable.
        const completion = await completeGlm(config, job.payload, { signal });
        return {
          text: completion.text,
          model: completion.model,
          ...(completion.usage ? { usage: completion.usage } : {}),
        };
      },
      readQueueConfig(env as unknown as Record<string, unknown>),
    );
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    try {
      if (path === '/jobs' && method === 'POST') {
        const body = (await request.json().catch(() => null)) as RawJobBody | null;
        const job = body ? readJob(body, Date.now()) : null;
        if (!job) return json({ error: 'invalid_job' }, 400);
        const record = await this.core.submit(job);
        // The provider call continues after this response; the client polls.
        this.state.waitUntil(this.core.pump());
        await this.ensureAlarm();
        return json({ success: true, job: record }, 202);
      }

      if (path === '/run' && method === 'POST') {
        const body = (await request.json().catch(() => null)) as (RawJobBody & { waitMs?: unknown }) | null;
        const job = body ? readJob(body, Date.now()) : null;
        if (!job) return json({ error: 'invalid_job' }, 400);
        const requestedWait = Number(body?.waitMs);
        const waitMs = Number.isFinite(requestedWait)
          ? Math.min(90_000, Math.max(5_000, Math.floor(requestedWait)))
          : 60_000;
        const record = await this.core.submitAndWait(job, waitMs);
        return json({ success: record.state === 'completed', job: record });
      }

      if (path === '/stats' && method === 'GET') {
        return json({ success: true, stats: await this.core.stats() });
      }

      const match = path.match(/^\/jobs\/([A-Za-z0-9_-]{8,120})$/);
      if (match && method === 'GET') {
        const record = await this.core.status(match[1]);
        return record ? json({ success: true, job: record }) : json({ error: 'not_found' }, 404);
      }
      if (match && method === 'DELETE') {
        const record = await this.core.cancel(match[1]);
        return record ? json({ success: true, job: record }) : json({ error: 'not_found' }, 404);
      }

      if (path === '/sweep' && method === 'POST') {
        await this.core.sweep();
        return json({ success: true });
      }

      return json({ error: 'not_found' }, 404);
    } catch (error) {
      if (error instanceof QueueRejectedError) {
        return json({ error: error.code, message: error.message }, 429);
      }
      console.error('AI_QUEUE_ERROR', (error as Error)?.name ?? 'error');
      return json({ error: 'queue_failed' }, 500);
    }
  }

  /** Backstop for jobs left behind by an eviction or a hung provider call. */
  async alarm(): Promise<void> {
    try {
      await this.core.sweep();
      await this.core.pump();
      const stats = await this.core.stats();
      if (stats.waiting > 0 || stats.processing > 0) {
        await this.state.storage.setAlarm(Date.now() + 30_000);
      }
    } catch (error) {
      console.error('AI_QUEUE_ALARM_ERROR', (error as Error)?.name ?? 'error');
    }
  }

  private async ensureAlarm(): Promise<void> {
    try {
      const existing = await this.state.storage.getAlarm();
      if (!existing) await this.state.storage.setAlarm(Date.now() + 60_000);
    } catch {
      /* an alarm is a backstop, not a requirement */
    }
  }
}
