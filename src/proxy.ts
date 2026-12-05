/**
 * Antigravity Local Proxy Server.
 * Routes requests to Google, OpenAI, Anthropic, Ollama, and custom provider endpoints.
 * Intercepts model lists to inject user-defined custom models.
 */

import * as http from 'http';
import * as https from 'https';
import * as fs from 'fs';
import * as path from 'path';
import log from 'electron-log';

// ─── Types ────────────────────────────────────────────────────────────────

type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

export interface CustomModel {
  name: string;
  displayName: string;
  description: string;
  provider: string;
  apiKey: string;
  apiUrl: string;
  externalModelName: string;
  allowUnauthorized?: boolean;
  encrypted?: boolean;
  _slug?: string;
  timeout?: number;
  maxRetries?: number;
  enabled?: boolean;
  nativeRoles?: import('./proxy/modelCatalog').NativeModelRole[];
  apiFormat?: import('./providers').ApiFormat;
  fallbackModels?: string[];
  reasoningEffort?: ReasoningEffort;
  defaultReasoningEffort?: ReasoningEffort;
  supportedReasoningEfforts?: ReasoningEffort[];
  compactionReasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  compactionThresholdPercent?: number;
  thinkingBudget?: number;
  maxOutputTokens?: number;
  contextWindow?: number;
  idleTimeout?: number;
  retryBudgetMs?: number;
  circuitBreaker?: import('./proxy/circuitBreaker').CircuitBreakerOptions;
  customHeaders?: Record<string, string>;
  encryptedHeaders?: boolean;
  extraBody?: Record<string, unknown>;
  /** Extra instructions appended after Antigravity's own system instruction for this model. */
  systemPrompt?: string;
  rawUrl?: boolean;
  gateway?: boolean;
  supportsVision?: boolean;
  supportsThinking?: boolean;
  googleProject?: string;
  googleAccounts?: import('./googleAccounts').GoogleAccount[];
  googlePool?: import('./googleAccounts').GooglePoolOptions;
  encryptedGoogleAccounts?: boolean;
  pricing?: import('./modelCatalogManifest').CustomModelPricing;
}

interface GeminiRequestBody {
  [key: string]: unknown;
  model?: string;
  modelId?: string;
  model_id?: string;
  sessionId?: string;
  conversationId?: string;
  labels?: Record<string, unknown>;
  request?: GeminiRequestBody;
  systemInstruction?: { parts: { text?: string }[] };
  contents?: {
    parts?: { text?: string; functionCall?: unknown; functionResponse?: unknown; thought?: boolean }[];
    role?: string;
  }[];
  tools?: unknown[];
  generationConfig?: {
    temperature?: number;
    maxOutputTokens?: number;
  };
}

// ─── Imports ──────────────────────────────────────────────────────────────

let server: http.Server | null = null;
let proxyPort = 0;
let startingProxy: Promise<number> | null = null;
let stoppingProxy: Promise<void> | null = null;
let serviceDataDirectory: string | undefined;
const DEFAULT_SHUTDOWN_GRACE_MS = 1500;
let shutdownGraceMs = DEFAULT_SHUTDOWN_GRACE_MS;
let cloudCodeRouting: CloudCodeRouting | undefined;
const upstreamRequests = new Set<http.ClientRequest>();

function trackUpstream(request: http.ClientRequest): void {
  upstreamRequests.add(request);
  request.once('close', () => upstreamRequests.delete(request));
  if (stoppingProxy) request.destroy();
}

function stopUpstreams(): void {
  for (const request of upstreamRequests) request.destroy();
}

function rejectDuringShutdown(res: http.ServerResponse): boolean {
  if (!stoppingProxy) return false;
  if (!res.destroyed && !res.writableEnded) {
    res.writeHead(503, { Connection: 'close', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Proxy is shutting down' }));
  }
  return true;
}

export interface ProxyStartOptions {
  /** Fixed loopback port for the IDE service; no automatic port fallback. */
  port?: number;
  dataDirectory?: string;
  /** Addon-owned HTTP management routes. Return true when handled. */
  handleManagement?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean;
  /** IDE service has no owned desktop LS; never reuse desktop routing/origin exceptions. */
  allowLanguageServerRouting?: boolean;
  /** Bound draining of unfinished requests on shutdown (default 1500 ms). */
  shutdownGraceMs?: number;
  /** IDE account bootstrap uses PROD, then the account's declared Cloud Code tier. */
  ideCloudCodeRouting?: boolean;
}

// Shared cross-turn state
import {
  modelToolCallIds,
  modelReasoningContent,
  activeStreamContexts,
  translatedToolCalls,
  startCleanupInterval,
  stopCleanupInterval,
  recordOfficialQuota,
} from './proxy/shared';

// Model configuration & capability detection
import { detectModelCapabilities, nativeCatalogCapabilities, nativeModelExperiments } from './proxy/modelUtils';
import { CloudCodeRouting } from './proxy/cloudCodeRouting';
import {
  catalogModelSlug,
  catalogDisplayNames,
  fallbackModelDisplayName,
  localModelSlug,
  mergeCloudCodeCatalog,
  mergeOrchestratorModelRoles,
  type OrchestratorRoleIds,
} from './proxy/modelCatalog';
import { allocateModelIdentities, isOwnedCustomPlaceholder, ModelIdentity } from './modelIdentity';

// Custom request transport and model storage
import { runCustomModelRequest, getProxyMetrics, stopCustomRequests } from './proxy/customRequest';
import type { GeminiBody } from './proxy/requestOptions';
import type { ModelCapabilities } from './proxy/modelUtils';
import type { ApiFormat } from './providers';
import {
  readModelConfig,
  syncCustomModelCatalogFromDisk,
  writeCustomModelCatalog,
  writeJsonAtomic,
} from './modelStore';
import { getRequiredProxyPort, listenProxy } from './proxy/listen';
import { subagentRouting, SubagentRoutingError } from './proxy/subagentRouting';
import { resolveConfiguredSubagentModel } from './proxy/subagentModels';
import {
  authenticatedGoogleFileUrl,
  guardLoopbackRequest,
  languageServerModelsUrl,
  localFilePath,
} from './proxy/loopbackSecurity';
import { forwardNativeGeneration, NativeSubagentRouting } from './proxy/nativeSubagentResponse';
import { attemptGooglePoolFailover, resolveGoogleFailoverPool } from './proxy/googlePoolFailover';

let languageServerPortResolver: (() => number | undefined) | undefined;
let languageServerRoutingEnabled = false;
let aicodeMendelActive = false;

/** Registered by the desktop with its own live language-server port getter. */
export function setLanguageServerPortResolver(resolve: () => number | undefined): void {
  languageServerPortResolver = resolve;
}

function currentLanguageServerPort(): number | undefined {
  if (!languageServerRoutingEnabled) return undefined;
  try {
    return languageServerPortResolver?.();
  } catch {
    return undefined;
  }
}

import * as cryptoStore from './cryptoStore';

function decompressBuffer(buffer: Buffer, encodingHeader: string | string[] | undefined): Buffer {
  const rawEncoding = Array.isArray(encodingHeader) ? encodingHeader.join(',') : encodingHeader || '';
  const encodings = rawEncoding
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry && entry !== 'identity')
    .reverse();
  if (encodings.length === 0) return buffer;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const zlib = require('zlib') as typeof import('zlib');
    let current = buffer;
    for (const enc of encodings) {
      if (enc === 'gzip' || enc === 'x-gzip') current = zlib.gunzipSync(current, { maxOutputLength: 64 * 1024 * 1024 });
      else if (enc === 'deflate') current = zlib.inflateSync(current, { maxOutputLength: 64 * 1024 * 1024 });
      else if (enc === 'br') current = zlib.brotliDecompressSync(current, { maxOutputLength: 64 * 1024 * 1024 });
    }
    return current;
  } catch (e) {
    log.error('[Proxy] Response decompression failed:', e);
    return buffer;
  }
}

function resolveFormatForCatalog(model: Pick<CustomModel, 'provider' | 'apiFormat'>): ApiFormat {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const providers = require('./providers') as { resolveApiFormat?: (provider: string, apiFormat?: ApiFormat) => ApiFormat };
    if (typeof providers?.resolveApiFormat === 'function') {
      return providers.resolveApiFormat(model.provider, model.apiFormat);
    }
  } catch {
    // Strict VM sandboxes omit ./providers; fall back to equivalent format mapping.
  }
  if (model.apiFormat) return model.apiFormat;
  if (['anthropic', 'minimax', 'wafer', 'zai', 'deepseek', 'kimi', 'fireworks', 'lmstudio', 'llamacpp'].includes(model.provider)) {
    return 'anthropic';
  }
  if (model.provider === 'google' || model.provider === 'google-cloudcode') return 'google';
  return 'openai';
}

function fallbackEstimateTokens(body: GeminiBody): number {
  let chars = 0;
  const countParts = (parts: unknown) => {
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      const obj = part as Record<string, unknown>;
      if (typeof obj.text === 'string') chars += obj.text.length;
      else if (obj.functionCall || obj.functionResponse) chars += JSON.stringify(obj).length;
      else if (obj.inlineData) chars += 256 * 4;
    }
  };
  if (body.systemInstruction && typeof body.systemInstruction === 'object') {
    countParts((body.systemInstruction as { parts?: unknown[] }).parts);
  }
  if (Array.isArray(body.contents)) {
    for (const item of body.contents) {
      if (item && typeof item === 'object') countParts((item as { parts?: unknown[] }).parts);
    }
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) chars += JSON.stringify(body.tools).length;
  return Math.max(1, Math.ceil(chars / 4));
}

function estimateCustomModelTokens(body: GeminiBody): number {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const requestOptions = require('./proxy/requestOptions') as { estimateRequestTokens?: (b: GeminiBody) => number };
    if (typeof requestOptions?.estimateRequestTokens === 'function') {
      return requestOptions.estimateRequestTokens(body);
    }
  } catch {
    // Strict VM sandboxes omit ./proxy/requestOptions; fall back to deterministic estimate.
  }
  return fallbackEstimateTokens(body);
}

const RPC_STATUS_BY_HTTP: Record<number, string> = {
  400: 'INVALID_ARGUMENT',
  401: 'UNAUTHENTICATED',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  413: 'INVALID_ARGUMENT',
  429: 'RESOURCE_EXHAUSTED',
  500: 'INTERNAL',
  502: 'UNAVAILABLE',
  503: 'UNAVAILABLE',
  504: 'DEADLINE_EXCEEDED',
};

function writeJsonError(res: http.ServerResponse, status: number, message: string, rpcStatus?: string): void {
  if (stoppingProxy || res.destroyed || res.writableEnded || res.socket?.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      error: {
        code: status,
        status: rpcStatus || RPC_STATUS_BY_HTTP[status] || 'UNKNOWN',
        message,
      },
    }),
  );
}

// ─── Model Helpers ────────────────────────────────────────────────────────

