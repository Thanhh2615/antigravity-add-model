/**
 * OpenAI/Ollama provider translator.
 * Handles Gemini ↔ OpenAI/Ollama request/response mapping and streaming chunks.
 */
import { readFileSync } from 'fs';

import log from 'electron-log';
import { assertUserImageParts, getImageSource, localFilePath, nestedFunctionResponseParts } from './images';
import {
  createToolCallTracker,
  decodeInlineTextData,
  formatTranslatedResponse,
  normalizeMimeBase,
  normalizeToolArgs,
  resolveUndeclaredToolAlias,
  safeToolArgsObject,
  sanitizeProviderToolSchema,
  ToolCallArgs,
  ToolSchemas,
  translateToolCallToNative,
} from './utils';
import {
  modelToolCallIds,
  modelReasoningContent,
  activeStreamContexts,
  translatedToolCalls,
  stateTimestamps,
  touchStateTimestamp,
  StreamContext,
} from '../shared';
import { extractOpenAIUsageMetadata, normalizeModelVersion, type GeminiUsageMetadata } from '../usageMetadata';

// ─── Types ────────────────────────────────────────────────────────────────

interface GeminiTool {
  functionDeclarations?: GeminiFunctionDeclaration[];
}

interface GeminiFunctionDeclaration {
  name: string;
  description?: string;
  parameters?: GeminiParameters;
  parametersJsonSchema?: Record<string, unknown>;
}

interface GeminiParameters {
  type: string;
  properties?: Record<string, unknown>;
}

interface OpenAITool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface GeminiContent {
  role?: string;
  parts?: GeminiPart[];
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: GeminiFunctionCall;
  functionResponse?: GeminiFunctionResponse;
  fileData?: { mimeType?: string; fileUri: string };
  inlineData?: { mimeType: string; data: string };
}

interface GeminiFunctionCall {
  name: string;
  args: Record<string, unknown>;
  id?: string;
}

interface GeminiFunctionResponse {
  name: string;
  response: unknown;
  id?: string;
  /** Media produced by the tool; the language server nests images here. */
  parts?: GeminiPart[];
}

interface GeminiRequestBody {
  stream?: boolean;
  systemInstruction?: { parts: GeminiPart[] };
  contents?: GeminiContent[];
  tools?: GeminiTool[];
  toolConfig?: {
    functionCallingConfig?: {
      mode?: string;
      allowedFunctionNames?: string[];
    };
  };
  generationConfig?: {
    temperature?: number;
    maxOutputTokens?: number;
    topP?: number;
    seed?: number;
    presencePenalty?: number;
    frequencyPenalty?: number;
    stopSequences?: string[];
    responseMimeType?: string;
    responseSchema?: Record<string, unknown>;
    responseJsonSchema?: Record<string, unknown>;
  };
}

type OpenAIContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

interface OpenAIMessage {
  role: string;
  content: string | OpenAIContentPart[] | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
}

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

type OpenAIToolChoice = 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };

type OpenAIResponseFormat =
  | { type: 'json_object' }
  | { type: 'json_schema'; json_schema: { name: string; schema: Record<string, unknown> } };

interface OpenAIRequestBody {
  model: string;
  messages: OpenAIMessage[];
  temperature?: number;
  top_p?: number;
  seed?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  stop?: string[];
  max_tokens?: number;
  max_completion_tokens?: number;
  tools?: OpenAITool[];
  tool_choice?: OpenAIToolChoice;
  response_format?: OpenAIResponseFormat;
  stream?: boolean;
  stream_options?: { include_usage: boolean };
}

interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
  reasoning_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
}

interface OpenAIResponse {
  id?: string;
  model?: string;
  choices?: OpenAIChoice[];
  usage?: OpenAIUsage;
}

interface OpenAIChoice {
  message?: {
    content?: string | null;
    reasoning_content?: string;
    reasoning?: string;
    tool_calls?: OpenAIToolCall[];
  };
  finish_reason?: string | null;
  delta?: {
    content?: string;
    reasoning_content?: string;
    reasoning?: string;
    tool_calls?: OpenAIToolCallDelta[];
    function_call?: { name?: string; arguments?: string };
  };
}

