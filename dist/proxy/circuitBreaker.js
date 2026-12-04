"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CircuitBreaker = void 0;
const DEFAULT_MAX_STATES = 512;
/** One half-open probe per model; other callers use their configured fallback. */
class CircuitBreaker {
    constructor(now = Date.now, maxStates = DEFAULT_MAX_STATES) {
        this.now = now;
        this.states = new Map();
        this.maxStates = Math.max(1, Math.floor(maxStates));
    }
    evictIfNeeded() {
        while (this.states.size > this.maxStates) {
            let victim;
            for (const [candidateKey, candidateState] of this.states) {
                if (!candidateState.probing && candidateState.openedAt === undefined) {
                    victim = candidateKey;
                    break;
                }
            }
            if (victim === undefined) {
                for (const [candidateKey, candidateState] of this.states) {
                    if (!candidateState.probing) {
                        victim = candidateKey;
                        break;
                    }
                }
            }
            if (victim === undefined)
                victim = this.states.keys().next().value;
            if (victim === undefined)
                break;
            this.states.delete(victim);
        }
    }
    acquirePermit(key, options = {}) {
        if (options.enabled === false)
            return { acquired: true, probing: false };
        const state = this.states.get(key);
        if (!state || state.openedAt === undefined)
            return { acquired: true, probing: false };
        if (state.probing || this.now() - state.openedAt < (options.cooldownMs ?? 30000)) {
            return { acquired: false, probing: false };
        }
        const token = Symbol('circuit-probe');
        state.probing = true;
        state.probeOwner = token;
        this.states.delete(key);
        this.states.set(key, state);
        return { acquired: true, probing: true, token };
    }
    acquire(key, options = {}) {
        if (options.enabled === false)
            return true;
        const state = this.states.get(key);
        if (!state || state.openedAt === undefined)
            return true;
        if (state.probing || this.now() - state.openedAt < (options.cooldownMs ?? 30000))
            return false;
        state.probing = true;
        state.probeOwner = undefined;
        return true;
    }
    succeed(key, token) {
        const state = this.states.get(key);
        if (!state)
            return;
        if (token !== undefined && state.probing && state.probeOwner !== undefined && state.probeOwner !== token) {
            // Even if another caller is probing, an active success proves upstream recovered.
            this.states.delete(key);
            return;
        }
        this.states.delete(key);
    }
    fail(key, options = {}, token) {
        if (options.enabled === false)
            return;
        const state = this.states.get(key) || { failures: 0, probing: false };
        const ownsProbe = state.probing && (token === state.probeOwner || (token === undefined && state.probeOwner === undefined));
        state.failures += 1;
        if (ownsProbe || state.failures >= (options.failureThreshold ?? 3))
            state.openedAt = this.now();
        if (ownsProbe) {
            state.probing = false;
            state.probeOwner = undefined;
        }
        this.states.delete(key);
        this.states.set(key, state);
        this.evictIfNeeded();
    }
    cancel(key, token) {
        const state = this.states.get(key);
        if (!state || !state.probing)
            return;
        if (token !== undefined && state.probeOwner !== token)
            return;
        if (token === undefined && state.probeOwner !== undefined)
            return;
        state.probing = false;
        state.probeOwner = undefined;
    }
    snapshot() {
        const states = [...this.states.values()];
        return {
            tracked: states.length,
            open: states.filter((s) => s.openedAt !== undefined).length,
            probing: states.filter((s) => s.probing).length,
        };
    }
}
exports.CircuitBreaker = CircuitBreaker;
//# sourceMappingURL=circuitBreaker.js.map