/** Verified against the Antigravity IDE 2.5.5 Model enum: M0..M650 = 1000..1650. */
export declare const NATIVE_MODEL_CAPACITY = 651;
export interface IdentityModel {
    name: string;
    displayName?: string;
    externalModelName?: string;
}
export interface ModelIdentity {
    name: string;
    catalogId: string;
    placeholderId?: string;
    placeholderValue?: number;
}
export declare function getIdentityMemoStats(): {
    hits: number;
    misses: number;
};
/**
 * Read persisted native identities without acquiring locks or writing files.
 * Returns catalogId-only entries when custom_model_identities.json does not exist or cannot be read.
 */
export declare function readModelIdentitiesSnapshot(dataDirectory: string, models: IdentityModel[]): ModelIdentity[];
export declare function legacyPlaceholderId(model: IdentityModel): string;
export declare function placeholderIndex(value: unknown): number | undefined;
/** Check whether a raw placeholder selector was allocated to a custom model (even if disabled/removed). */
export declare function isOwnedCustomPlaceholder(dataDirectory: string, selector: unknown): boolean;
/**
 * Persist enum ownership independently of model ordering, display labels and secrets.
 * Removed models retain their assignment so cached IDE selections never select a different model.
 * Native enum reservations survive offline catalog fallback; a newly observed native owner wins.
 */
export declare function allocateModelIdentities(dataDirectory: string, models: IdentityModel[], upstream?: unknown): ModelIdentity[];
//# sourceMappingURL=modelIdentity.d.ts.map