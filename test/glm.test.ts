import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GLM_MODEL,
  GlmError,
  completeGlm,
  extractJsonValue,
  readGlmConfig,
  type GlmConfig,
} from '../src/services/glm';

const config: GlmConfig = {
  apiKey: 'test-key-not-real',
  baseUrl: 'https://api.z.ai/api/paas/v4',
  model: GLM_MODEL,
  timeoutMs: 5_000,
  maxRetries: 1,
};

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
}

function completion(content = 'rewritten') {
  return {
    model: GLM_MODEL,
    choices: [{ finish_reason: 'stop', message: { content } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Z.AI GLM client', () => {
  it('reads the secret from the Worker environment only', () => {
    expect(readGlmConfig({ ZAI_API_KEY: '  secret  ' })).toMatchObject({
      apiKey: 'secret',
      model: 'glm-4.7-flash',
      baseUrl: 'https://api.z.ai/api/paas/v4',
    });
    expect(readGlmConfig({})).toBeNull();
    expect(readGlmConfig({ ZAI_API_KEY: '   ' })).toBeNull();
  });

  it('never redirects the key to a non-Z.AI host', () => {
    const config = readGlmConfig({ ZAI_API_KEY: 'k', ZAI_BASE_URL: 'https://evil.example.com/api/paas/v4' });
    expect(config?.baseUrl).toBe('https://api.z.ai/api/paas/v4');
  });

  it('always requests glm-4.7-flash at the official endpoint', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(completion('Hello.')));
    vi.stubGlobal('fetch', fetchMock);
    const result = await completeGlm(config, {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'user' },
      ],
      max_tokens: 120,
    });
    expect(result.text).toBe('Hello.');
    expect(result.model).toBe('glm-4.7-flash');

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.z.ai/api/paas/v4/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-key-not-real');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.model).toBe('glm-4.7-flash');
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.max_tokens).toBe(120);
  });

  it('asks for JSON output when requested', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(completion('{"ok":true}')));
    vi.stubGlobal('fetch', fetchMock);
    const parsed = await completeGlm(config, {
      messages: [{ role: 'user', content: 'json' }],
      json: true,
    });
    expect(extractJsonValue(parsed.text)).toEqual({ ok: true });
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)) as Record<string, unknown>;
    expect(body.response_format).toEqual({ type: 'json_object' });
  });

  it('reports an authentication failure without retrying', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: { message: 'bad key' } }, { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      completeGlm(config, { messages: [{ role: 'user', content: 'x' }] }),
    ).rejects.toMatchObject({ reason: 'unauthorized' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('honours a rate limit and retries sequentially', async () => {
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return jsonResponse(
          { error: { code: '1305', message: 'The service may be temporarily overloaded' } },
          { status: 429, headers: { 'Retry-After': '0' } },
        );
      }
      return jsonResponse(completion('second attempt'));
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await completeGlm(config, { messages: [{ role: 'user', content: 'x' }] });
    expect(result.text).toBe('second attempt');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('surfaces an exhausted rate limit as retryable information', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        { error: { code: '1305', message: 'overloaded' } },
        { status: 429, headers: { 'Retry-After': '2' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      completeGlm(config, { messages: [{ role: 'user', content: 'x' }] }),
    ).rejects.toMatchObject({ reason: 'rate_limited', retryAfterMs: 2_000 });
    expect(fetchMock).toHaveBeenCalledTimes(config.maxRetries + 1);
  });

  it('rejects an empty answer rather than returning one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ model: GLM_MODEL, choices: [{ message: { content: '' } }] })));
    await expect(
      completeGlm(config, { messages: [{ role: 'user', content: 'x' }] }),
    ).rejects.toMatchObject({ reason: 'invalid_response' });
  });

  it('times out a provider that never answers', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () =>
              reject(new DOMException('The operation was aborted.', 'AbortError')),
            );
          }),
      ),
    );
    const fast: GlmConfig = { ...config, timeoutMs: 30, maxRetries: 0 };
    await expect(
      completeGlm(fast, { messages: [{ role: 'user', content: 'x' }] }),
    ).rejects.toBeInstanceOf(GlmError);
  });

  it('stops when the caller cancels', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(completion())));
    const controller = new AbortController();
    controller.abort();
    await expect(
      completeGlm(config, { messages: [{ role: 'user', content: 'x' }] }, { signal: controller.signal }),
    ).rejects.toMatchObject({ reason: 'aborted' });
  });

  it('extracts JSON from a fenced answer', () => {
    expect(extractJsonValue('Here you go:\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJsonValue('not json')).toBeNull();
  });
});
