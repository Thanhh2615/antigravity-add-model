"use strict";
/**
 * Shared translator utility functions.
 * Extracted from proxy.js to avoid duplication across translator modules.
 */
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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.collectToolSchemas = collectToolSchemas;
exports.resolveUndeclaredToolAlias = resolveUndeclaredToolAlias;
exports.normalizeToolArgs = normalizeToolArgs;
exports.normalizeToolSchema = normalizeToolSchema;
exports.sanitizeProviderToolSchema = sanitizeProviderToolSchema;
exports.safeToolArgsObject = safeToolArgsObject;
exports.normalizeToolCallId = normalizeToolCallId;
exports.createToolCallTracker = createToolCallTracker;
exports.fixParamTypes = fixParamTypes;
exports.translateToolCallToNative = translateToolCallToNative;
exports.formatTranslatedResponse = formatTranslatedResponse;
exports.normalizeMimeBase = normalizeMimeBase;
exports.decodeInlineTextData = decodeInlineTextData;
const path = __importStar(require("path"));
const node_crypto_1 = require("node:crypto");
const electron_log_1 = __importDefault(require("electron-log"));
const images_1 = require("./images");
function collectToolSchemas(body) {
    const schemas = new Map();
    if (!body || typeof body !== 'object')
        return schemas;
    const tools = body.tools;
    if (!Array.isArray(tools))
        return schemas;
    for (const group of tools) {
        if (!group || !Array.isArray(group.functionDeclarations))
            continue;
        for (const declaration of group.functionDeclarations) {
            if (!declaration || typeof declaration.name !== 'string')
                continue;
            schemas.set(declaration.name, schemas.has(declaration.name) ? undefined : (declaration.parametersJsonSchema ?? declaration.parameters));
        }
    }
    return schemas;
}
// ─── Tool Parameter Normalization ──────────────────────────────────────────
const TOOL_PARAM_NORMALIZATION = {
    view_file: {
        primaryKey: 'AbsolutePath',
        aliases: [
            'absolute_path',
            'absolutePath',
            'path',
            'file_path',
            'filePath',
            'file',
            'filename',
            'FilePath',
            'FileName',
            'target',
            'source',
            'input',
            'uri',
        ],
    },
    list_dir: {
        primaryKey: 'DirectoryPath',
        aliases: [
            'directory_path',
            'directoryPath',
            'path',
            'dir_path',
            'dirPath',
            'dir',
            'directory',
            'folder',
            'FolderPath',
            'folder_path',
            'target',
            'root',
            'base',
        ],
    },
    grep_search: {
        primaryKey: 'Query',
        aliases: [
            'query',
            'search',
            'SearchQuery',
            'search_query',
            'searchQuery',
            'pattern',
            'Pattern',
            'regex',
            'Regex',
            'term',
            'keyword',
            'text',
            'needle',
        ],
    },
    'grep_search.SearchPath': {
        primaryKey: 'SearchPath',
        aliases: [
            'search_path',
            'searchPath',
            'path',
            'directory',
            'DirectoryPath',
            'directory_path',
            'folder',
            'dir',
            'root',
            'base',
        ],
    },
    replace_file_content: {
        primaryKey: 'TargetFile',
        aliases: [
            'target_file',
            'targetFile',
            'file',
            'AbsolutePath',
            'absolute_path',
            'filePath',
            'file_path',
            'path',
            'FilePath',
            'target',
            'filename',
            'source',
        ],
    },
    write_to_file: {
        primaryKey: 'TargetFile',
        aliases: [
            'AbsolutePath',
            'absolute_path',
            'absolutePath',
            'target_file',
            'targetFile',
            'path',
            'file_path',
            'filePath',
            'file',
            'FilePath',
        ],
    },
    write_file: {
        primaryKey: 'AbsolutePath',
        aliases: [
            'absolute_path',
            'absolutePath',
            'path',
            'file_path',
            'filePath',
            'file',
            'filename',
            'FilePath',
            'FileName',
            'target_file',
            'targetFile',
            'target',
            'dest',
            'destination',
        ],
    },
    run_command: {
        primaryKey: 'CommandLine',
        aliases: [
            'command_line',
            'commandLine',
            'cmd',
            'command',
            'Command',
            'Cmd',
            'shell_command',
            'shellCommand',
            'script',
            'exec',
            'execute',
        ],
    },
    'run_command.Cwd': {
        primaryKey: 'Cwd',
        aliases: [
            'cwd',
            'workdir',
            'working_dir',
            'workingDirectory',
            'working_directory',
            'dir',
            'directory',
            'path',
            'folder',
        ],
    },
    read_file: {
        primaryKey: 'AbsolutePath',
        aliases: [
            'absolute_path',
            'absolutePath',
            'path',
            'file_path',
            'filePath',
            'file',
            'filename',
            'FilePath',
            'FileName',
            'target',
            'source',
            'input',
        ],
    },
    search_files: {
        primaryKey: 'SearchPath',
        aliases: [
            'search_path',
            'searchPath',
            'path',
            'directory',
            'DirectoryPath',
            'directory_path',
            'folder',
            'dir',
            'root',
            'base',
        ],
    },
    create_directory: {
        primaryKey: 'DirectoryPath',
        aliases: ['directory_path', 'directoryPath', 'path', 'dir_path', 'dirPath', 'dir', 'folder', 'target', 'name'],
    },
    delete_file: {
        primaryKey: 'AbsolutePath',
        aliases: [
            'absolute_path',
            'absolutePath',
            'path',
            'file_path',
            'filePath',
            'file',
            'filename',
            'FilePath',
            'target',
        ],
    },
    move_file: {
        primaryKey: 'SourcePath',
        aliases: [
            'source_path',
            'sourcePath',
            'source',
            'from',
            'src',
            'path',
            'file_path',
            'filePath',
            'AbsolutePath',
            'absolute_path',
        ],
    },
    'move_file.DestinationPath': {
        primaryKey: 'DestinationPath',
        aliases: ['destination_path', 'destinationPath', 'dest', 'destination', 'to', 'dst', 'target'],
    },
};
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const PROTOBUF_SCHEMA_TYPE_NAMES = {
    1: 'string',
    2: 'number',
    3: 'integer',
    4: 'boolean',
    5: 'array',
    6: 'object',
};
function normalizeSchemaTypeScalar(rawType) {
    if (typeof rawType === 'number') {
        if (!Number.isInteger(rawType) || rawType === 0)
            return undefined;
        return PROTOBUF_SCHEMA_TYPE_NAMES[rawType];
    }
    if (typeof rawType === 'string') {
        const lower = rawType.trim().toLowerCase();
        return lower && lower !== 'type_unspecified' ? lower : undefined;
    }
    return undefined;
}
function collectPropertyScalarTypes(propSchema) {
    const types = new Set();
    if (!propSchema || typeof propSchema !== 'object' || Array.isArray(propSchema))
        return types;
    const node = propSchema;
    const addTypeValue = (rawType) => {
        if (Array.isArray(rawType)) {
            for (const item of rawType) {
                const mapped = normalizeSchemaTypeScalar(item);
                if (mapped)
                    types.add(mapped);
            }
            return;
        }
        const mapped = normalizeSchemaTypeScalar(rawType);
        if (mapped)
            types.add(mapped);
    };
    addTypeValue(node.type);
    for (const compositeKey of ['anyOf', 'oneOf']) {
        const branches = node[compositeKey];
        if (!Array.isArray(branches))
            continue;
        for (const branch of branches) {
            if (branch && typeof branch === 'object' && !Array.isArray(branch)) {
                addTypeValue(branch.type);
            }
        }
    }
    return types;
}
function coerceScalarBySchemaTypes(value, types) {
    if (types.size === 0 || types.has('string'))
        return value;
    const trimmed = value.trim();
    if (!trimmed)
        return value;
    if (types.has('integer') && /^[+-]?\d+$/.test(trimmed)) {
        const num = Number(trimmed);
        return Number.isSafeInteger(num) ? num : value;
    }
    if (types.has('number') && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        return Number.isFinite(num) ? num : value;
    }
    if (types.has('boolean')) {
        const lower = trimmed.toLowerCase();
        if (lower === 'true')
            return true;
        if (lower === 'false')
            return false;
    }
    return value;
}
function coerceSchemaScalarArgs(normalized, properties) {
    for (const [key, value] of Object.entries(normalized)) {
        if (typeof value !== 'string' || !hasOwn(properties, key))
            continue;
        const types = collectPropertyScalarTypes(properties[key]);
        const coerced = coerceScalarBySchemaTypes(value, types);
        if (coerced !== value)
            normalized[key] = coerced;
    }
}
const OFFICIAL_TOOL_ALIAS_CANDIDATES = {
    shell: ['run_command'],
    bash: ['run_command'],
    read: ['read_file', 'view_file'],
    write: ['write_file', 'write_to_file'],
    edit: ['edit_file', 'replace_file_content'],
    grep: ['grep_search'],
    glob: ['find_by_name', 'list_dir'],
    websearch: ['search_web'],
    webfetch: ['read_url_content'],
    question: ['ask_question'],
    subagent: ['invoke_subagent'],
    task: ['invoke_subagent'],
};
/** Resolve an undeclared OpenCode/CLI tool alias onto its declared Antigravity target tool. */
function resolveUndeclaredToolAlias(name, schemas) {
    if (!schemas || schemas.size === 0 || schemas.has(name))
        return name;
    const lower = name.toLowerCase();
    const candidates = hasOwn(OFFICIAL_TOOL_ALIAS_CANDIDATES, lower) ? OFFICIAL_TOOL_ALIAS_CANDIDATES[lower] : undefined;
    if (!candidates)
        return name;
    for (const candidate of candidates) {
        if (schemas.has(candidate))
            return candidate;
    }
    return name;
}
const LIVE_SCHEMA_PARAM_NORMALIZATION = {
    run_command: [
        { primaryKey: 'toolSummary', aliases: ['description', 'summary', 'tool_summary', 'title'] },
        {
            primaryKey: 'WaitMsBeforeAsync',
            aliases: ['wait_ms_before_async', 'waitMsBeforeAsync', 'wait_ms', 'timeout', 'timeout_ms', 'timeoutMs'],
        },
    ],
    read_file: [
        {
            primaryKey: 'Path',
            aliases: [
                'AbsolutePath',
                'absolute_path',
                'absolutePath',
                'path',
                'file_path',
                'filePath',
                'file',
                'filename',
                'FilePath',
                'FileName',
                'target',
                'source',
                'input',
            ],
        },
        { primaryKey: 'StartLine', aliases: ['offset', 'start_line', 'startLine', 'from_line'] },
        { primaryKey: 'EndLine', aliases: ['end_line', 'endLine', 'to_line'] },
    ],
    write_file: [
        {
            primaryKey: 'Path',
            aliases: [
                'AbsolutePath',
                'absolute_path',
                'absolutePath',
                'path',
                'file_path',
                'filePath',
                'file',
                'filename',
                'FilePath',
                'FileName',
                'target_file',
                'targetFile',
                'target',
                'dest',
                'destination',
            ],
        },
        { primaryKey: 'Content', aliases: ['content', 'text', 'CodeContent', 'code_content', 'body'] },
    ],
    edit_file: [
        {
            primaryKey: 'Path',
            aliases: [
                'AbsolutePath',
                'absolute_path',
                'absolutePath',
                'path',
                'file_path',
                'filePath',
                'file',
                'filename',
                'FilePath',
                'TargetFile',
                'target_file',
            ],
        },
        { primaryKey: 'Target', aliases: ['oldString', 'old_string', 'oldText', 'old_text', 'target', 'search', 'TargetContent'] },
        {
            primaryKey: 'Replacement',
            aliases: ['newString', 'new_string', 'newText', 'new_text', 'replacement', 'replace', 'ReplacementContent'],
        },
    ],
};
function parseStrictSafeInteger(value) {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) ? value : undefined;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!/^[+-]?\d+$/.test(trimmed))
            return undefined;
        const parsed = Number(trimmed);
        return Number.isSafeInteger(parsed) ? parsed : undefined;
    }
    return undefined;
}
function normalizeLiveRunCommandArgs(normalized, schema, properties) {
    const requiredSet = new Set(Array.isArray(schema.required) ? schema.required.filter((item) => typeof item === 'string') : []);
    if (!hasOwn(properties, 'Cwd')) {
        let rawDir;
        for (const dirKey of ['Cwd', 'workdir', 'cwd', 'working_dir', 'workingDirectory', 'working_directory']) {
            if (hasOwn(properties, dirKey) || !hasOwn(normalized, dirKey))
                continue;
            const candidate = normalized[dirKey];
            if (!rawDir && typeof candidate === 'string' && candidate.trim()) {
                rawDir = candidate.trim();
            }
            delete normalized[dirKey];
        }
        if (rawDir &&
            typeof normalized.CommandLine === 'string' &&
            normalized.CommandLine.trim() &&
            !/^\s*(?:Set-Location|cd)\b/i.test(normalized.CommandLine)) {
            normalized.CommandLine =
                process.platform === 'win32'
                    ? `Set-Location -LiteralPath '${rawDir.replace(/'/g, "''")}' -ErrorAction Stop; ${normalized.CommandLine}`
                    : `cd '${rawDir.replace(/'/g, "'\\''")}' && ${normalized.CommandLine}`;
        }
    }
    if (hasOwn(properties, 'WaitMsBeforeAsync')) {
        if (typeof normalized.WaitMsBeforeAsync === 'number' && Number.isFinite(normalized.WaitMsBeforeAsync)) {
            normalized.WaitMsBeforeAsync = Math.min(10000, Math.max(500, Math.round(normalized.WaitMsBeforeAsync)));
        }
        else if (requiredSet.has('WaitMsBeforeAsync')) {
            normalized.WaitMsBeforeAsync = 5000;
        }
    }
    if (hasOwn(properties, 'toolSummary') && requiredSet.has('toolSummary')) {
        if (typeof normalized.toolSummary !== 'string' || !normalized.toolSummary.trim()) {
            normalized.toolSummary = 'Run shell command';
        }
    }
}
function normalizeLiveReadFileWindow(normalized, properties) {
    if (!hasOwn(properties, 'StartLine') ||
        !hasOwn(properties, 'EndLine') ||
        hasOwn(properties, 'limit') ||
        !hasOwn(normalized, 'limit')) {
        return;
    }
    const limitNum = parseStrictSafeInteger(normalized.limit);
    const rawStart = normalized.StartLine === undefined ? 1 : parseStrictSafeInteger(normalized.StartLine);
    const startNum = rawStart === 0 ? 1 : rawStart;
    if (limitNum !== undefined &&
        limitNum > 0 &&
        startNum !== undefined &&
        startNum > 0 &&
        normalized.EndLine === undefined) {
        const computedEnd = startNum + limitNum - 1;
        if (Number.isSafeInteger(computedEnd)) {
            normalized.StartLine = startNum;
            normalized.EndLine = computedEnd;
        }
    }
    delete normalized.limit;
}
/**
 * Resolve explicit legacy aliases only, then coerce stringified scalar values
 * against declared JSON Schema property types. Live declarations take precedence
 * over historical tool signatures; arbitrary values must never become file paths.
 */
