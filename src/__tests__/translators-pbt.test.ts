/**
 * Unit & Property-Based Tests for translators, URL normalizers, shared utils, and request options.
 * Uses a zero-dependency deterministic seeded PRNG (Mulberry32) with counterexample shrinking.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import * as shared from '../proxy/shared';
import { mapGeminiToGoogle, mapGoogleChunkToGemini, getGoogleApiUrl } from '../proxy/translators/google';
import { getOllamaApiUrl } from '../proxy/translators/ollama';
import { getProviderHeaders, getProviderUrl, getTranslator } from '../proxy/registry';
import * as utils from '../proxy/translators/utils';
import { mapGeminiToAnthropic, mapAnthropicChunkToGemini } from '../proxy/translators/anthropic';
import { mapGeminiToOpenAI, mapOpenAIToGemini, mapOpenAIChunkToGemini } from '../proxy/translators/openai';
import { ReasoningReplayCache, type ReasoningReplayModel } from '../proxy/reasoningReplay';
import {
  applyRequestOptions,
  estimateRequestTokens,
  parseRetryAfter,
  trimContext,
  type GeminiBody,
} from '../proxy/requestOptions';
import type { CustomModel } from '../proxy';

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

// ─── Slice 2: Google, Ollama, Registry ────────────────────────────────────

describe('Google translator parity fixes', () => {
  it('strips labels and routing metadata in mapGeminiToGoogle', () => {
    const input = {
      model: 'models/gemini-2.5-pro',
      modelId: 'gemini-2.5-pro',
      model_id: 'gemini-2.5-pro',
      stream: true,
      sessionId: 'sess-1',
      conversationId: 'conv-1',
      labels: { cascade_id: 'abc' },
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    };
    const snapshot = structuredClone(input);
    const out = mapGeminiToGoogle(input, 'gemini-2.5-pro') as Record<string, unknown>;
    expect(out.labels).toBeUndefined();
    expect(out.model).toBeUndefined();
    expect(out.modelId).toBeUndefined();
    expect(out.model_id).toBeUndefined();
    expect(out.stream).toBeUndefined();
    expect(out.sessionId).toBeUndefined();
    expect(out.conversationId).toBeUndefined();
    expect(out.contents).toEqual(input.contents);
    expect(input).toEqual(snapshot);
  });

  it('handles malformed percent-encoding in getGoogleApiUrl without throwing URIError', () => {
    expect(() =>
      getGoogleApiUrl('https://generativelanguage.googleapis.com/v1beta/models/bad%ZZmodel:generateContent', '', false),
    ).not.toThrow();
    expect(
      getGoogleApiUrl('https://generativelanguage.googleapis.com/v1beta/models/bad%ZZmodel:generateContent', '', false),
    ).toContain(':generateContent');
  });

  it('preserves metadata fields in Google streaming chunks (with parts, finishReason-only, and usage-only)', () => {
    const usageMetadata = { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 };
    const groundingMetadata = { webSearchQueries: ['vitest'] };
    const citationMetadata = { citationSources: [{ uri: 'https://example.com' }] };
    const urlContextMetadata = { urlMetadata: [{ retrievedUrl: 'https://example.com' }] };
    const promptFeedback = { blockReason: 'SAFETY' };

    const withParts = mapGoogleChunkToGemini(
      {
        candidates: [
          {
            content: { parts: [{ text: 'answer' }], role: 'model' },
            finishReason: 'STOP',
            index: 0,
            groundingMetadata,
            citationMetadata,
            urlContextMetadata,
          },
        ],
        usageMetadata,
        promptFeedback,
        modelVersion: 'gemini-2.5-pro',
      },
      'gemini-2.5-pro',
    ) as Record<string, unknown>;
    expect(withParts.usageMetadata).toEqual(usageMetadata);
    expect(withParts.groundingMetadata).toEqual(groundingMetadata);
    expect(withParts.citationMetadata).toEqual(citationMetadata);
    expect(withParts.urlContextMetadata).toEqual(urlContextMetadata);
    expect(withParts.promptFeedback).toEqual(promptFeedback);
    expect(withParts.modelVersion).toBe('gemini-2.5-pro');

    const usageOnly = mapGoogleChunkToGemini(
      {
        candidates: [],
        usageMetadata,
        modelVersion: 'gemini-2.5-pro',
      },
      'gemini-2.5-pro',
    ) as Record<string, unknown>;
    expect(usageOnly).not.toBeNull();
    expect(usageOnly.usageMetadata).toEqual(usageMetadata);
    expect(usageOnly.modelVersion).toBe('gemini-2.5-pro');
  });
});

describe('Ollama & Registry wiring', () => {
  it('preserves https://localhost, collapses multiple trailing slashes, and preserves query params', () => {
    expect(getOllamaApiUrl('https://localhost')).toBe('https://localhost/v1/chat/completions');
    expect(getOllamaApiUrl('https://localhost///?token=abc')).toBe('https://localhost/v1/chat/completions?token=abc');
    expect(getOllamaApiUrl('http://localhost///?token=abc')).toBe('http://localhost:11434/v1/chat/completions?token=abc');
    expect(getOllamaApiUrl('http://localhost:11434/v1///?k=1')).toBe('http://localhost:11434/v1/chat/completions?k=1');
    expect(getOllamaApiUrl('http://10.0.0.5:11434/api/generate')).toBe('http://10.0.0.5:11434/api/generate');
  });

  it('wires getOllamaApiUrl via registry for ollama provider and sets decompression-compatible Accept-Encoding', () => {
    const translator = getTranslator('ollama');
    expect(getProviderUrl('http://localhost///?k=1', 'llama3.2:latest', false, translator)).toBe(
      'http://localhost:11434/v1/chat/completions?k=1',
    );
    expect(getProviderUrl('https://localhost/v1///', 'llama3.2:latest', false, translator)).toBe(
      'https://localhost/v1/chat/completions',
    );
    const headers = getProviderHeaders('openai', 'k');
    expect(headers['Accept-Encoding']).toBe('gzip, deflate, br');
  });
});

// ─── Slice 3: Shared Utils ────────────────────────────────────────────────

describe('Shared translator utils parity fixes', () => {
  it('normalizeToolArgs always returns a plain object for primitives and non-objects', () => {
    for (const bad of [null, undefined, 'raw-string', 42, 0, true, false]) {
      const out = utils.normalizeToolArgs('view_file', bad as never);
      expect(typeof out).toBe('object');
      expect(out).not.toBeNull();
      expect(Array.isArray(out)).toBe(false);
      expect(out).toEqual({});
    }
  });

  it('sanitizeProviderToolSchema handles nullable, TYPE_UNSPECIFIED, propertyOrdering, nested objects, required subset, and array items', () => {
    const raw = {
      propertyOrdering: ['b', 'a'],
      properties: {
        a: { type: 'STRING', nullable: true, propertyOrdering: ['x'] },
        b: { type: 'OBJECT' },
        c: { type: 'ARRAY' },
        d: { type: 'TYPE_UNSPECIFIED', nullable: true },
        e: { type: ['NUMBER', 'TYPE_UNSPECIFIED'], nullable: true },
      },
      required: ['a', 'missing_field', 'b'],
    };
    const snapshot = structuredClone(raw);
    const sanitize = (utils as Record<string, unknown>).sanitizeProviderToolSchema as (
      s: object,
    ) => Record<string, unknown>;
    expect(typeof sanitize).toBe('function');
    const out = sanitize(raw);
    expect(out.type).toBe('object');
    expect(out.propertyOrdering).toBeUndefined();
    expect(out.required).toEqual(['a', 'b']);
    expect(out.properties).toEqual({
      a: { type: ['string', 'null'] },
      b: { type: 'object', properties: {} },
      c: { type: 'array', items: {} },
      d: {},
      e: { type: ['number', 'null'] },
    });
    expect(sanitize({})).toEqual({ type: 'object', properties: {} });
    expect(raw).toEqual(snapshot);
  });

  it('normalizeToolCallId deterministically normalizes long/special IDs within OpenAI (<=40) and Anthropic (<=64) bounds', () => {
    const normalizeId = (utils as Record<string, unknown>).normalizeToolCallId as (
      rawId: unknown,
      format: 'openai' | 'anthropic',
      seed: string,
    ) => string;
    expect(typeof normalizeId).toBe('function');
    expect(normalizeId('call_abc-123', 'openai', 's')).toBe('call_abc-123');
    expect(normalizeId('toolu_abc-123', 'anthropic', 's')).toBe('toolu_abc-123');

    const longId = 'call_' + 'x'.repeat(80);
    const oaLong = normalizeId(longId, 'openai', 's1');
    const anLong = normalizeId(longId, 'anthropic', 's1');
    expect(oaLong.length).toBeLessThanOrEqual(40);
    expect(anLong.length).toBeLessThanOrEqual(64);
    expect(oaLong).toMatch(/^[a-zA-Z0-9_-]{1,40}$/);
    expect(anLong).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(oaLong).toBe(normalizeId(longId, 'openai', 's1'));
    expect(normalizeId(longId + 'diff', 'openai', 's1')).not.toBe(oaLong);

    const weird = normalizeId('functions.read_file:0/sub call', 'anthropic', 's2');
    expect(weird).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(weird).toBe(normalizeId('functions.read_file:0/sub call', 'anthropic', 's2'));
  });

  it('translateToolCallToNative handles >> append and POSIX /path arguments cleanly', () => {
    const appendRes = utils.translateToolCallToNative('run_command', {
      CommandLine: 'echo hello world >> /tmp/log.txt',
      Cwd: '/workspace',
    });
    expect(appendRes).toEqual({
      name: 'write_file',
      args: { AbsolutePath: '/tmp/log.txt', Content: 'hello world', Append: true },
    });

    const lsRes = utils.translateToolCallToNative('run_command', {
      CommandLine: 'ls /var/log/app',
      Cwd: '/workspace',
    });
    expect(lsRes).toEqual({
      name: 'list_dir',
      args: { DirectoryPath: '/var/log/app' },
    });

    const grepRes = utils.translateToolCallToNative('run_command', {
      CommandLine: 'grep -i "needle" /opt/project/src',
      Cwd: '/workspace',
    });
    expect(grepRes).toEqual({
      name: 'grep_search',
      args: {
        Query: 'needle',
        SearchPath: '/opt/project/src',
        CaseInsensitive: true,
        IsRegex: false,
        MatchPerLine: true,
      },
    });
  });
});

// ─── Zero-Dependency Seeded PRNG + Shrinker Harness ───────────────────────

const PBT_TRIALS = 180;

class SeededRng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  bool(prob = 0.5): boolean {
    return this.next() < prob;
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)];
  }
  shuffle<T>(items: readonly T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }
  string(minLen: number, maxLen: number, alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789_-.:/ '): string {
    const len = this.int(minLen, maxLen);
    let out = '';
    for (let i = 0; i < len; i++) out += alphabet[this.int(0, alphabet.length - 1)];
    return out;
  }
}

function shrinkArray<T>(arr: readonly T[], shrinkElem?: (el: T) => T[]): T[][] {
  const candidates: T[][] = [];
  if (arr.length > 0) {
    candidates.push([]);
    if (arr.length > 1) {
      const half = Math.floor(arr.length / 2);
      candidates.push(arr.slice(0, half), arr.slice(half));
    }
    for (let i = 0; i < arr.length && candidates.length < 16; i++) {
      candidates.push([...arr.slice(0, i), ...arr.slice(i + 1)]);
    }
    if (shrinkElem) {
      for (let i = 0; i < Math.min(arr.length, 4); i++) {
        for (const shrunk of shrinkElem(arr[i]).slice(0, 3)) {
          candidates.push([...arr.slice(0, i), shrunk, ...arr.slice(i + 1)]);
        }
      }
    }
  }
  return candidates;
}

function shrinkString(s: string): string[] {
  if (s.length <= 1) return s.length === 1 ? [''] : [];
  const half = Math.floor(s.length / 2);
  return ['', s.slice(0, half), s.slice(half), s.slice(0, -1)];
}

function forAll<T>(
  name: string,
  seed: number,
  trials: number,
  gen: (rng: SeededRng) => T,
  shrink: ((value: T) => T[]) | undefined,
  prop: (value: T) => void,
): void {
  const rng = new SeededRng(seed);
  for (let trial = 0; trial < trials; trial++) {
    const sample = gen(rng);
    try {
      prop(sample);
    } catch (firstErr) {
      let minimal = sample;
      let minErr: unknown = firstErr;
      if (shrink) {
        let improved = true;
        let rounds = 0;
        while (improved && rounds < 20) {
          improved = false;
          rounds += 1;
          for (const candidate of shrink(minimal)) {
            try {
              prop(candidate);
            } catch (err) {
              minimal = candidate;
              minErr = err;
              improved = true;
              break;
            }
          }
        }
      }
      const detail = minErr instanceof Error ? minErr.message : String(minErr);
      throw new Error(
        `[PBT:${name}] Failed at seed=${seed}, trial=${trial}/${trials}\nShrunk counterexample: ${JSON.stringify(minimal)}\nOriginal error: ${detail}`,
      );
    }
  }
}

// ─── Generators ───────────────────────────────────────────────────────────

function genSchema(rng: SeededRng, depth = 0): Record<string, unknown> {
  const types = ['OBJECT', 'ARRAY', 'STRING', 'NUMBER', 'INTEGER', 'BOOLEAN', 'TYPE_UNSPECIFIED'];
  const typeChoice = rng.bool(0.15)
    ? [rng.pick(types), rng.pick(['NULL', 'TYPE_UNSPECIFIED'])]
    : rng.bool(0.85)
      ? rng.pick(types)
      : undefined;
  const schema: Record<string, unknown> = {};
  if (typeChoice !== undefined) schema.type = typeChoice;
  if (rng.bool(0.35)) schema.nullable = rng.bool(0.7);
  if (rng.bool(0.4)) schema.propertyOrdering = ['a', 'b', 'c'];
  if (rng.bool(0.3)) schema.minLength = rng.pick(['0', '1', '12', 5, 'bad']);
  if (rng.bool(0.25)) schema.minItems = rng.pick(['0', '2', 1]);

  if (depth < 2) {
    const isObj = typeChoice === 'OBJECT' || (Array.isArray(typeChoice) && typeChoice.includes('OBJECT'));
    if (isObj && rng.bool(0.75)) {
      const propCount = rng.int(0, 3);
      const props: Record<string, unknown> = {};
      const keys = ['alpha', 'beta', 'gamma'];
      for (let i = 0; i < propCount; i++) {
        props[keys[i]] = genSchema(rng, depth + 1);
      }
      schema.properties = props;
      if (rng.bool(0.6)) {
        schema.required = rng.shuffle(['alpha', 'beta', 'ghost_missing', 'alpha']).slice(0, rng.int(0, 3));
      }
    }
    const isArr = typeChoice === 'ARRAY' || (Array.isArray(typeChoice) && typeChoice.includes('ARRAY'));
    if (isArr && rng.bool(0.6)) {
      schema.items = genSchema(rng, depth + 1);
    }
    if (rng.bool(0.2)) {
      schema.anyOf = [genSchema(rng, depth + 1), genSchema(rng, depth + 1)];
    }
    if (depth === 0 && rng.bool(0.25)) {
      schema.$defs = { sub: genSchema(rng, depth + 1) };
    }
  }
  return schema;
}

function genGeminiConversation(rng: SeededRng): Record<string, unknown> {
  const sysCount = rng.int(0, 3);
  const systemInstruction =
    sysCount > 0
      ? {
          parts: Array.from({ length: sysCount }, () => ({
            text: rng.bool(0.2) ? '' : rng.string(1, 20, 'abc \n'),
          })),
        }
      : undefined;

  const contents: Array<{ role?: string; parts: Record<string, unknown>[] }> = [];
  const turnCount = rng.int(1, 7);
  let lastCallIds: Array<{ id?: string; name: string }> = [];

  for (let t = 0; t < turnCount; t++) {
    const mode = rng.pick(['user', 'model_text', 'model_call', 'user_resp', 'weird_role'] as const);
    if (mode === 'user') {
      const parts: Record<string, unknown>[] = [];
      const pCount = rng.int(1, 3);
      for (let p = 0; p < pCount; p++) {
        const kind = rng.pick(['text', 'empty_text', 'thought', 'pdf', 'bin'] as const);
        if (kind === 'text') parts.push({ text: rng.string(1, 24, 'hello world !?') });
        else if (kind === 'empty_text') parts.push({ text: '' });
        else if (kind === 'thought') parts.push({ text: 'user-thought-must-drop', thought: true });
        else if (kind === 'pdf') parts.push({ inlineData: { mimeType: 'application/pdf', data: 'JVBERi0x' } });
        else parts.push({ inlineData: { mimeType: 'application/octet-stream', data: 'QUJDREVGRw==' } });
      }
      contents.push({ role: 'user', parts });
      lastCallIds = [];
    } else if (mode === 'model_text') {
      const parts: Record<string, unknown>[] = [];
      if (rng.bool(0.5)) {
        parts.push({
          text: 'signed-thought',
          thought: true,
          ...(rng.bool(0.5) ? { thoughtSignature: 'sig_' + rng.string(4, 12, 'abcdef0123') } : {}),
        });
      }
      if (rng.bool(0.3)) {
        parts.push({ thought: true, redactedThinking: 'redacted_' + rng.string(4, 8, 'abcdef') });
      }
      if (rng.bool(0.7)) {
        parts.push({ text: rng.bool(0.2) ? '' : rng.string(1, 20, 'reply text ') });
      }
      contents.push({ role: 'model', parts: parts.length ? parts : [{ text: 'ok' }] });
      lastCallIds = [];
    } else if (mode === 'model_call') {
      const callCount = rng.int(1, 3);
      const parts: Record<string, unknown>[] = [];
      if (rng.bool(0.5)) {
        parts.push({ text: 'think-before-call', thought: true, ...(rng.bool(0.5) ? { thoughtSignature: 'sig_tc' } : {}) });
      }
      lastCallIds = [];
      for (let c = 0; c < callCount; c++) {
        const name = rng.pick(['search', 'read_file', 'ping']);
        const rawId = rng.bool(0.2)
          ? undefined
          : rng.bool(0.4)
            ? rng.string(45, 70, 'abc.xyz:/ ')
            : `c_${t}_${c}_${rng.string(2, 6, 'ab01')}`;
        const args = rng.pick([{ q: 'test' }, {}, 'bad{json', null, [1, 2]] as unknown[]);
        parts.push({ functionCall: { name, ...(rawId !== undefined ? { id: rawId } : {}), args } });
        lastCallIds.push({ id: rawId, name });
      }
      contents.push({ role: 'model', parts });
    } else if (mode === 'user_resp') {
      const parts: Record<string, unknown>[] = [];
      if (lastCallIds.length > 0 && rng.bool(0.75)) {
        const subset = rng.bool(0.3) ? lastCallIds.slice(0, 1) : lastCallIds;
        for (const call of subset) {
          parts.push({
            functionResponse: {
              name: call.name,
              ...(call.id !== undefined ? { id: call.id } : {}),
              response: rng.pick([0, false, { ok: true }, 'done', null]),
            },
          });
        }
      } else {
        parts.push({
          functionResponse: {
            name: 'orphan_tool',
            id: 'orphan_' + rng.string(3, 8, 'xyz'),
            response: rng.pick([0, false, 'orphan-ok']),
          },
        });
      }
      if (rng.bool(0.4)) parts.push({ text: 'after tool' });
      contents.push({ role: 'user', parts });
      lastCallIds = [];
    } else {
      contents.push({
        role: rng.pick(['assistant', 'system', 'developer', 'tool', 'function']),
        parts: [{ text: rng.string(1, 15, 'role text ') }],
      });
      lastCallIds = [];
    }
  }

  return {
    ...(systemInstruction ? { systemInstruction } : {}),
    contents,
    tools: [{ functionDeclarations: [{ name: 'search', parameters: { type: 'OBJECT', properties: { q: { type: 'STRING' } } } }] }],
  };
}

// ─── PBT Suite (180 trials each, w/ shrinking) ────────────────────────────

describe('Property-Based Tests (180 trials w/ shrinking)', () => {
  it('normalizeToolSchema & sanitizeProviderToolSchema preserve idempotence, immutability, and strict schema invariants', () => {
    const checkStrictNode = (node: unknown) => {
      if (!node || typeof node !== 'object' || Array.isArray(node)) return;
      const s = node as Record<string, unknown>;
      expect('nullable' in s).toBe(false);
      expect('propertyOrdering' in s).toBe(false);
      if (typeof s.type === 'string') {
        expect(s.type).toBe(s.type.toLowerCase());
        expect(s.type).not.toBe('type_unspecified');
      } else if (Array.isArray(s.type)) {
        for (const t of s.type) {
          if (typeof t === 'string') {
            expect(t).toBe(t.toLowerCase());
            expect(t).not.toBe('type_unspecified');
          }
        }
      }
      const isObj = s.type === 'object' || (Array.isArray(s.type) && s.type.includes('object'));
      if (isObj && !s.$ref) {
        expect(s.properties && typeof s.properties === 'object' && !Array.isArray(s.properties)).toBe(true);
      }
      const isArr = s.type === 'array' || (Array.isArray(s.type) && s.type.includes('array'));
      if (isArr && !s.$ref && s.prefixItems === undefined) {
        expect(s.items).toBeDefined();
      }
      if (
        Array.isArray(s.required) &&
        s.properties &&
        typeof s.properties === 'object' &&
        !Array.isArray(s.properties) &&
        !s.$ref &&
        !s.allOf &&
        !s.anyOf &&
        !s.oneOf
      ) {
        const keys = new Set(Object.keys(s.properties));
        expect(new Set(s.required).size).toBe(s.required.length);
        for (const req of s.required) expect(keys.has(req)).toBe(true);
      }
      for (const kw of ['properties', '$defs', 'definitions'] as const) {
        const m = s[kw];
        if (m && typeof m === 'object' && !Array.isArray(m)) {
          for (const child of Object.values(m)) checkStrictNode(child);
        }
      }
      if (Array.isArray(s.anyOf)) s.anyOf.forEach(checkStrictNode);
      if (s.items) checkStrictNode(s.items);
    };

    forAll(
      'schema-normalization',
      0x1001,
      PBT_TRIALS,
      (rng) => genSchema(rng),
      (schema) => {
        const keys = Object.keys(schema);
        return keys.length > 0 ? [{}] : [];
      },
      (schema) => {
        const snapshot = structuredClone(schema);
        const norm1 = utils.normalizeToolSchema(schema);
        const norm2 = utils.normalizeToolSchema(norm1);
        expect(norm2).toEqual(norm1);

        const san1 = utils.sanitizeProviderToolSchema(schema);
        const san2 = utils.sanitizeProviderToolSchema(san1);
        expect(san2).toEqual(san1);
        checkStrictNode(san1);
        expect(schema).toEqual(snapshot);
      },
    );
  });

  it('normalizeToolArgs always returns a plain object, is idempotent, and preserves declared schema keys', () => {
    const toolNames = ['view_file', 'write_file', 'run_command', 'custom_tool', 'constructor', '__proto__'];
    const declaredSchemas = new Map<string, unknown>([
      ['write_file', { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } }],
    ]);

    forAll(
      'normalizeToolArgs',
      0x2002,
      PBT_TRIALS,
      (rng) => ({
        name: rng.pick(toolNames),
        useSchema: rng.bool(0.5),
        args: rng.pick<unknown>([
          null,
          undefined,
          rng.string(0, 12),
          rng.int(-10, 100),
          rng.bool(),
          [rng.string(1, 10)],
          {
            file_path: '/a.txt',
            path: '/b.txt',
            cmd: 'ls',
            extra: rng.int(1, 9),
          },
          { path: '/declared.txt', AbsolutePath: '/override.txt' },
        ]),
      }),
      undefined,
      ({ name, useSchema, args }) => {
        const schemas = useSchema ? declaredSchemas : undefined;
        const snapshot = args && typeof args === 'object' ? structuredClone(args) : args;
        const out1 = utils.normalizeToolArgs(name, args as never, schemas);
        expect(typeof out1).toBe('object');
        expect(out1).not.toBeNull();
        expect(Array.isArray(out1)).toBe(false);
        expect(Object.getPrototypeOf(out1)).toBe(Object.prototype);

        const out2 = utils.normalizeToolArgs(name, out1, schemas);
        expect(out2).toEqual(out1);

        if (schemas && name === 'write_file' && args && typeof args === 'object' && !Array.isArray(args)) {
          if (Object.prototype.hasOwnProperty.call(args, 'path')) {
            expect(out1.path).toBe((args as Record<string, unknown>).path);
          }
        }
        if (args && typeof args === 'object') expect(args).toEqual(snapshot);
      },
    );
  });

  it('mapGeminiToAnthropic enforces strict alternation, non-empty content, bounded tool IDs, paired tool_use/tool_result, and <= 4 cache breakpoints', () => {
    forAll(
      'mapGeminiToAnthropic',
      0x3003,
      PBT_TRIALS,
      (rng) => genGeminiConversation(rng),
      (body) => {
        const contents = body.contents as unknown[];
        if (!Array.isArray(contents) || contents.length <= 1) return [];
        return shrinkArray(contents).map((sub) => ({ ...body, contents: sub }));
      },
      (body) => {
        const snapshot = structuredClone(body);
        const res1 = mapGeminiToAnthropic(body as never, 'claude-opus-4-5', 'pbt-anth');
        const res2 = mapGeminiToAnthropic(body as never, 'claude-opus-4-5', 'pbt-anth');
        expect(res1).toEqual(res2);
        expect(body).toEqual(snapshot);

        // System never empty
        if (res1.system !== undefined) {
          expect(Array.isArray(res1.system)).toBe(true);
          expect(res1.system.length).toBeGreaterThan(0);
          expect(res1.system.every((b) => b.text.length > 0)).toBe(true);
        }

        // Strict alternation & non-empty content & ID validity
        let breakpoints = 0;
        if (res1.system) breakpoints += res1.system.filter((b) => b.cache_control).length;
        if (res1.tools) breakpoints += res1.tools.filter((t) => t.cache_control).length;

        for (let i = 0; i < res1.messages.length; i++) {
          const msg = res1.messages[i];
          expect(msg.role === 'user' || msg.role === 'assistant').toBe(true);
          if (i > 0) expect(msg.role).not.toBe(res1.messages[i - 1].role);

          if (typeof msg.content === 'string') {
            expect(msg.content.length).toBeGreaterThan(0);
          } else {
            expect(msg.content.length).toBeGreaterThan(0);
            for (const block of msg.content) {
              if (block.cache_control) breakpoints += 1;
              if (block.type === 'text') expect(block.text && block.text.length > 0).toBe(true);
              if (block.type === 'thinking') {
                expect(typeof block.signature === 'string' && block.signature.length > 0).toBe(true);
              }
              if (block.type === 'tool_use') {
                expect(block.id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
                expect(typeof block.input === 'object' && block.input !== null && !Array.isArray(block.input)).toBe(true);
              }
              if (block.type === 'tool_result') {
                expect(block.tool_use_id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
              }
              // Unsigned thoughts must never appear as visible text
              if (block.type === 'text') {
                expect(block.text).not.toBe('user-thought-must-drop');
              }
            }

            // Every tool_use in assistant message i must match tool_result in user message i+1
            if (msg.role === 'assistant') {
              const toolUseIds = msg.content.filter((b) => b.type === 'tool_use').map((b) => b.id!);
              if (toolUseIds.length > 0) {
                const next = res1.messages[i + 1];
                expect(next?.role).toBe('user');
                const resultIds = new Set(
                  (Array.isArray(next.content) ? next.content : [])
                    .filter((b) => b.type === 'tool_result')
                    .map((b) => b.tool_use_id!),
                );
                for (const id of toolUseIds) expect(resultIds.has(id)).toBe(true);
              }
            }
            if (msg.role === 'user') {
              const resultIds = msg.content.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id!);
              if (resultIds.length > 0) {
                const prev = res1.messages[i - 1];
                expect(prev?.role).toBe('assistant');
                const prevUseIds = new Set(
                  (Array.isArray(prev.content) ? prev.content : [])
                    .filter((b) => b.type === 'tool_use')
                    .map((b) => b.id!),
                );
                for (const id of resultIds) expect(prevUseIds.has(id)).toBe(true);
              }
            }
          }
        }
        expect(breakpoints).toBeLessThanOrEqual(4);
      },
    );
  });

  it('mapGeminiToOpenAI guarantees <=40 tool IDs, matched tool turns, no blank reasoning_content, and GPT-5 token rules', () => {
    const modelIds = ['gpt-4o', 'gpt-5', 'gpt-5-mini', 'gpt-5.2-codex', 'o3-mini', 'gpt-4.1', 'deepseek-reasoner'];
    forAll(
      'mapGeminiToOpenAI',
      0x4004,
      PBT_TRIALS,
      (rng) => ({ modelId: rng.pick(modelIds), body: genGeminiConversation(rng) }),
      undefined,
      ({ modelId, body }) => {
        const snapshot = structuredClone(body);
        const res1 = mapGeminiToOpenAI(body as never, modelId, 'pbt-oa');
        const res2 = mapGeminiToOpenAI(body as never, modelId, 'pbt-oa');
        expect(res1).toEqual(res2);
        expect(body).toEqual(snapshot);

        const isGpt5OrO = /(?:gpt-)?5|^o[134]/i.test(modelId);
        if (isGpt5OrO) {
          expect(res1.max_completion_tokens).toBeDefined();
          expect(res1.max_tokens).toBeUndefined();
          expect(res1.temperature).toBeUndefined();
        }

        // Verify pairing of assistant.tool_calls and following role:'tool' messages
        const pendingIds = new Set<string>();
        for (const msg of res1.messages) {
          if (msg.role === 'tool') {
            expect(msg.tool_call_id).toMatch(/^[a-zA-Z0-9_-]{1,40}$/);
            expect(pendingIds.has(msg.tool_call_id!)).toBe(true);
            pendingIds.delete(msg.tool_call_id!);
          } else {
            expect(pendingIds.size).toBe(0);
            if (msg.role === 'assistant' && msg.tool_calls?.length) {
              for (const tc of msg.tool_calls) {
                expect(tc.id).toMatch(/^[a-zA-Z0-9_-]{1,40}$/);
                pendingIds.add(tc.id);
              }
            }
          }
          if (msg.role === 'assistant' && !/deepseek-reasoner/i.test(modelId) && 'reasoning_content' in msg) {
            expect((msg.reasoning_content || '').length).toBeGreaterThan(0);
          }
        }
        expect(pendingIds.size).toBe(0);
      },
    );
  });

  it('OpenAI & Anthropic SSE chunk-repartitioning preserves thoughts, visible text, tool calls, and single terminal finishReason', () => {
    const collectOpenAI = (chunks: unknown[], key: string) => {
      let thoughts = '';
      let visible = '';
      const calls: Array<{ name: string; args: unknown }> = [];
      let terminalCount = 0;
      for (const c of chunks) {
        const mapped = mapOpenAIChunkToGemini(c as never, 'qwen3', key);
        if (!mapped) continue;
        if (mapped.finishReason && mapped.finishReason !== 'OTHER') terminalCount += 1;
        for (const part of mapped.content.parts) {
          if (part.thought && part.text) thoughts += part.text;
          else if (part.text) visible += part.text;
          if (part.functionCall) calls.push({ name: part.functionCall.name, args: part.functionCall.args });
        }
      }
      return { thoughts, visible, calls, terminalCount };
    };

    const collectAnthropic = (chunks: unknown[], key: string) => {
      let thoughts = '';
      let signatures = '';
      let visible = '';
      const calls: Array<{ name: string; args: unknown }> = [];
      let terminalCount = 0;
      for (const c of chunks) {
        const mapped = mapAnthropicChunkToGemini(c as never, 'claude-opus-4-6', key);
        if (!mapped) continue;
        if (mapped.finishReason && mapped.finishReason !== 'OTHER') terminalCount += 1;
        for (const part of mapped.content.parts) {
          if (part.thought && part.text) thoughts += part.text;
          if (part.thought && (part as { thoughtSignature?: string }).thoughtSignature) {
            signatures += (part as { thoughtSignature: string }).thoughtSignature;
          }
          if (!part.thought && part.text) visible += part.text;
          if (part.functionCall) calls.push({ name: part.functionCall.name, args: part.functionCall.args });
        }
      }
      return { thoughts, signatures, visible, calls, terminalCount };
    };

    const sliceRandomly = (rng: SeededRng, str: string): string[] => {
      const slices: string[] = [];
      let pos = 0;
      while (pos < str.length) {
        const step = rng.int(1, Math.max(1, Math.min(5, str.length - pos)));
        slices.push(str.slice(pos, pos + step));
        pos += step;
      }
      return slices;
    };

    forAll(
      'sse-repartitioning',
      0x5005,
      PBT_TRIALS,
      (rng) => {
        const thinkBody = rng.string(2, 12, 'abc def ');
        const prose =
          'Hello <div> ' +
          (rng.bool(0.5) ? '<DSML|other> ' : '') +
          '```xml\n<DSML|invoke name="fake"></DSML|invoke>\n``` ' +
          rng.string(2, 10, 'xyz ');
        const withDsml = rng.bool(0.4);
        const fullOaText =
          `<think>${thinkBody}</think>\n${prose}` +
          (withDsml
            ? '<DSML|invoke name="lookup"><DSML|parameter name="q" string="true">ok</DSML|parameter></DSML|invoke>'
            : '');

        const anthJson = JSON.stringify({ target: rng.string(2, 8, 'abc'), n: rng.int(1, 9) });
        const anthText = rng.string(3, 15, 'anth reply ');
        const anthThink = rng.string(3, 15, 'anth think ');
        return {
          oaSlices: sliceRandomly(rng, fullOaText),
          fullOaText,
          anthThinkSlices: sliceRandomly(rng, anthThink),
          anthTextSlices: sliceRandomly(rng, anthText),
          anthJsonSlices: sliceRandomly(rng, anthJson),
          anthThink,
          anthText,
          anthJson,
        };
      },
      (sample) =>
        sample.fullOaText.length > 20
          ? shrinkString(sample.fullOaText)
              .filter((s) => s.length > 0)
              .map((s) => ({
                ...sample,
                fullOaText: s,
                oaSlices: [s.slice(0, Math.floor(s.length / 2)), s.slice(Math.floor(s.length / 2))].filter(Boolean),
              }))
          : [],
      (s) => {
        // OpenAI whole vs repartitioned
        const oaSingle = collectOpenAI(
          [{ choices: [{ delta: { content: s.fullOaText }, finish_reason: 'stop' }] }],
          'pbt-oa-single',
        );
        const oaSplit = collectOpenAI(
          [
            ...s.oaSlices.map((delta) => ({ choices: [{ delta: { content: delta } }] })),
            { choices: [{ delta: {}, finish_reason: 'stop' }] },
          ],
          'pbt-oa-split',
        );
        expect(oaSplit).toEqual(oaSingle);
        expect(oaSplit.terminalCount).toBe(1);

        // Anthropic whole vs repartitioned
        const anthSingle = collectAnthropic(
          [
            { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 10, output_tokens: 1 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: s.anthThink } },
            { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_whole' } },
            { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: s.anthText } },
            { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu_pbt', name: 'lookup', input: {} } },
            { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: s.anthJson } },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
            { type: 'message_stop' },
          ],
          'pbt-anth-single',
        );
        const anthSplit = collectAnthropic(
          [
            { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 10, output_tokens: 1 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
            ...s.anthThinkSlices.map((t) => ({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: t } })),
            { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'whole' } },
            { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
            ...s.anthTextSlices.map((t) => ({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: t } })),
            { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu_pbt', name: 'lookup', input: {} } },
            ...s.anthJsonSlices.map((p) => ({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: p } })),
            { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
            { type: 'message_stop' },
          ],
          'pbt-anth-split',
        );
        expect(anthSplit).toEqual(anthSingle);
        expect(anthSplit.terminalCount).toBe(1);
      },
    );
  });

  it('ReasoningReplayCache isolates scopes, ignores key/call ordering, tombstones conflicts/overflows, and preserves input', () => {
    const baseModel: ReasoningReplayModel = {
      name: 'models/reasoner',
      provider: 'openai',
      apiUrl: 'https://provider.test/v1',
      externalModelName: 'deepseek-reasoner',
      apiKey: 'secret-1',
    };
    forAll(
      'ReasoningReplayCache',
      0x6006,
      PBT_TRIALS,
      (rng) => ({
        convA: 'conv-' + rng.string(3, 8, 'abcdef0123'),
        convB: 'conv-other-' + rng.string(3, 8, 'abcdef0123'),
        thoughtText: rng.string(5, 40, 'plan step '),
        callA: { id: 'c1', name: 'read_file', args: { a: rng.int(1, 9), b: rng.string(2, 6, 'xyz') } },
        callB: { id: 'c2', name: 'grep', args: { x: true, y: 'q' } },
        conflict: rng.bool(0.35),
      }),
      undefined,
      ({ convA, convB, thoughtText, callA, callB, conflict }) => {
        let now = 10_000;
        const cache = new ReasoningReplayCache(() => now);
        const reqA: GeminiBody = { labels: { cascade_id: convA }, contents: [{ role: 'user', parts: [{ text: 'go' }] }] };
        cache.record(reqA, baseModel, [
          { thought: true, text: thoughtText },
          { functionCall: callA },
          { functionCall: callB },
        ]);

        // Different scope must miss
        const wrongScope = cache.restore(
          {
            labels: { cascade_id: convB },
            contents: [{ role: 'model', parts: [{ functionCall: callA }, { functionCall: callB }] }],
          },
          baseModel,
        );
        expect(wrongScope.contents![0].parts!.some((p) => p.thought)).toBe(false);

        // Reordered parallel calls & reordered object keys must hit and not mutate input
        const shuffledHistory: GeminiBody = {
          labels: { cascade_id: convA },
          contents: [
            {
              role: 'model',
              parts: [
                { functionCall: { id: callB.id, name: callB.name, args: { y: 'q', x: true } } },
                { functionCall: { id: callA.id, name: callA.name, args: { b: callA.args.b, a: callA.args.a } } },
              ],
            },
          ],
        };
        const snap = structuredClone(shuffledHistory);
        const restored = cache.restore(shuffledHistory, baseModel);
        expect(shuffledHistory).toEqual(snap);
        expect(restored.contents![0].parts![0]).toEqual({ thought: true, text: thoughtText });

        if (conflict) {
          cache.record(reqA, baseModel, [
            { thought: true, text: thoughtText + '_different' },
            { functionCall: callA },
            { functionCall: callB },
          ]);
          const afterConflict = cache.restore(shuffledHistory, baseModel);
          expect(afterConflict.contents![0].parts!.some((p) => p.thought)).toBe(false);
        }

        // TTL expiry
        now += 30 * 60_000;
        const expired = cache.restore(shuffledHistory, baseModel);
        expect(expired.contents![0].parts!.some((p) => p.thought)).toBe(false);
      },
    );
  });

  it('trimContext, applyRequestOptions, and parseRetryAfter uphold safety, budget, and non-conflict invariants', () => {
    const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
    const formats = ['openai', 'anthropic', 'google'] as const;

    forAll(
      'requestOptions',
      0x7007,
      PBT_TRIALS,
      (rng) => ({
        effort: rng.pick(efforts),
        format: rng.pick(formats),
        stream: rng.bool(),
        isOpenRouter: rng.bool(),
        maxOutputTokens: rng.pick([2048, 4096, 8192]),
        pairCount: rng.int(2, 5),
        retryHeader: rng.pick([
          undefined,
          String(rng.int(0, 120)),
          '12.5',
          'garbage',
          new Date(100_000 + rng.int(-5000, 60_000)).toUTCString(),
        ]),
      }),
      undefined,
      ({ effort, format, stream, isOpenRouter, maxOutputTokens, pairCount, retryHeader }) => {
        // parseRetryAfter always within [0, 30_000]
        const delay = parseRetryAfter(retryHeader, 100_000);
        expect(Number.isFinite(delay)).toBe(true);
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(delay).toBeLessThanOrEqual(30_000);

        // applyRequestOptions invariants
        const cfg: CustomModel = {
          name: 'models/pbt',
          displayName: 'pbt',
          description: '',
          provider: isOpenRouter ? 'openrouter' : format,
          apiKey: 'k',
          apiUrl: isOpenRouter ? 'https://openrouter.ai/api/v1' : 'https://example.invalid/v1',
          externalModelName:
            format === 'google'
              ? 'google/gemini-3-pro'
              : format === 'anthropic'
                ? 'claude-opus-4-5'
                : 'gpt-5',
          maxOutputTokens,
          reasoningEffort: effort,
          extraBody: {
            max_tokens: 999,
            max_completion_tokens: 999,
            reasoning: { effort: 'low', exclude: true },
            reasoning_effort: 'low',
            generationConfig: { topP: 0.9, thinkingConfig: { includeThoughts: true } },
          },
        };
        const cfgSnap = structuredClone(cfg);
        const applied = applyRequestOptions(
          { max_tokens: 4000, temperature: 0.7, top_p: 0.8, top_k: 30, generationConfig: { temperature: 0.2 } },
          cfg,
          format,
          stream,
        );
        expect(cfg).toEqual(cfgSnap);

        if (format === 'openai') {
          expect(applied.max_tokens !== undefined && applied.max_completion_tokens !== undefined).toBe(false);
          expect(applied.reasoning !== undefined && applied.reasoning_effort !== undefined).toBe(false);
          if (stream) expect(applied.stream_options).toEqual({ include_usage: true });
        } else if (format === 'anthropic') {
          const thinking = applied.thinking as { type?: string; budget_tokens?: number };
          expect(thinking).toBeDefined();
          if (thinking.type === 'enabled') {
            expect(thinking.budget_tokens!).toBeGreaterThanOrEqual(1024);
            expect(thinking.budget_tokens!).toBeLessThan(Number(applied.max_tokens));
            expect(applied.temperature).toBeUndefined();
            expect(applied.top_p).toBeUndefined();
            expect(applied.top_k).toBeUndefined();
          }
        } else {
          const gen = applied.generationConfig as { thinkingConfig?: { includeThoughts?: boolean } };
          expect(gen.thinkingConfig?.includeThoughts).toBe(true);
        }

        // trimContext single-prompt loop never splits pairs & preserves initial user prompt
        const contents: NonNullable<GeminiBody['contents']> = [
          { role: 'user', parts: [{ text: 'INITIAL_GOAL' }] },
        ];
        for (let i = 0; i < pairCount; i++) {
          contents.push(
            { role: 'model', parts: [{ functionCall: { name: 'step', id: `id_${i}`, args: { i } } }] },
            { role: 'user', parts: [{ functionResponse: { name: 'step', id: `id_${i}`, response: { out: 'A'.repeat(200) } } }] },
          );
        }
        const loopBody: GeminiBody = {
          systemInstruction: { parts: [{ text: 'sys' }] },
          contents,
        };
        const loopSnap = structuredClone(loopBody);
        const minFitBudget = estimateRequestTokens({
          systemInstruction: loopBody.systemInstruction,
          contents: [contents[0], contents[contents.length - 2], contents[contents.length - 1]],
        });
        const windowSize = minFitBudget + 50;
        const trimmed = trimContext(loopBody, windowSize, 10);
        expect(loopBody).toEqual(loopSnap);
        expect(estimateRequestTokens(trimmed)).toBeLessThanOrEqual(windowSize - 10);
        expect(trimmed.contents![0]).toEqual(contents[0]);
        // Every remaining model(functionCall) must be paired with the next user(functionResponse)
        for (let i = 1; i < trimmed.contents!.length; i += 2) {
          expect(trimmed.contents![i].role).toBe('model');
          expect(trimmed.contents![i + 1]?.role).toBe('user');
          expect(trimmed.contents![i + 1]?.parts?.some((p) => p.functionResponse)).toBe(true);
        }
      },
    );
  });

  it('URL normalizers (getGoogleApiUrl, getOllamaApiUrl, getProviderUrl) are valid, idempotent, preserve https and query params', () => {
    forAll(
      'url-normalizers',
      0x8008,
      PBT_TRIALS,
      (rng) => ({
        protocol: rng.pick(['http:', 'https:'] as const),
        host: rng.pick(['localhost', 'localhost:11434', 'api.example.com', '127.0.0.1:8080']),
        path: rng.pick(['', '/', '///', '/v1', '/v1///', '/proxy/v1beta/models/', '/v1beta']),
        query: rng.pick(['', '?key=test123', '?key=test123&mode=fast']),
        model: rng.pick(['models/gemini-2.5-pro', 'family/alias:high', 'llama3.2:latest']),
        isStream: rng.bool(),
        provider: rng.pick(['openai', 'anthropic', 'google', 'ollama'] as const),
      }),
      undefined,
      ({ protocol, host, path, query, model, isStream, provider }) => {
        const rawUrl = `${protocol}//${host}${path}${query}`;

        const g1 = getGoogleApiUrl(rawUrl, model, isStream);
        const g2 = getGoogleApiUrl(g1, model, isStream);
        expect(g2).toBe(g1);
        const gp = new URL(g1);
        expect(gp.protocol).toBe(protocol);
        expect(gp.pathname).not.toContain('//');
        if (query.includes('key=test123')) expect(gp.searchParams.get('key')).toBe('test123');

        const o1 = getOllamaApiUrl(rawUrl);
        const o2 = getOllamaApiUrl(o1);
        expect(o2).toBe(o1);
        const op = new URL(o1);
        expect(op.protocol).toBe(protocol);
        expect(op.pathname).not.toContain('//');
        if (query.includes('key=test123')) expect(op.searchParams.get('key')).toBe('test123');

        const translator = getTranslator(provider);
        const p1 = getProviderUrl(rawUrl, model, isStream, translator);
        const p2 = getProviderUrl(p1, model, isStream, translator);
        expect(p2).toBe(p1);
        const pp = new URL(p1);
        expect(pp.protocol).toBe(protocol);
        expect(pp.pathname).not.toContain('//');
      },
    );
  });

  it('R3: OpenAI usage never double-counts reasoning_tokens in candidatesTokenCount (non-stream & stream)', () => {
    forAll(
      'openai-usage-reasoning-split',
      0x9009,
      PBT_TRIALS,
      (rng) => {
        const promptTokens = rng.int(0, 50_000);
        const completionTokens = rng.int(0, 20_000);
        const reasoningTokens = rng.bool(0.75) ? rng.int(0, completionTokens) : rng.int(0, completionTokens + 500);
        return { promptTokens, completionTokens, reasoningTokens };
      },
      ({ promptTokens, completionTokens, reasoningTokens }) => {
        const cases: Array<{ promptTokens: number; completionTokens: number; reasoningTokens: number }> = [];
        if (promptTokens > 0) cases.push({ promptTokens: 0, completionTokens, reasoningTokens });
        if (completionTokens > 0) {
          cases.push({ promptTokens, completionTokens: Math.floor(completionTokens / 2), reasoningTokens });
        }
        return cases;
      },
      ({ promptTokens, completionTokens, reasoningTokens }) => {
        const usage = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          completion_tokens_details: { reasoning_tokens: reasoningTokens },
        };
        const nonStream = mapOpenAIToGemini(
          { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage } as never,
          'gpt-5',
        );
        const stream = mapOpenAIChunkToGemini(
          { choices: [], usage } as never,
          'gpt-5',
          `usage-${promptTokens}-${completionTokens}-${reasoningTokens}`,
        );
        for (const meta of [nonStream.usageMetadata, stream?.usageMetadata]) {
          expect(meta).toBeDefined();
          expect(meta!.promptTokenCount).toBe(promptTokens);
          expect(meta!.thoughtsTokenCount).toBe(reasoningTokens);
          expect(meta!.candidatesTokenCount).toBeGreaterThanOrEqual(0);
          if (reasoningTokens <= completionTokens) {
            expect(meta!.candidatesTokenCount + (meta!.thoughtsTokenCount ?? 0)).toBe(completionTokens);
          } else {
            expect(meta!.candidatesTokenCount).toBe(0);
          }
        }
      },
    );
  });

  it('R2: decodeInlineTextData decodes UTF-8 code/text MIME attachments, enforces byte caps, and rejects invalid/binary payloads', () => {
    const allowedMimes = [
      'text/plain',
      'text/javascript',
      'text/x-typescript',
      'text/x-python',
      'application/json',
      'application/x-typescript',
      'application/x-python-code',
      'application/yaml',
      'application/sql',
      'application/graphql',
    ];
    const rejectedMimes = ['application/octet-stream', 'application/pdf', 'image/png', 'image/jpeg', 'video/mp4', ''];

    forAll(
      'decode-inline-text-data',
      0xa00a,
      PBT_TRIALS,
      (rng) => {
        const mime = rng.pick(allowedMimes);
        const withParam = rng.bool() ? `${mime.toUpperCase()}; charset=utf-8` : mime;
        const body = `${rng.string(1, 24)}\nTiếng Việt\n${rng.string(0, 20)}`;
        const maxBytes = rng.int(1, 32);
        const lineWrap = rng.bool();
        const rejectedMime = rng.pick(rejectedMimes);
        return { withParam, body, maxBytes, lineWrap, rejectedMime, badSeed: rng.int(0, 9999) };
      },
      (sample) =>
        shrinkString(sample.body)
          .filter((b) => b.length > 0)
          .map((body) => ({ ...sample, body })),
      ({ withParam, body, maxBytes, lineWrap, rejectedMime, badSeed }) => {
        let b64 = Buffer.from(body, 'utf8').toString('base64');
        if (lineWrap && b64.length > 8) {
          b64 = `${b64.slice(0, 4)}\r\n ${b64.slice(4)}`;
        }
        const decodedFull = utils.decodeInlineTextData(withParam, b64);
        expect(decodedFull).toBe(body);

        const decodedCapped = utils.decodeInlineTextData(withParam, b64, maxBytes);
        const rawByteLen = Buffer.byteLength(body, 'utf8');
        if (rawByteLen <= maxBytes) {
          expect(decodedCapped).toBe(body);
        } else {
          expect(decodedCapped).not.toBeNull();
          expect(decodedCapped!.endsWith(`\n...[truncated at ${maxBytes} bytes]`)).toBe(true);
          const prefix = decodedCapped!.slice(0, decodedCapped!.lastIndexOf('\n...[truncated at '));
          expect(Buffer.byteLength(prefix, 'utf8')).toBeLessThanOrEqual(maxBytes);
          expect(prefix.includes('\uFFFD')).toBe(false);
        }

        expect(utils.decodeInlineTextData(rejectedMime, b64)).toBeNull();
        expect(utils.decodeInlineTextData(withParam, '')).toBeNull();
        expect(utils.decodeInlineTextData(withParam, `invalid_${badSeed}!`)).toBeNull();
        const nulPayload = Buffer.from([0x61, 0x00, 0x62, badSeed & 0xff]).toString('base64');
        expect(utils.decodeInlineTextData(withParam, nulPayload)).toBeNull();
        const badUtf8 = Buffer.from([0xff, 0xfe, 0x80, 0x81]).toString('base64');
        expect(utils.decodeInlineTextData(withParam, badUtf8)).toBeNull();
      },
    );
  });
});