function getCustomModelsPath(): string {
  const geminiDir =
    serviceDataDirectory || path.join(require('electron').app.getPath('home'), '.gemini', 'antigravity');
  return path.join(geminiDir, 'custom_models.json');
}

function modelIdentities(models: CustomModel[], upstream?: unknown): Map<string, ModelIdentity> {
  try {
    // Include disabled entries so toggling an effort variant cannot reassign another model's identity.
    const saved = readModelConfig(getCustomModelsPath()).filter(
      (model) => typeof model.name === 'string' && model.name,
    );
    const configured: CustomModel[] = [];
    const seen = new Set<string>();
    for (const model of [...saved, ...models] as CustomModel[]) {
      if (!seen.has(model.name)) {
        seen.add(model.name);
        configured.push(model);
      }
    }
    const dataDir = path.dirname(getCustomModelsPath());
    const allocated = allocateModelIdentities(dataDir, configured, upstream);
    try {
      writeCustomModelCatalog?.(dataDir, configured, allocated);
    } catch {
      // Best-effort catalog manifest sync.
    }
    return new Map(allocated.map((identity) => [identity.name, identity]));
  } catch (error) {
    log.error(
      '[Proxy] Native model identities unavailable; custom models remain accessible by their direct aliases:',
      error,
    );
    return new Map(
      models.map((model) => [model.name, { name: model.name, catalogId: catalogModelSlug(model, models) }]),
    );
  }
}