function normalizeToolArgs(name, args, schemas) {
    if (!args || typeof args !== 'object')
        return {};
    // Handle array args
    if (Array.isArray(args)) {
        const config = hasOwn(TOOL_PARAM_NORMALIZATION, name) ? TOOL_PARAM_NORMALIZATION[name] : undefined;
        if (!schemas && config && args.length > 0 && typeof args[0] === 'string') {
            return { [config.primaryKey]: args[0] };
        }
        return {};
    }
    const config = hasOwn(TOOL_PARAM_NORMALIZATION, name) ? TOOL_PARAM_NORMALIZATION[name] : undefined;
    const liveRules = hasOwn(LIVE_SCHEMA_PARAM_NORMALIZATION, name) ? LIVE_SCHEMA_PARAM_NORMALIZATION[name] : undefined;
    const normalized = { ...args };
    let liveSchema;
    let properties;
    if (schemas) {
        const schema = schemas.get(name);
        if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
            liveSchema = schema;
            const declared = schema.properties;
            if (declared && typeof declared === 'object' && !Array.isArray(declared)) {
                properties = declared;
            }
        }
    }
    if ((config || liveRules) && (!schemas || properties)) {
        const declaredProps = properties;
        const baseRules = config
            ? [
                config,
                ...Object.entries(TOOL_PARAM_NORMALIZATION)
                    .filter(([key]) => key.startsWith(name + '.'))
                    .map(([, value]) => value),
            ]
            : [];
        const rules = declaredProps
            ? [...baseRules, ...(liveRules ?? [])].filter((candidate) => hasOwn(declaredProps, candidate.primaryKey))
            : baseRules;
        for (const [key, value] of Object.entries(args)) {
            // A valid caller-defined property is never renamed to a historical alias.
            if (declaredProps && hasOwn(declaredProps, key))
                continue;
            const rule = rules.find((candidate) => candidate.aliases.includes(key));
            if (!rule || (declaredProps && !hasOwn(declaredProps, rule.primaryKey)))
                continue;
            // Keep an explicit non-undefined canonical argument even if a conflicting alias follows it.
            if (normalized[rule.primaryKey] === undefined && value !== undefined)
                normalized[rule.primaryKey] = value;
            delete normalized[key];
        }
    }
    if (properties) {
        coerceSchemaScalarArgs(normalized, properties);
        if (name === 'run_command' && liveSchema)
            normalizeLiveRunCommandArgs(normalized, liveSchema, properties);
        else if (name === 'read_file')
            normalizeLiveReadFileWindow(normalized, properties);
    }
    return normalized;
}
// ─── Utility Functions ────────────────────────────────────────────────────
const SCHEMA_INTEGER_BOUNDS = [
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'minProperties',
    'maxProperties',
    'minContains',
    'maxContains',
];
const SCHEMA_MAP_KEYWORDS = [
    'properties',
    'patternProperties',
    '$defs',
    'definitions',
    'dependentSchemas',
    'dependencies',
];
const SCHEMA_ARRAY_KEYWORDS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];
const SCHEMA_SINGLE_KEYWORDS = [
    'additionalProperties',
    'additionalItems',
    'unevaluatedProperties',
    'unevaluatedItems',
    'propertyNames',
    'contains',
    'not',
    'if',
    'then',
    'else',
    'contentSchema',
];
function normalizeSchemaNode(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return;
    const schema = value;
    if (typeof schema.type === 'number') {
        const mapped = normalizeSchemaTypeScalar(schema.type);
        if (mapped)
            schema.type = mapped;
        else
            delete schema.type;
    }
    else if (typeof schema.type === 'string') {
        schema.type = schema.type.toLowerCase();
    }
    else if (Array.isArray(schema.type)) {
        const mappedList = schema.type
            .map((item) => (typeof item === 'number' ? normalizeSchemaTypeScalar(item) : typeof item === 'string' ? item.toLowerCase() : item))
            .filter((item) => item !== undefined);
        if (mappedList.length > 0)
            schema.type = mappedList;
        else
            delete schema.type;
    }
    // Gemini's protobuf JSON can serialize these int64 bounds as decimal strings.
    // Do not silently round, truncate, or reinterpret malformed schema values.
    for (const keyword of SCHEMA_INTEGER_BOUNDS) {
        const bound = schema[keyword];
        if (typeof bound === 'string' && /^(?:0|[1-9]\d*)$/.test(bound)) {
            const number = Number(bound);
            if (Number.isSafeInteger(number))
                schema[keyword] = number;
        }
    }
    // Only schema-bearing keywords are traversed. Defaults, examples, enum/const
    // values, and extension metadata may contain identical keys as literal data.
    for (const keyword of SCHEMA_MAP_KEYWORDS) {
        const map = schema[keyword];
        if (map && typeof map === 'object' && !Array.isArray(map)) {
            for (const child of Object.values(map))
                normalizeSchemaNode(child);
        }
    }
    for (const keyword of SCHEMA_ARRAY_KEYWORDS) {
        const children = schema[keyword];
        if (Array.isArray(children))
            children.forEach(normalizeSchemaNode);
    }
    if (Array.isArray(schema.items))
        schema.items.forEach(normalizeSchemaNode);
    else
        normalizeSchemaNode(schema.items);
    for (const keyword of SCHEMA_SINGLE_KEYWORDS)
        normalizeSchemaNode(schema[keyword]);
}
/** Return a provider-compatible copy without changing the caller's tool schema. */
function normalizeToolSchema(schema) {
    const normalized = JSON.parse(JSON.stringify(schema));
    normalizeSchemaNode(normalized);
    // Zero-argument tools can arrive as `{ type: 'object' }`. Strict OpenAI-compatible
    // servers such as LM Studio reject a root object without `properties` (issue #35).
    if (normalized.type === 'object' && normalized.properties === undefined)
        normalized.properties = {};
    return normalized;
}
function sanitizeProviderSchemaNode(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return;
    const schema = value;
    delete schema.propertyOrdering;
    if (typeof schema.type === 'string') {
        if (schema.type === 'type_unspecified' || schema.type === '')
            delete schema.type;
    }
    else if (Array.isArray(schema.type)) {
        const filtered = schema.type.filter((item) => item !== 'type_unspecified' && item !== '');
        if (filtered.length === 0)
            delete schema.type;
        else if (filtered.length === 1 && typeof filtered[0] === 'string')
            schema.type = filtered[0];
        else
            schema.type = filtered;
    }
    const isNullable = schema.nullable === true;
    if ('nullable' in schema)
        delete schema.nullable;
    if (isNullable) {
        if (typeof schema.type === 'string' && schema.type !== 'null') {
            schema.type = [schema.type, 'null'];
        }
        else if (Array.isArray(schema.type) && !schema.type.includes('null')) {
            schema.type.push('null');
        }
        else if (Array.isArray(schema.anyOf) &&
            !schema.anyOf.some((item) => item && typeof item === 'object' && item.type === 'null')) {
            schema.anyOf.push({ type: 'null' });
        }
        else if (Array.isArray(schema.oneOf) &&
            !schema.oneOf.some((item) => item && typeof item === 'object' && item.type === 'null')) {
            schema.oneOf.push({ type: 'null' });
        }
    }
    const hasObjectType = schema.type === 'object' || (Array.isArray(schema.type) && schema.type.includes('object'));
    if (hasObjectType && schema.properties === undefined && !schema.$ref) {
        schema.properties = {};
    }
    if (Array.isArray(schema.required) &&
        schema.properties &&
        typeof schema.properties === 'object' &&
        !Array.isArray(schema.properties) &&
        !schema.$ref &&
        !schema.allOf &&
        !schema.anyOf &&
        !schema.oneOf &&
        !schema.patternProperties &&
        !schema.dependentSchemas) {
        const declared = schema.properties;
        const seen = new Set();
        schema.required = schema.required.filter((key) => {
            if (typeof key !== 'string' || !hasOwn(declared, key) || seen.has(key))
                return false;
            seen.add(key);
            return true;
        });
    }
    const hasArrayType = schema.type === 'array' || (Array.isArray(schema.type) && schema.type.includes('array'));
    if (hasArrayType && schema.items === undefined && schema.prefixItems === undefined && !schema.$ref) {
        schema.items = {};
    }
    for (const keyword of SCHEMA_MAP_KEYWORDS) {
        const map = schema[keyword];
        if (map && typeof map === 'object' && !Array.isArray(map)) {
            for (const child of Object.values(map))
                sanitizeProviderSchemaNode(child);
        }
    }
    for (const keyword of SCHEMA_ARRAY_KEYWORDS) {
        const children = schema[keyword];
        if (Array.isArray(children))
            children.forEach(sanitizeProviderSchemaNode);
    }
    if (Array.isArray(schema.items))
        schema.items.forEach(sanitizeProviderSchemaNode);
    else
        sanitizeProviderSchemaNode(schema.items);
    for (const keyword of SCHEMA_SINGLE_KEYWORDS)
        sanitizeProviderSchemaNode(schema[keyword]);
}
/**
 * Coerce a normalized tool schema for strict OpenAI / Anthropic tool declarations:
 * strips Gemini-only keywords, converts `nullable`, guarantees object `properties`
 * and array `items`, and restricts `required` to declared properties.
 */
