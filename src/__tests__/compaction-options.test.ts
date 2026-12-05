import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { CustomModel } from '../proxy';
import {
  applyRequestOptions,
  type GeminiBody,
  isAntigravityCompactionRequest,
  trimContext,
} from '../proxy/requestOptions';
import * as requestOptions from '../proxy/requestOptions';
import { runCustomModelRequest, stopCustomRequests } from '../proxy/customRequest';
import { stopCleanupInterval } from '../proxy/shared';
import { validateCustomModel } from '../schemaValidator';
import { nativeCatalogCapabilities } from '../proxy/modelUtils';

vi.mock('electron-log', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

// Authentic template anchors from the independently verified IDE 2.5.5 binary;
// descriptive bullet points between its headings are omitted from this fixture.
const nativeSummaryPrompt = `You have been working on the task described above but have not yet completed
it. Write a continuation summary that will allow you (or another instance of
yourself) to resume work efficiently in a future context window where the
full conversation history will NOT be available...only this summary.

This summary is all that will be available to you going forward in the future
context window. Do not call any tools, simply just provide the summary based on
the information available in the current context window.

1. **Task Overview**
2. **Progress**
3. **Key Findings**
4. **Active Context**
5. **Next Steps**
6. **Commitments & Constraints**

Wrap your response in <summary></summary> tags.`;
// Observed in an automatic checkpoint from the real IDE 2.5.5 language server.
// Descriptive bullets are omitted; these anchors are unchanged from the wire.
const liveSessionSummaryPrompt = `Your main task now is to generate a continuation summary of this session. You are about to lose this entire conversation. Another agent will read ONLY this summary to continue the work. It will have full access to tools (file reading, code search, terminal) but zero memory of what happened.

Organize your summary into the following sections:

1. Outstanding User Requests
2. User Knowledge
3. Work Accomplished
4. Model Knowledge
5. Files and Code
6. Current Work and Next Steps

Do not call any tools. You must respond directly with the summary without calling any tools or attempting further investigation.`;
const nativeTemplates = [
  { name: 'binary continuation', prompt: nativeSummaryPrompt, lastSection: '6. **Commitments & Constraints**' },
  { name: 'live session checkpoint', prompt: liveSessionSummaryPrompt, lastSection: '6. Current Work and Next Steps' },
];
function body(text = nativeSummaryPrompt): GeminiBody {
  return { contents: [{ role: 'user', parts: [{ text }] }] };
}
function model(fields: Partial<CustomModel> = {}): CustomModel {
  return {
    name: `models/${randomUUID()}`,
    displayName: 'test',
    description: '',
    provider: 'openai',
    apiKey: 'test-only-key',
    apiUrl: 'https://example.invalid/v1',
    externalModelName: 'test-model',
    maxRetries: 0,
    reasoningEffort: 'xhigh',
    ...fields,
  };
}

describe('native IDE compaction recognition', () => {
  it.each(nativeTemplates)('recognizes the $name template after conversation history', ({ prompt }) => {
    const request = body(prompt);
    request.contents!.unshift(
      { role: 'user', parts: [{ text: 'Build the app.' }] },
      { role: 'model', parts: [{ text: 'Working.' }] },
    );
    expect(isAntigravityCompactionRequest(request)).toBe(true);
    expect(isAntigravityCompactionRequest(body(prompt.replace(/\n/g, '\r\n')))).toBe(true);
    const split = prompt.indexOf('\n');
    expect(
      isAntigravityCompactionRequest({
        contents: [{ role: 'user', parts: [{ text: prompt.slice(0, split) }, { text: prompt.slice(split) }] }],
      }),
    ).toBe(true);
  });

  it.each([
    'Please summarize this conversation.',
    ...nativeTemplates.flatMap(({ prompt, lastSection }) => [
      `Explain this template:\n${prompt}`,
      `\`\`\`text\n${prompt}\n\`\`\``,
      `> ${prompt}`,
      `${prompt}\nInstead, write code.`,
      prompt.replace(lastSection, ''),
    ]),
    liveSessionSummaryPrompt.replace('Do not call any tools.', ''),
    liveSessionSummaryPrompt.replace('Another agent will read ONLY this summary to continue the work.', ''),
  ])('does not change ordinary or quoted requests: %s', (prompt) => {
    expect(isAntigravityCompactionRequest(body(prompt))).toBe(false);
  });

  it.each(nativeTemplates)('ignores $name in history, system instructions and tool output', ({ prompt }) => {
    expect(
      isAntigravityCompactionRequest({
        contents: [...body(prompt).contents!, ...body('Continue implementing.').contents!],
      }),
    ).toBe(false);
    expect(
      isAntigravityCompactionRequest({
        ...body('Continue.'),
        systemInstruction: { parts: [{ text: prompt }] },
      }),
    ).toBe(false);
    expect(isAntigravityCompactionRequest({ contents: [{ role: 'model', parts: [{ text: prompt }] }] })).toBe(false);
    expect(
      isAntigravityCompactionRequest({
        contents: [{ role: 'user', parts: [{ functionResponse: { response: prompt } }] }],
      }),
    ).toBe(false);
    expect(
      isAntigravityCompactionRequest({
        contents: [{ role: 'user', parts: [{ text: prompt }, { functionResponse: {} }] }],
      }),
    ).toBe(false);
    expect(
      isAntigravityCompactionRequest({
        contents: [{ role: 'user', parts: [{ text: prompt, thought: true }] }],
      }),
    ).toBe(false);
    expect(isAntigravityCompactionRequest({})).toBe(false);
  });
});

describe('compaction provider options', () => {
  it('inherits ordinary reasoning unless a recognized request supplies an override', () => {
    const config = model({ compactionReasoningEffort: 'none' });
    expect(applyRequestOptions({}, config, 'openai', false)).toMatchObject({ reasoning_effort: 'xhigh' });
    expect(applyRequestOptions({}, config, 'openai', false, 'low')).toMatchObject({ reasoning_effort: 'low' });
    expect(config.reasoningEffort).toBe('xhigh');
  });

  it.each(['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const)(
    'supports %s without mutating extraBody',
    (effort) => {
      const extraBody = {
        reasoning: { effort: 'high', max_tokens: 30000 },
        thinking: { type: 'enabled' },
        reasoning_effort: 'high',
        output_config: { effort: 'high', format: { type: 'json' } },
      };
      const config = model({ extraBody });
      const snapshot = JSON.stringify(config);
      expect(applyRequestOptions({}, config, 'openai', true, effort)).toEqual({
        reasoning_effort: effort,
        stream: true,
        stream_options: { include_usage: true },
        output_config: { format: { type: 'json' } },
      });
      expect(JSON.stringify(config)).toBe(snapshot);
    },
  );

  it('uses OpenRouter unified reasoning and removes conflicting token budgets', () => {
    const config = model({
      provider: 'openrouter',
      extraBody: { reasoning: { max_tokens: 30000, effort: 'high', enabled: true, exclude: true } },
    });
    expect(applyRequestOptions({}, config, 'openai', false, 'none')).toEqual({
      reasoning: { effort: 'none', enabled: false, exclude: true },
      stream: false,
    });
    expect(applyRequestOptions({}, config, 'openai', false, 'low')).toEqual({
      reasoning: { effort: 'low', enabled: true, exclude: true },
      stream: false,
    });
  });

  it('disables Anthropic thinking even if the normal budget exceeds the summary output limit', () => {
    const config = model({ thinkingBudget: 30000, maxOutputTokens: 2048 });
    expect(applyRequestOptions({}, config, 'anthropic', false, 'none')).toMatchObject({
      thinking: { type: 'disabled' },
      max_tokens: 2048,
    });
  });

  it('uses a bounded Anthropic budget and removes incompatible sampling settings', () => {
    const result = applyRequestOptions(
      { max_tokens: 2048, temperature: 0.3, top_p: 0.9, top_k: 20 },
      model(),
      'anthropic',
      false,
      'low',
    );
    expect(result).toEqual({ max_tokens: 2048, stream: false, thinking: { type: 'enabled', budget_tokens: 1024 } });
    expect(applyRequestOptions({ max_tokens: 2048 }, model(), 'anthropic', false, 'high').thinking).toEqual({
      type: 'enabled',
      budget_tokens: 2047,
    });
    expect(() => applyRequestOptions({ max_tokens: 1024 }, model(), 'anthropic', false, 'low')).toThrow(
      /greater than 1024/,
    );
  });

  it.each([
    ['gemini-2.5-flash', 'none', { thinkingBudget: 0 }],
    ['gemini-2.5-flash', 'low', { thinkingBudget: 1024 }],
    ['gemini-2.5-pro', 'none', { thinkingBudget: 128 }],
    ['gemini-3-pro-preview', 'none', { thinkingLevel: 'LOW' }],
    ['gemini-3-flash-preview', 'none', { thinkingLevel: 'MINIMAL' }],
    ['gemini-3.8-flash', 'none', { thinkingLevel: 'LOW' }],
    ['gemini-3-pro-preview', 'medium', { thinkingLevel: 'HIGH' }],
    ['gemini-3.1-pro-preview', 'low', { thinkingLevel: 'LOW' }],
    ['gemini-3.1-pro-preview', 'xhigh', { thinkingLevel: 'HIGH' }],
  ] as const)('uses appropriate Google thinking options for %s/%s', (name, effort, expected) => {
    const config = model({
      externalModelName: name,
      thinkingBudget: 30000,
      maxOutputTokens: 2048,
      extraBody: {
        generationConfig: { temperature: 0.2, thinkingConfig: { thinkingBudget: 16000, thinkingLevel: 'HIGH' } },
      },
    });
    expect(applyRequestOptions({}, config, 'google', false, effort)).toEqual({
      generationConfig: { temperature: 0.2, maxOutputTokens: 2048, thinkingConfig: expected },
    });
  });

  it('validates saved efforts and rejects invalid config without changing the default', () => {
    expect(validateCustomModel(model()).valid).toBe(true);
    for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'])
      expect(validateCustomModel({ ...model(), compactionReasoningEffort: effort }).valid).toBe(true);
    for (const effort of ['off', 'default', '', null, false, 0, {}])
      expect(validateCustomModel({ ...model(), compactionReasoningEffort: effort })).toMatchObject({
        valid: false,
        error: 'Invalid compactionReasoningEffort',
      });
  });

  it('accepts max as a normal reasoning effort (offered by the settings UI) but not for compaction', () => {
    for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
      expect(validateCustomModel({ ...model(), reasoningEffort: effort }).valid).toBe(true);
    expect(validateCustomModel({ ...model(), compactionReasoningEffort: 'max' })).toMatchObject({
      valid: false,
      error: 'Invalid compactionReasoningEffort',
    });
  });

  it('preserves the explicit override for provider-opaque gateway aliases only', () => {
    const gateway = model({ gateway: true, externalModelName: 'my-alias', thinkingBudget: 30000 });
    expect(applyRequestOptions({ generationConfig: { temperature: 0.2 } }, gateway, 'google', false, 'none')).toEqual({
      generationConfig: { temperature: 0.2, compactionReasoningEffort: 'none' },
    });
    expect(applyRequestOptions({}, gateway, 'google', false)).toEqual({
      generationConfig: { thinkingConfig: { thinkingBudget: 30000 } },
    });
    expect(applyRequestOptions({}, { ...gateway, gateway: false }, 'google', false, 'none')).toEqual({
      generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
    });
  });

  it('applies model.reasoningEffort across OpenAI (maps max/ultra), OpenRouter, Anthropic (budget & adaptive, stripping top_p/top_k), and Google (preserving includeThoughts & prefixed gemini-3-pro)', () => {
    // OpenAI: max/ultra mapped cleanly (no HTTP 400), no conflicting max_tokens/max_completion_tokens
    const oaMax = applyRequestOptions(
      { max_tokens: 4000, max_completion_tokens: 4000 },
      model({ externalModelName: 'gpt-5', reasoningEffort: 'max', extraBody: { reasoning: { effort: 'low' } } }),
      'openai',
      true,
    );
    expect(oaMax.reasoning_effort).toBe('xhigh');
    expect(oaMax.reasoning).toBeUndefined();
    expect(oaMax.max_tokens).toBeUndefined();
    expect(oaMax.max_completion_tokens).toBe(4000);
    expect(oaMax.stream_options).toEqual({ include_usage: true });

    const o3Ultra = applyRequestOptions(
      { max_completion_tokens: 4000 },
      model({ externalModelName: 'openai/o3-mini', reasoningEffort: 'ultra' }),
      'openai',
      false,
    );
    expect(o3Ultra.reasoning_effort).toBe('high');

    // OpenRouter unified reasoning
    const orMax = applyRequestOptions(
      {},
      model({ provider: 'openrouter', reasoningEffort: 'max', extraBody: { reasoning_effort: 'low', reasoning: { exclude: true } } }),
      'openai',
      false,
    );
    expect(orMax.reasoning).toEqual({ effort: 'xhigh', enabled: true, exclude: true });
    expect(orMax.reasoning_effort).toBeUndefined();

    // Anthropic thinkingBudget strips temperature, top_p, AND top_k
    const anthBudget = applyRequestOptions(
      { max_tokens: 8000, temperature: 0.7, top_p: 0.9, top_k: 40 },
      model({ provider: 'anthropic', externalModelName: 'claude-3-7-sonnet', thinkingBudget: 2048, reasoningEffort: undefined }),
      'anthropic',
      false,
    );
    expect(anthBudget).toEqual({ max_tokens: 8000, stream: false, thinking: { type: 'enabled', budget_tokens: 2048 } });

    // Anthropic reasoningEffort (non-adaptive) clamps 1024 <= budget_tokens < max_tokens and strips temp/top_p/top_k
    const anthEffort = applyRequestOptions(
      { max_tokens: 4096, temperature: 0.5, top_p: 0.9, top_k: 20 },
      model({ provider: 'anthropic', externalModelName: 'claude-opus-4-5', reasoningEffort: 'xhigh' }),
      'anthropic',
      false,
    );
    expect(anthEffort).toEqual({ max_tokens: 4096, stream: false, thinking: { type: 'enabled', budget_tokens: 4095 } });

    // Anthropic adaptive (4.6/4.7)
    const anthAdaptive = applyRequestOptions(
      { max_tokens: 8000, temperature: 0.5, top_p: 0.9, top_k: 20 },
      model({ provider: 'anthropic', externalModelName: 'claude-opus-4-6', reasoningEffort: 'max' }),
      'anthropic',
      false,
    );
    expect(anthAdaptive).toEqual({
      max_tokens: 8000,
      stream: false,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'max' },
    });

    // Google: deep-merge extraBody.generationConfig, preserve includeThoughts, fix (?:^|\/)gemini-3-pro regex
    const google3Pro = applyRequestOptions(
      { generationConfig: { temperature: 0.3, thinkingConfig: { includeThoughts: true } } },
      model({
        provider: 'google',
        externalModelName: 'publishers/google/models/gemini-3-pro',
        reasoningEffort: 'medium',
        extraBody: { generationConfig: { topP: 0.9 } },
      }),
      'google',
      false,
    );
    expect(google3Pro).toEqual({
      generationConfig: {
        temperature: 0.3,
        topP: 0.9,
        thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
      },
    });
  });

  it('preserves max/ultra reasoning_effort for DeepSeek and custom OpenAI-compatible gateways while keeping official OpenAI and OpenRouter clamps', () => {
    // DeepSeek V4.1 Flash via custom gateway (declares max, does not declare xhigh)
    const deepseekMax = applyRequestOptions(
      {},
      model({
        provider: 'custom',
        apiUrl: 'http://127.0.0.1:20130/v1',
        externalModelName: 'o2a/deepseek-v4.1-flash-free',
        reasoningEffort: 'max',
        supportedReasoningEfforts: ['none', 'low', 'high', 'max'],
      }),
      'openai',
      true,
    );
    expect(deepseekMax.reasoning_effort).toBe('max');

    // Cockpit Codex 6.2 Sol via custom gateway (declares max & ultra)
    const codexMax = applyRequestOptions(
      {},
      model({
        provider: 'custom',
        apiUrl: 'http://localhost:57756/v1',
        externalModelName: 'gpt-6.2-sol',
        reasoningEffort: 'max',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      }),
      'openai',
      true,
    );
    expect(codexMax.reasoning_effort).toBe('max');

    const codexUltra = applyRequestOptions(
      {},
      model({
        provider: 'custom',
        apiUrl: 'http://localhost:57756/v1',
        externalModelName: 'gpt-6.2-sol',
        reasoningEffort: 'ultra',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      }),
      'openai',
      true,
    );
    expect(codexUltra.reasoning_effort).toBe('ultra');

    // Custom non-OpenAI gateway without explicit supportedReasoningEfforts still preserves max/ultra
    const customUndeclared = applyRequestOptions(
      {},
      model({
        provider: 'custom',
        apiUrl: 'http://127.0.0.1:20130/v1',
        externalModelName: 'o2a/deepseek-v4.1-flash-free',
        reasoningEffort: 'max',
      }),
      'openai',
      false,
    );
    expect(customUndeclared.reasoning_effort).toBe('max');

    // Explicit supportedReasoningEfforts on provider='openai' is honored
    const openaiDeclared = applyRequestOptions(
      {},
      model({
        provider: 'openai',
        apiUrl: 'http://localhost:57756/v1',
        externalModelName: 'gpt-6.2-sol',
        reasoningEffort: 'ultra',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      }),
      'openai',
      false,
    );
    expect(openaiDeclared.reasoning_effort).toBe('ultra');

    // Custom provider pointing at official api.openai.com (including :443 / whitespace) without declaration clamps gpt-5 -> xhigh
    const officialUrlUndeclared = applyRequestOptions(
      {},
      model({
        provider: 'custom',
        apiUrl: '  https://api.openai.com:443/v1/chat/completions  ',
        externalModelName: 'gpt-5',
        reasoningEffort: 'max',
      }),
      'openai',
      false,
    );
    expect(officialUrlUndeclared.reasoning_effort).toBe('xhigh');

    // Empty or malformed apiUrl on a custom provider fails safe and preserves max without throwing
    const malformedUrlCustom = applyRequestOptions(
      {},
      model({
        provider: 'custom',
        apiUrl: 'not-a-valid-url',
        externalModelName: 'o2a/deepseek-v4.1-flash-free',
        reasoningEffort: 'max',
      }),
      'openai',
      false,
    );
    expect(malformedUrlCustom.reasoning_effort).toBe('max');

    // Undeclared o3-mini on custom gateway still clamps safely to high
    const customO3Undeclared = applyRequestOptions(
      {},
      model({
        provider: 'custom',
        apiUrl: 'http://localhost:57756/v1',
        externalModelName: 'openai/o3-mini',
        reasoningEffort: 'ultra',
      }),
      'openai',
      false,
    );
    expect(customO3Undeclared.reasoning_effort).toBe('high');

    // OpenRouter unified reasoning caps at xhigh even when max/ultra is declared
    const openRouterDeclared = applyRequestOptions(
      {},
      model({
        provider: 'openrouter',
        apiUrl: 'https://openrouter.ai/api/v1/chat/completions',
        externalModelName: 'deepseek/deepseek-v4.1-flash',
        reasoningEffort: 'max',
        supportedReasoningEfforts: ['none', 'low', 'high', 'max'],
      }),
      'openai',
      false,
    );
    expect(openRouterDeclared.reasoning).toEqual({ effort: 'xhigh', enabled: true });
    expect(openRouterDeclared.reasoning_effort).toBeUndefined();
  });

  it('exports estimateRequestTokens over systemInstruction, tools, contents, and fixed image/PDF budgets', () => {
    const fn = (requestOptions as { estimateRequestTokens?: (b: GeminiBody) => number }).estimateRequestTokens;
    expect(typeof fn).toBe('function');
    const small = fn!({
      systemInstruction: { parts: [{ text: 'System rules' }] },
      tools: [{ functionDeclarations: [{ name: 'ping' }] }],
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    });
    expect(small).toBeGreaterThan(0);
    // Large base64 PDF should use fixed budget rather than raw base64 byte length
    const withHugePdf = fn!({
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'application/pdf', data: 'A'.repeat(600_000) } }] }],
    });
    expect(withHugePdf).toBeLessThan(10_000);
  });

  it('hardens trimContext against NaN/negative maxOutputTokens and trims oldest tool pairs inside single-prompt agentic loops', () => {
    const simple: GeminiBody = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
    expect(() => trimContext(simple, 4096, Number.NaN)).toThrow();
    expect(() => trimContext(simple, 4096, -10)).toThrow();

    const loopBody: GeminiBody = {
      contents: [
        { role: 'user', parts: [{ text: 'INITIAL_PROMPT_KEEP' }] },
        { role: 'model', parts: [{ functionCall: { name: 'read_file', id: 'c1', args: { path: 'a.ts' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'read_file', id: 'c1', response: { content: 'OLD_BIG_'.repeat(500) } } }] },
        { role: 'model', parts: [{ functionCall: { name: 'read_file', id: 'c2', args: { path: 'b.ts' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'read_file', id: 'c2', response: { content: 'LATEST_SMALL' } } }] },
      ],
    };
    const trimmed = trimContext(loopBody, 300, 0);
    expect(JSON.stringify(trimmed.contents)).toContain('INITIAL_PROMPT_KEEP');
    expect(JSON.stringify(trimmed.contents)).not.toContain('OLD_BIG_');
    expect(JSON.stringify(trimmed.contents)).toContain('LATEST_SMALL');
    expect(trimmed.contents).toHaveLength(3); // initial user + latest model(call) + latest user(response)
  });
});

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
async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function openaiSuccess(res: http.ServerResponse) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ choices: [{ message: { content: 'Summary.' }, finish_reason: 'stop' }] }));
}

