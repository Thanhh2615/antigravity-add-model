import { afterAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const mockPbtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pbt-electron-'));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => path.join(mockPbtRoot, name)),
    getAppPath: vi.fn(() => mockPbtRoot),
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn((v: string) => Buffer.from(v, 'utf8')),
    decryptString: vi.fn((b: Buffer) => b.toString('utf8')),
  },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  catalogDisplayNames,
  catalogModelSlug,
  matchesModelSlug,
  mergeCloudCodeCatalog,
  type CatalogIdentity,
} from '../proxy/modelCatalog';
import { CircuitBreaker } from '../proxy/circuitBreaker';
import {
  catalogThinkingConfig,
  encodeProtoBuf,
  encodeVarint,
  parseProto,
  readVarint,
  resolveModelProviderForCatalog,
  type CustomModel,
} from '../proxy';
import {
  NATIVE_MODEL_CAPACITY,
  allocateModelIdentities,
  isOwnedCustomPlaceholder,
  placeholderIndex,
  type IdentityModel,
} from '../modelIdentity';
import { isGoogleQuotaFailure, resolveGoogleFailoverPool } from '../proxy/googlePoolFailover';
import {
  detectModelCapabilities,
  nativeCatalogCapabilities,
  nativeCheckpointConfig,
  type CustomModelConfig,
} from '../proxy/modelUtils';

afterAll(() => {
  fs.rmSync(mockPbtRoot, { recursive: true, force: true });
});

// ─── Zero-Dependency Deterministic Seeded PRNG + Shrinking Framework ─────────

interface Rng {
  next(): number; // [0, 1)
  int(min: number, max: number): number; // inclusive
  bool(prob?: number): boolean;
  pick<T>(items: readonly T[]): T;
  string(minLen: number, maxLen: number, alphabet?: string): string;
}

function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number): number => Math.floor(next() * (max - min + 1)) + min;
  const bool = (prob = 0.5): boolean => next() < prob;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)];
  const string = (
    minLen: number,
    maxLen: number,
    alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_./: ',
  ): string => {
    const len = int(minLen, maxLen);
    let out = '';
    for (let i = 0; i < len; i++) out += alphabet[int(0, alphabet.length - 1)];
    return out;
  };
  return { next, int, bool, pick, string };
}

function shrinkArray<T>(arr: readonly T[], shrinkItem?: (item: T) => T[]): T[][] {
  const candidates: T[][] = [];
  if (arr.length === 0) return candidates;
  if (arr.length > 1) {
    const mid = Math.floor(arr.length / 2);
    candidates.push(arr.slice(0, mid));
    candidates.push(arr.slice(mid));
  }
  for (let i = 0; i < arr.length; i++) {
    candidates.push([...arr.slice(0, i), ...arr.slice(i + 1)]);
  }
  if (shrinkItem) {
    for (let i = 0; i < arr.length; i++) {
      for (const s of shrinkItem(arr[i])) {
        candidates.push([...arr.slice(0, i), s, ...arr.slice(i + 1)]);
      }
    }
  }
  return candidates;
}

function shrinkBigInt(val: bigint): bigint[] {
  if (val <= 0n) return [];
  const res: bigint[] = [0n];
  if (val > 1n) res.push(val / 2n, val - 1n);
  return res;
}

function forAll<T>(
  name: string,
  baseSeed: number,
  trials: number,
  gen: (rng: Rng, trial: number) => T,
  shrink: (value: T) => T[],
  property: (value: T, trial: number) => void,
): void {
  const rng = createRng(baseSeed);
  for (let trial = 0; trial < trials; trial++) {
    const input = gen(rng, trial);
    try {
      property(input, trial);
    } catch (initialError) {
      let minimal = input;
      let latestError = initialError;
      for (let round = 0; round < 32; round++) {
        let shrunk = false;
        for (const candidate of shrink(minimal)) {
          try {
            property(candidate, trial);
          } catch (err) {
            minimal = candidate;
            latestError = err;
            shrunk = true;
            break;
          }
        }
        if (!shrunk) break;
      }
      const msg = latestError instanceof Error ? latestError.message : String(latestError);
      throw new Error(
        `Property '${name}' failed (seed=${baseSeed}, trial=${trial}) with shrunk counterexample ${JSON.stringify(minimal, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}: ${msg}`,
      );
    }
  }
}