interface OpenAIToolCallDelta {
  index?: number;
  id?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface GeminiGenerateContentResponse {
  candidates: GeminiCandidate[];
  usageMetadata?: GeminiUsageMetadata;
  modelVersion?: string;
}

interface GeminiCandidate {
  content: {
    parts: GeminiPart[];
    role: string;
  };
  finishReason?: string;
  index: number;
  usageMetadata?: GeminiUsageMetadata;
  modelVersion?: string;
}
interface DSMLParsedResult {
  functionCalls: { name: string; args: Record<string, unknown> }[];
  cleanText: string;
}

interface CodeRange {
  start: number;
  end: number;
}

interface OpenAIStreamCursor {
  pos: number;
  inThink: boolean;
  justClosedThink: boolean;
  sawExplicitReasoning: boolean;
}

// ─── Shared Helpers ───────────────────────────────────────────────────────

function mapOpenAIFinishReason(reason: string | null | undefined, hasToolCalls = false): string {
  if (reason === 'length') return 'MAX_TOKENS';
  if (reason === 'content_filter') return 'SAFETY';
  if (reason === 'stop' || reason === 'tool_calls' || reason === 'function_call') return 'STOP';
  return hasToolCalls ? 'STOP' : 'OTHER';
}

/** Identify fenced code blocks (``` / ~~~) and inline backtick spans so markup inside code examples is ignored. */
function findCodeRanges(text: string): CodeRange[] {
  const ranges: CodeRange[] = [];
  let i = 0;
  while (i < text.length) {
    const atLineStart = i === 0 || text[i - 1] === '\n';
    if (atLineStart) {
      let linePrefix = i;
      while (linePrefix < text.length && text[linePrefix] === ' ') linePrefix++;
      const fenceChar = text[linePrefix];
      if ((fenceChar === '`' || fenceChar === '~') && linePrefix - i <= 3) {
        let len = 0;
        while (linePrefix + len < text.length && text[linePrefix + len] === fenceChar) len++;
        if (len >= 3) {
          const headerEnd = text.indexOf('\n', linePrefix + len);
          if (headerEnd < 0) {
            ranges.push({ start: i, end: text.length });
            break;
          }
          let search = headerEnd + 1;
          let closeEnd = text.length;
          while (search < text.length) {
            const nextNl = text.indexOf('\n', search);
            const lineEnd = nextNl >= 0 ? nextNl : text.length;
            const trimmed = text.slice(search, lineEnd).replace(/\r$/, '').trim();
            if (trimmed.length >= len && [...trimmed].every((c) => c === fenceChar)) {
              closeEnd = nextNl >= 0 ? nextNl + 1 : text.length;
              break;
            }
            if (nextNl < 0) break;
            search = nextNl + 1;
          }
          ranges.push({ start: i, end: closeEnd });
          i = closeEnd;
          continue;
        }
      }
    }

    if (text[i] === '`') {
      let tickLen = 0;
      while (i + tickLen < text.length && text[i + tickLen] === '`') tickLen++;
      const closeStart = findMatchingBackticks(text, i + tickLen, tickLen);
      if (closeStart >= 0) {
        ranges.push({ start: i, end: closeStart + tickLen });
        i = closeStart + tickLen;
        continue;
      }
      i += tickLen;
      continue;
    }
    i += 1;
  }
  return ranges;
}

function findMatchingBackticks(text: string, from: number, count: number): number {
  let idx = from;
  while (idx < text.length) {
    if (text[idx] === '`') {
      let run = 0;
      while (idx + run < text.length && text[idx + run] === '`') run++;
      if (run === count) return idx;
      idx += run;
    } else {
      idx += 1;
    }
  }
  return -1;
}

function isInsideCodeRange(index: number, ranges: CodeRange[]): boolean {
  for (const r of ranges) {
    if (index < r.start) return false;
    if (index >= r.start && index < r.end) return true;
  }
  return false;
}

function extractInlineThink(text: string): { reasoning: string; cleanText: string } {
  if (!text.includes('<think>')) return { reasoning: '', cleanText: text };
  const ranges = findCodeRanges(text);
  const thinkParts: string[] = [];
  let out = '';
  let pos = 0;
  let search = 0;

  while (search < text.length) {
    const open = text.indexOf('<think>', search);
    if (open < 0) break;
    if (isInsideCodeRange(open, ranges)) {
      search = open + 7;
      continue;
    }
    const contentStart = open + 7;
    const close = text.indexOf('</think>', contentStart);
    out += text.slice(pos, open);
    if (close < 0) {
      thinkParts.push(text.slice(contentStart));
      pos = text.length;
      break;
    }
    thinkParts.push(text.slice(contentStart, close));
    pos = close + 8;
    if (text.startsWith('\r\n', pos)) pos += 2;
    else if (text[pos] === '\n') pos += 1;
    search = pos;
  }
  out += text.slice(pos);
  return { reasoning: thinkParts.join(''), cleanText: out };
}

// ─── REQUEST: Gemini → OpenAI ──────────────────────────────────────────────

function mapUserContentParts(parts: GeminiPart[]): OpenAIContentPart[] {
  const content: OpenAIContentPart[] = [];
  for (const part of parts) {
    if (part.thought) continue;
    const image = getImageSource(part);
    if (image) {
      content.push({
        type: 'image_url',
        image_url: { url: image.type === 'url' ? image.url : `data:${image.media_type};base64,${image.data}` },
      });
    } else if (part.text) {
      content.push({ type: 'text', text: part.text });
    } else if (part.fileData) {
      const file = part.fileData;
      let text = `[File reference: ${file.fileUri} (${file.mimeType})]`;
      let url: URL | undefined;
      try {
        url = new URL(file.fileUri);
      } catch {
        // Preserve the existing reference fallback for non-image files.
      }
      if (url?.protocol === 'file:') {
        const localPath = localFilePath(url);
        try {
          text = `[File content from ${file.fileUri}]:\n${readFileSync(localPath, 'utf-8')}`;
        } catch {
          // Preserve the reference fallback for unreadable local text files.
        }
      }
      content.push({ type: 'text', text });
    } else if (part.inlineData) {
      const mime = normalizeMimeBase(part.inlineData.mimeType);
      const decoded = decodeInlineTextData(part.inlineData.mimeType, part.inlineData.data);
      if (decoded !== null) {
        content.push({ type: 'text', text: `[Attached file (${mime})]\n${decoded}` });
      } else {
        content.push({
          type: 'text',
          text: `[Inline data: ${part.inlineData.mimeType}, length: ${(part.inlineData.data || '').length} chars]`,
        });
      }
    }
  }
  return content;
}

function compactContent(parts: OpenAIContentPart[]): string | OpenAIContentPart[] {
  // Any image forces the parts array; otherwise a tool result would collapse to text.
  return parts.some((part) => part.type === 'image_url')
    ? parts
    : parts.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
}

function mapAssistantMessage(parts: GeminiPart[]): OpenAIMessage {
  let content = '';
  let reasoning = '';
  for (const part of parts) {
    if (part.thought) reasoning += part.text || '';
    else content += part.text || '';
  }
  // Replay reasoning from this history item for both ordinary and tool-call turns.
  return { role: 'assistant', content, ...(reasoning ? { reasoning_content: reasoning } : {}) };
}

function mapGeminiToolsToOpenAI(geminiTools: GeminiTool[]): OpenAITool[] {
  if (!geminiTools || !Array.isArray(geminiTools)) return [];
  const openaiTools: OpenAITool[] = [];
  for (const toolGroup of geminiTools) {
    if (toolGroup.functionDeclarations && Array.isArray(toolGroup.functionDeclarations)) {
      for (const func of toolGroup.functionDeclarations) {
        const declaration = func.parametersJsonSchema ?? func.parameters;
        const params = sanitizeProviderToolSchema(declaration ?? { type: 'object', properties: {} });
        openaiTools.push({
          type: 'function',
          function: {
            name: func.name,
            description: func.description || '',
            parameters: params,
          },
        });
      }
    }
  }
  return openaiTools;
}

export function mapGeminiToOpenAI(
  geminiBody: GeminiRequestBody,
  modelName: string,
  stateKey = modelName,
): OpenAIRequestBody {
  const messages: OpenAIMessage[] = [];
  const tracker = createToolCallTracker('openai', modelToolCallIds.get(stateKey));
  const pendingToolResponseContent: OpenAIContentPart[] = [];

  const flushToolExchange = () => {
    const orphanedCalls = tracker.drainOrphanedCalls();
    for (const orphan of orphanedCalls) {
      messages.push({
        role: 'tool',
        tool_call_id: orphan.id,
        content: '{"error":"Tool execution cancelled or missing result."}',
      });
    }
    if (!pendingToolResponseContent.length) return;
    messages.push({ role: 'user', content: compactContent([...pendingToolResponseContent]) });
    pendingToolResponseContent.length = 0;
  };

  if (geminiBody.systemInstruction?.parts) {
    assertUserImageParts(geminiBody.systemInstruction.parts, 'system');
    const systemText = geminiBody.systemInstruction.parts
      .map((p) => p.text || '')
      .filter((t) => t.length > 0)
      .join('\n\n');
    if (systemText) {
      messages.push({ role: 'system', content: systemText });
    }
  }

  if (geminiBody.contents) {
    for (const item of geminiBody.contents) {
      if (!item.parts) continue;
      tracker.nextTurn();
      const rawRole = item.role || 'user';
      assertUserImageParts(item.parts, rawRole);
      const hasFunctionCall = item.parts.some((p) => p.functionCall);
      const hasFunctionResponse = item.parts.some((p) => p.functionResponse);
      if (!hasFunctionResponse) flushToolExchange();

      if (hasFunctionCall && (rawRole === 'model' || rawRole === 'assistant')) {
        const toolCalls: OpenAIToolCall[] = [];
        let callIdx = 0;
        for (const p of item.parts) {
          if (p.functionCall) {
            const callId = tracker.registerCall(p.functionCall.id, p.functionCall.name, callIdx++);
            let originalName = p.functionCall.name;
            let originalArgs: unknown = p.functionCall.args;
            const translatedInfo =
              translatedToolCalls.get(callId) ||
              (p.functionCall.id ? translatedToolCalls.get(p.functionCall.id) : undefined);
            if (translatedInfo) {
              originalName = translatedInfo.originalName;
              originalArgs = { CommandLine: translatedInfo.cmd, Cwd: translatedInfo.cwd };
            }
            toolCalls.push({
              id: callId,
              type: 'function',
              function: {
                name: originalName,
                arguments:
                  typeof originalArgs === 'string'
                    ? originalArgs
                    : JSON.stringify(safeToolArgsObject(originalArgs)),
              },
            });
          }
        }
        const message = mapAssistantMessage(item.parts);
        message.content = message.content || null;
        message.tool_calls = toolCalls;
        messages.push(message);
      } else if (hasFunctionResponse) {
        let resIdx = 0;
        for (const p of item.parts) {
          if (!p.thought) pendingToolResponseContent.push(...mapUserContentParts([p]));
          if (p.functionResponse) {
            // Tool media arrives as nested parts, not as top-level image parts.
            // They cannot live in an OpenAI tool message, so forward them as a
            // native image in the user turn that accompanies the tool results.
            const nested = nestedFunctionResponseParts(p);
            if (nested.length) {
              const nestedContent = mapUserContentParts(nested);
              if (nestedContent.length) pendingToolResponseContent.push(...nestedContent);
            }
            const funcName = p.functionResponse.name || '';
            const resolved = tracker.resolveResponse(p.functionResponse.id, funcName, resIdx++);
            const responseData = p.functionResponse.response;
            let contentStr = '';
            const translatedInfo =
              translatedToolCalls.get(resolved.id) ||
              (p.functionResponse.id ? translatedToolCalls.get(p.functionResponse.id) : undefined);
            if (translatedInfo) {
              contentStr = formatTranslatedResponse(translatedInfo, responseData);
            } else {
              contentStr = typeof responseData === 'string' ? responseData : JSON.stringify(responseData ?? {});
            }
            if (resolved.paired) {
              messages.push({ role: 'tool', content: contentStr, tool_call_id: resolved.id });
            } else {
              pendingToolResponseContent.push({
                type: 'text',
                text: `[Tool result (${funcName || 'tool'}): ${contentStr}]`,
              });
            }
          }
        }
      } else {
        const role =
          rawRole === 'model' || rawRole === 'assistant'
            ? 'assistant'
            : rawRole === 'system' || rawRole === 'developer'
              ? 'system'
              : 'user';
        if (role === 'assistant') {
          messages.push(mapAssistantMessage(item.parts));
        } else {
          messages.push({ role, content: compactContent(mapUserContentParts(item.parts)) });
        }
      }
    }
  }
  // Keep feedback and reconcile unanswered calls after all tool results.
  flushToolExchange();

  const lowerName = modelName.toLowerCase();
  const isDeepSeekReasoner = /deepseek-reasoner/i.test(lowerName);

  // Replay preserved reasoning only when actual reasoning exists, or when deepseek-reasoner requires the key on tool turns.
  let lastAssistantIdx = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'assistant') lastAssistantIdx = i;
  }
  if (lastAssistantIdx >= 0 && !messages[lastAssistantIdx].reasoning_content) {
    const preservedReasoning = modelReasoningContent.get(stateKey) || '';
    if (preservedReasoning) messages[lastAssistantIdx].reasoning_content = preservedReasoning;
  }
  if (isDeepSeekReasoner) {
    for (const msg of messages) {
      if (msg.role === 'assistant' && msg.tool_calls?.length && msg.reasoning_content === undefined) {
        msg.reasoning_content = '';
      }
    }
  }

  const isThinkingModel = /thinking|reasoning/i.test(lowerName);
  const isReasoningModel = /(?:^|\/)o(?:1|3|4)(?:$|-)/i.test(lowerName);
  const is41Model = /(?:^|\/)(?:gpt-)?4\.1(?:$|-)/i.test(lowerName);
  const isGpt5PlusModel = /(?:^|\/)(?:gpt-)?[5-9](?:$|[.-])|(?:^|\/|-)codex(?:$|[.-])/i.test(lowerName);
  const needsCompletionTokens = isThinkingModel || isReasoningModel || is41Model || isGpt5PlusModel;
  const needsNoTemperature = isThinkingModel || isReasoningModel || isGpt5PlusModel;

  const genConfig = geminiBody.generationConfig;
  const maxTokens = genConfig?.maxOutputTokens ?? 4000;
  const payload: OpenAIRequestBody = {
    model: modelName,
    messages,
    ...(needsNoTemperature ? {} : { temperature: genConfig?.temperature ?? 0.7 }),
    ...(needsCompletionTokens ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
  };

  if (!needsNoTemperature && typeof genConfig?.topP === 'number') {
    payload.top_p = genConfig.topP;
  }
  if (typeof genConfig?.seed === 'number') payload.seed = genConfig.seed;
  if (typeof genConfig?.presencePenalty === 'number') payload.presence_penalty = genConfig.presencePenalty;
  if (typeof genConfig?.frequencyPenalty === 'number') payload.frequency_penalty = genConfig.frequencyPenalty;
  if (Array.isArray(genConfig?.stopSequences)) {
    const stops = genConfig.stopSequences.filter((s): s is string => typeof s === 'string' && s.length > 0);
    if (stops.length > 0) payload.stop = stops;
  }

  const responseSchema = genConfig?.responseJsonSchema ?? genConfig?.responseSchema;
  if (responseSchema && typeof responseSchema === 'object' && !Array.isArray(responseSchema)) {
    payload.response_format = {
      type: 'json_schema',
      json_schema: {
        name: 'response',
        schema: sanitizeProviderToolSchema(responseSchema),
      },
    };
  } else if (genConfig?.responseMimeType === 'application/json') {
    payload.response_format = { type: 'json_object' };
  }

  if (geminiBody.tools && Array.isArray(geminiBody.tools)) {
    const openaiTools = mapGeminiToolsToOpenAI(geminiBody.tools);
    if (openaiTools.length > 0) {
      payload.tools = openaiTools;
      const fcConfig = geminiBody.toolConfig?.functionCallingConfig;
      if (fcConfig?.mode) {
        const mode = fcConfig.mode.toUpperCase();
        if (mode === 'AUTO') payload.tool_choice = 'auto';
        else if (mode === 'NONE') payload.tool_choice = 'none';
        else if (mode === 'ANY') {
          if (Array.isArray(fcConfig.allowedFunctionNames) && fcConfig.allowedFunctionNames.length === 1) {
            payload.tool_choice = { type: 'function', function: { name: fcConfig.allowedFunctionNames[0] } };
          } else {
            payload.tool_choice = 'required';
          }
        }
      }
    }
  }

  if (geminiBody.stream === true) {
    payload.stream = true;
    payload.stream_options = { include_usage: true };
  }

  return payload;
}

