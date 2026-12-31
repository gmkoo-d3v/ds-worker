import type { Capture } from "./capture.mts";
import type { Excluded } from "./isolated-copy.mts";

export type SerializedCapture = {
  changed: string[];
  excluded: Excluded[];
  postExcluded: Excluded[];
  postExcludedMeta: Array<[string, string]>;
  refusedMeta: Array<[string, string]>;
  flagged: string[];
  ignored: string[];
  patch: string;
  sha256: string;
  baseTree: string;
  workTree: string;
  postScan: Array<[string, string]>;
};

export function serializeCapture(c: Capture): SerializedCapture {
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

export function deserializeCapture(s: SerializedCapture): Capture {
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