function matchCustomModel(models: CustomModel[], ...selectors: unknown[]): CustomModel | undefined {
  const identities = modelIdentities(models);
  // Named aliases remain available even when the finite native enum pool is exhausted.
  for (const selector of selectors) {
    if (typeof selector !== 'string') continue;
    const exact = models.find((model) => model.name === selector);
    if (exact) return exact;
    const named = models.find(
      (model) =>
        identities.get(model.name)?.catalogId === selector.replace(/^models\//, '') ||
        localModelSlug(model) === selector.replace(/^models\//, ''),
    );
    if (named) return named;
  }
  return models.find((model) => {
    const identity = identities.get(model.name);
    return (
      identity?.placeholderId &&
      selectors.some(
        (selector) =>
          selector === identity.placeholderId ||
          selector === `models/${identity.placeholderId}` ||
          selector === identity.placeholderValue,
      )
    );
  });
}

function advertisedMaxTokens(model: CustomModel, cap: ModelCapabilities): number {
  if (model.contextWindow) return cap.maxTokens;
  const combined = `${model.name || ''} ${model.externalModelName || ''}`;
  if (
    cap.isClaude ||
    /gemini/i.test(combined) ||
    model.provider === 'google' ||
    model.provider === 'google-cloudcode'
  ) {
    return cap.maxTokens;
  }
  return 128_000;
}

function mapListedCustomModel(model: CustomModel, includeSampling = false) {
  const cap = detectModelCapabilities(model);
  return {
    name: model.name,
    version: '1.0',
    displayName: model.displayName,
    description: model.description,
    ...getAdvertisedModelCapabilities(model),
    inputTokenLimit: toProtoInt32(advertisedMaxTokens(model, cap), 128_000),
    outputTokenLimit: toProtoInt32(cap.maxOutputTokens, 16_384),
    supportedGenerationMethods: ['generateContent', 'countTokens'],
    ...(includeSampling ? { temperature: 0.7, topP: 0.9, topK: 40 } : {}),
  };
}

function isReservedCustomSelector(
  dataDir: string,
  allConfiguredModels: CustomModel[],
  ...selectors: unknown[]
): boolean {
  const matchedAny = matchCustomModel(allConfiguredModels, ...selectors);
  if (matchedAny && matchedAny.enabled === false) return true;
  for (const raw of selectors) {
    if (typeof raw !== 'string') continue;
    const stripped = raw.trim().replace(/^models\//, '');
    if (!stripped) continue;
    if (stripped.startsWith('custom-')) return true;
    if (isOwnedCustomPlaceholder(dataDir, stripped)) return true;
    if (allConfiguredModels.some((m) => m.enabled === false && m.name.replace(/^models\//, '') === stripped)) {
      return true;
    }
  }
  return false;
}

const PROTO_INT32_MAX = 2_147_483_647;

export function toProtoInt32(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const floored = Math.floor(value);
    if (floored >= 1) return Math.min(PROTO_INT32_MAX, floored);
  }
  return fallback;
}

type ThinkingEffortKey = Exclude<NonNullable<CustomModel['reasoningEffort']>, 'none'>;

// google/internal/cloud/code/v1internal/model_configs.proto defines ModelDetails.thinking_level as int32.
// ccpa.BuildRequest casts ModelInfo.ThinkingLevel directly to
// google/cloud/aiplatform/master/content.proto GenerationConfig.ThinkingConfig.ThinkingLevel.
const THINKING_LEVEL_BY_EFFORT: Record<ThinkingEffortKey, 1 | 2 | 3 | 4 | 6 | 7> = {
  low: 1,
  medium: 2,
  high: 3,
  minimal: 4,
  max: 6,
  ultra: 6,
  xhigh: 7,
};

export function resolveModelProviderForCatalog(model: CustomModel): string {
  const format = resolveFormatForCatalog(model);
  const nativeGoogle =
    !model.gateway &&
    (model.apiFormat === 'google' || (!model.apiFormat && ['google', 'google-cloudcode'].includes(model.provider)));
  const combined = `${model.name || ''} ${model.externalModelName || ''}`;
  if (nativeGoogle || (format === 'google' && /\bgemini\b/i.test(combined))) return 'MODEL_PROVIDER_GOOGLE';
  if (model.provider === 'anthropic' || format === 'anthropic' || /\bclaude\b/i.test(combined)) {
    return 'MODEL_PROVIDER_ANTHROPIC';
  }
  if (model.provider === 'deepseek' || /\bdeepseek\b/i.test(combined)) return 'MODEL_PROVIDER_DEEPSEEK';
  if (model.provider === 'xai' || /\bgrok\b/i.test(combined)) return 'MODEL_PROVIDER_XAI';
  if (model.provider === 'kimi' || /\b(kimi|moonshot)\b/i.test(combined)) return 'MODEL_PROVIDER_KIMI';
  if (model.provider === 'glm' || /\b(glm|chatglm|zhipu)\b/i.test(combined)) return 'MODEL_PROVIDER_GLM';
  return 'MODEL_PROVIDER_OPENAI';
}

export function catalogThinkingConfig(model: CustomModel, cap: ModelCapabilities): Record<string, unknown> {
  if (!cap.isThinking || model.reasoningEffort === 'none') return {};
  const thinkingLevel =
    model.reasoningEffort && Object.prototype.hasOwnProperty.call(THINKING_LEVEL_BY_EFFORT, model.reasoningEffort)
      ? THINKING_LEVEL_BY_EFFORT[model.reasoningEffort as ThinkingEffortKey]
      : undefined;
  const result: Record<string, unknown> = {};
  if (thinkingLevel !== undefined) result.thinkingLevel = thinkingLevel;
  if (typeof model.thinkingBudget === 'number' && Number.isFinite(model.thinkingBudget) && Math.floor(model.thinkingBudget) >= 1) {
    const budget = toProtoInt32(model.thinkingBudget, 8192);
    result.thinkingBudget = budget;
    result.minThinkingBudget = Math.min(1024, budget);
  } else if (thinkingLevel === undefined) {
    result.thinkingBudget = 8192;
    result.minThinkingBudget = 1024;
  }
  return result;
}

function customCloudCodeCatalog(upstream: unknown = {}): Record<string, unknown> {
  const models = loadCustomModels();
  const identities = modelIdentities(models, upstream);
  const labels = catalogDisplayNames(models, upstream);
  return mergeCloudCodeCatalog(
    upstream,
    models
      .filter((model) => identities.get(model.name)?.placeholderId)
      .map((model) => {
        const identity = identities.get(model.name)!;
        const slug = identity.catalogId;
        const cap = detectModelCapabilities(model);
        const nativeCap = nativeCatalogCapabilities(model);
        const modelExperiments = nativeModelExperiments(model);
        const capabilities = getAdvertisedModelCapabilities(model);
        const maxTokens = toProtoInt32(
          model.contextWindow ? nativeCap.maxTokens : advertisedMaxTokens(model, cap),
          128_000,
        );
        const maxOutputTokens = toProtoInt32(cap.maxOutputTokens, 16_384);
        return {
          slug,
          mapEntry: {
            displayName: labels.get(model.name),
            ...(model.description ? { description: model.description } : {}),
            ...capabilities,
            ...catalogThinkingConfig(model, cap),
            recommended: true,
            maxTokens,
            maxOutputTokens,
            tokenizerType: 'LLAMA_WITH_SPECIAL',
            model: identity.placeholderId,
            apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
            modelProvider: resolveModelProviderForCatalog(model),
            // IDE 2.5.5 otherwise summarizes custom chats with its built-in M50.
            // Use its per-model checkpoint configuration so the selected custom
            // model receives the native summary request and its effort override.
            ...(modelExperiments ? { modelExperiments } : {}),
          },
          listEntry: {
            name: 'models/' + slug,
            version: '1.0',
            displayName: labels.get(model.name),
            description: model.description,
            ...capabilities,
            inputTokenLimit: toProtoInt32(advertisedMaxTokens(model, cap), 128_000),
            outputTokenLimit: maxOutputTokens,
            supportedGenerationMethods: ['generateContent', 'countTokens'],
          },
        };
      }),
  );
}

function getAdvertisedModelCapabilities(model: CustomModel) {
  const cap = detectModelCapabilities(model);
  const format = resolveFormatForCatalog(model);
  const supportsPdf = format === 'anthropic' || format === 'google';
  const requiresImageOutputOutsideFunctionResponses = format === 'openai';
  const nativeGoogle =
    !model.gateway &&
    (model.apiFormat === 'google' || (!model.apiFormat && ['google', 'google-cloudcode'].includes(model.provider)));
  return {
    supportsImages: cap.supportsImages,
    supportsThinking: cap.isThinking,
    supportsThoughtCirculation: cap.isThinking,
    supportsVideo: false,
    supportsPdf,
    supportsEstimateTokenCounter: true,
    requiresImageOutputOutsideFunctionResponses,
    supportedMimeTypes: {
      ...(cap.supportsImages
        ? {
            'image/png': true,
            'image/jpeg': true,
            'image/webp': true,
            'image/gif': true,
            ...(nativeGoogle ? { 'image/heic': true, 'image/heif': true } : {}),
          }
        : {}),
      'text/plain': true,
      'text/markdown': true,
      'text/html': true,
      'text/css': true,
      'text/xml': true,
      'text/csv': true,
      'text/javascript': true,
      'text/x-typescript': true,
      'text/x-python': true,
      'application/json': true,
      ...(supportsPdf ? { 'application/pdf': true } : {}),
      'application/x-javascript': true,
      'application/x-typescript': true,
      'application/x-python-code': true,
      'application/x-ipynb+json': true,
    },
  };
}

/** Configuration files whose leftover backup has already been looked at in this process. */
const checkedConfigBackups = new Set<string>();

// ─── Model Loading ────────────────────────────────────────────────────────

export function loadCustomModels(options: { includeDisabled?: boolean } = {}): CustomModel[] {
  const filePath = getCustomModelsPath();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { validateCustomModel } = require('./schemaValidator');

  if (!fs.existsSync(filePath)) {
    const defaultModels = {
      models: [
        {
          name: 'models/gpt-4o',
          displayName: 'GPT-4o (OpenAI via Proxy)',
          description: 'OpenAI GPT-4o model redirected through proxy',
          provider: 'openai',
          apiKey: process.env.OPENAI_API_KEY || 'YOUR_OPENAI_API_KEY',
          apiUrl: 'https://api.openai.com/v1/chat/completions',
          externalModelName: 'gpt-4o',
        },
        {
          name: 'models/claude-3-5-sonnet',
          displayName: 'Claude 3.5 Sonnet (Anthropic via Proxy)',
          description: 'Anthropic Claude 3.5 Sonnet model redirected through proxy',
          provider: 'anthropic',
          apiKey: process.env.ANTHROPIC_API_KEY || 'YOUR_ANTHROPIC_API_KEY',
          apiUrl: 'https://api.anthropic.com/v1/messages',
          externalModelName: 'claude-3-5-sonnet-latest',
        },
        {
          name: 'models/llama3',
          displayName: 'Llama 3 (Local Ollama)',
          description: 'Local Ollama Llama 3 model run on your machine',
          provider: 'ollama',
          apiUrl: 'http://localhost:11434/v1/chat/completions',
          externalModelName: 'llama3',
        },
      ],
    };
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      (defaultModels.models as CustomModel[]).forEach((m) => {
        (m as unknown as Record<string, unknown>).encrypted = false;
      });
      const encrypted = cryptoStore.encryptModels(defaultModels.models);
      fs.writeFileSync(filePath, JSON.stringify({ models: encrypted }, null, 2), 'utf-8');
    } catch (e) {
      log.error('[Proxy] Failed to write default custom_models.json', e);
    }
    return cryptoStore.decryptModels(
      defaultModels.models as unknown as Parameters<typeof cryptoStore.decryptModels>[0],
    ) as unknown as CustomModel[];
  }

  try {
    const models = readModelConfig(filePath) as CustomModel[];

    // Auto-migration check. The retired base64 form was saved with the encrypted flags set, so it is
    // looked for whatever those flags say.
    const unprotected = (value: unknown) =>
      typeof value === 'string' && value && value !== 'none' && !/^(enc:|fallback:|local-gcm:)/.test(value);
    const retired = (value: unknown) => typeof value === 'string' && value.startsWith('fallback:');
    const encryptedPrefix = (value: unknown) =>
      typeof value === 'string' && /^(enc:|fallback:|local-gcm:)/.test(value);
    const accountSecrets = (m: CustomModel) =>
      (m.googleAccounts || []).flatMap((account) => [account.accessToken, account.refreshToken, account.clientSecret]);
    const needsMigration = models.some(
      (m) =>
        (!m.encrypted && unprotected(m.apiKey)) ||
        (!m.encryptedHeaders && Object.values(m.customHeaders || {}).some(unprotected)) ||
        (!m.encryptedHeaders && Object.values(m.customHeaders || {}).some(encryptedPrefix)) ||
        (!m.encryptedGoogleAccounts && accountSecrets(m).some(unprotected)) ||
        [m.apiKey, ...Object.values(m.customHeaders || {}), ...accountSecrets(m)].some(retired),
    );
    if (needsMigration) {
      log.info('[Proxy] Plaintext custom_models.json detected. Migrating to encrypted format...');
      const encryptedModels = cryptoStore.encryptModels(
        models as unknown as Parameters<typeof cryptoStore.encryptModels>[0],
      ) as unknown as CustomModel[];
      for (const model of encryptedModels) {
        if (model.apiKey && retired(model.apiKey)) model.apiKey = cryptoStore.protectStoredSecret(model.apiKey);
        if (
          model.customHeaders &&
          (!model.encryptedHeaders || Object.values(model.customHeaders).some((v) => retired(v) || encryptedPrefix(v)))
        ) {
          model.customHeaders = Object.fromEntries(
            Object.entries(model.customHeaders).map(([name, value]) => {
              if (unprotected(value) || retired(value)) return [name, cryptoStore.protectStoredSecret(value)];
              if (!model.encryptedHeaders && encryptedPrefix(value)) {
                const recovered = cryptoStore.decryptString(value);
                if (recovered && !/^(DECRYPTION_FAILED|enc:|fallback:|local-gcm:)/.test(recovered)) {
                  return [name, cryptoStore.protectStoredSecret(recovered)];
                }
              }
              return [name, value];
            }),
          );
          model.encryptedHeaders = true;
        }
        if (model.googleAccounts && (!model.encryptedGoogleAccounts || accountSecrets(model).some(retired))) {
          model.googleAccounts = model.googleAccounts.map((account) => {
            const encrypted = { ...account } as typeof account & Record<string, string | undefined>;
            for (const field of ['accessToken', 'refreshToken', 'clientSecret'] as const) {
              const rawField = encrypted[field];
              if (rawField && (unprotected(rawField) || retired(rawField))) {
                encrypted[field] = cryptoStore.protectStoredSecret(rawField);
              }
            }
            return encrypted;
          });
          model.encryptedGoogleAccounts = true;
        }
      }
      try {
        writeJsonAtomic(filePath, { models: encryptedModels });
        log.info('[Proxy] Successfully migrated custom_models.json to encrypted format.');
        // Continue through validation and enabled filtering below.
      } catch (err) {
        log.error('[Proxy] Failed to write encrypted custom_models.json during migration:', err);
      }
    }
    // Earlier releases left an unencrypted copy of this file beside it.
    if (!checkedConfigBackups.has(filePath)) {
      checkedConfigBackups.add(filePath);
      cryptoStore.removePlaintextBackup(filePath);
    }

    const decrypted = cryptoStore.decryptModels(
      models as unknown as Parameters<typeof cryptoStore.decryptModels>[0],
    ) as unknown as CustomModel[];
    for (const model of decrypted) {
      if (/^(DECRYPTION_FAILED|enc:|fallback:|local-gcm:)/.test(model.apiKey || '')) {
        model.enabled = false;
        log.warn('[Proxy] Skipping a model whose API key could not be decrypted');
        continue;
      }
      if (model.googleAccounts) {
        const hadAccounts = model.googleAccounts.length > 0;
        model.googleAccounts = model.googleAccounts.flatMap((account) => {
          const decryptedAccount = { ...account };
          for (const field of ['accessToken', 'refreshToken', 'clientSecret'] as const) {
            const value = decryptedAccount[field];
            if (!value) continue;
            if (model.encryptedGoogleAccounts || encryptedPrefix(value)) {
              decryptedAccount[field] = cryptoStore.decryptString(value);
            }
            if (/^(DECRYPTION_FAILED|enc:|fallback:|local-gcm:)/.test(decryptedAccount[field] || '')) {
              log.warn('[Proxy] Skipping a Google account whose credentials could not be decrypted');
              return [];
            }
          }
          return [decryptedAccount];
        });
        if (hadAccounts && model.googleAccounts.length === 0) {
          model.enabled = false;
          log.warn('[Proxy] Disabling a model because all Google accounts failed decryption');
        }
        model.encryptedGoogleAccounts = false;
      }
      if (model.customHeaders && (model.encryptedHeaders || Object.values(model.customHeaders).some(encryptedPrefix))) {
        model.customHeaders = Object.fromEntries(
          Object.entries(model.customHeaders).map(([key, value]) => {
            const hasPrefix = encryptedPrefix(value);
            const decryptedHeader = model.encryptedHeaders || hasPrefix ? cryptoStore.decryptString(value) : value;
            if (/^(DECRYPTION_FAILED|enc:|fallback:|local-gcm:)/.test(decryptedHeader || '')) {
              model.enabled = false;
              log.warn('[Proxy] Skipping a model whose custom header could not be decrypted');
              return [key, ''];
            }
            return [key, decryptedHeader];
          }),
        );
        model.encryptedHeaders = false;
      }
    }

    // Validate all models
    const validModels: CustomModel[] = [];
    const seenNames = new Set<string>();
    for (let i = 0; i < decrypted.length; i++) {
      const validation = validateCustomModel(decrypted[i]) as { valid: boolean; error?: string };
      if (validation.valid) {
        if ((options.includeDisabled || decrypted[i].enabled !== false) && !seenNames.has(decrypted[i].name)) {
          seenNames.add(decrypted[i].name);
          if (!decrypted[i].displayName || !decrypted[i].displayName.trim()) {
            decrypted[i].displayName = fallbackModelDisplayName(decrypted[i]);
          }
          validModels.push(decrypted[i]);
        }
      } else {
        log.warn(`[Proxy] Skipping invalid model at index ${i}: ${validation.error}`);
      }
    }
    if (validModels.length < decrypted.length) {
      log.info(
        `[Proxy] Loaded ${validModels.length}/${decrypted.length} valid models (${decrypted.length - validModels.length} skipped)`,
      );
    }

    return validModels;
  } catch (e) {
    log.error('[Proxy] Failed to parse custom_models.json', e);
    return [];
  }
}

// ─── Google Proxy ─────────────────────────────────────────────────────────

function forwardingHeaders(source: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const headers = { ...source };
  const nominated = String(headers.connection || '')
    .split(',')
    .map((name) => name.trim().toLowerCase());
  for (const name of [
    ...nominated,
    'connection',
    'keep-alive',
    'transfer-encoding',
    'te',
    'trailer',
    'upgrade',
    'proxy-authenticate',
    'proxy-authorization',
  ]) {
    delete headers[name];
  }
  return headers;
}

function hasSubagentTool(body: GeminiRequestBody): boolean {
  return (
    body.tools?.some((group) => {
      const declarations = (group as { functionDeclarations?: { name?: string }[] })?.functionDeclarations;
      return Array.isArray(declarations) && declarations.some((tool) => tool?.name === 'invoke_subagent');
    }) ||
    body.contents?.some((content) =>
      content.parts?.some((part) => (part.functionCall as { name?: string })?.name === 'invoke_subagent'),
    ) ||
    false
  );
}

/** Forward the native model catalog and add saved models; any upstream failure lists saved models only. */
function forwardCloudCodeCatalog(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: Buffer,
  targetUrl: string,
): void {
  const parsedUrl = new URL(req.url!, targetUrl);
  const fwdHeaders = forwardingHeaders(req.headers);
  fwdHeaders['host'] = parsedUrl.host;
  fwdHeaders['content-length'] = String(body.length);
  delete fwdHeaders['accept-encoding'];

  let responded = false;
  const reply = (catalog: unknown = {}, failure?: string) => {
    if (responded || res.headersSent || res.writableEnded || res.destroyed || res.socket?.destroyed) return;
    responded = true;
    // Log the reason: otherwise a missing native list only shows up as a picker with saved models.
    if (failure) {
      log.warn(
        `[Proxy] Native model catalog unavailable from ${parsedUrl.host} (${failure}); listing saved models only.`,
      );
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(customCloudCodeCatalog(catalog)));
  };
  const googleReq = https.request(
    parsedUrl,
    { method: req.method, headers: fwdHeaders as Record<string, string> },
    (googleRes) => {
      const chunks: Buffer[] = [];
      let length = 0;
      googleRes.on('data', (chunk: Buffer | string) => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += bytes.length;
        if (length > 8 * 1024 * 1024) {
          reply({}, 'response larger than 8 MB');
          googleReq.destroy();
          return;
        }
        chunks.push(bytes);
      });
      googleRes.on('error', () => reply({}, 'response error'));
      googleRes.on('aborted', () => reply({}, 'response aborted'));
      googleRes.on('end', () => {
        if (!googleRes.statusCode || googleRes.statusCode < 200 || googleRes.statusCode >= 300) {
          reply({}, `HTTP ${googleRes.statusCode || 'unknown'}`);
          return;
        }
        try {
          reply(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reply({}, 'unreadable response');
        }
      });
    },
  );
  // Install before headers arrive: an upstream that never sends headers still gets a bounded fallback.
  googleReq.setTimeout(30_000, () => {
    reply({}, 'timed out');
    googleReq.destroy();
  });
  googleReq.on('error', (error) => reply({}, error.message));
  trackUpstream(googleReq);

  if (body.length > 0) googleReq.write(body);
  googleReq.end();
}

function optedInOrchestratorRoleIds(): OrchestratorRoleIds {
  const models = loadCustomModels();
  // The language server polls listExperiments; without an opted-in model, skip the identity
  // allocation (a file lock and a write) and forward the response untouched.
  if (!models.some((model) => Array.isArray(model.nativeRoles) && model.nativeRoles.length > 0)) {
    return { orchestrators: [], executors: [] };
  }
  const identities = modelIdentities(models);
  const orchestrators: string[] = [];
  const executors: string[] = [];
  const seenOrchestrators = new Set<string>();
  const seenExecutors = new Set<string>();
  for (const model of models) {
    const roles = model.nativeRoles;
    if (!Array.isArray(roles) || roles.length === 0) continue;
    const identity = identities.get(model.name);
    if (!identity?.placeholderId || !identity.catalogId) continue;
    if (roles.includes('orchestrator') && !seenOrchestrators.has(identity.catalogId)) {
      seenOrchestrators.add(identity.catalogId);
      orchestrators.push(identity.catalogId);
    }
    if (roles.includes('executor') && !seenExecutors.has(identity.catalogId)) {
      seenExecutors.add(identity.catalogId);
      executors.push(identity.catalogId);
    }
  }
  return { orchestrators, executors };
}

/** Inspect upstream `use-aicode-mendel` read-only so diagnostics can explain why Cloud Code experiments are bypassed. */
function inspectUpstreamExperimentsFlags(upstream: unknown): void {
  if (!upstream || typeof upstream !== 'object' || Array.isArray(upstream)) return;
  const flags = (upstream as { flags?: unknown }).flags;
  if (!Array.isArray(flags)) return;
  const mendel = flags.find(
    (entry) =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      (entry as Record<string, unknown>).name === 'use-aicode-mendel',
  ) as Record<string, unknown> | undefined;
  if (!mendel) return;
  const active = mendel.boolValue === true || mendel.bool_value === true;
  aicodeMendelActive = active;
  if (active) {
    log.info(
      '[Proxy] Upstream listExperiments enables use-aicode-mendel; Antigravity loads Orchestrator/Executor roles directly from AICode FetchConfig',
    );
  }
}

/** Forward `/v1internal:listExperiments` and append opted-in catalog IDs to `orchestrator-model-roles` only. */
function forwardCloudCodeExperiments(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: Buffer,
  targetUrl: string,
  roleIds: OrchestratorRoleIds,
): void {
  const parsedUrl = new URL(req.url!, targetUrl);
  const fwdHeaders = forwardingHeaders(req.headers);
  fwdHeaders['host'] = parsedUrl.host;
  fwdHeaders['content-length'] = String(body.length);
  delete fwdHeaders['accept-encoding'];

  let responded = false;
  const fail = (status: number, message: string) => {
    if (responded || stoppingProxy || res.destroyed || res.writableEnded || res.socket?.destroyed) return;
    responded = true;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message } }));
  };

  const googleReq = https.request(
    parsedUrl,
    { method: req.method, headers: fwdHeaders as Record<string, string> },
    (googleRes) => {
      const chunks: Buffer[] = [];
      let length = 0;
      let overflow = false;
      googleRes.on('data', (chunk: Buffer | string) => {
        if (overflow) return;
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += bytes.length;
        if (length > 8 * 1024 * 1024) {
          overflow = true;
          fail(502, 'Upstream experiments response exceeded 8 MB');
          googleReq.destroy();
          return;
        }
        chunks.push(bytes);
      });
      googleRes.on('error', () => fail(502, 'Upstream experiments response error'));
      googleRes.on('aborted', () => fail(502, 'Upstream experiments response aborted'));
      googleRes.on('end', () => {
        if (overflow || responded || stoppingProxy || res.destroyed || res.writableEnded || res.socket?.destroyed) {
          return;
        }
        responded = true;
        const rawBody = Buffer.concat(chunks);
        const resHeaders = forwardingHeaders(googleRes.headers);
        let outBody = rawBody;
        resHeaders['content-length'] = String(rawBody.length);
        const encoding = googleRes.headers['content-encoding'];
        const uncompressed = !encoding || String(encoding).toLowerCase() === 'identity';
        if (googleRes.statusCode && googleRes.statusCode >= 200 && googleRes.statusCode < 300 && uncompressed) {
          try {
            const parsed = JSON.parse(rawBody.toString('utf8'));
            inspectUpstreamExperimentsFlags(parsed);
            const merged = mergeOrchestratorModelRoles(parsed, roleIds);
            if (merged.changed) {
              outBody = Buffer.from(JSON.stringify(merged.payload), 'utf8');
              delete resHeaders['content-encoding'];
              resHeaders['content-length'] = String(outBody.length);
            }
          } catch {
            /* Malformed or non-JSON upstream responses pass through unchanged. */
          }
        }
        res.writeHead(googleRes.statusCode || 502, resHeaders);
        res.end(outBody);
      });
    },
  );
  googleReq.setTimeout(30_000, () => {
    fail(502, 'Upstream experiments request timed out');
    googleReq.destroy();
  });
  googleReq.on('error', (error) => fail(502, error.message));
  trackUpstream(googleReq);

  if (body.length > 0) googleReq.write(body);
  googleReq.end();
}

