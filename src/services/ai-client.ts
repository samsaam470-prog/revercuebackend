/*
 * Worker-side access to the durable GLM queue.
 *
 * Every GLM request in the product goes through here. The Worker never calls
 * the provider directly, so the single-flight guarantee cannot be bypassed by
 * a new feature or a forgotten code path.
 */

import type { Bindings } from '../types';
import { GLM_MODEL, glmConfigured } from './glm';
import type { AiJobPayload, AiJobRecord, AiJobState } from './ai-queue-core';

export class AiUnavailableError extends Error {
  readonly reason: 'not_configured' | 'queue_unavailable' | 'failed' | 'timeout';

  constructor(reason: AiUnavailableError['reason'], message: string) {
    super(message);
    this.name = 'AiUnavailableError';
    this.reason = reason;
  }
}

export interface AiJobInput {
  userId: string;
  purpose: string;
  payload: AiJobPayload;
  /** Optional caller-supplied id so a retry cannot run the same work twice. */
  id?: string;
}

function queueStub(env: Bindings): DurableObjectStub | null {
  if (!env.AI_QUEUE) return null;
  try {
    return env.AI_QUEUE.get(env.AI_QUEUE.idFromName(GLM_MODEL));
  } catch {
    return null;
  }
}

/** The queue object's own origin; it is never reachable from the internet. */
const QUEUE_ORIGIN = 'https://ai-queue.internal';

function newId(): string {
  return `job_${crypto.randomUUID().replace(/-/g, '')}`;
}

async function queueRequest(
  env: Bindings,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Record<string, unknown>> {
  const stub = queueStub(env);
  if (!stub) throw new AiUnavailableError('queue_unavailable', 'The AI queue is not provisioned.');
  let response: Response;
  try {
    response = await stub.fetch(
      new Request(`${QUEUE_ORIGIN}${path}`, {
        method: init.method ?? 'GET',
        headers: init.body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      }),
    );
  } catch {
    throw new AiUnavailableError('queue_unavailable', 'The AI queue could not be reached.');
  }
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const code = String(payload.error ?? 'queue_failed');
    const message = String(payload.message ?? 'The AI queue rejected the request.');
    if (response.status === 429) throw new AiUnavailableError('failed', message);
    throw new AiUnavailableError('failed', `${code}: ${message}`.slice(0, 300));
  }
  return payload;
}

export function aiConfigured(env: Bindings): boolean {
  return glmConfigured(env);
}

/** Enqueues a job and returns immediately with its position. */
export async function enqueueAiJob(env: Bindings, input: AiJobInput): Promise<AiJobRecord> {
  if (!aiConfigured(env)) {
    throw new AiUnavailableError(
      'not_configured',
      'The AI model is not configured for this deployment (ZAI_API_KEY is missing).',
    );
  }
  const body = {
    id: input.id ?? newId(),
    userId: input.userId,
    purpose: input.purpose,
    payload: input.payload,
  };
  const payload = await queueRequest(env, '/jobs', { method: 'POST', body });
  const job = payload.job as AiJobRecord | undefined;
  if (!job) throw new AiUnavailableError('failed', 'The AI queue returned no job.');
  return job;
}

/**
 * Runs a job and waits for its result. Server-side features use this when they
 * need the answer in the same request; the work still passes through the one
 * global queue, so it cannot run alongside a helper rewrite.
 */
export async function runAiJob(
  env: Bindings,
  input: AiJobInput & { waitMs?: number },
): Promise<AiJobRecord> {
  if (!aiConfigured(env)) {
    throw new AiUnavailableError(
      'not_configured',
      'The AI model is not configured for this deployment (ZAI_API_KEY is missing).',
    );
  }
  const body = {
    id: input.id ?? newId(),
    userId: input.userId,
    purpose: input.purpose,
    payload: input.payload,
    waitMs: input.waitMs,
  };
  const payload = await queueRequest(env, '/run', { method: 'POST', body });
  const job = payload.job as AiJobRecord | undefined;
  if (!job) throw new AiUnavailableError('failed', 'The AI queue returned no job.');
  if (job.state !== 'completed' || !job.result) {
    const reason = job.error?.reason ?? 'failed';
    const message = job.error?.message ?? 'The AI request did not complete.';
    throw new AiUnavailableError(reason === 'interrupted' ? 'failed' : 'failed', `${reason}: ${message}`.slice(0, 300));
  }
  return job;
}

export async function getAiJob(env: Bindings, id: string): Promise<AiJobRecord | null> {
  const payload = await queueRequest(env, `/jobs/${encodeURIComponent(id)}`).catch(() => null);
  if (!payload) return null;
  return (payload.job as AiJobRecord | undefined) ?? null;
}

export async function cancelAiJob(env: Bindings, id: string): Promise<AiJobRecord | null> {
  const payload = await queueRequest(env, `/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(
    () => null,
  );
  if (!payload) return null;
  return (payload.job as AiJobRecord | undefined) ?? null;
}

export async function aiQueueStats(
  env: Bindings,
): Promise<{ waiting: number; processing: number } | null> {
  const payload = await queueRequest(env, '/stats').catch(() => null);
  const stats = payload?.stats as { waiting?: number; processing?: number } | undefined;
  if (!stats) return null;
  return { waiting: Number(stats.waiting ?? 0), processing: Number(stats.processing ?? 0) };
}

export function isTerminal(state: AiJobState): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}
