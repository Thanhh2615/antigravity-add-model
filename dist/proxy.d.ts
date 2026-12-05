/**
 * Antigravity Local Proxy Server.
 * Routes requests to Google, OpenAI, Anthropic, Ollama, and custom provider endpoints.
 * Intercepts model lists to inject user-defined custom models.
 */
import * as http from 'http';
type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export interface CustomModel {
    name: string;
    displayName: string;
    description: string;
    provider: string;
    apiKey: string;
    apiUrl: string;
    externalModelName: string;
    allowUnauthorized?: boolean;
    encrypted?: boolean;
    _slug?: string;
    timeout?: number;
    maxRetries?: number;
    enabled?: boolean;
    nativeRoles?: import('./proxy/modelCatalog').NativeModelRole[];
    apiFormat?: import('./providers').ApiFormat;
    fallbackModels?: string[];
    reasoningEffort?: ReasoningEffort;
    defaultReasoningEffort?: ReasoningEffort;
    supportedReasoningEfforts?: ReasoningEffort[];
    compactionReasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
    compactionThresholdPercent?: number;
    thinkingBudget?: number;
    maxOutputTokens?: number;
    contextWindow?: number;
    idleTimeout?: number;
    retryBudgetMs?: number;
    circuitBreaker?: import('./proxy/circuitBreaker').CircuitBreakerOptions;
    customHeaders?: Record<string, string>;
    encryptedHeaders?: boolean;
    extraBody?: Record<string, unknown>;
    /** Extra instructions appended after Antigravity's own system instruction for this model. */
    systemPrompt?: string;
    rawUrl?: boolean;
    gateway?: boolean;
    supportsVision?: boolean;
    supportsThinking?: boolean;
    googleProject?: string;
    googleAccounts?: import('./googleAccounts').GoogleAccount[];
    googlePool?: import('./googleAccounts').GooglePoolOptions;
    encryptedGoogleAccounts?: boolean;
    pricing?: import('./modelCatalogManifest').CustomModelPricing;
}
interface GeminiRequestBody {
    [key: string]: unknown;
    model?: string;
    modelId?: string;
    model_id?: string;
    sessionId?: string;
    conversationId?: string;
    labels?: Record<string, unknown>;
    request?: GeminiRequestBody;
    systemInstruction?: {
        parts: {
            text?: string;
        }[];
    };
    contents?: {
        parts?: {
            text?: string;
            functionCall?: unknown;
            functionResponse?: unknown;
            thought?: boolean;
        }[];
        role?: string;
    }[];
    tools?: unknown[];
    generationConfig?: {
        temperature?: number;
        maxOutputTokens?: number;
    };
}
export interface ProxyStartOptions {
    /** Fixed loopback port for the IDE service; no automatic port fallback. */
    port?: number;
    dataDirectory?: string;
    /** Addon-owned HTTP management routes. Return true when handled. */
    handleManagement?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean;
    /** IDE service has no owned desktop LS; never reuse desktop routing/origin exceptions. */
    allowLanguageServerRouting?: boolean;
    /** Bound draining of unfinished requests on shutdown (default 1500 ms). */
    shutdownGraceMs?: number;
    /** IDE account bootstrap uses PROD, then the account's declared Cloud Code tier. */
    ideCloudCodeRouting?: boolean;
}
import type { ModelCapabilities } from './proxy/modelUtils';
/** Registered by the desktop with its own live language-server port getter. */
export declare function setLanguageServerPortResolver(resolve: () => number | undefined): void;
export declare function toProtoInt32(value: unknown, fallback: number): number;
export declare function resolveModelProviderForCatalog(model: CustomModel): string;
export declare function catalogThinkingConfig(model: CustomModel, cap: ModelCapabilities): Record<string, unknown>;
export declare function loadCustomModels(options?: {
    includeDisabled?: boolean;
}): CustomModel[];
export declare function resolveFileData(body: GeminiRequestBody, reqHeaders: Record<string, string | string[] | undefined>, downstream: http.ServerResponse): Promise<void>;
interface ProtoField {
    tag: number;
    wireType: number;
    fieldNum: number;
    value: number | Buffer | ProtoField[];
    start: number;
    end: number;
}
export declare function readVarint(buf: Buffer, offset: number): {
    value: number;
    bigValue: bigint;
    bytes: number;
};
export declare function encodeVarint(value: number | bigint): Buffer;
export declare function parseProto(buf: Buffer, offset: number, end: number): ProtoField[];
export declare function encodeProtoBuf(fields: {
    tag: number;
    value: Buffer;
}[]): Buffer;
export declare function startProxy(options?: ProxyStartOptions): Promise<number>;
export declare function stopProxy(): Promise<void>;
export declare function getProxyPort(): number;
export {};
//# sourceMappingURL=proxy.d.ts.map