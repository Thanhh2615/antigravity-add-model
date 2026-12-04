/**
 * Shared translator utility functions.
 * Extracted from proxy.js to avoid duplication across translator modules.
 */
export interface GeminiParameterProperties {
    type?: string;
    properties?: GeminiParameterProperties;
    items?: GeminiParameterProperties;
    [key: string]: unknown;
}
export interface ToolCallArgs {
    CommandLine?: string;
    Cwd?: string;
    [key: string]: unknown;
}
export interface TranslatedToolCall {
    name: string;
    args: Record<string, unknown>;
}
export interface TranslatedCallInfo {
    originalName: string;
    translatedName: string;
    cmd: string;
    cwd?: string;
}
export interface MatchResult {
    Filename: string;
    LineNumber: number;
    LineContent: string;
}
export interface DirectoryItem {
    name: string;
    isDir: boolean;
    sizeBytes?: number;
}
export interface FileListResponse {
    files?: DirectoryItem[];
    children?: DirectoryItem[];
    content?: string;
    CodeContent?: string;
}
export type ToolResponse = string | DirectoryItem[] | MatchResult[] | FileListResponse;
/** Tool declarations belong to one request, never to a shared model/session cache. */
export type ToolSchemas = ReadonlyMap<string, unknown>;
export declare function collectToolSchemas(body: unknown): ToolSchemas;
/** Resolve an undeclared OpenCode/CLI tool alias onto its declared Antigravity target tool. */
export declare function resolveUndeclaredToolAlias(name: string, schemas?: ToolSchemas): string;
/**
 * Resolve explicit legacy aliases only, then coerce stringified scalar values
 * against declared JSON Schema property types. Live declarations take precedence
 * over historical tool signatures; arbitrary values must never become file paths.
 */
export declare function normalizeToolArgs(name: string, args: Record<string, unknown> | null | undefined, schemas?: ToolSchemas): Record<string, unknown>;
/** Return a provider-compatible copy without changing the caller's tool schema. */
export declare function normalizeToolSchema(schema: object): Record<string, unknown>;
/**
 * Coerce a normalized tool schema for strict OpenAI / Anthropic tool declarations:
 * strips Gemini-only keywords, converts `nullable`, guarantees object `properties`
 * and array `items`, and restricts `required` to declared properties.
 */
export declare function sanitizeProviderToolSchema(schema: object): Record<string, unknown>;
/** Safely parse/coerce tool call arguments into a plain JSON object. */
export declare function safeToolArgsObject(raw: unknown): Record<string, unknown>;
/**
 * Deterministically normalize a tool-call ID for OpenAI (<= 40 chars) or
 * Anthropic (`^[a-zA-Z0-9_-]{1,64}$`). Valid IDs within bounds are preserved verbatim.
 */
export declare function normalizeToolCallId(rawId: unknown, format: 'openai' | 'anthropic', fallbackSeed: string): string;
export interface ToolCallTracker {
    registerCall(rawId: unknown, funcName: string, callIndex: number): string;
    resolveResponse(rawId: unknown, funcName: string, responseIndex: number): {
        id: string;
        paired: boolean;
    };
    drainOrphanedCalls(): Array<{
        id: string;
        name: string;
    }>;
    nextTurn(): void;
}
/**
 * Shared history-turn tracker pairing Gemini `functionCall` and `functionResponse`
 * IDs deterministically while detecting orphaned calls or results.
 */
export declare function createToolCallTracker(format: 'openai' | 'anthropic', fallbackIdsByName?: Record<string, string>): ToolCallTracker;
/**
 * Recursively converts Gemini parameter types (UPPERCASE) to lowercase format.
 * Gemini uses uppercase (STRING, NUMBER); OpenAI/Anthropic need lowercase.
 */
export declare function fixParamTypes(properties: Record<string, unknown> | undefined): void;
/**
 * Translates generic shell/terminal commands (run_command) into native Antigravity file tools.
 */
export declare function translateToolCallToNative(name: string, args: ToolCallArgs, schemas?: ToolSchemas): TranslatedToolCall;
/**
 * Formats native file tool outputs (JSON/Array) back into standard textual command-line outputs.
 */
export declare function formatTranslatedResponse(translatedInfo: TranslatedCallInfo, responseData: unknown): string;
/** Normalizes a MIME header value to its lowercase base type (`type/subtype`). */
export declare function normalizeMimeBase(mimeType: unknown): string;
/**
 * Decodes UTF-8 text or source-code inlineData attachments to plain text,
 * rejecting binary/NUL/non-UTF-8 payloads and enforcing a byte cap.
 */
export declare function decodeInlineTextData(mimeType: string | undefined, data: string | undefined, maxBytes?: number): string | null;
//# sourceMappingURL=utils.d.ts.map