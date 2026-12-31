export function serializeCapture(c) {
    return {
        changed: c.changed,
        excluded: c.excluded,
        postExcluded: c.postExcluded,
        postExcludedMeta: [...c.postExcludedMeta.entries()],
        refusedMeta: [...c.refusedMeta.entries()],
        flagged: c.flagged,
        ignored: c.ignored,
        patch: c.patch,
        sha256: c.sha256,
        baseTree: c.baseTree,
        workTree: c.workTree,
        postScan: [...c.postScan.entries()],
    };
}
export function deserializeCapture(s) {
    return {
        changed: s.changed,
        excluded: s.excluded,
        postExcluded: s.postExcluded,
        postExcludedMeta: new Map(s.postExcludedMeta),
        refusedMeta: new Map(s.refusedMeta),
        flagged: s.flagged,
        ignored: s.ignored,
        patch: s.patch,
        sha256: s.sha256,
        baseTree: s.baseTree,
        workTree: s.workTree,
        postScan: new Map(s.postScan),
    };
}
