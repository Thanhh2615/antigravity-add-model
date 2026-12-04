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
exports.NATIVE_MODEL_CAPACITY = void 0;
exports.getIdentityMemoStats = getIdentityMemoStats;
exports.readModelIdentitiesSnapshot = readModelIdentitiesSnapshot;
exports.legacyPlaceholderId = legacyPlaceholderId;
exports.placeholderIndex = placeholderIndex;
exports.isOwnedCustomPlaceholder = isOwnedCustomPlaceholder;
exports.allocateModelIdentities = allocateModelIdentities;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const node_crypto_1 = require("node:crypto");
const modelCatalog_1 = require("./proxy/modelCatalog");
/** Verified against the Antigravity IDE 2.5.5 Model enum: M0..M650 = 1000..1650. */
exports.NATIVE_MODEL_CAPACITY = 651;
const IDENTITY_MEMO_MAX = 64;
const identityMemo = new Map();
const identityMemoStats = { hits: 0, misses: 0 };
function getIdentityMemoStats() {
    return { ...identityMemoStats };
}
function buildModelsSignature(models) {
    return JSON.stringify(models.map((model) => [model.name, model.displayName ?? '', model.externalModelName ?? '']));
}
function readFileStamp(filename) {
    try {
        const stat = fs.statSync(filename);
        return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
    }
    catch {
        return undefined;
    }
}
function setIdentityMemo(dirKey, entry) {
    if (identityMemo.has(dirKey))
        identityMemo.delete(dirKey);
    identityMemo.set(dirKey, entry);
    if (identityMemo.size > IDENTITY_MEMO_MAX) {
        const oldest = identityMemo.keys().next().value;
        if (oldest !== undefined)
            identityMemo.delete(oldest);
    }
}
/**
 * Read persisted native identities without acquiring locks or writing files.
 * Returns catalogId-only entries when custom_model_identities.json does not exist or cannot be read.
 */
