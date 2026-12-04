export type DiagnosticOutcome = 'succeeded' | 'failed' | 'cancelled';
export interface DiagnosticRequest {
    id: string;
    timestamp: number;
    model: string;
    provider: string;
    stream: boolean;
    kind: 'request' | 'generation-test';
    outcome: DiagnosticOutcome;
    status?: number;
    latencyMs: number;
    headerLatencyMs?: number;
    conversationId?: string;
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
    thoughtTokens?: number;
}
export type DiagnosticsEntry = DiagnosticRequest;
export declare function recordRequest(input: Omit<DiagnosticRequest, 'id' | 'timestamp'> & {
    id?: string;
    timestamp?: number;
}): DiagnosticRequest;
export declare function beginDiagnosticRequest(input: {
    model: string;
    provider: string;
    stream: boolean;
    kind?: 'request' | 'generation-test';
    conversationId?: string;
}): {
    /** Usage belongs to the final attempted provider/model, not a sum of retry billing. */
    resetUsage(): void;
    observe(value: unknown, format: "openai" | "anthropic" | "google"): void;
    finish(result: {
        outcome: DiagnosticOutcome;
        status?: number;
        model?: string;
        provider?: string;
        headerLatencyMs?: number;
        conversationId?: string;
    }): void;
};
export declare function latestMeasuredUsageForConversation(conversationId: string): {
    inputTokens: number;
    outputTokens?: number;
    cachedTokens?: number;
    thoughtTokens?: number;
    model: string;
    timestamp: number;
} | undefined;
export declare function getDiagnostics(): {
    success: boolean;
    startedAt: number;
    active: number;
    capacity: number;
    summary: {
        requests: number;
        succeeded: number;
        failed: number;
        cancelled: number;
        measuredRequests: number;
        measuredInputRequests: number;
        measuredOutputRequests: number;
        measuredCachedRequests: number;
        measuredThoughtRequests: number;
        inputTokens: number;
        outputTokens: number;
        cachedTokens: number;
        thoughtTokens: number;
    };
    recentModels: string[];
    requests: {
        id: string;
        timestamp: number;
        model: string;
        provider: string;
        stream: boolean;
        kind: "request" | "generation-test";
        outcome: DiagnosticOutcome;
        status?: number;
        latencyMs: number;
        headerLatencyMs?: number;
        conversationId?: string;
        inputTokens?: number;
        outputTokens?: number;
        cachedTokens?: number;
        thoughtTokens?: number;
    }[];
};
export declare function getRecentModelNames(): string[];
export declare function clearDiagnostics(): {
    success: boolean;
};
//# sourceMappingURL=diagnostics.d.ts.map