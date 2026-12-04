import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { validateCustomModel } from '../schemaValidator';
import { createModelManager } from '../modelManagement';
import { createModelActions } from '../modelActions';
import { ModelStore, syncCustomModelCatalogFromDisk } from '../modelStore';
import {
  CUSTOM_MODEL_CATALOG_FILENAME,
  deriveBillingScope,
  writeCustomModelCatalog,
} from '../modelCatalogManifest';

vi.mock('electron-log', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const directories: string[] = [];
const servers: http.Server[] = [];

const codec = {
  encryptString: (value: string) => `enc:${Buffer.from(value).toString('base64')}`,
  decryptString: (value: string) =>
    value.startsWith('enc:') ? Buffer.from(value.slice(4), 'base64').toString() : value,
};

function makeDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-catalog-')));
  directories.push(dir);
  return dir;
}

async function serveJson(payload: unknown): Promise<string> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  for (const dir of directories.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const baseModel = {
  name: 'models/openrouter-sonnet',
  displayName: 'Claude Sonnet (OR)',
  provider: 'openrouter',
  apiUrl: 'https://openrouter.ai/api/v1/chat/completions',
  externalModelName: 'anthropic/claude-sonnet-4.5',
  apiKey: 'sk-super-secret-api-key-12345',
  customHeaders: { 'X-Secret-Header': 'header-secret-value-999' },
  contextWindow: 200000,
  maxOutputTokens: 16384,
  reasoningEffort: 'medium' as const,
};

describe('Layer 2: Pricing schema, OpenRouter discovery, and zero-secret catalog manifest', () => {
  describe('validateCustomModel pricing validation', () => {
    it('accepts valid finite non-negative pricing and rejects invalid shapes', () => {
      expect(
        validateCustomModel({
          ...baseModel,
          pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, currency: 'USD' },
        }).valid,
      ).toBe(true);
      expect(validateCustomModel({ ...baseModel, pricing: { input: 0, output: 0 } }).valid).toBe(true);
      expect(validateCustomModel({ ...baseModel, pricing: null }).valid).toBe(false);
      expect(validateCustomModel({ ...baseModel, pricing: [] }).valid).toBe(false);
      expect(validateCustomModel({ ...baseModel, pricing: { input: -1 } }).valid).toBe(false);
      expect(validateCustomModel({ ...baseModel, pricing: { output: Number.NaN } }).valid).toBe(false);
      expect(validateCustomModel({ ...baseModel, pricing: { cacheRead: Number.POSITIVE_INFINITY } }).valid).toBe(false);
      expect(validateCustomModel({ ...baseModel, pricing: { currency: '123' } }).valid).toBe(false);
    });
  });

  describe('OpenRouter pricing discovery', () => {
    it('parses per-token pricing strings into USD per 1M tokens and ignores negative sentinels', async () => {
      const apiUrl = await serveJson({
        data: [
          {
            id: 'anthropic/claude-sonnet-4.5',
            name: 'Claude Sonnet 4.5',
            context_length: 200000,
            top_provider: { max_completion_tokens: 16384 },
            pricing: {
              prompt: '0.000003',
              completion: '0.000015',
              input_cache_read: '0.0000003',
              input_cache_write: '0.00000375',
            },
          },
          {
            id: 'openrouter/auto',
            name: 'Auto Router',
            pricing: { prompt: '-1', completion: '-1' },
          },
        ],
      });
      const dir = makeDir();
      const manager = createModelManager(dir, codec, async () => {});
      const discovered = await manager.discoverModels({
        provider: 'openrouter',
        apiUrl: `${apiUrl}/v1/chat/completions`,
        apiKey: 'test-key',
      });
      expect(discovered.success).toBe(true);
      const sonnet = discovered.models.find((m) => m.id === 'anthropic/claude-sonnet-4.5');
      expect(sonnet?.pricing).toEqual({
        input: 3,
        output: 15,
        cacheRead: 0.3,
        cacheWrite: 3.75,
        currency: 'USD',
      });
      const autoModel = discovered.models.find((m) => m.id === 'openrouter/auto');
      expect(autoModel?.pricing).toBeUndefined();
    });
  });

  describe('deriveBillingScope', () => {
    it('classifies google-pool, local presets/loopback URLs, and byok accurately', () => {
      expect(deriveBillingScope({ provider: 'google-cloudcode', apiUrl: 'https://daily-cloudcode-pa.googleapis.com' })).toBe(
        'google-pool',
      );
      expect(
        deriveBillingScope({
          provider: 'google',
          apiUrl: 'https://daily-cloudcode-pa.googleapis.com',
          googlePool: { strategy: 'quota' },
        }),
      ).toBe('google-pool');
      expect(deriveBillingScope({ provider: 'ollama', apiUrl: 'http://192.168.1.50:11434/v1/chat/completions' })).toBe(
        'local',
      );
      expect(deriveBillingScope({ provider: 'lmstudio', apiUrl: 'http://localhost:1234/v1/chat/completions' })).toBe(
        'local',
      );
      expect(deriveBillingScope({ provider: 'custom', apiUrl: 'http://127.0.0.1:8080/v1/chat/completions' })).toBe(
        'local',
      );
      expect(deriveBillingScope({ provider: 'custom', apiUrl: 'http://[::1]:8000/v1/chat/completions' })).toBe('local');
      expect(deriveBillingScope({ provider: 'openrouter', apiUrl: 'https://openrouter.ai/api/v1/chat/completions' })).toBe(
        'byok',
      );
      expect(deriveBillingScope({ provider: 'anthropic', apiUrl: 'https://api.anthropic.com/v1/messages' })).toBe('byok');
    });
  });

  describe('atomic zero-secret custom_model_catalog.json lifecycle', () => {
    it('writes exact schemaVersion 1 allowlist and never leaks secrets across save, effort update, delete, and list', () => {
      const dir = makeDir();
      const manager = createModelManager(dir, codec, async () => {});
      const actions = createModelActions(manager);
      const catalogPath = path.join(dir, CUSTOM_MODEL_CATALOG_FILENAME);

      manager.saveModel({
        ...baseModel,
        pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, currency: 'USD' },
        systemPrompt: 'TOP-SECRET-SYSTEM-PROMPT',
        extraBody: { secretToken: 'extra-body-secret' },
      });

      expect(fs.existsSync(catalogPath)).toBe(true);
      const rawText = fs.readFileSync(catalogPath, 'utf8');
      for (const secret of [
        'sk-super-secret-api-key-12345',
        'header-secret-value-999',
        'X-Secret-Header',
        'TOP-SECRET-SYSTEM-PROMPT',
        'extra-body-secret',
        'openrouter.ai',
        'apiKey',
        'customHeaders',
        'googleAccounts',
      ]) {
        expect(rawText).not.toContain(secret);
      }

      const parsed = JSON.parse(rawText) as { schemaVersion: number; updatedAt: string; models: Record<string, unknown>[] };
      expect(parsed.schemaVersion).toBe(1);
      expect(Number.isNaN(Date.parse(parsed.updatedAt))).toBe(false);
      expect(parsed.models).toHaveLength(1);
      expect(Object.keys(parsed.models[0]).sort()).toEqual([
        'apiFormat',
        'billingScope',
        'catalogId',
        'contextWindow',
        'displayName',
        'enabled',
        'externalModelName',
        'maxOutputTokens',
        'name',
        'placeholderId',
        'placeholderValue',
        'pricing',
        'provider',
        'reasoningEffort',
      ]);
      expect(parsed.models[0]).toMatchObject({
        name: 'models/openrouter-sonnet',
        displayName: 'Claude Sonnet (OR)',
        externalModelName: 'anthropic/claude-sonnet-4.5',
        provider: 'openrouter',
        apiFormat: 'openai',
        enabled: true,
        contextWindow: 200000,
        maxOutputTokens: 16384,
        reasoningEffort: 'medium',
        billingScope: 'byok',
        pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, currency: 'USD' },
      });
      expect(typeof parsed.models[0].placeholderId).toBe('string');
      expect(typeof parsed.models[0].placeholderValue).toBe('number');

      // Effort change updates manifest immediately
      actions['storage:set-model-reasoning-effort'](
        {
          name: baseModel.name,
          provider: baseModel.provider,
          apiUrl: baseModel.apiUrl,
          externalModelName: baseModel.externalModelName,
        },
        'high',
      );
      const afterEffort = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
      expect(afterEffort.models[0].reasoningEffort).toBe('high');

      // Delete updates manifest to empty models array
      actions['storage:delete-custom-model'](baseModel.name);
      const afterDelete = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
      expect(afterDelete.models).toEqual([]);
    });

    it('skips redundant disk writes when catalog entries are unchanged', () => {
      const dir = makeDir();
      const store = new ModelStore(path.join(dir, 'custom_models.json'), codec);
      store.save(baseModel);
      const catalogPath = path.join(dir, CUSTOM_MODEL_CATALOG_FILENAME);
      const firstRaw = fs.readFileSync(catalogPath, 'utf8');

      const models = store.read();
      expect(writeCustomModelCatalog(dir, models)).toBe(false);
      expect(fs.readFileSync(catalogPath, 'utf8')).toBe(firstRaw);
    });

    it('syncs custom_model_catalog.json on startup without creating custom_model_identities.json prematurely', () => {
      const dir = makeDir();
      // Empty dataDirectory must remain untouched
      expect(syncCustomModelCatalogFromDisk(dir)).toBe(false);
      expect(fs.readdirSync(dir)).toEqual([]);

      fs.writeFileSync(
        path.join(dir, 'custom_models.json'),
        JSON.stringify({
          models: [
            {
              name: 'models/local-llama',
              displayName: 'Llama 3.3 Local',
              provider: 'ollama',
              apiUrl: 'http://127.0.0.1:11434/v1/chat/completions',
              externalModelName: 'llama3.3',
              contextWindow: 131072,
            },
          ],
        }),
      );
      expect(syncCustomModelCatalogFromDisk(dir)).toBe(true);
      const catalogPath = path.join(dir, CUSTOM_MODEL_CATALOG_FILENAME);
      expect(fs.existsSync(catalogPath)).toBe(true);
      expect(fs.existsSync(path.join(dir, 'custom_model_identities.json'))).toBe(false);
      const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.models[0]).toMatchObject({
        name: 'models/local-llama',
        displayName: 'Llama 3.3 Local',
        billingScope: 'local',
        contextWindow: 131072,
      });
    });
  });
});
