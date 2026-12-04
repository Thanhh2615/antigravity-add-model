"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.resolveConfiguredSubagentModel = resolveConfiguredSubagentModel;
const modelCatalog_1 = require("./modelCatalog");
const lastSegment = (value) => value.slice(value.lastIndexOf('/') + 1);
/** Resolve saved names first; ambiguous aliases and disabled entries never select another model. */
function resolveConfiguredSubagentModel(models, selector) {
    if (typeof selector !== 'string' || !selector.trim())
        return undefined;
    const exactMatches = models.filter((model) => model.name === selector);
    if (exactMatches.length) {
        return exactMatches.length === 1 && exactMatches[0].enabled !== false ? exactMatches[0] : undefined;
    }
    const alias = selector.replace(/^models\//, '');
    if (!alias.trim())
        return undefined;
    const aliasTail = lastSegment(alias);
    // A looser tier is only consulted when every stricter tier found nothing, so a
    // fuzzy match can never make an alias that used to be unique ambiguous.
    const tiers = [
        (model) => (0, modelCatalog_1.catalogModelSlug)(model, models) === alias || (0, modelCatalog_1.localModelSlug)(model) === alias,
        (model) => model.name === `models/${alias}` ||
            [model.displayName, model.externalModelName].some((name) => name === selector || name === alias),
        (model) => aliasTail.length > 0 &&
            [model.name, model.externalModelName].some((name) => typeof name === 'string' && lastSegment(name) === aliasTail),
    ];
    for (const tier of tiers) {
        const matches = models.filter(tier);
        if (matches.length)
            return matches.length === 1 && matches[0].enabled !== false ? matches[0] : undefined;
    }
    return undefined;
}
//# sourceMappingURL=subagentModels.js.map