function proxyToGoogle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  reqBody: Buffer,
  nativeSubagent?: NativeSubagentRouting,
): void {
  const generation = req.url!.includes('generateContent') || req.url!.includes('streamGenerateContent');
  const quotaSummary = req.url!.includes('/v1internal:retrieveUserQuotaSummary');
  const cloudCode = req.url!.includes('v1internal') || req.url!.includes('daily-cloudcode');
  if (!cloudCodeRouting || !cloudCode || (!generation && !quotaSummary)) {
    forwardToGoogle(req, res, reqBody, nativeSubagent);
    return;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once('close', cancel);
  const resolved = quotaSummary && !generation
    ? cloudCodeRouting
        .resolveForGeneration(req.headers, reqBody, controller.signal)
        .catch(() => cloudCodeRouting!.resolve(req.headers))
    : cloudCodeRouting.resolveForGeneration(req.headers, reqBody, controller.signal);
  void resolved
    .then((origin) => {
      if (!res.destroyed && !res.writableEnded) forwardToGoogle(req, res, reqBody, nativeSubagent, origin);
    })
    .catch(() => {
      if (res.destroyed || res.writableEnded) return;
      log.warn('[Proxy] Could not determine the native Cloud Code account route.');
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Could not determine the native Cloud Code account route. Please retry.' },
        }),
      );
    })
    .finally(() => res.off('close', cancel));
}

