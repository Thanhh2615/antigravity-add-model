import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import type { CustomModel } from '../proxy';
import {
  deriveOpenAIPromptCacheKey,
  isThinkingRequestModel,
  resolveAttemptTimeoutMs,
  runCustomModelRequest,
  stopCustomRequests,
} from '../proxy/customRequest';
import { applyRequestOptions, type GeminiBody } from '../proxy/requestOptions';
import { stopCleanupInterval } from '../proxy/shared';
import { mapGeminiToOpenAI, mapOpenAIToGemini } from '../proxy/translators/openai';
import { mapAnthropicToGemini } from '../proxy/translators/anthropic';
import { extractOpenAIUsageMetadata } from '../proxy/usageMetadata';

vi.mock('electron-log', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const servers: http.Server[] = [];

afterEach(async () => {
  stopCustomRequests();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

afterAll(stopCleanupInterval);

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function makeModel(apiUrl: string, fields: Partial<CustomModel> = {}): CustomModel {
  return {
    name: `models/${randomUUID()}`,
    displayName: 'Test Model',
    description: '',
    provider: 'openai',
    apiKey: 'secret-test-token',
    externalModelName: 'gpt-5-test',
    apiUrl,
    maxRetries: 0,
    ...fields,
  };
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

const writeSse = (res: http.ServerResponse, value: unknown) =>
  res.write(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`);

async function readSseFrames(response: Response): Promise<Record<string, unknown>[]> {
  return (await response.text())
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

async function runProxyRequest(configured: CustomModel, stream: boolean, cloudEnvelope: boolean): Promise<Response> {
  const url = await serve((_req, res) => {
    void runCustomModelRequest(
      res,
      configured,
      { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
      stream,
      [configured],
      cloudEnvelope,
    );
  });
  return fetch(url);
}

describe('Layer 1: Cloud Code wire telemetry (usageMetadata & modelVersion)', () => {
  describe('stream_options injection and 400/422 compatibility fallback', () => {
    it('injects stream_options.include_usage only when enabled for OpenAI streaming without overwriting extraBody', () => {
      const base = makeModel('http://127.0.0.1:9999');
      expect(applyRequestOptions({}, base, 'openai', true, undefined, { includeStreamUsage: true })).toMatchObject({
        stream: true,
        stream_options: { include_usage: true },
      });
      expect(applyRequestOptions({}, base, 'openai', false, undefined, { includeStreamUsage: true })).not.toHaveProperty(
        'stream_options',
      );
      expect(
        applyRequestOptions({}, base, 'anthropic', true, undefined, { includeStreamUsage: true }),
      ).not.toHaveProperty('stream_options');
      expect(applyRequestOptions({}, base, 'google', true, undefined, { includeStreamUsage: true })).not.toHaveProperty(
        'stream_options',
      );
      const customExtra = makeModel('http://127.0.0.1:9999', {
        extraBody: { stream_options: { include_usage: false } },
      });
      expect(
        applyRequestOptions({}, customExtra, 'openai', true, undefined, { includeStreamUsage: true }),
      ).toMatchObject({
        stream_options: { include_usage: false },
      });
    });

    it('strips translator-added stream_options when includeStreamUsage=false or stream=false while preserving extraBody.stream_options', () => {
      const base = makeModel('http://127.0.0.1:9999');
      const translatedStreamBody = mapGeminiToOpenAI(
        {
          stream: true,
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        },
        'gpt-5-test',
      ) as unknown as Record<string, unknown>;
      expect(translatedStreamBody.stream_options).toEqual({ include_usage: true });

      const optedOut = applyRequestOptions(translatedStreamBody, base, 'openai', true, undefined, {
        includeStreamUsage: false,
      });
      expect(optedOut).not.toHaveProperty('stream_options');

      const nonStream = applyRequestOptions(translatedStreamBody, base, 'openai', false);
      expect(nonStream.stream).toBe(false);
      expect(nonStream).not.toHaveProperty('stream_options');

      const explicitExtra = makeModel('http://127.0.0.1:9999', {
        extraBody: { stream_options: { include_usage: false } },
      });
      expect(
        applyRequestOptions(translatedStreamBody, explicitExtra, 'openai', true, undefined, {
          includeStreamUsage: false,
        }),
      ).toMatchObject({
        stream_options: { include_usage: false },
      });
    });

    it('retries without stream_options even when incoming Gemini body carries stream=true', async () => {
      const receivedPayloads: Record<string, unknown>[] = [];
      const upstream = await serve(async (req, res) => {
        const payload = await readJsonBody(req);
        receivedPayloads.push(payload);
        if (payload.stream_options) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }));
          return;
        }
        res.setHeader('Content-Type', 'text/event-stream');
        writeSse(res, { id: 'ok', model: 'compat-stream-true', choices: [{ delta: { content: 'OK' } }] });
        writeSse(res, { id: 'ok', model: 'compat-stream-true', choices: [{ delta: {}, finish_reason: 'stop' }] });
        writeSse(res, '[DONE]');
        res.end();
      });

      const configured = makeModel(upstream, { externalModelName: 'compat-stream-true', maxRetries: 0 });
      const url = await serve((_req, res) => {
        void runCustomModelRequest(
          res,
          configured,
          { stream: true, contents: [{ role: 'user', parts: [{ text: 'hello' }] }] } as never,
          true,
          [configured],
          true,
        );
      });
      const response = await fetch(url);
      expect(response.status).toBe(200);
      expect(receivedPayloads).toHaveLength(2);
      expect(receivedPayloads[0].stream_options).toEqual({ include_usage: true });
      expect(receivedPayloads[1]).not.toHaveProperty('stream_options');
    });

    it.each([400, 422])(
      'retries once without stream_options on HTTP %i and caches opt-out per (apiUrl, externalModelName)',
      async (rejectStatus) => {
        const receivedPayloads: Record<string, unknown>[] = [];
        const upstream = await serve(async (req, res) => {
          const payload = await readJsonBody(req);
          receivedPayloads.push(payload);
          if (payload.stream_options) {
            res.writeHead(rejectStatus, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }));
            return;
          }
          res.setHeader('Content-Type', 'text/event-stream');
          writeSse(res, { id: 'ok', model: 'compat-model', choices: [{ delta: { content: 'Hello' } }] });
          writeSse(res, { id: 'ok', model: 'compat-model', choices: [{ delta: {}, finish_reason: 'stop' }] });
          writeSse(res, '[DONE]');
          res.end();
        });

        const configured = makeModel(upstream, { externalModelName: 'compat-model', maxRetries: 0 });

        // First request: sends stream_options, gets 400/422, retries once without stream_options while preserving prompt_cache_key.
        const first = await runProxyRequest(configured, true, true);
        expect(first.status).toBe(200);
        expect(receivedPayloads).toHaveLength(2);
        expect(receivedPayloads[0].stream_options).toEqual({ include_usage: true });
        expect(typeof receivedPayloads[0].prompt_cache_key).toBe('string');
        expect(receivedPayloads[1]).not.toHaveProperty('stream_options');
        expect(receivedPayloads[1].prompt_cache_key).toBe(receivedPayloads[0].prompt_cache_key);

        // Second request to same (apiUrl, externalModelName): immediately omits stream_options while keeping prompt_cache_key.
        const second = await runProxyRequest(configured, true, true);
        expect(second.status).toBe(200);
        expect(receivedPayloads).toHaveLength(3);
        expect(receivedPayloads[2]).not.toHaveProperty('stream_options');
        expect(receivedPayloads[2].prompt_cache_key).toBe(receivedPayloads[0].prompt_cache_key);

        // Different model on same apiUrl still tries stream_options.
        const otherModel = makeModel(upstream, { externalModelName: 'other-model', maxRetries: 0 });
        const third = await runProxyRequest(otherModel, true, true);
        expect(third.status).toBe(200);
        expect(receivedPayloads[3].stream_options).toEqual({ include_usage: true });
        expect(receivedPayloads[4]).not.toHaveProperty('stream_options');
      },
    );

    it('does not cache stream_options or prompt_cache_key opt-out when retry also fails with 400', async () => {
      const payloads: Record<string, unknown>[] = [];
      const upstream = await serve(async (req, res) => {
        payloads.push(await readJsonBody(req));
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid prompt' } }));
      });
      const configured = makeModel(upstream, { externalModelName: 'bad-prompt-model', maxRetries: 0 });
      const first = await runProxyRequest(configured, true, true);
      expect(first.status).toBe(400);
      expect(payloads).toHaveLength(2);
      expect(payloads[0].stream_options).toEqual({ include_usage: true });
      expect(typeof payloads[0].prompt_cache_key).toBe('string');
      expect(payloads[1]).not.toHaveProperty('stream_options');
      expect(payloads[1]).not.toHaveProperty('prompt_cache_key');

      // Next request still attempts both fields because the 400 was not resolved by removing them.
      const second = await runProxyRequest(configured, true, true);
      expect(second.status).toBe(400);
      expect(payloads).toHaveLength(4);
      expect(payloads[2].stream_options).toEqual({ include_usage: true });
      expect(payloads[2].prompt_cache_key).toBe(payloads[0].prompt_cache_key);
    });
  });

  describe('OpenAI / Ollama usageMetadata and modelVersion', () => {
    it('prevents reasoning-token double-counting and maps cached tokens in mapOpenAIToGemini', () => {
      const mapped = mapOpenAIToGemini(
        {
          model: 'o3-mini-2025',
          choices: [{ message: { content: 'Done', reasoning_content: 'Think' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 300,
            total_tokens: 1300,
            prompt_tokens_details: { cached_tokens: 600 },
            completion_tokens_details: { reasoning_tokens: 200 },
          },
        } as never,
        'o3-mini',
      ) as unknown as Record<string, unknown>;

      expect(mapped.modelVersion).toBe('o3-mini-2025');
      expect(mapped.usageMetadata).toEqual({
        promptTokenCount: 1000,
        candidatesTokenCount: 100, // 300 - 200 to prevent LS double-counting
        thoughtsTokenCount: 200,
        cachedContentTokenCount: 600,
        totalTokenCount: 1300,
      });

      // DeepSeek-style prompt_cache_hit_tokens fallback
      const deepseek = mapOpenAIToGemini(
        {
          choices: [{ message: { content: 'Hi' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 500,
            completion_tokens: 40,
            total_tokens: 540,
            prompt_cache_hit_tokens: 350,
          },
        } as never,
        'deepseek-reasoner',
      ) as unknown as Record<string, unknown>;
      expect(deepseek.modelVersion).toBe('deepseek-reasoner');
      expect(deepseek.usageMetadata).toEqual({
        promptTokenCount: 500,
        candidatesTokenCount: 40,
        cachedContentTokenCount: 350,
        totalTokenCount: 540,
      });
    });

    it.each([true, false])(
      'defers OpenAI terminal finishReason candidate until trailing usage chunk (cloudEnvelope=%s)',
      async (cloudEnvelope) => {
        let receivedStreamOptions: unknown;
        const upstream = await serve(async (req, res) => {
          const payload = await readJsonBody(req);
          receivedStreamOptions = payload.stream_options;
          res.setHeader('Content-Type', 'text/event-stream');
          writeSse(res, {
            id: 'chatcmpl-1',
            model: 'gpt-5-2026-01',
            choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }],
          });
          writeSse(res, {
            id: 'chatcmpl-1',
            model: 'gpt-5-2026-01',
            choices: [{ index: 0, delta: { content: 'world' }, finish_reason: 'stop' }],
          });
          writeSse(res, {
            id: 'chatcmpl-1',
            model: 'gpt-5-2026-01',
            choices: [],
            usage: {
              prompt_tokens: 1200,
              completion_tokens: 250,
              total_tokens: 1450,
              prompt_tokens_details: { cached_tokens: 800 },
              completion_tokens_details: { reasoning_tokens: 180 },
            },
          });
          writeSse(res, '[DONE]');
          res.end();
        });

        const configured = makeModel(upstream, { externalModelName: 'gpt-5' });
        const response = await runProxyRequest(configured, true, cloudEnvelope);
        expect(response.status).toBe(200);
        expect(receivedStreamOptions).toEqual({ include_usage: true });

        const rawFrames = await readSseFrames(response);
        const bodies = rawFrames.map((frame) =>
          cloudEnvelope ? (frame.response as Record<string, unknown>) : frame,
        );
        // Should have 2 frames: 1st text delta, 2nd unified terminal frame (no separate empty candidates: [] frame!)
        expect(bodies).toHaveLength(2);
        expect((bodies[0].candidates as unknown[]).length).toBe(1);
        expect((bodies[1].candidates as Record<string, unknown>[])).toHaveLength(1);
        expect((bodies[1].candidates as Record<string, unknown>[])[0].finishReason).toBe('STOP');
        expect(bodies[1].modelVersion).toBe('gpt-5-2026-01');
        expect(bodies[1].usageMetadata).toEqual({
          promptTokenCount: 1200,
          candidatesTokenCount: 70, // 250 - 180
          thoughtsTokenCount: 180,
          cachedContentTokenCount: 800,
          totalTokenCount: 1450,
        });
      },
    );

    it('flushes deferred OpenAI terminal candidate on [DONE] when upstream sends no usage chunk', async () => {
      const upstream = await serve((_req, res) => {
        res.setHeader('Content-Type', 'text/event-stream');
        writeSse(res, { id: 'no-usage', choices: [{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }] });
        writeSse(res, '[DONE]');
        res.end();
      });

      const configured = makeModel(upstream, { externalModelName: 'local-llama' });
      const response = await runProxyRequest(configured, true, true);
      expect(response.status).toBe(200);
      const frames = await readSseFrames(response);
      expect(frames).toHaveLength(1);
      const body = frames[0].response as Record<string, unknown>;
      expect((body.candidates as Record<string, unknown>[])[0].finishReason).toBe('STOP');
      expect(body.modelVersion).toBe('local-llama');
      expect(body.usageMetadata).toBeUndefined();
    });

    it('preserves usageMetadata and modelVersion when non-stream JSON is returned for a streaming request', async () => {
      const upstream = await serve((_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            model: 'ollama-qwen',
            choices: [{ message: { content: 'Instant reply' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 42, completion_tokens: 13, total_tokens: 55 },
          }),
        );
      });

      const configured = makeModel(upstream, { provider: 'ollama', externalModelName: 'qwen2.5' });
      const response = await runProxyRequest(configured, true, true);
      expect(response.status).toBe(200);
      const frames = await readSseFrames(response);
      expect(frames).toHaveLength(1);
      const body = frames[0].response as Record<string, unknown>;
      expect(body.modelVersion).toBe('ollama-qwen');
      expect(body.usageMetadata).toEqual({
        promptTokenCount: 42,
        candidatesTokenCount: 13,
        totalTokenCount: 55,
      });
    });

    it('attaches trailing usageMetadata to OpenAI SSE tool_calls terminal candidate', async () => {
      const upstream = await serve((_req, res) => {
        res.setHeader('Content-Type', 'text/event-stream');
        writeSse(res, {
          id: 'tc-1',
          model: 'gpt-5-mini',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_abc', type: 'function', function: { name: 'read_file', arguments: '{"p":"a"}' } },
                ],
              },
            },
          ],
        });
        writeSse(res, { id: 'tc-1', model: 'gpt-5-mini', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        writeSse(res, {
          id: 'tc-1',
          model: 'gpt-5-mini',
          choices: [],
          usage: { prompt_tokens: 300, completion_tokens: 45, total_tokens: 345 },
        });
        writeSse(res, '[DONE]');
        res.end();
      });

      const configured = makeModel(upstream, { externalModelName: 'gpt-5-mini' });
      const response = await runProxyRequest(configured, true, true);
      expect(response.status).toBe(200);
      const frames = await readSseFrames(response);
      expect(frames).toHaveLength(1);
      const body = frames[0].response as Record<string, unknown>;
      const parts = ((body.candidates as Record<string, unknown>[])[0].content as { parts: unknown[] }).parts;
      expect(parts).toEqual([{ functionCall: { id: 'call_abc', name: 'read_file', args: { p: 'a' } } }]);
      expect(body.modelVersion).toBe('gpt-5-mini');
      expect(body.usageMetadata).toEqual({
        promptTokenCount: 300,
        candidatesTokenCount: 45,
        totalTokenCount: 345,
      });
    });
  });

  describe('Anthropic usageMetadata and modelVersion', () => {
    it('maps cache_read and cache_creation into promptTokenCount in mapAnthropicToGemini', () => {
      const mapped = mapAnthropicToGemini(
        {
          model: 'claude-sonnet-4-5-20250929',
          content: [{ type: 'text', text: 'Answer' }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 200,
            cache_read_input_tokens: 1500,
            cache_creation_input_tokens: 300,
            output_tokens: 90,
          },
        } as never,
        'claude-sonnet-4-5',
      ) as unknown as Record<string, unknown>;

      expect(mapped.modelVersion).toBe('claude-sonnet-4-5-20250929');
      expect(mapped.usageMetadata).toEqual({
        promptTokenCount: 2000, // 200 + 1500 + 300
        cachedContentTokenCount: 1500,
        candidatesTokenCount: 90,
        totalTokenCount: 2090,
      });
    });

    it.each([true, false])(
      'accumulates message_start and message_delta usage on Anthropic SSE terminal frame (cloudEnvelope=%s)',
      async (cloudEnvelope) => {
        const upstream = await serve((_req, res) => {
          res.setHeader('Content-Type', 'text/event-stream');
          writeSse(res, {
            type: 'message_start',
            message: {
              id: 'msg_123',
              model: 'claude-opus-4-2026',
              usage: {
                input_tokens: 120,
                cache_read_input_tokens: 2400,
                cache_creation_input_tokens: 80,
                output_tokens: 1,
              },
            },
          });
          writeSse(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } });
          writeSse(res, {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 65 },
          });
          writeSse(res, { type: 'message_stop' });
          res.end();
        });

        const configured = makeModel(upstream, { provider: 'anthropic', externalModelName: 'claude-opus-4' });
        const response = await runProxyRequest(configured, true, cloudEnvelope);
        expect(response.status).toBe(200);
        const rawFrames = await readSseFrames(response);
        const bodies = rawFrames.map((frame) =>
          cloudEnvelope ? (frame.response as Record<string, unknown>) : frame,
        );
        const last = bodies[bodies.length - 1];
        expect((last.candidates as Record<string, unknown>[])[0].finishReason).toBe('STOP');
        expect(last.modelVersion).toBe('claude-opus-4-2026');
        expect(last.usageMetadata).toEqual({
          promptTokenCount: 2600, // 120 + 2400 + 80
          cachedContentTokenCount: 2400,
          candidatesTokenCount: 65,
          totalTokenCount: 2665,
        });
      },
    );

    it('attaches accumulated usageMetadata on Anthropic SSE tool_use terminal frame', async () => {
      const upstream = await serve((_req, res) => {
        res.setHeader('Content-Type', 'text/event-stream');
        writeSse(res, {
          type: 'message_start',
          message: {
            id: 'msg_tool_1',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 80, cache_read_input_tokens: 400, cache_creation_input_tokens: 20, output_tokens: 1 },
          },
        });
        writeSse(res, {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} },
        });
        writeSse(res, {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"q":"ok"}' },
        });
        writeSse(res, {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 33 },
        });
        writeSse(res, { type: 'message_stop' });
        res.end();
      });

      const configured = makeModel(upstream, { provider: 'anthropic', externalModelName: 'claude-sonnet-4-5' });
      const response = await runProxyRequest(configured, true, true);
      expect(response.status).toBe(200);
      const frames = await readSseFrames(response);
      const bodies = frames.map((f) => f.response as Record<string, unknown>);
      const toolFrame = bodies.find((b) =>
        (((b.candidates as Record<string, unknown>[])[0].content as { parts?: Record<string, unknown>[] }).parts || []).some(
          (p) => Boolean(p.functionCall),
        ),
      );
      expect(toolFrame).toBeDefined();
      expect(toolFrame!.modelVersion).toBe('claude-sonnet-4-5');
      expect(toolFrame!.usageMetadata).toEqual({
        promptTokenCount: 500,
        cachedContentTokenCount: 400,
        candidatesTokenCount: 33,
        totalTokenCount: 533,
      });
    });
  });

  describe('Google AI Studio SSE usageMetadata and modelVersion passthrough', () => {
    it.each([true, false])(
      'preserves usageMetadata and modelVersion on Google SSE chunks including trailing usage (cloudEnvelope=%s)',
      async (cloudEnvelope) => {
        const upstream = await serve((_req, res) => {
          res.setHeader('Content-Type', 'text/event-stream');
          writeSse(res, {
            candidates: [{ content: { parts: [{ text: 'Hello' }], role: 'model' }, index: 0 }],
            modelVersion: 'gemini-2.5-pro-001',
          });
          writeSse(res, {
            candidates: [{ content: { parts: [{ text: '!' }], role: 'model' }, finishReason: 'STOP', index: 0 }],
            usageMetadata: {
              promptTokenCount: 800,
              candidatesTokenCount: 40,
              cachedContentTokenCount: 500,
              thoughtsTokenCount: 120,
              totalTokenCount: 960,
            },
            modelVersion: 'gemini-2.5-pro-001',
          });
          res.end();
        });

        const configured = makeModel(upstream, { provider: 'google', externalModelName: 'gemini-2.5-pro' });
        const response = await runProxyRequest(configured, true, cloudEnvelope);
        expect(response.status).toBe(200);
        const rawFrames = await readSseFrames(response);
        const bodies = rawFrames.map((frame) =>
          cloudEnvelope ? (frame.response as Record<string, unknown>) : frame,
        );
        const last = bodies[bodies.length - 1];
        expect((last.candidates as Record<string, unknown>[])[0].finishReason).toBe('STOP');
        expect(last.modelVersion).toBe('gemini-2.5-pro-001');
        expect(last.usageMetadata).toEqual({
          promptTokenCount: 800,
          candidatesTokenCount: 40,
          cachedContentTokenCount: 500,
          thoughtsTokenCount: 120,
          totalTokenCount: 960,
        });
      },
    );

    it('holds Google SSE terminal candidate when usageMetadata arrives in a trailing usage-only chunk', async () => {
      const upstream = await serve((_req, res) => {
        res.setHeader('Content-Type', 'text/event-stream');
        writeSse(res, {
          candidates: [{ content: { parts: [{ text: 'Done' }], role: 'model' }, finishReason: 'STOP', index: 0 }],
        });
        writeSse(res, {
          usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 25, totalTokenCount: 175 },
          modelVersion: 'gemini-2.5-flash',
        });
        res.end();
      });

      const configured = makeModel(upstream, { provider: 'google', externalModelName: 'gemini-2.5-flash' });
      const response = await runProxyRequest(configured, true, true);
      expect(response.status).toBe(200);
      const frames = await readSseFrames(response);
      expect(frames).toHaveLength(1);
      const body = frames[0].response as Record<string, unknown>;
      expect((body.candidates as Record<string, unknown>[])[0].finishReason).toBe('STOP');
      expect(body.modelVersion).toBe('gemini-2.5-flash');
      expect(body.usageMetadata).toEqual({
        promptTokenCount: 150,
        candidatesTokenCount: 25,
        totalTokenCount: 175,
      });
    });

    it('extractOpenAIUsageMetadata maps OmniRoute top-level cached_tokens/reasoning_tokens while preferring nested details', () => {
      expect(
        extractOpenAIUsageMetadata({
          prompt_tokens: 1000,
          completion_tokens: 300,
          total_tokens: 1300,
          cached_tokens: 750,
          reasoning_tokens: 120,
        }),
      ).toEqual({
        promptTokenCount: 1000,
        candidatesTokenCount: 180,
        totalTokenCount: 1300,
        cachedContentTokenCount: 750,
        thoughtsTokenCount: 120,
      });

      expect(
        extractOpenAIUsageMetadata({
          prompt_tokens: 1000,
          completion_tokens: 300,
          total_tokens: 1300,
          cached_tokens: 10,
          reasoning_tokens: 10,
          prompt_tokens_details: { cached_tokens: 600 },
          completion_tokens_details: { reasoning_tokens: 200 },
        }),
      ).toEqual({
        promptTokenCount: 1000,
        candidatesTokenCount: 100,
        totalTokenCount: 1300,
        cachedContentTokenCount: 600,
        thoughtsTokenCount: 200,
      });
    });

    it('uses 300s default attempt timeout for active thinking models while respecting explicit overrides', () => {
      const deepseekModel: CustomModel = {
        name: 'models/omniroute-o2a-deepseek-v4.1-flash-free',
        displayName: 'DeepSeek V4.1 Flash',
        description: '',
        provider: 'custom',
        apiFormat: 'openai',
        apiKey: 'secret-test-token',
        externalModelName: 'o2a/deepseek-v4.1-flash-free',
        apiUrl: 'http://127.0.0.1:20130/v1',
        reasoningEffort: 'max',
      };
      const plainModel: CustomModel = {
        name: 'models/plain-fast-model',
        displayName: 'Plain Fast Model',
        description: '',
        provider: 'custom',
        apiFormat: 'openai',
        apiKey: 'secret-test-token',
        externalModelName: 'plain-fast-model',
        apiUrl: 'http://127.0.0.1:8080/v1',
      };

      expect(isThinkingRequestModel(deepseekModel)).toBe(true);
      expect(resolveAttemptTimeoutMs(deepseekModel, true)).toBe(300_000);
      expect(isThinkingRequestModel(plainModel)).toBe(false);
      expect(isThinkingRequestModel({ ...plainModel, reasoningEffort: '' })).toBe(false);
      expect(isThinkingRequestModel({ ...plainModel, reasoningEffort: ' none ' })).toBe(false);
      expect(resolveAttemptTimeoutMs(plainModel, false)).toBe(120_000);
      expect(resolveAttemptTimeoutMs({ ...deepseekModel, timeout: 45_000 }, true)).toBe(45_000);

      expect(extractOpenAIUsageMetadata({ prompt_tokens: 100, reasoning_tokens: 40 })).toEqual({
        promptTokenCount: 100,
        candidatesTokenCount: 0,
        totalTokenCount: 140,
        thoughtsTokenCount: 40,
      });
    });
  });

  describe('OpenAI prompt_cache_key affinity and 400/422 compatibility fallback', () => {
    const UUID_V5_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    async function runBodyRequest(
      configured: CustomModel,
      body: GeminiBody,
      stream = true,
      kind: 'request' | 'generation-test' = 'request',
      allModels: CustomModel[] = [configured],
    ): Promise<Response> {
      const url = await serve((_req, res) => {
        void runCustomModelRequest(res, configured, body, stream, allModels, true, kind);
      });
      return fetch(url);
    }

    it('applies prompt_cache_key only for OpenAI format without overriding extraBody.prompt_cache_key', () => {
      const base = makeModel('http://127.0.0.1:9999');
      const key = '11111111-2222-5333-8444-555555555555';

      expect(applyRequestOptions({}, base, 'openai', true, undefined, { promptCacheKey: key })).toMatchObject({
        prompt_cache_key: key,
      });
      expect(applyRequestOptions({}, base, 'openai', false, undefined, { promptCacheKey: key })).toMatchObject({
        prompt_cache_key: key,
      });
      expect(applyRequestOptions({}, base, 'anthropic', true, undefined, { promptCacheKey: key })).not.toHaveProperty(
        'prompt_cache_key',
      );
      expect(applyRequestOptions({}, base, 'google', true, undefined, { promptCacheKey: key })).not.toHaveProperty(
        'prompt_cache_key',
      );

      const stripped = applyRequestOptions({ prompt_cache_key: 'stale' }, base, 'openai', true, undefined, {
        promptCacheKey: undefined,
      });
      expect(stripped).not.toHaveProperty('prompt_cache_key');

      const customExtra = makeModel('http://127.0.0.1:9999', {
        extraBody: { prompt_cache_key: 'explicit-user-key' },
      });
      expect(applyRequestOptions({}, customExtra, 'openai', true, undefined, { promptCacheKey: key })).toMatchObject({
        prompt_cache_key: 'explicit-user-key',
      });
      expect(
        applyRequestOptions({}, customExtra, 'openai', true, undefined, { promptCacheKey: undefined }),
      ).toMatchObject({ prompt_cache_key: 'explicit-user-key' });
    });

    it('sends a deterministic 36-char RFC 4122 v5 UUID prompt_cache_key across turns without leaking raw IDs or extra headers', async () => {
      const captured: { payload: Record<string, unknown>; headers: http.IncomingHttpHeaders }[] = [];
      const upstream = await serve(async (req, res) => {
        captured.push({ payload: await readJsonBody(req), headers: req.headers });
        res.setHeader('Content-Type', 'text/event-stream');
        writeSse(res, { id: 'ok', model: 'gpt-6.2-sol', choices: [{ delta: { content: 'OK' } }] });
        writeSse(res, { id: 'ok', model: 'gpt-6.2-sol', choices: [{ delta: {}, finish_reason: 'stop' }] });
        writeSse(res, '[DONE]');
        res.end();
      });

      const modelA = makeModel(upstream, { externalModelName: 'gpt-6.2-sol', maxRetries: 0 });
      const modelB = makeModel(upstream, { externalModelName: 'gpt-6.2-other', maxRetries: 0 });

      const bodies: [CustomModel, GeminiBody][] = [
        [
          modelA,
          {
            labels: { cascade_id: 'secret-cascade-id-123' },
            contents: [{ role: 'user', parts: [{ text: 'turn 1' }] }],
          },
        ],
        [
          modelA,
          {
            labels: { cascade_id: 'secret-cascade-id-123' },
            contents: [
              { role: 'user', parts: [{ text: 'turn 1' }] },
              { role: 'model', parts: [{ text: 'reply 1' }] },
              { role: 'user', parts: [{ text: 'turn 2' }] },
            ],
          },
        ],
        [
          modelA,
          {
            labels: { cascade_id: 'secret-cascade-id-999' },
            contents: [{ role: 'user', parts: [{ text: 'turn 1' }] }],
          },
        ],
        [
          modelB,
          {
            labels: { cascade_id: 'secret-cascade-id-123' },
            contents: [{ role: 'user', parts: [{ text: 'turn 1' }] }],
          },
        ],
        [
          modelA,
          {
            conversationId: 'conv-alpha',
            contents: [{ role: 'user', parts: [{ text: 'turn 1' }] }],
          },
        ],
        [
          modelA,
          {
            sessionId: 'sess-beta',
            contents: [{ role: 'user', parts: [{ text: 'turn 1' }] }],
          },
        ],
      ];

      for (const [configured, body] of bodies) {
        const res = await runBodyRequest(configured, body, true);
        expect(res.status).toBe(200);
      }

      const keys = captured.map((entry) => entry.payload.prompt_cache_key);
      for (const key of keys) {
        expect(typeof key).toBe('string');
        expect(key).toMatch(UUID_V5_PATTERN);
        expect(String(key)).not.toContain('secret-cascade-id');
      }
      expect(keys[0]).toBe(keys[1]);
      expect(keys[2]).not.toBe(keys[0]);
      expect(keys[3]).not.toBe(keys[0]);
      expect(keys[4]).not.toBe(keys[0]);
      expect(keys[5]).not.toBe(keys[4]);
      expect(captured[0].headers['session-id']).toBeUndefined();
      expect(captured[0].headers['x-codex-window-id']).toBeUndefined();
      expect(captured[0].headers['x-opencode-session']).toBeUndefined();
      expect(captured[0].headers['x-antigravity-conversation-id']).toBeUndefined();
    });

    it('falls back to a stable first-user fingerprint across systemInstruction drift, isolates distinct conversations, and skips generation-test', async () => {
      const captured: Record<string, unknown>[] = [];
      const upstream = await serve(async (req, res) => {
        captured.push(await readJsonBody(req));
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'ok',
            model: 'gpt-6.2-sol',
            choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          }),
        );
      });

      const configured = makeModel(upstream, { externalModelName: 'gpt-6.2-sol', maxRetries: 0 });

      expect(
        (
          await runBodyRequest(
            configured,
            {
              systemInstruction: { parts: [{ text: 'system prompt v1' }] },
              contents: [{ role: 'user', parts: [{ text: 'fix the cache bug in proxy' }] }],
            },
            false,
          )
        ).status,
      ).toBe(200);

      expect(
        (
          await runBodyRequest(
            configured,
            {
              systemInstruction: { parts: [{ text: 'system prompt v2 (1 byte changed)' }] },
              contents: [
                { role: 'user', parts: [{ text: 'fix the cache bug in proxy' }] },
                { role: 'model', parts: [{ text: 'checking logs' }] },
                { role: 'user', parts: [{ text: 'check sqlite too' }] },
              ],
            },
            false,
          )
        ).status,
      ).toBe(200);

      expect(
        (
          await runBodyRequest(
            configured,
            {
              systemInstruction: { parts: [{ text: 'system prompt v2 (1 byte changed)' }] },
              contents: [{ role: 'user', parts: [{ text: 'subagent task: inspect diagnostics' }] }],
            },
            false,
          )
        ).status,
      ).toBe(200);

      expect(
        (
          await runBodyRequest(
            configured,
            {
              contents: [{ role: 'user', parts: [{ text: 'fix the cache bug in proxy' }] }],
            },
            false,
            'generation-test',
          )
        ).status,
      ).toBe(200);

      expect(
        (
          await runBodyRequest(
            configured,
            {
              contents: [],
            },
            false,
          )
        ).status,
      ).toBe(200);

      expect(captured[0].prompt_cache_key).toMatch(UUID_V5_PATTERN);
      expect(String(captured[0].prompt_cache_key)).not.toContain('fix the cache bug');
      expect(captured[1].prompt_cache_key).toBe(captured[0].prompt_cache_key);
      expect(captured[2].prompt_cache_key).toMatch(UUID_V5_PATTERN);
      expect(captured[2].prompt_cache_key).not.toBe(captured[0].prompt_cache_key);
      expect(captured[3]).not.toHaveProperty('prompt_cache_key');
      expect(captured[4]).not.toHaveProperty('prompt_cache_key');
    });

    it.each([400, 422])(
      'retries once without prompt_cache_key on HTTP %i while preserving stream_options and caching opt-out per (apiUrl, externalModelName)',
      async (rejectStatus) => {
        const receivedPayloads: Record<string, unknown>[] = [];
        const upstream = await serve(async (req, res) => {
          const payload = await readJsonBody(req);
          receivedPayloads.push(payload);
          if (payload.prompt_cache_key !== undefined) {
            res.writeHead(rejectStatus, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Unknown parameter: prompt_cache_key' } }));
            return;
          }
          res.setHeader('Content-Type', 'text/event-stream');
          writeSse(res, { id: 'ok', model: 'strict-model', choices: [{ delta: { content: 'Hello' } }] });
          writeSse(res, { id: 'ok', model: 'strict-model', choices: [{ delta: {}, finish_reason: 'stop' }] });
          writeSse(res, '[DONE]');
          res.end();
        });

        const configured = makeModel(upstream, { externalModelName: 'strict-model', maxRetries: 0 });

        const first = await runProxyRequest(configured, true, true);
        expect(first.status).toBe(200);
        expect(receivedPayloads).toHaveLength(2);
        expect(receivedPayloads[0].prompt_cache_key).toMatch(UUID_V5_PATTERN);
        expect(receivedPayloads[0].stream_options).toEqual({ include_usage: true });
        expect(receivedPayloads[1]).not.toHaveProperty('prompt_cache_key');
        expect(receivedPayloads[1].stream_options).toEqual({ include_usage: true });

        const second = await runProxyRequest(configured, true, true);
        expect(second.status).toBe(200);
        expect(receivedPayloads).toHaveLength(3);
        expect(receivedPayloads[2]).not.toHaveProperty('prompt_cache_key');
        expect(receivedPayloads[2].stream_options).toEqual({ include_usage: true });

        const otherModel = makeModel(upstream, { externalModelName: 'other-strict-model', maxRetries: 0 });
        const third = await runProxyRequest(otherModel, true, true);
        expect(third.status).toBe(200);
        expect(receivedPayloads).toHaveLength(5);
        expect(receivedPayloads[3].prompt_cache_key).toMatch(UUID_V5_PATTERN);
        expect(receivedPayloads[4]).not.toHaveProperty('prompt_cache_key');
      },
    );

    it('strips prompt_cache_key and stream_options sequentially when upstream rejects one field at a time and caches both opt-outs', async () => {
      const receivedPayloads: Record<string, unknown>[] = [];
      const upstream = await serve(async (req, res) => {
        const payload = await readJsonBody(req);
        receivedPayloads.push(payload);
        if (payload.prompt_cache_key !== undefined) {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              detail: [{ loc: ['body', 'prompt_cache_key'], msg: 'Extra inputs are not permitted' }],
            }),
          );
          return;
        }
        if (payload.stream_options !== undefined) {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              detail: [{ loc: ['body', 'stream_options'], msg: 'Extra inputs are not permitted' }],
            }),
          );
          return;
        }
        res.setHeader('Content-Type', 'text/event-stream');
        writeSse(res, { id: 'ok', model: 'pydantic-strict', choices: [{ delta: { content: 'OK' } }] });
        writeSse(res, { id: 'ok', model: 'pydantic-strict', choices: [{ delta: {}, finish_reason: 'stop' }] });
        writeSse(res, '[DONE]');
        res.end();
      });

      const configured = makeModel(upstream, { externalModelName: 'pydantic-strict', maxRetries: 0 });
      expect((await runProxyRequest(configured, true, true)).status).toBe(200);
      expect(receivedPayloads).toHaveLength(3);
      expect(receivedPayloads[0].prompt_cache_key).toMatch(UUID_V5_PATTERN);
      expect(receivedPayloads[0].stream_options).toEqual({ include_usage: true });
      expect(receivedPayloads[1]).not.toHaveProperty('prompt_cache_key');
      expect(receivedPayloads[1].stream_options).toEqual({ include_usage: true });
      expect(receivedPayloads[2]).not.toHaveProperty('prompt_cache_key');
      expect(receivedPayloads[2]).not.toHaveProperty('stream_options');

      // Second request skips both rejected fields immediately in one call.
      expect((await runProxyRequest(configured, true, true)).status).toBe(200);
      expect(receivedPayloads).toHaveLength(4);
      expect(receivedPayloads[3]).not.toHaveProperty('prompt_cache_key');
      expect(receivedPayloads[3]).not.toHaveProperty('stream_options');
    });

    it('retries non-stream unknown-parameter prompt_cache_key errors without retrying context overflow', async () => {
      const payloads: Record<string, unknown>[] = [];
      const strictNonStreamUpstream = await serve(async (req, res) => {
        const payload = await readJsonBody(req);
        payloads.push(payload);
        if (payload.prompt_cache_key !== undefined) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unrecognized request argument supplied: prompt_cache_key' } }));
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'ok',
            model: 'non-stream-strict',
            choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          }),
        );
      });

      const strictModel = makeModel(strictNonStreamUpstream, {
        externalModelName: 'non-stream-strict',
        maxRetries: 0,
      });
      expect((await runProxyRequest(strictModel, false, true)).status).toBe(200);
      expect(payloads).toHaveLength(2);
      expect(payloads[0].prompt_cache_key).toMatch(UUID_V5_PATTERN);
      expect(payloads[1]).not.toHaveProperty('prompt_cache_key');

      expect((await runProxyRequest(strictModel, false, true)).status).toBe(200);
      expect(payloads).toHaveLength(3);
      expect(payloads[2]).not.toHaveProperty('prompt_cache_key');

      let overflowCalls = 0;
      const overflowUpstream = await serve(async (req, res) => {
        await readJsonBody(req);
        overflowCalls += 1;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { code: 'context_length_exceeded', message: 'maximum context length exceeded' },
          }),
        );
      });
      const overflowModel = makeModel(overflowUpstream, { externalModelName: 'overflow-model', maxRetries: 0 });
      expect((await runProxyRequest(overflowModel, false, true)).status).toBe(400);
      expect((await runProxyRequest(overflowModel, true, true)).status).toBe(400);
      expect(overflowCalls).toBe(2);
    });

    it('uses labels.cascade_id as conversation identity fallback for gateway and opencode headers while preserving precedence', async () => {
      const gatewayHeaders: (string | string[] | undefined)[] = [];
      const gatewayUpstream = await serve(async (req, res) => {
        gatewayHeaders.push(req.headers['x-antigravity-conversation-id']);
        await readJsonBody(req);
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          }),
        );
      });
      const gatewayModel = makeModel(`${gatewayUpstream}/v1beta`, {
        provider: 'google',
        apiFormat: 'google',
        gateway: true,
        maxRetries: 0,
      });

      expect(
        (
          await runBodyRequest(
            gatewayModel,
            {
              labels: { cascade_id: 'cascade-gw-1' },
              contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
            },
            false,
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await runBodyRequest(
            gatewayModel,
            {
              conversationId: 'conv-explicit-1',
              labels: { cascade_id: 'cascade-gw-1' },
              contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
            },
            false,
          )
        ).status,
      ).toBe(200);

      expect(gatewayHeaders[0]).toBe(createHash('sha256').update('cascade-gw-1').digest('hex'));
      expect(gatewayHeaders[1]).toBe(createHash('sha256').update('conv-explicit-1').digest('hex'));

      const opencodeHeaders: (string | string[] | undefined)[] = [];
      const opencodeUpstream = await serve(async (req, res) => {
        opencodeHeaders.push(req.headers['x-opencode-session']);
        await readJsonBody(req);
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'ok',
            model: 'free-model',
            choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          }),
        );
      });
      const opencodeModel = makeModel(opencodeUpstream, {
        provider: 'opencode',
        apiFormat: 'openai',
        apiKey: '',
        externalModelName: 'free-model',
        maxRetries: 0,
      });

      expect(
        (
          await runBodyRequest(
            opencodeModel,
            {
              labels: { cascade_id: 'cascade-oc-1' },
              contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
            },
            false,
          )
        ).status,
      ).toBe(200);
      expect(opencodeHeaders[0]).toBe(createHash('sha256').update('cascade-oc-1').digest('hex'));
    });

    it('handles unnamed unknown-parameter errors, non-stream generic/empty 400, extraBody rejections, and fallback isolation', async () => {
      // Branch 4: non-stream unnamed unknown-parameter error (no mention of prompt_cache_key) -> retries once & caches opt-out.
      const genericUnknownPayloads: Record<string, unknown>[] = [];
      const genericUnknownUpstream = await serve(async (req, res) => {
        const payload = await readJsonBody(req);
        genericUnknownPayloads.push(payload);
        if (payload.prompt_cache_key !== undefined) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Additional properties are not allowed' } }));
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'ok',
            model: 'unnamed-strict',
            choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          }),
        );
      });
      const unnamedModel = makeModel(genericUnknownUpstream, { externalModelName: 'unnamed-strict', maxRetries: 0 });
      expect((await runProxyRequest(unnamedModel, false, true)).status).toBe(200);
      expect(genericUnknownPayloads).toHaveLength(2);
      expect(genericUnknownPayloads[0].prompt_cache_key).toMatch(UUID_V5_PATTERN);
      expect(genericUnknownPayloads[1]).not.toHaveProperty('prompt_cache_key');
      expect((await runProxyRequest(unnamedModel, false, true)).status).toBe(200);
      expect(genericUnknownPayloads).toHaveLength(3);
      expect(genericUnknownPayloads[2]).not.toHaveProperty('prompt_cache_key');

      // Non-stream generic 400 ('Invalid prompt') and empty 400 body must never retry (attempts === 1 each).
      let genericCalls = 0;
      const generic400Upstream = await serve(async (req, res) => {
        await readJsonBody(req);
        genericCalls += 1;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        if (genericCalls === 1) res.end(JSON.stringify({ error: { message: 'Invalid prompt' } }));
        else res.end();
      });
      const generic400Model = makeModel(generic400Upstream, { externalModelName: 'generic-400', maxRetries: 0 });
      expect((await runProxyRequest(generic400Model, false, true)).status).toBe(400);
      expect((await runProxyRequest(generic400Model, false, true)).status).toBe(400);
      expect(genericCalls).toBe(2);

      // User extraBody.stream_options rejected by upstream must not trigger spurious prompt_cache_key retry.
      let extraStreamCalls = 0;
      const extraStreamUpstream = await serve(async (req, res) => {
        await readJsonBody(req);
        extraStreamCalls += 1;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }));
      });
      const extraStreamModel = makeModel(extraStreamUpstream, {
        externalModelName: 'extra-stream-model',
        extraBody: { stream_options: { include_usage: true } },
        maxRetries: 0,
      });
      expect((await runProxyRequest(extraStreamModel, true, true)).status).toBe(400);
      expect(extraStreamCalls).toBe(1);

      // User extraBody.prompt_cache_key rejected by upstream must not trigger spurious stream_options retry.
      let extraKeyCalls = 0;
      const extraKeyUpstream = await serve(async (req, res) => {
        await readJsonBody(req);
        extraKeyCalls += 1;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unknown parameter: prompt_cache_key' } }));
      });
      const extraKeyModel = makeModel(extraKeyUpstream, {
        externalModelName: 'extra-key-model',
        extraBody: { prompt_cache_key: 'user-explicit' },
        maxRetries: 0,
      });
      expect((await runProxyRequest(extraKeyModel, true, true)).status).toBe(400);
      expect(extraKeyCalls).toBe(1);

      // Fallback model in chain gets its own prompt_cache_key and fresh retry flags.
      const fallbackPayloads: { path?: string; payload: Record<string, unknown> }[] = [];
      const fallbackUpstream = await serve(async (req, res) => {
        const payload = await readJsonBody(req);
        fallbackPayloads.push({ path: req.url, payload });
        if (req.url?.startsWith('/primary')) {
          if (payload.prompt_cache_key !== undefined) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Unknown parameter: prompt_cache_key' } }));
            return;
          }
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Service unavailable' } }));
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'ok',
            model: 'fallback-model',
            choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          }),
        );
      });
      const fallbackModel = makeModel(`${fallbackUpstream}/fallback`, {
        externalModelName: 'fallback-model',
        maxRetries: 0,
      });
      const primaryModel = makeModel(`${fallbackUpstream}/primary`, {
        externalModelName: 'primary-model',
        fallbackModels: [fallbackModel.name],
        maxRetries: 0,
      });
      const fbRes = await runBodyRequest(
        primaryModel,
        {
          labels: { cascade_id: 'shared-cascade-fb' },
          contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        },
        false,
        'request',
        [primaryModel, fallbackModel],
      );
      expect(fbRes.status).toBe(200);
      expect(fallbackPayloads).toHaveLength(3);
      expect(fallbackPayloads[0].payload.prompt_cache_key).toMatch(UUID_V5_PATTERN);
      expect(fallbackPayloads[1].payload).not.toHaveProperty('prompt_cache_key');
      expect(fallbackPayloads[2].payload.prompt_cache_key).toMatch(UUID_V5_PATTERN);
      expect(fallbackPayloads[2].payload.prompt_cache_key).not.toBe(fallbackPayloads[0].payload.prompt_cache_key);
    });

    it('derives bounded, safe prompt_cache_key across empty parts, large media, circular parts, apiUrl isolation, and blank ID precedence', () => {
      const apiA = 'http://127.0.0.1:57756/v1';
      const apiB = 'http://127.0.0.1:20130/v1';

      // Empty / whitespace / non-object parts must return undefined rather than colliding on a fixed UUID.
      expect(deriveOpenAIPromptCacheKey({ contents: [{ role: 'user', parts: [{ text: '' }] }] }, apiA, 'm')).toBeUndefined();
      expect(
        deriveOpenAIPromptCacheKey({ contents: [{ role: 'user', parts: [{ text: '   \n\t ' }] }] }, apiA, 'm'),
      ).toBeUndefined();
      expect(deriveOpenAIPromptCacheKey({ contents: [{ role: 'user', parts: [{}] }] }, apiA, 'm')).toBeUndefined();
      expect(
        deriveOpenAIPromptCacheKey(
          { contents: [{ role: 'user', parts: [{ inlineData: {} }, { fileData: {} }] }] },
          apiA,
          'm',
        ),
      ).toBeUndefined();

      // Skips empty initial user turn to hash the first real user prompt.
      const realKey = deriveOpenAIPromptCacheKey(
        { contents: [{ role: 'user', parts: [{ text: 'real prompt' }] }] },
        apiA,
        'm',
      );
      const skippedEmptyKey = deriveOpenAIPromptCacheKey(
        {
          contents: [
            { role: 'user', parts: [{ text: '' }] },
            { role: 'user', parts: [{ text: 'real prompt' }] },
          ],
        },
        apiA,
        'm',
      );
      expect(realKey).toMatch(UUID_V5_PATTERN);
      expect(skippedEmptyKey).toBe(realKey);

      // apiUrl isolation & explicit identity precedence with blank-string fallback.
      expect(
        deriveOpenAIPromptCacheKey({ labels: { cascade_id: 'id-1' } }, apiA, 'm'),
      ).not.toBe(deriveOpenAIPromptCacheKey({ labels: { cascade_id: 'id-1' } }, apiB, 'm'));

      const fromCascade = deriveOpenAIPromptCacheKey(
        { labels: { cascade_id: 'c1' }, conversationId: 'conv1', sessionId: 's1' },
        apiA,
        'm',
      );
      const onlyCascade = deriveOpenAIPromptCacheKey({ labels: { cascade_id: 'c1' } }, apiA, 'm');
      expect(fromCascade).toBe(onlyCascade);

      const blankCascadeFallsToSession = deriveOpenAIPromptCacheKey(
        { labels: { cascade_id: '   ' }, conversationId: '  ', sessionId: 's1' },
        apiA,
        'm',
      );
      const onlySession = deriveOpenAIPromptCacheKey({ sessionId: 's1' }, apiA, 'm');
      expect(blankCascadeFallsToSession).toBe(onlySession);

      // Large media (inlineData / data: fileUri), circular custom parts, and huge empty-part arrays remain bounded and safe.
      const largeInlineA = deriveOpenAIPromptCacheKey(
        {
          contents: [
            {
              role: 'user',
              parts: [{ inlineData: { mimeType: 'image/png', data: 'A'.repeat(2 * 1024 * 1024) } }],
            },
          ],
        },
        apiA,
        'm',
      );
      const largeInlineB = deriveOpenAIPromptCacheKey(
        {
          contents: [
            {
              role: 'user',
              parts: [{ inlineData: { mimeType: 'image/png', data: 'A'.repeat(2 * 1024 * 1024 + 1) } }],
            },
          ],
        },
        apiA,
        'm',
      );
      expect(largeInlineA).toMatch(UUID_V5_PATTERN);
      expect(largeInlineB).toMatch(UUID_V5_PATTERN);
      expect(largeInlineA).not.toBe(largeInlineB);

      const largeFileDataKey = deriveOpenAIPromptCacheKey(
        {
          contents: [
            {
              role: 'user',
              parts: [{ fileData: { mimeType: 'application/pdf', fileUri: `data:application/pdf;base64,${'B'.repeat(2 * 1024 * 1024)}` } }],
            },
          ],
        },
        apiA,
        'm',
      );
      expect(largeFileDataKey).toMatch(UUID_V5_PATTERN);

      const circularPart: Record<string, unknown> = { customTag: 'cycle-safe' };
      circularPart.self = circularPart;
      const circularKey = deriveOpenAIPromptCacheKey(
        { contents: [{ role: 'user', parts: [circularPart] }] },
        apiA,
        'm',
      );
      expect(circularKey).toMatch(UUID_V5_PATTERN);

      const manyEmptyParts = Array.from({ length: 10_000 }, () => ({}));
      expect(
        deriveOpenAIPromptCacheKey({ contents: [{ role: 'user', parts: manyEmptyParts }] }, apiA, 'm'),
      ).toBeUndefined();
    });

    it('uses labels.cascade_id fallback when sessionId and conversationId are blank for gateway and opencode', async () => {
      const gatewayHeaders: (string | string[] | undefined)[] = [];
      const gatewayUpstream = await serve(async (req, res) => {
        gatewayHeaders.push(req.headers['x-antigravity-conversation-id']);
        await readJsonBody(req);
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          }),
        );
      });
      const gatewayModel = makeModel(`${gatewayUpstream}/v1beta`, {
        provider: 'google',
        apiFormat: 'google',
        gateway: true,
        maxRetries: 0,
      });

      expect(
        (
          await runBodyRequest(
            gatewayModel,
            {
              conversationId: '   ',
              sessionId: '   ',
              labels: { cascade_id: 'cascade-blank-fallback' },
              contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
            },
            false,
          )
        ).status,
      ).toBe(200);
      expect(gatewayHeaders[0]).toBe(createHash('sha256').update('cascade-blank-fallback').digest('hex'));
    });
  });
});