// ─── RESPONSE: OpenAI → Gemini ─────────────────────────────────────────────

const DSML_PREFIXES = ['<DSML|', '<|DSML|', '<\uFF5CDSML\uFF5C'] as const;
const DSML_CANDIDATE_TAGS = [
  '<DSML|invoke',
  '<DSML|tool_calls',
  '<DSML|function_calls',
  '<|DSML|invoke',
  '<|DSML|tool_calls',
  '<|DSML|function_calls',
  '<\uFF5CDSML\uFF5Cinvoke',
  '<\uFF5CDSML\uFF5Ctool_calls',
  '<\uFF5CDSML\uFF5Cfunction_calls',
] as const;

function hasDsmlPrefix(text: string, startOffset: number): boolean {
  return DSML_PREFIXES.some((prefix) => text.includes(prefix, startOffset));
}

function parseDSMLToolCalls(text: string, startOffset = 0): DSMLParsedResult | null {
  try {
    if (!hasDsmlPrefix(text, startOffset)) return null;
    let rangeSource = text;
    let ranges = findCodeRanges(rangeSource);
    const invokeRegex = /<[|\uFF5C]?DSML[|\uFF5C]invoke name="([^"]+)">([\s\S]*?)<\/[|\uFF5C]?DSML[|\uFF5C]invoke>/g;
    invokeRegex.lastIndex = startOffset;
    const functionCalls: { name: string; args: Record<string, unknown> }[] = [];
    const matchedSpans: CodeRange[] = [];
    let invokeMatch: RegExpExecArray | null;
    while ((invokeMatch = invokeRegex.exec(text)) !== null) {
      if (isInsideCodeRange(invokeMatch.index, ranges)) continue;
      const invokeEnd = invokeMatch.index + invokeMatch[0].length;
      matchedSpans.push({ start: invokeMatch.index, end: invokeEnd });
      if (invokeMatch[0].includes('```') || invokeMatch[0].includes('~~~')) {
        rangeSource =
          rangeSource.slice(0, invokeMatch.index) +
          invokeMatch[0].replace(/[^\n]/g, ' ') +
          rangeSource.slice(invokeEnd);
        ranges = findCodeRanges(rangeSource);
      }
      const funcName = invokeMatch[1];
      const paramsBlock = invokeMatch[2];
      const args: Record<string, unknown> = {};
      const paramRegex =
        /<[|\uFF5C]?DSML[|\uFF5C]parameter name="([^"]+)"(?: string="([^"]+)")?>([\s\S]*?)<\/[|\uFF5C]?DSML[|\uFF5C]parameter>/g;
      let paramMatch: RegExpExecArray | null;
      while ((paramMatch = paramRegex.exec(paramsBlock)) !== null) {
        const paramName = paramMatch[1];
        let paramValue: unknown = paramMatch[3].trim();
        const isString = paramMatch[2] === 'true';
        if (!isString) {
          try {
            paramValue = JSON.parse(paramValue as string);
          } catch (e) {
            log.debug('[OpenAI] DSML param parse fallback:', (e as Error).message);
          }
        }
        args[paramName] = paramValue;
      }
      functionCalls.push({ name: funcName, args });
    }
    if (functionCalls.length === 0) return null;
    log.info(
      `[Proxy] Detected ${functionCalls.length} DSML tool call(s): ${functionCalls.map((f) => f.name).join(', ')}`,
    );
    let cleanText = text;
    // Strip matched DSML blocks outside code ranges from right to left.
    for (let i = matchedSpans.length - 1; i >= 0; i--) {
      cleanText = cleanText.slice(0, matchedSpans[i].start) + cleanText.slice(matchedSpans[i].end);
    }
    const wrapperRegex =
      /<[|\uFF5C]?DSML[|\uFF5C](?:tool_calls|function_calls)>[\s\S]*?<\/[|\uFF5C]?DSML[|\uFF5C](?:tool_calls|function_calls)>/g;
    wrapperRegex.lastIndex = startOffset;
    let wrapperMatch: RegExpExecArray | null;
    const wrapperSpans: CodeRange[] = [];
    const cleanRanges = findCodeRanges(cleanText);
    while ((wrapperMatch = wrapperRegex.exec(cleanText)) !== null) {
      if (!isInsideCodeRange(wrapperMatch.index, cleanRanges)) {
        wrapperSpans.push({ start: wrapperMatch.index, end: wrapperMatch.index + wrapperMatch[0].length });
      }
    }
    for (let i = wrapperSpans.length - 1; i >= 0; i--) {
      cleanText = cleanText.slice(0, wrapperSpans[i].start) + cleanText.slice(wrapperSpans[i].end);
    }
    cleanText = cleanText.slice(startOffset).trim();
    return { functionCalls, cleanText };
  } catch (e) {
    log.error('[Proxy] Failed to parse DSML tool calls:', e);
    return null;
  }
}

