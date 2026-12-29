import { basename, dirname, resolve } from "node:path";
export function heading(text) {
    return `${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t\\r]*(\\n|$)`;
}
export function reportComplete(patterns, text) {
    return patterns.every((part) => new RegExp(`(^|\\n)[ \\t]*${part}`).test(text));
}
function findInlineCodeSpans(line) {
    if (!line.includes("`"))
        return [];
    const runs = [];
    const byLen = new Map();
    for (let i = 0; i < line.length;) {
        if (line.charCodeAt(i) !== 0x60) {
            i += 1;
            continue;
        }
        const start = i;
        while (i < line.length && line.charCodeAt(i) === 0x60)
            i += 1;
        const len = i - start;
        const idx = runs.length;
        runs.push({ start, len });
        let list = byLen.get(len);
        if (list === undefined) {
            list = [];
            byLen.set(len, list);
        }
        list.push(idx);
    }
    const ptrByLen = new Map();
    const spans = [];
    for (let r = 0; r < runs.length;) {
        const run = runs[r];
        const list = byLen.get(run.len);
        let p = ptrByLen.get(run.len) ?? 0;
        while (p < list.length && list[p] <= r)
            p += 1;
        ptrByLen.set(run.len, p);
        if (p < list.length) {
            const closeIdx = list[p];
            const closeRun = runs[closeIdx];
            spans.push([run.start, closeRun.start + closeRun.len]);
            ptrByLen.set(run.len, p + 1);
            r = closeIdx + 1;
        }
        else {
            r += 1;
        }
    }
    return spans;
}
function findThinkTagsOutsideCodeSpans(line) {
    if (!/<\/?think>/i.test(line))
        return [];
    const spans = findInlineCodeSpans(line);
    const tags = [];
    const re = /<\/?think>/gi;
    let segStart = 0;
    const scanSegment = (from, to) => {
        if (from >= to)
            return;
        const slice = line.slice(from, to);
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(slice)) !== null) {
            tags.push({
                kind: m[0].charCodeAt(1) === 0x2f ? "close" : "open",
                start: from + m.index,
                end: from + m.index + m[0].length,
            });
        }
    };
    for (const [spanStart, spanEnd] of spans) {
        scanSegment(segStart, spanStart);
        segStart = spanEnd;
    }
    scanSegment(segStart, line.length);
    return tags;
}
function matchCommonMarkFence(line) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (m === null)
        return null;
    return { char: m[1][0], len: m[1].length, rest: m[2] };
}
function isFenceCloser(fence, openChar, openLen) {
    return fence !== null && fence.char === openChar && fence.len >= openLen && fence.rest.trim() === "";
}
function isFenceOpener(fence) {
    return fence !== null && !(fence.char === "`" && fence.rest.includes("`"));
}
function parseBlockquoteLine(line) {
    let rest = line;
    let depth = 0;
    for (;;) {
        const m = /^[ \t]*>[ \t]?/.exec(rest);
        if (m === null)
            break;
        depth += 1;
        rest = rest.slice(m[0].length);
    }
    return { depth, inner: rest };
}
function isBlockInterruptingLine(line, fence) {
    return line.trim() === ""
        || /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)
        || /^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/.test(line)
        || isFenceOpener(fence);
}
function stripBalancedThink(text) {
    const rawLines = text.split("\n");
    const lineTags = new Array(rawLines.length).fill(null);
    const closedFenceMask = new Uint8Array(rawLines.length);
    const isQuotedLine = new Uint8Array(rawLines.length);
    let openFence = null;
    let lastMaskedFenceWithClose = null;
    const pendingUnmasks = [];
    const closedQuotedFenceMask = new Uint8Array(rawLines.length);
    let quotedOpenFence = null;
    const isLazyContinuationLine = new Uint8Array(rawLines.length);
    let pass1InQuotedPara = false;
    for (let i = 0; i < rawLines.length; i += 1) {
        const line = rawLines[i].replace(/\r$/, "");
        if (/^[ \t]*>/.test(line))
            isQuotedLine[i] = 1;
        const fence = matchCommonMarkFence(line);
        let closedByQuotedFenceCloser = false;
        let qInner = "";
        let qFence = null;
        if (isQuotedLine[i] === 0) {
            if (quotedOpenFence !== null) {
                for (let k = quotedOpenFence.openLine; k < i; k += 1)
                    closedQuotedFenceMask[k] = 1;
                quotedOpenFence = null;
            }
        }
        else {
            const { depth, inner } = parseBlockquoteLine(line);
            qInner = inner;
            qFence = matchCommonMarkFence(inner);
            if (quotedOpenFence !== null) {
                if (depth < quotedOpenFence.quoteDepth) {
                    for (let k = quotedOpenFence.openLine; k < i; k += 1)
                        closedQuotedFenceMask[k] = 1;
                    quotedOpenFence = null;
                }
                else if (depth === quotedOpenFence.quoteDepth) {
                    if (isFenceCloser(qFence, quotedOpenFence.char, quotedOpenFence.len)) {
                        for (let k = quotedOpenFence.openLine; k <= i; k += 1)
                            closedQuotedFenceMask[k] = 1;
                        quotedOpenFence = null;
                        closedByQuotedFenceCloser = true;
                    }
                }
            }
            if (!closedByQuotedFenceCloser && quotedOpenFence === null && isFenceOpener(qFence)) {
                quotedOpenFence = { openLine: i, char: qFence.char, len: qFence.len, quoteDepth: depth };
            }
        }
        if (openFence !== null || isFenceOpener(fence)) {
            pass1InQuotedPara = false;
        }
        else if (isQuotedLine[i] === 1) {
            pass1InQuotedPara = quotedOpenFence === null && !closedByQuotedFenceCloser && !isBlockInterruptingLine(qInner, qFence);
        }
        else if (isBlockInterruptingLine(line, fence)) {
            pass1InQuotedPara = false;
        }
        else if (pass1InQuotedPara) {
            isLazyContinuationLine[i] = 1;
        }
        if (openFence !== null) {
            if (fence !== null && fence.char === openFence.char && fence.len >= openFence.len) {
                if (fence.rest.trim() === "") {
                    for (let k = openFence.openLine; k <= i; k += 1)
                        closedFenceMask[k] = 1;
                    if (openFence.lastCloseInFence !== null) {
                        if (openFence.sawSameOpenerAfterClose) {
                            pendingUnmasks.push({
                                openLine: openFence.openLine,
                                closeLine: i,
                                char: openFence.char,
                                lastCloseInFence: openFence.lastCloseInFence,
                            });
                        }
                        else {
                            lastMaskedFenceWithClose = {
                                openLine: openFence.openLine,
                                closeLine: i,
                                char: openFence.char,
                                lastCloseInFence: openFence.lastCloseInFence,
                            };
                        }
                    }
                    if (!openFence.isBare && openFence.lastCloseInFence === null) {
                        lastMaskedFenceWithClose = null;
                    }
                    openFence = null;
                    continue;
                }
                if (fence.rest.trim() !== ""
                    && !(fence.char === "`" && fence.rest.includes("`"))
                    && openFence.isBare
                    && openFence.lastCloseInFence === null
                    && lastMaskedFenceWithClose !== null
                    && lastMaskedFenceWithClose.char === openFence.char) {
                    pendingUnmasks.push(lastMaskedFenceWithClose);
                    lastMaskedFenceWithClose = null;
                    openFence = {
                        openLine: i,
                        char: fence.char,
                        len: fence.len,
                        isBare: false,
                        lastCloseInFence: null,
                        sawSameOpenerAfterClose: false,
                    };
                    continue;
                }
                if (openFence.lastCloseInFence !== null && !(fence.char === "`" && fence.rest.includes("`"))) {
                    openFence.sawSameOpenerAfterClose = true;
                }
            }
            const tags = findThinkTagsOutsideCodeSpans(line);
            if (tags.length > 0) {
                lineTags[i] = tags;
                for (const tag of tags) {
                    if (tag.kind === "close") {
                        openFence.lastCloseInFence = { line: i, start: tag.start };
                    }
                }
            }
            continue;
        }
        if (isFenceOpener(fence)) {
            openFence = {
                openLine: i,
                char: fence.char,
                len: fence.len,
                isBare: fence.rest.trim() === "",
                lastCloseInFence: null,
                sawSameOpenerAfterClose: false,
            };
            continue;
        }
        const tags = findThinkTagsOutsideCodeSpans(line);
        if (tags.length > 0) {
            lineTags[i] = tags;
        }
        if (isQuotedLine[i] === 0 && tags.some((t) => t.kind === "close")) {
            lastMaskedFenceWithClose = null;
        }
    }
    if (quotedOpenFence !== null) {
        for (let k = quotedOpenFence.openLine; k < rawLines.length; k += 1) {
            closedQuotedFenceMask[k] = 1;
        }
        quotedOpenFence = null;
    }
    // An unclosed fence at EOF never masks a </think> inside it (or a mis-paired earlier fence of the same char).
    if (openFence !== null
        && openFence.lastCloseInFence === null
        && openFence.isBare
        && lastMaskedFenceWithClose !== null
        && lastMaskedFenceWithClose.char === openFence.char) {
        pendingUnmasks.push(lastMaskedFenceWithClose);
    }
    const hasUnmatchedCloseAfter = new Uint8Array(rawLines.length);
    let unmatchedClosesToRight = 0;
    for (let i = rawLines.length - 1; i >= 0; i -= 1) {
        hasUnmatchedCloseAfter[i] = unmatchedClosesToRight > 0 ? 1 : 0;
        if (closedFenceMask[i] === 0 && isQuotedLine[i] === 0 && lineTags[i] !== null) {
            const tags = lineTags[i];
            for (let t = tags.length - 1; t >= 0; t -= 1) {
                if (tags[t].kind === "close")
                    unmatchedClosesToRight += 1;
                else if (isLazyContinuationLine[i] === 0 && unmatchedClosesToRight > 0)
                    unmatchedClosesToRight -= 1;
            }
        }
    }
    for (const u of pendingUnmasks) {
        if (hasUnmatchedCloseAfter[u.closeLine] === 0) {
            for (let k = u.openLine; k <= u.closeLine; k += 1)
                closedFenceMask[k] = 0;
        }
    }
    // Linear O(N) stack pre-pass for balanced mid-prose <think>...</think> pairs.
    // Blockquoted lines and masked closed fences never participate in mid-prose pairing.
    const matchedMidProseOpens = new Array(rawLines.length).fill(null);
    const openStack = [];
    for (let i = 0; i < rawLines.length; i += 1) {
        if (closedFenceMask[i] === 1 || isQuotedLine[i] === 1)
            continue;
        const tags = lineTags[i];
        if (tags == null)
            continue;
        for (let tIdx = 0; tIdx < tags.length; tIdx += 1) {
            const tag = tags[tIdx];
            if (tag.kind === "open") {
                openStack.push({ line: i, tagIdx: tIdx });
            }
            else if (openStack.length > 0) {
                const opener = openStack.pop();
                let flags = matchedMidProseOpens[opener.line];
                if (flags == null) {
                    flags = new Uint8Array(lineTags[opener.line].length);
                    matchedMidProseOpens[opener.line] = flags;
                }
                flags[opener.tagIdx] = 1;
            }
        }
    }
    const out = [];
    let fenceChar = "";
    let fenceLen = 0;
    let structuralDepth = 0;
    let quotedLocalOpens = 0;
    let inQuotedParagraph = false;
    let midProseDepth = 0;
    let hasEmittedContent = false;
    const processLineTags = (i, rawLine, tags, isLazyContinuation = false) => {
        const quoted = isQuotedLine[i] === 1;
        let cleaned = "";
        let cursor = 0;
        for (let tIdx = 0; tIdx < tags.length; tIdx += 1) {
            const tag = tags[tIdx];
            if (structuralDepth > 0) {
                if (tag.kind === "open") {
                    // Blockquoted (or lazy-continued) <think> inside a leading reasoning block must never bump nesting depth.
                    if (!quoted && !isLazyContinuation) {
                        structuralDepth += 1;
                    }
                    else {
                        quotedLocalOpens += 1;
                    }
                }
                else if (quoted && quotedLocalOpens > 0) {
                    quotedLocalOpens -= 1;
                }
                else if (quoted && hasUnmatchedCloseAfter[i] === 1) {
                    // ignore
                }
                else if (isLazyContinuation && quotedLocalOpens > 0 && hasUnmatchedCloseAfter[i] === 1) {
                    quotedLocalOpens -= 1;
                }
                else {
                    structuralDepth -= 1;
                    if (structuralDepth === 0) {
                        quotedLocalOpens = 0;
                        inQuotedParagraph = false;
                        cursor = tag.end;
                    }
                }
            }
            else if (midProseDepth > 0) {
                if (!quoted) {
                    if (tag.kind === "open") {
                        midProseDepth += 1;
                    }
                    else {
                        midProseDepth -= 1;
                        if (midProseDepth === 0) {
                            cursor = tag.end;
                        }
                    }
                }
            }
            else if (tag.kind === "open" && !quoted) {
                const prefix = rawLine.slice(cursor, tag.start);
                if (prefix.trim() !== "")
                    hasEmittedContent = true;
                if (!hasEmittedContent) {
                    cleaned += prefix;
                    structuralDepth = 1;
                    cursor = tag.end;
                }
                else if (matchedMidProseOpens[i]?.[tIdx] === 1) {
                    cleaned += prefix;
                    midProseDepth = 1;
                    cursor = tag.end;
                }
                else {
                    hasEmittedContent = true;
                }
            }
        }
        if (structuralDepth === 0 && midProseDepth === 0) {
            const tail = rawLine.slice(cursor);
            if (!quoted && tail.trim() !== "")
                hasEmittedContent = true;
            cleaned += tail;
        }
        return cleaned;
    };
    for (let i = 0; i < rawLines.length; i += 1) {
        const rawLine = rawLines[i];
        const line = rawLine.replace(/\r$/, "");
        const fence = matchCommonMarkFence(line);
        if (fenceChar !== "") {
            out.push(rawLine);
            if (isFenceCloser(fence, fenceChar, fenceLen)) {
                fenceChar = "";
                fenceLen = 0;
            }
            continue;
        }
        if (structuralDepth > 0) {
            if (closedFenceMask[i] === 1) {
                inQuotedParagraph = false;
                quotedLocalOpens = 0;
                out.push("");
                continue;
            }
            if (closedQuotedFenceMask[i] === 1) {
                inQuotedParagraph = false;
                out.push("");
                continue;
            }
            let isLazyContinuation = false;
            if (isQuotedLine[i] === 1) {
                const { inner } = parseBlockquoteLine(line);
                inQuotedParagraph = !isBlockInterruptingLine(inner, matchCommonMarkFence(inner));
            }
            else if (isBlockInterruptingLine(line, fence)) {
                quotedLocalOpens = 0;
                inQuotedParagraph = false;
            }
            else if (inQuotedParagraph) {
                isLazyContinuation = true;
            }
            else {
                quotedLocalOpens = 0;
            }
            const tags = lineTags[i];
            out.push(tags == null ? "" : processLineTags(i, rawLine, tags, isLazyContinuation));
            continue;
        }
        if (midProseDepth > 0) {
            if (closedFenceMask[i] === 1 || isQuotedLine[i] === 1) {
                out.push("");
                continue;
            }
            const tags = lineTags[i];
            out.push(tags == null ? "" : processLineTags(i, rawLine, tags));
            continue;
        }
        if (isFenceOpener(fence)) {
            fenceChar = fence.char;
            fenceLen = fence.len;
            out.push(rawLine);
            continue;
        }
        if (isQuotedLine[i] === 1) {
            out.push(rawLine);
            continue;
        }
        const tags = lineTags[i];
        if (tags == null) {
            if (line.trim() !== "")
                hasEmittedContent = true;
            out.push(rawLine);
        }
        else {
            out.push(processLineTags(i, rawLine, tags));
        }
    }
    return out.join("\n");
}
function dropFencesAndBlockquotes(text) {
    const rawLines = text.split("\n");
    const out = [];
    let fenceChar = "";
    let fenceLen = 0;
    for (const rawLine of rawLines) {
        const line = rawLine.replace(/\r$/, "");
        const fence = matchCommonMarkFence(line);
        if (fenceChar !== "") {
            if (isFenceCloser(fence, fenceChar, fenceLen)) {
                fenceChar = "";
                fenceLen = 0;
            }
            continue;
        }
        if (isFenceOpener(fence)) {
            fenceChar = fence.char;
            fenceLen = fence.len;
            continue;
        }
        if (/^[ \t]*>/.test(line))
            continue;
        out.push(line);
    }
    return out.join("\n");
}
export function stripThinkOutsideFences(text, opts) {
    const stripped = stripBalancedThink(text);
    if (opts.dropFencesAndBlockquotes) {
        return dropFencesAndBlockquotes(stripped);
    }
    const out = stripped.split("\n");
    let start = 0;
    while (start < out.length && /^[ \t\r]*$/.test(out[start]))
        start += 1;
    let end = out.length;
    while (end > start && /^[ \t\r]*$/.test(out[end - 1]))
        end -= 1;
    return out.slice(start, end).join("\n");
}
export function stripNonReportContent(text) {
    return stripThinkOutsideFences(text, { dropFencesAndBlockquotes: true });
}
export function countHeading(headingText, text) {
    const re = new RegExp(`^[ \\t]*${heading(headingText).replace(/\(\\n\|\$\)$/, "$")}`);
    let count = 0;
    for (const line of text.split("\n")) {
        if (re.test(line))
            count += 1;
    }
    return count;
}
function stripPairedWrapper(line) {
    let s = line.trim();
    const pairs = [["**", "**"], ["__", "__"], ["`", "`"], ["*", "*"], ["_", "_"]];
    let changed = true;
    while (changed) {
        changed = false;
        for (const [open, close] of pairs) {
            if (s.length > open.length + close.length && s.startsWith(open) && s.endsWith(close)) {
                s = s.slice(open.length, s.length - close.length).trim();
                changed = true;
                break;
            }
        }
    }
    return s;
}
export function parseWorkerVerdict(finalText) {
    const cleaned = stripNonReportContent(finalText);
    const lines = cleaned.split("\n");
    const statusIndices = [];
    for (let i = 0; i < lines.length; i += 1) {
        if (/^ {0,3}### STATUS[ \t\r]*$/.test(lines[i] ?? ""))
            statusIndices.push(i);
    }
    if (statusIndices.length !== 1)
        return { verdict: null, statusCount: statusIndices.length };
    const start = (statusIndices[0] ?? 0) + 1;
    const sectionLines = [];
    for (let i = start; i < lines.length; i += 1) {
        const raw = lines[i] ?? "";
        if (/^ {0,3}#{1,3}[ \t]/.test(raw))
            break;
        if (raw.trim() !== "")
            sectionLines.push(raw.trim());
    }
    if (sectionLines.length === 0)
        return { verdict: null, statusCount: 1 };
    const first = stripPairedWrapper(sectionLines[0] ?? "");
    if (first !== "DONE" && first !== "PARTIAL" && first !== "BLOCKED") {
        return { verdict: null, statusCount: 1 };
    }
    const rest = sectionLines.slice(1).join(" ").normalize("NFKC").replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "");
    const negations = new Set([
        "NOT", "NO", "NEVER", "NONE", "CANT", "CANNOT", "WONT", "WOULDNT", "COULDNT", "SHOULDNT",
        "DONT", "DOESNT", "DIDNT", "ISNT", "ARENT", "WASNT", "WERENT", "HAVENT", "HASNT", "HADNT",
        "MUSTNT", "AINT", "SHANT", "NEEDNT", "NOTHING", "NEITHER", "NOR", "WITHOUT", "UNABLE",
        "HARDLY", "BARELY", "SCARCELY", "RARELY", "FAILED", "INCOMPLETE", "UNFINISHED",
    ]);
    const hasConflict = (words) => {
        let sawNegation = false;
        for (let i = 0; i < words.length; i += 1) {
            const upper = (words[i] ?? "").toUpperCase();
            if ((upper === "DONE" || upper === "PARTIAL" || upper === "BLOCKED") && upper !== first) {
                return true;
            }
            if (upper === `UN${first}`) {
                return true;
            }
            if (sawNegation && upper === first) {
                return true;
            }
            if (negations.has(upper)) {
                sawNegation = true;
            }
        }
        return false;
    };
    const normalizeContractions = (s) => s.replace(/([A-Za-z])n['’ʼ]t(?![A-Za-z])/gi, "$1nt");
    const wordsSpaced = normalizeContractions(rest.replace(/[*_`~]+/g, " ")).replace(/[^A-Za-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
    const wordsJoined = normalizeContractions(rest.replace(/[*_`~]+/g, "")).replace(/[^A-Za-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
    if (hasConflict(wordsSpaced) || hasConflict(wordsJoined)) {
        return { verdict: null, statusCount: 1 };
    }
    return { verdict: first, statusCount: 1 };
}
export function parseCriticVerdict(finalText) {
    const cleaned = stripNonReportContent(finalText);
    for (const line of cleaned.split("\n")) {
        if (line.trim() === "")
            continue;
        const match = /^VERDICT:[ \t]*(PASS|FIX_NEEDED)[ \t\r]*$/.exec(line);
        return match ? match[1] : null;
    }
    return null;
}
export function reportCompleteV2(role, patterns, finalText, precomputed) {
    if (role === "critic") {
        const v = precomputed && "criticVerdict" in precomputed ? precomputed.criticVerdict : parseCriticVerdict(finalText);
        return v !== null;
    }
    const cleaned = stripNonReportContent(finalText);
    if (role === "worker") {
        const statusCount = precomputed?.statusCount ?? parseWorkerVerdict(finalText).statusCount;
        if (statusCount !== 1)
            return false;
        return patterns.every((part) => new RegExp(`(^|\\n) {0,3}${part}`).test(cleaned));
    }
    return reportComplete(patterns, cleaned);
}
export function exitWithFailOnVerdict(role, exit, outcome, verdict, failOnVerdict) {
    if (!failOnVerdict)
        return exit;
    if (outcome !== "CLEAN_RESULT" && outcome !== "VERIFY_DIRTY")
        return exit;
    if (role === "worker" && verdict !== "DONE")
        return 6;
    if (role === "critic" && verdict !== "PASS")
        return 6;
    return exit;
}
export function totalReserveMs(maxRuntimeSec, hasVerify) {
    if (maxRuntimeSec < 10)
        return 0;
    const wrapUpReserveMs = Math.min(60_000, Math.floor(maxRuntimeSec * 1000 * 0.15));
    const captureAllowanceMs = Math.min(10_000, Math.floor(maxRuntimeSec * 1000 * 0.1));
    const verifyFloorMs = hasVerify ? Math.min(10_000, Math.floor(maxRuntimeSec * 1000 * 0.1)) : 0;
    return wrapUpReserveMs + captureAllowanceMs + verifyFloorMs;
}
export function executionOf(outcome) {
    if (outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY")
        return "completed";
    if (outcome === "IDLE_TIMEOUT" || outcome === "MAX_RUNTIME")
        return "timed_out";
    if (outcome === "INTERRUPTED")
        return "cancelled";
    if (outcome === "SANDBOX_NOT_APPLIED" || outcome === "UNRESTRICTED_AGENT" || outcome === "REFUSED")
        return "refused";
    return "failed";
}
export function outcomeOf(run) {
    if (run.givenUp === "unrestricted")
        return { outcome: "UNRESTRICTED_AGENT", exit: 3 };
    if (run.givenUp === "sandbox")
        return { outcome: "SANDBOX_NOT_APPLIED", exit: 3 };
    if (run.givenUp === "interrupted")
        return { outcome: "INTERRUPTED", exit: 130 };
    if (run.givenUp === "idle")
        return { outcome: "IDLE_TIMEOUT", exit: 124 };
    if (run.givenUp === "max-runtime")
        return { outcome: "MAX_RUNTIME", exit: 124 };
    if (run.failureKind === "protocol")
        return { outcome: "MODEL_PROTOCOL_ERROR", exit: 1 };
    if (run.failureKind === "budget")
        return { outcome: "TOKEN_BUDGET_EXCEEDED", exit: 1 };
    if (run.code !== 0 || run.captureFailed || run.sweepFailed === true || run.verifyChangesState === "failed") {
        return { outcome: "FAILED", exit: 1 };
    }
    if (run.verifyRc !== null && run.verifyRc !== 0)
        return { outcome: "VERIFY_FAILED", exit: 5 };
    if (!run.reportComplete || run.errors !== 0)
        return { outcome: "FINAL_ARTIFACT_MISSING", exit: 4 };
    if (run.verifyDirty === true)
        return { outcome: "VERIFY_DIRTY", exit: 0 };
    return { outcome: "CLEAN_RESULT", exit: 0 };
}
const FINALIZED_WORKER_OUTCOMES = new Set([
    "CLEAN_RESULT", "VERIFY_DIRTY", "VERIFY_FAILED", "FINAL_ARTIFACT_MISSING",
    "MODEL_PROTOCOL_ERROR", "TOKEN_BUDGET_EXCEEDED", "FAILED", "IDLE_TIMEOUT",
    "MAX_RUNTIME", "INTERRUPTED", "SANDBOX_NOT_APPLIED", "UNRESTRICTED_AGENT", "REFUSED",
]);
const REQUIRED_V2_FIELDS = [
    "schema_version", "role", "outcome", "execution", "verdict", "exit", "status",
    "sweep_ok", "survivors", "verify", "verify_changes", "changed_files", "patch",
    "patch_sha256", "target", "errors", "base_tree", "work_tree",
];
const GIT_OID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const WORKER_VERDICTS = new Set(["DONE", "PARTIAL", "BLOCKED"]);
function isPlainRecord(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}
function isUniquePathList(v) {
    return Array.isArray(v)
        && v.every((p) => typeof p === "string" && p !== "" && !p.includes("\0"))
        && new Set(v).size === v.length;
}
function isAbsCleanPath(v) {
    if (typeof v !== "string" || !v.startsWith("/") || v.includes("\0"))
        return false;
    if (v === "/")
        return true;
    const parts = v.slice(1).split("/");
    return parts.length > 0 && parts.every((p) => p !== "" && p !== "." && p !== "..");
}
function expectedExitForOutcome(outcome, verdict) {
    switch (outcome) {
        case "CLEAN_RESULT":
        case "VERIFY_DIRTY":
            return verdict === "DONE" ? [0] : [0, 6];
        case "VERIFY_FAILED": return [5];
        case "FINAL_ARTIFACT_MISSING": return [4];
        case "MODEL_PROTOCOL_ERROR":
        case "TOKEN_BUDGET_EXCEEDED":
        case "FAILED": return [1];
        case "IDLE_TIMEOUT":
        case "MAX_RUNTIME": return [124];
        case "INTERRUPTED": return [130];
        case "SANDBOX_NOT_APPLIED":
        case "UNRESTRICTED_AGENT": return [3];
        case "REFUSED": return [2];
        default: return [];
    }
}
function expectedLegacyStatus(outcome) {
    if (outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY")
        return "completed";
    if (outcome === "FINAL_ARTIFACT_MISSING")
        return "completed_missing_final_artifact";
    if (outcome === "IDLE_TIMEOUT" || outcome === "MAX_RUNTIME")
        return "timed_out_unknown";
    return "failed";
}
export function validateWorkerResultV2(raw) {
    if (!isPlainRecord(raw))
        return { ok: false, reason: "result is not a JSON object" };
    for (const field of REQUIRED_V2_FIELDS) {
        if (!Object.hasOwn(raw, field))
            return { ok: false, reason: `missing required v2 field '${field}'` };
    }
    if (raw.schema_version !== 2)
        return { ok: false, reason: "schema_version !== 2" };
    if (raw.role !== "worker")
        return { ok: false, reason: "role !== 'worker'" };
    if (!isAbsCleanPath(raw.target))
        return { ok: false, reason: "invalid target" };
    if (typeof raw.outcome !== "string" || !FINALIZED_WORKER_OUTCOMES.has(raw.outcome)) {
        return { ok: false, reason: `invalid finalized worker outcome '${String(raw.outcome)}'` };
    }
    const outcome = raw.outcome;
    if (raw.execution !== executionOf(outcome)) {
        return { ok: false, reason: `execution '${String(raw.execution)}' does not match outcome '${outcome}'` };
    }
    if (typeof raw.sweep_ok !== "boolean")
        return { ok: false, reason: "sweep_ok is not a boolean" };
    const sweepOk = raw.sweep_ok;
    if (!Array.isArray(raw.survivors) || !raw.survivors.every((s) => typeof s === "number" && Number.isInteger(s) && s > 0)) {
        return { ok: false, reason: "survivors must be an array of positive integers" };
    }
    if (sweepOk ? raw.survivors.length !== 0 : raw.survivors.length === 0) {
        return { ok: false, reason: "sweep_ok contradicts survivors" };
    }
    if ((outcome === "CLEAN_RESULT" || outcome === "VERIFY_DIRTY" || outcome === "VERIFY_FAILED" || outcome === "FINAL_ARTIFACT_MISSING") && !sweepOk) {
        return { ok: false, reason: `outcome '${outcome}' requires sweep_ok === true` };
    }
    const rawVerdict = raw.verdict;
    let verdict;
    if (rawVerdict === null) {
        verdict = null;
    }
    else if (typeof rawVerdict === "string" && WORKER_VERDICTS.has(rawVerdict)) {
        if (outcome !== "CLEAN_RESULT" && outcome !== "VERIFY_DIRTY" && outcome !== "VERIFY_FAILED") {
            return { ok: false, reason: `outcome '${outcome}' must have verdict === null` };
        }
        verdict = rawVerdict;
    }
    else {
        return { ok: false, reason: "invalid verdict" };
    }
    const allowedExits = expectedExitForOutcome(outcome, verdict);
    if (typeof raw.exit !== "number" || !Number.isInteger(raw.exit) || !allowedExits.includes(raw.exit)) {
        return { ok: false, reason: `exit '${String(raw.exit)}' does not match outcome '${outcome}' and verdict '${String(verdict)}'` };
    }
    if (raw.status !== expectedLegacyStatus(outcome)) {
        return { ok: false, reason: `status '${String(raw.status)}' does not match outcome '${outcome}'` };
    }
    if (!Array.isArray(raw.errors) || !raw.errors.every((e) => typeof e === "string")) {
        return { ok: false, reason: "errors must be a string array" };
    }
    const errors = raw.errors;
    const verify = raw.verify;
    if (verify !== null) {
        if (!isPlainRecord(verify)
            || typeof verify.command !== "string" || verify.command === ""
            || typeof verify.exit !== "number" || !Number.isInteger(verify.exit) || verify.exit < 0 || verify.exit > 255
            || !isAbsCleanPath(verify.log) || basename(verify.log) !== "worker.verify") {
            return { ok: false, reason: "malformed verify object" };
        }
        if (Object.hasOwn(verify, "timed_out") && verify.timed_out !== undefined) {
            if (verify.timed_out !== true || verify.exit !== 124) {
                return { ok: false, reason: "verify.timed_out requires exit === 124" };
            }
        }
    }
    const vc = raw.verify_changes;
    if (vc !== null) {
        if (!isPlainRecord(vc))
            return { ok: false, reason: "malformed verify_changes object" };
        if (vc.state === "ok") {
            if (Object.hasOwn(vc, "error") && vc.error !== undefined) {
                return { ok: false, reason: "verify_changes must not include error when state==='ok'" };
            }
            if (typeof vc.dirty !== "boolean")
                return { ok: false, reason: "verify_changes.dirty must be boolean when state==='ok'" };
            if (!isUniquePathList(vc.paths)) {
                return { ok: false, reason: "verify_changes.paths must be a unique array of non-empty strings" };
            }
            let ignoredSet = null;
            if (Object.hasOwn(vc, "ignored") && vc.ignored !== undefined) {
                if (!isUniquePathList(vc.ignored)) {
                    return { ok: false, reason: "verify_changes.ignored must be a unique array of non-empty strings" };
                }
                ignoredSet = new Set(vc.ignored);
            }
            if (ignoredSet !== null && vc.paths.some((p) => ignoredSet.has(p))) {
                return { ok: false, reason: "verify_changes.paths must be disjoint from ignored" };
            }
            if (vc.dirty === false && (vc.paths.length !== 0 || vc.diff_path !== undefined)) {
                return { ok: false, reason: "clean verify_changes must have empty paths and no diff_path" };
            }
            if (vc.dirty === true) {
                if (vc.paths.length === 0 || !isAbsCleanPath(vc.diff_path) || basename(vc.diff_path) !== "verify.patch") {
                    return { ok: false, reason: "dirty verify_changes must have non-empty paths and clean absolute verify.patch diff_path" };
                }
                if (typeof raw.patch !== "string" || dirname(vc.diff_path) !== dirname(raw.patch) || resolve(vc.diff_path) === resolve(raw.patch)) {
                    return { ok: false, reason: "verify_changes.diff_path must be verify.patch alongside change.patch" };
                }
            }
        }
        else if (vc.state === "failed") {
            if (vc.dirty !== null || typeof vc.error !== "string" || vc.error === "") {
                return { ok: false, reason: "failed verify_changes must have dirty===null and non-empty error" };
            }
            if ((Object.hasOwn(vc, "paths") && vc.paths !== undefined)
                || (Object.hasOwn(vc, "diff_path") && vc.diff_path !== undefined)
                || (Object.hasOwn(vc, "ignored") && vc.ignored !== undefined)) {
                return { ok: false, reason: "failed verify_changes must not include paths, diff_path, or ignored" };
            }
            if (!errors.includes(`verify_changes failed: ${vc.error}`)) {
                return { ok: false, reason: "failed verify_changes requires matching entry in errors" };
            }
        }
        else {
            return { ok: false, reason: "verify_changes.state must be 'ok' or 'failed'" };
        }
    }
    const vObj = isPlainRecord(verify) ? verify : null;
    const vcObj = isPlainRecord(vc) ? vc : null;
    const hasCapture = isUniquePathList(raw.changed_files)
        && isAbsCleanPath(raw.patch) && basename(raw.patch) === "change.patch"
        && typeof raw.patch_sha256 === "string" && SHA256_RE.test(raw.patch_sha256)
        && typeof raw.base_tree === "string" && GIT_OID_RE.test(raw.base_tree)
        && typeof raw.work_tree === "string" && GIT_OID_RE.test(raw.work_tree);
    const noCapture = raw.changed_files === null
        && raw.patch === null
        && raw.patch_sha256 === null
        && raw.base_tree === null
        && raw.work_tree === null;
    if (!hasCapture && !noCapture) {
        return { ok: false, reason: "capture metadata must be either all valid or all null" };
    }
    if (vObj !== null && !hasCapture) {
        return { ok: false, reason: "verify requires valid capture metadata" };
    }
    if (vc !== null && ((!sweepOk && vcObj?.state !== "failed") || vObj === null || vObj.exit !== 0 || vObj.timed_out === true || !hasCapture)) {
        return { ok: false, reason: "verify_changes requires verify.exit=0, non-timeout, valid capture metadata and a successful sweep for state=ok" };
    }
    if (outcome === "CLEAN_RESULT") {
        if (!hasCapture)
            return { ok: false, reason: "CLEAN_RESULT requires capture metadata" };
        if (errors.length !== 0)
            return { ok: false, reason: "CLEAN_RESULT must have empty errors" };
        const cleanVerify = (verify === null && vc === null)
            || (vObj !== null && vObj.exit === 0 && vObj.timed_out !== true && vcObj !== null && vcObj.state === "ok" && vcObj.dirty === false);
        if (!cleanVerify)
            return { ok: false, reason: "CLEAN_RESULT has inconsistent verify/verify_changes" };
    }
    else if (outcome === "VERIFY_DIRTY") {
        if (!hasCapture)
            return { ok: false, reason: "VERIFY_DIRTY requires capture metadata" };
        if (errors.length !== 0)
            return { ok: false, reason: "VERIFY_DIRTY must have empty errors" };
        const dirtyVerify = vObj !== null && vObj.exit === 0 && vObj.timed_out !== true && vcObj !== null && vcObj.state === "ok" && vcObj.dirty === true;
        if (!dirtyVerify)
            return { ok: false, reason: "VERIFY_DIRTY has inconsistent verify/verify_changes" };
    }
    else if (outcome === "VERIFY_FAILED") {
        if (!hasCapture)
            return { ok: false, reason: "VERIFY_FAILED requires capture metadata" };
        if (vObj === null || vObj.exit === 0 || vObj.timed_out === true || vc !== null) {
            return { ok: false, reason: "VERIFY_FAILED requires non-zero non-timeout verify and verify_changes===null" };
        }
    }
    else if (outcome === "FINAL_ARTIFACT_MISSING") {
        if (!hasCapture)
            return { ok: false, reason: "FINAL_ARTIFACT_MISSING requires capture metadata" };
        const okVerify = (verify === null && vc === null)
            || (vObj !== null && vObj.exit === 0 && vObj.timed_out !== true && vcObj !== null && vcObj.state === "ok");
        if (!okVerify)
            return { ok: false, reason: "FINAL_ARTIFACT_MISSING has inconsistent verify/verify_changes" };
    }
    else if (outcome === "FAILED") {
        if (sweepOk && vObj !== null && !(vObj.exit === 0 && vObj.timed_out !== true && vcObj !== null && vcObj.state === "failed")) {
            return { ok: false, reason: "FAILED with sweep_ok=true and verify requires verify.exit=0 and verify_changes.state==='failed'" };
        }
    }
    else if (outcome === "MAX_RUNTIME") {
        if (vcObj !== null && vcObj.state === "ok") {
            return { ok: false, reason: "MAX_RUNTIME cannot have verify_changes.state==='ok'" };
        }
        if (sweepOk && vObj !== null && vObj.exit === 0 && vObj.timed_out !== true && vc === null) {
            return { ok: false, reason: "MAX_RUNTIME with sweep_ok=true and verify.exit=0 requires non-null verify_changes" };
        }
    }
    else if (outcome === "INTERRUPTED") {
        if (vcObj !== null && vcObj.state === "ok") {
            return { ok: false, reason: "INTERRUPTED cannot have verify_changes.state==='ok'" };
        }
    }
    else if (outcome === "IDLE_TIMEOUT" || outcome === "UNRESTRICTED_AGENT" || outcome === "MODEL_PROTOCOL_ERROR" || outcome === "TOKEN_BUDGET_EXCEEDED") {
        if (verify !== null || vc !== null) {
            return { ok: false, reason: `outcome '${outcome}' cannot have verify or verify_changes` };
        }
    }
    else if (outcome === "SANDBOX_NOT_APPLIED") {
        if (vc !== null || (vObj !== null && vObj.exit === 0)) {
            return { ok: false, reason: "SANDBOX_NOT_APPLIED cannot have verify_changes or exit=0 verify" };
        }
    }
    else if (outcome === "REFUSED") {
        if (!noCapture || verify !== null || vc !== null) {
            return { ok: false, reason: "REFUSED cannot have capture metadata, verify, or verify_changes" };
        }
    }
    return { ok: true, record: raw, target: raw.target, outcome, verdict, sweepOk };
}
const NON_WORKER_ROLES = new Set(["explorer", "reviewer", "critic", "direct"]);
const FINALIZED_NON_WORKER_OUTCOMES = new Set([
    "CLEAN_RESULT", "FINAL_ARTIFACT_MISSING", "MODEL_PROTOCOL_ERROR",
    "TOKEN_BUDGET_EXCEEDED", "FAILED", "IDLE_TIMEOUT", "MAX_RUNTIME",
    "INTERRUPTED", "SANDBOX_NOT_APPLIED", "UNRESTRICTED_AGENT", "REFUSED",
]);
const REQUIRED_NON_WORKER_V2_FIELDS = [
    "schema_version", "role", "outcome", "execution", "verdict", "exit", "status",
    "sweep_ok", "survivors", "verify", "verify_changes", "changed_files", "patch",
    "patch_sha256", "errors",
];
const CRITIC_VERDICTS = new Set(["PASS", "FIX_NEEDED"]);
export function validateNonWorkerResultV2(raw) {
    if (!isPlainRecord(raw))
        return { ok: false, reason: "result is not a JSON object" };
    for (const field of REQUIRED_NON_WORKER_V2_FIELDS) {
        if (!Object.hasOwn(raw, field))
            return { ok: false, reason: `missing required v2 field '${field}'` };
    }
    if (raw.schema_version !== 2)
        return { ok: false, reason: "schema_version !== 2" };
    if (typeof raw.role !== "string" || !NON_WORKER_ROLES.has(raw.role)) {
        return { ok: false, reason: `invalid non-worker role '${String(raw.role)}'` };
    }
    const role = raw.role;
    if (typeof raw.outcome !== "string" || !FINALIZED_NON_WORKER_OUTCOMES.has(raw.outcome)) {
        return { ok: false, reason: `invalid finalized non-worker outcome '${String(raw.outcome)}'` };
    }
    const outcome = raw.outcome;
    if (raw.execution !== executionOf(outcome)) {
        return { ok: false, reason: `execution '${String(raw.execution)}' does not match outcome '${outcome}'` };
    }
    if (typeof raw.sweep_ok !== "boolean")
        return { ok: false, reason: "sweep_ok is not a boolean" };
    const sweepOk = raw.sweep_ok;
    if (!Array.isArray(raw.survivors) || !raw.survivors.every((s) => typeof s === "number" && Number.isInteger(s) && s > 0)) {
        return { ok: false, reason: "survivors must be an array of positive integers" };
    }
    if (sweepOk ? raw.survivors.length !== 0 : raw.survivors.length === 0) {
        return { ok: false, reason: "sweep_ok contradicts survivors" };
    }
    if ((outcome === "CLEAN_RESULT" || outcome === "FINAL_ARTIFACT_MISSING") && !sweepOk) {
        return { ok: false, reason: `outcome '${outcome}' requires sweep_ok === true` };
    }
    const rawVerdict = raw.verdict;
    let verdict;
    if (rawVerdict === null) {
        verdict = null;
    }
    else if (role === "critic" && outcome === "CLEAN_RESULT" && typeof rawVerdict === "string" && CRITIC_VERDICTS.has(rawVerdict)) {
        verdict = rawVerdict;
    }
    else {
        return { ok: false, reason: "invalid verdict" };
    }
    const allowedExits = outcome === "CLEAN_RESULT"
        ? (role === "critic" && verdict === "FIX_NEEDED" ? [0, 6] : [0])
        : expectedExitForOutcome(outcome, null);
    if (typeof raw.exit !== "number" || !Number.isInteger(raw.exit) || !allowedExits.includes(raw.exit)) {
        return { ok: false, reason: `exit '${String(raw.exit)}' does not match role '${role}', outcome '${outcome}', verdict '${String(verdict)}'` };
    }
    if (raw.status !== expectedLegacyStatus(outcome)) {
        return { ok: false, reason: `status '${String(raw.status)}' does not match outcome '${outcome}'` };
    }
    if (!Array.isArray(raw.errors) || !raw.errors.every((e) => typeof e === "string")) {
        return { ok: false, reason: "errors must be a string array" };
    }
    if (outcome === "CLEAN_RESULT" && raw.errors.length !== 0) {
        return { ok: false, reason: "CLEAN_RESULT must have empty errors" };
    }
    if (raw.changed_files !== null || raw.patch !== null || raw.patch_sha256 !== null || raw.verify !== null || raw.verify_changes !== null) {
        return { ok: false, reason: "non-worker result must not have capture or verify metadata" };
    }
    if (Object.hasOwn(raw, "target") && raw.target !== undefined && raw.target !== null) {
        return { ok: false, reason: "non-worker result must not have target" };
    }
    return { ok: true, record: raw, role, outcome, verdict, sweepOk };
}
