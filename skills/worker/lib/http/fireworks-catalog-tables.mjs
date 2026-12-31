import { BARE_SLUG_RE, MODE_SUFFIX_RE, US_NATIVE_MODELS, canonicalizeBareModelId, isExcludedModelSlug, stripModeSuffix, } from "./fireworks-catalog-models.mjs";
import { detectPricingMode, extractBacktickTokens, isSectionExcluded, isSeparatorRow, normalizeDisplayBase, parseContextWindowText, splitMarkdownRow, unwrapMarkdownToken, updateFenceState, updateHeadingStack, } from "./fireworks-catalog-markdown.mjs";
const CANONICAL_ID_RE = /(?<![A-Za-z0-9/.-])(?<![A-Za-z0-9]_{1,3})accounts\/fireworks\/(models|routers)\/([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/g;
const APP_LINK_RE = /\[([^[\]]+)\]\((https?:\/\/(?:app\.)?fireworks\.ai\/(models|routers)\/fireworks\/([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)(?:\/|\?[^()\s]*|#[^()\s]*)?)\)/gi;
const BARE_APP_URL_RE = /https?:\/\/(?:app\.)?fireworks\.ai\/(models|routers)\/fireworks\/([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)(?:\/|\?[^\s)|]*|#[^\s)|]*)?/gi;
const EXCLUDED_LABEL_RE = /\b(?:embed(?:ding|dings)?|rerank(?:er|ing)?|whisper|speech-to-text|text-to-speech|audio\s+transcription|image\s+generation|video\s+generation|decision\s+model|moderation|ocr)\b/i;
export function extractExplicitCanonicalIds(text, addModel) {
    const stack = [];
    const fence = { char: "", len: 0 };
    for (const line of text.split(/\r?\n/)) {
        const f = updateFenceState(fence, line);
        if (f.isFenceLine)
            continue;
        if (!f.inFence && updateHeadingStack(stack, line))
            continue;
        if (isSectionExcluded(stack))
            continue;
        CANONICAL_ID_RE.lastIndex = 0;
        let m;
        while ((m = CANONICAL_ID_RE.exec(line)) !== null) {
            const full = m[0];
            const slug = m[2];
            if (!isExcludedModelSlug(slug)) {
                addModel(full);
            }
        }
    }
}
export function parseOpenModels(text, addModel) {
    const lines = text.split(/\r?\n/);
    const stack = [];
    const fence = { char: "", len: 0 };
    let modelIdCol = -1;
    let aliasesCol = -1;
    let contextCol = -1;
    let inTable = false;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const f = updateFenceState(fence, line);
        if (f.isFenceLine || f.inFence) {
            inTable = false;
            continue;
        }
        if (updateHeadingStack(stack, line)) {
            inTable = false;
            continue;
        }
        const cells = splitMarkdownRow(line);
        if (cells === null) {
            inTable = false;
            continue;
        }
        if (isSectionExcluded(stack))
            continue;
        if (!inTable) {
            const nextLine = lines[i + 1];
            const nextCells = nextLine !== undefined ? splitMarkdownRow(nextLine) : null;
            if (nextCells !== null && isSeparatorRow(nextCells)) {
                modelIdCol = cells.findIndex((c) => /^(?:model\s*id|id|router\s*id)$/i.test(c.replace(/[*_`]/g, "").trim()));
                aliasesCol = cells.findIndex((c) => /^alias(?:es)?$/i.test(c.replace(/[*_`]/g, "").trim()));
                contextCol = cells.findIndex((c) => /context/i.test(c));
                inTable = modelIdCol !== -1 || aliasesCol !== -1;
                i += 1;
            }
            continue;
        }
        if (isSeparatorRow(cells))
            continue;
        const ctxEst = contextCol !== -1 && cells[contextCol] !== undefined
            ? parseContextWindowText(cells[contextCol])
            : null;
        if (modelIdCol !== -1 && cells[modelIdCol] !== undefined) {
            const cell = cells[modelIdCol];
            const tokens = extractBacktickTokens(cell);
            const candidates = tokens.length > 0
                ? tokens
                : [unwrapMarkdownToken(cell)];
            for (const tok of candidates) {
                const canon = canonicalizeBareModelId(tok, false);
                if (canon !== null)
                    addModel(canon, ctxEst);
            }
        }
        if (aliasesCol !== -1 && cells[aliasesCol] !== undefined) {
            const cell = cells[aliasesCol];
            const spanRe = /`([^`]+)`/g;
            const remainderParts = [];
            let lastIdx = 0;
            let spanMatch;
            while ((spanMatch = spanRe.exec(cell)) !== null) {
                remainderParts.push(cell.slice(lastIdx, spanMatch.index));
                lastIdx = spanMatch.index + spanMatch[0].length;
                for (const piece of (spanMatch[1] ?? "").split(/[,;]/)) {
                    const canon = canonicalizeBareModelId(unwrapMarkdownToken(piece), true);
                    if (canon !== null)
                        addModel(canon, ctxEst);
                }
            }
            remainderParts.push(cell.slice(lastIdx));
            for (const piece of remainderParts.join(",").split(/[,;]/)) {
                const canon = canonicalizeBareModelId(unwrapMarkdownToken(piece), true);
                if (canon !== null)
                    addModel(canon, ctxEst);
            }
        }
    }
}
export function parseServerlessModes(text, addModel) {
    const lines = text.split(/\r?\n/);
    const stack = [];
    const fence = { char: "", len: 0 };
    let currentHeadingMode = null;
    for (const line of lines) {
        const f = updateFenceState(fence, line);
        if (f.isFenceLine || f.inFence)
            continue;
        if (updateHeadingStack(stack, line)) {
            const headingText = line.replace(/^#{1,6}\s+/, "").trim();
            currentHeadingMode = detectPricingMode(headingText, "");
            continue;
        }
        if (isSectionExcluded(stack))
            continue;
        const cells = splitMarkdownRow(line);
        if (cells === null || isSeparatorRow(cells))
            continue;
        CANONICAL_ID_RE.lastIndex = 0;
        if (CANONICAL_ID_RE.test(line))
            continue;
        APP_LINK_RE.lastIndex = 0;
        let m;
        while ((m = APP_LINK_RE.exec(line)) !== null) {
            const label = m[1];
            const kind = m[3].toLowerCase();
            const slug = m[4].toLowerCase();
            if (isExcludedModelSlug(slug) || EXCLUDED_LABEL_RE.test(label))
                continue;
            const rowMode = detectPricingMode(label, "") ?? currentHeadingMode;
            if (MODE_SUFFIX_RE.test(slug) || kind === "routers") {
                addModel(`accounts/fireworks/routers/${slug}`);
            }
            else if (rowMode !== null) {
                addModel(`accounts/fireworks/routers/${slug}-${rowMode}`);
            }
            else {
                addModel(`accounts/fireworks/models/${slug}`);
            }
        }
    }
}
export function parsePricing(text, addModel) {
    const lines = text.split(/\r?\n/);
    const stack = [];
    const fence = { char: "", len: 0 };
    const displayToBaseSlug = new Map();
    const recordDisplayBaseSlug = (normName, baseSlug) => {
        if (normName === "")
            return;
        if (!displayToBaseSlug.has(normName)) {
            displayToBaseSlug.set(normName, baseSlug);
        }
        else if (displayToBaseSlug.get(normName) !== baseSlug) {
            displayToBaseSlug.set(normName, null);
        }
    };
    let modelCol = 0;
    let idCol = -1;
    let modeCol = -1;
    let contextCol = -1;
    let inTable = false;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const f = updateFenceState(fence, line);
        if (f.isFenceLine || f.inFence) {
            inTable = false;
            continue;
        }
        if (updateHeadingStack(stack, line)) {
            inTable = false;
            continue;
        }
        const cells = splitMarkdownRow(line);
        if (cells === null) {
            inTable = false;
            continue;
        }
        if (isSectionExcluded(stack))
            continue;
        if (!inTable) {
            const nextLine = lines[i + 1];
            const nextCells = nextLine !== undefined ? splitMarkdownRow(nextLine) : null;
            if (nextCells !== null && isSeparatorRow(nextCells)) {
                idCol = cells.findIndex((c) => /^(?:model\s*id|router\s*id|id)$/i.test(c.replace(/[*_`]/g, "").trim()));
                const foundModel = cells.findIndex((c, idx) => idx !== idCol && /^model\b/i.test(c.replace(/[*_`]/g, "").trim()));
                const fallbackModel = cells.findIndex((c) => /^model\b/i.test(c.replace(/[*_`]/g, "").trim()));
                modelCol = foundModel !== -1 ? foundModel : (fallbackModel !== -1 ? fallbackModel : 0);
                modeCol = cells.findIndex((c) => /^(?:mode|tier|variant|serverless\s*(?:mode|tier)|region)$/i.test(c.replace(/[*_`]/g, "").trim()));
                contextCol = cells.findIndex((c) => /context/i.test(c));
                inTable = true;
                i += 1;
            }
            continue;
        }
        if (isSeparatorRow(cells))
            continue;
        const modelCell = cells[modelCol] ?? cells[0] ?? "";
        const idCell = idCol !== -1 && idCol !== modelCol ? (cells[idCol] ?? "") : "";
        const modeCell = modeCol !== -1 ? (cells[modeCol] ?? "") : "";
        const ctxEst = contextCol !== -1 && cells[contextCol] !== undefined
            ? parseContextWindowText(cells[contextCol])
            : null;
        if (EXCLUDED_LABEL_RE.test(modelCell))
            continue;
        const collectCanonicalMatches = (cell) => {
            const out = [];
            const seen = new Set();
            CANONICAL_ID_RE.lastIndex = 0;
            let canonMatch;
            while ((canonMatch = CANONICAL_ID_RE.exec(cell)) !== null) {
                const full = canonMatch[0];
                const slug = canonMatch[2];
                if (isExcludedModelSlug(slug) || seen.has(full))
                    continue;
                seen.add(full);
                out.push({ full, kind: canonMatch[1].toLowerCase(), slug });
            }
            return out;
        };
        const idCanonicalMatches = idCell !== "" ? collectCanonicalMatches(idCell) : [];
        const modelCanonicalMatches = collectCanonicalMatches(modelCell);
        const linkMatches = [];
        APP_LINK_RE.lastIndex = 0;
        let linkMatch;
        while ((linkMatch = APP_LINK_RE.exec(modelCell)) !== null) {
            linkMatches.push({
                linkLabel: linkMatch[1],
                kind: linkMatch[3].toLowerCase(),
                slug: linkMatch[4].toLowerCase(),
            });
        }
        const validLinkMatches = linkMatches.filter(({ linkLabel, slug }) => !isExcludedModelSlug(slug) && !EXCLUDED_LABEL_RE.test(linkLabel));
        const canonicalMatches = idCanonicalMatches.length > 0 ? idCanonicalMatches : modelCanonicalMatches;
        const canonicalSingle = canonicalMatches.length === 1 ? canonicalMatches[0] : null;
        const primaryCanonical = canonicalSingle !== null && (idCanonicalMatches.length === 1
            || validLinkMatches.every((l) => l.slug === canonicalSingle.slug.toLowerCase()))
            ? canonicalSingle
            : null;
        let matchedCanonical = canonicalMatches.length > 0;
        if (primaryCanonical !== null) {
            const { full, kind, slug } = primaryCanonical;
            const labelWithoutCanonical = modelCell.replace(CANONICAL_ID_RE, " ");
            const normName = normalizeDisplayBase(labelWithoutCanonical);
            const rowMode = detectPricingMode(labelWithoutCanonical, modeCell);
            addModel(full, ctxEst);
            recordDisplayBaseSlug(normName, stripModeSuffix(slug));
            if (kind === "models" && !MODE_SUFFIX_RE.test(slug) && rowMode !== null) {
                addModel(`accounts/fireworks/routers/${slug}-${rowMode}`, ctxEst);
            }
        }
        let matchedLink = idCanonicalMatches.length === 0 && linkMatches.length > 0;
        if (idCanonicalMatches.length === 0) {
            for (const { linkLabel, kind, slug } of validLinkMatches) {
                const baseSlug = stripModeSuffix(slug);
                const normName = normalizeDisplayBase(linkLabel);
                recordDisplayBaseSlug(normName, baseSlug);
                const modeSource = linkMatches.length === 1 ? modelCell : linkLabel;
                const mode = detectPricingMode(modeSource, modeCell);
                if (MODE_SUFFIX_RE.test(slug)) {
                    addModel(`accounts/fireworks/routers/${slug}`, ctxEst);
                }
                else if (mode !== null) {
                    addModel(`accounts/fireworks/routers/${slug}-${mode}`, ctxEst);
                }
                else if (kind === "routers") {
                    addModel(`accounts/fireworks/routers/${slug}`, ctxEst);
                }
                else {
                    addModel(`accounts/fireworks/models/${slug}`, ctxEst);
                }
            }
        }
        if (!matchedLink && idCanonicalMatches.length === 0) {
            BARE_APP_URL_RE.lastIndex = 0;
            let bareMatch;
            while ((bareMatch = BARE_APP_URL_RE.exec(modelCell)) !== null) {
                matchedLink = true;
                const kind = bareMatch[1].toLowerCase();
                const slug = bareMatch[2].toLowerCase();
                if (isExcludedModelSlug(slug))
                    continue;
                const mode = detectPricingMode(modelCell, modeCell);
                if (MODE_SUFFIX_RE.test(slug)) {
                    addModel(`accounts/fireworks/routers/${slug}`, ctxEst);
                }
                else if (mode !== null) {
                    addModel(`accounts/fireworks/routers/${slug}-${mode}`, ctxEst);
                }
                else if (kind === "routers") {
                    addModel(`accounts/fireworks/routers/${slug}`, ctxEst);
                }
                else {
                    addModel(`accounts/fireworks/models/${slug}`, ctxEst);
                }
            }
        }
        if (!matchedLink && !matchedCanonical) {
            const mode = detectPricingMode(modelCell, modeCell);
            if (mode !== null) {
                const normName = normalizeDisplayBase(modelCell);
                const knownBase = displayToBaseSlug.get(normName);
                if (knownBase !== undefined && knownBase !== null && !isExcludedModelSlug(knownBase)) {
                    addModel(`accounts/fireworks/routers/${knownBase}-${mode}`, ctxEst);
                }
            }
        }
    }
}
export function parseUsOnly(text, addModel, usColumnModels) {
    const lines = text.split(/\r?\n/);
    const stack = [];
    const fence = { char: "", len: 0 };
    let usIdCols = [];
    let globalIdCols = [];
    let contextCol = -1;
    let inTable = false;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const f = updateFenceState(fence, line);
        if (f.isFenceLine) {
            inTable = false;
            continue;
        }
        if (f.inFence) {
            inTable = false;
            if (!isSectionExcluded(stack)) {
                CANONICAL_ID_RE.lastIndex = 0;
                let m;
                while ((m = CANONICAL_ID_RE.exec(line)) !== null) {
                    const full = m[0];
                    const slug = m[2];
                    if (isExcludedModelSlug(slug))
                        continue;
                    addModel(full);
                    if (slug.toLowerCase().endsWith("-us") || US_NATIVE_MODELS.has(full)) {
                        usColumnModels.add(full);
                    }
                }
            }
            continue;
        }
        if (updateHeadingStack(stack, line)) {
            inTable = false;
            continue;
        }
        if (isSectionExcluded(stack))
            continue;
        const cells = splitMarkdownRow(line);
        if (cells === null) {
            inTable = false;
            CANONICAL_ID_RE.lastIndex = 0;
            let m;
            while ((m = CANONICAL_ID_RE.exec(line)) !== null) {
                const full = m[0];
                const slug = m[2];
                if (isExcludedModelSlug(slug))
                    continue;
                addModel(full);
                if (slug.toLowerCase().endsWith("-us") || US_NATIVE_MODELS.has(full)) {
                    usColumnModels.add(full);
                }
            }
            for (const tok of extractBacktickTokens(line)) {
                const lower = tok.toLowerCase();
                if (lower.endsWith("-us") && /\d/.test(lower) && BARE_SLUG_RE.test(lower) && !isExcludedModelSlug(lower)) {
                    const id = `accounts/fireworks/routers/${lower}`;
                    addModel(id);
                    usColumnModels.add(id);
                }
            }
            continue;
        }
        if (!inTable) {
            const nextLine = lines[i + 1];
            const nextCells = nextLine !== undefined ? splitMarkdownRow(nextLine) : null;
            if (nextCells !== null && isSeparatorRow(nextCells)) {
                usIdCols = [];
                globalIdCols = [];
                contextCol = -1;
                for (let c = 0; c < cells.length; c += 1) {
                    const h = cells[c].replace(/[*_`]/g, "").trim();
                    if (/context/i.test(h)) {
                        contextCol = c;
                    }
                    else if (/\b(?:global|standard)\b/i.test(h) && !/\bus\b/i.test(h)) {
                        globalIdCols.push(c);
                    }
                    else if (/\bus\b/i.test(h) || /\b(?:router|model\s*id|id)\b/i.test(h)) {
                        usIdCols.push(c);
                    }
                }
                inTable = true;
                i += 1;
            }
            continue;
        }
        if (isSeparatorRow(cells))
            continue;
        const ctxEst = contextCol !== -1 && cells[contextCol] !== undefined
            ? parseContextWindowText(cells[contextCol])
            : null;
        for (let c = 0; c < cells.length; c += 1) {
            if (globalIdCols.includes(c))
                continue;
            const cell = cells[c];
            const isTargetCol = usIdCols.length === 0 || usIdCols.includes(c);
            CANONICAL_ID_RE.lastIndex = 0;
            let m;
            let foundCanonical = false;
            while ((m = CANONICAL_ID_RE.exec(cell)) !== null) {
                foundCanonical = true;
                const full = m[0];
                const slug = m[2];
                if (isExcludedModelSlug(slug))
                    continue;
                addModel(full, ctxEst);
                if (isTargetCol)
                    usColumnModels.add(full);
            }
            if (!foundCanonical && isTargetCol) {
                for (const tok of extractBacktickTokens(cell)) {
                    const lower = tok.toLowerCase();
                    if (lower.endsWith("-us") && BARE_SLUG_RE.test(lower) && !isExcludedModelSlug(lower)) {
                        const id = `accounts/fireworks/routers/${lower}`;
                        addModel(id, ctxEst);
                        usColumnModels.add(id);
                    }
                }
            }
        }
    }
}