function sanitizeProviderToolSchema(schema) {
    const sanitized = normalizeToolSchema(schema);
    sanitizeProviderSchemaNode(sanitized);
    if (sanitized.type === undefined &&
        !sanitized.$ref &&
        !sanitized.anyOf &&
        !sanitized.oneOf &&
        !sanitized.allOf &&
        !sanitized.not) {
        sanitized.type = 'object';
        if (sanitized.properties === undefined)
            sanitized.properties = {};
        sanitizeProviderSchemaNode(sanitized);
    }
    return sanitized;
}
/** Safely parse/coerce tool call arguments into a plain JSON object. */
function safeToolArgsObject(raw) {
    let value = raw;
    if (typeof value === 'string') {
        try {
            value = value.trim() ? JSON.parse(value) : {};
        }
        catch {
            return {};
        }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return {};
    return value;
}
/**
 * Deterministically normalize a tool-call ID for OpenAI (<= 40 chars) or
 * Anthropic (`^[a-zA-Z0-9_-]{1,64}$`). Valid IDs within bounds are preserved verbatim.
 */
function normalizeToolCallId(rawId, format, fallbackSeed) {
    const maxLen = format === 'openai' ? 40 : 64;
    if (typeof rawId === 'string' && /^[a-zA-Z0-9_-]+$/.test(rawId) && rawId.length >= 1 && rawId.length <= maxLen) {
        return rawId;
    }
    const source = typeof rawId === 'string' && rawId.length > 0 ? rawId : fallbackSeed;
    const hash = (0, node_crypto_1.createHash)('sha256').update(source).digest('hex').slice(0, 10);
    const clean = source.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '') || 'call';
    const prefixMax = Math.max(1, maxLen - hash.length - 1);
    return `${clean.slice(0, prefixMax)}_${hash}`;
}
/**
 * Shared history-turn tracker pairing Gemini `functionCall` and `functionResponse`
 * IDs deterministically while detecting orphaned calls or results.
 */
