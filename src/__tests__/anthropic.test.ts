import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as shared from '../proxy/shared';
import { mapGeminiToAnthropic, mapAnthropicToGemini, mapAnthropicChunkToGemini } from '../proxy/translators/anthropic';

const toolArgumentCases: Array<{
  name: string;
  args: Record<string, unknown>;
  schemas?: ReadonlyMap<string, unknown>;
}> = [
  {
    name: 'write_to_file',
    args: {
      TargetFile: '/workspace/example.txt',
      CodeContent: 'Hello.\nKeep /literal/path unchanged.',
      Overwrite: false,
    },
  },
  {
    name: 'mcp__files__write',
    args: { path: '/workspace/example.txt', content: 'Hello.', metadata: { file: 'notes.md' } },
  },
  { name: 'send_note', args: { message: 'This is a sentence.', priority: 'normal' } },
  {
    name: 'write_file',
    args: { path: '/workspace/example.txt', content: 'A declared lowercase path must stay lowercase.' },
    schemas: new Map([
      [
        'write_file',
        {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' } },
          required: ['path', 'content'],
          additionalProperties: false,
        },
      ],
    ]),
  },
];

// Mock detectModelCapabilitiesByName to avoid importing the full module chain
vi.mock('../proxy/modelUtils', () => ({
  detectModelCapabilitiesByName: vi.fn((name: string) => ({
    isThinkingModel: name.includes('opus') || name.includes('thinking'),
    supportsToolCalls: true,
    supportsReasoning: name.includes('opus') || name.includes('thinking') || name.includes('deepseek'),
  })),
}));

// Reset shared state before each test
beforeEach(() => {
  shared.modelToolCallIds.clear();
  shared.modelReasoningContent.clear();
  shared.activeStreamContexts.clear();
  shared.translatedToolCalls.clear();
  shared.stateTimestamps.toolCallIds.clear();
  shared.stateTimestamps.reasoning.clear();
  shared.stateTimestamps.streamCtx.clear();
  shared.stateTimestamps.translatedCalls.clear();
});

// ─── mapGeminiToAnthropic ──────────────────────────────────────────────────