describe('proxy-core deterministic property-based tests (180 trials w/ shrinking)', () => {
  it('modelCatalog: unique custom slugs, single attachment across agentModelSorts groups, and unique display names (180 trials)', () => {
    interface Case {
      models: CatalogIdentity[];
      sortCount: number;
      groupsPerSort: number;
    }
    const providers = ['openai', 'anthropic', 'ollama', 'google', 'deepseek'] as const;
    forAll<Case>(
      'modelCatalog.mergeCloudCodeCatalog',
      0x1a2b3c4d,
      180,
      (rng) => {
        const count = rng.int(1, 7);
        const models: CatalogIdentity[] = [];
        for (let i = 0; i < count; i++) {
          const id = `m-${i}-${rng.string(1, 8, 'abc123-_/:')}`;
          models.push({
            name: `models/${id}`,
            displayName: rng.bool(0.4) ? 'Shared Label' : rng.string(0, 12),
            externalModelName: rng.bool(0.7) ? rng.string(1, 16, 'gptclaudeo3llama-:/.0123') : undefined,
            provider: rng.pick(providers),
            reasoningEffort: rng.bool(0.35) ? rng.pick(['low', 'medium', 'high']) : undefined,
          });
        }
        return {
          models,
          sortCount: rng.int(1, 4),
          groupsPerSort: rng.int(1, 4),
        };
      },
      (c) => shrinkArray(c.models).map((models) => ({ ...c, models })),
      ({ models, sortCount, groupsPerSort }) => {
        if (models.length === 0) return;
        const slugs = models.map((m) => catalogModelSlug(m, models));
        for (let i = 0; i < models.length; i++) {
          const slug = slugs[i];
          expect(slug.startsWith('custom-')).toBe(true);
          expect(slug).toMatch(/^custom-[a-z0-9-]*$/);
          expect(matchesModelSlug(models[i], slug, models)).toBe(true);
        }
        expect(new Set(slugs).size).toBe(slugs.length);

        const upstream = {
          models: { 'native-model': { displayName: 'Shared Label' } },
          agentModelSorts: Array.from({ length: sortCount }, (_, s) => ({
            displayName: `Sort ${s}`,
            groups: Array.from({ length: groupsPerSort }, (__, g) => ({
              modelIds: [`native-${s}-${g}`],
            })),
          })),
        };
        const names = catalogDisplayNames(models, upstream);
        expect(new Set([...names.values()]).size).toBe(models.length);
        for (const label of names.values()) {
          expect(label).not.toBe('Shared Label');
        }

        const merged = mergeCloudCodeCatalog(
          upstream,
          slugs.map((slug, idx) => ({
            slug,
            mapEntry: { displayName: names.get(models[idx].name) },
            listEntry: { name: `models/${slug}` },
          })),
        ) as {
          agentModelSorts: Array<{ groups: Array<{ modelIds: string[] }> }>;
        };
        for (const slug of slugs) {
          let totalOccurrences = 0;
          for (const sort of merged.agentModelSorts) {
            for (const group of sort.groups) {
              for (const id of group.modelIds) {
                if (id === slug) totalOccurrences++;
              }
            }
          }
          expect(totalOccurrences).toBe(1);
        }
      },
    );
  });

  it('CircuitBreaker: probe token ownership, non-deadlocking recovery, and bounded state eviction (180 trials)', () => {
    type Op =
      | { kind: 'acquire'; key: string }
      | { kind: 'succeed'; key: string; wrongToken: boolean }
      | { kind: 'fail'; key: string; wrongToken: boolean }
      | { kind: 'cancel'; key: string; wrongToken: boolean }
      | { kind: 'tick'; ms: number };

    forAll<{ maxStates: number; ops: Op[] }>(
      'CircuitBreaker.stateMachine',
      0x2b3c4d5e,
      180,
      (rng) => {
        const keyPool = Array.from({ length: rng.int(1, 14) }, (_, i) => `ep-${i}`);
        const opsCount = rng.int(8, 36);
        const ops: Op[] = [];
        for (let i = 0; i < opsCount; i++) {
          const key = rng.pick(keyPool);
          const kind = rng.pick(['acquire', 'succeed', 'fail', 'cancel', 'tick'] as const);
          if (kind === 'tick') ops.push({ kind, ms: rng.pick([10, 50, 200, 1000]) });
          else if (kind === 'acquire') ops.push({ kind, key });
          else ops.push({ kind, key, wrongToken: rng.bool(0.35) });
        }
        return { maxStates: rng.int(4, 10), ops };
      },
      (c) => shrinkArray(c.ops).map((ops) => ({ ...c, ops })),
      ({ maxStates, ops }) => {
        let now = 1_000_000;
        const cb = new CircuitBreaker(() => now, maxStates);
        const opts = { threshold: 2, cooldownMs: 100 };
        const heldTokens = new Map<string, symbol | undefined>();
        const wrongSym = Symbol('attacker');

        for (const op of ops) {
          if (op.kind === 'tick') {
            now += op.ms;
            continue;
          }
          if (op.kind === 'acquire') {
            const permit = cb.acquirePermit(op.key, opts);
            if (permit.acquired && permit.token) heldTokens.set(op.key, permit.token);
          } else if (op.kind === 'succeed') {
            const token = op.wrongToken ? wrongSym : heldTokens.get(op.key);
            cb.succeed(op.key, token);
            if (!op.wrongToken && token) heldTokens.delete(op.key);
          } else if (op.kind === 'fail') {
            const token = op.wrongToken ? wrongSym : heldTokens.get(op.key);
            cb.fail(op.key, opts, token);
            if (!op.wrongToken && token) heldTokens.delete(op.key);
          } else if (op.kind === 'cancel') {
            const token = op.wrongToken ? wrongSym : heldTokens.get(op.key);
            cb.cancel(op.key, token);
            if (!op.wrongToken && token) heldTokens.delete(op.key);
          }
          expect((cb as unknown as { states: Map<string, unknown> }).states.size).toBeLessThanOrEqual(maxStates);
        }

        // Release every legitimate probe token and advance past cooldown -> ZERO keys may remain deadlocked!
        for (const [key, tok] of heldTokens) cb.cancel(key, tok);
        now += 500;
        for (const key of new Set(ops.map((o) => ('key' in o ? o.key : '')).filter(Boolean))) {
          const probe = cb.acquirePermit(key, opts);
          expect(probe.acquired).toBe(true);
          cb.succeed(key, probe.token);
        }
      },
    );
  });

  it('Protobuf: 64-bit varint round-trip, wire-type-0 length-prefix omission, and bounded parseProto safety (180 trials)', () => {
    forAll<bigint[]>(
      'protobuf.varintRoundTrip',
      0x3c4d5e6f,
      180,
      (rng) => {
        const vals: bigint[] = [];
        const n = rng.int(1, 5);
        for (let i = 0; i < n; i++) {
          const bucket = rng.int(0, 4);
          if (bucket === 0) vals.push(0n);
          else if (bucket === 1) vals.push(BigInt(rng.int(1, 127)));
          else if (bucket === 2) vals.push(BigInt(rng.int(128, 1_000_000)));
          else if (bucket === 3) vals.push((BigInt(rng.int(1, 0x7fffffff)) << 24n) | BigInt(rng.int(0, 0xffffff)));
          else vals.push(0xffff_ffff_ffff_ffffn - BigInt(rng.int(0, 500)));
        }
        return vals;
      },
      (vals) => shrinkArray(vals, shrinkBigInt),
      (vals) => {
        for (const v of vals) {
          const buf = encodeVarint(v);
          expect(buf.length).toBeGreaterThanOrEqual(1);
          expect(buf.length).toBeLessThanOrEqual(10);
          for (let i = 0; i < buf.length - 1; i++) expect(buf[i] & 0x80).toBe(0x80);
          expect(buf[buf.length - 1] & 0x80).toBe(0);
          const decoded = readVarint(buf, 0);
          expect(decoded.bytes).toBe(buf.length);
          expect(decoded.bigValue).toBe(v);
        }
      },
    );

    interface FieldSpec {
      fieldNum: number;
      wireType: 0 | 1 | 2 | 5;
      bytes: number[];
    }
    forAll<FieldSpec[]>(
      'protobuf.encodeParseRoundTrip',
      0x4d5e6f70,
      180,
      (rng) => {
        const count = rng.int(1, 8);
        const specs: FieldSpec[] = [];
        for (let i = 0; i < count; i++) {
          const fieldNum = rng.int(1, 200);
          const wireType = rng.pick([0, 1, 2, 5] as const);
          if (wireType === 0) {
            const v = rng.int(0, 1_000_000);
            specs.push({ fieldNum, wireType, bytes: [...encodeVarint(v)] });
          } else if (wireType === 1) {
            specs.push({ fieldNum, wireType, bytes: Array.from({ length: 8 }, () => rng.int(0, 255)) });
          } else if (wireType === 5) {
            specs.push({ fieldNum, wireType, bytes: Array.from({ length: 4 }, () => rng.int(0, 255)) });
          } else {
            // Valid ASCII/UTF-8 text that must not falsely trigger out-of-bounds
            const str = rng.string(0, 20, 'abcdefghijklmnopqrstuvwxyz0123456789-_ ');
            specs.push({ fieldNum, wireType, bytes: [...Buffer.from(str, 'utf8')] });
          }
        }
        return specs;
      },
      (specs) => shrinkArray(specs),
      (specs) => {
        const encoded = encodeProtoBuf(
          specs.map((s) => ({ tag: (s.fieldNum << 3) | s.wireType, value: Buffer.from(s.bytes) })),
        );
        const parsed = parseProto(encoded, 0, encoded.length);
        expect(parsed).toHaveLength(specs.length);
        for (let i = 0; i < specs.length; i++) {
          expect(parsed[i].fieldNum).toBe(specs[i].fieldNum);
          expect(parsed[i].wireType).toBe(specs[i].wireType);
          expect(parsed[i].end).toBeLessThanOrEqual(encoded.length);
        }
        // Any strict non-empty prefix truncation must either throw RangeError or keep end <= slice.length
        if (encoded.length > 1) {
          const cut = Math.max(1, Math.floor(encoded.length / 2));
          try {
            const partial = parseProto(encoded.subarray(0, cut), 0, cut);
            for (const f of partial) expect(f.end).toBeLessThanOrEqual(cut);
          } catch (e) {
            expect(e instanceof Error).toBe(true);
          }
        }
      },
    );
  });

  it('modelIdentity: unique allocations disjoint from native reserved placeholders & fail-closed ownership checks (180 trials)', () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pbt-id-'));
    try {
      interface IdCase {
        models: IdentityModel[];
        nativeReserved: number[];
      }
      forAll<IdCase>(
        'modelIdentity.allocateAndOwn',
        0x5e6f7081,
        180,
        (rng) => {
          const mCount = rng.int(1, 6);
          const models: IdentityModel[] = Array.from({ length: mCount }, (_, i) => ({
            name: `models/pbt-${i}-${rng.string(2, 6, 'abcdef0123')}`,
            displayName: rng.string(3, 12, 'abcdef0123 '),
          }));
          const rCount = rng.int(0, 6);
          const nativeReserved = Array.from({ length: rCount }, () => rng.int(0, NATIVE_MODEL_CAPACITY - 1));
          return { models, nativeReserved };
        },
        (c) => shrinkArray(c.models).map((models) => ({ ...c, models })),
        ({ models, nativeReserved }) => {
          fs.rmSync(path.join(tmpBase, 'custom_model_identities.json'), { force: true });
          const upstream = {
            models: Object.fromEntries(
              nativeReserved.map((idx, k) => [`native-${k}`, { model: `MODEL_PLACEHOLDER_M${idx}` }]),
            ),
          };
          const allocated = allocateModelIdentities(tmpBase, models, upstream);
          expect(allocated).toHaveLength(models.length);

          const reservedSet = new Set(nativeReserved);
          const assignedPlaceholders = new Set<string>();
          for (const item of allocated) {
            if (!item.placeholderId) continue;
            const idx = placeholderIndex(item.placeholderId)!;
            expect(idx).toBeGreaterThanOrEqual(0);
            expect(idx).toBeLessThan(NATIVE_MODEL_CAPACITY);
            expect(placeholderIndex(item.placeholderValue)).toBe(idx);
            expect(reservedSet.has(idx)).toBe(false);
            expect(assignedPlaceholders.has(item.placeholderId)).toBe(false);
            assignedPlaceholders.add(item.placeholderId);
            expect(isOwnedCustomPlaceholder(tmpBase, item.placeholderId)).toBe(true);
            expect(isOwnedCustomPlaceholder(tmpBase, `models/${item.placeholderId}`)).toBe(true);
          }
          for (const natIdx of reservedSet) {
            expect(isOwnedCustomPlaceholder(tmpBase, `MODEL_PLACEHOLDER_M${natIdx}`)).toBe(false);
          }
        },
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  }, 20_000);

  it('googlePoolFailover: structured quota classification & unambiguous pool resolution (180 trials)', () => {
    interface QuotaCase {
      status: number;
      body: string;
      reason?: string;
      poolCount: number;
      allDisabled: boolean;
      targetModel: string;
    }
    const quotaReasons = [
      'RATE_LIMIT_EXCEEDED',
      'QUOTA_EXCEEDED',
      'QUOTA_EXHAUSTED',
      'DAILY_LIMIT_EXCEEDED',
      'WEEKLY_LIMIT_EXCEEDED',
    ] as const;

    forAll<QuotaCase>(
      'googlePoolFailover.classificationAndPool',
      0x6f708192,
      180,
      (rng) => {
        const status = rng.pick([200, 400, 401, 403, 404, 429, 500, 503]);
        const mode = rng.pick(['prose-quota', 'error-info', 'resource-exhausted', 'non-quota-error'] as const);
        const reason = rng.pick(quotaReasons);
        let body: string;
        if (mode === 'prose-quota') body = 'quota exceeded plain text secret=tok123';
        else if (mode === 'error-info')
          body = JSON.stringify({
            error: { details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason }] },
          });
        else if (mode === 'resource-exhausted') body = JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED' } });
        else body = JSON.stringify({ error: { status: 'PERMISSION_DENIED', details: [{ reason: 'API_KEY_INVALID' }] } });

        return {
          status,
          body,
          reason: mode,
          poolCount: rng.int(0, 3),
          allDisabled: rng.bool(0.3),
          targetModel: rng.pick(['gemini-2.5-pro', 'gemini-3-flash']),
        };
      },
      (c) => (c.poolCount > 1 ? [{ ...c, poolCount: c.poolCount - 1 }] : []),
      ({ status, body, reason, poolCount, allDisabled, targetModel }) => {
        const actual = isGoogleQuotaFailure(status, body);
        if (status === 429) {
          expect(actual).toBe(true);
        } else if (status !== 400 && status !== 403) {
          expect(actual).toBe(false);
        } else if (reason === 'error-info' || reason === 'resource-exhausted') {
          expect(actual).toBe(true);
        } else {
          expect(actual).toBe(false);
        }

        const poolModels = Array.from({ length: poolCount }, (_, i) => ({
          name: `models/pool-${i}`,
          externalModelName: targetModel,
          provider: 'google-cloudcode' as const,
          enabled: true,
          googlePool: { nativeFailoverEnabled: true },
          googleAccounts: [{ id: `a-${i}`, accessToken: 'tok', enabled: !allDisabled }],
        }));
        const resolved = resolveGoogleFailoverPool(poolModels, Buffer.from(JSON.stringify({ model: targetModel })));
        if (poolCount === 1 && !allDisabled) expect(resolved).toBe(poolModels[0]);
        else expect(resolved).toBeUndefined();
      },
    );
  });

  it('modelUtils: capability word-boundary guards, explicit flag precedence, and nativeCheckpointConfig policy (180 trials)', () => {
    interface UtilsCase {
      provider: string;
      name: string;
      supportsThinking?: boolean;
      supportsVision?: boolean;
      contextWindow?: number;
      maxOutputTokens?: number;
      effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
    }
    const falseFriendNames = ['models/pro1-chat', 'models/bar1-8b', 'models/coreo3-mini', 'models/qwen3.8:27b'] as const;
    const thinkingNames = ['models/o4-mini', 'models/gpt-5-codex', 'models/gemini-2.5-pro', 'models/qwen3:8b'] as const;

    forAll<UtilsCase>(
      'modelUtils.capabilitiesAndCheckpoints',
      0x708192a3,
      180,
      (rng) => ({
        provider: rng.pick(['ollama', 'openai', 'anthropic', 'google', 'google-cloudcode']),
        name: rng.bool(0.5) ? rng.pick(falseFriendNames) : rng.pick(thinkingNames),
        supportsThinking: rng.bool(0.35) ? rng.bool() : undefined,
        supportsVision: rng.bool(0.35) ? rng.bool() : undefined,
        contextWindow: rng.bool(0.5) ? rng.pick([32768, 85000, 200000]) : undefined,
        maxOutputTokens: rng.bool(0.5) ? rng.pick([4096, 8192, 16384]) : undefined,
        effort: rng.bool(0.6) ? rng.pick(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']) : undefined,
      }),
      (c) => (c.effort !== undefined ? [{ ...c, effort: undefined }] : []),
      (c) => {
        const cfg: CustomModelConfig = {
          name: c.name,
          displayName: c.name,
          provider: c.provider,
          apiUrl: 'https://example.test/v1',
          supportsThinking: c.supportsThinking,
          supportsVision: c.supportsVision,
          contextWindow: c.contextWindow,
          maxOutputTokens: c.maxOutputTokens,
          compactionReasoningEffort: c.effort,
          nativeCompat: true,
        };
        const cap = detectModelCapabilities(cfg);
        if (c.supportsThinking !== undefined) expect(cap.isThinking).toBe(c.supportsThinking);
        else if (c.provider === 'ollama') {
          const expectThink = thinkingNames.includes(c.name as (typeof thinkingNames)[number]);
          expect(cap.isThinking).toBe(expectThink);
        }
        if (c.supportsVision !== undefined) expect(cap.supportsImages).toBe(c.supportsVision);
        else if (c.provider === 'anthropic' || c.provider === 'google' || c.provider === 'google-cloudcode') {
          expect(cap.supportsImages).toBe(true);
        }

        const nat = nativeCatalogCapabilities(cfg);
        expect(nat.maxTokens).toBeGreaterThan(0);
        expect(nat.maxOutputTokens).toBeGreaterThan(0);

        const cp = nativeCheckpointConfig(cfg);
        if (c.effort && cap.maxTokens > cap.maxOutputTokens) {
          expect(cp?.useLastPlannerModel).toBe(true);
        } else {
          expect(cp).toBeUndefined();
        }
      },
    );
  });

  it('catalog parity: groupedModels effort families and provider/thinking metadata invariants (180 trials)', () => {
    const EFFORT_SUFFIXES = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
    const EFFORT_LABELS: Record<(typeof EFFORT_SUFFIXES)[number], string> = {
      minimal: 'Minimal',
      low: 'Low',
      medium: 'Medium',
      high: 'High',
      xhigh: 'Extra',
      max: 'Max',
      ultra: 'Ultra',
    };

    interface GroupCase {
      baseKey: string;
      suffixes: Array<(typeof EFFORT_SUFFIXES)[number]>;
      collideUpstream: boolean;
      extraSingleton: boolean;
    }
    forAll<GroupCase>(
      'modelCatalog.groupedModels',
      0x8192a3b4,
      180,
      (rng) => {
        const picked = EFFORT_SUFFIXES.filter(() => rng.bool(0.55));
        const suffixes = picked.length > 0 ? picked : [rng.pick(EFFORT_SUFFIXES)];
        return {
          baseKey: `custom-${rng.string(3, 8, 'abcdef0123')}`,
          suffixes,
          collideUpstream: rng.bool(0.35),
          extraSingleton: rng.bool(0.5),
        };
      },
      (c) => (c.suffixes.length > 2 ? [{ ...c, suffixes: c.suffixes.slice(0, -1) }] : []),
      ({ baseKey, suffixes, collideUpstream, extraSingleton }) => {
        const entries = suffixes.map((s) => ({
          slug: `${baseKey}-${s}`,
          mapEntry: { displayName: `Family (${s} thinking)` },
          listEntry: { name: `models/${baseKey}-${s}` },
        }));
        if (extraSingleton) {
          entries.push({
            slug: 'custom-solo-high',
            mapEntry: { displayName: 'Solo (High)' },
            listEntry: { name: 'models/solo-high' },
          });
        }
        const upstreamGrouped = collideUpstream
          ? { [baseKey]: { displayName: 'Upstream Keep', defaultThinkingSuffix: 'native' } }
          : undefined;
        const merged = mergeCloudCodeCatalog(
          upstreamGrouped ? { models: {}, groupedModels: upstreamGrouped } : { models: {} },
          entries,
        ) as {
          groupedModels?: Record<string, {
            displayName: string;
            supportedThinkingLevels: Array<{ thinkingSuffix: string; thinkingDisplayName: string }>;
            defaultThinkingSuffix: string;
          }>;
        };

        const uniqueSuffixes = EFFORT_SUFFIXES.filter((s) => suffixes.includes(s));
        const qualifies = uniqueSuffixes.length >= 2 && !collideUpstream;
        if (!qualifies && !collideUpstream) {
          expect(merged).not.toHaveProperty('groupedModels');
          return;
        }
        if (collideUpstream) {
          expect(merged.groupedModels?.[baseKey]).toEqual({
            displayName: 'Upstream Keep',
            defaultThinkingSuffix: 'native',
          });
          expect(merged.groupedModels).not.toHaveProperty('custom-solo');
          return;
        }
        const group = merged.groupedModels?.[baseKey];
        expect(group).toBeDefined();
        if (!group) return;
        expect(group.displayName).toBe('Family');
        expect(group.supportedThinkingLevels).toEqual(
          uniqueSuffixes.map((s) => ({ thinkingSuffix: s, thinkingDisplayName: EFFORT_LABELS[s] })),
        );
        const expectedDefault = uniqueSuffixes.includes('medium')
          ? 'medium'
          : uniqueSuffixes.includes('high')
            ? 'high'
            : uniqueSuffixes[0];
        expect(group.defaultThinkingSuffix).toBe(expectedDefault);
        expect(merged.groupedModels).not.toHaveProperty('custom-solo');
      },
    );

    const ALL_PROVIDERS = new Set([
      'MODEL_PROVIDER_GOOGLE',
      'MODEL_PROVIDER_ANTHROPIC',
      'MODEL_PROVIDER_DEEPSEEK',
      'MODEL_PROVIDER_XAI',
      'MODEL_PROVIDER_KIMI',
      'MODEL_PROVIDER_GLM',
      'MODEL_PROVIDER_OPENAI',
    ]);
    forAll<{
      provider: string;
      apiFormat?: 'openai' | 'anthropic' | 'google';
      extName: string;
      gateway: boolean;
      supportsThinking?: boolean;
      reasoningEffort?: CustomModel['reasoningEffort'];
      thinkingBudget?: number;
    }>(
      'proxy.providerAndThinkingConfig',
      0x92a3b4c5,
      180,
      (rng) => ({
        provider: rng.pick(['openai', 'anthropic', 'google', 'google-cloudcode', 'deepseek', 'xai', 'kimi', 'glm', 'ollama']),
        apiFormat: rng.bool(0.7) ? rng.pick(['openai', 'anthropic', 'google'] as const) : undefined,
        extName: rng.pick(['gpt-4o', 'gemini-2.5-pro', 'claude-4', 'deepseek-r1', 'grok-3', 'moonshot-v1', 'glm-4']),
        gateway: rng.bool(0.3),
        supportsThinking: rng.bool(0.5) ? rng.bool() : undefined,
        reasoningEffort: rng.bool(0.75)
          ? rng.pick(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const)
          : undefined,
        thinkingBudget: rng.bool(0.5) ? rng.pick([0, -100, 0.5, 512, 4096.7, 16384, 3_000_000_000]) : undefined,
      }),
      (c) => (c.thinkingBudget !== undefined ? [{ ...c, thinkingBudget: undefined }] : []),
      (c) => {
        const model = {
          name: 'models/pbt-catalog-1',
          displayName: 'PBT Catalog',
          description: '',
          provider: c.provider,
          apiFormat: c.apiFormat,
          externalModelName: c.extName,
          apiUrl: 'https://example.test/v1',
          apiKey: '',
          gateway: c.gateway,
          supportsThinking: c.supportsThinking,
          reasoningEffort: c.reasoningEffort,
          thinkingBudget: c.thinkingBudget,
        } as CustomModel;
        const resolvedProvider = resolveModelProviderForCatalog(model);
        expect(ALL_PROVIDERS.has(resolvedProvider)).toBe(true);

        const cap = detectModelCapabilities(model);
        const thinkingCfg = catalogThinkingConfig(model, cap);
        if (!cap.isThinking || c.reasoningEffort === 'none') {
          expect(thinkingCfg).toEqual({});
        } else {
          if (thinkingCfg.thinkingLevel !== undefined) {
            expect(typeof thinkingCfg.thinkingLevel).toBe('number');
            expect(Number.isInteger(thinkingCfg.thinkingLevel)).toBe(true);
            expect([1, 2, 3, 4, 6, 7]).toContain(thinkingCfg.thinkingLevel);
          }
          if (typeof thinkingCfg.thinkingBudget === 'number') {
            expect(Number.isInteger(thinkingCfg.thinkingBudget)).toBe(true);
            expect(thinkingCfg.thinkingBudget).toBeGreaterThan(0);
            expect(thinkingCfg.thinkingBudget).toBeLessThanOrEqual(2_147_483_647);
            expect(thinkingCfg.minThinkingBudget).toBe(Math.min(1024, thinkingCfg.thinkingBudget as number));
          }
          if (!c.reasoningEffort && !(typeof c.thinkingBudget === 'number' && Math.floor(c.thinkingBudget) >= 1)) {
            expect(thinkingCfg).toEqual({ thinkingBudget: 8192, minThinkingBudget: 1024 });
          }
        }
      },
    );
  });
});
