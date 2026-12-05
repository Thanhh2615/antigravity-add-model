"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.appendModelSystemPrompt = appendModelSystemPrompt;
exports.isAntigravityCompactionRequest = isAntigravityCompactionRequest;
exports.estimateRequestTokens = estimateRequestTokens;
exports.trimContext = trimContext;
exports.applyRequestOptions = applyRequestOptions;
exports.parseRetryAfter = parseRetryAfter;
const EFFORT_BUDGETS = {
    none: 0,
    minimal: 1024,
    low: 1024,
    medium: 4096,
    high: 8192,
    xhigh: 16384,
    max: 32768,
    ultra: 32768,
};
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function deepMergeObjects(base, overlay) {
    const merged = { ...base };
    for (const [key, value] of Object.entries(overlay)) {
        if (isPlainObject(value) && isPlainObject(merged[key])) {
            merged[key] = deepMergeObjects(merged[key], value);
        }
        else if (isPlainObject(value)) {
            merged[key] = deepMergeObjects({}, value);
        }
        else if (Array.isArray(value)) {
            merged[key] = value.map((item) => (isPlainObject(item) ? deepMergeObjects({}, item) : item));
        }
        else {
            merged[key] = value;
        }
    }
    return merged;
}
/**
 * Append a model's configured system prompt after Antigravity's own system
 * instruction. The IDE's instruction carries tool and agent rules, so it is kept
 * first and never replaced. Returns the same body when there is nothing to add.
 */
function appendModelSystemPrompt(body, systemPrompt) {
    const text = systemPrompt?.trim();
    if (!text)
        return body;
    const instruction = (body.systemInstruction ?? {});
    const parts = Array.isArray(instruction.parts) ? instruction.parts : [];
    return { ...body, systemInstruction: { ...instruction, parts: [...parts, { text }] } };
}
/**
 * Fingerprints from the verified Antigravity IDE 2.5.5 language-server binary
 * and its observed live checkpoint request.
 * Only the final plain user turn can trigger it; quoted prompts, history, tool
 * output, and ordinary requests to summarize must retain the normal effort.
 */