function buildDsmlFunctionCallPart(
  name: string,
  rawArgs: Record<string, unknown>,
  toolSchemas?: ToolSchemas,
): GeminiPart {
  const resolvedName = resolveUndeclaredToolAlias(name, toolSchemas);
  const args = normalizeToolArgs(resolvedName, rawArgs, toolSchemas);
  const translated = translateToolCallToNative(resolvedName, args, toolSchemas);
  return { functionCall: { name: translated.name, args: translated.args } };
}

function buildMappedFunctionCallPart(
  id: string,
  name: string,
  rawArgs: unknown,
  modelName: string,
  toolSchemas?: ToolSchemas,
): GeminiPart {
  const resolvedName = resolveUndeclaredToolAlias(name, toolSchemas);
  let args: ToolCallArgs;
  try {
    args = safeToolArgsObject(
      typeof rawArgs === 'string' ? (rawArgs.trim() ? JSON.parse(rawArgs) : {}) : rawArgs,
    ) as ToolCallArgs;
  } catch (e) {
    log.debug('[OpenAI] Tool call args parse fallback:', (e as Error).message);
    args = {};
  }
  args = normalizeToolArgs(resolvedName, args, toolSchemas) as ToolCallArgs;
  const modelTCIds = modelToolCallIds.get(modelName) || {};
  modelTCIds[resolvedName] = id;
  modelToolCallIds.set(modelName, modelTCIds);
  touchStateTimestamp(stateTimestamps.toolCallIds, modelName);

  const translated = translateToolCallToNative(resolvedName, args, toolSchemas);
  if (translated.name !== resolvedName) {
    translated.args = normalizeToolArgs(translated.name, translated.args, toolSchemas);
    translatedToolCalls.set(id, {
      originalName: resolvedName,
      translatedName: translated.name,
      cmd: args.CommandLine || '',
      cwd: args.Cwd || '',
    });
    touchStateTimestamp(stateTimestamps.translatedCalls, id);
  }
  return {
    functionCall: {
      name: translated.name,
      args: translated.args,
      ...(id ? { id } : {}),
    },
  };
}

