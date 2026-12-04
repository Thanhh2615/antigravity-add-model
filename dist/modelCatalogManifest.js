"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.CUSTOM_MODEL_CATALOG_SCHEMA_VERSION = exports.CUSTOM_MODEL_CATALOG_FILENAME = void 0;
exports.deriveBillingScope = deriveBillingScope;
exports.sanitizePricing = sanitizePricing;
exports.buildCustomModelCatalogEntries = buildCustomModelCatalogEntries;
exports.writeCustomModelCatalog = writeCustomModelCatalog;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const node_crypto_1 = require("node:crypto");
const providers_1 = require("./providers");
const modelCatalog_1 = require("./proxy/modelCatalog");
const modelIdentity_1 = require("./modelIdentity");
exports.CUSTOM_MODEL_CATALOG_FILENAME = 'custom_model_catalog.json';
exports.CUSTOM_MODEL_CATALOG_SCHEMA_VERSION = 1;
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
const MAX_PRICING_PER_MILLION = 1000000;
function isLoopbackApiUrl(apiUrl) {
    if (typeof apiUrl !== 'string' || !apiUrl.trim())
        return false;
    try {
        const parsed = new URL(apiUrl);
        const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
        return host === '127.0.0.1' || host === 'localhost' || host === '::1';
    }
    catch {
        return false;
    }
}
function deriveBillingScope(model) {
    const provider = String(model.provider || '').toLowerCase();
    const apiFormat = typeof model.apiFormat === 'string' ? model.apiFormat.toLowerCase() : '';
    const hasActiveGooglePool = Boolean(model.googlePool && typeof model.googlePool === 'object' && !Array.isArray(model.googlePool) && Object.keys(model.googlePool).length > 0);
    if (provider === 'google-cloudcode' || apiFormat === 'google-cloudcode' || hasActiveGooglePool) {
        return 'google-pool';
    }
    if (LOCAL_PROVIDERS.has(provider) || isLoopbackApiUrl(model.apiUrl)) {
        return 'local';
    }
    return 'byok';
}
function sanitizePricing(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return null;
    const inputObj = raw;
    const result = {};
    let hasNumericField = false;
    for (const field of ['input', 'output', 'cacheRead', 'cacheWrite']) {
        const value = inputObj[field];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_PRICING_PER_MILLION) {
            result[field] = value;
            hasNumericField = true;
        }
    }
    if (typeof inputObj.currency === 'string' && /^[A-Za-z]{3,10}$/.test(inputObj.currency.trim())) {
        result.currency = inputObj.currency.trim().toUpperCase();
    }
    else if (hasNumericField) {
        result.currency = 'USD';
    }
    return hasNumericField ? result : null;
}
function positiveInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}
/**
 * Strict allowlist serializer. Never spreads model records so credentials,
 * custom headers, URLs, prompts, and extraBody can never be emitted.
 */
function buildCustomModelCatalogEntries(models, identities) {
    const validModels = models.filter((model) => typeof model?.name === 'string' && model.name.length > 0);
    const byName = new Map((identities || []).map((identity) => [identity.name, identity]));
    const seen = new Set();
    const entries = [];
    for (const model of validModels) {
        if (seen.has(model.name))
            continue;
        seen.add(model.name);
        const identity = byName.get(model.name);
        const rawFormat = model.apiFormat === 'openai' || model.apiFormat === 'anthropic' || model.apiFormat === 'google'
            ? model.apiFormat
            : undefined;
        const externalModelName = typeof model.externalModelName === 'string' && model.externalModelName.trim()
            ? model.externalModelName.trim()
            : model.name.replace(/^models\//, '');
        const displayName = typeof model.displayName === 'string' && model.displayName.trim()
            ? model.displayName.trim()
            : externalModelName || model.name;
        const effort = typeof model.reasoningEffort === 'string' && ALLOWED_REASONING_EFFORTS.has(model.reasoningEffort)
            ? model.reasoningEffort
            : null;
        entries.push({
            name: model.name,
            catalogId: identity?.catalogId || (0, modelCatalog_1.catalogModelSlug)(model, validModels),
            placeholderId: typeof identity?.placeholderId === 'string' ? identity.placeholderId : null,
            placeholderValue: typeof identity?.placeholderValue === 'number' && Number.isSafeInteger(identity.placeholderValue)
                ? identity.placeholderValue
                : null,
            displayName,
            externalModelName,
            provider: String(model.provider || 'custom'),
            apiFormat: (0, providers_1.resolveApiFormat)(String(model.provider || 'custom'), rawFormat),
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
function readExistingCatalogModelsSignature(filename) {
    try {
        const raw = JSON.parse(fs.readFileSync(filename, 'utf8'));
        if (raw?.schemaVersion !== exports.CUSTOM_MODEL_CATALOG_SCHEMA_VERSION || !Array.isArray(raw.models))
            return null;
        return JSON.stringify(raw.models);
    }
    catch {
        return null;
    }
}
function writeCustomModelCatalog(dataDirectory, models, identities) {
    const resolvedDir = path.resolve(dataDirectory);
    const filename = path.join(resolvedDir, exports.CUSTOM_MODEL_CATALOG_FILENAME);
    const resolvedIdentities = identities ?? (0, modelIdentity_1.readModelIdentitiesSnapshot)(resolvedDir, models);
    const entries = buildCustomModelCatalogEntries(models, resolvedIdentities);
    const nextSignature = JSON.stringify(entries);
    if (readExistingCatalogModelsSignature(filename) === nextSignature) {
        return false;
    }
    const manifest = {
        schemaVersion: exports.CUSTOM_MODEL_CATALOG_SCHEMA_VERSION,
        updatedAt: new Date().toISOString(),
        models: entries,
    };
    fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
    const temporary = `${filename}.${(0, node_crypto_1.randomUUID)()}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(manifest, null, 2) + '\n', {
            encoding: 'utf8',
            mode: 0o600,
            flag: 'wx',
        });
        fs.renameSync(temporary, filename);
    }
    finally {
        if (fs.existsSync(temporary))
            fs.unlinkSync(temporary);
    }
    return true;
}
//# sourceMappingURL=modelCatalogManifest.js.map