describe('mapGeminiToAnthropic', () => {
  it.each(['parameters', 'parametersJsonSchema'] as const)(
    'converts serialized minLength in %s before sending an agent tool to the provider',
    (schemaField) => {
      const schema = {
        type: 'OBJECT',
        properties: { command: { type: 'STRING', minLength: '1' } },
        required: ['command'],
        additionalProperties: false,
      };
      const original = structuredClone(schema);
      const result = mapGeminiToAnthropic(
        { contents: [], tools: [{ functionDeclarations: [{ name: 'run_command', [schemaField]: schema }] }] },
        'claude-agent-model',
      );
      expect(result.tools![0].input_schema).toEqual({
        ...schema,
        type: 'object',
        properties: { command: { type: 'string', minLength: 1 } },
      });
      expect(schema).toEqual(original);
    },
  );

  it('preserves parametersJsonSchema properties, references, and additional-property constraints', () => {
    const parametersJsonSchema = {
      type: 'object',
      $defs: { filePath: { type: 'string', minLength: 1 } },
      properties: {
        TargetFile: { $ref: '#/$defs/filePath' },
        CodeContent: { type: 'string' },
        Overwrite: { type: 'boolean' },
      },
      required: ['TargetFile', 'CodeContent', 'Overwrite'],
      additionalProperties: false,
    };
    const original = structuredClone(parametersJsonSchema);
    const result = mapGeminiToAnthropic(
      {
        contents: [],
        tools: [{ functionDeclarations: [{ name: 'write_to_file', parametersJsonSchema }] }],
      },
      'external-model',
    );
    expect(result.tools![0].input_schema).toEqual(original);
    expect(result.tools![0].input_schema).not.toBe(parametersJsonSchema);
    expect(parametersJsonSchema).toEqual(original);
  });

  it('should convert systemInstruction to cached structured system array and join multi-part with double newline', () => {
    const body = {
      systemInstruction: { parts: [{ text: 'You are helpful.' }, { text: 'Follow rules.' }] },
      contents: [],
    };
    const result = mapGeminiToAnthropic(body, 'claude-3-5-sonnet-latest');
    expect(result.system).toEqual([
      { type: 'text', text: 'You are helpful.\n\nFollow rules.', cache_control: { type: 'ephemeral' } },
    ]);
    expect(mapGeminiToAnthropic({ systemInstruction: { parts: [{ text: '' }] }, contents: [] }, 'claude-3-5-sonnet-latest').system).toBeUndefined();
  });

  it('should convert user messages with prompt caching breakpoint on final user block', () => {
    const body = {
      contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
    };
    const result = mapGeminiToAnthropic(body, 'claude-3-5-sonnet-latest');
    expect(result.messages[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'Hello', cache_control: { type: 'ephemeral' } }],
    });
  });

  it('should convert model role to assistant', () => {
    const body = {
      contents: [{ role: 'model', parts: [{ text: 'Hi!' }] }],
    };
    const result = mapGeminiToAnthropic(body, 'claude-3-5-sonnet-latest');
    expect(result.messages[0].role).toBe('assistant');
    expect(result.messages[0].content).toBe('Hi!');
  });

  it('should convert functionCall to tool_use content blocks', () => {
    const body = {
      contents: [
        {
          role: 'model',
          parts: [{ text: 'Before call' }, { functionCall: { name: 'search', args: { query: 'test' }, id: 'call_1' } }],
        },
      ],
    };
    const result = mapGeminiToAnthropic(body, 'claude-3-5-sonnet-latest');
    expect(result.messages[0].role).toBe('assistant');
    expect(Array.isArray(result.messages[0].content)).toBe(true);
    const blocks = result.messages[0].content as Array<Record<string, unknown>>;
    expect(blocks.some((b) => b.type === 'tool_use')).toBe(true);
    expect(blocks.some((b) => b.type === 'text')).toBe(true);
  });

  it('should convert paired functionResponse to tool_result content blocks and reconcile orphans safely', () => {
    const body = {
      contents: [
        { role: 'user', parts: [{ text: 'Search' }] },
        { role: 'model', parts: [{ functionCall: { name: 'search', args: { q: 'x' }, id: 'call_1' } }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: { name: 'search', response: 'data', id: 'call_1' },
            },
          ],
        },
      ],
    };
    const result = mapGeminiToAnthropic(body, 'claude-3-5-sonnet-latest');
    expect(result.messages[2].role).toBe('user');
    expect(Array.isArray(result.messages[2].content)).toBe(true);
    const blocks = result.messages[2].content as Array<Record<string, unknown>>;
    expect(blocks.some((b) => b.type === 'tool_result')).toBe(true);

    // Orphaned functionResponse without matching functionCall converts safely to text instead of illegal tool_result
    const orphanRes = mapGeminiToAnthropic(
      {
        contents: [
          { role: 'user', parts: [{ functionResponse: { name: 'search', response: 0, id: 'missing_call' } }] },
        ],
      },
      'claude-3-5-sonnet-latest',
    );
    expect(orphanRes.messages[0].role).toBe('user');
    expect(JSON.stringify(orphanRes.messages[0])).not.toContain('"tool_result"');
    expect(JSON.stringify(orphanRes.messages[0])).toContain('0');
  });

  it.each([false, true])('keeps tool failure text after matching tool results (split items: %s)', (splitItems) => {
    const failure = 'WRITE_ERROR: invalid tool call: additional properties AbsolutePath not allowed';
    const body = {
      contents: [
        {
          role: 'model',
          parts: [
            { functionCall: { name: 'write_to_file', id: 'write-1', args: { TargetFile: '/tmp/first.txt' } } },
            { functionCall: { name: 'write_to_file', id: 'write-2', args: { TargetFile: '/tmp/second.txt' } } },
          ],
        },
        {
          role: 'user',
          parts: [
            { text: failure },
            { functionResponse: { name: 'write_to_file', id: 'write-2', response: {} } },
            { text: 'Internal note', thought: true },
            { text: 'Correct the arguments before retrying.' },
            { functionResponse: { name: 'write_to_file', id: 'write-1', response: { error: 'Permission denied' } } },
          ],
        },
      ],
    };
    if (splitItems) {
      const results = body.contents.pop()!;
      body.contents.push(
        { ...results, parts: results.parts.slice(0, 2) },
        { ...results, parts: results.parts.slice(2) },
      );
    }
    const original = structuredClone(body);
    const result = mapGeminiToAnthropic(body, 'external-model');
    expect(result.messages[1]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'write-2', content: '{}' },
        { type: 'tool_result', tool_use_id: 'write-1', content: '{"error":"Permission denied"}' },
        { type: 'text', text: failure },
        { type: 'text', text: 'Correct the arguments before retrying.', cache_control: { type: 'ephemeral' } },
      ],
    });
    expect(result.messages[0].content).toMatchObject([{ id: 'write-1' }, { id: 'write-2' }]);
    expect(body).toEqual(original);
  });

  it('should set max_tokens from generationConfig', () => {
    const body = {
      contents: [],
      generationConfig: { maxOutputTokens: 8000 },
    };
    const result = mapGeminiToAnthropic(body, 'claude-3-5-sonnet-latest');
    expect(result.max_tokens).toBe(8000);
  });

  it('should use default max_tokens when not specified', () => {
    const body = { contents: [] };
    const result = mapGeminiToAnthropic(body, 'claude-3-5-sonnet-latest');
    expect(result.max_tokens).toBe(16000);
  });

  it('forwards temperature, top_p, top_k, stop_sequences, tool_choice on opus-4 when thinking is off', () => {
    const body = {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      tools: [{ functionDeclarations: [{ name: 'search', parameters: { type: 'OBJECT', properties: {} } }] }],
      toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['search'] } },
      generationConfig: { temperature: 0.7, topP: 0.9, topK: 40, stopSequences: ['END'] },
    } as Parameters<typeof mapGeminiToAnthropic>[0];
    const result = mapGeminiToAnthropic(body, 'claude-opus-4-1') as unknown as Record<string, unknown>;
    expect(result.temperature).toBe(0.7);
    expect(result.top_p).toBe(0.9);
    expect(result.top_k).toBe(40);
    expect(result.stop_sequences).toEqual(['END']);
    expect(result.tool_choice).toEqual({ type: 'tool', name: 'search' });
    expect((result.tools as Array<Record<string, unknown>>)[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('handles multi-turn extended thinking, signatures, redacted_thinking, unsigned foreign thoughts, PDFs, alternation, and falsy tool responses', () => {
    const body = {
      contents: [
        { role: 'user', parts: [{ text: 'First' }, { text: '' }] },
        { role: 'developer', parts: [{ text: 'Dev rule' }] },
        { role: 'user', parts: [{ text: 'Second' }, { inlineData: { mimeType: 'application/pdf', data: 'JVBERi0x' } }, { inlineData: { mimeType: 'application/octet-stream', data: 'A'.repeat(200) } }] },
        {
          role: 'model',
          parts: [
            { text: 'Signed thought', thought: true, thoughtSignature: 'sig_1' },
            { thought: true, redactedThinking: 'redacted_blob' } as Record<string, unknown>,
            { text: 'Unsigned foreign thought', thought: true },
            { functionCall: { name: 'tool_a', args: 'bad-json{' as unknown as Record<string, unknown>, id: 'bad.id:1' } },
          ],
        },
        {
          role: 'user',
          parts: [
            { text: 'Unsigned user thought', thought: true },
            { functionResponse: { name: 'tool_a', response: false, id: 'bad.id:1' } },
          ],
        },
      ],
    } as Parameters<typeof mapGeminiToAnthropic>[0];

    const result = mapGeminiToAnthropic(body, 'claude-opus-4');
    expect(result.system).toEqual([{ type: 'text', text: 'Dev rule', cache_control: { type: 'ephemeral' } }]);
    expect(result.messages).toHaveLength(3);
    expect(result.messages[0].role).toBe('user');
    expect(result.messages[1].role).toBe('assistant');
    expect(result.messages[2].role).toBe('user');

    const user0 = result.messages[0].content as Array<Record<string, unknown>>;
    expect(user0.some((b) => b.type === 'text' && b.text === '')).toBe(false);
    expect(user0.some((b) => b.type === 'document' && (b.source as Record<string, unknown>).media_type === 'application/pdf')).toBe(true);
    const serializedUser0 = JSON.stringify(user0);
    expect(serializedUser0).not.toContain('A'.repeat(100));

    const assistantBlocks = result.messages[1].content as Array<Record<string, unknown>>;
    expect(assistantBlocks[0]).toEqual({ type: 'thinking', thinking: 'Signed thought', signature: 'sig_1' });
    expect(assistantBlocks[1]).toEqual({ type: 'redacted_thinking', data: 'redacted_blob' });
    expect(JSON.stringify(assistantBlocks)).not.toContain('Unsigned foreign thought');
    const toolUse = assistantBlocks[2];
    expect(toolUse.type).toBe('tool_use');
    expect(toolUse.id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(toolUse.input).toEqual({});

    const user2 = result.messages[2].content as Array<Record<string, unknown>>;
    expect(JSON.stringify(user2)).not.toContain('Unsigned user thought');
    expect(user2[0]).toMatchObject({ type: 'tool_result', tool_use_id: toolUse.id, content: 'false' });
  });

  it('should convert Gemini tools to Anthropic format', () => {
    const body = {
      contents: [],
      tools: [
        {
          functionDeclarations: [
            {
              name: 'get_weather',
              description: 'Get weather',
              parameters: { type: 'OBJECT', properties: { city: { type: 'STRING' } } },
            },
          ],
        },
      ],
    };
    const result = mapGeminiToAnthropic(body, 'claude-3-5-sonnet-latest');
    expect(result.tools).toHaveLength(1);
    expect(result.tools![0].name).toBe('get_weather');
    expect(result.tools![0].input_schema).toBeDefined();
  });
});

// ─── mapAnthropicToGemini ──────────────────────────────────────────────────

describe('mapAnthropicToGemini', () => {
  it('keeps valid write_to_file arguments within the schema sent to the provider', () => {
    const args = { TargetFile: '/workspace/example.txt', CodeContent: 'Hello.', Overwrite: false };
    const parameters = {
      type: 'OBJECT',
      properties: { TargetFile: { type: 'STRING' }, CodeContent: { type: 'STRING' }, Overwrite: { type: 'BOOLEAN' } },
      required: ['TargetFile', 'CodeContent', 'Overwrite'],
      additionalProperties: false,
    };
    const request = mapGeminiToAnthropic(
      {
        contents: [],
        tools: [{ functionDeclarations: [{ name: 'write_to_file', parameters }] }],
      },
      'claude-test',
    );
    const sentSchema = request.tools![0].input_schema;
    expect(sentSchema).toMatchObject({
      properties: { TargetFile: { type: 'string' }, CodeContent: { type: 'string' }, Overwrite: { type: 'boolean' } },
      required: parameters.required,
      additionalProperties: false,
    });
    const result = mapAnthropicToGemini(
      {
        content: [{ type: 'tool_use', id: 'write-call', name: 'write_to_file', input: args }],
        stop_reason: 'tool_use',
      },
      'claude-test',
    );
    const call = result.candidates[0].content.parts[0].functionCall!;
    expect(call).toEqual({ name: 'write_to_file', args, id: 'write-call' });
    expect(Object.keys(call.args).sort()).toEqual(Object.keys(sentSchema.properties!).sort());
  });

  it.each(toolArgumentCases)(
    'preserves valid $name arguments without guessing path fields',
    ({ name, args, schemas }) => {
      const result = mapAnthropicToGemini(
        {
          content: [{ type: 'tool_use', id: 'preserved-call', name, input: args }],
          stop_reason: 'tool_use',
        },
        'external-model',
        schemas,
      );
      expect(result.candidates[0].content.parts[0].functionCall).toEqual({ name, args, id: 'preserved-call' });
    },
  );

  it('should convert text content blocks', () => {
    const res = {
      content: [{ type: 'text' as const, text: 'Hello!' }],
      usage: { input_tokens: 10, output_tokens: 5 },
      stop_reason: 'end_turn',
    };
    const result = mapAnthropicToGemini(res, 'claude-3-5-sonnet-latest');
    expect(result.candidates[0].content.parts[0]).toEqual({ text: 'Hello!' });
    expect(result.candidates[0].finishReason).toBe('STOP');
  });

  it('should convert thinking content blocks to thought parts', () => {
    const res = {
      content: [
        { type: 'thinking' as const, thinking: 'reasoning...' },
        { type: 'text' as const, text: 'answer' },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
      stop_reason: 'end_turn',
    };
    const result = mapAnthropicToGemini(res, 'claude-opus-4');
    const parts = result.candidates[0].content.parts;
    expect(parts.some((p) => p.text === 'reasoning...' && p.thought)).toBe(true);
    expect(parts.some((p) => p.text === 'answer')).toBe(true);
  });

  it('should convert tool_use blocks to functionCalls', () => {
    const res = {
      content: [{ type: 'tool_use' as const, id: 'toolu_1', name: 'search', input: { query: 'test' } }],
      usage: { input_tokens: 5, output_tokens: 10 },
      stop_reason: 'tool_use',
    };
    const result = mapAnthropicToGemini(res, 'claude-3-5-sonnet-latest');
    expect(result.candidates[0].finishReason).toBe('STOP');
    const fcParts = result.candidates[0].content.parts.filter((p) => p.functionCall);
    expect(fcParts).toHaveLength(1);
    expect(fcParts[0].functionCall!.name).toBe('search');
  });

  it('should handle max_tokens stop reason', () => {
    const res = {
      content: [{ type: 'text' as const, text: 'truncated' }],
      usage: { input_tokens: 10, output_tokens: 5 },
      stop_reason: 'max_tokens',
    };
    const result = mapAnthropicToGemini(res, 'claude-3-5-sonnet-latest');
    expect(result.candidates[0].finishReason).toBe('MAX_TOKENS');
  });

  it('should map refusal stop_reason to SAFETY and unknown stop_reason to OTHER', () => {
    const refusal = mapAnthropicToGemini(
      {
        content: [{ type: 'text' as const, text: 'blocked' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'refusal',
      },
      'claude-3-5-sonnet-latest',
    );
    expect(refusal.candidates[0].finishReason).toBe('SAFETY');

    const unknown = mapAnthropicToGemini(
      {
        content: [{ type: 'text' as const, text: 'ok' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'unknown_future_reason',
      },
      'claude-3-5-sonnet-latest',
    );
    expect(unknown.candidates[0].finishReason).toBe('OTHER');
  });

  it('preserves signatures, redacted_thinking, and cached usageMetadata in non-stream response', () => {
    const res = {
      content: [
        { type: 'thinking', thinking: 'step', signature: 'sig_xyz' },
        { type: 'redacted_thinking', data: 'opaque_data' },
        { type: 'text', text: 'done' },
      ],
      usage: { input_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 20, output_tokens: 5 },
      stop_reason: 'stop_sequence',
    } as unknown as Parameters<typeof mapAnthropicToGemini>[0];
    const result = mapAnthropicToGemini(res, 'claude-opus-4');
    expect(result.candidates[0].finishReason).toBe('STOP');
    expect(result.candidates[0].content.parts).toEqual([
      { text: 'step', thought: true, thoughtSignature: 'sig_xyz' },
      { thought: true, redactedThinking: 'opaque_data' },
      { text: 'done' },
    ]);
    expect(result.usageMetadata).toEqual({
      promptTokenCount: 80,
      candidatesTokenCount: 5,
      totalTokenCount: 85,
      cachedContentTokenCount: 50,
    });
  });

  it('should handle empty content', () => {
    const res = {
      content: [],
      usage: { input_tokens: 0, output_tokens: 0 },
      stop_reason: 'end_turn',
    };
    const result = mapAnthropicToGemini(res, 'claude-3-5-sonnet-latest');
    expect(result.candidates[0].content.parts).toEqual([]);
    expect(result.candidates[0].finishReason).toBe('STOP');
  });

  it('should track tool call IDs in modelToolCallIds', () => {
    const res = {
      content: [{ type: 'tool_use' as const, id: 'toolu_abc', name: 'search', input: { query: 'x' } }],
      usage: { input_tokens: 1, output_tokens: 1 },
      stop_reason: 'tool_use',
    };
    mapAnthropicToGemini(res, 'claude-3-5-sonnet-latest');
    const tcIds = shared.modelToolCallIds.get('claude-3-5-sonnet-latest');
    expect(tcIds).toBeDefined();
    expect(tcIds!['search']).toBe('toolu_abc');
  });
});

// ─── mapAnthropicChunkToGemini (Streaming SSE) ─────────────────────────────

describe('mapAnthropicChunkToGemini', () => {
  it.each(toolArgumentCases)('preserves fragmented $name input_json_delta arguments', ({ name, args, schemas }) => {
    const streamKey = `preserve-${name}`;
    expect(
      mapAnthropicChunkToGemini(
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'fragmented-call', name, input: {} },
        },
        'external-model',
        streamKey,
        schemas,
      ),
    ).toBeNull();
    const serialized = JSON.stringify(args);
    for (const fragment of [serialized.slice(0, 9), serialized.slice(9, 31), serialized.slice(31)]) {
      expect(
        mapAnthropicChunkToGemini(
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: fragment },
          },
          'external-model',
          streamKey,
          schemas,
        ),
      ).toBeNull();
    }
    const result = mapAnthropicChunkToGemini(
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
      },
      'external-model',
      streamKey,
      schemas,
    );
    expect(result?.finishReason).toBe('STOP');
    expect(result?.content.parts).toEqual([{ functionCall: { name, args, id: 'fragmented-call' } }]);
    expect(shared.activeStreamContexts.has(streamKey)).toBe(false);
  });

  it('should handle content_block_start for tool_use', () => {
    const chunk = {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use' as const, id: 'toolu_1', name: 'search', input: {} },
    };
    const result = mapAnthropicChunkToGemini(chunk, 'claude-3-5-sonnet-latest');
    expect(result).toBeNull();
  });

  it('should emit text_delta as text part', () => {
    const chunk = {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'Hello' },
    };
    const result = mapAnthropicChunkToGemini(chunk, 'claude-3-5-sonnet-latest');
    expect(result).not.toBeNull();
    expect(result!.content.parts[0]).toEqual({ text: 'Hello' });
  });

  it('should emit thinking_delta as thought part', () => {
    const chunk = {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'reasoning...' },
    };
    const result = mapAnthropicChunkToGemini(chunk, 'claude-opus-4');
    expect(result).not.toBeNull();
    expect(result!.content.parts[0]).toEqual({ text: 'reasoning...', thought: true });
  });

  it('should accumulate input_delta for tool arguments', () => {
    // Start a tool_use block
    mapAnthropicChunkToGemini(
      {
        message: { id: 'msg_tool' },
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use' as const, id: 'toolu_x', name: 'run_command', input: {} },
      },
      'claude-3-5-sonnet-latest',
    );

    // Send input delta fragments
    mapAnthropicChunkToGemini(
      {
        message: { id: 'msg_tool' },
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_delta', partial_json: '{"CommandLine"' },
      },
      'claude-3-5-sonnet-latest',
    );
    mapAnthropicChunkToGemini(
      {
        message: { id: 'msg_tool' },
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_delta', partial_json: ':"ls"}' },
      },
      'claude-3-5-sonnet-latest',
    );

    // Message delta with stop_reason tool_use should emit the tool call
    const result = mapAnthropicChunkToGemini(
      {
        message: { id: 'msg_tool' },
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
      },
      'claude-3-5-sonnet-latest',
    );
    expect(result).not.toBeNull();
    expect(result!.finishReason).toBe('STOP');
  });

  it('should handle message_stop', () => {
    // Send some text first
    mapAnthropicChunkToGemini(
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Some text' },
      },
      'claude-3-5-sonnet-latest',
    );

    const result = mapAnthropicChunkToGemini(
      {
        type: 'message_stop',
      },
      'claude-3-5-sonnet-latest',
    );
    expect(result).not.toBeNull();
    expect(result!.finishReason).toBe('STOP');
  });

  it('should return null for unknown event types', () => {
    const chunk = { type: 'ping' };
    const result = mapAnthropicChunkToGemini(chunk, 'claude-3-5-sonnet-latest');
    expect(result).toBeNull();
  });

  it('should handle multiple content blocks in same stream', () => {
    const chunk1 = {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'Part 1' },
    };
    const chunk2 = {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: 'Part 2' },
    };
    const r1 = mapAnthropicChunkToGemini(chunk1, 'claude-3-5-sonnet-latest');
    const r2 = mapAnthropicChunkToGemini(chunk2, 'claude-3-5-sonnet-latest');
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
  });

  it('streams thinking signature_delta, redacted_thinking, suppresses empty deltas, avoids duplicate STOP, guards initial tool input, and merges message_start+message_delta usage', () => {
    const sk = 'anth-parity-stream';
    expect(
      mapAnthropicChunkToGemini(
        {
          type: 'message_start',
          message: {
            id: 'msg_1',
            model: 'claude-opus-4-6',
            usage: { input_tokens: 15, cache_read_input_tokens: 40, cache_creation_input_tokens: 5, output_tokens: 1 },
          } as never,
        },
        'claude-opus-4-6',
        sk,
      ),
    ).toBeNull();

    // Empty deltas must be suppressed
    expect(
      mapAnthropicChunkToGemini(
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '' } },
        'claude-opus-4-6',
        sk,
      ),
    ).toBeNull();
    expect(
      mapAnthropicChunkToGemini(
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } },
        'claude-opus-4-6',
        sk,
      ),
    ).toBeNull();

    // signature_delta and redacted_thinking
    const sigChunk = mapAnthropicChunkToGemini(
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_stream_1' } as never },
      'claude-opus-4-6',
      sk,
    );
    expect(sigChunk?.content.parts[0]).toEqual({ text: '', thought: true, thoughtSignature: 'sig_stream_1' });

    const redactedChunk = mapAnthropicChunkToGemini(
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'redacted_thinking', data: 'redacted_stream' } as never,
      },
      'claude-opus-4-6',
      sk,
    );
    expect(redactedChunk?.content.parts[0]).toEqual({ thought: true, redactedThinking: 'redacted_stream' });

    // content_block_start.input replaced cleanly when input_json_delta arrives (not concatenated)
    expect(
      mapAnthropicChunkToGemini(
        {
          type: 'content_block_start',
          index: 2,
          content_block: { type: 'tool_use', id: 'tu_1', name: 'lookup', input: { a: 1 } },
        },
        'claude-opus-4-6',
        sk,
      ),
    ).toBeNull();
    expect(
      mapAnthropicChunkToGemini(
        {
          type: 'content_block_delta',
          index: 2,
          delta: { type: 'input_json_delta', partial_json: '{"a":2}' },
        },
        'claude-opus-4-6',
        sk,
      ),
    ).toBeNull();

    const deltaStop = mapAnthropicChunkToGemini(
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: { output_tokens: 12 },
      } as never,
      'claude-opus-4-6',
      sk,
    ) as Record<string, unknown>;
    expect(deltaStop.finishReason).toBe('STOP');
    expect((deltaStop.content as { parts: unknown[] }).parts).toEqual([
      { functionCall: { name: 'lookup', args: { a: 2 }, id: 'tu_1' } },
    ]);
    expect(deltaStop.usageMetadata).toEqual({
      promptTokenCount: 60,
      candidatesTokenCount: 12,
      totalTokenCount: 72,
      cachedContentTokenCount: 40,
    });
    expect(deltaStop.modelVersion).toBe('claude-opus-4-6');

    // message_stop immediately after message_delta must NOT emit a duplicate STOP
    expect(mapAnthropicChunkToGemini({ type: 'message_stop' }, 'claude-opus-4-6', sk)).toBeNull();
  });

  it('decodes UTF-8 base64 text/code attachments while preserving native PDFs and binary fallbacks (R2)', () => {
    const tsCode = 'export const greet = (n: string): string => `Hi ${n}`;\n';
    const pyCode = 'def fib(n):\n    return n if n < 2 else fib(n - 1) + fib(n - 2)\n';
    const jsonData = '{"ok":true,"count":3}';
    const txtNote = 'Tiếng Việt UTF-8 note';
    const pngHeaderB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]).toString('base64');

    const result = mapGeminiToAnthropic(
      {
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'text/x-typescript; charset=utf-8', data: Buffer.from(tsCode).toString('base64') } },
              { inlineData: { mimeType: 'text/x-python', data: Buffer.from(pyCode).toString('base64') } },
              { inlineData: { mimeType: 'application/json', data: Buffer.from(jsonData).toString('base64') } },
              { inlineData: { mimeType: 'text/plain', data: Buffer.from(txtNote).toString('base64') } },
              { inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjQK' } },
              { inlineData: { mimeType: 'application/octet-stream', data: Buffer.from('binary').toString('base64') } },
              { inlineData: { mimeType: 'text/plain', data: 'not!valid!base64===' } },
              { inlineData: { mimeType: 'text/plain', data: pngHeaderB64 } },
            ],
          },
        ],
      },
      'claude-sonnet-4-5',
    );

    const blocks = result.messages[0].content as Array<Record<string, unknown>>;
    expect(blocks[0]).toEqual({ type: 'text', text: `[Attached file (text/x-typescript)]\n${tsCode}` });
    expect(blocks[1]).toEqual({ type: 'text', text: `[Attached file (text/x-python)]\n${pyCode}` });
    expect(blocks[2]).toEqual({ type: 'text', text: `[Attached file (application/json)]\n${jsonData}` });
    expect(blocks[3]).toEqual({ type: 'text', text: `[Attached file (text/plain)]\n${txtNote}` });
    expect(blocks[4]).toEqual({
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQK' },
    });
    expect(blocks[5]).toMatchObject({ type: 'text', text: expect.stringContaining('[Inline data: application/octet-stream') });
    expect(blocks[6]).toMatchObject({ type: 'text', text: expect.stringContaining('[Inline data: text/plain') });
    expect(blocks[7]).toMatchObject({ type: 'text', text: expect.stringContaining('[Inline data: text/plain') });
  });

  it('resolves undeclared shell alias to run_command against live schemas without translatedToolCalls pollution and converts Protobuf type 3', () => {
    const schemas = new Map<string, unknown>([
      [
        'run_command',
        {
          type: 'object',
          properties: {
            CommandLine: { type: 'string' },
            WaitMsBeforeAsync: { type: 'integer' },
            toolSummary: { type: 'string' },
          },
          required: ['CommandLine', 'WaitMsBeforeAsync', 'toolSummary'],
        },
      ],
    ]);

    const nonStream = mapAnthropicToGemini(
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_shell_1',
            name: 'shell',
            input: { command: 'ls', description: 'List files', timeout: 8000 },
          },
        ],
        stop_reason: 'tool_use',
      },
      'claude-sonnet-4-5',
      schemas,
    );
    expect(nonStream.candidates[0].content.parts).toEqual([
      {
        functionCall: {
          name: 'run_command',
          id: 'tu_shell_1',
          args: {
            CommandLine: 'ls',
            toolSummary: 'List files',
            WaitMsBeforeAsync: 8000,
          },
        },
      },
    ]);
    expect(shared.translatedToolCalls.has('tu_shell_1')).toBe(false);

    const sk = 'anth-shell-stream';
    expect(
      mapAnthropicChunkToGemini(
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_shell_2', name: 'shell', input: {} } },
        'claude-sonnet-4-5',
        sk,
        schemas,
      ),
    ).toBeNull();
    expect(
      mapAnthropicChunkToGemini(
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"pwd"}' } },
        'claude-sonnet-4-5',
        sk,
        schemas,
      ),
    ).toBeNull();
    const done = mapAnthropicChunkToGemini(
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      'claude-sonnet-4-5',
      sk,
      schemas,
    );
    expect(done?.content.parts).toEqual([
      {
        functionCall: {
          name: 'run_command',
          id: 'tu_shell_2',
          args: {
            CommandLine: 'pwd',
            WaitMsBeforeAsync: 5000,
            toolSummary: 'Run shell command',
          },
        },
      },
    ]);

    const protoReq = mapGeminiToAnthropic(
      {
        contents: [{ role: 'user', parts: [{ text: 'read' }] }],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'read_file',
                parameters: { type: 6, properties: { Path: { type: 1 }, StartLine: { type: 3 } } } as never,
              },
            ],
          },
        ],
      },
      'claude-sonnet-4-5',
    );
    expect(protoReq.tools?.[0].input_schema).toEqual({
      type: 'object',
      properties: { Path: { type: 'string' }, StartLine: { type: 'integer' } },
    });
  });
});