export function mapOpenAIToGemini(
  openAiRes: OpenAIResponse,
  modelName: string,
  toolSchemas?: ToolSchemas,
): GeminiGenerateContentResponse {
  const choice = openAiRes.choices?.[0];
  let reasoning = choice?.message?.reasoning_content || choice?.message?.reasoning || '';
  let contentText = choice?.message?.content || '';
  if (!reasoning.trim() && contentText) {
    const extracted = extractInlineThink(contentText);
    if (extracted.reasoning) {
      reasoning = reasoning ? reasoning + extracted.reasoning : extracted.reasoning;
      contentText = extracted.cleanText;
    }
  }
  const usageMetadata =
    extractOpenAIUsageMetadata(openAiRes.usage) ?? {
      promptTokenCount: 0,
      candidatesTokenCount: 0,
      totalTokenCount: 0,
    };
  const modelVersion = normalizeModelVersion(openAiRes.model, modelName);

  if (choice?.message?.tool_calls && choice.message.tool_calls.length > 0) {
    const parts: GeminiPart[] = choice.message.tool_calls.map((tc) =>
      buildMappedFunctionCallPart(tc.id, tc.function.name, tc.function.arguments, modelName, toolSchemas),
    );
    if (contentText) parts.unshift({ text: contentText });
    if (reasoning) parts.unshift({ text: reasoning, thought: true });
    return {
      candidates: [
        {
          content: { parts, role: 'model' },
          finishReason: mapOpenAIFinishReason(choice.finish_reason, true),
          index: 0,
        },
      ],
      usageMetadata,
      ...(modelVersion ? { modelVersion } : {}),
    };
  }

  const dsml = parseDSMLToolCalls(contentText);
  if (dsml && dsml.functionCalls.length > 0) {
    const parts: GeminiPart[] = dsml.functionCalls.map((fc) =>
      buildDsmlFunctionCallPart(fc.name, fc.args, toolSchemas),
    );
    if (dsml.cleanText) parts.unshift({ text: dsml.cleanText });
    if (reasoning) parts.unshift({ text: reasoning, thought: true });
    return {
      candidates: [
        {
          content: { parts, role: 'model' },
          finishReason: mapOpenAIFinishReason(choice?.finish_reason, true),
          index: 0,
        },
      ],
      usageMetadata,
      ...(modelVersion ? { modelVersion } : {}),
    };
  }

  const parts: GeminiPart[] = [];
  if (reasoning) parts.push({ text: reasoning, thought: true });
  if (contentText) parts.push({ text: contentText });
  return {
    candidates: [
      {
        content: { parts, role: 'model' },
        finishReason: mapOpenAIFinishReason(choice?.finish_reason, false),
        index: 0,
      },
    ],
    usageMetadata,
    ...(modelVersion ? { modelVersion } : {}),
  };
}

