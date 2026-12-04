/** Backward-compatible model storage shared by the addon and proxy. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateCustomModel } from './schemaValidator';
import { resolveApiFormat, type ApiFormat } from './providers';
import { allocateModelIdentities, readModelIdentitiesSnapshot } from './modelIdentity';
import {
  writeCustomModelCatalog,
  type CatalogSourceModel,
} from './modelCatalogManifest';

export { writeCustomModelCatalog };

/**
 * Startup sync helper: writes custom_model_catalog.json if custom_models.json exists,
 * using a read-only identity snapshot so custom_model_identities.json is never created prematurely.
 */
export function syncCustomModelCatalogFromDisk(dataDirectory: string): boolean {
  const resolvedDir = path.resolve(dataDirectory);
  const modelsPath = path.join(resolvedDir, 'custom_models.json');
  if (!fs.existsSync(modelsPath)) return false;
  const models = readModelConfig(modelsPath);
  const identities = readModelIdentitiesSnapshot(resolvedDir, models);
  return writeCustomModelCatalog(resolvedDir, models as CatalogSourceModel[], identities);
}

export interface ReasoningEffortTarget {
  name: string;
  provider?: string;
  apiUrl?: string;
  externalModelName?: string;
  apiFormat?: string;
}

export interface ModelEntry {
  name: string;
  provider: string;
  apiUrl: string;
  apiKey?: string;
  externalModelName: string;
  displayName?: string;
  description?: string;
  enabled?: boolean;
  nativeRoles?: ('orchestrator' | 'executor')[];
  encrypted?: boolean;
  [key: string]: unknown;
}

export interface SecretCodec {
  encryptString(value: string): string;
  decryptString(value: string): string;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
  return value as Record<string, unknown>;
}

/** Accept flat legacy files and provider-group exports without losing model overrides. */
export function normalizeModelConfig(payload: unknown): ModelEntry[] {
  let value = payload;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.length > 4 * 1024 * 1024) throw new Error('Model import exceeds 4 MB');
    try {
      value = JSON.parse(text);
    } catch {
      value = JSON.parse(Buffer.from(text, 'base64').toString('utf8'));
    }
  }
  let entries: unknown[];
  if (Array.isArray(value)) entries = value;
  else {
    const root = object(value);
    if (Array.isArray(root.models)) entries = root.models;
    else if (Array.isArray(root.providers)) {
      entries = root.providers.flatMap((entry) => {
        const provider = object(entry);
        if (!Array.isArray(provider.models)) throw new Error('Provider models must be an array');
        return provider.models.map((item) => {
          const model = typeof item === 'string' ? { id: item } : object(item);
          const external = String(model.externalModelName || model.id || model.name || '');
          const { models: _models, id: _id, name: _name, ...defaults } = provider;
          return {
            ...defaults,
            ...model,
            name: model.name || `models/${String(provider.id || provider.provider || 'custom')}-${external}`,
            provider: model.provider || provider.provider || 'custom',
            externalModelName: external,
            enabled: provider.enabled !== false && model.enabled !== false,
          };
        });
      });
    } else throw new Error('Configuration must contain a models or providers array');
  }
  if (entries.length > 5000) throw new Error('Too many models (maximum 5000)');
  return entries.map((entry) => {
    const model = { ...object(entry) };
    if (model.extraHeaders && !model.customHeaders) model.customHeaders = model.extraHeaders;
    if (model.useRawBaseUrl !== undefined && model.rawUrl === undefined) model.rawUrl = model.useRawBaseUrl;
    if (model.supportsImages !== undefined && model.supportsVision === undefined)
      model.supportsVision = model.supportsImages;
    if (typeof model.fallbackModel === 'string') {
      const fallback = model.fallbackModel.trim();
      if (fallback && !model.fallbackModels) model.fallbackModels = [fallback];
    }
    delete model.fallbackModel;
    delete model.extraHeaders;
    delete model.useRawBaseUrl;
    delete model.supportsImages;
    model.externalModelName ||= typeof model.name === 'string' ? model.name.replace(/^models\//, '') : '';
    return model as unknown as ModelEntry;
  });
}

