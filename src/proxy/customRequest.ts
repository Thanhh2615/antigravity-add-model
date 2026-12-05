import * as http from 'http';
import * as https from 'https';
import * as zlib from 'zlib';
import { PassThrough, type Readable, type Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { createHash, randomUUID } from 'crypto';
import { StringDecoder } from 'string_decoder';
import type { CustomModel } from '../proxy';
import { describeOpencodeAccessError, isOpencodeEndpoint, resolveApiFormat, type ApiFormat } from '../providers';
import {
  acquireGoogleAccount,
  googleAccountEndpoint,
  GoogleAccountError,
  GoogleAccountLease,
  GOOGLE_CLOUD_CODE_USER_AGENT,
} from '../googleAccounts';
import { classifyGoogleRateLimit, type GoogleRateLimitDecision } from '../googlePoolPolicy';
import { describeGoogleAccessError } from '../googleAccessErrors';
import { beginDiagnosticRequest } from '../diagnostics';
import * as registry from './registry';
import { CircuitBreaker, type CircuitPermit } from './circuitBreaker';
import {
  appendModelSystemPrompt,
  applyRequestOptions,
  GeminiBody,
  isAntigravityCompactionRequest,
  parseRetryAfter,
  trimContext,
} from './requestOptions';
import { activeStreamContexts, modelReasoningContent, modelToolCallIds, stateTimestamps } from './shared';
import { collectToolSchemas } from './translators/utils';
import { collectArtifactContext } from './artifactMetadata';
import { omitUnsupportedToolImages } from './translators/images';
import { detectModelCapabilities, hasActiveReasoningEffort } from './modelUtils';
import { subagentRouting, SubagentRoutingError, type SubagentRoutingContext } from './subagentRouting';
import { resolveConfiguredSubagentModel } from './subagentModels';
import { isGoogleQuotaFailure } from './googlePoolFailover';
import { reasoningReplayCache } from './reasoningReplay';
import {
  createStreamTelemetry,
  normalizeModelVersion,
  type StreamResponseMetadata,
} from './usageMetadata';

export interface PreparedSubagentRequestInput {
  body: GeminiBody;
  context: SubagentRoutingContext;
  modelName?: string;
}

const circuits = new CircuitBreaker();
const controllers = new Set<AbortController>();
const COMPAT_OPT_OUT_MAX = 256;
const streamUsageOptOut = new Set<string>();
const promptCacheKeyOptOut = new Set<string>();
const PROMPT_CACHE_KEY_DOMAIN = 'antigravity-add-model:openai-prompt-cache-key:v1';
const FALLBACK_FINGERPRINT_CHAR_LIMIT = 16_384;
const MAX_FINGERPRINT_CONTENTS = 16;
const MAX_FINGERPRINT_PARTS = 64;
const MAX_FINGERPRINT_DEPTH = 6;
const MAX_FINGERPRINT_NODES = 128;
const MAX_MEDIA_MIME_CHARS = 128;
const MAX_MEDIA_SAMPLE_CHARS = 512;

function compatOptOutKey(apiUrl: string, externalModelName: string): string {
  return `${apiUrl}\0${externalModelName}`;
}
function hasCompatFieldUnsupported(cache: Set<string>, key: string): boolean {
  if (!cache.has(key)) return false;
  cache.delete(key);
  cache.add(key);
  return true;
}
function markCompatFieldUnsupported(cache: Set<string>, key: string): void {
  if (cache.has(key)) cache.delete(key);
  cache.add(key);
  if (cache.size > COMPAT_OPT_OUT_MAX) {
    const oldest = cache.values().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function nonEmptyTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function nonBlankString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function getLabelCascadeId(body: GeminiBody): string | undefined {
  const labels = body.labels;
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return undefined;
  return nonEmptyTrimmedString((labels as Record<string, unknown>).cascade_id);
}

function isInitialUserContent(item: { role?: string; parts?: { functionResponse?: unknown }[] } | undefined): boolean {
  if (!item || (item.role !== undefined && item.role !== 'user')) return false;
  return Array.isArray(item.parts) && item.parts.some((part) => part && !part.functionResponse);
}

function feedBoundedCustomValue(
  value: unknown,
  feed: (tag: string, text: string) => void,
  budget: { nodes: number; remaining: () => number },
  seen: WeakSet<object>,
  depth: number,
): void {
  if (budget.remaining() <= 0 || budget.nodes <= 0 || depth > MAX_FINGERPRINT_DEPTH) return;
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (value.trim().length > 0) feed('str', value);
    return;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    feed('prim', String(value));
    return;
  }
  if (typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  budget.nodes -= 1;
  if (Array.isArray(value)) {
    const limit = Math.min(value.length, MAX_FINGERPRINT_PARTS);
    for (let i = 0; i < limit && budget.remaining() > 0 && budget.nodes > 0; i++) {
      feedBoundedCustomValue(value[i], feed, budget, seen, depth + 1);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const limit = Math.min(keys.length, MAX_FINGERPRINT_PARTS);
  for (let i = 0; i < limit && budget.remaining() > 0 && budget.nodes > 0; i++) {
    const key = keys[i];
    const entry = record[key];
    if (entry === undefined) continue;
    if (typeof entry === 'string' && entry.trim().length === 0) continue;
    feed('key', key);
    feedBoundedCustomValue(entry, feed, budget, seen, depth + 1);
  }
}

function fingerprintUserParts(parts: readonly unknown[]): string | undefined {
  const hash = createHash('sha256');
  let remaining = FALLBACK_FINGERPRINT_CHAR_LIMIT;
  let hasSignal = false;
  const feed = (tag: string, value: string): void => {
    if (remaining <= 0 || !value) return;
    const slice = value.slice(0, remaining);
    remaining -= slice.length;
    hash.update(tag);
    hash.update('\0');
    hash.update(slice);
    hash.update('\0');
    hasSignal = true;
  };
  const limit = Math.min(parts.length, MAX_FINGERPRINT_PARTS);
  for (let i = 0; i < limit && remaining > 0; i++) {
    const rawPart = parts[i];
    if (!rawPart || typeof rawPart !== 'object' || Array.isArray(rawPart)) continue;
    const part = rawPart as Record<string, unknown>;
    if (typeof part.text === 'string') {
      if (part.text.trim().length > 0) feed('text', part.text);
      if (Object.keys(part).every((key) => key === 'text' || key === 'thought')) continue;
    }
    if (part.inlineData && typeof part.inlineData === 'object' && !Array.isArray(part.inlineData)) {
      const inline = part.inlineData as { mimeType?: unknown; data?: unknown };
      const mime = typeof inline.mimeType === 'string' ? inline.mimeType.slice(0, MAX_MEDIA_MIME_CHARS) : '';
      const data = typeof inline.data === 'string' ? inline.data : '';
      if (mime || data) feed('inlineData', `${mime}:${data.length}:${data.slice(0, MAX_MEDIA_SAMPLE_CHARS)}`);
      continue;
    }
    if (part.fileData && typeof part.fileData === 'object' && !Array.isArray(part.fileData)) {
      const file = part.fileData as { mimeType?: unknown; fileUri?: unknown };
      const mime = typeof file.mimeType === 'string' ? file.mimeType.slice(0, MAX_MEDIA_MIME_CHARS) : '';
      const uri = typeof file.fileUri === 'string' ? file.fileUri : '';
      if (mime || uri) feed('fileData', `${mime}:${uri.length}:${uri.slice(0, MAX_MEDIA_SAMPLE_CHARS)}`);
      continue;
    }
    const budget = { nodes: MAX_FINGERPRINT_NODES, remaining: () => remaining };
    feedBoundedCustomValue(part, feed, budget, new WeakSet<object>(), 0);
  }
  return hasSignal ? hash.digest('hex') : undefined;
}

function fingerprintInitialUserMessage(body: GeminiBody): string | undefined {
  const contents = body.contents;
  if (!Array.isArray(contents) || contents.length === 0) return undefined;
  const maxItems = Math.min(contents.length, MAX_FINGERPRINT_CONTENTS);
  for (let i = 0; i < maxItems; i++) {
    const item = contents[i];
    if (!isInitialUserContent(item)) continue;
    const digest = fingerprintUserParts(item.parts || []);
    if (digest) return digest;
  }
  for (let i = 0; i < maxItems; i++) {
    const item = contents[i];
    if (
      !item ||
      (item.role !== undefined && item.role !== 'user') ||
      !Array.isArray(item.parts) ||
      item.parts.length === 0
    ) {
      continue;
    }
    const digest = fingerprintUserParts(item.parts);
    if (digest) return digest;
  }
  return undefined;
}

function resolvePromptCacheIdentity(body: GeminiBody): [string, string] | undefined {
  const cascadeId = getLabelCascadeId(body);
  if (cascadeId) return ['cascade_id', cascadeId];
  const conversationId = nonEmptyTrimmedString(body.conversationId);
  if (conversationId) return ['conversationId', conversationId];
  const sessionId = nonEmptyTrimmedString(body.sessionId);
  if (sessionId) return ['sessionId', sessionId];
  const fallback = fingerprintInitialUserMessage(body);
  return fallback ? ['first_user', fallback] : undefined;
}

function formatUuidV5FromDigest(digest: Buffer): string {
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function deriveOpenAIPromptCacheKey(
  body: GeminiBody,
  apiUrl: string,
  externalModelName: string,
): string | undefined {
  const identity = resolvePromptCacheIdentity(body);
  if (!identity) return undefined;
  const digest = createHash('sha256')
    .update(JSON.stringify([PROMPT_CACHE_KEY_DOMAIN, apiUrl, externalModelName, identity[0], identity[1]]))
    .digest();
  return formatUuidV5FromDigest(digest);
}

function isUnknownParameterErrorBody(errorBody: string): boolean {
  return (
    /\bprompt_cache_key\b/i.test(errorBody) ||
    /\b(?:unknown|unrecognized|unsupported|unexpected|extraneous|disallowed|forbidden)\s+(?:parameter|field|argument|property|key|input|keyword)/i.test(
      errorBody,
    ) ||
    /extra\s+(?:inputs|fields|parameters|properties)\s+(?:are\s+)?not\s+(?:permitted|allowed)/i.test(errorBody) ||
    /additional\s+properties\s+(?:are\s+)?not\s+allowed/i.test(errorBody) ||
    /unrecognized\s+request\s+argument/i.test(errorBody)
  );
}
const counts = {
  requests: 0,
  active: 0,
  succeeded: 0,
  failed: 0,
  cancelled: 0,
  upstreamAttempts: 0,
  retries: 0,
  fallbacks: 0,
  circuitSkips: 0,
  accountSwitches: 0,
};
export function getProxyMetrics() {
  return { ...counts, circuits: circuits.snapshot() };
}
export function stopCustomRequests(): void {
  for (const controller of controllers) controller.abort();
  reasoningReplayCache.clear();
  streamUsageOptOut.clear();
  promptCacheKeyOptOut.clear();
}

function defaultRpcStatus(httpStatus: number): string {
  if (httpStatus === 400 || httpStatus === 413 || httpStatus === 422) return 'INVALID_ARGUMENT';
  if (httpStatus === 401) return 'UNAUTHENTICATED';
  if (httpStatus === 403) return 'PERMISSION_DENIED';
  if (httpStatus === 404) return 'NOT_FOUND';
  if (httpStatus === 408 || httpStatus === 504) return 'DEADLINE_EXCEEDED';
  if (httpStatus === 409) return 'FAILED_PRECONDITION';
  if (httpStatus === 429) return 'RESOURCE_EXHAUSTED';
  if (httpStatus === 500) return 'INTERNAL';
  if (httpStatus === 502 || httpStatus === 503) return 'UNAVAILABLE';
  return httpStatus >= 500 ? 'UNAVAILABLE' : 'INVALID_ARGUMENT';
}

class UpstreamError extends Error {
  readonly rpcStatus: string;
  constructor(
    message: string,
    readonly status = 502,
    readonly retryable = true,
    readonly retryAfter = 0,
    readonly mayFallback = true,
    readonly googleRateLimit?: GoogleRateLimitDecision,
    rpcStatus?: string,
    readonly errorReason?: string,
  ) {
    super(message);
    this.rpcStatus = rpcStatus ?? defaultRpcStatus(status);
  }
}

function rpcErrorDetails(error: UpstreamError): Record<string, unknown>[] {
  const details: Record<string, unknown>[] = [];
  if (error.errorReason) {
    details.push({
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: error.errorReason,
      domain: 'antigravity.local',
    });
  } else if (error.status === 429) {
    details.push({
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: error.googleRateLimit?.reason === 'quota-exhausted' ? 'QUOTA_EXHAUSTED' : 'RATE_LIMIT_EXCEEDED',
      domain: 'antigravity.local',
    });
  } else if (error.status === 503) {
    details.push({
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'MODEL_CAPACITY_EXHAUSTED',
      domain: 'antigravity.local',
    });
  }
  if (error.status === 429 || error.status === 503) {
    const seconds = Math.max(1, Math.ceil((error.retryAfter || 1000) / 1000));
    details.push({
      '@type': 'type.googleapis.com/google.rpc.RetryInfo',
      retryDelay: `${seconds}s`,
    });
  }
  return details;
}

function rpcErrorPayload(error: UpstreamError): {
  error: { code: number; status: string; message: string; details?: Record<string, unknown>[] };
} {
  const details = rpcErrorDetails(error);
  return {
    error: {
      code: error.status,
      status: error.rpcStatus,
      message: error.message,
      ...(details.length ? { details } : {}),
    },
  };
}

function shouldTripCircuit(error: UpstreamError): boolean {
  return error.status === 408 || error.status === 429 || error.status >= 500;
}

function asUpstreamError(error: unknown): UpstreamError {
  if (error instanceof SubagentRoutingError) return new UpstreamError(error.message, error.status, false, 0, false);
  if (error instanceof GoogleAccountError) return new UpstreamError(error.message, error.status, false);
  return error instanceof UpstreamError ? error : new UpstreamError('Upstream connection failed.');
}
function clearRequestState(key: string): void {
  activeStreamContexts.delete(key);
  modelReasoningContent.delete(key);
  modelToolCallIds.delete(key);
  for (const timestamps of Object.values(stateTimestamps)) timestamps.delete(key);
}
function envelope(value: unknown, cloud: boolean): unknown {
  return cloud ? { response: value, traceId: '', metadata: {} } : value;
}
function validateToolArguments(value: unknown): void {
  let parsed: unknown = value;
  try {
    if (typeof value === 'string') parsed = JSON.parse(value.trim() || '{}');
  } catch {
    throw new UpstreamError('Upstream returned incomplete tool arguments.', 502, false, 0, false);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new UpstreamError('Upstream returned invalid tool arguments.', 502, false, 0, false);
}

function decompressBoundedBuffer(bytes: Buffer, encodingHeader: string | string[] | undefined): Buffer {
  const encoding = (Array.isArray(encodingHeader) ? encodingHeader[0] : encodingHeader || 'identity')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  let current = bytes;
  for (const enc of [...encoding].reverse()) {
    if (enc === 'identity') continue;
    if (enc === 'gzip' || enc === 'x-gzip') current = zlib.gunzipSync(current, { maxOutputLength: 64 * 1024 });
    else if (enc === 'deflate') current = zlib.inflateSync(current, { maxOutputLength: 64 * 1024 });
    else if (enc === 'br') current = zlib.brotliDecompressSync(current, { maxOutputLength: 64 * 1024 });
  }
  return current;
}

function openDecodedStream(upstream: http.IncomingMessage): {
  stream: Readable;
  finish: () => Promise<void>;
} {
  const encoding = String(upstream.headers['content-encoding'] || '');
  const values = encoding
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .reverse();
  if (values.length > 4) throw new UpstreamError('Upstream returned too many content encodings.', 502, false);
  const transforms: Transform[] = values.flatMap((entry) => {
    if (entry === 'identity') return [];
    if (entry === 'gzip' || entry === 'x-gzip') return [zlib.createGunzip()];
    if (entry === 'deflate') return [zlib.createInflate()];
    if (entry === 'br') return [zlib.createBrotliDecompress()];
    throw new UpstreamError('Unsupported upstream content encoding.', 502, false);
  });
  if (!transforms.length) {
    return { stream: upstream, finish: async () => {} };
  }
  const decoded = new PassThrough();
  let pipelineError: unknown;
  const done = pipeline(upstream, ...transforms, decoded).catch((error) => {
    pipelineError = error;
    if (!decoded.destroyed) decoded.destroy(error as Error);
  });
  return {
    stream: decoded,
    finish: async () => {
      await done;
      if (pipelineError) throw pipelineError;
    },
  };
}

/** Read only a bounded error body for classification; never expose or persist its contents. */
async function boundedErrorBody(upstream: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  const limit = 16 * 1024;
  const timer = setTimeout(() => upstream.destroy(), 1000);
  timer.unref();
  try {
    for await (const chunk of upstream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const bounded = bytes.subarray(0, limit - size);
      chunks.push(bounded);
      size += bounded.length;
      if (size >= limit) break;
    }
  } catch {
    // Diagnostics must not replace the original HTTP status on a broken response.
  } finally {
    clearTimeout(timer);
    upstream.destroy();
  }
  let raw: Buffer = Buffer.concat(chunks);
  try {
    raw = decompressBoundedBuffer(raw, upstream.headers['content-encoding']);
  } catch {
    // Fall back to raw bytes when error response is truncated/corrupt compressed data.
  }
  return raw.toString('utf8').replace(/^\uFEFF/, '').trim();
}

const CONTEXT_OVERFLOW_MESSAGE =
  'Request exceeds the model context window: the input token count exceeds the maximum number of tokens allowed.';

function extractErrorFields(bodyOrObj: unknown): {
  rawText: string;
  texts: string[];
  safeIdentifiers: string[];
  codeNum?: number;
  errType?: string;
} {
  let rawText = '';
  let parsed: Record<string, unknown> | undefined;
  if (typeof bodyOrObj === 'string') {
    rawText = bodyOrObj;
    const trimmed = bodyOrObj.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const value = JSON.parse(trimmed);
        if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
      } catch {
        // Non-JSON error body
      }
    }
  } else if (bodyOrObj && typeof bodyOrObj === 'object' && !Array.isArray(bodyOrObj)) {
    parsed = bodyOrObj as Record<string, unknown>;
  }
  const texts: string[] = [];
  const safeIdentifiers: string[] = [];
  let codeNum: number | undefined;
  let errType: string | undefined;
  const addId = (value: unknown) => {
    if (typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(value.trim())) {
      safeIdentifiers.push(value.trim());
    }
  };
  if (parsed) {
    const err =
      parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
        ? (parsed.error as Record<string, unknown>)
        : parsed;
    if (typeof parsed.error === 'string') texts.push(parsed.error);
    if (typeof err.message === 'string') texts.push(err.message);
    if (typeof parsed.message === 'string') texts.push(parsed.message);
    if (Array.isArray(parsed.errors)) {
      for (const item of parsed.errors) {
        if (item && typeof item === 'object' && typeof (item as { message?: unknown }).message === 'string') {
          texts.push((item as { message: string }).message);
        }
      }
    }
    if (typeof err.type === 'string') {
      errType = err.type.trim().toLowerCase();
      addId(err.type);
    }
    if (typeof err.code === 'string') addId(err.code);
    if (typeof err.code === 'number' && Number.isInteger(err.code) && err.code >= 400 && err.code <= 599) {
      codeNum = err.code;
    }
    if (typeof err.status === 'string') addId(err.status);
    if (typeof err.status === 'number' && Number.isInteger(err.status) && err.status >= 400 && err.status <= 599) {
      codeNum = codeNum ?? err.status;
    }
    if (typeof err.param === 'string') addId(err.param);
  } else if (rawText) {
    texts.push(rawText);
  }
  return { rawText, texts, safeIdentifiers, codeNum, errType };
}

function isContextOverflowText(combinedText: string, identifiers: string[]): boolean {
  if (identifiers.some((id) => /^(?:context_length_exceeded|string_above_max_length|max_tokens_exceeded)$/i.test(id))) {
    return true;
  }
  return (
    /context_length_exceeded/i.test(combinedText) ||
    /maximum context length/i.test(combinedText) ||
    /input token count exceeds the maximum/i.test(combinedText) ||
    /exceeds the maximum number of tokens/i.test(combinedText) ||
    /prompt is too long/i.test(combinedText) ||
    /input is too long/i.test(combinedText) ||
    /too many tokens/i.test(combinedText) ||
    /reduce (?:the )?length of (?:the )?messages/i.test(combinedText) ||
    /exceed(?:s|ed)? (?:the )?(?:n_ctx|context(?:[-_\s]?(?:window|length|size|limit))?|token\s*limit|configured contextwindow)/i.test(
      combinedText,
    ) ||
    /context (?:window|length|size|limit).{0,40}exceed/i.test(combinedText) ||
    /\bn_ctx\b/i.test(combinedText)
  );
}

/** Classify schema errors without returning provider text, credentials or echoed prompts. */
function toolSchemaErrorHint(body: string): string {
  const { texts } = extractErrorFields(body);
  const message = texts.join('\n');
  if (!/\b(?:schema|parameters)\b/i.test(message) || !/\b(?:invalid|rejected|not of type|must be)\b/i.test(message))
    return '';
  const bounds = [
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'minProperties',
    'maxProperties',
    'minContains',
    'maxContains',
  ].filter((keyword) => new RegExp(`\\b${keyword}\\b`).test(message));
  return bounds.length
    ? ` Tool schema rejected; check non-negative integer constraints (${bounds.join(', ')}).`
    : ' Tool schema rejected; check the declared parameter types and constraints.';
}

function classifyUpstreamFailure(
  rawStatus: number,
  bodyOrObj: unknown,
  options: {
    cloudCode: boolean;
    opencode: boolean;
    decision?: GoogleRateLimitDecision;
    retryAfterMs: number;
    fromStreamOrInline?: boolean;
  },
): UpstreamError {
  const fields = extractErrorFields(bodyOrObj);
  const combinedText = fields.texts.join('\n');

  if (isContextOverflowText(combinedText, fields.safeIdentifiers)) {
    return new UpstreamError(
      CONTEXT_OVERFLOW_MESSAGE,
      400,
      false,
      0,
      false,
      undefined,
      'INVALID_ARGUMENT',
      'CONTEXT_LENGTH_EXCEEDED',
    );
  }

  let status = rawStatus;
  if (options.fromStreamOrInline && rawStatus === 200) {
    if (fields.codeNum) status = fields.codeNum;
    else if (fields.errType === 'overloaded_error') status = 529;
    else if (fields.errType === 'rate_limit_error' || fields.safeIdentifiers.includes('rate_limit_exceeded')) status = 429;
    else if (fields.errType === 'authentication_error' || fields.safeIdentifiers.includes('invalid_api_key')) status = 401;
    else if (fields.errType === 'permission_error') status = 403;
    else if (fields.errType === 'not_found_error') status = 404;
    else if (fields.errType === 'invalid_request_error') status = 400;
    else status = 502;
  }

  if (status === 529 || fields.errType === 'overloaded_error') {
    return new UpstreamError(
      'Upstream model is temporarily overloaded (HTTP 503).',
      503,
      true,
      options.retryAfterMs,
      true,
      options.decision,
      'UNAVAILABLE',
      'MODEL_CAPACITY_EXHAUSTED',
    );
  }

  const hint = status === 400 || status === 422 ? toolSchemaErrorHint(typeof bodyOrObj === 'string' ? bodyOrObj : '') : '';
  const safeTag =
    fields.safeIdentifiers.length > 0 && !options.cloudCode && !options.opencode
      ? ` [${fields.safeIdentifiers.slice(0, 2).join(', ')}]`
      : '';

  if (options.cloudCode) {
    const message =
      options.decision && status === 403
        ? 'Google Cloud Code reported a rate or quota limit (HTTP 403). Respect the provider retry/reset delay; signing in again does not increase quota.'
        : describeGoogleAccessError(status).message;
    return new UpstreamError(
      `${message}${hint}`,
      status,
      !!options.decision || status === 408 || status === 429 || status >= 500,
      options.retryAfterMs,
      status !== 400 && status !== 422,
      options.decision,
    );
  }

  if (options.opencode && [401, 403].includes(status)) {
    return new UpstreamError(
      `${describeOpencodeAccessError(status, typeof bodyOrObj === 'string' ? bodyOrObj : combinedText)}${hint}`,
      status,
      false,
      options.retryAfterMs,
      true,
      options.decision,
    );
  }

  let message: string;
  if (status === 401) message = `Upstream authentication failed (HTTP 401). Check your API key.${safeTag}`;
  else if (status === 403) message = `Upstream denied access (HTTP 403). Check permissions or model access.${safeTag}`;
  else if (status === 404) message = `Upstream model or endpoint not found (HTTP 404). Check externalModelName and apiUrl.${safeTag}`;
  else if (status === 413) message = `Upstream rejected request payload as too large (HTTP 413).${safeTag}`;
  else if (status === 429) message = `Upstream rate or quota limit exceeded (HTTP 429).${safeTag}`;
  else if (status === 503) message = `Upstream service temporarily unavailable (HTTP 503).${safeTag}`;
  else if (status === 504) message = `Upstream gateway timed out (HTTP 504).${safeTag}`;
  else if (status >= 500) message = `Upstream service error (HTTP ${status}).${safeTag}`;
  else message = `Upstream returned HTTP ${status}.${hint}`;

  return new UpstreamError(
    message,
    status,
    status === 408 || status === 429 || status >= 500,
    options.retryAfterMs,
    ![400, 413, 422].includes(status),
    options.decision,
    undefined,
    status === 503 ? 'MODEL_CAPACITY_EXHAUSTED' : undefined,
  );
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Cancelled'));
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(new Error('Cancelled'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}
function waitForDrain(res: http.ServerResponse, signal: AbortSignal): Promise<void> {
  if (signal.aborted || res.destroyed || res.writableEnded) return Promise.reject(new Error('Cancelled'));
  if (!res.writableNeedDrain) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      res.removeListener('drain', drain);
      res.removeListener('close', closed);
      res.removeListener('error', closed);
      signal.removeEventListener('abort', closed);
    };
    const drain = () => {
      cleanup();
      resolve();
    };
    const closed = () => {
      cleanup();
      reject(new Error('Cancelled'));
    };
    res.once('drain', drain);
    res.once('close', closed);
    res.once('error', closed);
    signal.addEventListener('abort', closed, { once: true });
  });
}

class SseLineSplitter {
  private pending = '';
  private sawFirstChar = false;

  *push(chunkText: string, final = false): Generator<string> {
    let text = chunkText;
    if (!this.sawFirstChar && text.length > 0) {
      this.sawFirstChar = true;
      text = text.replace(/^\uFEFF/, '');
    }
    this.pending += text;
    let start = 0;
    for (let i = 0; i < this.pending.length; i++) {
      const ch = this.pending[i];
      if (ch !== '\r' && ch !== '\n') continue;
      if (ch === '\r' && i + 1 === this.pending.length && !final) break;
      const step = ch === '\r' && this.pending[i + 1] === '\n' ? 2 : 1;
      yield this.pending.slice(start, i);
      start = i + step;
      i = start - 1;
    }
    this.pending = this.pending.slice(start);
    if (final && this.pending.length > 0) {
      const last = this.pending;
      this.pending = '';
      yield last;
      yield '';
    }
  }

  pendingLength(): number {
    return this.pending.length;
  }
}

export function buildFallbackChain(primary: CustomModel, allModels: CustomModel[]): CustomModel[] {
  const names = new Set([primary.name]);
  const chain = [primary];
  for (const name of primary.fallbackModels || []) {
    const model = allModels.find((candidate) => candidate.name === name && candidate.enabled !== false);
    if (model && !names.has(name)) {
      names.add(name);
      chain.push(model);
    }
  }
  return chain;
}

const TERMINAL_EXPLICIT_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'MAX_TOKENS',
  'MALFORMED_FUNCTION_CALL',
]);

/** The sole retry/fallback owner; nothing is retried after any model output was received. */
export function resolveAttemptTimeoutMs(model: CustomModel, isThinking: boolean): number {
  return model.timeout ?? (isThinking ? 300_000 : 120_000);
}

export function isThinkingRequestModel(model: CustomModel, capabilities = detectModelCapabilities(model)): boolean {
  return (
    capabilities.isThinking ||
    (typeof model.thinkingBudget === 'number' && model.thinkingBudget > 0) ||
    hasActiveReasoningEffort(model.reasoningEffort)
  );
}

export async function runCustomModelRequest(
  res: http.ServerResponse,
  primary: CustomModel,
  originalBody: GeminiBody,
  isStream: boolean,
  allModels: CustomModel[],
  cloudEnvelope = true,
  kind: 'request' | 'generation-test' = 'request',
  preparedSubagent?: PreparedSubagentRequestInput,
): Promise<void> {
  const resolveSubagent = (selector: string) => resolveConfiguredSubagentModel(allModels, selector)?.name;
  let prepared: PreparedSubagentRequestInput;
  try {
    prepared = preparedSubagent ?? subagentRouting.prepareRequest(originalBody, resolveSubagent, primary.name);
    originalBody = prepared.body;
    if (prepared.modelName) {
      const resolvedPrimary = resolveConfiguredSubagentModel(allModels, prepared.modelName);
      if (!resolvedPrimary) {
        throw new SubagentRoutingError('The requested subagent model is not an enabled configured custom model.', 400);
      }
      primary = resolvedPrimary;
    }
  } catch (error) {
    const routingErr =
      error instanceof SubagentRoutingError
        ? new UpstreamError(error.message, error.status, false, 0, false)
        : new UpstreamError('Invalid subagent routing request.', 400, false, 0, false);
    res.writeHead(routingErr.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(rpcErrorPayload(routingErr)));
    return;
  }
  // Resolve once before trimming/translating; retries and fallback providers
  // must preserve the primary model's choice for this compaction operation.
  const compactionEffort = isAntigravityCompactionRequest(originalBody) ? primary.compactionReasoningEffort : undefined;
  const toolSchemas = collectToolSchemas(originalBody);
  const artifactContext = collectArtifactContext(originalBody, toolSchemas);
  const controller = new AbortController();
  const { signal } = controller;
  const requestId = randomUUID();
  controllers.add(controller);
  counts.requests += 1;
  counts.active += 1;
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);
  let completed = false;
  let upstreamOutput = false;
  const chain = buildFallbackChain(primary, allModels);
  const primaryRetries = kind === 'generation-test' ? 0 : Math.min(5, Math.max(0, primary.maxRetries ?? 3));
  const primaryAccounts =
    primary.provider === 'google-cloudcode' && kind !== 'generation-test'
      ? (primary.googleAccounts || []).filter((account) => account.enabled !== false).length
      : 0;
  const hasRetryOrFallback = primaryRetries > 0 || chain.length > 1 || primaryAccounts > 1;
  const baseAttemptTimeout = resolveAttemptTimeoutMs(primary, isThinkingRequestModel(primary));
  const defaultBudgetMs = hasRetryOrFallback ? Math.max(baseAttemptTimeout * 2, 240_000) : Math.max(baseAttemptTimeout, 120_000);
  const deadline = Date.now() + (primary.retryBudgetMs ?? defaultBudgetMs);
  let failure = new UpstreamError('No configured model is currently available.', 503);
  let effectiveModel = primary;
  let currentFormat: ApiFormat = resolveApiFormat(primary.provider, primary.apiFormat);
  const rawConversationId =
    getLabelCascadeId(originalBody) ??
    nonEmptyTrimmedString(originalBody.conversationId) ??
    nonEmptyTrimmedString(originalBody.sessionId);
  const diagnostic = beginDiagnosticRequest({
    model: primary.name,
    provider: primary.provider,
    stream: isStream,
    kind,
    conversationId: rawConversationId,
  });
  let lastHeaderLatencyMs: number | undefined;

  const observeReplayCandidate = (
    candidate: unknown,
    state: { reasoning: string; calls: unknown[]; overflow: boolean },
  ) => {
    const parts = (candidate as { content?: { parts?: Record<string, unknown>[] } })?.content?.parts;
    for (const part of parts || []) {
      if (state.overflow) break;
      if (part.thought === true && typeof part.text === 'string') state.reasoning += part.text;
      if (part.functionCall) state.calls.push(part);
      if (state.reasoning.length > 256 * 1024 || state.calls.length > 128) {
        state.overflow = true;
        state.reasoning = '';
        state.calls.length = 0;
      }
    }
  };

  try {
    modelLoop: for (let modelIndex = 0; modelIndex < chain.length; modelIndex++) {
      const model = chain[modelIndex];
      if (signal.aborted) break;
      if (Date.now() >= deadline) {
        failure = new UpstreamError('Request retry budget exhausted.', 504, false);
        break;
      }
      // Include transport configuration so editing a broken endpoint does not retain its open circuit.
      const circuitKey = JSON.stringify([model.name, model.apiUrl, model.apiFormat || model.provider]);
      const permit: CircuitPermit = circuits.acquirePermit(circuitKey, model.circuitBreaker);
      if (!permit.acquired) {
        counts.circuitSkips += 1;
        continue;
      }
      let circuitResolved = false;
      try {
        if (modelIndex > 0) counts.fallbacks += 1;
        let modelFailed = false;
        const retries = kind === 'generation-test' ? 0 : Math.min(5, Math.max(0, model.maxRetries ?? 3));
        const cloudCode = model.provider === 'google-cloudcode';
        const opencode = !cloudCode && isOpencodeEndpoint(model.apiUrl, model.provider);
        const accountCount =
          cloudCode && kind !== 'generation-test'
            ? (model.googleAccounts || []).filter((account) => account.enabled !== false).length
            : 0;
        let accountSwitches = 0;
        let retryCount = 0;
        const maxIterations = retries + Math.max(0, accountCount - 1) + 1;
        let retriedWithoutStreamOptions = false;
        let retriedWithoutPromptCacheKey = false;

        for (let iter = 0; iter < maxIterations; iter++) {
          const stateKey = randomUUID();
          const replayState = { reasoning: '', calls: [] as unknown[], overflow: false };
          const writeCandidate = (
            candidate: unknown,
            outerMeta?: Record<string, unknown> | StreamResponseMetadata,
          ) => {
            if (signal.aborted || res.destroyed) throw new Error('Cancelled');
            prepared.context.modelName = effectiveModel.name;
            const routed = subagentRouting.rewriteCandidate(candidate, prepared.context, resolveSubagent);
            if (currentFormat === 'openai') observeReplayCandidate(routed, replayState);
            const candidateObj =
              routed && typeof routed === 'object' && !Array.isArray(routed)
                ? { ...(routed as Record<string, unknown>) }
                : {};
            const metaObj = outerMeta as Record<string, unknown> | undefined;
            const outer: Record<string, unknown> = {};
            for (const key of ['usageMetadata', 'promptFeedback', 'modelVersion'] as const) {
              const lifted = metaObj?.[key] !== undefined ? metaObj[key] : candidateObj[key];
              if (lifted !== undefined) outer[key] = lifted;
              delete candidateObj[key];
            }
            if (candidateObj.content === undefined && candidateObj.finishReason === undefined) {
              candidateObj.content = { parts: [], role: 'model' };
              if (candidateObj.index === undefined) candidateObj.index = 0;
            }
            if (!res.headersSent)
              res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'X-Accel-Buffering': 'no',
              });
            const payloadObj: Record<string, unknown> = { candidates: [candidateObj], ...outer };
            res.write(`data: ${JSON.stringify(envelope(payloadObj, cloudEnvelope))}\n\n`);
          };

          let request: http.ClientRequest | undefined;
          let upstreamRef: http.IncomingMessage | undefined;
          let accountLease: GoogleAccountLease | undefined;
          let totalTimer: ReturnType<typeof setTimeout> | undefined;
          let headerLatencyMs: number | undefined;
          let timeoutFailure: UpstreamError | undefined;
          const abort = () => request?.destroy(new Error('Cancelled'));
          try {
            if (signal.aborted) break;
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw new UpstreamError('Request retry budget exhausted.', 504, false);
            effectiveModel = model;
            lastHeaderLatencyMs = undefined;
            diagnostic.resetUsage();
            const format = resolveApiFormat(model.provider, model.apiFormat);
            currentFormat = format;
            const externalName = model.externalModelName || model.name.replace(/^models\//, '');
            const optOutKey = compatOptOutKey(model.apiUrl, externalName);
            const userSetStreamOptions =
              model.extraBody !== undefined && Object.prototype.hasOwnProperty.call(model.extraBody, 'stream_options');
            const userSetPromptCacheKey =
              model.extraBody !== undefined && Object.prototype.hasOwnProperty.call(model.extraBody, 'prompt_cache_key');
            const shouldInjectStreamUsage =
              format === 'openai' &&
              isStream &&
              !userSetStreamOptions &&
              !retriedWithoutStreamOptions &&
              !hasCompatFieldUnsupported(streamUsageOptOut, optOutKey);
            const derivedPromptCacheKey =
              format === 'openai' &&
              kind !== 'generation-test' &&
              !userSetPromptCacheKey &&
              !retriedWithoutPromptCacheKey &&
              !hasCompatFieldUnsupported(promptCacheKeyOptOut, optOutKey)
                ? deriveOpenAIPromptCacheKey(originalBody, model.apiUrl, externalName)
                : undefined;
            const shouldInjectPromptCacheKey = derivedPromptCacheKey !== undefined;
            if (cloudCode) {
              const identity =
                nonBlankString(originalBody.sessionId) ??
                nonBlankString(originalBody.conversationId) ??
                getLabelCascadeId(originalBody);
              accountLease = await acquireGoogleAccount(
                model.name,
                model.googleAccounts || [],
                model.googlePool,
                identity,
                externalName.replace(/^models\//, ''),
                model.apiUrl,
              );
              if (signal.aborted) break;
            }
            let payload: Record<string, unknown>;
            let url: URL;
            let headers: registry.ProviderHeaders;
            const capabilities = detectModelCapabilities(model);
            try {
              const rawCallerMax = originalBody.generationConfig?.maxOutputTokens;
              let callerMaxOutput: number | undefined;
              if (rawCallerMax !== undefined && rawCallerMax !== null) {
                const numericCallerMax =
                  typeof rawCallerMax === 'number'
                    ? rawCallerMax
                    : typeof rawCallerMax === 'string' && rawCallerMax.trim()
                      ? Number(rawCallerMax)
                      : Number.NaN;
                if (!Number.isFinite(numericCallerMax) || numericCallerMax <= 0) {
                  throw new Error('Invalid generationConfig.maxOutputTokens');
                }
                callerMaxOutput = Math.floor(numericCallerMax);
              }
              const defaultContextOutput = model.contextWindow
                ? Math.min(
                    Math.max(capabilities.maxOutputTokens, model.thinkingBudget ? model.thinkingBudget + 4096 : 0),
                    Math.max(1, Math.floor(model.contextWindow / 4)),
                  )
                : 0;
              const configuredOrDefaultMax = model.maxOutputTokens ?? defaultContextOutput;
              const outputBudget =
                callerMaxOutput !== undefined && configuredOrDefaultMax > 0
                  ? Math.min(configuredOrDefaultMax, callerMaxOutput)
                  : callerMaxOutput ?? configuredOrDefaultMax;

              // The IDE can omit thought parts when replaying completed tool calls.
              // Recover only this conversation/provider's matching turn before budgeting.
              const history = format === 'openai' ? reasoningReplayCache.restore(originalBody, model) : originalBody;
              // Each attempt uses its own model's prompt, so a fallback never inherits the
              // primary's. Added before trimming so the context budget counts it.
              const prompted = appendModelSystemPrompt(history, model.systemPrompt);
              // A text-only provider fails the whole request when it receives an image,
              // so strip tool-result media the model cannot use before trimming and
              // translating. Google's native format already carried nested tool media,
              // so it keeps its bytes to stay identical to the pre-fix behaviour.
              const guardedBody =
                format === 'google'
                  ? prompted
                  : omitUnsupportedToolImages(prompted, capabilities.supportsImages);
              const body = trimContext(guardedBody, model.contextWindow, outputBudget);
              const effectiveBudgetModel = outputBudget ? { ...model, maxOutputTokens: outputBudget } : model;
              payload = applyRequestOptions(
                registry.translateRequest(model.provider, body, externalName, format, stateKey) as Record<
                  string,
                  unknown
                >,
                effectiveBudgetModel,
                format,
                isStream,
                compactionEffort,
                { includeStreamUsage: shouldInjectStreamUsage, promptCacheKey: derivedPromptCacheKey },
              );
              const target =
                cloudCode || model.rawUrl
                  ? model.apiUrl
                  : registry.getProviderUrl(
                      model.apiUrl,
                      externalName,
                      isStream,
                      registry.getTranslator(model.provider, format),
                    );
              url = new URL(target);
              if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported endpoint protocol');
              headers = registry.getProviderHeaders(model.provider, cloudCode ? '' : model.apiKey, format, model.apiUrl);
              if (accountLease) {
                url = new URL(googleAccountEndpoint(accountLease.account, model.apiUrl));
                if (accountLease.account.authMode === 'antigravity' && !accountLease.account.project)
                  throw new Error('Prepare this Antigravity account in the model manager before generating a response');
                url.pathname = `/v1internal:${isStream ? 'streamGenerateContent' : 'generateContent'}`;
                url.search = isStream ? '?alt=sse' : '';
                headers.Authorization = `Bearer ${accountLease.account.accessToken}`;
                headers['User-Agent'] = GOOGLE_CLOUD_CODE_USER_AGENT;
                const project = accountLease.account.project || model.googleProject;
                payload = { model: externalName, ...(project ? { project } : {}), request: payload };
              }
              if (opencode) {
                const identity =
                  nonBlankString(originalBody.sessionId) ??
                  nonBlankString(originalBody.conversationId) ??
                  getLabelCascadeId(originalBody);
                // Preserve conversation affinity without putting arbitrary Unicode or control characters in a header.
                headers['x-opencode-session'] = identity
                  ? createHash('sha256').update(identity).digest('hex')
                  : requestId;
              }
              if (model.gateway) {
                const identity =
                  nonBlankString(originalBody.conversationId) ??
                  nonBlankString(originalBody.sessionId) ??
                  getLabelCascadeId(originalBody);
                if (identity) {
                  // Stable across turns and safe as a header, even when callers use Unicode/control characters.
                  headers['x-antigravity-conversation-id'] = createHash('sha256').update(identity).digest('hex');
                }
              }
              for (const [key, value] of Object.entries(model.customHeaders || {})) {
                if (/^(host|content-length|connection|transfer-encoding)$/i.test(key))
                  throw new Error('Reserved HTTP header');
                if (cloudCode && /^authorization$/i.test(key))
                  throw new Error('Google pool authorization comes from the selected account');
                http.validateHeaderName(key);
                http.validateHeaderValue(key, value);
                const lowerKey = key.toLowerCase();
                for (const existingKey of Object.keys(headers)) {
                  if (existingKey.toLowerCase() === lowerKey) delete headers[existingKey];
                }
                headers[key] = value;
              }
            } catch (error) {
              const msg = (error as Error).message || '';
              if (isContextOverflowText(msg, [])) {
                throw new UpstreamError(
                  CONTEXT_OVERFLOW_MESSAGE,
                  400,
                  false,
                  0,
                  false,
                  undefined,
                  'INVALID_ARGUMENT',
                  'CONTEXT_LENGTH_EXCEEDED',
                );
              }
              throw new UpstreamError(`Invalid model configuration: ${msg}`, 400, false, 0, false);
            }
            counts.upstreamAttempts += 1;
            const upstreamStartedAt = Date.now();
            const isThinkingModel = isThinkingRequestModel(model, capabilities);
            const defaultIdleTimeout = isThinkingModel ? 90_000 : 30_000;
            const effectiveIdleTimeout = model.idleTimeout ?? defaultIdleTimeout;
            const attemptTimeoutMs = resolveAttemptTimeoutMs(model, isThinkingModel);

            const upstream = await new Promise<http.IncomingMessage>((resolve, reject) => {
              request = (url.protocol === 'https:' ? https : http).request(
                url,
                { method: 'POST', headers, rejectUnauthorized: !model.allowUnauthorized },
                resolve,
              );
              request.once('error', reject);
              request.setTimeout(effectiveIdleTimeout, () => {
                timeoutFailure = new UpstreamError('Upstream idle timeout.', 504);
                request?.destroy(timeoutFailure);
                upstreamRef?.destroy(timeoutFailure);
              });
              totalTimer = setTimeout(
                () => {
                  timeoutFailure = new UpstreamError('Upstream request timeout.', 504);
                  request?.destroy(timeoutFailure);
                  upstreamRef?.destroy(timeoutFailure);
                },
                Math.min(attemptTimeoutMs, remaining),
              );
              signal.addEventListener('abort', abort, { once: true });
              request.end(JSON.stringify(payload));
            });
            upstreamRef = upstream;
            headerLatencyMs = Date.now() - upstreamStartedAt;
            lastHeaderLatencyMs = headerLatencyMs;
            const status = upstream.statusCode || 502;
            if (status < 200 || status >= 300) {
              const shouldReadBody =
                [400, 401, 403, 404, 413, 422, 429, 529].includes(status) || status >= 500;
              const errorBody = shouldReadBody ? await boundedErrorBody(upstream) : '';
              const errorFields = errorBody ? extractErrorFields(errorBody) : undefined;
              const isOverflowError =
                errorFields !== undefined &&
                isContextOverflowText([...errorFields.texts, errorFields.rawText].join(' '), errorFields.safeIdentifiers);
              if (
                (status === 400 || status === 422) &&
                (shouldInjectStreamUsage || shouldInjectPromptCacheKey) &&
                !res.headersSent &&
                !upstreamOutput &&
                !isOverflowError
              ) {
                const mentionsStreamOptions = /\bstream_options\b|include_usage/i.test(errorBody);
                const mentionsPromptCacheKey = /\bprompt_cache_key\b/i.test(errorBody);
                let strippedCompatField = false;
                if (shouldInjectPromptCacheKey && mentionsPromptCacheKey && !mentionsStreamOptions) {
                  retriedWithoutPromptCacheKey = true;
                  strippedCompatField = true;
                } else if (shouldInjectStreamUsage && mentionsStreamOptions && !mentionsPromptCacheKey) {
                  retriedWithoutStreamOptions = true;
                  strippedCompatField = true;
                } else if (shouldInjectStreamUsage && !(mentionsPromptCacheKey && !shouldInjectPromptCacheKey)) {
                  retriedWithoutStreamOptions = true;
                  if (shouldInjectPromptCacheKey) retriedWithoutPromptCacheKey = true;
                  strippedCompatField = true;
                } else if (
                  shouldInjectPromptCacheKey &&
                  !mentionsStreamOptions &&
                  isUnknownParameterErrorBody(errorBody)
                ) {
                  retriedWithoutPromptCacheKey = true;
                  strippedCompatField = true;
                }
                if (strippedCompatField) {
                  upstream.destroy();
                  iter -= 1;
                  continue;
                }
              }
              const decision =
                cloudCode && isGoogleQuotaFailure(status, errorBody)
                  ? classifyGoogleRateLimit(errorBody, upstream.headers['retry-after'])
                  : undefined;
              const retryAfter = decision?.retryAfterMs ?? parseRetryAfter(upstream.headers['retry-after']);
              upstream.destroy();
              throw classifyUpstreamFailure(status, errorBody, {
                cloudCode,
                opencode,
                decision,
                retryAfterMs: retryAfter,
              });
            }
            if (retriedWithoutStreamOptions) {
              markCompatFieldUnsupported(streamUsageOptOut, optOutKey);
            }
            if (retriedWithoutPromptCacheKey) {
              markCompatFieldUnsupported(promptCacheKeyOptOut, optOutKey);
            }

            const decoded = openDecodedStream(upstream);
            const responseContentType = String(upstream.headers['content-type'] || '')
              .split(';')[0]
              .trim()
              .toLowerCase();

            if (responseContentType === 'text/event-stream') {
              const decoder = new StringDecoder('utf8');
              const splitter = new SseLineSplitter();
              const streamTelemetry = createStreamTelemetry(format, externalName);
              let dataLines: string[] = [];
              let eventType = '';
              let emitted = false;
              let finalReason = false;
              let terminal = false;
              let pendingTerminalCandidate: {
                mapped: Record<string, unknown>;
                outerMeta: Record<string, unknown>;
              } | null = null;

              // Coalesced buffer when upstream returns SSE to a non-streaming caller (e.g. rawUrl + format:'google')
              const collectedParts: Record<string, unknown>[] = [];
              let collectedFinishReason: string | undefined;
              let collectedSafetyRatings: unknown[] | undefined;
              let collectedGrounding: unknown;
              let collectedCitation: unknown;
              let collectedUrlContext: unknown;
              let collectedUsageMetadata: Record<string, unknown> | undefined;
              let collectedPromptFeedback: unknown;
              let collectedModelVersion: string | undefined;
              let collectedIndex = 0;

              const collectMappedChunk = (mapped: Record<string, unknown>) => {
                if (typeof mapped.index === 'number') collectedIndex = mapped.index;
                if (Array.isArray(mapped.safetyRatings)) collectedSafetyRatings = mapped.safetyRatings;
                if (mapped.groundingMetadata !== undefined) collectedGrounding = mapped.groundingMetadata;
                if (mapped.citationMetadata !== undefined) collectedCitation = mapped.citationMetadata;
                if (mapped.urlContextMetadata !== undefined) collectedUrlContext = mapped.urlContextMetadata;
                if (mapped.usageMetadata && typeof mapped.usageMetadata === 'object') {
                  collectedUsageMetadata = mapped.usageMetadata as Record<string, unknown>;
                }
                if (mapped.promptFeedback !== undefined) collectedPromptFeedback = mapped.promptFeedback;
                if (typeof mapped.modelVersion === 'string') collectedModelVersion = mapped.modelVersion;
                if (typeof mapped.finishReason === 'string' && mapped.finishReason !== 'OTHER') {
                  collectedFinishReason = mapped.finishReason;
                }
                const parts = (mapped.content as { parts?: Record<string, unknown>[] } | undefined)?.parts;
                if (Array.isArray(parts)) {
                  for (const part of parts) {
                    if (!part || typeof part !== 'object') continue;
                    const prev = collectedParts[collectedParts.length - 1];
                    const canCoalesceText =
                      prev &&
                      typeof prev.text === 'string' &&
                      typeof part.text === 'string' &&
                      Boolean(prev.thought) === Boolean(part.thought) &&
                      !prev.thoughtSignature &&
                      !part.thoughtSignature &&
                      !prev.functionCall &&
                      !part.functionCall &&
                      !prev.inlineData &&
                      !part.inlineData;
                    if (canCoalesceText) {
                      prev.text = `${prev.text as string}${part.text as string}`;
                    } else {
                      collectedParts.push({ ...part });
                    }
                  }
                }
              };

              const mergeTelemetryMeta = (meta: Record<string, unknown>): Record<string, unknown> => {
                const snap = streamTelemetry.snapshot();
                return {
                  ...meta,
                  ...(snap.usageMetadata ? { usageMetadata: snap.usageMetadata } : {}),
                  ...(snap.modelVersion ? { modelVersion: snap.modelVersion } : {}),
                };
              };
              const flushPendingTerminal = () => {
                if (!pendingTerminalCandidate) return;
                const held = pendingTerminalCandidate;
                pendingTerminalCandidate = null;
                const merged = mergeTelemetryMeta(held.outerMeta);
                if (isStream) writeCandidate(held.mapped, merged);
                else collectMappedChunk({ ...held.mapped, ...merged });
              };

              const event = () => {
                const data = dataLines.join('\n');
                const currentEventType = eventType;
                dataLines = [];
                eventType = '';
                if (!data) return;
                let chunk: Record<string, any>;
                if (data.trim() === '[DONE]') {
                  terminal = true;
                  flushPendingTerminal();
                  // Some compatible endpoints omit finish_reason. Flush remaining
                  // text/tools through validation, but never replay a finalized context.
                  if (format !== 'openai' || !activeStreamContexts.has(stateKey)) return;
                  chunk = { choices: [{ delta: {}, finish_reason: 'stop' }] };
                } else {
                  try {
                    chunk = JSON.parse(data);
                  } catch {
                    throw new UpstreamError('Upstream sent malformed SSE JSON.');
                  }
                }
                if (currentEventType === 'error' || chunk.error || chunk.type === 'error') {
                  throw classifyUpstreamFailure(200, chunk, {
                    cloudCode,
                    opencode,
                    retryAfterMs: 0,
                    fromStreamOrInline: true,
                  });
                }
                if (cloudCode && chunk.response) chunk = chunk.response;
                diagnostic.observe(chunk, format);
                streamTelemetry.observe(chunk);
                const delta = chunk.choices?.[0]?.delta;
                if (
                  delta?.content ||
                  delta?.reasoning_content ||
                  delta?.reasoning ||
                  delta?.tool_calls?.length ||
                  chunk.content_block?.type === 'tool_use' ||
                  chunk.delta?.text ||
                  chunk.delta?.thinking ||
                  chunk.delta?.partial_json ||
                  chunk.candidates?.[0]?.content?.parts?.length
                )
                  upstreamOutput = true;
                if (
                  chunk.type === 'message_stop' ||
                  chunk.choices?.[0]?.finish_reason ||
                  chunk.candidates?.[0]?.finishReason
                )
                  terminal = true;
                if (
                  (chunk.type === 'message_delta' && chunk.delta?.stop_reason === 'tool_use') ||
                  chunk.choices?.[0]?.finish_reason
                ) {
                  const pending = activeStreamContexts.get(stateKey)?.toolCalls || {};
                  // Validate a copy including this event before the translator appends
                  // its fragments and consumes the state. Never append to live state twice.
                  const completedTools = new Map(
                    Object.entries(pending).map(([index, tool]) => [index, tool.arguments]),
                  );
                  if (format === 'openai' && Array.isArray(delta?.tool_calls)) {
                    for (const tool of delta.tool_calls) {
                      const index = String(tool.index ?? 0);
                      completedTools.set(index, (completedTools.get(index) || '') + (tool.function?.arguments || ''));
                    }
                  }
                  for (const args of completedTools.values()) validateToolArguments(args);
                }
                const outerMeta: Record<string, unknown> = {};
                for (const key of ['usageMetadata', 'promptFeedback', 'modelVersion'] as const) {
                  if (chunk[key] !== undefined) outerMeta[key] = chunk[key];
                }
                const mapped = registry.translateStreamChunk(
                  model.provider,
                  chunk,
                  stateKey,
                  format,
                  stateKey,
                  toolSchemas,
                  artifactContext,
                ) as ({
                  content?: { parts?: unknown[] };
                  finishReason?: string;
                  usageMetadata?: Record<string, unknown>;
                  promptFeedback?: unknown;
                  modelVersion?: string;
                } & Record<string, unknown>) | null;
                if (mapped) {
                  for (const key of ['usageMetadata', 'promptFeedback', 'modelVersion'] as const) {
                    if (outerMeta[key] === undefined && mapped[key] !== undefined) outerMeta[key] = mapped[key];
                  }
                  const hasParts = Boolean(mapped.content?.parts?.length);
                  const isExplicitNonStopFinish =
                    typeof mapped.finishReason === 'string' &&
                    TERMINAL_EXPLICIT_FINISH_REASONS.has(mapped.finishReason);
                  if (hasParts || isExplicitNonStopFinish) emitted = true;
                  const isTerminalChunk = Boolean(mapped.finishReason && mapped.finishReason !== 'OTHER');
                  if (isTerminalChunk) finalReason = true;
                  const hasUsageNow = streamTelemetry.hasUsage() || outerMeta.usageMetadata !== undefined;
                  // A role-only or empty completion must not commit headers and prevent fallback.
                  if (emitted) {
                    if (isStream) {
                      if (pendingTerminalCandidate && !hasParts && !isTerminalChunk && hasUsageNow) {
                        Object.assign(pendingTerminalCandidate.outerMeta, outerMeta);
                        flushPendingTerminal();
                      } else if (isTerminalChunk) {
                        if ((format === 'openai' || format === 'google') && !hasUsageNow) {
                          flushPendingTerminal();
                          pendingTerminalCandidate = { mapped, outerMeta };
                        } else {
                          flushPendingTerminal();
                          writeCandidate(mapped, mergeTelemetryMeta(outerMeta));
                        }
                      } else {
                        const intermediateMeta =
                          format === 'google' && (chunk.usageMetadata || chunk.modelVersion)
                            ? mergeTelemetryMeta(outerMeta)
                            : Object.keys(outerMeta).length > 0
                              ? outerMeta
                              : undefined;
                        writeCandidate(mapped, intermediateMeta);
                      }
                    } else {
                      collectMappedChunk({ ...mapped, ...outerMeta });
                    }
                  }
                } else if (pendingTerminalCandidate && (streamTelemetry.hasUsage() || Object.keys(outerMeta).length > 0)) {
                  Object.assign(pendingTerminalCandidate.outerMeta, outerMeta);
                  if (streamTelemetry.hasUsage() || pendingTerminalCandidate.outerMeta.usageMetadata !== undefined) {
                    flushPendingTerminal();
                  }
                } else if (emitted && Object.keys(outerMeta).length > 0) {
                  if (isStream) writeCandidate({ content: { parts: [], role: 'model' }, index: 0 }, outerMeta);
                  else collectMappedChunk(outerMeta);
                }
              };
              const processLines = (textChunk: string, final = false) => {
                for (const line of splitter.push(textChunk, final)) {
                  if (!line) event();
                  else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
                  else if (line === 'data') dataLines.push('');
                  else if (line.startsWith('event:')) eventType = line.slice(6).trim().toLowerCase();
                }
              };
              for await (const bytes of decoded.stream) {
                if (signal.aborted) throw new Error('Cancelled');
                const decodedChunk = decoder.write(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
                if (splitter.pendingLength() + decodedChunk.length + dataLines.join('').length > 2 * 1024 * 1024)
                  throw new UpstreamError('Upstream SSE event is too large.', 502, false);
                processLines(decodedChunk, false);
                if (isStream) await waitForDrain(res, signal);
              }
              processLines(decoder.end(), true);
              event();
              await decoded.finish();
              flushPendingTerminal();
              if (!emitted) throw new UpstreamError('Upstream returned an empty stream.');
              if (!terminal) throw new UpstreamError('Upstream stream ended before completion.', 502, false);
              if (isStream) {
                if (!finalReason)
                  writeCandidate(
                    { content: { parts: [], role: 'model' }, finishReason: 'STOP', index: 0 },
                    streamTelemetry.snapshot(),
                  );
              } else {
                const candidate: Record<string, unknown> = {
                  content: { parts: collectedParts, role: 'model' },
                  finishReason: collectedFinishReason || 'STOP',
                  index: collectedIndex,
                };
                if (collectedSafetyRatings !== undefined) candidate.safetyRatings = collectedSafetyRatings;
                if (collectedGrounding !== undefined) candidate.groundingMetadata = collectedGrounding;
                if (collectedCitation !== undefined) candidate.citationMetadata = collectedCitation;
                if (collectedUrlContext !== undefined) candidate.urlContextMetadata = collectedUrlContext;
                const assembled: Record<string, unknown> = { candidates: [candidate] };
                const finalTelemetry = streamTelemetry.snapshot();
                const resolvedUsageMetadata = finalTelemetry.usageMetadata ?? collectedUsageMetadata;
                const resolvedModelVersion = finalTelemetry.modelVersion ?? collectedModelVersion;
                if (resolvedUsageMetadata !== undefined) assembled.usageMetadata = resolvedUsageMetadata;
                if (collectedPromptFeedback !== undefined) assembled.promptFeedback = collectedPromptFeedback;
                if (resolvedModelVersion !== undefined) assembled.modelVersion = resolvedModelVersion;
                if (
                  kind === 'generation-test' &&
                  !collectedParts.some((part) => part?.thought !== true && typeof part?.text === 'string' && part.text.trim())
                ) {
                  accountLease?.release({ status, latencyMs: headerLatencyMs });
                  throw new UpstreamError(
                    'The provider did not return generated text. Check the model and test output budget.',
                    502,
                    false,
                    0,
                    false,
                  );
                }
                prepared.context.modelName = effectiveModel.name;
                const routed = subagentRouting.rewriteResponse(assembled, prepared.context, resolveSubagent) as {
                  candidates?: unknown[];
                };
                if (format === 'openai') {
                  for (const item of routed.candidates || []) observeReplayCandidate(item, replayState);
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(envelope(routed, cloudEnvelope)));
              }
            } else {
              let size = 0;
              const chunks: Buffer[] = [];
              for await (const bytes of decoded.stream) {
                if (signal.aborted) throw new Error('Cancelled');
                const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
                size += buf.length;
                if (size > 20 * 1024 * 1024) throw new UpstreamError('Upstream response exceeds 20 MB.', 502, false);
                chunks.push(buf);
              }
              await decoded.finish();
              let parsed: Record<string, any>;
              try {
                const jsonText = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
                parsed = JSON.parse(jsonText);
              } catch {
                throw new UpstreamError('Upstream returned invalid JSON.');
              }
              if (parsed.error || parsed.type === 'error') {
                throw classifyUpstreamFailure(200, parsed, {
                  cloudCode,
                  opencode,
                  retryAfterMs: 0,
                  fromStreamOrInline: true,
                });
              }
              if (cloudCode && parsed.response) parsed = parsed.response;
              diagnostic.observe(parsed, format);
              if (
                (format === 'openai' && !parsed.choices?.[0]?.message) ||
                (format === 'anthropic' && !Array.isArray(parsed.content))
              )
                throw new UpstreamError('Upstream returned an invalid completion.');
              if (parsed.choices?.[0]?.message?.tool_calls?.length) {
                upstreamOutput = true;
                for (const tool of parsed.choices[0].message.tool_calls) validateToolArguments(tool.function?.arguments);
              }
              // Some compatible endpoints return a complete JSON response even when stream=true.
              const mapped = registry.translateResponse(
                model.provider,
                parsed,
                stateKey,
                format,
                toolSchemas,
                artifactContext,
              ) as {
                candidates?: unknown[];
                usageMetadata?: Record<string, unknown>;
                promptFeedback?: unknown;
                modelVersion?: string;
              };
              if (!mapped?.candidates?.length) throw new UpstreamError('Upstream returned no candidates.');
              if (
                kind === 'generation-test' &&
                !mapped.candidates.some((candidate) => {
                  const content = (candidate as { content?: { parts?: { text?: unknown; thought?: boolean }[] } })
                    ?.content;
                  return (
                    Array.isArray(content?.parts) &&
                    content.parts.some(
                      (part) => part?.thought !== true && typeof part?.text === 'string' && part.text.trim(),
                    )
                  );
                })
              ) {
                // The short test can exhaust its output budget despite a healthy account.
                // Record the accepted upstream response before the logical test failure.
                accountLease?.release({ status, latencyMs: headerLatencyMs });
                throw new UpstreamError(
                  'The provider did not return generated text. Check the model and test output budget.',
                  502,
                  false,
                  0,
                  false,
                );
              }
              const resolvedModelVersion = normalizeModelVersion(
                mapped.modelVersion ?? parsed.model ?? parsed.modelVersion,
                externalName,
              );
              if (isStream) {
                const outerMeta: Record<string, unknown> = {};
                if (mapped.usageMetadata !== undefined) outerMeta.usageMetadata = mapped.usageMetadata;
                if (mapped.promptFeedback !== undefined) outerMeta.promptFeedback = mapped.promptFeedback;
                if (resolvedModelVersion !== undefined) outerMeta.modelVersion = resolvedModelVersion;
                for (let i = 0; i < mapped.candidates.length; i++) {
                  writeCandidate(mapped.candidates[i], i === mapped.candidates.length - 1 ? outerMeta : undefined);
                }
              } else {
                prepared.context.modelName = effectiveModel.name;
                const enriched = resolvedModelVersion ? { ...mapped, modelVersion: resolvedModelVersion } : mapped;
                const routed = subagentRouting.rewriteResponse(enriched, prepared.context, resolveSubagent) as {
                  candidates?: unknown[];
                };
                if (format === 'openai') {
                  for (const candidate of routed.candidates || []) observeReplayCandidate(candidate, replayState);
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(envelope(routed, cloudEnvelope)));
              }
            }
            // Do not retain partial, failed, cancelled, or retried output. This cache
            // outlives the per-attempt translator state, but never the proxy service.
            if (format === 'openai' && !replayState.overflow && !signal.aborted)
              reasoningReplayCache.record(originalBody, model, [
                { text: replayState.reasoning, thought: true },
                ...replayState.calls,
              ]);
            circuits.succeed(circuitKey, permit.token);
            circuitResolved = true;
            completed = true;
            accountLease?.release({ status, latencyMs: headerLatencyMs });
            counts.succeeded += 1;
            res.end();
            return;
          } catch (error) {
            failure = signal.aborted ? asUpstreamError(error) : timeoutFailure ?? asUpstreamError(error);
            const willSwitchAccount =
              !signal.aborted &&
              !res.headersSent &&
              !upstreamOutput &&
              Boolean(accountLease) &&
              accountSwitches < accountCount - 1 &&
              [401, 403, 408, 429, 500, 502, 503, 504].includes(failure.status) &&
              Date.now() < deadline;
            const willRetryAfterBackoff =
              !signal.aborted &&
              !res.headersSent &&
              !upstreamOutput &&
              !willSwitchAccount &&
              failure.retryable &&
              retryCount < retries &&
              Date.now() < deadline;
            const backoffMs = willRetryAfterBackoff
              ? Math.min(failure.retryAfter || 500 * 2 ** retryCount, Math.max(1, deadline - Date.now()))
              : 0;
            const leaseRetryAfterMs = willRetryAfterBackoff
              ? failure.googleRateLimit && failure.googleRateLimit.retryAfterMs > backoffMs
                ? failure.googleRateLimit.retryAfterMs
                : Math.max(0, Math.floor(backoffMs * 0.5))
              : failure.googleRateLimit
                ? failure.googleRateLimit.retryAfterMs
                : failure.retryAfter || undefined;
            accountLease?.release({
              status: failure.status,
              retryAfterMs: leaseRetryAfterMs,
              cooldownReason: failure.googleRateLimit?.reason,
              cancelled: signal.aborted,
            });
            if (signal.aborted) {
              circuits.cancel(circuitKey, permit.token);
              circuitResolved = true;
              break modelLoop;
            }
            if (res.headersSent || upstreamOutput) {
              if (shouldTripCircuit(failure)) circuits.fail(circuitKey, model.circuitBreaker, permit.token);
              else circuits.cancel(circuitKey, permit.token);
              circuitResolved = true;
              break modelLoop;
            }
            if (willSwitchAccount) {
              accountSwitches += 1;
              counts.accountSwitches += 1;
              continue;
            }
            if (willRetryAfterBackoff) {
              retryCount += 1;
              counts.retries += 1;
              // Tear down the old attempt before waiting; timeout and error cannot each schedule a retry.
              request?.destroy();
              if (totalTimer) clearTimeout(totalTimer);
              signal.removeEventListener('abort', abort);
              await delay(backoffMs, signal);
            } else {
              modelFailed = shouldTripCircuit(failure);
              break;
            }
          } finally {
            if (totalTimer) clearTimeout(totalTimer);
            signal.removeEventListener('abort', abort);
            request?.destroy();
            accountLease?.release();
            clearRequestState(stateKey);
          }
        }
        if (modelFailed) circuits.fail(circuitKey, model.circuitBreaker, permit.token);
        else circuits.cancel(circuitKey, permit.token);
        circuitResolved = true;
        if (!failure.mayFallback) break;
      } finally {
        if (!circuitResolved) circuits.cancel(circuitKey, permit.token);
      }
    }
    if (!signal.aborted && !res.writableEnded && !res.destroyed) {
      if (res.headersSent) {
        res.write(`event: error\ndata: ${JSON.stringify(rpcErrorPayload(failure))}\n\n`);
      } else {
        const headers: http.OutgoingHttpHeaders = { 'Content-Type': 'application/json' };
        if (failure.status === 429 || failure.status === 503) {
          headers['Retry-After'] = String(Math.max(1, Math.ceil((failure.retryAfter || 1000) / 1000)));
        }
        res.writeHead(failure.status, headers);
        res.write(JSON.stringify(rpcErrorPayload(failure)));
      }
      res.end();
    }
  } catch {
    if (!signal.aborted && !res.writableEnded && !res.destroyed) {
      const fallbackErr = new UpstreamError('Model request failed.', 502);
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rpcErrorPayload(fallbackErr)));
    }
  } finally {
    res.removeListener('close', onClose);
    controllers.delete(controller);
    counts.active -= 1;
    diagnostic.finish({
      outcome: signal.aborted ? 'cancelled' : completed ? 'succeeded' : 'failed',
      status: signal.aborted ? undefined : completed ? 200 : failure.status,
      model: effectiveModel.name,
      provider: effectiveModel.provider,
      headerLatencyMs: lastHeaderLatencyMs,
    });
    if (!completed) {
      if (signal.aborted) counts.cancelled += 1;
      else counts.failed += 1;
    }
  }
}