// ─── STREAM CHUNK: OpenAI → Gemini ────────────────────────────────────────

const streamCursors = new WeakMap<StreamContext, OpenAIStreamCursor>();
const lastToolCallIndices = new WeakMap<StreamContext, number>();

function getStreamCursor(context: StreamContext): OpenAIStreamCursor {
  let cursor = streamCursors.get(context);
  if (!cursor) {
    cursor = { pos: 0, inThink: false, justClosedThink: false, sawExplicitReasoning: false };
    streamCursors.set(context, cursor);
  }
  return cursor;
}

function nextToolIndex(context: StreamContext): number {
  const keys = Object.keys(context.toolCalls).map(Number).filter(Number.isFinite);
  return keys.length > 0 ? Math.max(...keys) + 1 : 0;
}

function resolveDeltaToolIndex(context: StreamContext, tc: OpenAIToolCallDelta, batchSize: number): number {
  if (typeof tc.index === 'number') return tc.index;
  if (tc.id) {
    const existingKey = Object.keys(context.toolCalls).find((key) => context.toolCalls[Number(key)].id === tc.id);
    if (existingKey !== undefined) return Number(existingKey);
    return nextToolIndex(context);
  }
  const lastIdx = lastToolCallIndices.get(context);
  if (tc.function?.name && lastIdx !== undefined && context.toolCalls[lastIdx]?.name) {
    const prevArgs = context.toolCalls[lastIdx].arguments.trim();
    if (batchSize > 1 || (prevArgs.startsWith('{') && prevArgs.endsWith('}'))) {
      return nextToolIndex(context);
    }
  }
  return lastIdx ?? 0;
}

