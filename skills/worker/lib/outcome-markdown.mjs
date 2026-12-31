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
function indexThinkTags(rawLines) {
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
    return { lineTags, closedFenceMask, isQuotedLine, closedQuotedFenceMask, hasUnmatchedCloseAfter };
}
function matchMidProseOpens(lineTags, closedFenceMask, isQuotedLine) {
    const matchedMidProseOpens = new Array(lineTags.length).fill(null);
    const openStack = [];
    for (let i = 0; i < lineTags.length; i += 1) {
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
    return matchedMidProseOpens;
}
function stripBalancedThink(text) {
    const rawLines = text.split("\n");
    const { lineTags, closedFenceMask, isQuotedLine, closedQuotedFenceMask, hasUnmatchedCloseAfter } = indexThinkTags(rawLines);
    const matchedMidProseOpens = matchMidProseOpens(lineTags, closedFenceMask, isQuotedLine);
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
                    continue;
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