function forwardToGoogle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  reqBody: Buffer,
  nativeSubagent?: NativeSubagentRouting,
  cloudCodeOrigin?: string,
): void {
  const isCloudCodeUrl = req.url!.includes('v1internal') || req.url!.includes('daily-cloudcode');
  const targetUrl = isCloudCodeUrl
    ? cloudCodeOrigin || cloudCodeRouting?.resolve(req.headers) || 'https://daily-cloudcode-pa.googleapis.com'
    : 'https://generativelanguage.googleapis.com';
  const parsedUrl = new URL(req.url!, targetUrl);

  const headers = forwardingHeaders(req.headers);
  headers['host'] = parsedUrl.host;
  // Incoming request bodies have already been buffered and decoded by Node.
  // Never replay their chunked wire framing together with a content length.
  headers['content-length'] = String(reqBody.length);

  const isGeneration = req.url!.includes('generateContent') || req.url!.includes('streamGenerateContent');
  const shouldBufferAndModify = isCloudCodeUrl && !isGeneration;
  const failoverEnabled = isCloudCodeUrl && isGeneration && !!resolveGoogleFailoverPool(loadCustomModels(), reqBody);

  if (shouldBufferAndModify) {
    delete headers['accept-encoding'];
  }
  if (nativeSubagent) headers['accept-encoding'] = 'identity';
  if (failoverEnabled) headers['accept-encoding'] = 'identity';

  const options: https.RequestOptions = {
    method: req.method,
    headers: headers as Record<string, string>,
  };

  let nativeResponse: http.IncomingMessage | undefined;
  const failForwarding = (status: number, message: string) => {
    if (stoppingProxy || res.destroyed || res.writableEnded || res.socket?.destroyed) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message } }));
  };
  const proxyReq = https.request(parsedUrl, options, (proxyRes) => {
    if (
      failoverEnabled &&
      (proxyRes.statusCode === 429 || proxyRes.statusCode === 403 || proxyRes.statusCode === 400)
    ) {
      const chunks: Buffer[] = [];
      let bytes = 0;
      let interrupted = false;
      const failErrorBody = () => {
        if (interrupted) return;
        interrupted = true;
        failForwarding(502, 'Google quota response was interrupted.');
        proxyRes.destroy();
      };
      proxyRes.once('error', failErrorBody);
      proxyRes.once('aborted', failErrorBody);
      proxyRes.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 64 * 1024) failErrorBody();
        else chunks.push(chunk);
      });
      proxyRes.once('end', () => {
        if (interrupted) return;
        const original = Buffer.concat(chunks);
        void attemptGooglePoolFailover(
          req,
          res,
          reqBody,
          proxyRes,
          original.toString('utf8'),
          {
            loadCustomModels,
            forwardingHeaders,
            trackUpstream,
            isStopping: () => !!stoppingProxy,
            log,
          },
          nativeSubagent,
          cloudCodeOrigin || targetUrl,
        )
          .then((handled) => {
            if (handled || stoppingProxy || res.destroyed || res.writableEnded) return;
            const responseHeaders = forwardingHeaders(proxyRes.headers);
            responseHeaders['content-length'] = String(original.length);
            res.writeHead(proxyRes.statusCode || 429, responseHeaders);
            res.end(original);
          })
          .catch(() => failForwarding(502, 'Google account failover failed.'));
      });
      return;
    }
    if (nativeSubagent && isGeneration) {
      nativeResponse = proxyRes;
      const streamHint = req.url!.includes('streamGenerateContent') || req.url!.includes('alt=sse');
      void forwardNativeGeneration(proxyRes, res, nativeSubagent, streamHint).catch((error: unknown) => {
        log.error('[Proxy] Native generation forwarding failed:', error);
        failForwarding(502, 'Native generation forwarding failed.');
      });
      return;
    }

    if (shouldBufferAndModify) {
      const responseChunks: Buffer[] = [];
      proxyRes.on('data', (chunk) => responseChunks.push(chunk));
      proxyRes.on('end', () => {
        const fullResBody = Buffer.concat(responseChunks);
        const encoding = proxyRes.headers['content-encoding'];
        const textInitial = decompressBuffer(fullResBody, encoding).toString('utf-8');
        let text = textInitial;

        log.info(
          `[Proxy] Response for ${req.url} (status: ${proxyRes.statusCode}, encoding: ${encoding}, length: ${text.length})`,
        );
        // P0-3: Response body content is NOT logged to disk. Only metadata.

        if (cloudCodeRouting && parsedUrl.pathname === '/v1internal:loadCodeAssist') {
          try {
            cloudCodeRouting.observe(req.headers, proxyRes.statusCode || 500, JSON.parse(text));
          } catch {
            /* Invalid responses must not change the account's upstream routing. */
          }
        }

        if (
          parsedUrl.pathname === '/v1internal:listExperiments' &&
          proxyRes.statusCode &&
          proxyRes.statusCode >= 200 &&
          proxyRes.statusCode < 300
        ) {
          try {
            inspectUpstreamExperimentsFlags(JSON.parse(text));
          } catch {
            /* Invalid responses must not alter Mendel diagnostics. */
          }
        }

        if (parsedUrl.pathname === '/v1internal:retrieveUserQuotaSummary' && proxyRes.statusCode === 200) {
          try {
            const authorization = req.headers.authorization;
            const token = typeof authorization === 'string' ? authorization.replace(/^Bearer\s+/i, '').trim() : '';
            const request = JSON.parse(reqBody.toString('utf8')) as Record<string, unknown>;
            const project = typeof request.project === 'string' ? request.project : undefined;
            if (token) {
              for (const model of loadCustomModels()) {
                if (model.provider !== 'google-cloudcode') continue;
                for (const account of model.googleAccounts || []) {
                  if (account.accessToken?.trim() !== token) continue;
                  recordOfficialQuota(JSON.parse(text), {
                    accountId: account.id,
                    clientId: account.clientId,
                    project,
                    endpoint: parsedUrl.origin,
                  });
                }
              }
            }
          } catch {
            /* Unattributed or malformed quota responses must not change saved account measurements. */
          }
        }

        const proxyHost = req.headers.host || 'localhost';
        text = text.replace(/https:(\/\/)daily-cloudcode-pa\.googleapis\.com/g, `http:$1${proxyHost}`);
        text = text.replace(/https:(\/\/)cloudcode-pa\.googleapis\.com/g, `http:$1${proxyHost}`);
        text = text.replace(/https:(\/\/)generativelanguage\.googleapis\.com/g, `http:$1${proxyHost}`);

        const modifiedHeaders = forwardingHeaders(proxyRes.headers);
        delete modifiedHeaders['content-encoding'];

        const modifiedBuffer = Buffer.from(text, 'utf-8');
        modifiedHeaders['content-length'] = String(modifiedBuffer.length);

        res.writeHead(proxyRes.statusCode || 200, modifiedHeaders as Record<string, string>);
        res.end(modifiedBuffer);
      });
    } else {
      res.writeHead(proxyRes.statusCode || 200, forwardingHeaders(proxyRes.headers));
      proxyRes.pipe(res);
    }
  });

  proxyReq.on('error', (err) => {
    log.error('[Proxy] Google Forwarding Error:', err);
    if (nativeResponse) {
      nativeResponse.destroy(err);
      return;
    }
    failForwarding(502, 'Proxy forwarding failed: ' + err.message);
  });
  proxyReq.setTimeout(isGeneration ? 300_000 : 60_000, () => {
    log.error(`[Proxy] Google proxy request timed out after ${isGeneration ? '300s' : '60s'}`);
    if (nativeResponse) nativeResponse.destroy(new Error('Google API request timed out'));
    else failForwarding(504, 'Google API request timed out');
    proxyReq.destroy();
  });
  res.once('close', () => {
    if (!res.writableFinished) proxyReq.destroy();
  });
  trackUpstream(proxyReq);

  if (reqBody) {
    proxyReq.write(reqBody);
  }
  proxyReq.end();
}

// ─── File Data Resolver ────────────────────────────────────────────────────

const MAX_FILE_RESOLVE_BYTES = 20 * 1024 * 1024;

class LocalFileValidationError extends Error {}

export async function resolveFileData(
  body: GeminiRequestBody,
  reqHeaders: Record<string, string | string[] | undefined>,
  downstream: http.ServerResponse,
): Promise<void> {
  const contents = body.contents;
  if (!Array.isArray(contents)) return;
  const authHeader = (reqHeaders['authorization'] || reqHeaders['Authorization'] || '') as string;
  for (const item of contents) {
    if (!item || typeof item !== 'object' || !Array.isArray(item.parts)) continue;
    for (let i = 0; i < item.parts.length; i++) {
      if (stoppingProxy || downstream.destroyed || downstream.writableEnded) return;
      const p = item.parts[i] as Record<string, unknown> | null | undefined;
      if (!p || typeof p !== 'object') continue;
      const fd = p.fileData as { mimeType?: string; fileUri?: string } | undefined;
      if (!fd || typeof fd !== 'object' || typeof fd.fileUri !== 'string' || !fd.fileUri) continue;
      // Keep image bytes/URLs intact for the wire-format translator. In particular,
      // never decode a binary image as UTF-8 or send incoming Google credentials
      // to an arbitrary image URL. Remote images must be accessible to the provider.
      const normalizedMime = typeof fd.mimeType === 'string' ? fd.mimeType.split(';')[0].trim().toLowerCase() : '';
      if (normalizedMime.startsWith('image/') || /^data:image\//i.test(fd.fileUri)) continue;
      try {
        const uri = fd.fileUri;
        let fileContent = '';
        if (uri.startsWith('file://')) {
          // Same rule as the translators: local paths only, never a network share.
          const fp = localFilePath(new URL(uri));
          if (fs.existsSync(fp)) {
            const stat = fs.statSync(fp);
            if (!stat.isFile()) {
              throw new LocalFileValidationError('Local file URI must point to a regular file');
            }
            if (stat.size > MAX_FILE_RESOLVE_BYTES) {
              throw new LocalFileValidationError('Local file exceeds maximum allowed size');
            }
            if (normalizedMime === 'application/pdf') {
              const rawBytes = fs.readFileSync(fp);
              (item.parts[i] as Record<string, unknown>) = {
                inlineData: { mimeType: 'application/pdf', data: rawBytes.toString('base64') },
              };
              continue;
            }
            fileContent = fs.readFileSync(fp, 'utf-8');
          }
        } else if (authHeader && authenticatedGoogleFileUrl(uri)) {
          fileContent = await downloadFileContent(uri, authHeader);
        }
        if (fileContent) {
          (item.parts[i] as Record<string, unknown>) = { text: '[File content]:\n\n' + fileContent };
        }
      } catch (e) {
        if (e instanceof LocalFileValidationError) throw e;
        log.warn('[Proxy] File resolve failed:', (e as Error).message);
      }
    }
  }
}

function downloadFileContent(url: string, authHeader: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const u = authenticatedGoogleFileUrl(url);
    if (!u) {
      reject(new Error('Authenticated file downloads require a Google API HTTPS URL'));
      return;
    }
    const request = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'GET',
        headers: { Authorization: authHeader },
        timeout: 30000,
      },
      (res) => {
        res.on('error', reject);
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error('HTTP ' + res.statusCode));
          return;
        }
        let decoder: { write(b: Buffer): string; end(): string } | undefined;
        try {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const { StringDecoder } = require('string_decoder') as typeof import('string_decoder');
          decoder = new StringDecoder('utf8');
        } catch {
          // Strict VM sandboxes without string_decoder fall back to Buffer.concat.
        }
        const rawChunks: Buffer[] = [];
        let decodedText = '';
        let totalBytes = 0;
        let overflowed = false;
        res.on('data', (c: Buffer) => {
          if (overflowed) return;
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
          totalBytes += buf.length;
          if (totalBytes > MAX_FILE_RESOLVE_BYTES) {
            overflowed = true;
            res.destroy();
            reject(new Error('Downloaded file exceeds maximum allowed size'));
            return;
          }
          if (decoder) decodedText += decoder.write(buf);
          else rawChunks.push(buf);
        });
        res.on('end', () => {
          if (overflowed) return;
          if (decoder) resolve(decodedText + decoder.end());
          else resolve(Buffer.concat(rawChunks).toString('utf8'));
        });
      },
    );
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error('File download timed out')));
    trackUpstream(request);
    request.end();
  });
}

// ─── Custom Model Request Handler ─────────────────────────────────────────

function handleCustomModelRequest(
  res: http.ServerResponse,
  model: CustomModel,
  body: GeminiRequestBody,
  isStream: boolean,
  cloudEnvelope = true,
  preparedSubagent?: Parameters<typeof runCustomModelRequest>[7],
  allModels: CustomModel[] = loadCustomModels({ includeDisabled: true }),
): void {
  if (res.destroyed || res.writableEnded || rejectDuringShutdown(res)) return;
  void runCustomModelRequest(
    res,
    model,
    body as import('./proxy/requestOptions').GeminiBody,
    isStream,
    allModels,
    cloudEnvelope,
    'request',
    preparedSubagent,
  );
}

// ─── Protobuf Utilities ────────────────────────────────────────────────────

interface ProtoField {
  tag: number; // full tag (field_number << 3 | wire_type)
  wireType: number;
  fieldNum: number;
  value: number | Buffer | ProtoField[];
  start: number;
  end: number;
}

export function readVarint(buf: Buffer, offset: number): { value: number; bigValue: bigint; bytes: number } {
  if (offset < 0 || offset >= buf.length) {
    throw new RangeError('Varint offset out of bounds');
  }
  let result = 0n;
  let shift = 0n;
  let bytes = 0;
  while (offset + bytes < buf.length) {
    if (bytes >= 10) {
      throw new RangeError('Varint exceeds 10-byte 64-bit limit');
    }
    const byte = buf[offset + bytes];
    if (bytes === 9 && (byte & 0x7e) !== 0) {
      throw new RangeError('Varint overflows 64-bit unsigned integer');
    }
    result |= BigInt(byte & 0x7f) << shift;
    bytes++;
    if ((byte & 0x80) === 0) {
      const numVal = result <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(result) : Number.MAX_SAFE_INTEGER;
      return { value: numVal, bigValue: result, bytes };
    }
    shift += 7n;
  }
  throw new RangeError('Truncated varint');
}

