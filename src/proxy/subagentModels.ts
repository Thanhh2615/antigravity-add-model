import type { CustomModel } from '../proxy';
import { catalogModelSlug, localModelSlug } from './modelCatalog';

const lastSegment = (value: string) => value.slice(value.lastIndexOf('/') + 1);

/** Resolve saved names first; ambiguous aliases and disabled entries never select another model. */
export function resolveConfiguredSubagentModel(models: CustomModel[], selector: string): CustomModel | undefined {
  if (typeof selector !== 'string' || !selector.trim()) return undefined;
  const exactMatches = models.filter((model) => model.name === selector);
  if (exactMatches.length) {
    return exactMatches.length === 1 && exactMatches[0].enabled !== false ? exactMatches[0] : undefined;
  }
  const alias = selector.replace(/^models\//, '');
  if (!alias.trim()) return undefined;
  const aliasTail = lastSegment(alias);
  // A looser tier is only consulted when every stricter tier found nothing, so a
  // fuzzy match can never make an alias that used to be unique ambiguous.
  const tiers: ((model: CustomModel) => boolean)[] = [
    (model) => catalogModelSlug(model, models) === alias || localModelSlug(model) === alias,
    (model) =>
      model.name === `models/${alias}` ||
      [model.displayName, model.externalModelName].some((name) => name === selector || name === alias),
    (model) =>
      aliasTail.length > 0 &&
      [model.name, model.externalModelName].some(
        (name) => typeof name === 'string' && lastSegment(name) === aliasTail,
      ),
  ];
  for (const tier of tiers) {
    const matches = models.filter(tier);
    if (matches.length) return matches.length === 1 && matches[0].enabled !== false ? matches[0] : undefined;
  }
  return undefined;
}