function createToolCallTracker(format, fallbackIdsByName = {}) {
    let turnIndex = 0;
    const historyCallIds = new Map();
    const activePending = new Map();
    const usedCallIds = new Set();
    return {
        nextTurn() {
            turnIndex += 1;
        },
        registerCall(rawId, funcName, callIndex) {
            const seed = `turn_${turnIndex}_call_${callIndex}_${funcName || 'tool'}`;
            let id = normalizeToolCallId(rawId, format, seed);
            if (usedCallIds.has(id)) {
                id = normalizeToolCallId(`${id}_dup_${turnIndex}_${callIndex}`, format, `${seed}_dup_${callIndex}`);
            }
            usedCallIds.add(id);
            const queue = historyCallIds.get(funcName) || [];
            queue.push(id);
            historyCallIds.set(funcName, queue);
            activePending.set(id, funcName);
            return id;
        },
        resolveResponse(rawId, funcName, responseIndex) {
            const seed = `turn_${turnIndex}_res_${responseIndex}_${funcName || 'tool'}`;
            let candidateId;
            if (typeof rawId === 'string' && rawId.length > 0) {
                candidateId = normalizeToolCallId(rawId, format, seed);
            }
            else {
                const queue = historyCallIds.get(funcName);
                if (queue) {
                    const pendingIdx = queue.findIndex((queued) => activePending.has(queued));
                    if (pendingIdx >= 0) {
                        candidateId = queue.splice(pendingIdx, 1)[0];
                    }
                }
                if (!candidateId && fallbackIdsByName[funcName]) {
                    const fallback = normalizeToolCallId(fallbackIdsByName[funcName], format, seed);
                    if (activePending.has(fallback))
                        candidateId = fallback;
                }
            }
            if (candidateId && activePending.has(candidateId)) {
                activePending.delete(candidateId);
                const queue = historyCallIds.get(funcName);
                if (queue) {
                    const idx = queue.indexOf(candidateId);
                    if (idx >= 0)
                        queue.splice(idx, 1);
                }
                return { id: candidateId, paired: true };
            }
            return {
                id: candidateId || normalizeToolCallId(undefined, format, `orphan_${seed}`),
                paired: false,
            };
        },
        drainOrphanedCalls() {
            if (activePending.size === 0)
                return [];
            const orphaned = [...activePending.entries()].map(([id, name]) => ({ id, name }));
            activePending.clear();
            return orphaned;
        },
    };
}
/**
 * Recursively converts Gemini parameter types (UPPERCASE) to lowercase format.
 * Gemini uses uppercase (STRING, NUMBER); OpenAI/Anthropic need lowercase.
 */