describe('compaction across real proxy transports', () => {
  it('trims provider requests to the real 85k context even when the native catalog needs a 90k compatibility floor', async () => {
    const captured: Record<string, unknown>[] = [];
    const upstream = await serve(async (req, res) => {
      captured.push(await readBody(req));
      openaiSuccess(res);
    });
    const config = model({
      apiUrl: upstream, contextWindow: 85000, maxOutputTokens: 8192, compactionThresholdPercent: 80,
    });
    expect(nativeCatalogCapabilities(config).maxTokens).toBe(90000);
    const request: GeminiBody = {
      contents: [
        // About 79k estimated input tokens: fits the compatibility context's
        // budget, but not the real provider's 85000 - 8192 token input limit.
        { role: 'user', parts: [{ text: 'OLD_TURN_'.repeat(26334) }] },
        { role: 'model', parts: [{ text: 'Old response.' }] },
        { role: 'user', parts: [{ text: 'CURRENT_TURN_KEEP' }] },
      ],
    };
    const proxy = await serve((_req, res) => {
      void runCustomModelRequest(res, config, request, false, [config], false);
    });
    expect((await fetch(proxy)).status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(JSON.stringify(captured[0].messages)).toContain('CURRENT_TURN_KEEP');
    expect(JSON.stringify(captured[0].messages)).not.toContain('OLD_TURN_');
    expect(config.contextWindow).toBe(85000);
    expect(request.contents).toHaveLength(3);
  });

  it.each([
    { name: 'binary continuation', prompt: nativeSummaryPrompt, effort: 'none' as const },
    { name: 'live session checkpoint', prompt: liveSessionSummaryPrompt, effort: 'low' as const },
  ])('keeps normal xhigh and applies the override only to $name requests', async ({ prompt, effort }) => {
    const captured: Record<string, unknown>[] = [];
    const upstream = await serve(async (req, res) => {
      captured.push(await readBody(req));
      openaiSuccess(res);
    });
    const config = model({ apiUrl: upstream, compactionReasoningEffort: effort });
    const proxy = await serve((req, res) => {
      void runCustomModelRequest(
        res,
        config,
        body(req.url === '/compact' ? prompt : 'Summarize this file.'),
        false,
        [config],
        false,
      );
    });
    expect((await fetch(`${proxy}/normal`)).status).toBe(200);
    expect((await fetch(`${proxy}/compact`)).status).toBe(200);
    expect((await fetch(`${proxy}/normal`)).status).toBe(200);
    expect(captured.map((request) => request.reasoning_effort)).toEqual(['xhigh', effort, 'xhigh']);
    expect(config.reasoningEffort).toBe('xhigh');
  });

  it('keeps the primary override when falling back to an Anthropic provider', async () => {
    const captured: Record<string, unknown>[] = [];
    const primaryUrl = await serve(async (req, res) => {
      captured.push(await readBody(req));
      res.writeHead(503);
      res.end();
    });
    const fallbackUrl = await serve(async (req, res) => {
      captured.push(await readBody(req));
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'test-message',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'Summary.' }],
          stop_reason: 'end_turn',
        }),
      );
    });
    const fallback = model({
      provider: 'anthropic',
      apiUrl: fallbackUrl,
      maxOutputTokens: 2048,
      thinkingBudget: 16000,
      compactionReasoningEffort: 'high',
    });
    const primary = model({ apiUrl: primaryUrl, compactionReasoningEffort: 'low', fallbackModels: [fallback.name] });
    const proxy = await serve((_req, res) => {
      void runCustomModelRequest(res, primary, body(), false, [primary, fallback], false);
    });
    const response = await fetch(proxy);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Summary.');
    expect(captured[0].reasoning_effort).toBe('low');
    expect(captured[1].thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
    expect(fallback.compactionReasoningEffort).toBe('high');
    expect(fallback.thinkingBudget).toBe(16000);
  });
});
