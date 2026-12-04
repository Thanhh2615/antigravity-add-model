"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.mapGeminiToAnthropic = mapGeminiToAnthropic;
exports.mapAnthropicToGemini = mapAnthropicToGemini;
exports.mapAnthropicChunkToGemini = mapAnthropicChunkToGemini;
exports.mapGeminiToolsToAnthropic = mapGeminiToolsToAnthropic;
/**
 * Anthropic provider translator.
 * Handles Gemini ↔ Anthropic request/response mapping and streaming SSE events.
 */
const fs_1 = require("fs");
const electron_log_1 = __importDefault(require("electron-log"));
const images_1 = require("./images");
const utils_1 = require("./utils");
const shared_1 = require("../shared");
const usageMetadata_1 = require("../usageMetadata");
const MAX_ANTHROPIC_CACHE_BREAKPOINTS = 4;
const anthropicStreamStates = new WeakMap();
const finishedAnthropicStreams = new Set();
function getAnthropicStreamState(context) {
    let state = anthropicStreamStates.get(context);
    if (!state) {
        state = {
            inputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            hasUsage: false,
            initialInputBlocks: new Set(),
        };
        anthropicStreamStates.set(context, state);
    }
    return state;
}
function markStreamFinished(streamId) {
    finishedAnthropicStreams.add(streamId);
    while (finishedAnthropicStreams.size > 1024) {
        finishedAnthropicStreams.delete(finishedAnthropicStreams.values().next().value);
    }
}
function mapAnthropicUsage(usage) {
    const uncached = typeof usage?.input_tokens === 'number' ? usage.input_tokens : 0;
    const cacheRead = typeof usage?.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : 0;
    const cacheCreate = typeof usage?.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : 0;
    const output = typeof usage?.output_tokens === 'number' ? usage.output_tokens : 0;
    const promptTokenCount = uncached + cacheRead + cacheCreate;
    return {
        promptTokenCount,
        candidatesTokenCount: output,
        totalTokenCount: promptTokenCount + output,
        ...(typeof usage?.cache_read_input_tokens === 'number' ? { cachedContentTokenCount: cacheRead } : {}),
    };
}
function mapAnthropicStopReason(stopReason, fallback = 'OTHER') {
    if (stopReason === 'end_turn' || stopReason === 'tool_use' || stopReason === 'stop_sequence')
        return 'STOP';
    if (stopReason === 'max_tokens')
        return 'MAX_TOKENS';
    if (stopReason === 'refusal')
        return 'SAFETY';
    return fallback;
}
// ─── REQUEST: Gemini → Anthropic ──────────────────────────────────────────
function mapUserContentParts(parts) {
    const content = [];
    for (const part of parts) {
        if (part.thought)
            continue;
        const image = (0, images_1.getImageSource)(part);
        if (image) {
            content.push({ type: 'image', source: image });
        }
        else if (typeof part.text === 'string') {
            if (part.text.length > 0)
                content.push({ type: 'text', text: part.text });
        }
        else if (part.fileData) {
            const file = part.fileData;
            const mime = (0, utils_1.normalizeMimeBase)(file.mimeType);
            let url;
            try {
                url = new URL(file.fileUri);
            }
            catch {
                // Preserve the existing reference fallback for non-image files.
            }
            if (url?.protocol === 'file:') {
                const localPath = (0, images_1.localFilePath)(url);
                if (mime === 'application/pdf') {
                    try {
                        const data = (0, fs_1.readFileSync)(localPath).toString('base64');
                        if (data) {
                            content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } });
                            continue;
                        }
                    }
                    catch {
                        // Fall through to metadata reference when unreadable.
                    }
                }
                else {
                    try {
                        const fileText = (0, fs_1.readFileSync)(localPath, 'utf-8');
                        content.push({ type: 'text', text: `[File:\n${fileText}\n]` });
                        continue;
                    }
                    catch {
                        // Preserve the reference fallback for unreadable local text files.
                    }
                }
            }
            else if ((url?.protocol === 'https:' || url?.protocol === 'http:') && mime === 'application/pdf') {
                content.push({ type: 'document', source: { type: 'url', url: file.fileUri } });
                continue;
            }
            content.push({ type: 'text', text: `[File: ${file.fileUri} (${file.mimeType})]` });
        }
        else if (part.inlineData) {
            const mime = (0, utils_1.normalizeMimeBase)(part.inlineData.mimeType);
            if (mime === 'application/pdf') {
                const b64 = (0, images_1.normalizeBase64Payload)(part.inlineData.data);
                if (b64) {
                    content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } });
                    continue;
                }
            }
            const decoded = (0, utils_1.decodeInlineTextData)(part.inlineData.mimeType, part.inlineData.data);
            if (decoded !== null) {
                content.push({ type: 'text', text: `[Attached file (${mime})]\n${decoded}` });
                continue;
            }
            content.push({
                type: 'text',
                text: `[Inline data: ${part.inlineData.mimeType || 'application/octet-stream'}, length: ${(part.inlineData.data || '').length} chars]`,
            });
        }
    }
    return content;
}
function mapGeminiToolsToAnthropic(geminiTools) {
    if (!geminiTools || !Array.isArray(geminiTools))
        return [];
    const anthropicTools = [];
    for (const toolGroup of geminiTools) {
        if (toolGroup.functionDeclarations && Array.isArray(toolGroup.functionDeclarations)) {
            for (const func of toolGroup.functionDeclarations) {
                const declaration = func.parametersJsonSchema ?? func.parameters;
                const params = (0, utils_1.sanitizeProviderToolSchema)(declaration ?? { type: 'object', properties: {} });
                anthropicTools.push({
                    name: func.name,
                    description: func.description || '',
                    input_schema: params,
                });
            }
        }
    }
    return anthropicTools;
}
function toBlockArray(content) {
    if (Array.isArray(content))
        return content;
    return content.length > 0 ? [{ type: 'text', text: content }] : [];
}
function mapAssistantParts(parts, tracker) {
    const blocks = [];
    let pendingThinking = '';
    let pendingSignature = '';
    let callIdx = 0;
    const flushThoughtRun = () => {
        if (pendingSignature) {
            blocks.push({ type: 'thinking', thinking: pendingThinking, signature: pendingSignature });
        }
        pendingThinking = '';
        pendingSignature = '';
    };
    for (const part of parts) {
        if (part.thought) {
            if (typeof part.redactedThinking === 'string' && part.redactedThinking) {
                flushThoughtRun();
                blocks.push({ type: 'redacted_thinking', data: part.redactedThinking });
            }
            else {
                pendingThinking += part.text || '';
                if (typeof part.thoughtSignature === 'string' && part.thoughtSignature) {
                    pendingSignature += part.thoughtSignature;
                }
            }
            continue;
        }
        flushThoughtRun();
        if (typeof part.text === 'string' && part.text.length > 0) {
            blocks.push({ type: 'text', text: part.text });
        }
        if (part.functionCall) {
            const callId = tracker.registerCall(part.functionCall.id, part.functionCall.name, callIdx++);
            let originalName = part.functionCall.name;
            let originalArgs = part.functionCall.args;
            const translatedInfo = shared_1.translatedToolCalls.get(callId) || (part.functionCall.id ? shared_1.translatedToolCalls.get(part.functionCall.id) : undefined);
            if (translatedInfo) {
                originalName = translatedInfo.originalName;
                originalArgs = { CommandLine: translatedInfo.cmd, Cwd: translatedInfo.cwd };
            }
            blocks.push({
                type: 'tool_use',
                id: callId,
                name: originalName,
                input: (0, utils_1.safeToolArgsObject)(originalArgs),
            });
        }
    }
    flushThoughtRun();
    return blocks;
}
function mapGeminiToAnthropic(geminiBody, modelName, stateKey = modelName) {
    const messages = [];
    const tracker = (0, utils_1.createToolCallTracker)('anthropic', shared_1.modelToolCallIds.get(stateKey));
    const pendingToolResults = [];
    const pendingToolResponseContent = [];
    const systemParts = [];
    const pushMessage = (role, rawBlocks) => {
        const blocks = rawBlocks.filter((block) => !(block.type === 'text' && (!block.text || block.text.length === 0)));
        if (blocks.length === 0)
            return;
        const prev = messages[messages.length - 1];
        if (prev && prev.role === role) {
            prev.content = [...toBlockArray(prev.content), ...blocks];
            return;
        }
        if (blocks.length === 1 && blocks[0].type === 'text' && typeof blocks[0].text === 'string') {
            messages.push({ role, content: blocks[0].text });
        }
        else {
            messages.push({ role, content: blocks });
        }
    };
    const flushToolResults = () => {
        const orphanedCalls = tracker.drainOrphanedCalls();
        if (!pendingToolResults.length && !pendingToolResponseContent.length && !orphanedCalls.length)
            return;
        for (const orphan of orphanedCalls) {
            pendingToolResults.push({
                type: 'tool_result',
                tool_use_id: orphan.id,
                content: '{"error":"Tool execution cancelled or missing result."}',
                is_error: true,
            });
        }
        pushMessage('user', [...pendingToolResults, ...pendingToolResponseContent]);
        pendingToolResults.length = 0;
        pendingToolResponseContent.length = 0;
    };
    if (geminiBody.systemInstruction?.parts) {
        (0, images_1.assertUserImageParts)(geminiBody.systemInstruction.parts, 'system');
        for (const part of geminiBody.systemInstruction.parts) {
            if (typeof part.text === 'string' && part.text.length > 0)
                systemParts.push(part.text);
        }
    }
    if (geminiBody.contents) {
        for (const item of geminiBody.contents) {
            if (!item.parts)
                continue;
            tracker.nextTurn();
            const rawRole = item.role || 'user';
            (0, images_1.assertUserImageParts)(item.parts, rawRole);
            if (rawRole === 'system' || rawRole === 'developer') {
                const text = item.parts
                    .filter((part) => !part.thought && typeof part.text === 'string' && part.text.length > 0)
                    .map((part) => part.text)
                    .join('\n\n');
                if (text)
                    systemParts.push(text);
                continue;
            }
            const normalizedRole = rawRole === 'model' || rawRole === 'assistant' ? 'assistant' : 'user';
            const hasFunctionCall = item.parts.some((p) => p.functionCall);
            const hasFunctionResponse = item.parts.some((p) => p.functionResponse);
            if (!hasFunctionResponse)
                flushToolResults();
            if (normalizedRole === 'assistant' && hasFunctionCall) {
                const contentBlocks = mapAssistantParts(item.parts, tracker);
                pushMessage('assistant', contentBlocks);
            }
            else if (hasFunctionResponse) {
                let resIdx = 0;
                for (const p of item.parts) {
                    if (!p.thought)
                        pendingToolResponseContent.push(...mapUserContentParts([p]));
                    if (p.functionResponse) {
                        // Tool media arrives as nested parts, not as top-level image parts.
                        const nestedContent = mapUserContentParts((0, images_1.nestedFunctionResponseParts)(p));
                        if (nestedContent.length)
                            pendingToolResponseContent.push(...nestedContent);
                        const funcName = p.functionResponse.name || '';
                        const resolved = tracker.resolveResponse(p.functionResponse.id, funcName, resIdx++);
                        const responseData = p.functionResponse.response;
                        let contentStr = '';
                        const translatedInfo = shared_1.translatedToolCalls.get(resolved.id) ||
                            (p.functionResponse.id ? shared_1.translatedToolCalls.get(p.functionResponse.id) : undefined);
                        if (translatedInfo) {
                            contentStr = (0, utils_1.formatTranslatedResponse)(translatedInfo, responseData);
                        }
                        else {
                            contentStr = typeof responseData === 'string' ? responseData : JSON.stringify(responseData ?? {});
                        }
                        if (resolved.paired) {
                            pendingToolResults.push({
                                type: 'tool_result',
                                tool_use_id: resolved.id,
                                content: contentStr,
                            });
                        }
                        else {
                            pendingToolResponseContent.push({
                                type: 'text',
                                text: `[Tool result (${funcName || 'tool'}): ${contentStr}]`,
                            });
                        }
                    }
                }
            }
            else if (normalizedRole === 'assistant') {
                const contentBlocks = mapAssistantParts(item.parts, tracker);
                pushMessage('assistant', contentBlocks);
            }
            else {
                const parts = mapUserContentParts(item.parts);
                if (parts.length > 0 && !parts.some((part) => part.type === 'image' || part.type === 'document')) {
                    const joined = parts.map((part) => part.text || '').filter((t) => t.length > 0).join('\n');
                    if (joined.length > 0)
                        pushMessage('user', [{ type: 'text', text: joined }]);
                }
                else {
                    pushMessage('user', parts);
                }
            }
        }
    }
    // Anthropic requires tool results before text, even when Gemini splits the results across items.
    flushToolResults();
    let breakpoints = 0;
    const systemText = systemParts.join('\n\n');
    let system;
    if (systemText.length > 0) {
        system = [{ type: 'text', text: systemText, cache_control: { type: 'ephemeral' } }];
        breakpoints += 1;
    }
    let tools;
    if (geminiBody.tools && Array.isArray(geminiBody.tools)) {
        const anthTools = mapGeminiToolsToAnthropic(geminiBody.tools);
        if (anthTools.length > 0) {
            if (breakpoints < MAX_ANTHROPIC_CACHE_BREAKPOINTS) {
                anthTools[anthTools.length - 1].cache_control = { type: 'ephemeral' };
                breakpoints += 1;
            }
            tools = anthTools;
        }
    }
    if (breakpoints < MAX_ANTHROPIC_CACHE_BREAKPOINTS) {
        for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].role !== 'user')
                continue;
            const blocks = toBlockArray(messages[i].content);
            if (blocks.length > 0) {
                blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: { type: 'ephemeral' } };
                messages[i].content = blocks;
                breakpoints += 1;
                break;
            }
        }
    }
    const genConfig = geminiBody.generationConfig;
    const thinkingConfig = genConfig?.thinkingConfig;
    const thinkingEnabled = Boolean(thinkingConfig &&
        ((typeof thinkingConfig.thinkingBudget === 'number' && thinkingConfig.thinkingBudget > 0) ||
            (typeof thinkingConfig.thinkingLevel === 'string' && thinkingConfig.thinkingLevel.toUpperCase() !== 'NONE')));
    const result = {
        model: modelName,
        messages,
        ...(system ? { system } : {}),
        max_tokens: genConfig?.maxOutputTokens ?? 16000,
    };
    if (!thinkingEnabled) {
        if (genConfig?.temperature !== undefined && genConfig?.temperature !== null) {
            result.temperature = genConfig.temperature;
        }
        if (genConfig?.topP !== undefined && genConfig?.topP !== null) {
            result.top_p = genConfig.topP;
        }
        if (genConfig?.topK !== undefined && genConfig?.topK !== null) {
            result.top_k = genConfig.topK;
        }
    }
    if (Array.isArray(genConfig?.stopSequences)) {
        const stops = genConfig.stopSequences.filter((s) => typeof s === 'string' && s.length > 0);
        if (stops.length > 0)
            result.stop_sequences = stops;
    }
    if (tools) {
        result.tools = tools;
        const fcConfig = geminiBody.toolConfig?.functionCallingConfig;
        if (fcConfig?.mode) {
            const mode = fcConfig.mode.toUpperCase();
            if (mode === 'AUTO')
                result.tool_choice = { type: 'auto' };
            else if (mode === 'NONE')
                result.tool_choice = { type: 'none' };
            else if (mode === 'ANY') {
                if (thinkingEnabled) {
                    result.tool_choice = { type: 'auto' };
                }
                else if (Array.isArray(fcConfig.allowedFunctionNames) && fcConfig.allowedFunctionNames.length === 1) {
                    result.tool_choice = { type: 'tool', name: fcConfig.allowedFunctionNames[0] };
                }
                else {
                    result.tool_choice = { type: 'any' };
                }
            }
        }
    }
    return result;
}
// ─── RESPONSE: Anthropic → Gemini ─────────────────────────────────────────
function buildToolFunctionCallPart(id, name, rawArgs, modelName, toolSchemas) {
    const resolvedName = (0, utils_1.resolveUndeclaredToolAlias)(name, toolSchemas);
    const modelTCIds = shared_1.modelToolCallIds.get(modelName) || {};
    modelTCIds[resolvedName] = id;
    shared_1.modelToolCallIds.set(modelName, modelTCIds);
    (0, shared_1.touchStateTimestamp)(shared_1.stateTimestamps.toolCallIds, modelName);
    const normalizedInput = (0, utils_1.normalizeToolArgs)(resolvedName, (0, utils_1.safeToolArgsObject)(rawArgs), toolSchemas);
    const translated = (0, utils_1.translateToolCallToNative)(resolvedName, normalizedInput, toolSchemas);
    if (translated.name !== resolvedName) {
        translated.args = (0, utils_1.normalizeToolArgs)(translated.name, translated.args, toolSchemas);
        shared_1.translatedToolCalls.set(id, {
            originalName: resolvedName,
            translatedName: translated.name,
            cmd: typeof normalizedInput.CommandLine === 'string' ? normalizedInput.CommandLine : '',
            cwd: typeof normalizedInput.Cwd === 'string' ? normalizedInput.Cwd : '',
        });
        (0, shared_1.touchStateTimestamp)(shared_1.stateTimestamps.translatedCalls, id);
    }
    return {
        functionCall: { name: translated.name, args: translated.args, id },
    };
}
function mapAnthropicToGemini(anthRes, modelName, toolSchemas) {
    const contentBlocks = anthRes.content || [];
    const parts = [];
    const functionCalls = [];
    for (const block of contentBlocks) {
        if (block.type === 'text' && block.text) {
            parts.push({ text: block.text });
        }
        else if (block.type === 'thinking' && (block.thinking || block.signature)) {
            parts.push({
                text: block.thinking || '',
                thought: true,
                ...(block.signature ? { thoughtSignature: block.signature } : {}),
            });
        }
        else if (block.type === 'redacted_thinking' && typeof block.data === 'string' && block.data) {
            parts.push({ thought: true, redactedThinking: block.data });
        }
        else if (block.type === 'tool_use') {
            functionCalls.push(buildToolFunctionCallPart(block.id || '', block.name || '', block.input, modelName, toolSchemas));
        }
    }
    const allParts = functionCalls.length > 0 ? [...parts, ...functionCalls] : parts;
    const finishReason = mapAnthropicStopReason(anthRes.stop_reason, functionCalls.length > 0 ? 'STOP' : 'OTHER');
    const modelVersion = (0, usageMetadata_1.normalizeModelVersion)(anthRes.model, modelName);
    return {
        candidates: [{ content: { parts: allParts, role: 'model' }, finishReason, index: 0 }],
        usageMetadata: mapAnthropicUsage(anthRes.usage),
        ...(modelVersion ? { modelVersion } : {}),
    };
}
// ─── STREAM CHUNK: Anthropic SSE → Gemini ─────────────────────────────────
function collectToolParts(context, modelName, toolSchemas) {
    return Object.values(context.toolCalls).map((tc) => {
        let args = {};
        try {
            args = (0, utils_1.safeToolArgsObject)(tc.arguments ? JSON.parse(tc.arguments) : {});
        }
        catch (e) {
            electron_log_1.default.debug('[Anthropic] Stream tool args parse fallback:', e.message);
            args = {};
        }
        return buildToolFunctionCallPart(tc.id, tc.name, args, modelName, toolSchemas);
    });
}
function buildStreamUsageFields(state) {
    return {
        ...(state.hasUsage
            ? {
                usageMetadata: mapAnthropicUsage({
                    input_tokens: state.inputTokens,
                    cache_read_input_tokens: state.cacheReadTokens,
                    cache_creation_input_tokens: state.cacheCreationTokens,
                    output_tokens: state.outputTokens,
                }),
            }
            : {}),
        ...(state.modelVersion ? { modelVersion: state.modelVersion } : {}),
    };
}
function mapAnthropicChunkToGemini(chunk, modelName, streamKey, toolSchemas) {
    const type = chunk.type;
    const streamId = streamKey || chunk.message?.id || 'anthropic_stream';
    if (type === 'message_stop' && finishedAnthropicStreams.has(streamId)) {
        finishedAnthropicStreams.delete(streamId);
        shared_1.activeStreamContexts.delete(streamId);
        return null;
    }
    if (type === 'message_start' || type === 'content_block_start' || type === 'content_block_delta') {
        finishedAnthropicStreams.delete(streamId);
    }
    if (!shared_1.activeStreamContexts.has(streamId)) {
        shared_1.activeStreamContexts.set(streamId, { accumulatedText: '', accumulatedReasoning: '', toolCalls: {} });
        (0, shared_1.touchStateTimestamp)(shared_1.stateTimestamps.streamCtx, streamId);
    }
    const context = shared_1.activeStreamContexts.get(streamId);
    const streamState = getAnthropicStreamState(context);
    if (type === 'message_start') {
        if (typeof chunk.message?.model === 'string' && chunk.message.model) {
            streamState.modelVersion = chunk.message.model;
        }
        const usage = chunk.message?.usage;
        if (usage) {
            streamState.hasUsage = true;
            if (typeof usage.input_tokens === 'number')
                streamState.inputTokens = usage.input_tokens;
            if (typeof usage.cache_read_input_tokens === 'number')
                streamState.cacheReadTokens = usage.cache_read_input_tokens;
            if (typeof usage.cache_creation_input_tokens === 'number') {
                streamState.cacheCreationTokens = usage.cache_creation_input_tokens;
            }
            if (typeof usage.output_tokens === 'number')
                streamState.outputTokens = usage.output_tokens;
        }
        return null;
    }
    if (type === 'content_block_start') {
        const block = chunk.content_block;
        const idx = chunk.index ?? 0;
        if (block?.type === 'tool_use') {
            const hasInitialInput = Boolean(block.input && typeof block.input === 'object' && !Array.isArray(block.input) && Object.keys(block.input).length > 0);
            context.toolCalls[idx] = {
                id: block.id || '',
                name: block.name || '',
                arguments: hasInitialInput ? JSON.stringify(block.input) : '',
            };
            if (hasInitialInput)
                streamState.initialInputBlocks.add(idx);
            return null;
        }
        if (block?.type === 'redacted_thinking' && typeof block.data === 'string' && block.data) {
            return {
                content: { parts: [{ thought: true, redactedThinking: block.data }], role: 'model' },
                finishReason: 'OTHER',
                index: 0,
            };
        }
        if (block?.type === 'thinking' && (block.thinking || block.signature)) {
            if (block.thinking)
                context.accumulatedReasoning += block.thinking;
            return {
                content: {
                    parts: [
                        {
                            text: block.thinking || '',
                            thought: true,
                            ...(block.signature ? { thoughtSignature: block.signature } : {}),
                        },
                    ],
                    role: 'model',
                },
                finishReason: 'OTHER',
                index: 0,
            };
        }
        return null;
    }
    if (type === 'content_block_delta') {
        const delta = chunk.delta;
        const idx = chunk.index ?? 0;
        if (delta?.type === 'text_delta') {
            const text = delta.text || '';
            if (!text)
                return null;
            context.accumulatedText += text;
            return { content: { parts: [{ text }], role: 'model' }, finishReason: 'OTHER', index: 0 };
        }
        if (delta?.type === 'thinking_delta') {
            const thinkingText = delta.thinking || '';
            if (!thinkingText)
                return null;
            context.accumulatedReasoning += thinkingText;
            return {
                content: { parts: [{ text: thinkingText, thought: true }], role: 'model' },
                finishReason: 'OTHER',
                index: 0,
            };
        }
        if (delta?.type === 'signature_delta') {
            const sig = delta.signature || '';
            if (!sig)
                return null;
            return {
                content: { parts: [{ text: '', thought: true, thoughtSignature: sig }], role: 'model' },
                finishReason: 'OTHER',
                index: 0,
            };
        }
        if (delta?.type === 'input_json_delta' || delta?.type === 'input_delta') {
            const partial = delta.partial_json || '';
            if (!partial)
                return null;
            if (context.toolCalls[idx]) {
                if (streamState.initialInputBlocks.has(idx)) {
                    // Replace pre-populated snapshot from content_block_start instead of concatenating two JSON objects.
                    context.toolCalls[idx].arguments = partial;
                    streamState.initialInputBlocks.delete(idx);
                }
                else {
                    context.toolCalls[idx].arguments += partial;
                }
            }
            return null;
        }
        return null;
    }
    if (type === 'message_delta') {
        if (chunk.usage) {
            streamState.hasUsage = true;
            if (typeof chunk.usage.input_tokens === 'number')
                streamState.inputTokens = chunk.usage.input_tokens;
            if (typeof chunk.usage.cache_read_input_tokens === 'number') {
                streamState.cacheReadTokens = chunk.usage.cache_read_input_tokens;
            }
            if (typeof chunk.usage.cache_creation_input_tokens === 'number') {
                streamState.cacheCreationTokens = chunk.usage.cache_creation_input_tokens;
            }
            if (typeof chunk.usage.output_tokens === 'number')
                streamState.outputTokens = chunk.usage.output_tokens;
        }
        const delta = chunk.delta;
        if (delta?.stop_reason) {
            const parts = delta.stop_reason === 'tool_use' || Object.keys(context.toolCalls).length > 0
                ? collectToolParts(context, modelName, toolSchemas)
                : [];
            const meta = buildStreamUsageFields(streamState);
            shared_1.activeStreamContexts.delete(streamId);
            markStreamFinished(streamId);
            return {
                content: { parts, role: 'model' },
                finishReason: mapAnthropicStopReason(delta.stop_reason, 'STOP'),
                index: 0,
                ...meta,
            };
        }
        return null;
    }
    if (type === 'message_stop') {
        const parts = Object.keys(context.toolCalls).length > 0 ? collectToolParts(context, modelName, toolSchemas) : [];
        const meta = buildStreamUsageFields(streamState);
        shared_1.activeStreamContexts.delete(streamId);
        return {
            content: { parts, role: 'model' },
            finishReason: 'STOP',
            index: 0,
            ...meta,
        };
    }
    return null;
}
//# sourceMappingURL=anthropic.js.map