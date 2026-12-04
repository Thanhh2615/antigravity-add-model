import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveApiFormat, type ApiFormat } from './providers';
import { catalogModelSlug } from './proxy/modelCatalog';
import { readModelIdentitiesSnapshot, type ModelIdentity } from './modelIdentity';

export const CUSTOM_MODEL_CATALOG_FILENAME = 'custom_model_catalog.json';
export const CUSTOM_MODEL_CATALOG_SCHEMA_VERSION = 1 as const;

export type BillingScope = 'google-pool' | 'local' | 'byok';

export interface CustomModelPricing {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  currency?: string;
}

export interface CustomModelCatalogEntry {
  name: string;
  catalogId: string;
  placeholderId: string | null;
  placeholderValue: number | null;
  displayName: string;
  externalModelName: string;
  provider: string;
  apiFormat: ApiFormat;
  enabled: boolean;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  reasoningEffort: string | null;
  billingScope: BillingScope;
  pricing: CustomModelPricing | null;
}

export interface CustomModelCatalogManifest {
  schemaVersion: typeof CUSTOM_MODEL_CATALOG_SCHEMA_VERSION;
  updatedAt: string;
  models: CustomModelCatalogEntry[];
}

export interface CatalogSourceModel {
  name: string;
  displayName?: string;
  externalModelName?: string;
  provider: string;
  apiFormat?: ApiFormat | string;
  apiUrl?: string;
  enabled?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoningEffort?: string;
  googlePool?: unknown;
  googleAccounts?: unknown;
  pricing?: unknown;
}

const LOCAL_PROVIDERS = new Set([
  'ollama',
  'lmstudio',
  'llamacpp',
  'vllm',
  'localai',
  'tabby',
  'tabbyapi',
  'textgen',
  'aphrodite',
]);

const ALLOWED_REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const MAX_PRICING_PER_MILLION = 1_000_000;

function isLoopbackApiUrl(apiUrl: string | undefined): boolean {
  if (typeof apiUrl !== 'string' || !apiUrl.trim()) return false;
  try {
    const parsed = new URL(apiUrl);
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

export function deriveBillingScope(model: Pick<CatalogSourceModel, 'provider' | 'apiFormat' | 'apiUrl' | 'googlePool'>): BillingScope {
  const provider = String(model.provider || '').toLowerCase();
  const apiFormat = typeof model.apiFormat === 'string' ? model.apiFormat.toLowerCase() : '';
  const hasActiveGooglePool =
    Boolean(model.googlePool && typeof model.googlePool === 'object' && !Array.isArray(model.googlePool) && Object.keys(model.googlePool as Record<string, unknown>).length > 0);
  if (provider === 'google-cloudcode' || apiFormat === 'google-cloudcode' || hasActiveGooglePool) {
    return 'google-pool';
  }
  if (LOCAL_PROVIDERS.has(provider) || isLoopbackApiUrl(model.apiUrl)) {
    return 'local';
  }
  return 'byok';
}

export function sanitizePricing(raw: unknown): CustomModelPricing | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const inputObj = raw as Record<string, unknown>;
  const result: CustomModelPricing = {};
  let hasNumericField = false;
  for (const field of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    const value = inputObj[field];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_PRICING_PER_MILLION) {
      result[field] = value;
      hasNumericField = true;
    }
  }
  if (typeof inputObj.currency === 'string' && /^[A-Za-z]{3,10}$/.test(inputObj.currency.trim())) {
    result.currency = inputObj.currency.trim().toUpperCase();
  } else if (hasNumericField) {
    result.currency = 'USD';
  }
  return hasNumericField ? result : null;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Strict allowlist serializer. Never spreads model records so credentials,
 * custom headers, URLs, prompts, and extraBody can never be emitted.
 */
export function buildCustomModelCatalogEntries(
  models: CatalogSourceModel[],
  identities?: ModelIdentity[],
): CustomModelCatalogEntry[] {
  const validModels = models.filter((model) => typeof model?.name === 'string' && model.name.length > 0);
  const byName = new Map((identities || []).map((identity) => [identity.name, identity]));
  const seen = new Set<string>();
  const entries: CustomModelCatalogEntry[] = [];
  for (const model of validModels) {
    if (seen.has(model.name)) continue;
    seen.add(model.name);
    const identity = byName.get(model.name);
    const rawFormat =
      model.apiFormat === 'openai' || model.apiFormat === 'anthropic' || model.apiFormat === 'google'
        ? model.apiFormat
        : undefined;
    const externalModelName =
      typeof model.externalModelName === 'string' && model.externalModelName.trim()
        ? model.externalModelName.trim()
        : model.name.replace(/^models\//, '');
    const displayName =
      typeof model.displayName === 'string' && model.displayName.trim()
        ? model.displayName.trim()
        : externalModelName || model.name;
    const effort =
      typeof model.reasoningEffort === 'string' && ALLOWED_REASONING_EFFORTS.has(model.reasoningEffort)
        ? model.reasoningEffort
        : null;
    entries.push({
      name: model.name,
      catalogId: identity?.catalogId || catalogModelSlug(model, validModels),
      placeholderId: typeof identity?.placeholderId === 'string' ? identity.placeholderId : null,
      placeholderValue:
        typeof identity?.placeholderValue === 'number' && Number.isSafeInteger(identity.placeholderValue)
          ? identity.placeholderValue
          : null,
      displayName,
      externalModelName,
      provider: String(model.provider || 'custom'),
      apiFormat: resolveApiFormat(String(model.provider || 'custom'), rawFormat),
      enabled: model.enabled !== false,
      contextWindow: positiveInteger(model.contextWindow),
      maxOutputTokens: positiveInteger(model.maxOutputTokens),
      reasoningEffort: effort,
      billingScope: deriveBillingScope(model),
      pricing: sanitizePricing(model.pricing),
    });
  }
  return entries;
}

function readExistingCatalogModelsSignature(filename: string): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filename, 'utf8')) as { schemaVersion?: unknown; models?: unknown };
    if (raw?.schemaVersion !== CUSTOM_MODEL_CATALOG_SCHEMA_VERSION || !Array.isArray(raw.models)) return null;
    return JSON.stringify(raw.models);
  } catch {
    return null;
  }
}

export function writeCustomModelCatalog(
  dataDirectory: string,
  models: CatalogSourceModel[],
  identities?: ModelIdentity[],
): boolean {
  const resolvedDir = path.resolve(dataDirectory);
  const filename = path.join(resolvedDir, CUSTOM_MODEL_CATALOG_FILENAME);
  const resolvedIdentities = identities ?? readModelIdentitiesSnapshot(resolvedDir, models);
  const entries = buildCustomModelCatalogEntries(models, resolvedIdentities);
  const nextSignature = JSON.stringify(entries);
  if (readExistingCatalogModelsSignature(filename) === nextSignature) {
    return false;
  }
  const manifest: CustomModelCatalogManifest = {
    schemaVersion: CUSTOM_MODEL_CATALOG_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    models: entries,
  };
  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(manifest, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(temporary, filename);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return true;
}