export function encodeVarint(value: number | bigint): Buffer {
  const parts: number[] = [];
  let v =
    typeof value === 'bigint'
      ? BigInt.asUintN(64, value)
      : value < 0
        ? BigInt.asUintN(32, BigInt(Math.trunc(value)))
        : BigInt.asUintN(64, BigInt(Math.trunc(value)));
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) b |= 0x80;
    parts.push(b);
  } while (v !== 0n);
  return Buffer.from(parts);
}

export function parseProto(buf: Buffer, offset: number, end: number): ProtoField[] {
  if (offset < 0 || end < offset || end > buf.length) {
    throw new RangeError('Protobuf slice out of bounds');
  }
  const fields: ProtoField[] = [];
  let pos = offset;
  while (pos < end) {
    const start = pos;
    const tagVarint = readVarint(buf, pos);
    const tag = tagVarint.value;
    const wireType = tag & 0x07;
    const fieldNum = tag >>> 3;
    if (fieldNum === 0) throw new RangeError('Invalid protobuf field number 0');
    pos += tagVarint.bytes;
    if (pos > end) throw new RangeError('Truncated protobuf field tag');

    if (wireType === 0) {
      const v = readVarint(buf, pos);
      if (pos + v.bytes > end) throw new RangeError('Truncated protobuf varint value');
      fields.push({ tag, wireType, fieldNum, value: v.value, start, end: pos + v.bytes });
      pos += v.bytes;
    } else if (wireType === 2) {
      const lenVarint = readVarint(buf, pos);
      pos += lenVarint.bytes;
      const len = lenVarint.value;
      if (len < 0 || pos + len > end) {
        throw new RangeError('Protobuf length-delimited field exceeds bounds');
      }
      const slice = buf.subarray(pos, pos + len);
      let nested: ProtoField[] | undefined;
      if (len > 0) {
        try {
          const candidate = parseProto(buf, pos, pos + len);
          if (candidate.length > 0 && candidate[candidate.length - 1].end === pos + len) {
            nested = candidate;
          }
        } catch {
          nested = undefined;
        }
      }
      fields.push({
        tag,
        wireType,
        fieldNum,
        value: nested ?? slice,
        start,
        end: pos + len,
      });
      pos += len;
    } else if (wireType === 1) {
      if (pos + 8 > end) throw new RangeError('Truncated protobuf 64-bit field');
      fields.push({ tag, wireType, fieldNum, value: buf.subarray(pos, pos + 8), start, end: pos + 8 });
      pos += 8;
    } else if (wireType === 5) {
      if (pos + 4 > end) throw new RangeError('Truncated protobuf 32-bit field');
      fields.push({ tag, wireType, fieldNum, value: buf.subarray(pos, pos + 4), start, end: pos + 4 });
      pos += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }
  }
  return fields;
}

export function encodeProtoBuf(fields: { tag: number; value: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  for (const field of fields) {
    const tagBuf = encodeVarint(field.tag);
    const data = field.value;
    if ((field.tag & 0x07) === 2) {
      parts.push(tagBuf, encodeVarint(data.length), data);
    } else {
      parts.push(tagBuf, data);
    }
  }
  return Buffer.concat(parts);
}

function findModelEntryFieldTag(fields: ProtoField[]): number | null {
  const tagCounts = new Map<number, number>();
  for (const f of fields) {
    if (f.wireType === 2) {
      tagCounts.set(f.tag, (tagCounts.get(f.tag) || 0) + 1);
    }
  }
  let bestTag: number | null = null;
  let bestCount = 0;
  for (const [tag, count] of tagCounts) {
    if (count > bestCount) {
      bestCount = count;
      bestTag = tag;
    }
  }
  if (bestTag !== null && bestCount >= 2) {
    // Verify it has nested messages
    const sample = fields.find((f) => f.tag === bestTag && Array.isArray(f.value));
    if (sample) return bestTag;
  }
  return bestTag;
}

function extractFieldMapping(entry: ProtoField[]): Map<number, 'string' | 'varint' | 'bytes'> {
  const mapping = new Map<number, 'string' | 'varint' | 'bytes'>();
  for (const f of entry) {
    if (f.wireType === 2 && Buffer.isBuffer(f.value)) {
      mapping.set(f.fieldNum, 'string');
    } else if (f.wireType === 0) {
      mapping.set(f.fieldNum, 'varint');
    } else if (f.wireType === 2 && Array.isArray(f.value)) {
      mapping.set(f.fieldNum, 'bytes');
    }
  }
  return mapping;
}

function encodeModelEntryForGetModels(
  name: string,
  displayName: string,
  mapping: Map<number, 'string' | 'varint' | 'bytes'>,
): Buffer {
  const fields: { tag: number; value: Buffer }[] = [];
  for (const [fieldNum, protoType] of mapping) {
    if (protoType === 'string') {
      const tag = (fieldNum << 3) | 2;
      if (fieldNum === 1) {
        fields.push({ tag, value: Buffer.from(name, 'utf-8') });
      } else if (fieldNum === 2) {
        fields.push({ tag, value: Buffer.from(displayName, 'utf-8') });
      } else {
        fields.push({ tag, value: Buffer.alloc(0) });
      }
    } else if (protoType === 'varint') {
      const tag = (fieldNum << 3) | 0;
      fields.push({ tag, value: encodeVarint(0) });
    } else {
      const tag = (fieldNum << 3) | 2;
      fields.push({ tag, value: Buffer.alloc(0) });
    }
  }
  return encodeProtoBuf(fields);
}

// ─── GetAvailableModels Proxy Handler ───────────────────────────────────────

function handleGetAvailableModelsProxy(res: http.ServerResponse, reqBody: Buffer, lsUrl: string): void {
  const lsParsed = languageServerModelsUrl(lsUrl, currentLanguageServerPort());
  if (!lsParsed) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({ error: { message: 'URL must target the active local language server model-list endpoint' } }),
    );
    return;
  }
  const client = lsParsed.protocol === 'https:' ? https : http;

  const options: https.RequestOptions = {
    method: 'POST',
    hostname: lsParsed.hostname,
    port: lsParsed.port || (lsParsed.protocol === 'https:' ? '443' : '80'),
    path: lsParsed.pathname + lsParsed.search,
    headers: {
      'Content-Type': 'application/grpc-web+proto',
      Accept: 'application/grpc-web+proto',
      'Content-Length': String(reqBody.length),
    },
    // The app's own loopback language server uses a self-signed certificate.
    // This exception is reachable only after matching its trusted port and RPC path.
    rejectUnauthorized: false,
  };

  const lsReq = client.request(options, (lsRes) => {
    const chunks: Buffer[] = [];
    lsRes.on('data', (chunk: Buffer) => chunks.push(chunk));
    lsRes.on('end', () => {
      const responseBuf = Buffer.concat(chunks);
      const customModels = loadCustomModels();
      const identities = modelIdentities(customModels);
      let modifiedBuf = responseBuf;

      if (customModels.length > 0 && responseBuf.length > 5) {
        try {
          const flags = responseBuf[0];
          const msgLen = responseBuf.readUInt32BE(1);
          const isCompressed = (flags & 0x01) !== 0;
          const isTrailerFrame = (flags & 0x80) !== 0;
          if (!isCompressed && !isTrailerFrame && 5 + msgLen <= responseBuf.length) {
            const msgBody = responseBuf.subarray(5, 5 + msgLen);
            const trailingFrames = responseBuf.subarray(5 + msgLen);
            const parsed = parseProto(msgBody, 0, msgBody.length);
            const modelTag = findModelEntryFieldTag(parsed);

            if (modelTag !== null) {
              const sampleEntry = parsed.find((f) => f.tag === modelTag && Array.isArray(f.value));
              if (sampleEntry && Array.isArray(sampleEntry.value)) {
                const fieldMapping = extractFieldMapping(sampleEntry.value);
                const newParts: Buffer[] = [msgBody];

                for (const m of customModels) {
                  const placeholderId = identities.get(m.name)?.placeholderId;
                  if (!placeholderId) continue;
                  const label = fallbackModelDisplayName(m);
                  const entry = encodeModelEntryForGetModels('models/' + placeholderId, label, fieldMapping);
                  const tagBuf = encodeVarint(modelTag);
                  const lenBuf = encodeVarint(entry.length);
                  newParts.push(tagBuf, lenBuf, entry);
                  log.info(`[Proxy] Injected into GetAvailableModels: ${label} => ${placeholderId}`);
                }

                const newMsgBody = Buffer.concat(newParts);
                const newHeader = Buffer.alloc(5);
                newHeader[0] = flags;
                newHeader.writeUInt32BE(newMsgBody.length, 1);
                modifiedBuf = Buffer.concat([newHeader, newMsgBody, trailingFrames]);
              }
            }
          }
        } catch (err) {
          log.error('[Proxy] Failed to inject models into GetAvailableModels:', err);
        }
      }

      res.writeHead(lsRes.statusCode || 200, {
        'Content-Type': 'application/grpc-web+proto',
        'Content-Length': String(modifiedBuf.length),
      });
      res.end(modifiedBuf);
    });

    lsRes.on('error', (err) => {
      if (stoppingProxy || res.destroyed || res.socket?.destroyed) return;
      log.error('[Proxy] LS error for GetAvailableModels:', err.message);
      if (!res.headersSent) {
        res.writeHead(502);
        res.end();
      }
    });
  });

  lsReq.setTimeout(30_000, () => {
    log.error('[Proxy] GetAvailableModels forward timed out');
    lsReq.destroy();
    if (!res.headersSent) {
      res.writeHead(504);
      res.end();
    }
  });

  lsReq.on('error', (err) => {
    if (stoppingProxy || res.destroyed || res.socket?.destroyed) return;
    log.error('[Proxy] GetAvailableModels forward error:', err.message);
    if (!res.headersSent) {
      res.writeHead(502);
      res.end();
    }
  });

  trackUpstream(lsReq);
  lsReq.write(reqBody);
  lsReq.end();
}

// ─── Main Request Handler ─────────────────────────────────────────────────