function isAntigravityCompactionRequest(body) {
    const last = body.contents?.[body.contents.length - 1];
    if (last?.role !== 'user' || !last.parts?.length)
        return false;
    if (last.parts.some((part) => typeof part.text !== 'string' || Object.keys(part).some((key) => key !== 'text')))
        return false;
    const text = last.parts
        .map((part) => part.text)
        .join('\n')
        .replace(/\s+/g, ' ')
        .trim();
    const legacyTemplate = text.startsWith('You have been working on the task described above but have not yet completed it. Write a continuation summary that will allow you (or another instance of yourself) to resume work efficiently in a future context window where the full conversation history will NOT be available') &&
        text.includes('Do not call any tools, simply just provide the summary based on the information available in the current context window.') &&
        [
            '1. **Task Overview**',
            '2. **Progress**',
            '3. **Key Findings**',
            '4. **Active Context**',
            '5. **Next Steps**',
            '6. **Commitments & Constraints**',
        ].every((section) => text.includes(section)) &&
        text.endsWith('Wrap your response in <summary></summary> tags.');
    const sessionTemplate = text.startsWith('Your main task now is to generate a continuation summary of this session.') &&
        text.includes('Another agent will read ONLY this summary to continue the work.') &&
        [
            '1. Outstanding User Requests',
            '2. User Knowledge',
            '3. Work Accomplished',
            '4. Model Knowledge',
            '5. Files and Code',
            '6. Current Work and Next Steps',
        ].every((section) => text.includes(section)) &&
        text.endsWith('Do not call any tools. You must respond directly with the summary without calling any tools or attempting further investigation.');
    return legacyTemplate || sessionTemplate;
}
function stripCompetingReasoningKnobs(result) {
    const reasoning = isPlainObject(result.reasoning) ? { ...result.reasoning } : {};
    delete reasoning.effort;
    delete reasoning.max_tokens;
    delete reasoning.enabled;
    delete result.reasoning_effort;
    delete result.reasoning;
    delete result.thinking;
    delete result.thinking_budget;
    if (isPlainObject(result.output_config)) {
        const output = { ...result.output_config };
        delete output.effort;
        if (Object.keys(output).length)
            result.output_config = output;
        else
            delete result.output_config;
    }
    return reasoning;
}
function hasHttpsHost(apiUrl, expectedHost) {
    if (typeof apiUrl !== 'string')
        return false;
    const trimmed = apiUrl.trim();
    if (!trimmed)
        return false;
    try {
        const parsed = new URL(trimmed);
        return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === expectedHost;
    }
    catch {
        return false;
    }
}
function isOpenRouterEndpoint(model) {
    return model.provider === 'openrouter' || hasHttpsHost(model.apiUrl, 'openrouter.ai');
}
function isOfficialOpenAIEndpoint(model) {
    return model.provider === 'openai' || hasHttpsHost(model.apiUrl, 'api.openai.com');
}
function mapEffortForOpenAI(model, effort, openRouter) {
    if (openRouter) {
        return effort === 'max' || effort === 'ultra' ? 'xhigh' : effort;
    }
    if (effort !== 'max' && effort !== 'ultra')
        return effort;
    if (Array.isArray(model.supportedReasoningEfforts) && model.supportedReasoningEfforts.includes(effort)) {
        return effort;
    }
    const name = (model.externalModelName || model.name || '').toLowerCase();
    if (/(?:^|\/)o(?:1|3|4)(?:$|-)/i.test(name))
        return 'high';
    return isOfficialOpenAIEndpoint(model) ? 'xhigh' : effort;
}
function applyOpenAIReasoning(result, model, effort) {
    const reasoning = stripCompetingReasoningKnobs(result);
    const openRouter = isOpenRouterEndpoint(model);
    const mapped = mapEffortForOpenAI(model, effort, openRouter);
    if (openRouter) {
        result.reasoning =
            mapped === 'none' ? { ...reasoning, effort: 'none', enabled: false } : { ...reasoning, effort: mapped, enabled: true };
    }
    else {
        result.reasoning_effort = mapped;
    }
}
function isAdaptiveAnthropicModel(model) {
    const name = (model.externalModelName || model.name).toLowerCase();
    return /(?:^|\/)(?:claude-)?(?:(?:opus|sonnet)-4[.-](?:6|7)|claude-4[.-](?:6|7))/i.test(name);
}
function stripAnthropicIncompatibleSampling(result) {
    delete result.temperature;
    delete result.top_p;
    delete result.top_k;
}
function applyAnthropicEffort(result, model, effort, isCompaction) {
    stripCompetingReasoningKnobs(result);
    if (effort === 'none') {
        result.thinking = { type: 'disabled' };
        return;
    }
    if (!isCompaction && isAdaptiveAnthropicModel(model)) {
        const adaptiveEffort = effort === 'minimal' || effort === 'low'
            ? 'low'
            : effort === 'medium'
                ? 'medium'
                : effort === 'high'
                    ? 'high'
                    : 'max';
        result.thinking = { type: 'adaptive' };
        const output = isPlainObject(result.output_config) ? { ...result.output_config } : {};
        output.effort = adaptiveEffort;
        result.output_config = output;
        stripAnthropicIncompatibleSampling(result);
        return;
    }
    const targetBudget = EFFORT_BUDGETS[effort];
    if (result.max_tokens !== undefined || isCompaction) {
        const available = Number(result.max_tokens) - 1;
        if (available < 1024 || !Number.isFinite(available)) {
            throw new Error(isCompaction
                ? 'Compaction thinking requires maxOutputTokens greater than 1024 for Anthropic; use none to disable it.'
                : 'Anthropic thinking requires maxOutputTokens greater than 1024; use none to disable it.');
        }
        result.thinking = { type: 'enabled', budget_tokens: Math.min(targetBudget, available) };
    }
    else {
        result.thinking = { type: 'enabled', budget_tokens: targetBudget };
    }
    stripAnthropicIncompatibleSampling(result);
}
function applyGoogleEffort(result, model, effort, isCompaction) {
    const generation = { ...(isPlainObject(result.generationConfig) ? result.generationConfig : {}) };
    const existingThinking = isPlainObject(generation.thinkingConfig) ? generation.thinkingConfig : {};
    const includeThoughts = typeof existingThinking.includeThoughts === 'boolean' ? existingThinking.includeThoughts : undefined;
    if (model.gateway) {
        if (isCompaction) {
            delete generation.thinkingConfig;
            generation.compactionReasoningEffort = effort;
        }
        result.generationConfig = generation;
        return;
    }
    const name = (model.externalModelName || model.name).replace(/^models\//, '').toLowerCase();
    const version = name.match(/(?:^|\/)gemini-(\d+)(?:[.-]|$)/);
    if (version && Number(version[1]) >= 3) {
        const minimal = /(?:^|\/)gemini-(?:3-flash|3\.1-flash-lite|3\.5-flash-lite|3\.6-flash)(?:-|$)/.test(name);
        const level = effort === 'high' || effort === 'xhigh' || effort === 'max' || effort === 'ultra'
            ? 'HIGH'
            : effort === 'medium'
                ? 'MEDIUM'
                : minimal && (effort === 'none' || effort === 'minimal')
                    ? 'MINIMAL'
                    : 'LOW';
        generation.thinkingConfig = {
            ...(includeThoughts !== undefined ? { includeThoughts } : {}),
            thinkingLevel: /(?:^|\/)gemini-3-pro(?:-|$)/.test(name) && level === 'MEDIUM' ? 'HIGH' : level,
        };
    }
    else {
        const budget = effort === 'none' && /(?:^|\/)gemini-2\.5-pro(?:-|$)/.test(name) ? 128 : EFFORT_BUDGETS[effort];
        generation.thinkingConfig = {
            ...(includeThoughts !== undefined ? { includeThoughts } : {}),
            thinkingBudget: budget,
        };
    }
    result.generationConfig = generation;
}
// A budgeting estimate, not a provider tokenizer. Image and PDF token costs depend on
// the model and dimensions; base64 byte counts are not text token counts.
const ESTIMATED_IMAGE_TOKENS = 1024;
const ESTIMATED_PDF_TOKENS = 2048;
function isImageAttachment(field, attachment) {
    return ((typeof attachment.mimeType === 'string' && /^image\//i.test(attachment.mimeType.trim())) ||
        (field === 'fileData' && typeof attachment.fileUri === 'string' && /^data:image\//i.test(attachment.fileUri)));
}
function isPdfAttachment(field, attachment) {
    return ((typeof attachment.mimeType === 'string' && /^application\/pdf(?:\s*;|$)/i.test(attachment.mimeType.trim())) ||
        (field === 'fileData' && typeof attachment.fileUri === 'string' && /^data:application\/pdf[;,]/i.test(attachment.fileUri)));
}
/**
 * Blank every image and PDF payload on a copy of the part and report how many were found.
 * Tool media is nested in `functionResponse.parts`, so this must recurse; otherwise
 * a base64 screenshot or PDF inside a tool result would be billed as raw text.
 */
function estimatePart(part) {
    let images = 0;
    let pdfs = 0;
    let estimatedPart = part;
    for (const field of ['inlineData', 'fileData']) {
        const attachment = part[field];
        if (!attachment || typeof attachment !== 'object')
            continue;
        const image = isImageAttachment(field, attachment);
        const pdf = !image && isPdfAttachment(field, attachment);
        if (!image && !pdf)
            continue;
        if (image)
            images += 1;
        else
            pdfs += 1;
        estimatedPart = {
            ...estimatedPart,
            [field]: { ...attachment, [field === 'inlineData' ? 'data' : 'fileUri']: '' },
        };
    }
    const response = estimatedPart.functionResponse;
    if (response && typeof response === 'object' && Array.isArray(response.parts)) {
        const nested = response.parts.map((nestedPart) => {
            const estimate = estimatePart((nestedPart || {}));
            images += estimate.images;
            pdfs += estimate.pdfs;
            return estimate.part;
        });
        estimatedPart = { ...estimatedPart, functionResponse: { ...response, parts: nested } };
    }
    return { part: estimatedPart, images, pdfs };
}
function sanitizePartsForBudget(parts) {
    let mediaTokens = 0;
    const sanitized = parts.map((part) => {
        const estimate = estimatePart((part || {}));
        mediaTokens += estimate.images * ESTIMATED_IMAGE_TOKENS + estimate.pdfs * ESTIMATED_PDF_TOKENS;
        return estimate.part;
    });
    return { parts: sanitized, mediaTokens };
}
/** Deterministic token estimator over `systemInstruction`, `tools`, `contents`, and fixed image/PDF budgets. */
function estimateRequestTokens(body) {
    if (!body || typeof body !== 'object')
        return 0;
    let mediaTokens = 0;
    const payload = {};
    if (body.systemInstruction !== undefined) {
        if (isPlainObject(body.systemInstruction) && Array.isArray(body.systemInstruction.parts)) {
            const sanitized = sanitizePartsForBudget(body.systemInstruction.parts);
            mediaTokens += sanitized.mediaTokens;
            payload.systemInstruction = { ...body.systemInstruction, parts: sanitized.parts };
        }
        else {
            payload.systemInstruction = body.systemInstruction;
        }
    }
    if (body.tools !== undefined) {
        payload.tools = body.tools;
    }
    if (body.contents !== undefined) {
        payload.contents = Array.isArray(body.contents)
            ? body.contents.map((content) => {
                if (!content || !Array.isArray(content.parts))
                    return content;
                const sanitized = sanitizePartsForBudget(content.parts);
                mediaTokens += sanitized.mediaTokens;
                return { ...content, parts: sanitized.parts };
            })
            : body.contents;
    }
    if (Object.keys(payload).length === 0)
        return 0;
    return Math.ceil(Buffer.byteLength(JSON.stringify(payload), 'utf8') / 3) + mediaTokens;
}
function isInitialUserItem(content) {
    return content.role !== 'model' && !content.parts?.some((part) => part.functionResponse);
}
function trimSinglePromptAgenticLoop(turn, base, budget) {
    let prefixCount = 0;
    while (prefixCount < turn.length && isInitialUserItem(turn[prefixCount])) {
        prefixCount += 1;
    }
    const initialPrefix = turn.slice(0, prefixCount);
    const rest = turn.slice(prefixCount);
    const exchanges = [];
    for (const item of rest) {
        if (!exchanges.length || item.role === 'model') {
            exchanges.push([item]);
        }
        else {
            exchanges[exchanges.length - 1].push(item);
        }
    }
    let contents = [...initialPrefix, ...exchanges.flat()];
    while (estimateRequestTokens({ ...base, contents }) > budget && exchanges.length > 1) {
        exchanges.shift();
        contents = [...initialPrefix, ...exchanges.flat()];
    }
    return contents;
}
/** Approximate input budget. Drop whole oldest turns, never half a tool exchange. */
function trimContext(body, contextWindow, maxOutputTokens = 0) {
    if (typeof maxOutputTokens !== 'number' || !Number.isFinite(maxOutputTokens) || maxOutputTokens < 0) {
        throw new Error('maxOutputTokens must be a finite non-negative number.');
    }
    if (contextWindow === undefined)
        return body;
    if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow < 0) {
        throw new Error('contextWindow must be a finite non-negative number.');
    }
    if (contextWindow === 0)
        return body;
    const budget = contextWindow - maxOutputTokens;
    const groups = [];
    for (const content of body.contents || []) {
        const startsTurn = isInitialUserItem(content);
        if (!groups.length || startsTurn)
            groups.push([]);
        groups[groups.length - 1].push(content);
    }
    const result = { ...body, contents: groups.flat() };
    while (estimateRequestTokens(result) > budget && groups.length > 1) {
        groups.shift();
        result.contents = groups.flat();
    }
    if (estimateRequestTokens(result) > budget && groups.length === 1) {
        result.contents = trimSinglePromptAgenticLoop(groups[0], result, budget);
    }
    if (estimateRequestTokens(result) > budget) {
        throw new Error('The latest turn, system instructions and tools exceed the configured contextWindow.');
    }
    return result;
}
function applyRequestOptions(payload, model, format, stream, compactionEffort, options) {
    const result = { ...payload };
    const reserved = new Set(['model', 'messages', 'contents', 'system', 'systemInstruction', 'tools', 'stream']);
    const extraBody = model.extraBody || {};
    for (const [key, value] of Object.entries(extraBody)) {
        if (reserved.has(key))
            throw new Error(`extraBody cannot override ${key}`);
        if (key === 'generationConfig' && isPlainObject(value) && isPlainObject(result.generationConfig)) {
            result.generationConfig = deepMergeObjects(result.generationConfig, value);
        }
        else if (isPlainObject(value)) {
            result[key] = deepMergeObjects({}, value);
        }
        else if (Array.isArray(value)) {
            result[key] = value.map((item) => (isPlainObject(item) ? deepMergeObjects({}, item) : item));
        }
        else {
            result[key] = value;
        }
    }
    if (format === 'google') {
        delete result.stream;
        const generation = { ...(isPlainObject(result.generationConfig) ? result.generationConfig : {}) };
        if (model.maxOutputTokens !== undefined)
            generation.maxOutputTokens = model.maxOutputTokens;
        if (compactionEffort === undefined) {
            if (model.thinkingBudget !== undefined) {
                const existingThinking = isPlainObject(generation.thinkingConfig) ? generation.thinkingConfig : {};
                const nextThinking = {
                    ...(typeof existingThinking.includeThoughts === 'boolean'
                        ? { includeThoughts: existingThinking.includeThoughts }
                        : {}),
                    thinkingBudget: model.thinkingBudget,
                };
                generation.thinkingConfig = nextThinking;
            }
            else if (model.reasoningEffort !== undefined) {
                result.generationConfig = generation;
                applyGoogleEffort(result, model, model.reasoningEffort, false);
                return result;
            }
        }
        result.generationConfig = generation;
        if (compactionEffort !== undefined)
            applyGoogleEffort(result, model, compactionEffort, true);
        return result;
    }
    result.stream = stream;
    if (format === 'openai') {
        if (stream && options?.includeStreamUsage !== false) {
            if (result.stream_options === undefined) {
                result.stream_options = { include_usage: true };
            }
        }
        else if (!Object.prototype.hasOwnProperty.call(extraBody, 'stream_options')) {
            delete result.stream_options;
        }
        if (options?.promptCacheKey !== undefined) {
            if (result.prompt_cache_key === undefined) {
                result.prompt_cache_key = options.promptCacheKey;
            }
        }
        else if (!Object.prototype.hasOwnProperty.call(extraBody, 'prompt_cache_key')) {
            delete result.prompt_cache_key;
        }
        if ('max_completion_tokens' in extraBody)
            delete result.max_tokens;
        else if ('max_tokens' in extraBody)
            delete result.max_completion_tokens;
    }
    if (model.maxOutputTokens !== undefined) {
        if (format === 'openai' && result.max_completion_tokens !== undefined) {
            result.max_completion_tokens = model.maxOutputTokens;
            delete result.max_tokens;
        }
        else {
            result.max_tokens = model.maxOutputTokens;
            if (format === 'openai')
                delete result.max_completion_tokens;
        }
    }
    else if (format === 'openai' && result.max_completion_tokens !== undefined && result.max_tokens !== undefined) {
        delete result.max_tokens;
    }
    if (compactionEffort !== undefined) {
        if (format === 'openai')
            applyOpenAIReasoning(result, model, compactionEffort);
        else
            applyAnthropicEffort(result, model, compactionEffort, true);
        return result;
    }
    if (format === 'openai') {
        if (model.reasoningEffort !== undefined) {
            applyOpenAIReasoning(result, model, model.reasoningEffort);
        }
        else if (result.reasoning !== undefined && result.reasoning_effort !== undefined) {
            if (isOpenRouterEndpoint(model))
                delete result.reasoning_effort;
            else
                delete result.reasoning;
        }
        return result;
    }
    // Anthropic non-compaction path: explicit thinkingBudget takes precedence over reasoningEffort
    if (model.thinkingBudget !== undefined) {
        stripCompetingReasoningKnobs(result);
        if (model.thinkingBudget === 0) {
            result.thinking = { type: 'disabled' };
        }
        else {
            if (model.thinkingBudget < 1024 || model.thinkingBudget >= Number(result.max_tokens)) {
                throw new Error('Anthropic thinkingBudget must be at least 1024 and smaller than maxOutputTokens.');
            }
            result.thinking = { type: 'enabled', budget_tokens: model.thinkingBudget };
            stripAnthropicIncompatibleSampling(result);
        }
    }
    else if (model.reasoningEffort !== undefined) {
        applyAnthropicEffort(result, model, model.reasoningEffort, false);
    }
    return result;
}
function parseRetryAfter(value, now = Date.now()) {
    const raw = (Array.isArray(value) ? value[0] : value)?.trim();
    if (!raw)
        return 0;
    const delay = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now;
    return Number.isFinite(delay) ? Math.max(0, Math.min(delay, 30000)) : 0;
}
//# sourceMappingURL=requestOptions.js.map