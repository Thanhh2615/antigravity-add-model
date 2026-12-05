import * as googlePoolFailover from '../proxy/googlePoolFailover';
import * as loopbackSecurity from '../proxy/loopbackSecurity';
import * as subagentRoutingModule from '../proxy/subagentRouting';
import * as subagentModels from '../proxy/subagentModels';
import * as nativeSubagentResponse from '../proxy/nativeSubagentResponse';
import { afterAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import {
  detectModelCapabilities,
  detectModelCapabilitiesByName,
  nativeCatalogCapabilities,
  nativeModelExperiments,
} from '../proxy/modelUtils';
import { validateCustomModel } from '../schemaValidator';
import * as modelCatalog from '../proxy/modelCatalog';
import { runCustomModelRequest } from '../proxy/customRequest';
import { stopCleanupInterval } from '../proxy/shared';
import { allocateModelIdentities, IdentityModel } from '../modelIdentity';

const identityDirectories: string[] = [];
afterAll(() => {
  stopCleanupInterval();
  for (const directory of identityDirectories) {
    if (path.dirname(directory) !== path.resolve(tmpdir()) || !path.basename(directory).startsWith('agy-catalog-'))
      throw new Error('Unexpected cleanup path');
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const VALID_API_PROVIDERS = new Set([
  'API_PROVIDER_UNSPECIFIED',
  'API_PROVIDER_INTERNAL',
  'API_PROVIDER_GOOGLE_VERTEX',
  'API_PROVIDER_GOOGLE_GEMINI',
  'API_PROVIDER_ANTHROPIC_VERTEX',
  'API_PROVIDER_GOOGLE_EVERGREEN',
  'API_PROVIDER_OPENAI_VERTEX',
  'API_PROVIDER_OPENAI_RESPONSES_VERTEX',
]);

const VALID_MODEL_PROVIDERS = new Set([
  'MODEL_PROVIDER_UNSPECIFIED',
  'MODEL_PROVIDER_ANTIGRAVITY',
  'MODEL_PROVIDER_OPENAI',
  'MODEL_PROVIDER_ANTHROPIC',
  'MODEL_PROVIDER_GOOGLE',
  'MODEL_PROVIDER_XAI',
  'MODEL_PROVIDER_DEEPSEEK',
  'MODEL_PROVIDER_GLM',
  'MODEL_PROVIDER_KIMI',
]);

const VALID_THINKING_LEVEL_INTS = new Set([1, 2, 3, 4, 6, 7]);

const MODEL_DETAILS_TYPES: Record<string, 'string' | 'bool' | 'int32' | 'enum' | 'mimeMap' | 'stringArray' | 'object'> = {
  displayName: 'string',
  supportsImages: 'bool',
  supportsThinking: 'bool',
  thinkingBudget: 'int32',
  minThinkingBudget: 'int32',
  recommended: 'bool',
  maxTokens: 'int32',
  maxOutputTokens: 'int32',
  tokenizerType: 'string',
  quotaInfo: 'object',
  betaWarningMessage: 'string',
  beta: 'bool',
  disabled: 'bool',
  description: 'string',
  model: 'enum',
  apiProvider: 'enum',
  modelProvider: 'enum',
  supportsCumulativeContext: 'bool',
  tabJumpPrintLineRange: 'bool',
  supportsEstimateTokenCounter: 'bool',
  isInternal: 'bool',
  addCursorToFindReplaceTarget: 'bool',
  promptTemplaterType: 'enum',
  toolFormatterType: 'enum',
  supportsRawThinking: 'bool',
  supportsVideo: 'bool',
  supportsPdf: 'bool',
  requiresLeadInGeneration: 'bool',
  tagTitle: 'string',
  tagDescription: 'string',
  requiresNoXmlToolExamples: 'bool',
  supportedMimeTypes: 'mimeMap',
  requiresImageOutputOutsideFunctionResponses: 'bool',
  preview: 'bool',
  thinkingLevel: 'int32',
  toolResponseKey: 'string',
  modelExperiments: 'object',
  supportsThoughtCirculation: 'bool',
  vertexModelId: 'string',
  supportsDeferredToolLoading: 'bool',
  modelUrl: 'string',
  supportsAdaptiveThinking: 'bool',
  ignoreExperimentNames: 'stringArray',
  beyondModelInfo: 'object',
  supportsModelInfoOverride: 'bool',
  modelExperimentIds: 'stringArray',
  iconDetails: 'object',
  supportsMidConversationDeveloperInstructions: 'bool',
};

function assertValidProtoInt32(value: unknown, fieldPath: string, minimum = 1): void {
  expect(typeof value, `${fieldPath} must be an integer`).toBe('number');
  expect(Number.isInteger(value), `${fieldPath} must be an integer, got ${String(value)}`).toBe(true);
  expect(value as number, `${fieldPath} below minimum ${minimum}`).toBeGreaterThanOrEqual(minimum);
  expect(value as number, `${fieldPath} overflows int32`).toBeLessThanOrEqual(2_147_483_647);
}

/**
 * Validates FetchAvailableModelsResponse against the real `model_configs.proto`
 * FileDescriptorProto extracted from Antigravity's `language_server.exe`.
 */
function assertValidFetchAvailableModelsProtoJson(payload: unknown): void {
  expect(payload && typeof payload === 'object' && !Array.isArray(payload)).toBe(true);
  const root = payload as Record<string, unknown>;
  const allowedRootKeys = new Set([
    'models',
    'defaultAgentModelId',
    'agentModelSorts',
    'commandModelIds',
    'tabModelIds',
    'imageGenerationModelIds',
    'mqueryModelIds',
    'webSearchModelIds',
    'commitMessageModelIds',
    'deprecatedModelIds',
    'audioTranscriptionModelIds',
    'battleModeModelSorts',
    'tieredModelIds',
    'experimentIds',
    'sharedModelExperiments',
    'groupedModels',
  ]);
  for (const key of Object.keys(root)) {
    expect(allowedRootKeys.has(key), `Unknown FetchAvailableModelsResponse field: ${key}`).toBe(true);
  }

  const models = root.models as Record<string, unknown> | undefined;
  expect(models && typeof models === 'object' && !Array.isArray(models)).toBe(true);
  for (const [slug, rawEntry] of Object.entries(models || {})) {
    expect(rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry), `models[${slug}] must be object`).toBe(
      true,
    );
    const entry = rawEntry as Record<string, unknown>;
    for (const [field, value] of Object.entries(entry)) {
      if (value === undefined) continue;
      const expectedType = MODEL_DETAILS_TYPES[field];
      expect(expectedType, `Unknown ModelDetails field: models[${slug}].${field}`).toBeDefined();
      const fieldPath = `models[${slug}].${field}`;
      if (expectedType === 'int32') {
        assertValidProtoInt32(value, fieldPath);
        if (field === 'thinkingLevel') {
          expect(
            VALID_THINKING_LEVEL_INTS.has(value as number),
            `${fieldPath} must be valid master ThinkingLevel int32, got ${String(value)}`,
          ).toBe(true);
        }
      } else if (expectedType === 'bool') {
        expect(typeof value, `${fieldPath} must be bool`).toBe('boolean');
      } else if (expectedType === 'string') {
        expect(typeof value, `${fieldPath} must be string`).toBe('string');
      } else if (expectedType === 'stringArray') {
        expect(Array.isArray(value) && value.every((v) => typeof v === 'string'), `${fieldPath} must be string[]`).toBe(
          true,
        );
      } else if (expectedType === 'mimeMap') {
        expect(value && typeof value === 'object' && !Array.isArray(value), `${fieldPath} must be map`).toBe(true);
        for (const [mime, allowed] of Object.entries(value as Record<string, unknown>)) {
          expect(typeof allowed, `${fieldPath}[${mime}] must be bool`).toBe('boolean');
        }
      } else if (expectedType === 'enum') {
        if (field === 'apiProvider') {
          expect(VALID_API_PROVIDERS.has(String(value)), `${fieldPath} invalid enum ${String(value)}`).toBe(true);
        } else if (field === 'modelProvider') {
          expect(VALID_MODEL_PROVIDERS.has(String(value)), `${fieldPath} invalid enum ${String(value)}`).toBe(true);
        } else if (field === 'model') {
          const placeholderMatch = String(value).match(/^MODEL_PLACEHOLDER_M(\d+)$/);
          expect(
            value === 'MODEL_UNSPECIFIED' || (!!placeholderMatch && Number(placeholderMatch[1]) <= 1650),
            `${fieldPath} invalid placeholder ${String(value)}`,
          ).toBe(true);
        }
      } else if (expectedType === 'object') {
        expect(value && typeof value === 'object' && !Array.isArray(value), `${fieldPath} must be object`).toBe(true);
        if (field === 'modelExperiments') {
          const expMap = (value as Record<string, unknown>).experiments;
          if (expMap !== undefined) {
            expect(expMap && typeof expMap === 'object' && !Array.isArray(expMap)).toBe(true);
            for (const [expKey, expVal] of Object.entries(expMap as Record<string, unknown>)) {
              expect(expVal && typeof expVal === 'object' && !Array.isArray(expVal)).toBe(true);
              for (const evKey of Object.keys(expVal as Record<string, unknown>)) {
                expect(
                  ['boolValue', 'floatValue', 'intValue', 'stringValue'].includes(evKey),
                  `${fieldPath}.experiments[${expKey}].${evKey} unknown ExperimentValue key`,
                ).toBe(true);
              }
            }
          }
        }
      }
    }
  }

  if (root.groupedModels !== undefined) {
    expect(
      root.groupedModels && typeof root.groupedModels === 'object' && !Array.isArray(root.groupedModels),
      'groupedModels must be map',
    ).toBe(true);
    for (const [groupKey, groupVal] of Object.entries(root.groupedModels as Record<string, unknown>)) {
      expect(groupVal && typeof groupVal === 'object' && !Array.isArray(groupVal)).toBe(true);
      const grp = groupVal as Record<string, unknown>;
      for (const k of Object.keys(grp)) {
        expect(
          ['displayName', 'supportedThinkingLevels', 'defaultThinkingSuffix'].includes(k),
          `Unknown ModelVariantList field groupedModels[${groupKey}].${k}`,
        ).toBe(true);
      }
      if (Array.isArray(grp.supportedThinkingLevels)) {
        for (const lvl of grp.supportedThinkingLevels) {
          expect(lvl && typeof lvl === 'object' && !Array.isArray(lvl)).toBe(true);
          for (const lk of Object.keys(lvl as Record<string, unknown>)) {
            expect(['thinkingSuffix', 'thinkingDisplayName'].includes(lk)).toBe(true);
          }
        }
      }
    }
  }
}

const compiled = ts.transpileModule(fs.readFileSync(path.resolve('src/proxy.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText;

type Failure = 'error' | 'timeout' | 'before-headers' | 'upstream-error';
function requestModels(
  url: string,
  body: unknown,
  failure?: Failure,
  config: Record<string, unknown> = {},
  fixture?: {
    models: Record<string, unknown>[];
    captureHandler: (handler: http.RequestListener) => void;
  },
) {
  const identityDirectory = fs.mkdtempSync(path.join(tmpdir(), 'agy-catalog-'));
  identityDirectories.push(identityDirectory);
  const models =
    fixture?.models ||
    [
      { externalModelName: 'deepseek-vl2', displayName: 'Automatic vision' },
      { externalModelName: 'deepseek-r1', displayName: 'Enabled vision', supportsVision: true },
      { externalModelName: 'deepseek-ai/Janus-Pro-7B', displayName: 'Disabled vision', supportsVision: false },
    ].map((model, i) => ({
      ...model,
      name: `models/custom-${i}`,
      provider: 'deepseek',
      apiFormat: 'openai',
      apiUrl: 'https://example.test/v1',
      apiKey: '',
      description: 'A custom model',
      ...config,
    }));
  const request = (_url: URL, _options: unknown, callback: (response: EventEmitter) => void) => {
    const outgoing = new EventEmitter() as EventEmitter & {
      setTimeout: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
      write: ReturnType<typeof vi.fn>;
      end: () => void;
    };
    let timeout: (() => void) | undefined;
    outgoing.setTimeout = vi.fn((_ms: number, handler: () => void) => {
      timeout = handler;
    });
    outgoing.destroy = vi.fn();
    outgoing.write = vi.fn();
    outgoing.end = () => {
      if (failure === 'error') return void outgoing.emit('error', new Error('Fixture connection failure'));
      if (failure === 'before-headers') return timeout!();
      const upstream = Object.assign(new EventEmitter(), { statusCode: failure === 'upstream-error' ? 403 : 200 });
      callback(upstream);
      if (failure === 'timeout') return timeout!();
      upstream.emit('data', typeof body === 'string' ? body : JSON.stringify(body));
      upstream.emit('end');
    };
    return outgoing;
  };
  const dependencies: Record<string, unknown> = {
    http: {},
    https: { request },
    fs: { existsSync: () => true },
    path,
    electron: { app: { getPath: () => '/fixture' } },
    'electron-log': { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    './proxy/shared': {},
    './proxy/modelUtils': { detectModelCapabilities, nativeCatalogCapabilities, nativeModelExperiments },
    './proxy/modelCatalog': modelCatalog,
    './proxy/subagentRouting': subagentRoutingModule,
    './proxy/subagentModels': subagentModels,
    './proxy/googlePoolFailover': googlePoolFailover,
    './proxy/nativeSubagentResponse': nativeSubagentResponse,
    './proxy/cloudCodeRouting': {},
    './modelIdentity': {
      allocateModelIdentities: (_directory: string, models: IdentityModel[], upstream?: unknown) =>
        allocateModelIdentities(identityDirectory, models, upstream),
    },
    './proxy/customRequest': { runCustomModelRequest },
    './modelStore': { readModelConfig: () => models },
    './cryptoStore': { decryptModels: (value: unknown) => value, removePlaintextBackup: () => false },
    './schemaValidator': { validateCustomModel },
    './proxy/loopbackSecurity': loopbackSecurity,
    './proxy/listen': {},
  };
  const module = { exports: {} as { handleRequest: http.RequestListener } };
  runInNewContext(`${compiled}\nexports.handleRequest = handleRequest;`, {
    exports: module.exports,
    module,
    require: (id: string) => {
      if (!Object.hasOwn(dependencies, id)) throw new Error(`Unexpected proxy dependency: ${id}`);
      return dependencies[id];
    },
    URL,
    Buffer,
    console,
    process,
  });
  fixture?.captureHandler(module.exports.handleRequest);
  const req = Object.assign(new EventEmitter(), { url, method: 'GET', headers: {} });
  const res = { headersSent: false, writeHead: vi.fn(), end: vi.fn() };
  module.exports.handleRequest(req as http.IncomingMessage, res as unknown as http.ServerResponse);
  req.emit('end');
  expect(res.writeHead).toHaveBeenCalledWith(200, { 'Content-Type': 'application/json' });
  expect(res.end).toHaveBeenCalledOnce();
  return JSON.parse(res.end.mock.calls[0][0]);
}

function checkCapabilities(container: Record<string, unknown> | unknown[]) {
  const models = (Array.isArray(container) ? container : Object.values(container)) as {
    displayName: string;
    supportsImages: boolean;
    supportedMimeTypes: Record<string, boolean>;
  }[];
  for (const displayName of ['Automatic vision', 'Enabled vision', 'Disabled vision']) {
    const model = models.find((entry) => entry.displayName === displayName);
    const images = displayName !== 'Disabled vision';
    expect(model, displayName).toBeDefined();
    expect(model!.supportsImages, displayName).toBe(images);
    expect(model!.supportedMimeTypes['image/png'], displayName).toBe(images ? true : undefined);
    expect(model!.supportedMimeTypes['image/jpeg'], displayName).toBe(images ? true : undefined);
    expect(model!.supportedMimeTypes['image/heic'], displayName).toBeUndefined();
    expect(model!.supportedMimeTypes['text/plain'], displayName).toBe(true);
  }
}

describe('custom model vision capability advertisement', () => {
  it.each([
    { config: { provider: 'google', apiFormat: 'google' }, native: true },
    { config: { provider: 'google-cloudcode', apiFormat: undefined }, native: true },
    { config: { provider: 'google', apiFormat: 'openai' }, native: false },
    { config: { provider: 'google', apiFormat: 'google', gateway: true }, native: false },
  ])('keeps HEIC/HEIF only for native Google routes: $config', ({ config, native }) => {
    const response = requestModels('/v1internal:fetchAvailableModels', { models: {} }, undefined, config);
    expect(Object.values(response.models)).toHaveLength(3);
    for (const entry of Object.values(response.models) as {
      supportsImages: boolean;
      supportedMimeTypes: Record<string, boolean>;
    }[]) {
      expect(entry.supportedMimeTypes['image/heic']).toBe(native && entry.supportsImages ? true : undefined);
      expect(entry.supportedMimeTypes['image/heif']).toBe(native && entry.supportsImages ? true : undefined);
    }
  });

  it.each(['models', 'availableModels', 'available_models'])(
    'advertises the same capabilities in %s maps and arrays',
    (key) => {
      for (const native of [{ native: { displayName: 'Native' } }, [{ displayName: 'Native' }]]) {
        const response = requestModels('/v1internal:fetchAvailableModels', { [key]: native });
        checkCapabilities(response[key]);
        expect(Object.values(response[key])).toContainEqual({ displayName: 'Native' });
      }
    },
  );
  it('keeps real context limits in the provider-facing model listing with native compatibility enabled', () => {
    const response = requestModels('/v1beta/models', { models: [] }, undefined, {
      provider: 'ollama', externalModelName: 'qwen3.8:27b', contextWindow: 85000,
      maxOutputTokens: 8192, compactionThresholdPercent: 80,
    });
    expect(response.models).toHaveLength(3);
    for (const entry of response.models) {
      expect(entry).toMatchObject({ inputTokenLimit: 85000, outputTokenLimit: 8192 });
      expect(entry).not.toHaveProperty('maxTokens', 90000);
    }
  });

  it.each([
    { label: 'missing collection', body: { status: 'ok' } },
    { label: 'invalid JSON', body: 'invalid-json' },
    { label: 'connection error', failure: 'error' as const },
    { label: 'timeout', failure: 'timeout' as const },
  ])('advertises vision when fetchAvailableModels falls back after $label', ({ body, failure }) => {
    checkCapabilities(requestModels('/v1internal:fetchAvailableModels', body, failure).models);
  });

  it.each([
    { label: 'successful list', body: { models: [] } },
    { label: 'invalid JSON', body: 'invalid-json' },
    { label: 'connection error', failure: 'error' as const },
    { label: 'timeout', failure: 'timeout' as const },
  ])('advertises vision in the Gemini models endpoint: $label', ({ body, failure }) => {
    checkCapabilities(requestModels('/v1beta/models', body, failure).models);
  });
});

describe('IDE Cloud Code catalog and picker groups', () => {
  function customIds(response: Record<string, any>): string[] {
    const collection = response.models || response.availableModels || response.available_models;
    return Array.isArray(collection)
      ? collection
          .filter((model: any) => model.name?.startsWith('models/custom-'))
          .map((model: any) => model.name.replace(/^models\//, ''))
      : Object.keys(collection).filter((id) => id.startsWith('custom-'));
  }
  function sortedIds(response: Record<string, any>): string[] {
    return response.agentModelSorts.flatMap((sort: any) =>
      (sort.groups || []).flatMap((group: any) => group.modelIds || []),
    );
  }
  it.each([
    { models: {} },
    { models: {}, agentModelSorts: [] },
    { models: {}, agentModelSorts: [{ displayName: 'Empty', groups: [] }] },
    { models: {}, agentModelSorts: [{ displayName: 'Partial', groups: [{}] }] },
    { availableModels: [] },
    { available_models: [] },
  ])('creates a usable custom picker group for missing, empty and array catalogs: %j', (body) => {
    const response = requestModels('/v1internal:fetchAvailableModels', body);
    const ids = customIds(response);
    expect(ids).toHaveLength(3);
    expect(sortedIds(response)).toEqual(ids);
  });
  it('preserves native models and nested sort metadata while adding each configured alias once', () => {
    const response = requestModels('/v1internal:fetchAvailableModels', {
      models: { native: { displayName: 'Native' } },
      agentModelSorts: [
        {
          displayName: 'Recommended',
          groups: [
            { displayName: 'Group A', modelIds: ['native', 'custom-deepseek-vl2'] },
            { displayName: 'Group B', modelIds: ['native-b'] },
          ],
        },
        { displayName: 'Secondary', groups: [{ displayName: 'Group C', modelIds: ['native-c'] }] },
      ],
    });
    expect(response.models.native).toEqual({ displayName: 'Native' });
    expect(response.agentModelSorts[0].groups[0].displayName).toBe('Group A');
    expect(sortedIds(response)).toEqual(['native', ...customIds(response), 'native-b', 'native-c']);
  });
  it.each(['none', 'minimal', 'low', 'medium', 'high', 'xhigh'])(
    'keeps native summarization on the custom model when compaction effort is %s',
    (compactionReasoningEffort) => {
      const native = {
        displayName: 'Native summary model',
        model: 'MODEL_PLACEHOLDER_M50',
        modelExperiments: { experiments: { vendorSetting: { boolValue: true } } },
      };
      const response = requestModels('/v1internal:fetchAvailableModels', { models: { native } }, undefined, {
        compactionReasoningEffort,
      });
      expect(response.models.native).toEqual(native);
      for (const id of customIds(response)) {
        const entry = response.models[id];
        expect(entry.model).not.toBe(native.model);
        const checkpointConfig = JSON.parse(
          entry.modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue,
        );
        // Leave thresholds intact and keep the native summary output cap.
        expect(checkpointConfig).toEqual({ useLastPlannerModel: true, maxOutputTokens: 8192 });
      }
    },
  );
  it('preserves the native default summary route when custom compaction effort is inherited', () => {
    const response = requestModels('/v1internal:fetchAvailableModels', { models: {} });
    for (const id of customIds(response)) expect(response.models[id]).not.toHaveProperty('modelExperiments');
  });

  it.each(['models', 'availableModels', 'available_models'])(
    'adds the bounded native compatibility floor with a checkpoint policy based on real limits in %s', (key) => {
      const native = { displayName: 'Native', maxTokens: 128000 };
      const response = requestModels('/v1internal:fetchAvailableModels', { [key]: { native } }, undefined, {
        provider: 'ollama', externalModelName: 'qwen3.8:27b', contextWindow: 85000,
        maxOutputTokens: 8192, compactionThresholdPercent: 80,
      });
      expect(response[key].native).toEqual(native);
      for (const id of customIds(response)) {
        const entry = response[key][id];
        expect(entry).toMatchObject({ maxTokens: 90000, maxOutputTokens: 8192 });
        expect(JSON.parse(entry.modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue))
          .toEqual({ tokenThreshold: 68000, maxTokenLimit: 75784 });
      }
    },
  );
  it.each(['error', 'timeout', 'before-headers', 'upstream-error'] as const)(
    'returns configured picker models after %s without inventing native models or credentials',
    (failure) => {
      const response = requestModels(
        '/v1internal:fetchAvailableModels',
        { error: { message: 'private-upstream-detail' } },
        failure,
      );
      expect(customIds(response)).toHaveLength(3);
      expect(sortedIds(response)).toEqual(customIds(response));
      expect(Object.keys(response.models)).toHaveLength(3);
      expect(response).not.toHaveProperty('error');
      expect(JSON.stringify(response)).not.toContain('private-upstream-detail');
    },
  );
  it('keeps local effort variants with the same provider model as distinct stable catalog aliases', () => {
    const response = requestModels('/v1internal:fetchAvailableModels', { models: {} }, undefined, {
      externalModelName: 'shared-upstream',
    });
    const ids = customIds(response);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(sortedIds(response)).toEqual(ids);
    const entries = [0, 1, 2].map((id) => ({ name: `models/custom-${id}`, externalModelName: 'shared-upstream' }));
    for (let i = 0; i < entries.length; i++) {
      const slug = modelCatalog.catalogModelSlug(entries[i], entries);
      expect(ids).toContain(slug);
      expect(entries.filter((entry) => modelCatalog.matchesModelSlug(entry, slug, entries))).toEqual([entries[i]]);
      expect(modelCatalog.matchesModelSlug(entries[i], slug, [entries[i]])).toBe(true);
      expect(modelCatalog.matchesModelSlug(entries[i], 'custom-shared-upstream', entries)).toBe(false);
    }
  });

  it('keeps duplicate custom labels and native labels distinct for the IDE label-based picker', () => {
    const native = { native: { displayName: 'Shared label', model: 'MODEL_PLACEHOLDER_M30' } };
    const response = requestModels('/v1internal:fetchAvailableModels', { models: native }, undefined, {
      displayName: 'Shared label',
      externalModelName: 'shared-upstream',
    });
    const labels = Object.values(response.models).map((entry: any) => entry.displayName);
    expect(labels).toHaveLength(4);
    expect(new Set(labels).size).toBe(4);
    expect(response.models.native).toEqual(native.native);
    const custom = customIds(response).map((id) => response.models[id]);
    expect(new Set(custom.map((entry) => entry.model)).size).toBe(3);
    expect(custom.every((entry) => entry.model !== native.native.model)).toBe(true);
  });

  it.each(['slug', 'enum', 'numeric', 'modelId-only', 'saved-name'])(
    'routes every emitted effort variant by %s to its saved reasoning setting through the real translator',
    async (selector) => {
      const captured: { model: string; reasoning_effort: string }[] = [];
      const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        captured.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }),
        );
      });
      await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      let proxy: http.Server | undefined;
      try {
        const models = ['low', 'medium', 'high'].map((effort) => ({
          name: `models/effort-${effort}`,
          displayName: `Effort ${effort}`,
          description: '',
          provider: 'openai',
          apiFormat: 'openai',
          apiKey: '',
          apiUrl: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`,
          externalModelName: 'same-upstream',
          reasoningEffort: effort,
          maxRetries: 0,
        }));
        // An exact saved name must win over another model's generated routing alias.
        models[1].name = `models/${modelCatalog.localModelSlug(models[0])}`;
        let handler: http.RequestListener | undefined;
        const catalog = requestModels(
          '/v1internal:fetchAvailableModels',
          { models: {} },
          undefined,
          {},
          {
            models,
            captureHandler: (value) => {
              handler = value;
            },
          },
        );
        proxy = http.createServer(handler!);
        await new Promise<void>((resolve) => proxy!.listen(0, '127.0.0.1', resolve));
        expect(new Set(Object.values(catalog.models).map((entry: any) => entry.model)).size).toBe(3);
        for (const model of models) {
          const slug = modelCatalog.catalogModelSlug(model, models);
          expect(catalog.models[slug].displayName).toBe(model.displayName);
          const enumName = catalog.models[slug].model;
          const identity =
            selector === 'modelId-only'
              ? { modelId: enumName }
              : {
                  model:
                    selector === 'saved-name'
                      ? model.name
                      : selector === 'slug'
                        ? slug
                        : selector === 'numeric'
                          ? Number(enumName.slice('MODEL_PLACEHOLDER_M'.length)) + 1000
                          : enumName,
                };
          const response = await fetch(
            `http://127.0.0.1:${(proxy.address() as { port: number }).port}/v1internal:generateContent`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                ...identity,
                request: { contents: [{ role: 'user', parts: [{ text: 'Reply OK' }] }] },
              }),
            },
          );
          expect(response.status).toBe(200);
          expect(await response.text()).toContain('OK');
        }
        expect(captured.map((request) => request.reasoning_effort)).toEqual(['low', 'medium', 'high']);
        expect(captured.every((request) => request.model === 'same-upstream')).toBe(true);
      } finally {
        for (const server of [proxy, upstream])
          if (server) {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
          }
      }
    },
  );

  it('never inherits native experiment maps, prompt/capability flags, or injects plan-execute-config', () => {
    const native = {
      displayName: 'Gemini 4 Neon',
      model: 'MODEL_PLACEHOLDER_M40',
      modelExperimentIds: ['exp-1', 'exp-2'],
      ignoreExperimentNames: ['legacy-flag'],
      promptTemplaterType: 'TEMPLATE_V2',
      toolFormatterType: 'NATIVE_TOOLS',
      supportsCumulativeContext: true,
      supportsRawThinking: true,
      supportsAdaptiveThinking: true,
      modelExperiments: {
        experiments: {
          'generic-system-prompt': { boolValue: true },
          'plan-execute-config': { stringValue: '{"executionModel":"gemini-4-hydrogen"}' },
        },
      },
    };
    const response = requestModels(
      '/v1internal:fetchAvailableModels',
      { defaultAgentModelId: 'gemini-4-neon', models: { 'gemini-4-neon': native } },
      undefined,
      { compactionThresholdPercent: 80, contextWindow: 85000, maxOutputTokens: 8192 },
    );
    expect(response.models['gemini-4-neon']).toEqual(native);
    for (const id of customIds(response)) {
      const entry = response.models[id];
      expect(entry).not.toHaveProperty('modelExperimentIds');
      expect(entry).not.toHaveProperty('ignoreExperimentNames');
      expect(entry).not.toHaveProperty('promptTemplaterType');
      expect(entry).not.toHaveProperty('toolFormatterType');
      expect(entry).not.toHaveProperty('supportsCumulativeContext');
      expect(entry).not.toHaveProperty('supportsRawThinking');
      expect(entry).not.toHaveProperty('supportsAdaptiveThinking');
      const experiments = entry.modelExperiments?.experiments ?? {};
      expect(experiments).not.toHaveProperty('generic-system-prompt');
      expect(experiments).not.toHaveProperty('plan-execute-config');
      expect(experiments).toHaveProperty('CASCADE_USE_EXPERIMENT_CHECKPOINTER');
    }
  });

  it('applies word boundaries to THINKING_PATTERN and defaults google-cloudcode supportsImages to true', () => {
    const cases: Array<[Partial<CustomModel>, boolean, boolean]> = [
      [{ provider: 'ollama', name: 'pro1-chat' }, false, false],
      [{ provider: 'ollama', name: 'bar1-7b' }, false, false],
      [{ provider: 'ollama', name: 'my-coreo3-mini' }, false, false],
      [{ provider: 'ollama', name: 'o4-mini' }, true, false],
      [{ provider: 'ollama', name: 'gpt-5-codex' }, true, false],
      [{ provider: 'google', name: 'gemini-2.5-flash' }, true, true],
      [{ provider: 'google', name: 'gemini-3-pro' }, true, true],
      [{ provider: 'ollama', name: 'qwen3-32b' }, true, false],
      [{ provider: 'ollama', name: 'qwen3:8b' }, true, false],
      [{ provider: 'ollama', name: 'qwen3.8:27b' }, false, false],
      [{ provider: 'google-cloudcode', name: 'custom-cc-1' }, false, true],
    ];
    for (const [partial, expectedThinking, expectedImages] of cases) {
      const cap = detectModelCapabilities({
        name: partial.name || 'model',
        displayName: partial.displayName || partial.name || 'model',
        provider: partial.provider || 'ollama',
        apiUrl: 'http://127.0.0.1:11434/v1/chat/completions',
        apiKey: '',
        enabled: true,
        ...partial,
      } as CustomModel);
      expect(cap.isThinking, `${partial.provider}:${partial.name} isThinking`).toBe(expectedThinking);
      expect(cap.supportsImages, `${partial.provider}:${partial.name} supportsImages`).toBe(expectedImages);
    }
  });

  it('scopes PDF support to Anthropic/Google, flags OpenAI/Ollama image placement, enables token counter, and defaults non-Gemini/Claude catalog maxTokens to 128000', () => {
    const modelsFixture = [
      {
        name: 'models/ant-1',
        displayName: 'Anthropic Custom',
        provider: 'anthropic',
        apiFormat: 'anthropic',
        apiUrl: 'https://example.test/v1/messages',
        apiKey: '',
      },
      {
        name: 'models/goog-1',
        displayName: 'Google Custom',
        provider: 'google',
        apiFormat: 'google',
        apiUrl: 'https://example.test/v1beta',
        apiKey: '',
      },
      {
        name: 'models/oai-1',
        displayName: 'OpenAI Custom',
        provider: 'openai',
        apiFormat: 'openai',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
      },
      {
        name: 'models/oll-1',
        displayName: 'Ollama Custom',
        provider: 'ollama',
        apiUrl: 'http://127.0.0.1:11434/v1/chat/completions',
        apiKey: '',
      },
    ];
    const cloud = requestModels(
      '/v1internal:fetchAvailableModels',
      { models: {}, agentModelSorts: [] },
      undefined,
      {},
      { models: modelsFixture, captureHandler: () => {} },
    ) as {
      models: Record<string, {
        displayName?: string;
        supportsPdf?: boolean;
        supportedMimeTypes: Record<string, unknown>;
        requiresImageOutputOutsideFunctionResponses?: boolean;
        supportsEstimateTokenCounter?: boolean;
        maxTokens?: number;
      }>;
    };
    const byLabel = new Map<string, (typeof cloud.models)[string]>();
    for (const entry of Object.values(cloud.models || {})) {
      if (entry?.displayName) byLabel.set(entry.displayName, entry);
    }
    const ant = byLabel.get('Anthropic Custom')!;
    const goog = byLabel.get('Google Custom')!;
    const oai = byLabel.get('OpenAI Custom')!;
    const oll = byLabel.get('Ollama Custom')!;

    expect(ant.supportsPdf).toBe(true);
    expect(ant.supportedMimeTypes['application/pdf']).toBe(true);
    expect(ant.requiresImageOutputOutsideFunctionResponses).toBe(false);
    expect(ant.supportsEstimateTokenCounter).toBe(true);

    expect(goog.supportsPdf).toBe(true);
    expect(goog.supportedMimeTypes['application/pdf']).toBe(true);
    expect(goog.requiresImageOutputOutsideFunctionResponses).toBe(false);
    expect(goog.supportsEstimateTokenCounter).toBe(true);

    expect(oai.supportsPdf).toBe(false);
    expect(oai.supportedMimeTypes['application/pdf']).toBeUndefined();
    expect(oai.requiresImageOutputOutsideFunctionResponses).toBe(true);
    expect(oai.supportsEstimateTokenCounter).toBe(true);
    expect(oai.maxTokens).toBe(128_000);

    expect(oll.supportsPdf).toBe(false);
    expect(oll.supportedMimeTypes['application/pdf']).toBeUndefined();
    expect(oll.requiresImageOutputOutsideFunctionResponses).toBe(true);
    expect(oll.supportsEstimateTokenCounter).toBe(true);
    expect(oll.maxTokens).toBe(128_000);

    const geminiList = requestModels(
      '/v1beta/models',
      { models: [] },
      undefined,
      {},
      { models: modelsFixture, captureHandler: () => {} },
    ) as { models: Array<{ displayName?: string; inputTokenLimit?: number }> };
    const listOai = geminiList.models.find((m) => m.displayName === 'OpenAI Custom')!;
    const listOll = geminiList.models.find((m) => m.displayName === 'Ollama Custom')!;
    expect(listOai.inputTokenLimit).toBe(128_000);
    expect(listOll.inputTokenLimit).toBe(128_000);
  });

  it('advertises JS/TS/Python text MIME aliases, supportsThoughtCirculation, modelProvider, description, and catalog thinking config without cumulative context flags', () => {
    const modelsFixture = [
      {
        name: 'models/goog-native',
        displayName: 'Google Native Thinker',
        description: 'Google direct thinking model',
        provider: 'google-cloudcode',
        apiFormat: 'google',
        externalModelName: 'gemini-2.5-pro',
        apiUrl: 'https://example.test/v1internal',
        apiKey: '',
        supportsThinking: true,
        reasoningEffort: 'high',
        thinkingBudget: 16384,
      },
      {
        name: 'models/ant-default-think',
        displayName: 'Anthropic Default Thinker',
        description: '',
        provider: 'anthropic',
        apiFormat: 'anthropic',
        externalModelName: 'claude-sonnet-4-5',
        apiUrl: 'https://example.test/v1/messages',
        apiKey: '',
        supportsThinking: true,
      },
      {
        name: 'models/ant-none',
        displayName: 'Anthropic Disabled Effort',
        provider: 'anthropic',
        apiFormat: 'anthropic',
        externalModelName: 'claude-3-7-sonnet',
        apiUrl: 'https://example.test/v1/messages',
        apiKey: '',
        supportsThinking: true,
        reasoningEffort: 'none',
      },
      {
        name: 'models/ds-small-budget',
        displayName: 'DeepSeek Custom',
        provider: 'deepseek',
        apiFormat: 'openai',
        externalModelName: 'deepseek-r1',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        supportsThinking: true,
        thinkingBudget: 512,
      },
      {
        name: 'models/xai-1',
        displayName: 'Grok Custom',
        provider: 'xai',
        apiFormat: 'openai',
        externalModelName: 'grok-3-mini',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        supportsThinking: true,
        reasoningEffort: 'minimal',
      },
      {
        name: 'models/kimi-1',
        displayName: 'Kimi Custom',
        provider: 'kimi',
        apiFormat: 'openai',
        externalModelName: 'moonshot-v1',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        supportsThinking: false,
      },
      {
        name: 'models/glm-1',
        displayName: 'GLM Custom',
        provider: 'zai',
        apiFormat: 'openai',
        externalModelName: 'glm-4.5',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        supportsThinking: true,
        reasoningEffort: 'max',
      },
      {
        name: 'models/oai-plain',
        displayName: 'OpenAI Plain',
        provider: 'openai',
        apiFormat: 'openai',
        externalModelName: 'gpt-4o',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        supportsThinking: false,
      },
    ];
    const cloud = requestModels(
      '/v1internal:fetchAvailableModels',
      { models: {}, agentModelSorts: [] },
      undefined,
      {},
      { models: modelsFixture, captureHandler: () => {} },
    ) as {
      models: Record<string, Record<string, unknown> & { supportedMimeTypes: Record<string, boolean> }>;
      groupedModels?: Record<string, unknown>;
    };
    const byLabel = new Map<string, (typeof cloud.models)[string]>();
    for (const entry of Object.values(cloud.models || {})) {
      if (typeof entry?.displayName === 'string') byLabel.set(entry.displayName, entry);
    }

    const goog = byLabel.get('Google Native Thinker')!;
    const antDef = byLabel.get('Anthropic Default Thinker')!;
    const antNone = byLabel.get('Anthropic Disabled Effort')!;
    const ds = byLabel.get('DeepSeek Custom')!;
    const xai = byLabel.get('Grok Custom')!;
    const kimi = byLabel.get('Kimi Custom')!;
    const glm = byLabel.get('GLM Custom')!;
    const oai = byLabel.get('OpenAI Plain')!;

    for (const entry of [goog, antDef, antNone, ds, xai, kimi, glm, oai]) {
      expect(entry.apiProvider).toBe('API_PROVIDER_GOOGLE_GEMINI');
      expect(entry).not.toHaveProperty('supportsCumulativeContext');
      expect(entry).not.toHaveProperty('supportsMidConversationDeveloperInstructions');
      expect(entry.supportedMimeTypes['text/javascript']).toBe(true);
      expect(entry.supportedMimeTypes['text/x-typescript']).toBe(true);
      expect(entry.supportedMimeTypes['text/x-python']).toBe(true);
      expect(entry.supportedMimeTypes['application/x-javascript']).toBe(true);
      expect(entry.supportedMimeTypes['application/x-typescript']).toBe(true);
      expect(entry.supportedMimeTypes['application/x-python-code']).toBe(true);
      expect(entry.supportedMimeTypes['application/x-ipynb+json']).toBe(true);
    }

    expect(goog.modelProvider).toBe('MODEL_PROVIDER_GOOGLE');
    expect(goog.description).toBe('Google direct thinking model');
    expect(goog.supportsThoughtCirculation).toBe(true);
    expect(goog.thinkingLevel).toBe(3);
    expect(goog.thinkingBudget).toBe(16384);
    expect(goog.minThinkingBudget).toBe(1024);

    expect(antDef.modelProvider).toBe('MODEL_PROVIDER_ANTHROPIC');
    expect(antDef).not.toHaveProperty('description');
    expect(antDef.supportsThoughtCirculation).toBe(true);
    expect(antDef).not.toHaveProperty('thinkingLevel');
    expect(antDef.thinkingBudget).toBe(8192);
    expect(antDef.minThinkingBudget).toBe(1024);

    expect(antNone.supportsThoughtCirculation).toBe(true);
    expect(antNone).not.toHaveProperty('thinkingLevel');
    expect(antNone).not.toHaveProperty('thinkingBudget');
    expect(antNone).not.toHaveProperty('minThinkingBudget');

    expect(ds.modelProvider).toBe('MODEL_PROVIDER_DEEPSEEK');
    expect(ds.thinkingBudget).toBe(512);
    expect(ds.minThinkingBudget).toBe(512);

    expect(xai.modelProvider).toBe('MODEL_PROVIDER_XAI');
    expect(xai.thinkingLevel).toBe(4);
    expect(xai).not.toHaveProperty('thinkingBudget');

    expect(kimi.modelProvider).toBe('MODEL_PROVIDER_KIMI');
    expect(kimi.supportsThoughtCirculation).toBe(false);
    expect(kimi).not.toHaveProperty('thinkingLevel');
    expect(kimi).not.toHaveProperty('thinkingBudget');

    expect(glm.modelProvider).toBe('MODEL_PROVIDER_GLM');
    expect(glm.thinkingLevel).toBe(6);

    expect(oai.modelProvider).toBe('MODEL_PROVIDER_OPENAI');
    expect(oai.supportsThoughtCirculation).toBe(false);
    // Singletons must not synthesize an empty groupedModels map
    expect(cloud).not.toHaveProperty('groupedModels');
    assertValidFetchAvailableModelsProtoJson(cloud);
  });

  it('builds groupedModels for multi-variant custom effort families without overwriting upstream groupedModels', () => {
    const modelsFixture = [
      {
        name: 'models/claude-4-custom-high',
        displayName: 'Claude 4 Custom (High thinking)',
        provider: 'anthropic',
        apiFormat: 'anthropic',
        externalModelName: 'claude-4-custom-high',
        apiUrl: 'https://example.test/v1/messages',
        apiKey: '',
        reasoningEffort: 'high',
      },
      {
        name: 'models/claude-4-custom-low',
        displayName: 'Claude 4 Custom (Low)',
        provider: 'anthropic',
        apiFormat: 'anthropic',
        externalModelName: 'claude-4-custom-low',
        apiUrl: 'https://example.test/v1/messages',
        apiKey: '',
        reasoningEffort: 'low',
      },
      {
        name: 'models/claude-4-custom-xhigh',
        displayName: 'Claude 4 Custom (xhigh)',
        provider: 'anthropic',
        apiFormat: 'anthropic',
        externalModelName: 'claude-4-custom-xhigh',
        apiUrl: 'https://example.test/v1/messages',
        apiKey: '',
        reasoningEffort: 'xhigh',
      },
      {
        name: 'models/native-collide-low',
        displayName: 'Collide (Low)',
        provider: 'openai',
        apiFormat: 'openai',
        externalModelName: 'native-collide-low',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        reasoningEffort: 'low',
      },
      {
        name: 'models/native-collide-medium',
        displayName: 'Collide (Medium)',
        provider: 'openai',
        apiFormat: 'openai',
        externalModelName: 'native-collide-medium',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        reasoningEffort: 'medium',
      },
    ];
    const upstreamCollide = { displayName: 'Native Preserved Group', defaultThinkingSuffix: 'native' };
    const cloud = requestModels(
      '/v1internal:fetchAvailableModels',
      {
        models: {},
        agentModelSorts: [],
        groupedModels: { 'custom-native-collide': upstreamCollide },
      },
      undefined,
      {},
      { models: modelsFixture, captureHandler: () => {} },
    ) as {
      groupedModels?: Record<string, {
        displayName: string;
        supportedThinkingLevels: Array<{ thinkingSuffix: string; thinkingDisplayName: string }>;
        defaultThinkingSuffix: string;
      }>;
    };

    expect(cloud.groupedModels?.['custom-native-collide']).toEqual(upstreamCollide);
    expect(cloud.groupedModels?.['custom-claude-4-custom']).toEqual({
      displayName: 'Claude 4 Custom',
      supportedThinkingLevels: [
        { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
        { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
        { thinkingSuffix: 'xhigh', thinkingDisplayName: 'Extra' },
      ],
      defaultThinkingSuffix: 'high',
    });
    assertValidFetchAvailableModelsProtoJson(cloud);
  });

  it('includes minimal and ultra suffixes in groupedModels in canonical order and strips their display labels', () => {
    const modelsFixture = [
      {
        name: 'models/codex-6-2-sol-ultra',
        displayName: 'Codex 6.2 Sol (ultra)',
        provider: 'custom',
        apiFormat: 'openai',
        externalModelName: 'codex-6-2-sol-ultra',
        apiUrl: 'http://localhost:57756/v1',
        apiKey: '',
        reasoningEffort: 'ultra',
      },
      {
        name: 'models/codex-6-2-sol-minimal',
        displayName: 'Codex 6.2 Sol (minimal)',
        provider: 'custom',
        apiFormat: 'openai',
        externalModelName: 'codex-6-2-sol-minimal',
        apiUrl: 'http://localhost:57756/v1',
        apiKey: '',
        reasoningEffort: 'minimal',
      },
      {
        name: 'models/codex-6-2-sol-max',
        displayName: 'Codex 6.2 Sol (max)',
        provider: 'custom',
        apiFormat: 'openai',
        externalModelName: 'codex-6-2-sol-max',
        apiUrl: 'http://localhost:57756/v1',
        apiKey: '',
        reasoningEffort: 'max',
      },
      {
        name: 'models/codex-6-2-sol-xhigh',
        displayName: 'Codex 6.2 Sol (xhigh)',
        provider: 'custom',
        apiFormat: 'openai',
        externalModelName: 'codex-6-2-sol-xhigh',
        apiUrl: 'http://localhost:57756/v1',
        apiKey: '',
        reasoningEffort: 'xhigh',
      },
      {
        name: 'models/codex-6-2-sol-high',
        displayName: 'Codex 6.2 Sol (high)',
        provider: 'custom',
        apiFormat: 'openai',
        externalModelName: 'codex-6-2-sol-high',
        apiUrl: 'http://localhost:57756/v1',
        apiKey: '',
        reasoningEffort: 'high',
      },
      {
        name: 'models/codex-6-2-sol-low',
        displayName: 'Codex 6.2 Sol (low)',
        provider: 'custom',
        apiFormat: 'openai',
        externalModelName: 'codex-6-2-sol-low',
        apiUrl: 'http://localhost:57756/v1',
        apiKey: '',
        reasoningEffort: 'low',
      },
    ];
    const cloud = requestModels(
      '/v1internal:fetchAvailableModels',
      { models: {}, agentModelSorts: [] },
      undefined,
      {},
      { models: modelsFixture, captureHandler: () => {} },
    ) as {
      groupedModels?: Record<
        string,
        {
          displayName: string;
          supportedThinkingLevels: Array<{ thinkingSuffix: string; thinkingDisplayName: string }>;
          defaultThinkingSuffix: string;
        }
      >;
    };

    expect(cloud.groupedModels?.['custom-codex-6-2-sol']).toEqual({
      displayName: 'Codex 6.2 Sol',
      supportedThinkingLevels: [
        { thinkingSuffix: 'minimal', thinkingDisplayName: 'Minimal' },
        { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
        { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
        { thinkingSuffix: 'xhigh', thinkingDisplayName: 'Extra' },
        { thinkingSuffix: 'max', thinkingDisplayName: 'Max' },
        { thinkingSuffix: 'ultra', thinkingDisplayName: 'Ultra' },
      ],
      defaultThinkingSuffix: 'high',
    });
    assertValidFetchAvailableModelsProtoJson(cloud);
  });

  it('infers thinking support from explicit reasoning config on custom providers and modern model families while honoring supportsThinking: false', () => {
    const customModelsFixture: Array<Partial<CustomModel> & Record<string, unknown>> = [
      {
        name: 'models/cockpit-gpt-6.2-astra',
        displayName: 'Codex 6.2 Astra',
        externalModelName: 'gpt-6.2-astra',
        provider: 'custom',
        apiFormat: 'openai',
        apiUrl: 'http://localhost:57756/v1',
        apiKey: '',
        reasoningEffort: 'low',
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      },
      {
        name: 'models/cockpit-gpt-6.2-sol',
        displayName: 'Codex 6.2 Sol',
        externalModelName: 'gpt-6.2-sol',
        provider: 'custom',
        apiFormat: 'openai',
        apiUrl: 'http://localhost:57756/v1',
        apiKey: '',
        reasoningEffort: 'xhigh',
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      },
      {
        name: 'models/cockpit-gpt-6.1-terra',
        displayName: 'Codex 6.1 Terra',
        externalModelName: 'gpt-6.1-terra',
        provider: 'custom',
        apiFormat: 'openai',
        apiUrl: 'http://localhost:57756/v1',
        apiKey: '',
        reasoningEffort: 'high',
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      },
      {
        name: 'models/omniroute-o2a-deepseek-v4.1-flash-free',
        displayName: 'DeepSeek V4.1 Flash',
        externalModelName: 'o2a/deepseek-v4.1-flash-free',
        provider: 'custom',
        apiFormat: 'openai',
        apiUrl: 'http://127.0.0.1:20130/v1',
        apiKey: '',
        reasoningEffort: 'max',
        supportedReasoningEfforts: ['none', 'low', 'high', 'max'],
      },
      {
        name: 'models/custom-budget-only',
        displayName: 'Budgeted Custom',
        externalModelName: 'custom-alpha',
        provider: 'custom',
        apiFormat: 'openai',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        thinkingBudget: 4096,
      },
      {
        name: 'models/custom-none-only',
        displayName: 'Standard Plain Custom',
        externalModelName: 'custom-plain',
        provider: 'custom',
        apiFormat: 'openai',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        reasoningEffort: 'none',
        supportedReasoningEfforts: ['none'],
      },
      {
        name: 'models/custom-opt-out',
        displayName: 'Explicit Opt Out',
        externalModelName: 'gpt-6.2-codex',
        provider: 'custom',
        apiFormat: 'openai',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        supportsThinking: false,
        reasoningEffort: 'high',
        supportedReasoningEfforts: ['low', 'high'],
      },
    ];

    for (const model of customModelsFixture.slice(0, 5)) {
      const cap = detectModelCapabilities(model as CustomModel);
      expect(cap.isThinking, `${model.name} isThinking`).toBe(true);
      expect(cap.maxOutputTokens, `${model.name} maxOutputTokens`).toBe(32_768);
    }
    expect(detectModelCapabilities(customModelsFixture[5] as CustomModel).isThinking).toBe(false);
    expect(detectModelCapabilities(customModelsFixture[6] as CustomModel).isThinking).toBe(false);

    for (const family of ['gpt-6', 'codex-mini', 'gemini-4-neon', 'claude-opus-5-5', 'claude-sonnet-5-5']) {
      expect(
        detectModelCapabilities({
          name: `models/${family}`,
          displayName: family,
          externalModelName: family,
          provider: 'ollama',
          apiUrl: 'http://127.0.0.1:11434/v1',
          apiKey: '',
        }).isThinking,
        `${family} family isThinking`,
      ).toBe(true);
    }

    expect(detectModelCapabilitiesByName('claude-opus-5-5')).toEqual({
      isClaudeThinkingModel: true,
      isThinkingModel: true,
    });
    expect(detectModelCapabilitiesByName('claude-sonnet-5-5')).toEqual({
      isClaudeThinkingModel: true,
      isThinkingModel: true,
    });

    const cloud = requestModels(
      '/v1internal:fetchAvailableModels',
      { models: {}, agentModelSorts: [] },
      undefined,
      {},
      { models: customModelsFixture, captureHandler: () => {} },
    ) as {
      models: Record<string, Record<string, unknown>>;
    };
    const byLabel = new Map<string, Record<string, unknown>>();
    for (const entry of Object.values(cloud.models || {})) {
      if (typeof entry?.displayName === 'string') byLabel.set(entry.displayName, entry);
    }

    const astra = byLabel.get('Codex 6.2 Astra')!;
    const sol = byLabel.get('Codex 6.2 Sol')!;
    const ds = byLabel.get('DeepSeek V4.1 Flash')!;
    const optedOut = byLabel.get('Explicit Opt Out')!;
    const noneOnly = byLabel.get('Standard Plain Custom')!;

    expect(astra.supportsThinking).toBe(true);
    expect(astra.supportsThoughtCirculation).toBe(true);
    expect(astra.thinkingLevel).toBe(1);
    expect(astra.maxOutputTokens).toBe(32_768);

    expect(sol.supportsThinking).toBe(true);
    expect(sol.supportsThoughtCirculation).toBe(true);
    expect(sol.thinkingLevel).toBe(7);

    expect(ds.supportsThinking).toBe(true);
    expect(ds.supportsThoughtCirculation).toBe(true);
    expect(ds.thinkingLevel).toBe(6);
    expect(ds.maxOutputTokens).toBe(32_768);

    expect(optedOut.supportsThinking).toBe(false);
    expect(optedOut.supportsThoughtCirculation).toBe(false);
    expect(optedOut.thinkingLevel).toBeUndefined();

    expect(noneOnly.supportsThinking).toBe(false);
    expect(noneOnly.supportsThoughtCirculation).toBe(false);

    assertValidFetchAvailableModelsProtoJson(cloud);
  });

  it('validates int32 thinkingLevel and floors/clamps ModelDetails numeric fields even for extreme inputs', async () => {
    const modelsFixture = [
      {
        name: 'models/custom-int32-valid',
        displayName: 'Int32 Valid Model',
        externalModelName: 'gpt-6.2-bounds',
        provider: 'custom',
        apiFormat: 'openai',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        reasoningEffort: 'medium',
        thinkingBudget: 4096,
        contextWindow: 1_000_000_000,
        maxOutputTokens: 32_768,
      },
      {
        name: 'models/custom-ultra',
        displayName: 'Ultra Effort Model',
        externalModelName: 'gpt-6.2-ultra',
        provider: 'custom',
        apiFormat: 'openai',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        reasoningEffort: 'ultra',
        thinkingBudget: 16_384,
        contextWindow: 128_000,
      },
    ];
    const cloud = requestModels(
      '/v1internal:fetchAvailableModels',
      { models: {}, agentModelSorts: [] },
      undefined,
      {},
      { models: modelsFixture, captureHandler: () => {} },
    ) as { models: Record<string, Record<string, unknown>> };
    const byLabel = new Map<string, Record<string, unknown>>();
    for (const entry of Object.values(cloud.models || {})) {
      if (typeof entry?.displayName === 'string') byLabel.set(entry.displayName, entry);
    }

    const validEntry = byLabel.get('Int32 Valid Model')!;
    const ultraEntry = byLabel.get('Ultra Effort Model')!;
    expect(validEntry.thinkingLevel).toBe(2);
    expect(validEntry.thinkingBudget).toBe(4096);
    expect(validEntry.maxTokens).toBe(1_000_000_000);
    expect(validEntry.maxOutputTokens).toBe(32_768);
    expect(ultraEntry.thinkingLevel).toBe(6);
    expect(ultraEntry.thinkingBudget).toBe(16_384);
    assertValidFetchAvailableModelsProtoJson(cloud);

    const { catalogThinkingConfig, toProtoInt32 } = await import('../proxy');
    expect(toProtoInt32(9_999_999_999.9, 128_000)).toBe(2_147_483_647);
    expect(toProtoInt32(32_768.7, 16_384)).toBe(32_768);
    for (const invalid of [0.5, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(toProtoInt32(invalid, 8192)).toBe(8192);
    }
    const subOneCfg = catalogThinkingConfig(
      {
        name: 'models/custom-subone-budget',
        displayName: 'Subone Budget Model',
        externalModelName: 'gpt-6.2-subone',
        provider: 'custom',
        apiFormat: 'openai',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        thinkingBudget: 0.5,
      },
      detectModelCapabilities({
        name: 'models/custom-subone-budget',
        provider: 'custom',
        supportsThinking: true,
      }),
    );
    expect(subOneCfg).toEqual({ thinkingBudget: 8192, minThinkingBudget: 1024 });

    const protoKeyCfg = catalogThinkingConfig(
      {
        name: 'models/custom-proto-key',
        displayName: 'Proto Key Model',
        externalModelName: 'gpt-6.2-proto-key',
        provider: 'custom',
        apiFormat: 'openai',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        reasoningEffort: 'toString' as unknown as 'low',
      },
      detectModelCapabilities({
        name: 'models/custom-proto-key',
        provider: 'custom',
        supportsThinking: true,
      }),
    );
    expect(protoKeyCfg).toEqual({ thinkingBudget: 8192, minThinkingBudget: 1024 });

    const extremeCfg = catalogThinkingConfig(
      {
        name: 'models/custom-budget-overflow',
        displayName: 'Budget Overflow Model',
        externalModelName: 'gpt-6.2-budget-max',
        provider: 'custom',
        apiFormat: 'openai',
        apiUrl: 'https://example.test/v1/chat/completions',
        apiKey: '',
        reasoningEffort: 'minimal',
        thinkingBudget: 3_000_000_000.4,
      },
      detectModelCapabilities({
        name: 'models/custom-budget-overflow',
        provider: 'custom',
        reasoningEffort: 'minimal',
      }),
    );
    expect(extremeCfg).toEqual({
      thinkingLevel: 4,
      thinkingBudget: 2_147_483_647,
      minThinkingBudget: 1024,
    });
  });
});
