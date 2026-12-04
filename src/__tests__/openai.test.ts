/**
 * Unit tests for OpenAI translator (openai.ts).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import * as shared from '../proxy/shared';
import { mapGeminiToOpenAI, mapOpenAIToGemini, mapOpenAIChunkToGemini } from '../proxy/translators/openai';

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

// ─── mapGeminiToOpenAI ─────────────────────────────────────────────────────

describe('mapGeminiToOpenAI', () => {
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
      const result = mapGeminiToOpenAI(
        { contents: [], tools: [{ functionDeclarations: [{ name: 'run_command', [schemaField]: schema }] }] },
        'cloudflare-agent-model',
      );
      expect(result.tools![0].function.parameters).toEqual({
        ...schema,
        type: 'object',
        properties: { command: { type: 'string', minLength: 1 } },
      });
      expect(schema).toEqual(original);
    },
  );

  it.each(['parameters', 'parametersJsonSchema'] as const)(
    'sends an empty properties object for a zero-argument tool declared in %s (issue #35)',
    (schemaField) => {
      const schema = { type: 'object' };
      const result = mapGeminiToOpenAI(
        {
          contents: [],
          tools: [{ functionDeclarations: [{ name: 'list_plugin_accounts', [schemaField]: schema }] }],
        },
        'lm-studio-model',
      );
      expect(result.tools![0].function.parameters).toEqual({ type: 'object', properties: {} });
      expect(schema).toEqual({ type: 'object' });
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
    const result = mapGeminiToOpenAI(
      {
        contents: [],
        tools: [{ functionDeclarations: [{ name: 'write_to_file', parametersJsonSchema }] }],
      },
      'external-model',
    );
    expect(result.tools![0].function.parameters).toEqual(original);
    expect(result.tools![0].function.parameters).not.toBe(parametersJsonSchema);
    expect(parametersJsonSchema).toEqual(original);
  });

  it('should convert systemInstruction to system message', () => {
    const body = {
      systemInstruction: { parts: [{ text: 'You are helpful.' }] },
      contents: [],
    };
    const result = mapGeminiToOpenAI(body, 'gpt-4o');
    expect(result.messages[0]).toEqual({ role: 'system', content: 'You are helpful.' });
  });

  it('should convert user messages correctly', () => {
    const body = {
      contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
    };
    const result = mapGeminiToOpenAI(body, 'gpt-4o');
    expect(result.messages[0]).toEqual({ role: 'user', content: 'Hello' });
  });

  it('should convert model role to assistant without injecting empty reasoning_content', () => {
    const body = {
      contents: [{ role: 'model', parts: [{ text: 'Hi there!' }] }],
    };
    const result = mapGeminiToOpenAI(body, 'gpt-4o');
    expect(result.messages[0]).toEqual({ role: 'assistant', content: 'Hi there!' });
    expect('reasoning_content' in result.messages[0]).toBe(false);
  });

  it('joins multi-part systemInstruction with double newline and forwards generation/tool/response_format options', () => {
    const body = {
      systemInstruction: { parts: [{ text: 'Part A' }, { text: '' }, { text: 'Part B' }] },
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      tools: [{ functionDeclarations: [{ name: 'ping', parameters: { type: 'OBJECT', properties: {} } }] }],
      toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['ping'] } },
      generationConfig: {
        temperature: 0.4,
        topP: 0.85,
        seed: 42,
        presencePenalty: 0.2,
        frequencyPenalty: 0.3,
        stopSequences: ['HALT'],
        responseMimeType: 'application/json',
        responseJsonSchema: { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
      },
    } as Parameters<typeof mapGeminiToOpenAI>[0];
    const result = mapGeminiToOpenAI(body, 'gpt-4o') as unknown as Record<string, unknown>;
    expect((result.messages as Array<Record<string, unknown>>)[0]).toEqual({
      role: 'system',
      content: 'Part A\n\nPart B',
    });
    expect(result.top_p).toBe(0.85);
    expect(result.seed).toBe(42);
    expect(result.presence_penalty).toBe(0.2);
    expect(result.frequency_penalty).toBe(0.3);
    expect(result.stop).toEqual(['HALT']);
    expect(result.tool_choice).toEqual({ type: 'function', function: { name: 'ping' } });
    expect(result.response_format).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'response',
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      },
    });

    const jsonOnly = mapGeminiToOpenAI(
      { contents: [], generationConfig: { responseMimeType: 'application/json' } } as never,
      'gpt-4o',
    ) as unknown as Record<string, unknown>;
    expect(jsonOnly.response_format).toEqual({ type: 'json_object' });
  });

  it.each([
    'gpt-5',
    'gpt-5-mini',
    'gpt-5-nano',
    'gpt-5.1',
    'gpt-5.2-codex',
    'gpt-5.5-pro',
    'gpt-6',
    'gpt-6.1-terra',
    'gpt-6.2-astra',
    'gpt-6.2-sol',
    'openai/gpt-6.2-astra',
    'codex-mini',
    'o1',
    'o3-mini',
    'o4-mini',
  ])(
    'uses max_completion_tokens and omits forced temperature for %s',
    (modelId) => {
      const result = mapGeminiToOpenAI(
        { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 1200, temperature: 0.2, topP: 0.9 } } as never,
        modelId,
      ) as unknown as Record<string, unknown>;
      expect(result.max_completion_tokens).toBe(1200);
      expect(result.max_tokens).toBeUndefined();
      expect(result.temperature).toBeUndefined();
      expect(result.top_p).toBeUndefined();
    },
  );

  it('matches bare gpt-4.1 and openai/gpt-4.1 for max_completion_tokens', () => {
    for (const id of ['gpt-4.1', 'openai/gpt-4.1', 'gpt-4.1-mini']) {
      const result = mapGeminiToOpenAI({ contents: [], generationConfig: { maxOutputTokens: 500 } }, id);
      expect(result.max_completion_tokens).toBe(500);
      expect(result.max_tokens).toBeUndefined();
    }
  });

  it('emits empty reasoning_content on deepseek-reasoner tool-call turns only, and normalizes long tool IDs deterministically', () => {
    const longId = 'call_' + 'z'.repeat(70);
    const body = {
      contents: [
        { role: 'user', parts: [{ text: 'run' }] },
        { role: 'model', parts: [{ functionCall: { name: 'ping', id: longId, args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'ping', id: longId, response: 0 } }] },
      ],
    };
    const deepseek = mapGeminiToOpenAI(body, 'deepseek-reasoner');
    expect(deepseek.messages[1].reasoning_content).toBe('');
    expect(deepseek.messages[1].tool_calls![0].id.length).toBeLessThanOrEqual(40);
    expect(deepseek.messages[2].tool_call_id).toBe(deepseek.messages[1].tool_calls![0].id);
    expect(deepseek.messages[2].content).toBe('0');

    const regular = mapGeminiToOpenAI(body, 'gpt-4o');
    expect('reasoning_content' in regular.messages[1]).toBe(false);
  });

  it('should handle functionCall parts as tool_calls', () => {
    const body = {
      contents: [
        {
          role: 'model',
          parts: [
            {
              functionCall: { name: 'search', args: { query: 'test' }, id: 'call_123' },
            },
          ],
        },
      ],
    };
    const result = mapGeminiToOpenAI(body, 'gpt-4o');
    expect(result.messages[0].role).toBe('assistant');
    expect(result.messages[0].content).toBeNull();
    expect(result.messages[0].tool_calls).toHaveLength(1);
    expect(result.messages[0].tool_calls![0].function.name).toBe('search');
  });

  it('preserves assistant text alongside tool calls without exposing thought parts', () => {
    const result = mapGeminiToOpenAI(
      {
        contents: [
          {
            role: 'model',
            parts: [
              { text: 'The previous write failed. ' },
              { text: 'Internal reasoning', thought: true },
              { functionCall: { name: 'write_to_file', id: 'retry-write', args: { TargetFile: '/tmp/retry.txt' } } },
              { text: 'Retrying with the corrected path.' },
            ],
          },
        ],
      },
      'external-model',
    );
    expect(result.messages[0].content).toBe('The previous write failed. Retrying with the corrected path.');
    expect(result.messages[0].reasoning_content).toBe('Internal reasoning');
    expect(result.messages[0].tool_calls).toEqual([
      {
        id: 'retry-write',
        type: 'function',
        function: { name: 'write_to_file', arguments: '{"TargetFile":"/tmp/retry.txt"}' },
      },
    ]);
  });

  it.each([false, true])('replays each tool turn\'s own reasoning after results (parallel: %s)', (parallel) => {
    const firstCalls = [
      { functionCall: { name: 'inspect_file', id: 'inspect-a', args: { path: 'a.txt' } } },
      ...(parallel ? [{ functionCall: { name: 'inspect_file', id: 'inspect-b', args: { path: 'b.txt' } } }] : []),
    ];
    const body = {
      contents: [
        { role: 'user', parts: [{ text: 'Compare the files, then verify the result.' }] },
        {
          role: 'model',
          parts: [{ text: 'Inspect first. ', thought: true }, ...firstCalls, { text: 'Then compare.', thought: true }],
        },
        {
          role: 'user',
          parts: firstCalls.map(({ functionCall }) => ({
            functionResponse: { name: functionCall.name, id: functionCall.id, response: { exists: true } },
          })),
        },
        {
          role: 'model',
          parts: [
            { text: 'The files match. ', thought: true },
            { text: 'Verifying the comparison.' },
            { functionCall: { name: 'verify_result', id: 'verify-1', args: { expected: 'match' } } },
            { text: 'Confirm before finishing.', thought: true },
          ],
        },
        {
          role: 'user',
          parts: [{ functionResponse: { name: 'verify_result', id: 'verify-1', response: { verified: true } } }],
        },
      ],
      tools: [{ functionDeclarations: [{ name: 'inspect_file' }, { name: 'verify_result' }] }],
    };
    const original = structuredClone(body);
    shared.modelReasoningContent.set('other-conversation', 'Unrelated reasoning must not be replayed.');
    const result = mapGeminiToOpenAI(body, 'reasoning-provider', 'this-conversation');
    const assistants = result.messages.filter((message) => message.role === 'assistant');
    expect(assistants.map((message) => message.reasoning_content)).toEqual([
      'Inspect first. Then compare.',
      'The files match. Confirm before finishing.',
    ]);
    expect(assistants.map((message) => message.content)).toEqual([null, 'Verifying the comparison.']);
    expect(assistants.flatMap((message) => message.tool_calls!.map((call) => call.id))).toEqual([
      ...firstCalls.map(({ functionCall }) => functionCall.id), 'verify-1',
    ]);
    expect(result.messages.filter((message) => message.role === 'tool').map((message) => message.tool_call_id))
      .toEqual([...firstCalls.map(({ functionCall }) => functionCall.id), 'verify-1']);
    expect(result.messages).toHaveLength(parallel ? 6 : 5);
    expect(result.tools!.map((tool) => tool.function.name)).toEqual(['inspect_file', 'verify_result']);
    expect(body).toEqual(original);
  });

  it.each([false, true])('keeps tool failure text after all matching tool results (split items: %s)', (splitItems) => {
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
    const result = mapGeminiToOpenAI(body, 'external-model');
    expect(result.messages.slice(1)).toEqual([
      { role: 'tool', tool_call_id: 'write-2', content: '{}' },
      { role: 'tool', tool_call_id: 'write-1', content: '{"error":"Permission denied"}' },
      { role: 'user', content: `${failure}\nCorrect the arguments before retrying.` },
    ]);
    expect(result.messages[0].tool_calls!.map((call) => call.id)).toEqual(['write-1', 'write-2']);
    expect(body).toEqual(original);
  });

  it('should handle paired functionResponse parts as tool messages and reconcile orphans safely', () => {
    const body = {
      contents: [
        { role: 'model', parts: [{ functionCall: { name: 'search', args: {} } }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: { name: 'search', response: 'result data' },
            },
          ],
        },
      ],
    };
    const result = mapGeminiToOpenAI(body, 'gpt-4o');
    expect(result.messages[1].role).toBe('tool');
    expect(result.messages[1].content).toBe('result data');

    // Orphaned functionResponse becomes user text rather than illegal role: 'tool'
    const orphanRes = mapGeminiToOpenAI(
      { contents: [{ role: 'user', parts: [{ functionResponse: { name: 'search', response: false } }] }] },
      'gpt-4o',
    );
    expect(orphanRes.messages[0].role).toBe('user');
    expect(orphanRes.messages[0].content).toContain('false');

    // Unanswered functionCall gets synthetic tool response before next user message
    const unanswered = mapGeminiToOpenAI(
      {
        contents: [
          { role: 'model', parts: [{ functionCall: { name: 'search', id: 'c_orphan', args: {} } }] },
          { role: 'user', parts: [{ text: 'never mind' }] },
        ],
      },
      'gpt-4o',
    );
    expect(unanswered.messages[1]).toMatchObject({ role: 'tool', tool_call_id: 'c_orphan' });
    expect(unanswered.messages[2]).toEqual({ role: 'user', content: 'never mind' });
  });

  it('should include temperature and max_tokens from generationConfig', () => {
    const body = {
      contents: [],
      generationConfig: { temperature: 0.5, maxOutputTokens: 2000 },
    };
    const result = mapGeminiToOpenAI(body, 'gpt-4o');
    expect(result.temperature).toBe(0.5);
    expect(result.max_tokens).toBe(2000);
  });

  it('should use defaults when generationConfig is missing', () => {
    const body = { contents: [] };
    const result = mapGeminiToOpenAI(body, 'gpt-4o');
    expect(result.temperature).toBe(0.7);
    expect(result.max_tokens).toBe(4000);
  });

  it('should convert Gemini tools to OpenAI format', () => {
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
    const result = mapGeminiToOpenAI(body, 'gpt-4o');
    expect(result.tools).toHaveLength(1);
    expect(result.tools![0].type).toBe('function');
    expect(result.tools![0].function.name).toBe('get_weather');
    expect((result.tools![0].function.parameters as Record<string, string>).type).toBe('object');
  });

  it('should include reasoning_content on assistant messages', () => {
    const body = {
      contents: [
        {
          role: 'model',
          parts: [
            { text: 'answer', thought: false },
            { text: 'thinking...', thought: true },
          ],
        },
      ],
    };
    const result = mapGeminiToOpenAI(body, 'deepseek-model');
    const assistant = result.messages.find((m) => m.role === 'assistant')!;
    expect(assistant.content).toBe('answer');
    expect(assistant.reasoning_content).toBe('thinking...');
  });

  it('should handle multiple contents', () => {
    const body = {
      contents: [
        { role: 'user', parts: [{ text: 'Q1' }] },
        { role: 'model', parts: [{ text: 'A1' }] },
        { role: 'user', parts: [{ text: 'Q2' }] },
      ],
    };
    const result = mapGeminiToOpenAI(body, 'gpt-4o');
    expect(result.messages).toHaveLength(3);
    expect(result.messages[0].role).toBe('user');
    expect(result.messages[1].role).toBe('assistant');
    expect(result.messages[2].role).toBe('user');
  });
});

// ─── mapOpenAIToGemini ─────────────────────────────────────────────────────

describe('mapOpenAIToGemini', () => {
  it('preserves a failure explanation beside a retry tool call in a JSON response', () => {
    const explanation = 'The write failed because the tool rejected AbsolutePath. I will retry with TargetFile.';
    const args = { TargetFile: '/tmp/retry.txt', CodeContent: 'hello', Overwrite: false };
    const result = mapOpenAIToGemini(
      {
        choices: [
          {
            message: {
              content: explanation,
              tool_calls: [
                {
                  id: 'retry-write',
                  type: 'function',
                  function: { name: 'write_to_file', arguments: JSON.stringify(args) },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      },
      'external-model',
    );
    expect(result.candidates[0].content.parts).toEqual([
      { text: explanation },
      { functionCall: { name: 'write_to_file', args, id: 'retry-write' } },
    ]);
    expect(result.candidates[0].finishReason).toBe('STOP');
  });

  it('keeps valid write_to_file arguments within the schema sent to the provider', () => {
    const args = { TargetFile: '/workspace/example.txt', CodeContent: 'Hello.', Overwrite: false };
    const parameters = {
      type: 'OBJECT',
      properties: { TargetFile: { type: 'STRING' }, CodeContent: { type: 'STRING' }, Overwrite: { type: 'BOOLEAN' } },
      required: ['TargetFile', 'CodeContent', 'Overwrite'],
      additionalProperties: false,
    };
    const request = mapGeminiToOpenAI(
      {
        contents: [],
        tools: [{ functionDeclarations: [{ name: 'write_to_file', parameters }] }],
      },
      'qwen-test',
    );
    const sentSchema = request.tools![0].function.parameters;
    expect(sentSchema).toMatchObject({
      properties: { TargetFile: { type: 'string' }, CodeContent: { type: 'string' }, Overwrite: { type: 'boolean' } },
      required: parameters.required,
      additionalProperties: false,
    });
    const result = mapOpenAIToGemini(
      {
        choices: [
          {
            message: {
              tool_calls: [
                {
                  id: 'write-call',
                  type: 'function',
                  function: { name: 'write_to_file', arguments: JSON.stringify(args) },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      },
      'qwen-test',
    );
    const call = result.candidates[0].content.parts[0].functionCall!;
    expect(call).toEqual({ name: 'write_to_file', args, id: 'write-call' });
    expect(Object.keys(call.args).sort()).toEqual(Object.keys(sentSchema.properties!).sort());
  });

  it.each(toolArgumentCases)(
    'preserves valid $name arguments without guessing path fields',
    ({ name, args, schemas }) => {
      const result = mapOpenAIToGemini(
        {
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: 'preserved-call',
                    type: 'function',
                    function: { name, arguments: JSON.stringify(args) },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        },
        'external-model',
        schemas,
      );
      expect(result.candidates[0].content.parts[0].functionCall).toEqual({ name, args, id: 'preserved-call' });
    },
  );

  it('should convert simple text response', () => {
    const res = {
      choices: [{ message: { content: 'Hello!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };
    const result = mapOpenAIToGemini(res, 'gpt-4o');
    expect(result.candidates[0].content.parts[0]).toEqual({ text: 'Hello!' });
    expect(result.candidates[0].finishReason).toBe('STOP');
  });

  it('should convert tool_calls to functionCall parts', () => {
    const res = {
      choices: [
        {
          message: {
            tool_calls: [
              {
                id: 'call_1',
                type: 'function' as const,
                function: { name: 'search', arguments: '{"query":"test"}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 },
    };
    const result = mapOpenAIToGemini(res, 'gpt-4o');
    expect(result.candidates[0].finishReason).toBe('STOP');
    expect(result.candidates[0].content.parts[0].functionCall).toBeDefined();
    expect(result.candidates[0].content.parts[0].functionCall!.name).toBe('search');
  });

  it('should parse DSML tool calls from text content', () => {
    const res = {
      choices: [
        {
          message: {
            content:
              'Here is result\n<DSML|invoke name="search_web">\n<DSML|parameter name="query" string="true">news</DSML|parameter>\n</DSML|invoke>',
          },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 },
    };
    const result = mapOpenAIToGemini(res, 'deepseek-v4');
    expect(result.candidates[0].finishReason).toBe('STOP');
    const fcParts = result.candidates[0].content.parts.filter((p) => p.functionCall);
    expect(fcParts.length).toBeGreaterThan(0);
  });

  it.each([
    ['reasoning_content', false],
    ['reasoning', false],
    ['reasoning_content', true],
    ['reasoning', true],
  ] as const)('round-trips %s through a nonstream tool response (DSML: %s)', (field, dsml) => {
    const message = {
      [field]: 'After inspecting the file, verify its checksum.',
      content: dsml
        ? 'Inspecting.\n<DSML|invoke name="inspect_file"><DSML|parameter name="path" string="true">a.txt</DSML|parameter></DSML|invoke>'
        : 'Inspecting.',
      ...(!dsml ? { tool_calls: [{
        id: 'inspect-response', type: 'function' as const,
        function: { name: 'inspect_file', arguments: '{"path":"a.txt"}' },
      }] } : {}),
    };
    const response = { choices: [{ message, finish_reason: dsml ? 'stop' : 'tool_calls' }] };
    const original = structuredClone(response);
    const native = mapOpenAIToGemini(response, 'reasoning-provider').candidates[0];
    expect(native.content.parts.filter((part) => part.thought)).toEqual([
      { text: 'After inspecting the file, verify its checksum.', thought: true },
    ]);
    const toolPart = native.content.parts.find((part) => part.functionCall)!;
    expect(toolPart.functionCall).toMatchObject({ name: 'inspect_file', args: { path: 'a.txt' } });
    if (!dsml) expect(toolPart.functionCall!.id).toBe('inspect-response');
    expect(native.finishReason).toBe('STOP');
    const replay = mapGeminiToOpenAI({ contents: [native.content] }, 'reasoning-provider').messages[0];
    expect(replay.reasoning_content).toBe(message[field]);
    expect(replay.content).toBe('Inspecting.');
    expect(replay.tool_calls![0].function).toEqual({ name: 'inspect_file', arguments: '{"path":"a.txt"}' });
    expect(response).toEqual(original);
  });

  it('should include reasoning_content as thought part', () => {
    const res = {
      choices: [
        {
          message: { content: 'answer', reasoning_content: 'thinking...' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 },
    };
    const result = mapOpenAIToGemini(res, 'deepseek-v4');
    const parts = result.candidates[0].content.parts;
    expect(parts.some((p) => p.thought)).toBe(true);
    expect(parts.some((p) => p.text === 'thinking...')).toBe(true);
    expect(parts.some((p) => p.text === 'answer')).toBe(true);
  });

  it('should handle empty choices gracefully', () => {
    const res = { choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } };
    expect(() => mapOpenAIToGemini(res, 'gpt-4o')).not.toThrow();
  });

  it('should handle missing usage', () => {
    const res = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] };
    const result = mapOpenAIToGemini(res, 'gpt-4o');
    expect(result.usageMetadata).toBeDefined();
    expect(result.usageMetadata!.totalTokenCount).toBe(0);
  });

  it('maps length -> MAX_TOKENS, content_filter -> SAFETY, extracts <think>, ignores code-block DSML, and forwards cached/thought usage', () => {
    const lengthRes = mapOpenAIToGemini(
      {
        choices: [{ message: { content: 'truncated...' }, finish_reason: 'length' }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          prompt_tokens_details: { cached_tokens: 40 },
          completion_tokens_details: { reasoning_tokens: 8 },
        } as never,
      },
      'gpt-4o',
    );
    expect(lengthRes.candidates[0].finishReason).toBe('MAX_TOKENS');
    expect(lengthRes.usageMetadata).toEqual({
      promptTokenCount: 100,
      candidatesTokenCount: 12,
      totalTokenCount: 120,
      cachedContentTokenCount: 40,
      thoughtsTokenCount: 8,
    });

    const filteredRes = mapOpenAIToGemini(
      { choices: [{ message: { content: 'blocked' }, finish_reason: 'content_filter' }] },
      'gpt-4o',
    );
    expect(filteredRes.candidates[0].finishReason).toBe('SAFETY');

    const inlineThink = mapOpenAIToGemini(
      {
        choices: [
          {
            message: {
              content:
                '<think>Internal reasoning step</think>\n```xml\n<DSML|invoke name="fake"></DSML|invoke>\n```\nFinal answer',
            },
            finish_reason: 'stop',
          },
        ],
      },
      'qwen3',
    );
    expect(inlineThink.candidates[0].content.parts).toEqual([
      { text: 'Internal reasoning step', thought: true },
      { text: '```xml\n<DSML|invoke name="fake"></DSML|invoke>\n```\nFinal answer' },
    ]);
  });
});

// ─── mapOpenAIChunkToGemini (Streaming) ────────────────────────────────────

describe('mapOpenAIChunkToGemini', () => {
  describe.each(['tool_calls', 'stop'])('when finishing with %s', (finishReason) => {
    it.each(toolArgumentCases)('preserves fragmented $name arguments', ({ name, args, schemas }) => {
      const streamKey = `preserve-${finishReason}-${name}`;
      const serialized = JSON.stringify(args);
      const fragments = [serialized.slice(0, 9), serialized.slice(9, 31), serialized.slice(31)];
      for (const [index, fragment] of fragments.entries()) {
        const result = mapOpenAIChunkToGemini(
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      ...(index === 0 ? { id: 'fragmented-call' } : {}),
                      function: { ...(index === 0 ? { name } : {}), arguments: fragment },
                    },
                  ],
                },
              },
            ],
          },
          'external-model',
          streamKey,
          schemas,
        );
        expect(result).toBeNull();
      }
      const result = mapOpenAIChunkToGemini(
        { choices: [{ delta: {}, finish_reason: finishReason }] },
        'external-model',
        streamKey,
        schemas,
      );
      expect(result?.finishReason).toBe('STOP');
      expect(result?.content.parts).toEqual([{ functionCall: { name, args, id: 'fragmented-call' } }]);
      expect(shared.activeStreamContexts.has(streamKey)).toBe(false);
    });
  });

  it('should return text delta chunk', () => {
    const chunk = {
      id: 'stream_1',
      choices: [{ delta: { content: 'Hello' }, index: 0 }],
    };
    const result = mapOpenAIChunkToGemini(chunk, 'gpt-4o');
    expect(result).not.toBeNull();
    expect(result!.content.parts[0]).toEqual({ text: 'Hello' });
  });

  it('should return reasoning delta as thought part', () => {
    const chunk = {
      id: 'stream_1',
      choices: [{ delta: { reasoning_content: 'thinking...' }, index: 0 }],
    };
    const result = mapOpenAIChunkToGemini(chunk, 'deepseek-v4');
    expect(result).not.toBeNull();
    expect(result!.content.parts[0]).toEqual({ text: 'thinking...', thought: true });
  });

  it('should accumulate and emit tool calls on finish_reason tool_calls', () => {
    // Accumulate tool call fragments
    mapOpenAIChunkToGemini(
      {
        id: 'stream_tc',
        choices: [
          {
            delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search', arguments: '{"q"' } }] },
            index: 0,
          },
        ],
      },
      'gpt-4o',
    );
    mapOpenAIChunkToGemini(
      {
        id: 'stream_tc',
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"test"}' } }] }, index: 0 }],
      },
      'gpt-4o',
    );

    // Final chunk with tool_calls finish
    const result = mapOpenAIChunkToGemini(
      {
        id: 'stream_tc',
        choices: [{ delta: {}, finish_reason: 'tool_calls', index: 0 }],
      },
      'gpt-4o',
    );
    expect(result).not.toBeNull();
    expect(result!.finishReason).toBe('STOP');
  });

  it('should handle stop finish with pending tool calls', () => {
    mapOpenAIChunkToGemini(
      {
        id: 'stream_stop_tc',
        choices: [
          {
            delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"path":"/f"}' } }] },
            index: 0,
          },
        ],
      },
      'gpt-4o',
    );

    const result = mapOpenAIChunkToGemini(
      {
        id: 'stream_stop_tc',
        choices: [{ delta: {}, finish_reason: 'stop', index: 0 }],
      },
      'gpt-4o',
    );
    expect(result).not.toBeNull();
    // If tool calls were pending, they should be emitted
  });

  it('should handle stop finish with no pending state', () => {
    const result = mapOpenAIChunkToGemini(
      {
        id: 'stream_clean',
        choices: [{ delta: { content: 'done' }, finish_reason: 'stop', index: 0 }],
      },
      'gpt-4o',
    );
    expect(result).not.toBeNull();
    expect(result!.finishReason).toBe('STOP');
  });

  it('should return null for empty choice', () => {
    const chunk = { id: 'empty', choices: [] };
    const result = mapOpenAIChunkToGemini(chunk, 'gpt-4o');
    expect(result).toBeNull();
  });

  it('emits DSML calls only after the upstream finishes', () => {
    const dsmlText =
      'Result:\n<DSML|invoke name="run_command">\n<DSML|parameter name="CommandLine" string="true">ls</DSML|parameter>\n</DSML|invoke>';
    const chunk = {
      id: 'stream_dsml',
      choices: [{ delta: { content: dsmlText }, index: 0 }],
    };
    expect(mapOpenAIChunkToGemini(chunk, 'deepseek-v4', 'stream_dsml', new Map())?.content.parts).toEqual([
      { text: 'Result:\n' },
    ]);
    const result = mapOpenAIChunkToGemini(
      { id: 'stream_dsml', choices: [{ delta: {}, finish_reason: 'stop' }] },
      'deepseek-v4',
      'stream_dsml',
      new Map(),
    );
    expect(result?.finishReason).toBe('STOP');
    expect(result?.content.parts).toEqual([{ functionCall: { name: 'run_command', args: { CommandLine: 'ls' } } }]);
    expect(shared.activeStreamContexts.has('stream_dsml')).toBe(false);
  });

  it.each(['stop', 'tool_calls'])('retains split parallel DSML calls until terminal %s', (finishReason) => {
    const streamKey = `parallel-dsml-${finishReason}`;
    const first =
      '<DSML|tool_calls><DSML|invoke name="first"><DSML|parameter name="x" string="true">1</DSML|parameter></DSML|invoke><DSML|invoke name="second"><DSML|parameter name="y" string="true">';
    const second = '2</DSML|parameter></DSML|invoke></DSML|tool_calls>';
    expect(
      mapOpenAIChunkToGemini({ choices: [{ delta: { content: first } }] }, 'test', streamKey, new Map()),
    ).toBeNull();
    expect(
      mapOpenAIChunkToGemini({ choices: [{ delta: { content: second } }] }, 'test', streamKey, new Map()),
    ).toBeNull();
    const result = mapOpenAIChunkToGemini(
      { choices: [{ delta: {}, finish_reason: finishReason }] },
      'test',
      streamKey,
      new Map(),
    );
    expect(result?.finishReason).toBe('STOP');
    expect(result?.content.parts).toEqual([
      { functionCall: { name: 'first', args: { x: '1' } } },
      { functionCall: { name: 'second', args: { y: '2' } } },
    ]);
    expect(shared.activeStreamContexts.has(streamKey)).toBe(false);
  });

  it('buffers a split DSML marker without duplicating earlier text', () => {
    const key = 'partial-marker';
    expect(
      mapOpenAIChunkToGemini({ choices: [{ delta: { content: 'Checking now. ' } }] }, 'test', key)?.content.parts,
    ).toEqual([{ text: 'Checking now. ' }]);
    expect(mapOpenAIChunkToGemini({ choices: [{ delta: { content: '<DS' } }] }, 'test', key)).toBeNull();
    expect(
      mapOpenAIChunkToGemini({ choices: [{ delta: { content: 'ML|invoke name="lookup">' } }] }, 'test', key),
    ).toBeNull();
    const result = mapOpenAIChunkToGemini(
      { choices: [{ delta: { content: '</DSML|invoke>' }, finish_reason: 'stop' }] },
      'test',
      key,
      new Map(),
    );
    expect(result?.content.parts).toEqual([{ functionCall: { name: 'lookup', args: {} } }]);
    expect(result?.finishReason).toBe('STOP');
  });

  it.each(['reasoning_content', 'reasoning'])(
    'preserves terminal %s and completed tool arguments in one candidate',
    (field) => {
      const key = `terminal-${field}`;
      mapOpenAIChunkToGemini(
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'terminal-reasoning-call', function: { name: 'lookup', arguments: '{"x":' } },
                ],
              },
            },
          ],
        },
        'test',
        key,
        new Map(),
      );
      const result = mapOpenAIChunkToGemini(
        {
          choices: [
            {
              delta: { [field]: 'The tool is ready.', tool_calls: [{ index: 0, function: { arguments: '1}' } }] },
              finish_reason: 'tool_calls',
            },
          ],
        },
        'test',
        key,
        new Map(),
      );
      expect(result?.finishReason).toBe('STOP');
      expect(result?.content.parts).toEqual([
        { text: 'The tool is ready.', thought: true },
        { functionCall: { name: 'lookup', args: { x: 1 }, id: 'terminal-reasoning-call' } },
      ]);
      expect(shared.activeStreamContexts.has(key)).toBe(false);
    },
  );

  it('flushes a possible DSML marker that turns out to be ordinary text', () => {
    const key = 'ordinary-marker-prefix';
    expect(mapOpenAIChunkToGemini({ choices: [{ delta: { content: 'Use <' } }] }, 'test', key)?.content.parts).toEqual([
      { text: 'Use ' },
    ]);
    expect(
      mapOpenAIChunkToGemini({ choices: [{ delta: { content: 'div> elements' } }] }, 'test', key)?.content.parts,
    ).toEqual([{ text: '<div> elements' }]);
    expect(
      mapOpenAIChunkToGemini({ choices: [{ delta: { content: ' <DS' }, finish_reason: 'stop' }] }, 'test', key)?.content
        .parts,
    ).toEqual([{ text: ' <DS' }]);
  });

  it('keeps 0-arg tool calls, handles missing tc.index, maps length/content_filter, and emits usageMetadata from choices:[] chunk', () => {
    const sk = 'oa-parity-stream';
    // Missing tc.index on parallel tool calls with 0-arg empty arguments
    expect(
      mapOpenAIChunkToGemini(
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { id: 'c_zero', function: { name: 'list_accounts', arguments: '' } },
                  { id: 'c_two', function: { name: 'ping', arguments: '{"ok":' } },
                ],
              },
            },
          ],
        },
        'gpt-4o',
        sk,
      ),
    ).toBeNull();
    expect(
      mapOpenAIChunkToGemini(
        { choices: [{ delta: { tool_calls: [{ function: { arguments: 'true}' } }] } }] },
        'gpt-4o',
        sk,
      ),
    ).toBeNull();

    const finishRes = mapOpenAIChunkToGemini(
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      'gpt-4o',
      sk,
    );
    expect(finishRes?.finishReason).toBe('STOP');
    expect(finishRes?.content.parts).toEqual([
      { functionCall: { name: 'list_accounts', args: {}, id: 'c_zero' } },
      { functionCall: { name: 'ping', args: { ok: true }, id: 'c_two' } },
    ]);

    // Trailing usage-only chunk with choices: []
    const usageOnly = mapOpenAIChunkToGemini(
      {
        choices: [],
        model: 'gpt-4o',
        usage: {
          prompt_tokens: 50,
          completion_tokens: 10,
          total_tokens: 60,
          prompt_cache_hit_tokens: 25,
          completion_tokens_details: { reasoning_tokens: 4 },
        } as never,
      },
      'gpt-4o',
      sk,
    ) as unknown as Record<string, unknown>;
    expect(usageOnly).not.toBeNull();
    expect(usageOnly.usageMetadata).toEqual({
      promptTokenCount: 50,
      candidatesTokenCount: 6,
      totalTokenCount: 60,
      cachedContentTokenCount: 25,
      thoughtsTokenCount: 4,
    });
    expect(usageOnly.modelVersion).toBe('gpt-4o');

    // length and content_filter in stream
    expect(
      mapOpenAIChunkToGemini({ choices: [{ delta: { content: 'cut' }, finish_reason: 'length' }] }, 'gpt-4o', 'sk-len')
        ?.finishReason,
    ).toBe('MAX_TOKENS');
    expect(
      mapOpenAIChunkToGemini(
        { choices: [{ delta: { content: 'unsafe' }, finish_reason: 'content_filter' }] },
        'gpt-4o',
        'sk-cf',
      )?.finishReason,
    ).toBe('SAFETY');
  });

  it('does not freeze on non-invoke <DSML| or code-block DSML and streams inline <think>...</think>', () => {
    const sk1 = 'dsml-no-freeze';
    const r1 = mapOpenAIChunkToGemini(
      { choices: [{ delta: { content: 'See <DSML|other> and ```xml\n<DSML|invoke name="x"></DSML|invoke>\n``` now.' } }] },
      'deepseek',
      sk1,
    );
    expect(r1?.content.parts).toEqual([
      { text: 'See <DSML|other> and ```xml\n<DSML|invoke name="x"></DSML|invoke>\n``` now.' },
    ]);

    const sk2 = 'inline-think-stream';
    expect(mapOpenAIChunkToGemini({ choices: [{ delta: { content: '<thi' } }] }, 'qwen3', sk2)).toBeNull();
    expect(mapOpenAIChunkToGemini({ choices: [{ delta: { content: 'nk>plan ' } }] }, 'qwen3', sk2)?.content.parts).toEqual([
      { text: 'plan ', thought: true },
    ]);
    expect(
      mapOpenAIChunkToGemini({ choices: [{ delta: { content: 'done</think>Hello' } }] }, 'qwen3', sk2)?.content.parts,
    ).toEqual([{ text: 'done', thought: true }, { text: 'Hello' }]);
  });

  it('decodes UTF-8 base64 text/code attachments while falling back on binary/invalid inlineData (R2)', () => {
    const tsCode = 'export type User = { id: string };\n';
    const pyCode = 'def add(a, b):\n    return a + b\n';
    const jsonText = '{"service":"proxy","v":2}';
    const txtText = 'Xin chào thế giới';
    const nulPayload = Buffer.from('abc\0def', 'utf8').toString('base64');

    const mapped = mapGeminiToOpenAI(
      {
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'text/x-typescript; charset=utf-8', data: Buffer.from(tsCode).toString('base64') } },
              { inlineData: { mimeType: 'text/x-python', data: Buffer.from(pyCode).toString('base64') } },
              { inlineData: { mimeType: 'application/json', data: Buffer.from(jsonText).toString('base64') } },
              { inlineData: { mimeType: 'text/plain', data: Buffer.from(txtText).toString('base64') } },
              { inlineData: { mimeType: 'application/octet-stream', data: Buffer.from('bytes').toString('base64') } },
              { inlineData: { mimeType: 'application/pdf', data: 'JVBERi0x' } },
              { inlineData: { mimeType: 'text/plain', data: 'bad***base64' } },
              { inlineData: { mimeType: 'text/plain', data: nulPayload } },
            ],
          },
        ],
      },
      'gpt-4o',
    );

    const msgContent = mapped.messages[0].content as string;
    expect(msgContent).toContain(`[Attached file (text/x-typescript)]\n${tsCode}`);
    expect(msgContent).toContain(`[Attached file (text/x-python)]\n${pyCode}`);
    expect(msgContent).toContain(`[Attached file (application/json)]\n${jsonText}`);
    expect(msgContent).toContain(`[Attached file (text/plain)]\n${txtText}`);
    expect(msgContent).toContain('[Inline data: application/octet-stream');
    expect(msgContent).toContain('[Inline data: application/pdf');
    expect(msgContent).toContain('[Inline data: text/plain');
  });

  it('normalizes Protobuf numeric schema types in mapGeminiToOpenAI tool declarations', () => {
    const mapped = mapGeminiToOpenAI(
      {
        contents: [{ role: 'user', parts: [{ text: 'run' }] }],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'run_command',
                description: 'Run shell command',
                parameters: {
                  type: 6,
                  properties: {
                    CommandLine: { type: 1 },
                    TimeoutSec: { type: 2 },
                    WaitMsBeforeAsync: { type: 3 },
                    IsDaemon: { type: 4 },
                    Args: { type: 5, items: { type: 1 } },
                    Extra: { type: 0 },
                  },
                  required: ['CommandLine', 'WaitMsBeforeAsync'],
                },
              },
            ],
          },
        ],
      },
      'deepseek-v4.1-flash-free',
    );
    const params = mapped.tools?.[0].function.parameters as Record<string, unknown>;
    expect(params.type).toBe('object');
    const props = params.properties as Record<string, Record<string, unknown>>;
    expect(props.CommandLine.type).toBe('string');
    expect(props.TimeoutSec.type).toBe('number');
    expect(props.WaitMsBeforeAsync.type).toBe('integer');
    expect(props.IsDaemon.type).toBe('boolean');
    expect(props.Args).toEqual({ type: 'array', items: { type: 'string' } });
    expect(props.Extra).not.toHaveProperty('type');
  });

  it('parses fullwidth <｜DSML｜function_calls> blocks in non-streaming and split streaming responses', () => {
    const schema = new Map([
      ['run_command', { type: 'object', properties: { CommandLine: { type: 'string' }, WaitMsBeforeAsync: { type: 'integer' } } }],
    ]);
    const fullwidthResponse = {
      choices: [
        {
          message: {
            role: 'assistant',
            content:
              'Running check.\n<｜DSML｜function_calls>\n<｜DSML｜invoke name="run_command">\n<｜DSML｜parameter name="CommandLine" string="true">echo ok</｜DSML｜parameter>\n<｜DSML｜parameter name="WaitMsBeforeAsync" string="false">5000</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>',
          },
          finish_reason: 'stop',
        },
      ],
    };
    const nonStream = mapOpenAIToGemini(fullwidthResponse, 'deepseek-v4', schema);
    expect(nonStream.candidates[0].content.parts).toEqual([
      { text: 'Running check.' },
      { functionCall: { name: 'run_command', args: { CommandLine: 'echo ok', WaitMsBeforeAsync: 5000 } } },
    ]);

    const sk = 'fullwidth-dsml-stream';
    expect(
      mapOpenAIChunkToGemini({ choices: [{ delta: { content: 'Starting. ' } }] }, 'deepseek-v4', sk, schema)?.content.parts,
    ).toEqual([{ text: 'Starting. ' }]);
    expect(
      mapOpenAIChunkToGemini({ choices: [{ delta: { content: '<｜DS' } }] }, 'deepseek-v4', sk, schema),
    ).toBeNull();
    expect(
      mapOpenAIChunkToGemini(
        {
          choices: [
            {
              delta: {
                content:
                  'ML｜invoke name="run_command"><｜DSML｜parameter name="WaitMsBeforeAsync" string="true">8000</｜DSML｜parameter></｜DSML｜invoke>',
              },
            },
          ],
        },
        'deepseek-v4',
        sk,
        schema,
      ),
    ).toBeNull();
    const terminal = mapOpenAIChunkToGemini(
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
      'deepseek-v4',
      sk,
      schema,
    );
    expect(terminal?.content.parts).toEqual([
      { functionCall: { name: 'run_command', args: { WaitMsBeforeAsync: 8000 } } },
    ]);
    expect(terminal?.finishReason).toBe('STOP');
  });

  it('converts Protobuf numeric schema types (including read_file type 3) on gpt-6.2-sol for Codex compatibility', () => {
    const mapped = mapGeminiToOpenAI(
      {
        contents: [{ role: 'user', parts: [{ text: 'Read SKILL.md' }] }],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'read_file',
                description: 'Read a file',
                parameters: {
                  type: 6,
                  properties: {
                    Path: { type: 1 },
                    StartLine: { anyOf: [{ type: 3 }, { type: 'NULL' }] },
                    EndLine: { type: 3 },
                    ByteOffset: { type: 3 },
                  },
                  required: ['Path'],
                } as never,
              },
            ],
          },
        ],
      },
      'gpt-6.2-sol',
    );
    const params = mapped.tools?.[0].function.parameters as Record<string, unknown>;
    const props = params.properties as Record<string, Record<string, unknown>>;
    expect(params.type).toBe('object');
    expect(props.Path).toEqual({ type: 'string' });
    expect(props.StartLine).toEqual({ anyOf: [{ type: 'integer' }, { type: 'null' }] });
    expect(props.EndLine).toEqual({ type: 'integer' });
    expect(props.ByteOffset).toEqual({ type: 'integer' });
  });

  it('resolves undeclared OpenCode shell alias to run_command without corrupting translatedToolCalls replay', () => {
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

    const nonStream = mapOpenAIToGemini(
      {
        choices: [
          {
            message: {
              reasoning_content: 'Need to list files.',
              tool_calls: [
                {
                  id: 'call_shell_1',
                  type: 'function',
                  function: {
                    name: 'shell',
                    arguments: JSON.stringify({
                      command: 'Get-ChildItem',
                      description: 'List repo',
                      timeout: 120000,
                    }),
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      },
      'deepseek-v4.1-flash-free',
      schemas,
    );
    expect(nonStream.candidates[0].content.parts).toEqual([
      { text: 'Need to list files.', thought: true },
      {
        functionCall: {
          name: 'run_command',
          id: 'call_shell_1',
          args: {
            CommandLine: 'Get-ChildItem',
            toolSummary: 'List repo',
            WaitMsBeforeAsync: 10000,
          },
        },
      },
    ]);
    expect(shared.translatedToolCalls.size).toBe(0);

    const sk = 'shell-alias-stream';
    expect(
      mapOpenAIChunkToGemini(
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_shell_stream',
                    function: { name: 'shell', arguments: '{"command":"npm test"' },
                  },
                ],
              },
            },
          ],
        },
        'deepseek-v4.1-flash-free',
        sk,
        schemas,
      ),
    ).toBeNull();
    const terminal = mapOpenAIChunkToGemini(
      {
        choices: [
          {
            delta: { tool_calls: [{ index: 0, function: { arguments: ',"timeout":250}' } }] },
            finish_reason: 'tool_calls',
          },
        ],
      },
      'deepseek-v4.1-flash-free',
      sk,
      schemas,
    );
    expect(terminal?.content.parts).toEqual([
      {
        functionCall: {
          name: 'run_command',
          id: 'call_shell_stream',
          args: {
            CommandLine: 'npm test',
            WaitMsBeforeAsync: 500,
            toolSummary: 'Run shell command',
          },
        },
      },
    ]);
    expect(shared.translatedToolCalls.has('call_shell_stream')).toBe(false);

    const replayed = mapGeminiToOpenAI(
      {
        contents: [
          {
            role: 'model',
            parts: terminal!.content.parts,
          },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'run_command',
                  id: 'call_shell_stream',
                  response: { output: 'ok' },
                },
              },
            ],
          },
        ],
      },
      'deepseek-v4.1-flash-free',
    );
    expect(replayed.messages[0].tool_calls?.[0].function.name).toBe('run_command');
    expect(JSON.parse(replayed.messages[0].tool_calls![0].function.arguments)).toEqual({
      CommandLine: 'npm test',
      WaitMsBeforeAsync: 500,
      toolSummary: 'Run shell command',
    });
  });

  it('parses ASCII <|DSML|function_calls> without leaking tags while leaving ordinary <|other> and fenced DSML untouched', () => {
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

    const nonStream = mapOpenAIToGemini(
      {
        choices: [
          {
            message: {
              content:
                'Checking now.\n<|DSML|function_calls>\n<|DSML|invoke name="shell">\n<|DSML|parameter name="command" string="true">echo hi</|DSML|parameter>\n</|DSML|invoke>\n</|DSML|function_calls>',
            },
            finish_reason: 'stop',
          },
        ],
      },
      'deepseek-v4',
      schemas,
    );
    expect(nonStream.candidates[0].content.parts).toEqual([
      { text: 'Checking now.' },
      {
        functionCall: {
          name: 'run_command',
          args: {
            CommandLine: 'echo hi',
            WaitMsBeforeAsync: 5000,
            toolSummary: 'Run shell command',
          },
        },
      },
    ]);

    const sk = 'ascii-dsml-stream';
    expect(
      mapOpenAIChunkToGemini({ choices: [{ delta: { content: 'Checking. ' } }] }, 'deepseek-v4', sk, schemas)?.content
        .parts,
    ).toEqual([{ text: 'Checking. ' }]);
    expect(
      mapOpenAIChunkToGemini({ choices: [{ delta: { content: '<|DS' } }] }, 'deepseek-v4', sk, schemas),
    ).toBeNull();
    expect(
      mapOpenAIChunkToGemini(
        {
          choices: [
            {
              delta: {
                content:
                  'ML|function_calls><|DSML|invoke name="shell"><|DSML|parameter name="command" string="true">dir</|DSML|parameter></|DSML|invoke></|DSML|function_calls>',
              },
            },
          ],
        },
        'deepseek-v4',
        sk,
        schemas,
      ),
    ).toBeNull();
    const fin = mapOpenAIChunkToGemini({ choices: [{ delta: {}, finish_reason: 'stop' }] }, 'deepseek-v4', sk, schemas);
    expect(fin?.content.parts).toEqual([
      {
        functionCall: {
          name: 'run_command',
          args: {
            CommandLine: 'dir',
            WaitMsBeforeAsync: 5000,
            toolSummary: 'Run shell command',
          },
        },
      },
    ]);

    // Ordinary <|other> and code-fenced <|DSML|invoke> must pass through cleanly.
    const ordinary = mapOpenAIChunkToGemini(
      {
        choices: [
          {
            delta: {
              content: 'See <|other> and ```xml\n<|DSML|invoke name="x"></|DSML|invoke>\n```',
            },
            finish_reason: 'stop',
          },
        ],
      },
      'deepseek-v4',
      'ascii-dsml-ordinary',
      schemas,
    );
    expect(ordinary?.content.parts).toEqual([
      { text: 'See <|other> and ```xml\n<|DSML|invoke name="x"></|DSML|invoke>\n```' },
    ]);
  });

  it('emits simultaneous reasoning_content + content in one chunk and extracts <think> after whitespace-only reasoning', () => {
    const simultaneous = mapOpenAIChunkToGemini(
      {
        choices: [{ delta: { reasoning_content: 'plan ', content: 'Answer' } }],
      },
      'deepseek-v4.1-flash-free',
      'simultaneous-reasoning-content',
    );
    expect(simultaneous?.content.parts).toEqual([{ text: 'plan ', thought: true }, { text: 'Answer' }]);

    const sk = 'whitespace-reasoning-then-think';
    expect(
      mapOpenAIChunkToGemini({ choices: [{ delta: { reasoning_content: '   ' } }] }, 'deepseek-v4.1-flash-free', sk)
        ?.content.parts,
    ).toEqual([{ text: '   ', thought: true }]);
    expect(
      mapOpenAIChunkToGemini(
        { choices: [{ delta: { content: '<think>deep</think>\nFinal' }, finish_reason: 'stop' }] },
        'deepseek-v4.1-flash-free',
        sk,
      )?.content.parts,
    ).toEqual([{ text: 'deep', thought: true }, { text: 'Final' }]);
  });

  it('maps OmniRoute top-level cached_tokens and reasoning_tokens in streaming and non-streaming OpenAI responses', () => {
    const usage = {
      prompt_tokens: 1000,
      completion_tokens: 200,
      total_tokens: 1200,
      cached_tokens: 800,
      reasoning_tokens: 120,
    };
    const nonStream = mapOpenAIToGemini(
      {
        choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }],
        usage: usage as never,
      },
      'deepseek-v4.1-flash-free',
    );
    expect(nonStream.usageMetadata).toEqual({
      promptTokenCount: 1000,
      candidatesTokenCount: 80,
      totalTokenCount: 1200,
      cachedContentTokenCount: 800,
      thoughtsTokenCount: 120,
    });

    const streamUsage = mapOpenAIChunkToGemini(
      {
        choices: [],
        usage: usage as never,
      },
      'deepseek-v4.1-flash-free',
      'omniroute-top-level-usage',
    );
    expect(streamUsage?.usageMetadata).toEqual({
      promptTokenCount: 1000,
      candidatesTokenCount: 80,
      totalTokenCount: 1200,
      cachedContentTokenCount: 800,
      thoughtsTokenCount: 120,
    });
  });

  it('flushes truncated DSML on finish_reason=length, keeps later invokes past unclosed parameter fences, and drops empty usage chunks', () => {
    const truncated = mapOpenAIChunkToGemini(
      {
        choices: [
          {
            delta: { content: 'Inspecting workspace...\n<|DSML|invoke name="run_command"><|DSML|parameter name="command">ls' },
            finish_reason: 'length',
          },
        ],
      },
      'deepseek-v4.1-flash-free',
      'truncated-dsml-length',
    );
    expect(truncated?.finishReason).toBe('MAX_TOKENS');
    expect(truncated?.content.parts).toEqual([
      { text: 'Inspecting workspace...\n<|DSML|invoke name="run_command"><|DSML|parameter name="command">ls' },
    ]);

    const schemas = new Map<string, unknown>([
      [
        'write_file',
        { type: 'object', properties: { Path: { type: 'string' }, Content: { type: 'string' } }, required: ['Path', 'Content'] },
      ],
      [
        'read_file',
        { type: 'object', properties: { Path: { type: 'string' } }, required: ['Path'] },
      ],
    ]);
    const multiInvokeWithUnclosedFence = mapOpenAIToGemini(
      {
        choices: [
          {
            message: {
              content:
                '<|DSML|function_calls>' +
                '<|DSML|invoke name="write_file"><|DSML|parameter name="filePath" string="true">/a.md</|DSML|parameter><|DSML|parameter name="content" string="true">Example:\n```ts\nconst a = 1;\n</|DSML|parameter></|DSML|invoke>' +
                '<|DSML|invoke name="read_file"><|DSML|parameter name="filePath" string="true">/b.ts</|DSML|parameter></|DSML|invoke>' +
                '</|DSML|function_calls>',
            },
            finish_reason: 'stop',
          },
        ],
      },
      'deepseek-v4.1-flash-free',
      schemas,
    );
    expect(multiInvokeWithUnclosedFence.candidates[0].content.parts).toEqual([
      {
        functionCall: {
          name: 'write_file',
          args: { Path: '/a.md', Content: 'Example:\n```ts\nconst a = 1;' },
        },
      },
      {
        functionCall: {
          name: 'read_file',
          args: { Path: '/b.ts' },
        },
      },
    ]);

    expect(
      mapOpenAIChunkToGemini({ choices: [], usage: {} as never }, 'deepseek-v4.1-flash-free', 'empty-usage-chunk'),
    ).toBeNull();
  });
});
