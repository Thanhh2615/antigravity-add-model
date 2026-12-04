import { afterAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CustomModel } from '../proxy';
import { catalogModelSlug, legacyModelSlug, localModelSlug } from '../proxy/modelCatalog';
import { resolveConfiguredSubagentModel } from '../proxy/subagentModels';
import { SubagentRoutingBridge } from '../proxy/subagentRouting';
import type { GeminiBody } from '../proxy/requestOptions';
import { validateCustomModel } from '../schemaValidator';
import { ModelStore, isMaskedSecret } from '../modelStore';

vi.setConfig({ testTimeout: 20000 });
const TRIALS = 180;

/** Deterministic 32-bit seeded PRNG (Mulberry32). */
class SeededRng {
  private state: number;
  constructor(readonly seed: number) {
    this.state = seed >>> 0;
  }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  bool(probability = 0.5): boolean {
    return this.next() < probability;
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)];
  }
  string(alphabet: string, minLen: number, maxLen: number): string {
    const len = this.int(minLen, maxLen);
    let out = '';
    for (let i = 0; i < len; i++) out += alphabet[this.int(0, alphabet.length - 1)];
    return out;
  }
  shuffle<T>(items: readonly T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }
}

/** Run property trials with deterministic shrinking on failure. */
function checkProperty<T>(
  name: string,
  seed: number,
  trials: number,
  generate: (rng: SeededRng, trial: number) => T,
  shrink: (value: T) => T[],
  property: (value: T) => void,
): void {
  const rng = new SeededRng(seed);
  const fails = (candidate: T): Error | undefined => {
    try {
      property(candidate);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  };

  for (let trial = 0; trial < trials; trial++) {
    const sample = generate(rng, trial);
    const initialError = fails(sample);
    if (!initialError) continue;

    let minimal = sample;
    let minimalError = initialError;
    for (let round = 0; round < 40; round++) {
      let improved = false;
      for (const candidate of shrink(minimal)) {
        const candidateError = fails(candidate);
        if (candidateError) {
          minimal = candidate;
          minimalError = candidateError;
          improved = true;
          break;
        }
      }
      if (!improved) break;
    }

    throw new Error(
      `Property "${name}" failed at trial ${trial} (seed=${seed}).\nShrunk counterexample: ${JSON.stringify(minimal)}\nCause: ${minimalError.message}`,
    );
  }
}

function shrinkString(value: string): string[] {
  if (!value.length) return [];
  const candidates: string[] = [];
  if (value.length > 1) candidates.push(value.slice(0, Math.floor(value.length / 2)), value.slice(1), value.slice(0, -1));
  else candidates.push('');
  return candidates;
}

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('zero-dependency property-based tests (seeded + shrinking)', () => {
  it('SubagentRoutingBridge preserves casing, <= 40 char tool IDs, routing fidelity, and snapshot stripping across 180 trials', () => {
    const CUSTOM_MODELS = ['models/alpha', 'models/beta', 'models/gamma'] as const;
    const resolve = (selector: string) =>
      (CUSTOM_MODELS as readonly string[]).includes(selector) ? selector : undefined;

    type SubagentCase = {
      isLowercase: boolean;
      isFlat: boolean;
      selectors: (string | undefined)[];
      prosePrefix: string;
      proseSuffix: string;
      includeStrayBrace: boolean;
      includeStrayQuote: boolean;
      includeNonJsonWrapper: boolean;
    };

    checkProperty<SubagentCase>(
      'SubagentRoutingBridge round-trip & snapshot invariants',
      0x5a17b001,
      TRIALS,
      (rng) => {
        const isFlat = rng.bool(0.35);
        const count = isFlat ? 1 : rng.int(1, 4);
        const choices = [...CUSTOM_MODELS, 'inherit', 'pro', 'flash', undefined];
        const selectors = Array.from({ length: count }, () => rng.pick(choices));
        return {
          isLowercase: rng.bool(0.5),
          isFlat,
          selectors,
          prosePrefix: rng.string('abc 123\n\t{}[]"\':,', 0, 24),
          proseSuffix: rng.string('xyz 789\n{}[]"\'', 0, 24),
          includeStrayBrace: rng.bool(0.6),
          includeStrayQuote: rng.bool(0.6),
          includeNonJsonWrapper: rng.bool(0.6),
        };
      },
      (sample) => {
        const out: SubagentCase[] = [];
        if (sample.selectors.length > 1) {
          out.push({ ...sample, selectors: sample.selectors.slice(0, -1) });
        }
        for (const p of shrinkString(sample.prosePrefix)) out.push({ ...sample, prosePrefix: p });
        for (const s of shrinkString(sample.proseSuffix)) out.push({ ...sample, proseSuffix: s });
        if (sample.includeStrayBrace) out.push({ ...sample, includeStrayBrace: false });
        if (sample.includeStrayQuote) out.push({ ...sample, includeStrayQuote: false });
        if (sample.includeNonJsonWrapper) out.push({ ...sample, includeNonJsonWrapper: false });
        return out;
      },
      (sample) => {
        const bridge = new SubagentRoutingBridge();
        const parentId = 'parent-conv';
        const parentBody: GeminiBody = {
          conversationId: parentId,
          contents: [{ role: 'user', parts: [{ text: 'Parent turn' }] }],
        };
        const context = bridge.prepareRequest(parentBody, resolve, 'models/alpha').context;
        context.modelName = 'models/alpha';

        const makeEntry = (sel: string | undefined, idx: number): Record<string, unknown> => {
          const promptText = `Task-${idx}`;
          if (sample.isLowercase) {
            return { ...(sel !== undefined ? { model: sel } : {}), prompt: promptText };
          }
          return { ...(sel !== undefined ? { Model: sel } : {}), Prompt: promptText };
        };

        const args = sample.isFlat
          ? makeEntry(sample.selectors[0], 0)
          : { [sample.isLowercase ? 'subagents' : 'Subagents']: sample.selectors.map(makeEntry) };

        const candidate = {
          content: {
            role: 'model',
            parts: [{ functionCall: { name: 'invoke_subagent', args } }],
          },
        };
        const candidateSnapshot = structuredClone(candidate);
        const rewritten = bridge.rewriteCandidate(candidate, context, resolve);
        expect(candidate).toEqual(candidateSnapshot);

        const call = rewritten.content.parts[0].functionCall as { id?: string; args: Record<string, unknown> };
        if (call.id !== undefined) expect(call.id.length).toBeLessThanOrEqual(40);

        const rewrittenEntries = sample.isFlat
          ? [call.args]
          : (call.args[sample.isLowercase ? 'subagents' : 'Subagents'] as Record<string, unknown>[]);

        const expectedTargets: (string | undefined)[] = [];
        for (let i = 0; i < rewrittenEntries.length; i++) {
          const entry = rewrittenEntries[i];
          const sel = sample.selectors[i];
          const expectedModel =
            sel === undefined || sel === 'inherit'
              ? 'models/alpha'
              : (CUSTOM_MODELS as readonly string[]).includes(sel)
                ? sel
                : undefined;
          expectedTargets.push(expectedModel);

          if (sample.isLowercase) {
            expect(entry).not.toHaveProperty('Model');
            expect(entry).not.toHaveProperty('Prompt');
          } else {
            expect(entry).not.toHaveProperty('model');
            expect(entry).not.toHaveProperty('prompt');
          }

          const promptField = sample.isLowercase ? 'prompt' : 'Prompt';
          const emittedPrompt = String(entry[promptField]);
          if (expectedModel) {
            expect(emittedPrompt).toContain('[antigravity-subagent-route:');
            expect(entry[sample.isLowercase ? 'model' : 'Model']).toBe('inherit');
          } else {
            expect(emittedPrompt).toBe(`Task-${i}`);
          }
        }

        // Test historical snapshot stripping in prose with stray braces/quotes/non-JSON wrappers
        const firstCustomIdx = expectedTargets.findIndex(Boolean);
        if (firstCustomIdx >= 0) {
          const promptField = sample.isLowercase ? 'prompt' : 'Prompt';
          const emittedPrompt = String(rewrittenEntries[firstCustomIdx][promptField]);
          const jsonSnap = JSON.stringify({ spec: { initialPrompt: emittedPrompt } });
          const wrappedSnap = sample.includeNonJsonWrapper ? `{ meta: not_json, snap: ${jsonSnap} }` : jsonSnap;
          const stray = `${sample.includeStrayBrace ? '{' : ''}${sample.includeStrayQuote ? '"' : ''}`;
          const parentProse = `${sample.prosePrefix}\n${stray}\n${wrappedSnap}\n${sample.proseSuffix}`;
          const parentReq: GeminiBody = {
            conversationId: parentId,
            contents: [{ role: 'user', parts: [{ text: parentProse }] }],
          };
          const parentBefore = structuredClone(parentReq);
          const cleaned = bridge.prepareRequest(parentReq, resolve);
          expect(parentReq).toEqual(parentBefore);
          expect(cleaned.modelName).toBeUndefined();
          expect(cleaned.body.contents![0].parts![0].text).not.toContain('[antigravity-subagent-route:');

          // Route actual child cleanly after historical snapshot was cleaned
          const childReq: GeminiBody = {
            conversationId: 'child-conv',
            contents: [{ role: 'user', parts: [{ text: emittedPrompt }] }],
          };
          const childPrepared = bridge.prepareRequest(childReq, resolve);
          expect(childPrepared.modelName).toBe(expectedTargets[firstCustomIdx]);
          expect(childPrepared.body.contents![0].parts![0].text).toBe(`Task-${firstCustomIdx}`);
        }

        // Verify history restore preserves casing
        const replayReq: GeminiBody = {
          conversationId: parentId,
          contents: [{ role: 'user', parts: [{ text: 'Parent turn' }] }, rewritten.content],
        };
        const restored = bridge.prepareRequest(replayReq, resolve);
        const restoredCall = restored.body.contents![1].parts![0].functionCall as { args: Record<string, unknown> };
        const restoredEntries = sample.isFlat
          ? [restoredCall.args]
          : (restoredCall.args[sample.isLowercase ? 'subagents' : 'Subagents'] as Record<string, unknown>[]);
        for (let i = 0; i < restoredEntries.length; i++) {
          const entry = restoredEntries[i];
          if (sample.isLowercase) {
            expect(entry).not.toHaveProperty('Model');
            expect(entry).not.toHaveProperty('Prompt');
            expect(entry.prompt).toBe(`Task-${i}`);
            expect(entry.model).toBe(sample.selectors[i]);
          } else {
            expect(entry).not.toHaveProperty('model');
            expect(entry).not.toHaveProperty('prompt');
            expect(entry.Prompt).toBe(`Task-${i}`);
            expect(entry.Model).toBe(sample.selectors[i]);
          }
        }
      },
    );
  });

  it('resolveConfiguredSubagentModel fails closed on disabled models and computes catalogModelSlug across full list across 180 trials', () => {
    type ModelSpec = {
      name: string;
      externalModelName: string;
      displayName: string;
      enabled: boolean;
    };
    const makeCustom = (spec: ModelSpec): CustomModel => ({
      name: spec.name,
      displayName: spec.displayName,
      description: '',
      provider: 'openai',
      apiUrl: 'http://127.0.0.1:1/v1',
      apiKey: '',
      externalModelName: spec.externalModelName,
      enabled: spec.enabled,
    });

    checkProperty<{ specs: ModelSpec[]; order: number[] }>(
      'resolveConfiguredSubagentModel fail-closed & full-list slug scoping',
      0x5a17b002,
      TRIALS,
      (rng) => {
        const count = rng.int(2, 6);
        const tails = ['shared-tail', 'alpha', 'beta', 'gamma'];
        const specs: ModelSpec[] = [];
        for (let i = 0; i < count; i++) {
          const tail = rng.pick(tails);
          const prefix = i === 0 ? 'models/' : rng.pick(['models/', 'models/team/', 'models/org/']);
          specs.push({
            name: `${prefix}${tail}-${i}`,
            externalModelName: rng.pick(['shared-ext', `ext-${i}`, `vendor/${tail}`]),
            displayName: rng.pick(['Shared Label', `Display ${i}`]),
            enabled: rng.bool(0.55),
          });
        }
        // Guarantee at least one disabled model whose last segment collides with an enabled model
        specs[0] = {
          name: 'models/collide',
          externalModelName: 'shared-ext',
          displayName: 'Disabled Exact',
          enabled: false,
        };
        specs[1] = {
          name: 'models/team/collide',
          externalModelName: 'shared-ext',
          displayName: 'Enabled Collision',
          enabled: true,
        };
        const order = rng.shuffle(specs.map((_, idx) => idx));
        return { specs, order };
      },
      (sample) => {
        if (sample.specs.length <= 2) return [];
        const trimmed = sample.specs.slice(0, -1);
        const order = sample.order.filter((i) => i < trimmed.length);
        return [{ specs: trimmed, order }];
      },
      ({ specs, order }) => {
        const models = order.map((idx) => makeCustom(specs[idx]));
        // Every disabled exact model.name MUST fail closed without Tier-3 fallthrough
        for (const m of models) {
          if (m.enabled === false) {
            expect(resolveConfiguredSubagentModel(models, m.name)).toBeUndefined();
          }
        }
        // Ambiguous shared-ext legacy slug must never resolve to models[1]
        const sharedLegacy = legacyModelSlug({ name: 'models/team/collide', externalModelName: 'shared-ext' });
        expect(resolveConfiguredSubagentModel(models, sharedLegacy)).toBeUndefined();

        // Enabled unique localModelSlug & exact unique enabled name always resolve to that model
        for (const m of models) {
          const sameNameCount = models.filter((other) => other.name === m.name).length;
          if (m.enabled !== false && sameNameCount === 1) {
            expect(resolveConfiguredSubagentModel(models, m.name)).toBe(m);
            expect(resolveConfiguredSubagentModel(models, localModelSlug(m))).toBe(m);
            expect(resolveConfiguredSubagentModel(models, catalogModelSlug(m, models))).toBe(m);
          }
        }
      },
    );
  });

  it('validateCustomModel accepts sound configs and rejects injected invariant violations across 180 trials', () => {
    const PROVIDERS = ['openai', 'anthropic', 'google', 'google-cloudcode', 'deepseek', 'kimi', 'ollama'] as const;
    const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
    type ViolationKind =
      | 'empty-suffix'
      | 'falsy-string-field'
      | 'bad-anthropic-budget-small'
      | 'bad-anthropic-budget-ge-output'
      | 'cloudcode-auth-header'
      | 'header-control-char';

    type ValidatorCase = {
      model: Record<string, unknown>;
      violation: ViolationKind;
      falsyValue: unknown;
      falsyField: 'externalModelName' | 'displayName' | 'apiKey' | 'description';
      badSuffix: string;
      badControlChar: string;
    };

    checkProperty<ValidatorCase>(
      'validateCustomModel sound acceptance & strict rejection',
      0x5a17b003,
      TRIALS,
      (rng) => {
        const provider = rng.pick(PROVIDERS);
        const apiFormat =
          provider === 'google-cloudcode'
            ? 'google'
            : provider === 'anthropic'
              ? 'anthropic'
              : provider === 'google'
                ? 'google'
                : rng.bool(0.5)
                  ? undefined
                  : 'openai';
        const effectiveFormat =
          apiFormat ??
          (['deepseek', 'kimi'].includes(provider) ? 'anthropic' : provider === 'google-cloudcode' ? 'google' : 'openai');
        const contextWindow = rng.int(16384, 200000);
        const maxOutputTokens = rng.int(2048, Math.min(32768, contextWindow - 1024));
        const thinkingBudget =
          effectiveFormat === 'anthropic'
            ? rng.bool(0.2)
              ? 0
              : rng.int(1024, maxOutputTokens - 1)
            : rng.int(0, 4096);
        const efforts = rng.shuffle(EFFORTS).slice(0, rng.int(1, EFFORTS.length));
        const selectedEffort = rng.pick(efforts);
        const model: Record<string, unknown> = {
          name: `models/${rng.string('abcdefghijklmnopqrstuvwxyz0123456789-', 3, 16)}`,
          provider,
          ...(apiFormat ? { apiFormat } : {}),
          apiUrl:
            provider === 'google-cloudcode'
              ? 'https://daily-cloudcode-pa.googleapis.com'
              : `https://${rng.string('abcdefgh', 4, 10)}.example.test/v1`,
          externalModelName: rng.string('abcdef012345-', 3, 14),
          displayName: rng.string('Abcdef 123', 1, 16),
          description: rng.string('desc 123', 0, 20),
          apiKey: provider === 'google-cloudcode' ? '' : rng.string('abcXYZ0123...', 4, 20),
          contextWindow,
          maxOutputTokens,
          thinkingBudget,
          supportedReasoningEfforts: efforts,
          reasoningEffort: selectedEffort,
          defaultReasoningEffort: selectedEffort,
          customHeaders: { 'X-Tenant-Id': rng.string('abc123_-', 1, 12) },
        };
        return {
          model,
          violation: rng.pick([
            'empty-suffix',
            'falsy-string-field',
            'bad-anthropic-budget-small',
            'bad-anthropic-budget-ge-output',
            'cloudcode-auth-header',
            'header-control-char',
          ] as const),
          falsyValue: rng.pick([false, 0, null]),
          falsyField: rng.pick(['externalModelName', 'displayName', 'apiKey', 'description'] as const),
          badSuffix: rng.pick(['models/', '/', 'models/   ', 'provider/']),
          badControlChar: rng.pick(['\0', '\x01', '\x07', '\x08']),
        };
      },
      () => [],
      (sample) => {
        expect(validateCustomModel(sample.model)).toEqual({ valid: true });

        const invalid = structuredClone(sample.model);
        switch (sample.violation) {
          case 'empty-suffix':
            invalid.name = sample.badSuffix;
            break;
          case 'falsy-string-field':
            invalid[sample.falsyField] = sample.falsyValue;
            break;
          case 'bad-anthropic-budget-small':
            invalid.provider = 'anthropic';
            invalid.apiFormat = 'anthropic';
            invalid.thinkingBudget = 512;
            break;
          case 'bad-anthropic-budget-ge-output':
            invalid.provider = 'anthropic';
            invalid.apiFormat = 'anthropic';
            invalid.maxOutputTokens = 4096;
            invalid.thinkingBudget = 4096;
            break;
          case 'cloudcode-auth-header':
            invalid.provider = 'google-cloudcode';
            invalid.apiFormat = 'google';
            invalid.customHeaders = { Authorization: 'Bearer illegal' };
            break;
          case 'header-control-char':
            invalid.customHeaders = { 'X-Bad': `val${sample.badControlChar}end` };
            break;
        }
        expect(validateCustomModel(invalid).valid).toBe(false);
      },
    );
  });

  it('ModelStore secret round-trip preserves real secrets including "..." and "***" across 180 trials', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pbt-store-'));
    tempDirs.push(dir);
    const filename = path.join(dir, 'custom_models.json');
    const codec = {
      encryptString: (value: string) => `enc:${Buffer.from(value, 'utf8').toString('base64')}`,
      decryptString: (value: string) =>
        value.startsWith('enc:') ? Buffer.from(value.slice(4), 'base64').toString('utf8') : value,
    };
    const TOKENS = ['...', '***', 'a', 'B', '1', '-', '_', '/', '=', '+', '.', '*', 'é', '中'] as const;

    type SecretCase = {
      apiKey: string;
      headerVal: string;
      accessToken: string;
      refreshToken: string;
      clientSecret: string;
    };

    const makeSecret = (rng: SeededRng): string => {
      const parts = Array.from({ length: rng.int(2, 6) }, () => rng.pick(TOKENS));
      let joined = parts.join('');
      if (/^\*{3,}$/.test(joined) || joined === '********' || joined === 'none' || !joined) joined = 'sk...***-safe';
      if (/^(enc:|local-gcm:|DECRYPTION_FAILED)/.test(joined)) joined = `k-${joined}`;
      return joined;
    };

    checkProperty<SecretCase>(
      'ModelStore secret round-trip & masking',
      0x5a17b004,
      TRIALS,
      (rng) => ({
        apiKey: makeSecret(rng),
        headerVal: makeSecret(rng),
        accessToken: makeSecret(rng),
        refreshToken: makeSecret(rng),
        clientSecret: makeSecret(rng),
      }),
      (sample) => {
        const out: SecretCase[] = [];
        for (const s of shrinkString(sample.apiKey)) {
          if (s && s !== '********' && s !== 'none') out.push({ ...sample, apiKey: s });
        }
        for (const s of shrinkString(sample.headerVal)) {
          if (s && s !== '********') out.push({ ...sample, headerVal: s });
        }
        return out;
      },
      (sample) => {
        expect(isMaskedSecret(sample.apiKey)).toBe(false);
        expect(isMaskedSecret(sample.headerVal)).toBe(false);
        if (fs.existsSync(filename)) fs.unlinkSync(filename);
        const store = new ModelStore(filename, codec);
        store.save({
          name: 'models/pbt-secret',
          provider: 'google-cloudcode',
          apiUrl: 'https://daily-cloudcode-pa.googleapis.com',
          externalModelName: 'gemini-pro',
          apiKey: sample.apiKey,
          customHeaders: { 'X-Secret': sample.headerVal },
          googleAccounts: [
            {
              id: 'acc-1',
              accessToken: sample.accessToken,
              refreshToken: sample.refreshToken,
              clientSecret: sample.clientSecret,
            },
          ],
        });

        const diskText = fs.readFileSync(filename, 'utf8');
        for (const secret of [sample.apiKey, sample.headerVal, sample.accessToken, sample.refreshToken, sample.clientSecret]) {
          if (secret.length >= 4) expect(diskText).not.toContain(JSON.stringify(secret));
        }

        const listed = store.list();
        expect(listed[0].apiKey).toBe('********');
        expect((listed[0].customHeaders as Record<string, string>)['X-Secret']).toBe('********');
        expect((listed[0].googleAccounts as Record<string, unknown>[])[0]).toMatchObject({
          accessToken: '********',
          refreshToken: '********',
          clientSecret: '********',
        });

        // Masked re-save preserves every real encrypted secret intact
        store.save({ ...listed[0], displayName: 'Edited Masked' });
        const stored = store.read()[0];
        expect(codec.decryptString(stored.apiKey!)).toBe(sample.apiKey);
        expect(codec.decryptString((stored.customHeaders as Record<string, string>)['X-Secret'])).toBe(sample.headerVal);
        const acc = (stored.googleAccounts as Record<string, string>[])[0];
        expect(codec.decryptString(acc.accessToken)).toBe(sample.accessToken);
        expect(codec.decryptString(acc.refreshToken)).toBe(sample.refreshToken);
        expect(codec.decryptString(acc.clientSecret)).toBe(sample.clientSecret);
      },
    );
  });
});
