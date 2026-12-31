import { US_NATIVE_MODELS, extractSlug, isExcludedModelSlug, lookupFireworksContext, sortFireworksModels, stripModeSuffix, } from "./fireworks-catalog-models.mjs";
import { extractExplicitCanonicalIds, parseOpenModels, parsePricing, parseServerlessModes, parseUsOnly, } from "./fireworks-catalog-tables.mjs";
export function parseFireworksDocsCatalog(docs, region) {
    const rawModels = new Set();
    const usColumnModels = new Set();
    const docContexts = Object.create(null);
    const baseSlugContexts = Object.create(null);
    const recordContext = (id, est) => {
        if (est === null)
            return;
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
    const addModel = (id, ctx = null) => {
        if (id === "")
            return;
        if (id !== "auto") {
            const slug = extractSlug(id);
            if (isExcludedModelSlug(slug))
                return;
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
    const usRouterBaseSlugs = new Set();
    for (const id of rawModels) {
        const slug = extractSlug(id).toLowerCase();
        if (slug.endsWith("-us")) {
            usRouterBaseSlugs.add(slug.slice(0, -3));
        }
    }
    const filtered = new Set();
    for (const id of rawModels) {
        if (id === "auto")
            continue;
        const slug = extractSlug(id).toLowerCase();
        if (region === "us") {
            if (slug.endsWith("-us")) {
                filtered.add(id);
            }
            else if (US_NATIVE_MODELS.has(id)) {
                filtered.add(id);
            }
            else if (usColumnModels.has(id) && !usRouterBaseSlugs.has(slug)) {
                filtered.add(id);
            }
        }
        else {
            if (slug.endsWith("-us"))
                continue;
            filtered.add(id);
        }
    }
    const modelContexts = Object.create(null);
    if (filtered.size === 0) {
        return { models: [], modelContexts };
    }
    filtered.add("auto");
    const sorted = sortFireworksModels(filtered);
    for (const id of sorted) {
        if (id === "auto")
            continue;
        const directDoc = Object.hasOwn(docContexts, id) ? docContexts[id] : undefined;
        const baseSlug = stripModeSuffix(extractSlug(id)).toLowerCase();
        const baseDoc = Object.hasOwn(baseSlugContexts, baseSlug) ? baseSlugContexts[baseSlug] : undefined;
        const verified = lookupFireworksContext(id);
        let resolved;
        if (directDoc?.exact) {
            resolved = directDoc.tokens;
        }
        else if (verified !== undefined) {
            resolved = verified;
        }
        else if (directDoc !== undefined) {
            resolved = directDoc.tokens;
        }
        else if (baseDoc !== undefined) {
            resolved = baseDoc.tokens;
        }
        if (resolved !== undefined && Number.isSafeInteger(resolved) && resolved > 0) {
            modelContexts[id] = resolved;
        }
    }
    return { models: sorted, modelContexts };
}