function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  let requestUrl: URL;
  try {
    req.url = (req.url || '/').replace(/^.*\/dummy_path_padding/, '');
    // Strip binary patch padding (from LS hostname replacement)
    req.url = req.url.replace(/\/v1internal\/x{7}/, '');
    // This listener routes fixed upstreams; authority-form targets must never replace them.
    if (!req.url.startsWith('/') || /^[\\/]{2}/.test(req.url)) throw new Error('Invalid target');
    requestUrl = new URL(req.url, 'http://localhost');
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid request target' } }));
    return;
  }

  // Health check
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/healthz')) {
    const memUsage = process.memoryUsage();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        uptime: process.uptime(),
        port: proxyPort,
        aicodeMendelActive,
        memory: {
          rssMB: Math.round(memUsage.rss / 1024 / 1024),
          heapUsedMB: Math.round(memUsage.heapUsed / 1024 / 1024),
          heapTotalMB: Math.round(memUsage.heapTotal / 1024 / 1024),
        },
        state: {
          activeStreamContexts: activeStreamContexts?.size ?? 0,
          modelToolCallIds: modelToolCallIds?.size ?? 0,
          translatedToolCalls: translatedToolCalls?.size ?? 0,
          modelReasoningContent: modelReasoningContent?.size ?? 0,
        },
        timestamp: new Date().toISOString(),
      }),
    );
    return;
  }

  if (req.method === 'GET' && requestUrl.pathname === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(getProxyMetrics()));
    return;
  }

  // P0-4: Enforce maximum request body size to prevent memory exhaustion DoS while
  // allowing large multimodal payloads (high-resolution images, attachments).
  const MAX_BODY_SIZE = 100 * 1024 * 1024; // 100 MB
  let bodyLength = 0;
  let bodyRejected = false;

  const bodyChunks: Buffer[] = [];
  req.on('data', (chunk) => {
    bodyLength += chunk.length;
    if (bodyLength > MAX_BODY_SIZE) {
      if (!bodyRejected) {
        bodyRejected = true;
        log.warn(`[Proxy] Request body exceeds ${MAX_BODY_SIZE / 1024 / 1024}MB limit (${req.method} ${req.url})`);
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
          res.end(
            JSON.stringify({ error: { message: `Request body too large. Maximum: ${MAX_BODY_SIZE / 1024 / 1024}MB` } }),
          );
        }
        req.destroy();
      }
      return;
    }
    bodyChunks.push(chunk);
  });
  req.on('end', () => {
    if (bodyRejected || rejectDuringShutdown(res)) return;

    const fullBody = Buffer.concat(bodyChunks);
    const bodyStr = fullBody.toString('utf-8');

    log.info(`[Proxy] Request: ${req.method} ${req.url}`);

    // 0. Intercept GetAvailableModels (redirected from Electron webRequest)
    if (req.url!.startsWith('/GetAvailableModels')) {
      const gavParsed = new URL(req.url!, 'http://127.0.0.1');
      const lsUrl = gavParsed.searchParams.get('ls');
      if (lsUrl) {
        handleGetAvailableModelsProxy(res, fullBody, lsUrl);
        return;
      }
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing ls parameter' }));
      return;
    }

    // 1. Intercept /v1internal:fetchAvailableModels
    if (req.url!.includes('/v1internal:fetchAvailableModels')) {
      log.info('[Proxy] Intercepting fetchAvailableModels request');
      const routing = cloudCodeRouting;
      if (!routing) {
        forwardCloudCodeCatalog(req, res, fullBody, 'https://daily-cloudcode-pa.googleapis.com');
        return;
      }
      // Ask Google for the catalog on the same account endpoint as generation. Without a
      // known route (for example after a proxy restart) a daily-tier account would be sent
      // to production and could lose its native models. A failed lookup keeps the old default.
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once('close', cancel);
      void routing
        .resolveForGeneration(req.headers, fullBody, controller.signal)
        .catch(() => routing.resolve(req.headers))
        .then((origin) => {
          res.off('close', cancel);
          if (!res.destroyed && !res.writableEnded) forwardCloudCodeCatalog(req, res, fullBody, origin);
        });
      return;
    }

    // 1b. Intercept /v1internal:listExperiments when at least one enabled model opts into nativeRoles
    if (req.url!.includes('/v1internal:listExperiments')) {
      const roleIds = optedInOrchestratorRoleIds();
      if (roleIds.orchestrators.length > 0 || roleIds.executors.length > 0) {
        log.info('[Proxy] Intercepting listExperiments request for opted-in Orchestrator/Executor roles');
        const routing = cloudCodeRouting;
        if (!routing) {
          forwardCloudCodeExperiments(req, res, fullBody, 'https://daily-cloudcode-pa.googleapis.com', roleIds);
          return;
        }
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once('close', cancel);
        void routing
          .resolveForGeneration(req.headers, fullBody, controller.signal)
          .catch(() => routing.resolve(req.headers))
          .then((origin) => {
            res.off('close', cancel);
            if (!res.destroyed && !res.writableEnded) {
              forwardCloudCodeExperiments(req, res, fullBody, origin, roleIds);
            }
          });
        return;
      }
    }

    const requestPathname = requestUrl.pathname;
    const dataDirectory = path.dirname(getCustomModelsPath());

    // 2. Intercept /v1beta/models or /v1/models list request
    if (req.method === 'GET' && /^\/(?:v1|v1beta)\/models\/?$/.test(requestPathname)) {
      log.info('[Proxy] Intercepting models list request');

      const targetUrl = 'https://generativelanguage.googleapis.com';
      const parsedUrl = new URL(req.url!, targetUrl);
      const mdlHeaders: Record<string, string | string[] | undefined> = {
        ...(req.headers as Record<string, string | string[] | undefined>),
      };
      mdlHeaders['host'] = 'generativelanguage.googleapis.com';
      delete mdlHeaders['connection'];
      delete mdlHeaders['accept-encoding'];

      const mdlOptions: https.RequestOptions = { method: 'GET', headers: mdlHeaders as Record<string, string> };
      let responded = false;
      const sendFallbackModels = (logPrefix: string, detail?: unknown) => {
        if (responded || stoppingProxy || res.destroyed || res.writableEnded || res.headersSent || res.socket?.destroyed)
          return;
        responded = true;
        if (detail !== undefined) log.error(logPrefix, detail);
        const customModels = loadCustomModels();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: customModels.map((m) => mapListedCustomModel(m)),
          }),
        );
      };

      const googleReq = https.request(parsedUrl, mdlOptions, (googleRes) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const maxModelsBytes = 8 * 1024 * 1024;
        googleRes.on('error', (err) => {
          sendFallbackModels('[Proxy] Google models list stream error:', err);
        });
        googleRes.on('data', (chunk: Buffer | string) => {
          if (responded) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > maxModelsBytes) {
            googleReq.destroy();
            sendFallbackModels('[Proxy] Google models list response exceeded 8 MB cap; returning custom models only');
            return;
          }
          chunks.push(buf);
        });
        googleRes.on('end', () => {
          if (responded || stoppingProxy || res.destroyed || res.writableEnded || res.headersSent) return;
          responded = true;
          try {
            const rawBuf = Buffer.concat(chunks);
            const googleBody = decompressBuffer(rawBuf, googleRes.headers?.['content-encoding']).toString('utf8');
            const googleJson = JSON.parse(googleBody) as { models?: unknown[] };
            const customModels = loadCustomModels();
            const mappedCustom = customModels.map((m) => mapListedCustomModel(m, true));

            if (googleJson.models) {
              googleJson.models = [...mappedCustom, ...googleJson.models];
            } else {
              log.warn(
                `[Proxy] Google model list returned no models (HTTP ${googleRes.statusCode || 'unknown'}); listing saved models only.`,
              );
              googleJson.models = mappedCustom;
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(googleJson));
          } catch (err) {
            log.error('[Proxy] Google list models failed, returning custom models list only:', err);
            const customModels = loadCustomModels();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ models: customModels.map((m) => mapListedCustomModel(m)) }));
          }
        });
      });

      googleReq.setTimeout(30_000, () => {
        log.error('[Proxy] Models list forward request timed out');
        googleReq.destroy();
        sendFallbackModels('[Proxy] Returning custom models only after timeout');
      });
      googleReq.on('error', (err) => {
        sendFallbackModels('[Proxy] Google models list request error:', err);
      });
      res.once?.('close', () => {
        if (!res.writableFinished) googleReq.destroy();
      });
      trackUpstream(googleReq);
      googleReq.end();
      return;
    }

    // 2b. Intercept single custom model GET metadata lookup (/v1/models/<id> or /v1beta/models/<id>)
    const singleModelMatch =
      req.method === 'GET' ? requestPathname.match(/^\/(?:v1|v1beta)\/(models\/.+?)$/) : null;
    if (singleModelMatch && !/:(generateContent|streamGenerateContent|countTokens)$/.test(requestPathname)) {
      let decodedModelName: string;
      try {
        decodedModelName = decodeURIComponent(singleModelMatch[1]);
      } catch {
        writeJsonError(res, 400, 'Invalid model URL encoding');
        return;
      }
      const customModels = loadCustomModels();
      const allConfiguredModels = loadCustomModels({ includeDisabled: true });
      const matched = matchCustomModel(customModels, decodedModelName);
      if (matched) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(mapListedCustomModel(matched, true)));
        return;
      }
      if (isReservedCustomSelector(dataDirectory, allConfiguredModels, decodedModelName)) {
        writeJsonError(res, 404, `Custom model '${decodedModelName}' is disabled or unavailable.`);
        return;
      }
      proxyToGoogle(req, res, fullBody);
      return;
    }

    // 3a. Intercept Cloud Code countTokens requests
    if (req.method === 'POST' && requestPathname === '/v1internal:countTokens') {
      try {
        const reqJson = JSON.parse(bodyStr) as Record<string, unknown>;
        const modelName = reqJson.model;
        const modelId = reqJson.modelId ?? reqJson.model_id;
        const customModels = loadCustomModels();
        const allConfiguredModels = loadCustomModels({ includeDisabled: true });
        const matchedCustom = matchCustomModel(customModels, modelName, modelId);
        if (matchedCustom) {
          const countBody = (reqJson.request && typeof reqJson.request === 'object'
            ? reqJson.request
            : reqJson) as GeminiBody;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ totalTokens: estimateCustomModelTokens(countBody) }));
          return;
        }
        if (isReservedCustomSelector(dataDirectory, allConfiguredModels, modelName, modelId)) {
          writeJsonError(res, 404, 'Requested custom model is disabled or unavailable.');
          return;
        }
        proxyToGoogle(req, res, fullBody);
        return;
      } catch {
        writeJsonError(res, 400, 'Invalid Cloud Code countTokens request body');
        return;
      }
    }

    // 3b. Intercept Cloud Code generation stream or non-stream requests
    const isCloudCodeStream =
      requestPathname === '/v1internal:streamGenerateContent' || requestPathname === '/v1internal:generateContent';
    if (req.method === 'POST' && isCloudCodeStream) {
      try {
        const reqJson = JSON.parse(bodyStr) as Record<string, unknown>;
        const modelName = reqJson.model;
        const modelId = reqJson.modelId ?? reqJson.model_id;
        log.info(
          `[Proxy] Cloud Code generation request model: ${modelName}, modelId: ${modelId}, url: ${req.url}, bodyKeys: ${Object.keys(reqJson).join(',')}`,
        );
        {
          const customModels = loadCustomModels();
          const allConfiguredModels = loadCustomModels({ includeDisabled: true });
          const actualGeminiBody = { ...((reqJson.request || reqJson) as GeminiRequestBody) };
          if (typeof reqJson.sessionId === 'string') actualGeminiBody.sessionId = reqJson.sessionId;
          if (typeof reqJson.conversationId === 'string') actualGeminiBody.conversationId = reqJson.conversationId;
          if (!actualGeminiBody.labels && reqJson.labels && typeof reqJson.labels === 'object')
            actualGeminiBody.labels = reqJson.labels as Record<string, unknown>;
          const requestedCustomModel = matchCustomModel(customModels, modelName, modelId);
          const prepared = subagentRouting.prepareRequest(
            actualGeminiBody,
            (selector) => resolveConfiguredSubagentModel(allConfiguredModels, selector)?.name,
            requestedCustomModel?.name,
          );
          const matchedCustomModel = prepared.modelName
            ? resolveConfiguredSubagentModel(allConfiguredModels, prepared.modelName)
            : requestedCustomModel;
          if (prepared.modelName && !matchedCustomModel) {
            writeJsonError(res, 503, `Subagent target model '${prepared.modelName}' is disabled or unavailable.`);
            return;
          }
          if (matchedCustomModel) {
            log.info(
              `[Proxy] Intercepting Cloud Code generation for custom model: ${modelName} => ${matchedCustomModel.displayName}`,
            );
            const isStream = requestPathname === '/v1internal:streamGenerateContent' || req.url!.includes('alt=sse');
            // Resolve fileData URIs then route to translator
            resolveFileData(
              prepared.body as GeminiRequestBody,
              req.headers as Record<string, string | string[] | undefined>,
              res,
            )
              .then(() => {
                handleCustomModelRequest(
                  res,
                  matchedCustomModel,
                  prepared.body as GeminiRequestBody,
                  isStream,
                  true,
                  prepared as Parameters<typeof runCustomModelRequest>[7],
                  allConfiguredModels,
                );
              })
              .catch((err) => {
                log.warn('[Proxy] File resolution failed:', (err as Error)?.message || String(err));
                writeJsonError(res, 400, (err as Error)?.message || 'Failed to resolve attached file data.');
              });
            return;
          }
          if (isReservedCustomSelector(dataDirectory, allConfiguredModels, modelName, modelId)) {
            writeJsonError(res, 404, 'Requested custom model is disabled or unavailable.');
            return;
          }
          // Restore history and expose custom subagent selectors to native parents,
          // preserving the original placement of Cloud Code envelope metadata.
          const nativeBody = {
            ...((reqJson.request || reqJson) as Record<string, unknown>),
            contents: prepared.body.contents,
            tools: prepared.body.tools,
          };
          const forwarded = reqJson.request ? { ...reqJson, request: nativeBody } : { ...reqJson, ...nativeBody };
          proxyToGoogle(
            req,
            res,
            Buffer.from(JSON.stringify(forwarded)),
            hasSubagentTool(actualGeminiBody)
              ? {
                  context: prepared.context,
                  resolve: (selector) => resolveConfiguredSubagentModel(allConfiguredModels, selector)?.name,
                }
              : undefined,
          );
          return;
        }
      } catch (err) {
        if (err instanceof SubagentRoutingError) {
          writeJsonError(res, err.status, err.message);
          return;
        }
        log.error('[Proxy] Failed to parse Cloud Code stream body:', err);
        writeJsonError(res, 400, 'Invalid Cloud Code generation request body');
        return;
      }
    }

    // 4. Intercept standard generateContent / streamGenerateContent / countTokens request
    const standardMatch = requestPathname.match(
      /^\/(?:v1|v1beta)\/(models\/.+?):(generateContent|streamGenerateContent|countTokens)$/,
    );
    const standardAction = standardMatch?.[2];
    const isStandardStream = standardAction === 'streamGenerateContent';

    if (req.method === 'POST' && standardMatch) {
      let matchedModelName: string;
      try {
        matchedModelName = decodeURIComponent(standardMatch[1]);
      } catch {
        writeJsonError(res, 400, 'Invalid model URL encoding');
        return;
      }
      const customModels = loadCustomModels();
      const allConfiguredModels = loadCustomModels({ includeDisabled: true });
      if (standardAction === 'countTokens') {
        try {
          const parsedCountBody = JSON.parse(bodyStr) as Record<string, unknown>;
          const matchedCustom = matchCustomModel(customModels, matchedModelName);
          if (matchedCustom) {
            const countTarget = (parsedCountBody.generateContentRequest &&
            typeof parsedCountBody.generateContentRequest === 'object'
              ? parsedCountBody.generateContentRequest
              : parsedCountBody) as GeminiBody;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ totalTokens: estimateCustomModelTokens(countTarget) }));
            return;
          }
          if (isReservedCustomSelector(dataDirectory, allConfiguredModels, matchedModelName)) {
            writeJsonError(res, 404, `Custom model '${matchedModelName}' is disabled or unavailable.`);
            return;
          }
          proxyToGoogle(req, res, fullBody);
          return;
        } catch {
          writeJsonError(res, 400, 'Invalid JSON countTokens request body');
          return;
        }
      }
      try {
        const geminiBody = JSON.parse(bodyStr) as GeminiRequestBody;
        const requestedCustomModel = matchCustomModel(customModels, matchedModelName);
        const prepared = subagentRouting.prepareRequest(
          geminiBody,
          (selector) => resolveConfiguredSubagentModel(allConfiguredModels, selector)?.name,
          requestedCustomModel?.name,
        );
        const matchedCustomModel = prepared.modelName
          ? resolveConfiguredSubagentModel(allConfiguredModels, prepared.modelName)
          : requestedCustomModel;
        if (prepared.modelName && !matchedCustomModel) {
          writeJsonError(res, 503, `Subagent target model '${prepared.modelName}' is disabled or unavailable.`);
          return;
        }
        if (matchedCustomModel) {
          resolveFileData(
            prepared.body as GeminiRequestBody,
            req.headers as Record<string, string | string[] | undefined>,
            res,
          )
            .then(() => {
              handleCustomModelRequest(
                res,
                matchedCustomModel,
                prepared.body as GeminiRequestBody,
                isStandardStream,
                false,
                prepared as Parameters<typeof runCustomModelRequest>[7],
                allConfiguredModels,
              );
            })
            .catch((err) => {
              log.warn('[Proxy] File resolution failed:', (err as Error)?.message || String(err));
              writeJsonError(res, 400, (err as Error)?.message || 'Failed to resolve attached file data.');
            });
          return;
        }
        if (isReservedCustomSelector(dataDirectory, allConfiguredModels, matchedModelName)) {
          writeJsonError(res, 404, `Custom model '${matchedModelName}' is disabled or unavailable.`);
          return;
        }
        proxyToGoogle(
          req,
          res,
          Buffer.from(JSON.stringify({ ...geminiBody, contents: prepared.body.contents, tools: prepared.body.tools })),
          hasSubagentTool(geminiBody)
            ? {
                context: prepared.context,
                resolve: (selector) => resolveConfiguredSubagentModel(allConfiguredModels, selector)?.name,
              }
            : undefined,
        );
        return;
      } catch (e) {
        log.error('[Proxy] JSON parse error in request body:', e);
        writeJsonError(
          res,
          e instanceof SubagentRoutingError ? e.status : 400,
          e instanceof SubagentRoutingError ? e.message : 'Invalid JSON request body',
        );
        return;
      }
    }

    // 5. Fallback: transparent proxy to Google
    proxyToGoogle(req, res, fullBody);
  });
}

