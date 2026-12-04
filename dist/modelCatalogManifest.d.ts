import { type ApiFormat } from './providers';
import { type ModelIdentity } from './modelIdentity';
export declare const CUSTOM_MODEL_CATALOG_FILENAME = "custom_model_catalog.json";
export declare const CUSTOM_MODEL_CATALOG_SCHEMA_VERSION: 1;
export type BillingScope = 'google-pool' | 'local' | 'byok';
export interface CustomModelPricing {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    currency?: string;
}
export interface CustomModelCatalogEntry {
    name: string;
    catalogId: string;
    placeholderId: string | null;
    placeholderValue: number | null;
    displayName: string;
    externalModelName: string;
    provider: string;
    apiFormat: ApiFormat;
    enabled: boolean;
    contextWindow: number | null;
    maxOutputTokens: number | null;
    reasoningEffort: string | null;
    billingScope: BillingScope;
    pricing: CustomModelPricing | null;
}
export interface CustomModelCatalogManifest {
    schemaVersion: typeof CUSTOM_MODEL_CATALOG_SCHEMA_VERSION;
    updatedAt: string;
    models: CustomModelCatalogEntry[];
}
export interface CatalogSourceModel {
    name: string;
    displayName?: string;
    externalModelName?: string;
    provider: string;
    apiFormat?: ApiFormat | string;
    apiUrl?: string;
    enabled?: boolean;
    contextWindow?: number;
    maxOutputTokens?: number;
    reasoningEffort?: string;
    googlePool?: unknown;
    googleAccounts?: unknown;
    pricing?: unknown;
}
export declare function deriveBillingScope(model: Pick<CatalogSourceModel, 'provider' | 'apiFormat' | 'apiUrl' | 'googlePool'>): BillingScope;
export declare function sanitizePricing(raw: unknown): CustomModelPricing | null;
/**
 * Strict allowlist serializer. Never spreads model records so credentials,
 * custom headers, URLs, prompts, and extraBody can never be emitted.
 */
export declare function buildCustomModelCatalogEntries(models: CatalogSourceModel[], identities?: ModelIdentity[]): CustomModelCatalogEntry[];
export declare function writeCustomModelCatalog(dataDirectory: string, models: CatalogSourceModel[], identities?: ModelIdentity[]): boolean;
//# sourceMappingURL=modelCatalogManifest.d.ts.map