function readModelIdentitiesSnapshot(dataDirectory, models) {
    const filename = path.join(path.resolve(dataDirectory), 'custom_model_identities.json');
    let assignments = {};
    try {
        if (fs.existsSync(filename)) {
            assignments = loadState(filename).assignments;
        }
    }
    catch {
        assignments = {};
    }
    return models.map((model) => {
        const index = assignments[model.name];
        return {
            name: model.name,
            catalogId: (0, modelCatalog_1.catalogModelSlug)(model, models),
            ...(index === undefined ? {} : { placeholderId: `MODEL_PLACEHOLDER_M${index}`, placeholderValue: index + 1000 }),
        };
    });
}
function hash(value) {
    let result = 5381;
    for (let i = 0; i < value.length; i++)
        result = ((result << 5) + result + value.charCodeAt(i)) | 0;
    return Math.abs(result);
}
function legacyPlaceholderId(model) {
    return `MODEL_PLACEHOLDER_M${400 + (hash((model.displayName || model.name || 'custom-model').toLowerCase()) % 200)}`;
}
function placeholderIndex(value) {
    const index = typeof value === 'number'
        ? value - 1000
        : typeof value === 'string' && /^MODEL_PLACEHOLDER_M\d+$/.test(value)
            ? Number(value.slice('MODEL_PLACEHOLDER_M'.length))
            : undefined;
    return Number.isInteger(index) && index >= 0 && index < exports.NATIVE_MODEL_CAPACITY ? index : undefined;
}
function upstreamPlaceholders(upstream) {
    if (!upstream || typeof upstream !== 'object')
        return [];
    const result = new Set();
    for (const key of ['models', 'availableModels', 'available_models']) {
        const collection = upstream[key];
        if (!collection || typeof collection !== 'object')
            continue;
        for (const entry of Object.values(collection)) {
            if (!entry || typeof entry !== 'object')
                continue;
            const index = placeholderIndex(entry.model);
            if (index !== undefined)
                result.add(index);
        }
    }
    return [...result];
}
function loadState(filename) {
    try {
        const raw = JSON.parse(fs.readFileSync(filename, 'utf8'));
        if (raw?.version !== 1 ||
            !raw.assignments ||
            typeof raw.assignments !== 'object' ||
            Array.isArray(raw.assignments) ||
            !Array.isArray(raw.reserved))
            throw new Error('Invalid native model identity metadata');
        const entries = Object.entries(raw.assignments);
        const valid = (value) => Number.isInteger(value) && Number(value) >= 0 && Number(value) < exports.NATIVE_MODEL_CAPACITY;
        if (entries.some(([name, value]) => !name || !valid(value)) || raw.reserved.some((value) => !valid(value)))
            throw new Error('Invalid native model identity allocation');
        if (new Set(entries.map(([, value]) => value)).size !== entries.length)
            throw new Error('Duplicate native model identity allocation');
        return {
            version: 1,
            assignments: Object.fromEntries(entries),
            reserved: [...new Set(raw.reserved)],
        };
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return { version: 1, assignments: {}, reserved: [] };
        throw error;
    }
}
function pauseSync(ms) {
    try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
    catch {
        const until = Date.now() + ms;
        while (Date.now() < until) {
            /* Fallback busy wait if SharedArrayBuffer is unavailable. */
        }
    }
}
const TRANSIENT_UNLINK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
function releaseLockfile(lockfile, owner, wroteOwner) {
    const retryDelaysMs = [10, 25, 50, 100];
    for (let attempt = 0;; attempt++) {
        try {
            if (wroteOwner && fs.readFileSync(lockfile, 'utf8') !== owner)
                return;
            fs.unlinkSync(lockfile);
            return;
        }
        catch (error) {
            const code = error.code;
            if (code === 'ENOENT')
                return;
            if (!TRANSIENT_UNLINK_CODES.has(code || '') || attempt >= retryDelaysMs.length)
                return;
            pauseSync(retryDelaysMs[attempt]);
        }
    }
}
function inspectStoppedLockPid(lockfile) {
    try {
        const { pid } = JSON.parse(fs.readFileSync(lockfile, 'utf8'));
        if (Number.isInteger(pid) && pid > 0) {
            try {
                process.kill(pid, 0);
            }
            catch (failure) {
                if (failure.code === 'ESRCH')
                    return pid;
            }
        }
    }
    catch {
        /* A live owner may not have written its PID yet; never steal its lock. */
    }
    return undefined;
}
/** Check whether a raw placeholder selector was allocated to a custom model (even if disabled/removed). */
function isOwnedCustomPlaceholder(dataDirectory, selector) {
    const normalized = typeof selector === 'string' && selector.startsWith('models/') ? selector.slice('models/'.length) : selector;
    const index = placeholderIndex(normalized);
    if (index === undefined) {
        return typeof normalized === 'string' && /^MODEL_PLACEHOLDER_M\d+$/.test(normalized);
    }
    try {
        const state = loadState(path.join(dataDirectory, 'custom_model_identities.json'));
        const reserved = new Set(state.reserved);
        if (reserved.has(index))
            return false;
        return Object.values(state.assignments).includes(index);
    }
    catch {
        // Fail closed when custom identity metadata exists but is corrupt/unreadable.
        return true;
    }
}
/**
 * Persist enum ownership independently of model ordering, display labels and secrets.
 * Removed models retain their assignment so cached IDE selections never select a different model.
 * Native enum reservations survive offline catalog fallback; a newly observed native owner wins.
 */
