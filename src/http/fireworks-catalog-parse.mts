import type { ContextEstimate } from "./fireworks-catalog-markdown.mts";
import {
  US_NATIVE_MODELS,
  extractSlug,
  isExcludedModelSlug,
  lookupFireworksContext,
  sortFireworksModels,
  stripModeSuffix,
  type FireworksDocsInput,
  type FireworksRegion,
} from "./fireworks-catalog-models.mts";
import {
  extractExplicitCanonicalIds,
  parseOpenModels,
  parsePricing,
  parseServerlessModes,
  parseUsOnly,
} from "./fireworks-catalog-tables.mts";

export function parseFireworksDocsCatalog(
  docs: FireworksDocsInput,
  region: FireworksRegion,
): { models: string[]; modelContexts: Record<string, number> } {
  const rawModels = new Set<string>();
  const usColumnModels = new Set<string>();
  const docContexts = Object.create(null) as Record<string, ContextEstimate>;
  const baseSlugContexts = Object.create(null) as Record<string, ContextEstimate>;

  const recordContext = (id: string, est: ContextEstimate | null): void => {
    if (est === null) return;
    const existing = Object.hasOwn(docContexts, id) ? docContexts[id] : undefined;
    if (existing === undefined || (est.exact && !existing.exact)) {
      docContexts[id] = est;
    }
    const baseSlug = stripModeSuffix(extractSlug(id)).toLowerCase();
    const existingBase = Object.hasOwn(baseSlugContexts, baseSlug) ? baseSlugContexts[baseSlug] : undefined;
    if (existingBase === undefined || (est.exact && !existingBase.exact)) {
      baseSlugContexts[baseSlug] = est;
    }
  };

  const addModel = (id: string, ctx: ContextEstimate | null = null): void => {
    if (id === "") return;
    if (id !== "auto") {
      const slug = extractSlug(id);
      if (isExcludedModelSlug(slug)) return;
    }
    rawModels.add(id);
    recordContext(id, ctx);
  };

  if (typeof docs.openModels === "string" && docs.openModels.trim() !== "") {
    extractExplicitCanonicalIds(docs.openModels, addModel);
    parseOpenModels(docs.openModels, addModel);
  }
  if (typeof docs.serverlessModes === "string" && docs.serverlessModes.trim() !== "") {
    extractExplicitCanonicalIds(docs.serverlessModes, addModel);
    parseServerlessModes(docs.serverlessModes, addModel);
  }
  if (typeof docs.pricing === "string" && docs.pricing.trim() !== "") {
    extractExplicitCanonicalIds(docs.pricing, addModel);
    parsePricing(docs.pricing, addModel);
  }
  if (typeof docs.usOnly === "string" && docs.usOnly.trim() !== "") {
    parseUsOnly(docs.usOnly, addModel, usColumnModels);
  }

  const usRouterBaseSlugs = new Set<string>();
  for (const id of rawModels) {
    const slug = extractSlug(id).toLowerCase();
    if (slug.endsWith("-us")) {
      usRouterBaseSlugs.add(slug.slice(0, -3));
    }
  }

  const filtered = new Set<string>();
  for (const id of rawModels) {
    if (id === "auto") continue;
    const slug = extractSlug(id).toLowerCase();
    if (region === "us") {
      if (slug.endsWith("-us")) {
        filtered.add(id);
      } else if (US_NATIVE_MODELS.has(id)) {
        filtered.add(id);
      } else if (usColumnModels.has(id) && !usRouterBaseSlugs.has(slug)) {
        filtered.add(id);
      }
    } else {
      if (slug.endsWith("-us")) continue;
      filtered.add(id);
    }
  }

  const modelContexts = Object.create(null) as Record<string, number>;
  if (filtered.size === 0) {
    return { models: [], modelContexts };
  }

  filtered.add("auto");
  const sorted = sortFireworksModels(filtered);

  for (const id of sorted) {
    if (id === "auto") continue;
    const directDoc = Object.hasOwn(docContexts, id) ? docContexts[id] : undefined;
    const baseSlug = stripModeSuffix(extractSlug(id)).toLowerCase();
    const baseDoc = Object.hasOwn(baseSlugContexts, baseSlug) ? baseSlugContexts[baseSlug] : undefined;
    const verified = lookupFireworksContext(id);

    let resolved: number | undefined;
    if (directDoc?.exact) {
      resolved = directDoc.tokens;
    } else if (verified !== undefined) {
      resolved = verified;
    } else if (directDoc !== undefined) {
      resolved = directDoc.tokens;
    } else if (baseDoc !== undefined) {
      resolved = baseDoc.tokens;
    }

    if (resolved !== undefined && Number.isSafeInteger(resolved) && resolved > 0) {
      modelContexts[id] = resolved;
    }
  }

  return { models: sorted, modelContexts };
}
