/*
 * Z.AI GLM-4.7-Flash client.
 *
 * One model, one endpoint, one key. The key lives only in the Worker's secret
 * store (`ZAI_API_KEY`) and is never returned to a caller or written to a log.
 * Every request names `glm-4.7-flash` explicitly: there is no silent fallback
 * to another model, and no paid model is ever substituted.
 *
 * This module performs a single provider call with bounded retries. It does
 * not coordinate concurrency: that is the job of the durable queue in
 * `./ai-queue-core`, which owns the only code path allowed to call it.
 */

import type { Bindings } from '../types';

/** The only model this backend may request for the features it serves. */
export const GLM_MODEL = 'glm-4.7-flash';
/** Official Z.AI chat-completions base URL. */
export const GLM_DEFAULT_BASE_URL = 'https://api.z.ai/api/paas/v4';

export interface GlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface GlmRequestPayload {
  messages: GlmMessage[];
  max_tokens?: number;
  temperature?: number;
  /** Ask for `response_format: json_object`. */
  json?: boolean;
}

export interface GlmUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  reasoning_tokens?: number;
}

export interface GlmCompletion {
  text: string;
  model: string;
  usage?: GlmUsage;
  attempts: number;
  finishReason?: string;
}

export type GlmFailureReason =
  | 'not_configured'
  | 'unauthorized'
  | 'rate_limited'
  | 'timeout'
  | 'network'
  | 'upstream'
  | 'invalid_response'
  | 'aborted';

