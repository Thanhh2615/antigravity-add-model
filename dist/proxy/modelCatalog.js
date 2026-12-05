"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.legacyModelSlug = legacyModelSlug;
exports.localModelSlug = localModelSlug;
exports.catalogModelSlug = catalogModelSlug;
exports.matchesModelSlug = matchesModelSlug;
exports.fallbackModelDisplayName = fallbackModelDisplayName;
exports.catalogDisplayNames = catalogDisplayNames;
exports.mergeOrchestratorModelRoles = mergeOrchestratorModelRoles;
exports.mergeCloudCodeCatalog = mergeCloudCodeCatalog;
const node_crypto_1 = require("node:crypto");
const slugPart = (value) => value
    .replace(/^models\//, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
function legacyModelSlug(model) {
    return 'custom-' + slugPart(model.externalModelName || model.name);
}
/** An always-available routing alias tied to the saved model, including its effort settings. */
function localModelSlug(model) {
    return `custom-${slugPart(model.name)}-${(0, node_crypto_1.createHash)('sha256').update(model.name).digest('hex').slice(0, 12)}`;
}
function catalogModelSlug(model, models) {
    const legacy = legacyModelSlug(model);
    return models.filter((item) => legacyModelSlug(item) === legacy).length === 1 &&
        !models.some((item) => item.name !== model.name && localModelSlug(item) === legacy)
        ? legacy
        : localModelSlug(model);
}
function matchesModelSlug(model, value, models) {
    const id = value.replace(/^models\//, '');
    return id === localModelSlug(model) || id === catalogModelSlug(model, models);
}
function fallbackModelDisplayName(model) {
    const display = typeof model.displayName === 'string' ? model.displayName.trim() : '';
    if (display)
        return display;
    const external = typeof model.externalModelName === 'string' ? model.externalModelName.trim() : '';
    if (external)
        return external;
    return (String(model.name || '')
        .replace(/^models\//, '')
        .trim() || String(model.name || ''));
}
/** The native IDE resolves sorted options by label, so display labels must also be unique. */
function catalogDisplayNames(models, upstream = {}) {
    const used = new Set();
    if (upstream && typeof upstream === 'object') {
        for (const key of ['models', 'availableModels', 'available_models']) {
            const collection = upstream[key];
            if (!collection || typeof collection !== 'object')
                continue;
            for (const entry of Object.values(collection)) {
                if (typeof entry?.displayName === 'string')
                    used.add(entry.displayName);
            }
        }
    }
    const counts = new Map();
    for (const model of models) {
        const label = fallbackModelDisplayName(model);
        counts.set(label, (counts.get(label) || 0) + 1);
    }
    const labels = new Map();
    for (const model of [...models].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        const base = fallbackModelDisplayName(model);
        let label = base;
        if (counts.get(base) > 1 || used.has(label))
            label = `${base} (${model.name.replace(/^models\//, '')})`;
        let suffix = 2;
        while (used.has(label))
            label = `${base} (${model.name.replace(/^models\//, '')} #${suffix++})`;
        used.add(label);
        labels.set(model.name, label);
    }
    return labels;
}
/**
 * Append opted-in custom catalog IDs to the `orchestrator-model-roles` flag in a
 * Cloud Code `ListExperimentsResponse` without touching any other flag or order.
 */
function mergeOrchestratorModelRoles(upstream, roles) {
    if (!roles.orchestrators.length && !roles.executors.length)
        return { changed: false, payload: upstream };
    if (!upstream || typeof upstream !== 'object' || Array.isArray(upstream)) {
        return { changed: false, payload: upstream };
    }
    const root = upstream;
    if (!Array.isArray(root.flags))
        return { changed: false, payload: upstream };
    const flagIndex = root.flags.findIndex((entry) => Boolean(entry) &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        entry.name === 'orchestrator-model-roles');
    if (flagIndex < 0)
        return { changed: false, payload: upstream };
    const flag = root.flags[flagIndex];
    const valueKey = typeof flag.stringValue === 'string'
        ? 'stringValue'
        : typeof flag.string_value === 'string'
            ? 'string_value'
            : null;
    if (!valueKey)
        return { changed: false, payload: upstream };
    let decoded;
    try {
        decoded = JSON.parse(flag[valueKey]);
    }
    catch {
        return { changed: false, payload: upstream };
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
        return { changed: false, payload: upstream };
    }
    const roleMap = decoded;
    if (!Array.isArray(roleMap.orchestrators) || !Array.isArray(roleMap.executors)) {
        return { changed: false, payload: upstream };
    }
    const appendUnique = (existing, additions) => {
        const seen = new Set(existing);
        const next = [...existing];
        let added = false;
        for (const id of additions) {
            if (!id || seen.has(id))
                continue;
            seen.add(id);
            next.push(id);
            added = true;
        }
        return { next, added };
    };
    const orchestrators = appendUnique(roleMap.orchestrators, roles.orchestrators);
    const executors = appendUnique(roleMap.executors, roles.executors);
    if (!orchestrators.added && !executors.added)
        return { changed: false, payload: upstream };
    const updatedFlag = {
        ...flag,
        [valueKey]: JSON.stringify({
            ...roleMap,
            orchestrators: orchestrators.next,
            executors: executors.next,
        }),
    };
    return {
        changed: true,
        payload: {
            ...root,
            flags: root.flags.map((entry, index) => (index === flagIndex ? updatedFlag : entry)),
        },
    };
}
const EFFORT_SUFFIX_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const EFFORT_SUFFIX_PATTERN = EFFORT_SUFFIX_ORDER.join('|');
const EFFORT_SLUG_REGEX = new RegExp(`^(.+)-(${EFFORT_SUFFIX_PATTERN})$`);
const EFFORT_LABEL_REGEX = new RegExp(`\\s*\\((${EFFORT_SUFFIX_PATTERN})(?:\\s+thinking)?\\)\\s*$`, 'i');
const THINKING_DISPLAY_NAME = {
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'Extra',
    max: 'Max',
    ultra: 'Ultra',
};
function buildCustomGroupedModels(entries, existingGrouped) {
    const buckets = new Map();
    for (const entry of entries) {
        const match = entry.slug.match(EFFORT_SLUG_REGEX);
        if (!match)
            continue;
        const groupKey = match[1];
        const suffix = match[2];
        if (Object.prototype.hasOwnProperty.call(existingGrouped, groupKey))
            continue;
        let map = buckets.get(groupKey);
        if (!map) {
            map = new Map();
            buckets.set(groupKey, map);
        }
        if (!map.has(suffix))
            map.set(suffix, entry);
    }
    const customGrouped = {};
    for (const [groupKey, bySuffix] of buckets) {
        const orderedSuffixes = EFFORT_SUFFIX_ORDER.filter((s) => bySuffix.has(s));
        if (orderedSuffixes.length < 2)
            continue;
        const firstEntry = bySuffix.get(orderedSuffixes[0]);
        const rawLabel = typeof firstEntry.mapEntry.displayName === 'string' && firstEntry.mapEntry.displayName
            ? firstEntry.mapEntry.displayName
            : groupKey;
        const stripped = rawLabel.replace(EFFORT_LABEL_REGEX, '').trim();
        const defaultThinkingSuffix = orderedSuffixes.includes('medium')
            ? 'medium'
            : orderedSuffixes.includes('high')
                ? 'high'
                : orderedSuffixes[0];
        customGrouped[groupKey] = {
            displayName: stripped || groupKey,
            supportedThinkingLevels: orderedSuffixes.map((thinkingSuffix) => ({
                thinkingSuffix,
                thinkingDisplayName: THINKING_DISPLAY_NAME[thinkingSuffix],
            })),
            defaultThinkingSuffix,
        };
    }
    return customGrouped;
}
/** Preserve native metadata while advertising only configured custom models in every response shape. */
function mergeCloudCodeCatalog(upstream, entries) {
    const result = upstream && typeof upstream === 'object' && !Array.isArray(upstream)
        ? { ...upstream }
        : {};
    let merged = false;
    for (const key of ['models', 'availableModels', 'available_models']) {
        const value = result[key];
        if (Array.isArray(value)) {
            const customNames = new Set(entries.map((entry) => entry.listEntry.name));
            result[key] = [
                ...entries.map((entry) => ({ ...entry.listEntry })),
                ...value.filter((item) => !customNames.has(item?.name)),
            ];
            merged = true;
        }
        else if (value && typeof value === 'object') {
            result[key] = {
                ...value,
                ...Object.fromEntries(entries.map((entry) => [entry.slug, { ...entry.mapEntry }])),
            };
            merged = true;
        }
    }
    if (!merged)
        result.models = Object.fromEntries(entries.map((entry) => [entry.slug, { ...entry.mapEntry }]));
    if (!entries.length)
        return result;
    const existingGrouped = result.groupedModels && typeof result.groupedModels === 'object' && !Array.isArray(result.groupedModels)
        ? result.groupedModels
        : {};
    const customGrouped = buildCustomGroupedModels(entries, existingGrouped);
    if (Object.keys(customGrouped).length > 0) {
        result.groupedModels = { ...existingGrouped, ...customGrouped };
    }
    const ids = [...new Set(entries.map((entry) => entry.slug))];
    const sorts = Array.isArray(result.agentModelSorts) ? result.agentModelSorts : [];
    let attached = false;
    result.agentModelSorts = sorts.map((sort) => {
        if (attached || !sort || typeof sort !== 'object' || !Array.isArray(sort.groups))
            return sort;
        return {
            ...sort,
            groups: sort.groups.map((group) => {
                if (attached || !group || typeof group !== 'object')
                    return group;
                const original = group;
                if (!Array.isArray(original.modelIds))
                    return group;
                attached = true;
                return { ...original, modelIds: [...new Set([...original.modelIds, ...ids])] };
            }),
        };
    });
    if (!attached)
        result.agentModelSorts.push({ displayName: 'Custom models', groups: [{ modelIds: ids }] });
    return result;
}
//# sourceMappingURL=modelCatalog.js.map