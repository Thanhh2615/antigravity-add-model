export interface CircuitBreakerOptions {
    enabled?: boolean;
    failureThreshold?: number;
    cooldownMs?: number;
}
export interface CircuitPermit {
    acquired: boolean;
    probing: boolean;
    token?: symbol;
}
/** One half-open probe per model; other callers use their configured fallback. */
export declare class CircuitBreaker {
    private readonly now;
    private readonly states;
    private readonly maxStates;
    constructor(now?: () => number, maxStates?: number);
    private evictIfNeeded;
    acquirePermit(key: string, options?: CircuitBreakerOptions): CircuitPermit;
    acquire(key: string, options?: CircuitBreakerOptions): boolean;
    succeed(key: string, token?: symbol): void;
    fail(key: string, options?: CircuitBreakerOptions, token?: symbol): void;
    cancel(key: string, token?: symbol): void;
    snapshot(): {
        tracked: number;
        open: number;
        probing: number;
    };
}
//# sourceMappingURL=circuitBreaker.d.ts.map