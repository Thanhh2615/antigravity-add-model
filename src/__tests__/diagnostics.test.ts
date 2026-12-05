import { beforeEach, describe, expect, it } from 'vitest';
import {
  beginDiagnosticRequest,
  clearDiagnostics,
  getDiagnostics,
  latestMeasuredUsageForConversation,
  recordRequest,
} from '../diagnostics';

beforeEach(clearDiagnostics);
describe('bounded proxy diagnostics', () => {
  it('retains usage from only the final attempted provider and forgets missing fields from failed attempts', () => {
    const request = beginDiagnosticRequest({ model: 'models/primary', provider: 'anthropic', stream: true });
    request.observe(
      { message: { usage: { input_tokens: 100, cache_read_input_tokens: 60, output_tokens: 5 } } },
      'anthropic',
    );
    request.resetUsage();
    request.observe({ usage: { prompt_tokens: 12, completion_tokens: 2 } }, 'openai');
    request.finish({ outcome: 'succeeded', status: 200, model: 'models/fallback', provider: 'openai' });
    expect(getDiagnostics().requests[0]).toMatchObject({
      model: 'models/fallback',
      provider: 'openai',
      inputTokens: 12,
      outputTokens: 2,
    });
    expect(getDiagnostics().requests[0]).not.toHaveProperty('cachedTokens');
    expect(getDiagnostics().summary.requests).toBe(1);
  });
  it('retains measured usage only and never records request or response payloads', () => {
    const request = beginDiagnosticRequest({ model: 'models/test', provider: 'openai', stream: true });
    expect(getDiagnostics().active).toBe(1);
    request.observe(
      {
        choices: [{ delta: { content: 'secret-response' } }],
        apiKey: 'secret-key',
        usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60 } },
      },
      'openai',
    );
    request.observe({ usage: { prompt_tokens: 100, completion_tokens: 9 } }, 'openai');
    request.finish({ outcome: 'succeeded', status: 200 });
    request.finish({ outcome: 'failed', status: 500 });
    const snapshot = getDiagnostics();
    expect(snapshot.active).toBe(0);
    expect(snapshot.summary).toMatchObject({
      requests: 1,
      succeeded: 1,
      inputTokens: 100,
      outputTokens: 9,
      cachedTokens: 60,
    });
    expect(JSON.stringify(snapshot)).not.toMatch(/secret-|choices|apiKey|content/);
    expect(snapshot.recentModels).toEqual(['models/test']);
  });

  it.each([
    { label: 'top-level alias', fields: { cached_tokens: 750 }, expected: 750 },
    {
      label: 'explicit nested zero',
      fields: { prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 500, cached_tokens: 750 },
      expected: 0,
    },
    { label: 'DeepSeek alias priority', fields: { prompt_cache_hit_tokens: 500, cached_tokens: 750 }, expected: 500 },
    {
      label: 'valid top-level alias after invalid aliases',
      fields: { prompt_tokens_details: { cached_tokens: -1 }, prompt_cache_hit_tokens: '500', cached_tokens: 750 },
      expected: 750,
    },
    { label: 'explicit top-level zero', fields: { cached_tokens: 0 }, expected: 0 },
    { label: 'invalid top-level alias', fields: { cached_tokens: -1 }, expected: undefined },
    { label: 'missing cache usage', fields: {}, expected: undefined },
  ])('records OpenAI prompt cache usage: $label', ({ fields, expected }) => {
    const conversationId = 'cache-conversation';
    const request = beginDiagnosticRequest({ model: 'models/test', provider: 'openai', stream: true, conversationId });
    request.observe({ usage: { prompt_tokens: 1000, completion_tokens: 15, ...fields } }, 'openai');
    request.finish({ outcome: 'succeeded' });

    const { requests, summary } = getDiagnostics();
    const latestUsage = latestMeasuredUsageForConversation(conversationId);
    expect(requests[0]).toMatchObject({ inputTokens: 1000, outputTokens: 15 });
    expect(latestUsage).toMatchObject({ inputTokens: 1000, outputTokens: 15 });
    if (expected === undefined) {
      expect(requests[0]).not.toHaveProperty('cachedTokens');
      expect(latestUsage).not.toHaveProperty('cachedTokens');
    } else {
      expect(requests[0]).toHaveProperty('cachedTokens', expected);
      expect(latestUsage).toHaveProperty('cachedTokens', expected);
    }
    expect(summary).toMatchObject({
      inputTokens: 1000,
      cachedTokens: expected ?? 0,
      measuredCachedRequests: expected === undefined ? 0 : 1,
    });
  });

  it('combines Anthropic cache usage and final output without double counting events', () => {
    const request = beginDiagnosticRequest({ model: 'models/claude', provider: 'anthropic', stream: true });
    request.observe(
      {
        type: 'message_start',
        message: {
          usage: { input_tokens: 10, cache_read_input_tokens: 30, cache_creation_input_tokens: 20, output_tokens: 1 },
        },
      },
      'anthropic',
    );
    request.observe({ type: 'message_delta', usage: { output_tokens: 12 } }, 'anthropic');
    request.finish({ outcome: 'succeeded', status: 200 });
    expect(getDiagnostics().requests[0]).toMatchObject({ inputTokens: 60, outputTokens: 12, cachedTokens: 30 });
  });

  it('reads native Gemini envelopes but leaves missing or invalid usage unknown', () => {
    const known = beginDiagnosticRequest({ model: 'models/gemini', provider: 'google', stream: false });
    known.observe(
      { response: { usageMetadata: { promptTokenCount: 22, candidatesTokenCount: 3, cachedContentTokenCount: 4 } } },
      'google',
    );
    known.finish({ outcome: 'succeeded' });
    const unknown = beginDiagnosticRequest({ model: 'models/custom', provider: 'custom', stream: false });
    unknown.observe({ usage: { prompt_tokens: -1, completion_tokens: '24' } }, 'openai');
    unknown.finish({ outcome: 'failed', status: 401 });
    expect(getDiagnostics().requests[0]).not.toHaveProperty('inputTokens');
    expect(getDiagnostics().requests[0]).not.toHaveProperty('outputTokens');
    expect(getDiagnostics().summary).toMatchObject({ measuredRequests: 1, inputTokens: 22, outputTokens: 3 });
  });

  it('limits history, separates test requests from recent models and returns detached data', () => {
    for (let index = 0; index < 210; index++) {
      const request = beginDiagnosticRequest({
        model: `models/${index}`,
        provider: 'custom',
        stream: false,
        kind: 'generation-test',
      });
      request.finish({ outcome: 'succeeded' });
    }
    const snapshot = getDiagnostics();
    expect(snapshot.requests).toHaveLength(200);
    expect(snapshot.recentModels).toEqual([]);
    snapshot.requests[0].model = 'changed';
    expect(getDiagnostics().requests[0].model).toBe('models/209');
  });

  it('clearing during a request prevents that old request from repopulating history', () => {
    const request = beginDiagnosticRequest({ model: 'models/test', provider: 'custom', stream: false });
    clearDiagnostics();
    expect(getDiagnostics()).toMatchObject({ active: 1, requests: [] });
    request.finish({ outcome: 'cancelled' });
    expect(getDiagnostics()).toMatchObject({ active: 0, requests: [] });
  });

  it('tracks thoughtTokens, prompt_cache_hit_tokens, headerLatencyMs, conversationId, and latestMeasuredUsageForConversation', () => {
    const openaiReq = beginDiagnosticRequest({
      model: 'models/ds',
      provider: 'deepseek',
      stream: false,
      conversationId: 'conv-123',
    });
    openaiReq.observe(
      {
        usage: {
          prompt_tokens: 150,
          completion_tokens: 45,
          prompt_cache_hit_tokens: 90,
          completion_tokens_details: { reasoning_tokens: 20 },
        },
      },
      'openai',
    );
    openaiReq.finish({ outcome: 'succeeded', status: 200, headerLatencyMs: 85 });

    const googleReq = beginDiagnosticRequest({
      model: 'models/gem',
      provider: 'google',
      stream: true,
      conversationId: 'conv-456',
    });
    googleReq.observe(
      {
        usageMetadata: {
          promptTokenCount: 200,
          candidatesTokenCount: 60,
          cachedContentTokenCount: 50,
          thoughtsTokenCount: 30,
        },
      },
      'google',
    );
    googleReq.finish({ outcome: 'succeeded', status: 200, headerLatencyMs: 120 });

    const failedReq = beginDiagnosticRequest({
      model: 'models/ds-new',
      provider: 'deepseek',
      stream: false,
      conversationId: 'conv-123',
    });
    failedReq.observe({ usage: { prompt_tokens: 999 } }, 'openai');
    failedReq.finish({ outcome: 'failed', status: 502 });

    recordRequest({
      model: 'models/probe',
      provider: 'openai',
      stream: false,
      kind: 'generation-test',
      outcome: 'succeeded',
      status: 200,
      latencyMs: 40,
      headerLatencyMs: 35,
      conversationId: 'conv-123',
      inputTokens: 10,
      outputTokens: 2,
    });

    expect(latestMeasuredUsageForConversation('conv-123')).toMatchObject({
      inputTokens: 150,
      outputTokens: 45,
      cachedTokens: 90,
      thoughtTokens: 20,
      model: 'models/ds',
    });
    expect(latestMeasuredUsageForConversation('conv-456')).toMatchObject({
      inputTokens: 200,
      outputTokens: 60,
      cachedTokens: 50,
      thoughtTokens: 30,
      model: 'models/gem',
    });
    expect(latestMeasuredUsageForConversation('missing')).toBeUndefined();
    expect(getDiagnostics().requests.find((r) => r.model === 'models/ds')?.headerLatencyMs).toBe(85);
  });
});