export function readModelConfig(filename: string): ModelEntry[] {
  try {
    return normalizeModelConfig(JSON.parse(fs.readFileSync(filename, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function writeJsonAtomic(filename: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, filename);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

export function isMaskedSecret(value: unknown): boolean {
  return typeof value === 'string' && (value === '********' || /^\*{3,}$/.test(value));
}

export function decodeSecret(value: string | undefined, codec: SecretCodec): string {
  if (!value || value === 'none') return '';
  const decoded = codec.decryptString(value);
  if (!decoded || decoded.startsWith('DECRYPTION_FAILED'))
    throw new Error('Saved key cannot be decrypted on this machine. Enter it again.');
  return decoded;
}

export function redactModel(model: ModelEntry): ModelEntry {
  const result = { ...model };
  result.apiKey = model.apiKey && model.apiKey !== 'none' ? '********' : '';
  if (model.customHeaders && typeof model.customHeaders === 'object') {
    result.customHeaders = Object.fromEntries(Object.keys(model.customHeaders).map((key) => [key, '********']));
  }
  if (Array.isArray(model.googleAccounts)) {
    result.googleAccounts = model.googleAccounts.map((account) => {
      const masked = { ...account };
      for (const field of ['accessToken', 'refreshToken', 'clientSecret'])
        if (masked[field]) masked[field] = '********';
      return masked;
    });
  }
  return result;
}

/** All writes are atomic read/modify/write operations serialized per store path. */
export class ModelStore {
  private static readonly activeWrites = new Set<string>();
  private static readonly writeQueues = new Map<string, Promise<void>>();

  constructor(
    readonly filename: string,
    readonly codec: SecretCodec,
    readonly pendingAccount?: (id: string) => Record<string, unknown> | undefined,
  ) {}

  private lockKey(): string {
    return path.resolve(this.filename);
  }

  private withWriteLock<T>(operation: () => T): T {
    const key = this.lockKey();
    if (ModelStore.activeWrites.has(key)) {
      throw new Error('Concurrent model store write is already in progress');
    }
    ModelStore.activeWrites.add(key);
    try {
      return operation();
    } finally {
      ModelStore.activeWrites.delete(key);
    }
  }

  runSerialized<T>(task: () => Promise<T> | T): Promise<T> {
    const key = this.lockKey();
    const previous = ModelStore.writeQueues.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => task());
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    ModelStore.writeQueues.set(key, tail);
    void tail.finally(() => {
      if (ModelStore.writeQueues.get(key) === tail) {
        ModelStore.writeQueues.delete(key);
      }
    });
    return run;
  }

  read(): ModelEntry[] {
    return readModelConfig(this.filename);
  }
  list(): ModelEntry[] {
    return this.read().map(redactModel);
  }

  private prepare(input: ModelEntry, existing?: ModelEntry): ModelEntry {
    const model = { ...input };
    delete model.originalName;
    delete model.copyFrom;
    // Management response metadata is allocated locally, never imported or
    // accepted from an editor payload as an authoritative native identity.
    delete model.nativeCatalogId;
    delete model.nativeModelId;
    delete model.nativePickerAvailable;
    delete model.nativePickerError;
    delete model.nativeContextWindow;
    delete model.nativeMaxOutputTokens;
    delete model.nativeModelExperiments;
    if (!model.name?.startsWith('models/')) model.name = `models/${model.name || ''}`;
    if (model.name === 'models/') throw new Error('Model name is required');
    const valid = validateCustomModel(model);
    if (!valid.valid) throw new Error(valid.error);
    if (Array.isArray(model.nativeRoles) && model.nativeRoles.length === 0) delete model.nativeRoles;
    let originChanged = false;
    if (existing) {
      try {
        originChanged = new URL(model.apiUrl).origin !== new URL(existing.apiUrl).origin;
      } catch {
        originChanged = true;
      }
    }
    if (existing && (model.provider !== existing.provider || originChanged)) {
      if (
        (existing.apiKey && existing.apiKey !== 'none' && (!model.apiKey || isMaskedSecret(model.apiKey))) ||
        Object.values(model.customHeaders || {}).some(isMaskedSecret)
      ) {
        throw new Error('Enter fresh credentials when changing the provider or server address');
      }
    }
    if (isMaskedSecret(model.apiKey) || model.apiKey === undefined) {
      if (isMaskedSecret(model.apiKey) && !existing?.apiKey) throw new Error('Enter a key for this new model');
      model.apiKey = existing?.apiKey || '';
      model.encrypted = existing?.encrypted || false;
      if (model.apiKey && !model.encrypted) {
        model.apiKey = this.codec.encryptString(decodeSecret(model.apiKey, this.codec));
        model.encrypted = true;
      }
    } else {
      if (/^(enc:|local-gcm:)/.test(model.apiKey || ''))
        throw new Error('Machine-encrypted keys cannot be imported. Enter a fresh key.');
      const plain = decodeSecret(model.apiKey, this.codec);
      model.apiKey = plain ? this.codec.encryptString(plain) : '';
      model.encrypted = !!plain;
    }
    if (model.customHeaders && typeof model.customHeaders === 'object') {
      const old = (existing?.customHeaders || {}) as Record<string, string>;
      model.customHeaders = Object.fromEntries(
        Object.entries(model.customHeaders).map(([key, value]) => {
          if (isMaskedSecret(value)) {
            if (!old[key]) throw new Error(`Enter a value for header ${key}`);
            return [key, existing?.encryptedHeaders ? old[key] : this.codec.encryptString(old[key])];
          }
          return [key, this.codec.encryptString(String(value))];
        }),
      );
      model.encryptedHeaders = true;
    }
    if (Array.isArray(model.googleAccounts)) {
      const previous = Array.isArray(existing?.googleAccounts) ? existing.googleAccounts : [];
      const ids = new Set<string>();
      model.googleAccounts = model.googleAccounts.map((input) => {
        const account = { ...object(input) };
        if (typeof account.id !== 'string' || !account.id) throw new Error('Google account id is required');
        if (ids.has(account.id)) throw new Error('Duplicate Google account id');
        ids.add(account.id);
        const stored = previous.find((item) => item.id === account.id);
        const pending = this.pendingAccount?.(account.id);
        const source = stored || pending;
        for (const field of ['accessToken', 'refreshToken', 'clientSecret']) {
          const value = account[field];
          if (isMaskedSecret(value) || value === undefined) {
            if (isMaskedSecret(value) && !source?.[field])
              throw new Error('Account credentials expired or unavailable; sign in or import them again');
            if (source?.[field])
              account[field] =
                stored && existing?.encryptedGoogleAccounts
                  ? source[field]
                  : this.codec.encryptString(String(source[field]));
            else delete account[field];
          } else if (value) {
            if (typeof value !== 'string' || /^(enc:|local-gcm:)/.test(value))
              throw new Error('Enter fresh account credentials instead of a machine-encrypted token');
            account[field] = this.codec.encryptString(value);
          }
        }
        return account;
      });
      model.encryptedGoogleAccounts = true;
    }
    return model;
  }

  private syncCatalog(models: ModelEntry[]): void {
    const dir = path.dirname(this.filename);
    const unique: ModelEntry[] = [];
    const seen = new Set<string>();
    for (const model of models) {
      if (typeof model?.name === 'string' && model.name && !seen.has(model.name)) {
        seen.add(model.name);
        unique.push(model);
      }
    }
    try {
      let identities;
      try {
        identities = allocateModelIdentities(dir, unique);
      } catch {
        identities = readModelIdentitiesSnapshot(dir, unique);
      }
      writeCustomModelCatalog(dir, unique as CatalogSourceModel[], identities);
    } catch {
      // Manifest sync is best-effort and must never fail model persistence.
    }
  }

  save(input: ModelEntry & { originalName?: string; copyFrom?: string }): void {
    this.withWriteLock(() => {
      const models = this.read();
      const target = input.name?.startsWith('models/') ? input.name : `models/${input.name}`;
      const sourceName = input.originalName || input.copyFrom || target;
      const existing = models.find((model) => model.name === sourceName);
      if ((input.originalName || input.copyFrom) && !existing) throw new Error('Original model no longer exists');
      if ((input.originalName || input.copyFrom) && sourceName !== target && models.some((m) => m.name === target)) {
        throw new Error('A model with that name already exists');
      }
      const prepared = this.prepare({ ...input, name: target }, existing);
      const replaceName = input.copyFrom ? target : sourceName;
      const index = models.findIndex((model) => model.name === replaceName);
      if (index < 0) models.push(prepared);
      else models[index] = prepared;
      if (input.originalName && sourceName !== target) {
        for (const model of models) {
          if (Array.isArray(model.fallbackModels))
            model.fallbackModels = model.fallbackModels.map((name) => (name === sourceName ? target : name));
        }
      }
      writeJsonAtomic(this.filename, { models });
      this.syncCatalog(models);
    });
  }

  delete(name: string): void {
    this.withWriteLock(() => {
      const models = this.read().filter((model) => model.name !== name);
      for (const model of models) {
        if (Array.isArray(model.fallbackModels))
          model.fallbackModels = model.fallbackModels.filter((item) => item !== name);
      }
      writeJsonAtomic(this.filename, { models });
      this.syncCatalog(models);
    });
  }

  setReasoningEffort(target: ReasoningEffortTarget, effort: string | undefined): void {
    if (!target || typeof target.name !== 'string') throw new Error('Invalid model target');
    this.withWriteLock(() => {
      const models = this.read();
      const index = models.findIndex((model) => model.name === target.name);
      const model = models[index];
      const format = model ? resolveApiFormat(model.provider, model.apiFormat as ApiFormat | undefined) : undefined;
      const supportedFormat = format === 'openai' || format === 'anthropic' || format === 'google';
      if (
        !model ||
        model.enabled === false ||
        model.supportsThinking === false ||
        model.provider !== target.provider ||
        model.apiUrl !== target.apiUrl ||
        model.externalModelName !== target.externalModelName ||
        (model.apiFormat ?? undefined) !== (target.apiFormat ?? undefined) ||
        !supportedFormat
      ) {
        throw new Error('The selected model changed or is unavailable');
      }
      const updated: ModelEntry = { ...model };
      if (effort === undefined) delete updated.reasoningEffort;
      else updated.reasoningEffort = effort;
      const result = validateCustomModel(updated);
      if (!result.valid) throw new Error(result.error);
      models[index] = updated;
      writeJsonAtomic(this.filename, { models });
      this.syncCatalog(models);
    });
  }

  import(payload: unknown): number {
    return this.withWriteLock(() => {
      const incoming = normalizeModelConfig(payload);
      const models = this.read();
      const seen = new Set<string>();
      for (const item of incoming) {
        const name = item.name?.startsWith('models/') ? item.name : `models/${item.name || ''}`;
        if (seen.has(name)) throw new Error(`Duplicate model in import: ${name}`);
        seen.add(name);
        const index = models.findIndex((m) => m.name === name);
        const prepared = this.prepare({ ...item, name }, models[index]);
        if (index < 0) models.push(prepared);
        else models[index] = prepared;
      }
      writeJsonAtomic(this.filename, { models });
      this.syncCatalog(models);
      return incoming.length;
    });
  }

  export(): { version: number; models: ModelEntry[] } {
    return {
      version: 1,
      models: this.read().map((entry) => {
        const model = { ...entry };
        delete model.apiKey;
        delete model.encrypted;
        // Headers may contain arbitrary credentials; require re-entry after export.
        delete model.customHeaders;
        delete model.extraHeaders;
        delete model.encryptedHeaders;
        delete model.encryptedGoogleAccounts;
        if (Array.isArray(model.googleAccounts))
          model.googleAccounts = model.googleAccounts.map((account) => {
            const redacted = { ...account };
            for (const field of ['accessToken', 'refreshToken', 'clientSecret']) delete redacted[field];
            return redacted;
          });
        return model;
      }),
    };
  }
}