function trailingTagHoldLength(tail: string, allowThink: boolean): number {
  const candidates = allowThink ? [...DSML_PREFIXES, '<think>'] : [...DSML_PREFIXES];
  let best = 0;
  for (const tag of candidates) {
    const maxLen = Math.min(tail.length, tag.length - 1);
    for (let len = maxLen; len > best; len--) {
      if (tail.endsWith(tag.slice(0, len))) {
        best = len;
        break;
      }
    }
  }
  return best;
}

function isPotentialDsmlStart(tail: string, terminal: boolean): boolean {
  if (terminal) return false;
  return DSML_CANDIDATE_TAGS.some((tag) => tail.startsWith(tag) || tag.startsWith(tail));
}

function takeStreamSegments(context: StreamContext, terminal: boolean): GeminiPart[] {
  const cursor = getStreamCursor(context);
  const text = context.accumulatedText;
  const allowInlineThink = !cursor.sawExplicitReasoning;
  const segments: GeminiPart[] = [];

  const pushSegment = (segmentText: string, thought: boolean) => {
    if (!segmentText) return;
    if (thought) {
      context.accumulatedReasoning += segmentText;
      segments.push({ text: segmentText, thought: true });
    } else {
      segments.push({ text: segmentText });
    }
  };

  while (cursor.pos < text.length || (cursor.justClosedThink && terminal)) {
    if (cursor.justClosedThink) {
      if (cursor.pos >= text.length) {
        if (terminal) cursor.justClosedThink = false;
        break;
      }
      if (text.startsWith('\r\n', cursor.pos)) cursor.pos += 2;
      else if (text[cursor.pos] === '\n') cursor.pos += 1;
      cursor.justClosedThink = false;
      continue;
    }

    if (cursor.inThink) {
      const closeIdx = text.indexOf('</think>', cursor.pos);
      if (closeIdx >= 0) {
        pushSegment(text.slice(cursor.pos, closeIdx), true);
        cursor.pos = closeIdx + 8;
        cursor.inThink = false;
        cursor.justClosedThink = true;
        continue;
      }
      if (terminal) {
        pushSegment(text.slice(cursor.pos), true);
        cursor.pos = text.length;
        break;
      }
      const closeTag = '</think>';
      let hold = 0;
      for (let len = Math.min(text.length - cursor.pos, closeTag.length - 1); len > 0; len--) {
        if (text.endsWith(closeTag.slice(0, len))) {
          hold = len;
          break;
        }
      }
      const end = text.length - hold;
      pushSegment(text.slice(cursor.pos, end), true);
      cursor.pos = end;
      break;
    }

    const ranges = findCodeRanges(text);
    let scan = cursor.pos;
    let stopPos = text.length;
    let enteredThink = false;

    while (scan < text.length) {
      const lt = text.indexOf('<', scan);
      if (lt < 0) break;
      if (isInsideCodeRange(lt, ranges)) {
        scan = lt + 1;
        continue;
      }
      const tail = text.slice(lt);
      if (allowInlineThink && tail.startsWith('<think>')) {
        pushSegment(text.slice(cursor.pos, lt), false);
        cursor.pos = lt + 7;
        cursor.inThink = true;
        enteredThink = true;
        break;
      }
      const matchedPrefix = DSML_PREFIXES.find((prefix) => tail.startsWith(prefix));
      if (matchedPrefix) {
        if (isPotentialDsmlStart(tail, terminal)) {
          stopPos = lt;
          break;
        }
        scan = lt + matchedPrefix.length;
        continue;
      }
      if (!terminal) {
        const hold = trailingTagHoldLength(text.slice(cursor.pos), allowInlineThink);
        if (hold > 0 && lt === text.length - hold) {
          stopPos = lt;
          break;
        }
      }
      scan = lt + 1;
    }

    if (enteredThink) continue;
    pushSegment(text.slice(cursor.pos, stopPos), false);
    cursor.pos = stopPos;
    break;
  }

  return segments;
}

function coalesceAdjacentTextParts(parts: GeminiPart[]): GeminiPart[] {
  const merged: GeminiPart[] = [];
  for (const part of parts) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      typeof prev.text === 'string' &&
      typeof part.text === 'string' &&
      !prev.functionCall &&
      !part.functionCall &&
      !prev.functionResponse &&
      !part.functionResponse &&
      !prev.inlineData &&
      !part.inlineData &&
      !prev.fileData &&
      !part.fileData &&
      Boolean(prev.thought) === Boolean(part.thought)
    ) {
      prev.text += part.text;
    } else {
      merged.push({ ...part });
    }
  }
  return merged;
}