function fixParamTypes(properties) {
    if (!properties)
        return;
    for (const key of Object.keys(properties)) {
        const val = properties[key];
        if (val && typeof val === 'object') {
            const obj = val;
            if (typeof obj.type === 'string') {
                obj.type = obj.type.toLowerCase();
            }
            if (obj.properties && typeof obj.properties === 'object') {
                fixParamTypes(obj.properties);
            }
            if (obj.items && typeof obj.items === 'object') {
                const items = obj.items;
                if (typeof items.type === 'string') {
                    items.type = items.type.toLowerCase();
                }
                if (items.properties && typeof items.properties === 'object') {
                    fixParamTypes(items.properties);
                }
            }
        }
    }
}
/**
 * Translates generic shell/terminal commands (run_command) into native Antigravity file tools.
 */
function translateToolCallToNative(name, args, schemas) {
    // With live declarations, preserve the requested tool and its semantics.
    // Guessing an equivalent file tool can introduce undeclared names/arguments.
    if (schemas)
        return { name, args: args };
    if (name !== 'run_command' || !args || !args.CommandLine) {
        return { name, args: args };
    }
    const cmd = args.CommandLine.trim();
    const cwd = args.Cwd || process.cwd();
    // 1. list_dir translation
    const isListDir = /^(ls|dir)(\s+[\w\-\/\.\*]+)*$/i.test(cmd);
    if (isListDir) {
        let dirPath = cwd;
        const isWindowsDir = /^dir\b/i.test(cmd);
        const tokens = cmd.split(/\s+/).slice(1);
        const pathToken = tokens.find((t) => !t.startsWith('-') && !(isWindowsDir && /^\/[a-zA-Z?:][^/\\]*$/.test(t)));
        if (pathToken) {
            dirPath = path.isAbsolute(pathToken) ? pathToken : path.resolve(cwd, pathToken);
        }
        electron_log_1.default.info(`[Proxy] Translating run_command "${cmd}" to list_dir on "${dirPath}"`);
        return { name: 'list_dir', args: { DirectoryPath: dirPath } };
    }
    // 2. view_file translation
    const catMatch = /^(cat|type)\s+(["']?)(.*?)\2$/i.exec(cmd);
    if (catMatch) {
        const filePath = catMatch[3].trim();
        const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
        electron_log_1.default.info(`[Proxy] Translating run_command "${cmd}" to view_file on "${absPath}"`);
        return { name: 'view_file', args: { AbsolutePath: absPath } };
    }
    // 2b. write_file translation (echo redirect)
    const echoRedirectMatch = /^(echo|printf)\s+(.+?)\s*(>>?)\s*(.+)$/i.exec(cmd);
    if (echoRedirectMatch) {
        const rawTarget = echoRedirectMatch[4].trim().replace(/^["']|["']$/g, '');
        if (!/[;&|<>]/.test(rawTarget)) {
            const content = echoRedirectMatch[2].replace(/^["']|["']$/g, '');
            const absPath = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(cwd, rawTarget);
            electron_log_1.default.info(`[Proxy] Translating run_command "${cmd}" to write_file on "${absPath}"`);
            return {
                name: 'write_file',
                args: { AbsolutePath: absPath, Content: content, Append: echoRedirectMatch[3] === '>>' },
            };
        }
    }
    // 3. grep_search translation
    if (cmd.toLowerCase().startsWith('grep') || cmd.toLowerCase().startsWith('findstr')) {
        let query = '';
        let searchPath = cwd;
        const isFindstr = cmd.toLowerCase().startsWith('findstr');
        const regexQuotes = /"([^"]+)"|'([^']+)'/g;
        const quotesFound = [...cmd.matchAll(regexQuotes)];
        if (quotesFound.length > 0) {
            query = quotesFound[0][1] || quotesFound[0][2];
        }
        else {
            const tokens = cmd.split(/\s+/);
            query = tokens[tokens.length - 1];
        }
        const tokens = cmd.split(/\s+/);
        const pathToken = tokens.find((t, idx) => idx > 0 &&
            !t.startsWith('-') &&
            !(isFindstr && /^\/[a-zA-Z?:][^/\\]*$/.test(t)) &&
            !t.includes('"') &&
            !t.includes("'") &&
            t !== query);
        if (pathToken) {
            searchPath = path.isAbsolute(pathToken) ? pathToken : path.resolve(cwd, pathToken);
        }
        if (query) {
            electron_log_1.default.info(`[Proxy] Translating run_command "${cmd}" to grep_search (Query: "${query}", Path: "${searchPath}")`);
            return {
                name: 'grep_search',
                args: {
                    Query: query,
                    SearchPath: searchPath,
                    CaseInsensitive: cmd.includes('-i') || cmd.toLowerCase().includes('/i'),
                    IsRegex: false,
                    MatchPerLine: true,
                },
            };
        }
    }
    return { name, args: args };
}
/**
 * Formats native file tool outputs (JSON/Array) back into standard textual command-line outputs.
 */
function formatTranslatedResponse(translatedInfo, responseData) {
    const { translatedName, cmd } = translatedInfo;
    electron_log_1.default.info(`[Proxy] Formatting native response back to CLI for translated tool "${translatedName}" (Cmd: "${cmd}")`);
    if (translatedName === 'list_dir') {
        if (Array.isArray(responseData)) {
            return responseData
                .map((item) => {
                const typeIndicator = item.isDir ? '<DIR>' : '     ';
                const sizeStr = item.isDir ? '' : ` (${item.sizeBytes || 0} bytes)`;
                return `${typeIndicator}  ${item.name}${sizeStr}`;
            })
                .join('\n');
        }
        if (responseData && typeof responseData === 'object') {
            const data = responseData;
            const items = data.files || data.children || [];
            if (Array.isArray(items)) {
                return items.map((item) => `${item.isDir ? '<DIR>' : '     '}  ${item.name}`).join('\n');
            }
        }
        return typeof responseData === 'string' ? responseData : JSON.stringify(responseData);
    }
    if (translatedName === 'view_file') {
        if (responseData && typeof responseData === 'object') {
            const data = responseData;
            return data.content || data.CodeContent || JSON.stringify(responseData);
        }
        return typeof responseData === 'string' ? responseData : JSON.stringify(responseData);
    }
    if (translatedName === 'grep_search') {
        if (Array.isArray(responseData)) {
            return responseData
                .map((match) => `${match.Filename}:${match.LineNumber}:${match.LineContent}`)
                .join('\n');
        }
        return typeof responseData === 'string' ? responseData : JSON.stringify(responseData);
    }
    if (translatedName === 'write_file') {
        if (responseData && typeof responseData === 'object') {
            const data = responseData;
            if (data.success)
                return `File written successfully: ${data.path || 'unknown'}`;
            return `Failed to write file: ${data.error || 'Unknown error'}`;
        }
        return typeof responseData === 'string' ? responseData : JSON.stringify(responseData);
    }
    return typeof responseData === 'string' ? responseData : JSON.stringify(responseData);
}
const INLINE_TEXT_MIME_ALLOWLIST = new Set([
    'application/json',
    'application/xml',
    'application/javascript',
    'application/x-javascript',
    'application/typescript',
    'application/x-typescript',
    'application/x-python-code',
    'application/x-ipynb+json',
    'application/yaml',
    'application/x-yaml',
    'application/toml',
    'application/sql',
    'application/graphql',
]);
/** Normalizes a MIME header value to its lowercase base type (`type/subtype`). */
function normalizeMimeBase(mimeType) {
    return (typeof mimeType === 'string' ? mimeType : '').split(';', 1)[0].trim().toLowerCase();
}
/**
 * Decodes UTF-8 text or source-code inlineData attachments to plain text,
 * rejecting binary/NUL/non-UTF-8 payloads and enforcing a byte cap.
 */
function decodeInlineTextData(mimeType, data, maxBytes = 512 * 1024) {
    const baseMime = normalizeMimeBase(mimeType);
    const isTextMime = baseMime.startsWith('text/') && baseMime.length > 5;
    if (!isTextMime && !INLINE_TEXT_MIME_ALLOWLIST.has(baseMime))
        return null;
    if (typeof data !== 'string')
        return null;
    const asciiStripped = data.replace(/[\t\n\f\r ]+/g, '');
    const normalized = (0, images_1.normalizeBase64Payload)(asciiStripped);
    if (!normalized)
        return null;
    const buf = Buffer.from(normalized, 'base64');
    if (buf.length === 0 || buf.includes(0))
        return null;
    try {
        new TextDecoder('utf-8', { fatal: true }).decode(buf);
    }
    catch {
        return null;
    }
    const cap = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : 512 * 1024;
    if (buf.length <= cap)
        return buf.toString('utf8');
    let end = cap;
    if (end > 0 && end < buf.length && (buf[end] & 0xc0) === 0x80) {
        while (end > 0 && (buf[end - 1] & 0xc0) === 0x80)
            end -= 1;
        if (end > 0)
            end -= 1;
    }
    return `${buf.subarray(0, end).toString('utf8')}\n...[truncated at ${cap} bytes]`;
}
//# sourceMappingURL=utils.js.map