export class GlmError extends Error {
  readonly reason: GlmFailureReason;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(
    reason: GlmFailureReason,
    message: string,
    options: { status?: number; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.name = 'GlmError';
    this.reason = reason;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

export interface GlmConfig {
  apiKey: string;
  baseUrl: string;
  model: typeof GLM_MODEL;
  timeoutMs: number;
  maxRetries: number;
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

/**
 * Reads the deployment configuration. The base URL may be overridden only
 * within the official Z.AI origin, so a stray variable can never redirect the
 * secret to another host.
 */
export function readGlmConfig(env: Partial<Bindings> | undefined): GlmConfig | null {
  const apiKey = String(env?.ZAI_API_KEY ?? '').trim();
  if (!apiKey) return null;
  const configuredBase = String(env?.ZAI_BASE_URL ?? '')
    .trim()
    .replace(/\/+$/, '');
  const baseUrl = /^https:\/\/api\.z\.ai\/api\/[a-z0-9/_-]+$/i.test(configuredBase)
    ? configuredBase
    : GLM_DEFAULT_BASE_URL;
  return {
    apiKey,
    baseUrl,
    model: GLM_MODEL,
    timeoutMs: boundedInt(env?.ZAI_TIMEOUT_MS, 25_000, 5_000, 60_000),
    // The flash tier answers 429/1305 intermittently under load. Three
    // sequential retries ride that out without blocking the queue for long.
    maxRetries: boundedInt(env?.ZAI_MAX_RETRIES, 3, 0, 6),
  };
}

export function glmConfigured(env: Partial<Bindings> | undefined): boolean {
  return Boolean(String(env?.ZAI_API_KEY ?? '').trim());
}

function readRetryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30_000, seconds * 1000);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.min(30_000, Math.max(0, date - Date.now()));
  }
  return undefined;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new GlmError('aborted', 'The request was cancelled.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GlmError('aborted', 'The request was cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface ProviderResponse {
  choices?: { finish_reason?: string; message?: { content?: string } }[];
  model?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  error?: { code?: string | number; message?: string };
}

/**
 * One provider call. No retry here, so a caller can decide whether the failure
 * is worth another attempt.
 */
export async function requestGlmOnce(
  config: GlmConfig,
  payload: GlmRequestPayload,
  signal: AbortSignal,
): Promise<GlmCompletion> {
  const body: Record<string, unknown> = {
    model: GLM_MODEL,
    messages: payload.messages,
    temperature: payload.temperature ?? 0.4,
    max_tokens: payload.max_tokens ?? 700,
    stream: false,
    // GLM-4.7-Flash reasons before it answers by default, and those tokens are
    // billed against max_tokens. Disabling it keeps a 500-token rewrite from
    // returning empty content after spending its whole budget on reasoning.
    thinking: { type: 'disabled' },
  };
  if (payload.json) body.response_format = { type: 'json_object' };

  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw new GlmError('timeout', 'The AI request timed out.');
    throw new GlmError('network', `Could not reach the AI provider: ${(error as Error)?.message ?? 'network error'}`.slice(0, 300));
  }

  if (!response.ok) {
    const raw = await response.text().catch(() => '');
    let providerMessage = '';
    let providerCode = '';
    try {
      const parsed = JSON.parse(raw) as ProviderResponse;
      providerMessage = String(parsed?.error?.message ?? '').slice(0, 300);
      providerCode = String(parsed?.error?.code ?? '');
    } catch {
      providerMessage = raw.slice(0, 200);
    }
    if (response.status === 401 || response.status === 403) {
      throw new GlmError('unauthorized', 'The AI provider rejected the configured credentials.', {
        status: response.status,
      });
    }
    if (response.status === 429 || providerCode === '1305') {
      throw new GlmError('rate_limited', providerMessage || 'The AI provider is rate limiting requests.', {
        status: response.status,
        retryAfterMs: readRetryAfterMs(response),
      });
    }
    if (response.status >= 500) {
      throw new GlmError('upstream', providerMessage || `The AI provider returned ${response.status}.`, {
        status: response.status,
        retryAfterMs: readRetryAfterMs(response),
      });
    }
    throw new GlmError('upstream', providerMessage || `The AI provider returned ${response.status}.`, {
      status: response.status,
    });
  }

  let parsed: ProviderResponse;
  try {
    parsed = (await response.json()) as ProviderResponse;
  } catch {
    throw new GlmError('invalid_response', 'The AI provider returned a response that was not JSON.');
  }

  const choice = parsed.choices?.[0];
  const text = String(choice?.message?.content ?? '').trim();
  if (!text) {
    throw new GlmError(
      'invalid_response',
      choice?.finish_reason === 'length'
        ? 'The AI response hit its token limit before producing an answer.'
        : 'The AI provider returned an empty answer.',
    );
  }

  const usage = parsed.usage
    ? {
        prompt_tokens: parsed.usage.prompt_tokens,
        completion_tokens: parsed.usage.completion_tokens,
        total_tokens: parsed.usage.total_tokens,
        reasoning_tokens: parsed.usage.completion_tokens_details?.reasoning_tokens,
      }
    : undefined;

  return {
    text,
    model: String(parsed.model ?? GLM_MODEL) || GLM_MODEL,
    ...(usage ? { usage } : {}),
    attempts: 1,
    ...(choice?.finish_reason ? { finishReason: choice.finish_reason } : {}),
  };
}

/**
 * A single logical request, with bounded sequential retries.
 *
 * Retries happen only after the previous attempt has settled, inside the same
 * queue slot, so a retry can never become a second concurrent request. A 429
 * honours `Retry-After`; an authentication failure is never retried.
 */
export async function completeGlm(
  config: GlmConfig,
  payload: GlmRequestPayload,
  options: { signal?: AbortSignal } = {},
): Promise<GlmCompletion> {
  const outer = options.signal;
  let attempt = 0;
  let lastError: GlmError | null = null;

  while (attempt <= config.maxRetries) {
    attempt += 1;
    if (outer?.aborted) throw new GlmError('aborted', 'The request was cancelled.');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    const forwardAbort = () => controller.abort();
    outer?.addEventListener('abort', forwardAbort, { once: true });

    try {
      const completion = await requestGlmOnce(config, payload, controller.signal);
      return { ...completion, attempts: attempt };
    } catch (error) {
      const failure =
        error instanceof GlmError
          ? error
          : new GlmError('network', (error as Error)?.message ?? 'The AI request failed.');
      lastError = failure;
      const retryable =
        failure.reason === 'rate_limited' ||
        failure.reason === 'upstream' ||
        failure.reason === 'network' ||
        failure.reason === 'timeout';
      if (!retryable || attempt > config.maxRetries) throw failure;
      const backoff = failure.retryAfterMs ?? Math.min(8_000, 1_200 * 2 ** (attempt - 1));
      await sleep(backoff + Math.round(Math.random() * 250), outer);
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', forwardAbort);
    }
  }

  throw lastError ?? new GlmError('upstream', 'The AI request failed.');
}

/**
 * Extracts the first JSON object or array from a model answer. Models sometimes
 * wrap JSON in prose or a code fence; the payload is still validated by the
 * caller before it is trusted.
 */
export function extractJsonValue(text: string): unknown {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  const candidates: string[] = [];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  candidates.push(trimmed);
  const firstBrace = trimmed.indexOf('{');
  const firstBracket = trimmed.indexOf('[');
  const start =
    firstBrace < 0 ? firstBracket : firstBracket < 0 ? firstBrace : Math.min(firstBrace, firstBracket);
  if (start >= 0) {
    const closing = trimmed[start] === '{' ? '}' : ']';
    const end = trimmed.lastIndexOf(closing);
    if (end > start) candidates.push(trimmed.slice(start, end + 1));
  }
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      continue;
    }
  }
  return null;
}

/** A safe one-line description for logs: reason and status, never the prompt. */
export function describeGlmFailure(error: unknown): string {
  if (error instanceof GlmError) {
    return `${error.reason}${error.status ? `:${error.status}` : ''}`;
  }
  return 'unexpected_error';
}