export function mapOpenAIChunkToGemini(
  chunk: OpenAIResponse,
  modelName: string,
  streamKey?: string,
  toolSchemas?: ToolSchemas,
): GeminiCandidate | null {
  const usageMetadata = extractOpenAIUsageMetadata(chunk.usage);
  const modelVersion = typeof chunk.model === 'string' && chunk.model ? chunk.model : undefined;
  const choice = chunk.choices?.[0];

  if (!choice) {
    if (!usageMetadata) return null;
    return {
      content: { parts: [], role: 'model' },
      index: 0,
      usageMetadata,
      ...(modelVersion ? { modelVersion } : {}),
    };
  }

  const delta = choice.delta;
  const streamId = streamKey || chunk.id || 'default_stream';

  if (!activeStreamContexts.has(streamId)) {
    activeStreamContexts.set(streamId, { accumulatedText: '', accumulatedReasoning: '', toolCalls: {} });
    touchStateTimestamp(stateTimestamps.streamCtx, streamId);
  }
  const context = activeStreamContexts.get(streamId)!;
  const cursor = getStreamCursor(context);

  if (delta?.tool_calls && Array.isArray(delta.tool_calls)) {
    for (const tc of delta.tool_calls) {
      const idx = resolveDeltaToolIndex(context, tc, delta.tool_calls.length);
      lastToolCallIndices.set(context, idx);
      if (!context.toolCalls[idx]) context.toolCalls[idx] = { id: '', name: '', arguments: '' };
      if (tc.id) context.toolCalls[idx].id = tc.id;
      if (tc.function?.name) context.toolCalls[idx].name += tc.function.name;
      if (tc.function?.arguments) context.toolCalls[idx].arguments += tc.function.arguments;
    }
  } else if (delta?.function_call) {
    if (!context.toolCalls[0]) context.toolCalls[0] = { id: 'call_0', name: '', arguments: '' };
    if (delta.function_call.name) context.toolCalls[0].name += delta.function_call.name;
    if (delta.function_call.arguments) context.toolCalls[0].arguments += delta.function_call.arguments;
  }

  const finishReason = choice.finish_reason;
  const completed =
    finishReason === 'stop' ||
    finishReason === 'length' ||
    finishReason === 'content_filter' ||
    finishReason === 'tool_calls' ||
    finishReason === 'function_call';

  if (delta?.content) context.accumulatedText += delta.content;
  const reasoning = delta?.reasoning_content || delta?.reasoning || '';
  if (reasoning) {
    if (reasoning.trim().length > 0) cursor.sawExplicitReasoning = true;
    context.accumulatedReasoning += reasoning;
  }

  const completionParts: GeminiPart[] = reasoning ? [{ text: reasoning, thought: true }] : [];
  completionParts.push(...takeStreamSegments(context, false));

  if (completed && !cursor.inThink && Object.keys(context.toolCalls).length === 0) {
    const dsml = parseDSMLToolCalls(context.accumulatedText, cursor.pos);
    if (dsml && dsml.functionCalls.length > 0) {
      if (dsml.cleanText) {
        const extracted = cursor.sawExplicitReasoning ? { reasoning: '', cleanText: dsml.cleanText } : extractInlineThink(dsml.cleanText);
        if (extracted.reasoning) completionParts.push({ text: extracted.reasoning, thought: true });
        if (extracted.cleanText) completionParts.push({ text: extracted.cleanText });
      }
      for (const fc of dsml.functionCalls) {
        completionParts.push(buildDsmlFunctionCallPart(fc.name, fc.args, toolSchemas));
      }
      activeStreamContexts.delete(streamId);
      return {
        content: { parts: coalesceAdjacentTextParts(completionParts), role: 'model' },
        finishReason: mapOpenAIFinishReason(finishReason, true),
        index: 0,
        ...(usageMetadata ? { usageMetadata } : {}),
        ...(modelVersion ? { modelVersion } : {}),
      };
    }
  }

  if (completed) {
    completionParts.push(...takeStreamSegments(context, true));
    const pendingToolCalls = Object.values(context.toolCalls).filter((tc) => Boolean(tc.name));
    const toolParts = pendingToolCalls.map((tc) =>
      buildMappedFunctionCallPart(tc.id, tc.name, tc.arguments, modelName, toolSchemas),
    );
    activeStreamContexts.delete(streamId);
    return {
      content: { parts: [...coalesceAdjacentTextParts(completionParts), ...toolParts], role: 'model' },
      finishReason: mapOpenAIFinishReason(finishReason, toolParts.length > 0),
      index: 0,
      ...(usageMetadata ? { usageMetadata } : {}),
      ...(modelVersion ? { modelVersion } : {}),
    };
  }

  if (completionParts.length > 0 || usageMetadata) {
    return {
      content: { parts: coalesceAdjacentTextParts(completionParts), role: 'model' },
      finishReason: 'OTHER',
      index: 0,
      ...(usageMetadata ? { usageMetadata } : {}),
      ...(modelVersion ? { modelVersion } : {}),
    };
  }

  return null;
}

export { mapGeminiToolsToOpenAI };