// ─── Server Start/Stop ────────────────────────────────────────────────────

export async function startProxy(options: ProxyStartOptions = {}): Promise<number> {
  if (stoppingProxy) await stoppingProxy;
  if (server?.listening && proxyPort) return proxyPort;
  if (startingProxy) return startingProxy;

  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)) {
    throw new Error('Proxy port must be an integer between 1 and 65535');
  }
  if (
    options.shutdownGraceMs !== undefined &&
    (!Number.isInteger(options.shutdownGraceMs) || options.shutdownGraceMs < 0 || options.shutdownGraceMs > 60000)
  ) {
    throw new Error('Proxy shutdown grace must be an integer between 0 and 60000 milliseconds');
  }
  serviceDataDirectory = options.dataDirectory ? path.resolve(options.dataDirectory) : undefined;
  languageServerRoutingEnabled = options.allowLanguageServerRouting !== false;
  aicodeMendelActive = false;
  shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  cloudCodeRouting = options.ideCloudCodeRouting ? new CloudCodeRouting() : undefined;
  const requiredPort = options.port ?? getRequiredProxyPort(require('electron').app.getAppPath());
  const newServer = http.createServer((req, res) => {
    if (!guardLoopbackRequest(req, res, currentLanguageServerPort())) return;
    // Already-connected clients can pipeline another request while the listener drains.
    // Do not start new upstream work after cancellation has begun.
    if (rejectDuringShutdown(res)) return;
    if (!options.handleManagement?.(req, res)) handleRequest(req, res);
  });
  server = newServer;
  startCleanupInterval();
  startingProxy = listenProxy(newServer, requiredPort ?? 50999, requiredPort === undefined)
    .then((port) => {
      proxyPort = port;
      try {
        syncCustomModelCatalogFromDisk?.(path.dirname(getCustomModelsPath()));
      } catch {
        // Best-effort startup catalog manifest sync.
      }
      log.info(`[Proxy] Server listening on http://127.0.0.1:${proxyPort}`);
      return proxyPort;
    })
    .catch((error) => {
      stopCleanupInterval();
      server = null;
      proxyPort = 0;
      log.error('[Proxy] Startup failed:', error);
      throw error;
    })
    .finally(() => {
      startingProxy = null;
    });
  return startingProxy;
}

export function stopProxy(): Promise<void> {
  if (stoppingProxy) return stoppingProxy;
  stoppingProxy = (async () => {
    // A shutdown requested during startup must also close the listener once ready.
    if (startingProxy) {
      try {
        await startingProxy;
      } catch {
        // A failed start already cleared its server and cleanup interval.
      }
    }
    stopCleanupInterval();
    stopCustomRequests();
    cloudCodeRouting?.clear();
    if (server) {
      const closingServer = server;
      await new Promise<void>((resolve) => {
        // Native upstream streams and incomplete HTTP bodies are not necessarily
        // canceled by stopCustomRequests. Never let them hold application quit open.
        const timer = setTimeout(() => {
          closingServer.closeAllConnections();
          stopUpstreams();
        }, shutdownGraceMs);
        timer.unref();
        closingServer.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      log.info('[Proxy] Server stopped');
    }
    // A disconnected downstream or buffered catalogue response may leave an
    // upstream alive even after the inbound listener has finished closing.
    stopUpstreams();
    // Final native responses may create routing markers while shutdown drains.
    subagentRouting.clear();
    aicodeMendelActive = false;
    server = null;
    proxyPort = 0;
  })().finally(() => {
    stoppingProxy = null;
  });
  return stoppingProxy;
}

export function getProxyPort(): number {
  return proxyPort;
}