function allocateModelIdentities(dataDirectory, models, upstream) {
    const resolvedDir = path.resolve(dataDirectory);
    const lockfile = path.join(resolvedDir, 'custom_model_identities.lock');
    const filename = path.join(resolvedDir, 'custom_model_identities.json');
    const modelsSignature = buildModelsSignature(models);
    if (upstream === undefined && !fs.existsSync(lockfile)) {
        const stamp = readFileStamp(filename);
        const cached = stamp ? identityMemo.get(resolvedDir) : undefined;
        if (cached && cached.fileStamp === stamp && cached.modelsSignature === modelsSignature) {
            identityMemoStats.hits += 1;
            return cached.identities.map((entry) => ({ ...entry }));
        }
    }
    identityMemoStats.misses += 1;
    fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
    const owner = JSON.stringify({ pid: process.pid, token: (0, node_crypto_1.randomUUID)() });
    const backoffMs = [15, 25, 45, 75];
    let lock;
    for (let attempt = 0;; attempt++) {
        try {
            lock = fs.openSync(lockfile, 'wx', 0o600);
            break;
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
            const stoppedPid = inspectStoppedLockPid(lockfile);
            if (stoppedPid !== undefined) {
                throw new Error(`Native model identity lock remains from stopped process ${stoppedPid}. Close Antigravity and proxy processes, remove only ${lockfile}, then retry. Preserve custom_model_identities.json.`);
            }
            if (attempt >= backoffMs.length) {
                throw new Error('Native model identities are being updated by another process; retry after it finishes');
            }
            pauseSync(backoffMs[attempt]);
        }
    }
    let wroteOwner = false;
    try {
        fs.writeFileSync(lock, owner);
        wroteOwner = true;
        const result = allocateLocked(resolvedDir, models, upstream);
        const postStamp = readFileStamp(filename);
        if (postStamp) {
            setIdentityMemo(resolvedDir, {
                fileStamp: postStamp,
                modelsSignature,
                identities: result.map((entry) => ({ ...entry })),
            });
        }
        else {
            identityMemo.delete(resolvedDir);
        }
        return result;
    }
    finally {
        try {
            fs.closeSync(lock);
        }
        catch {
            /* Preserve primary error on close failure. */
        }
        releaseLockfile(lockfile, owner, wroteOwner);
    }
}
function allocateLocked(dataDirectory, models, upstream) {
    const filename = path.join(dataDirectory, 'custom_model_identities.json');
    const state = loadState(filename);
    const before = JSON.stringify(state);
    const reserved = new Set([...state.reserved, ...upstreamPlaceholders(upstream)]);
    const assignments = new Map(Object.entries(state.assignments));
    // A Google catalog can start using an enum that was free at installation time.
    // Retire our old ownership instead of ever routing that native selection to a custom provider.
    for (const [name, index] of assignments)
        if (reserved.has(index))
            assignments.delete(name);
    const used = new Set([...reserved, ...assignments.values()]);
    const unique = new Map(models.map((model) => [model.name, model]));
    if (unique.size !== models.length)
        throw new Error('Duplicate saved model names cannot have distinct native identities');
    const ordered = [...unique.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const legacyCounts = new Map();
    for (const model of ordered) {
        const index = placeholderIndex(legacyPlaceholderId(model));
        legacyCounts.set(index, (legacyCounts.get(index) || 0) + 1);
    }
    // Preserve unambiguous legacy IDs during migration, before allocating collision replacements.
    for (const model of ordered) {
        if (assignments.has(model.name))
            continue;
        const legacy = placeholderIndex(legacyPlaceholderId(model));
        if (legacyCounts.get(legacy) === 1 && !used.has(legacy)) {
            assignments.set(model.name, legacy);
            used.add(legacy);
        }
    }
    for (const model of ordered) {
        if (assignments.has(model.name))
            continue;
        const start = hash(model.name) % exports.NATIVE_MODEL_CAPACITY;
        for (let offset = 0; offset < exports.NATIVE_MODEL_CAPACITY; offset++) {
            const index = (start + offset) % exports.NATIVE_MODEL_CAPACITY;
            if (used.has(index))
                continue;
            assignments.set(model.name, index);
            used.add(index);
            break;
        }
    }
    state.assignments = Object.fromEntries(assignments);
    state.reserved = [...reserved].sort((a, b) => a - b);
    if (JSON.stringify(state) !== before) {
        fs.mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
        const temporary = `${filename}.${(0, node_crypto_1.randomUUID)()}.tmp`;
        try {
            fs.writeFileSync(temporary, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
            fs.renameSync(temporary, filename);
        }
        finally {
            if (fs.existsSync(temporary))
                fs.unlinkSync(temporary);
        }
    }
    return models.map((model) => {
        const index = assignments.get(model.name);
        return {
            name: model.name,
            catalogId: (0, modelCatalog_1.catalogModelSlug)(model, models),
            ...(index === undefined ? {} : { placeholderId: `MODEL_PLACEHOLDER_M${index}`, placeholderValue: index + 1000 }),
        };
    });
}
//# sourceMappingURL=modelIdentity.js.map