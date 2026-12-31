import { escapeRegExp } from "../platform/guards.mts";
import { stripNonReportContent } from "./outcome-markdown.mts";

export function heading(text: string): string {
  return `${escapeRegExp(text)}[ \\t\\r]*(\\n|$)`;
}

export function reportComplete(patterns: string[], text: string): boolean {
  return patterns.every((part) => new RegExp(`(^|\\n)[ \\t]*${part}`).test(text));
}

export function countHeading(headingText: string, text: string): number {
  const re = new RegExp(`^[ \\t]*${heading(headingText).replace(/\(\\n\|\$\)$/, "$")}`);
  let count = 0;
  for (const line of text.split("\n")) {
    if (re.test(line)) count += 1;
  }
  return count;
}

function stripPairedWrapper(line: string): string {
  let s = line.trim();
  const pairs: Array<[string, string]> = [["**", "**"], ["__", "__"], ["`", "`"], ["*", "*"], ["_", "_"]];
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

export function parseWorkerVerdict(finalText: string): { verdict: "DONE" | "PARTIAL" | "BLOCKED" | null; statusCount: number } {
  const cleaned = stripNonReportContent(finalText);
  const lines = cleaned.split("\n");
  const statusIndices: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^ {0,3}### STATUS[ \t\r]*$/.test(lines[i] ?? "")) statusIndices.push(i);
  }
  if (statusIndices.length !== 1) return { verdict: null, statusCount: statusIndices.length };
  const start = (statusIndices[0] ?? 0) + 1;
  const sectionLines: string[] = [];
  for (let i = start; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    if (/^ {0,3}#{1,3}[ \t]/.test(raw)) break;
    if (raw.trim() !== "") sectionLines.push(raw.trim());
  }
  if (sectionLines.length === 0) return { verdict: null, statusCount: 1 };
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
  const hasConflict = (words: string[]): boolean => {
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
  const normalizeContractions = (s: string): string => s.replace(/([A-Za-z])n['’ʼ]t(?![A-Za-z])/gi, "$1nt");
  const wordsSpaced = normalizeContractions(rest.replace(/[*_`~]+/g, " ")).replace(/[^A-Za-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  const wordsJoined = normalizeContractions(rest.replace(/[*_`~]+/g, "")).replace(/[^A-Za-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  if (hasConflict(wordsSpaced) || hasConflict(wordsJoined)) {
    return { verdict: null, statusCount: 1 };
  }
  return { verdict: first, statusCount: 1 };
}

export function parseCriticVerdict(finalText: string): "PASS" | "FIX_NEEDED" | null {
  const cleaned = stripNonReportContent(finalText);
  for (const line of cleaned.split("\n")) {
    if (line.trim() === "") continue;
    const match = /^VERDICT:[ \t]*(PASS|FIX_NEEDED)[ \t\r]*$/.exec(line);
    return match ? (match[1] as "PASS" | "FIX_NEEDED") : null;
  }
  return null;
}

export function reportCompleteV2(
  role: string,
  patterns: string[],
  finalText: string,
  precomputed?: { statusCount?: number; criticVerdict?: "PASS" | "FIX_NEEDED" | null },
): boolean {
  if (role === "critic") {
    const v = precomputed && "criticVerdict" in precomputed ? precomputed.criticVerdict : parseCriticVerdict(finalText);
    return v !== null;
  }
  const cleaned = stripNonReportContent(finalText);
  if (role === "worker") {
    const statusCount = precomputed?.statusCount ?? parseWorkerVerdict(finalText).statusCount;
    if (statusCount !== 1) return false;
    return patterns.every((part) => new RegExp(`(^|\\n) {0,3}${part}`).test(cleaned));
  }
  return reportComplete(patterns, cleaned);
}
