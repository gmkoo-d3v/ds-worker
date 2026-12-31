import { redactJsonValue } from "../config/config.mts";
import { DETACHED_ROLES } from "./detach-process.mts";
import { IS_WIN32, isAbsCleanPath } from "../platform/io.mts";
import { validateNonWorkerResultV2, validateWorkerResultV2 } from "../outcome/outcome.mts";

const NON_WORKER_RESULT_ROLES = new Set(["explorer", "reviewer", "critic", "direct"]);

export const RESULT_MAX_BYTES = 16 * 1024 * 1024;
const RESULT_TRUNCATION_NOTICE = "\n...[truncated: result.json exceeded 16 MiB limit]";

export function isValidResultV2Schema(obj: Record<string, unknown>): boolean {
  if (obj.schema_version !== 2 || typeof obj.role !== "string") return false;
  if (obj.role === "worker") return validateWorkerResultV2(obj).ok;
  if (NON_WORKER_RESULT_ROLES.has(obj.role)) return validateNonWorkerResultV2(obj).ok;
  return false;
}

export function isValidDetachedResultV2(
  data: Record<string, unknown>,
  expectedRun: string,
  expectedRole?: string | null,
): boolean {
  return isValidResultV2Schema(data)
    && data.run === expectedRun
    && (!(expectedRole !== undefined && expectedRole !== null && expectedRole !== "")
      || (DETACHED_ROLES.has(expectedRole) && data.role === expectedRole));
}

function safeCleanAbsPath(v: unknown, maxLen = 4096): string {
  const fallback = IS_WIN32 ? "C:\\" : "/";
  return isAbsCleanPath(v, maxLen) ? v : fallback;
}

function buildCompactFailedFallback(redacted: Record<string, unknown>, maxBytes: number): string {
  const isWorker = redacted.role === "worker";
  const role = typeof redacted.role === "string" && (isWorker || NON_WORKER_RESULT_ROLES.has(redacted.role))
    ? redacted.role
    : "worker";
  const rawSurvivors = Array.isArray(redacted.survivors)
    ? redacted.survivors.filter((s): s is number => typeof s === "number" && Number.isInteger(s) && s > 0).slice(0, 64)
    : [];
  const sweepOk = redacted.sweep_ok === true && rawSurvivors.length === 0;
  if (!sweepOk && rawSurvivors.length === 0) throw new Error("Missing process cleanup evidence");
  const survivors = sweepOk ? [] : rawSurvivors;
  const run = typeof redacted.run === "string" && redacted.run.length <= 256 ? redacted.run : null;
  const target = safeCleanAbsPath(redacted.target);
  const shortStr = (v: unknown, fallback: string, cap = 512): string =>
    typeof v === "string" && v.length <= cap ? v : fallback;

  const base: Record<string, unknown> = {
    schema_version: 2,
    role,
    outcome: "FAILED",
    execution: "failed",
    verdict: null,
    exit: 1,
    status: "failed",
    agent: shortStr(redacted.agent, role === "worker" ? "ds-worker-v3" : `ds-${role}-v3`),
    model: typeof redacted.model === "string" && redacted.model.length <= 256 ? redacted.model : null,
    dir: shortStr(redacted.dir, isWorker ? target : ""),
    work_dir: null,
    run,
    session: null,
    tools: [],
    tokens: { total: 0 },
    text: "",
    errors: ["result.json exceeded 16 MiB limit"],
    sweep_ok: sweepOk,
    survivors,
    changed_files: null,
    excluded: null,
    flagged: null,
    ignored: null,
    patch: null,
    patch_sha256: null,
    raw_log: shortStr(redacted.raw_log, ""),
    stderr_log: shortStr(redacted.stderr_log, ""),
    verify: null,
    verify_changes: null,
    sandbox: shortStr(redacted.sandbox, "none", 64),
    ...(role === "worker"
      ? {
          target,
          prefix: "",
          base_tree: null,
          work_tree: null,
        }
      : {}),
  };

  let serialized = `${JSON.stringify(base)}\n`;
  if (Buffer.byteLength(serialized, "utf8") <= maxBytes) return serialized;

  const minimal: Record<string, unknown> = {
    schema_version: 2,
    role,
    outcome: "FAILED",
    execution: "failed",
    verdict: null,
    exit: 1,
    status: "failed",
    sweep_ok: sweepOk,
    survivors,
    errors: ["result.json exceeded 16 MiB limit"],
    changed_files: null,
    patch: null,
    patch_sha256: null,
    verify: null,
    verify_changes: null,
    ...(run !== null ? { run } : {}),
    ...(role === "worker"
      ? { target: IS_WIN32 ? "C:\\" : "/", base_tree: null, work_tree: null }
      : {}),
  };
  serialized = `${JSON.stringify(minimal)}\n`;
  return serialized;
}

export function serializeBoundedResultJson(
  record: Record<string, unknown>,
  redact: (s: string) => string,
  maxBytes = RESULT_MAX_BYTES,
): string {
  const redacted = redactJsonValue(record, redact, { preserveApplyPaths: true }) as Record<string, unknown>;
  const inputWasValidV2 = isValidResultV2Schema(redacted);
  const raw = `${JSON.stringify(redacted, null, 2)}\n`;
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) {
    return raw;
  }

  const fullText = typeof redacted.text === "string" ? redacted.text : "";
  const notice = RESULT_TRUNCATION_NOTICE;
  const formatCandidate = (obj: Record<string, unknown>, pretty: boolean): string =>
    `${JSON.stringify(obj, null, pretty ? 2 : undefined)}\n`;
  const fitsSchemaAndBytes = (obj: Record<string, unknown>, serialized: string): boolean =>
    Buffer.byteLength(serialized, "utf8") <= maxBytes && (!inputWasValidV2 || isValidResultV2Schema(obj));

  const tryTruncateText = (base: Record<string, unknown>, pretty: boolean): string | null => {
    const withNoticeObj = { ...base, text: notice };
    const withNotice = formatCandidate(withNoticeObj, pretty);
    const overhead = Buffer.byteLength(withNotice, "utf8");
    if (overhead > maxBytes) return null;
    if (inputWasValidV2 && !isValidResultV2Schema(withNoticeObj)) return null;
    if (fullText.length === 0) return withNotice;

    let lo = 0;
    let hi = Math.min(fullText.length, maxBytes - overhead);
    let bestLen = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      let safeEnd = mid;
      if (safeEnd > 0 && safeEnd < fullText.length) {
        const prev = fullText.charCodeAt(safeEnd - 1);
        const curr = fullText.charCodeAt(safeEnd);
        if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
          safeEnd -= 1;
        }
      }
      const cand = formatCandidate({ ...base, text: `${fullText.slice(0, safeEnd)}${notice}` }, pretty);
      if (Buffer.byteLength(cand, "utf8") <= maxBytes) {
        bestLen = safeEnd;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const finalObj = { ...base, text: `${fullText.slice(0, bestLen)}${notice}` };
    const finalSerialized = formatCandidate(finalObj, pretty);
    return fitsSchemaAndBytes(finalObj, finalSerialized) ? finalSerialized : null;
  };

  const prettyFit = tryTruncateText(redacted, true);
  if (prettyFit !== null) return prettyFit;

  const compactFit = tryTruncateText(redacted, false);
  if (compactFit !== null) return compactFit;

  const diagTrimmed: Record<string, unknown> = { ...redacted };
  if (Array.isArray(diagTrimmed.ignored) && diagTrimmed.ignored.length > 0) {
    diagTrimmed.ignored = [];
  }
  if (Array.isArray(diagTrimmed.excluded) && diagTrimmed.excluded.length > 0) {
    diagTrimmed.excluded = [];
  }
  if (Array.isArray(diagTrimmed.unchanged) && diagTrimmed.unchanged.length > 0) {
    diagTrimmed.unchanged = [];
  }
  if (Array.isArray(diagTrimmed.tools) && diagTrimmed.tools.length > 0) {
    diagTrimmed.tools = [];
  }
  if (
    diagTrimmed.verify_changes !== null
    && typeof diagTrimmed.verify_changes === "object"
    && !Array.isArray(diagTrimmed.verify_changes)
  ) {
    const vc = diagTrimmed.verify_changes as Record<string, unknown>;
    if (vc.state === "ok" && Object.hasOwn(vc, "ignored")) {
      const { ignored: _dropVcIgnored, ...restVc } = vc;
      diagTrimmed.verify_changes = restVc;
    }
  }
  const outcome = typeof diagTrimmed.outcome === "string" ? diagTrimmed.outcome : "";
  if (
    outcome !== "CLEAN_RESULT"
    && outcome !== "VERIFY_DIRTY"
    && Array.isArray(diagTrimmed.errors)
    && diagTrimmed.errors.length > 0
  ) {
    const requiredErrors: string[] = [];
    if (
      diagTrimmed.verify_changes !== null
      && typeof diagTrimmed.verify_changes === "object"
      && !Array.isArray(diagTrimmed.verify_changes)
    ) {
      const vc = diagTrimmed.verify_changes as { state?: unknown; error?: unknown };
      if (vc.state === "failed" && typeof vc.error === "string" && vc.error !== "") {
        requiredErrors.push(`verify_changes failed: ${vc.error}`);
      }
    }
    diagTrimmed.errors = requiredErrors.length > 0
      ? requiredErrors
      : ["errors truncated to stay within 16 MiB limit"];
  }

  const diagWithText = tryTruncateText(diagTrimmed, false);
  if (diagWithText !== null) return diagWithText;

  const diagNoTextObj: Record<string, unknown> = { ...diagTrimmed, text: "" };
  const diagNoText = formatCandidate(diagNoTextObj, false);
  if (fitsSchemaAndBytes(diagNoTextObj, diagNoText)) {
    return diagNoText;
  }

  return buildCompactFailedFallback(redacted, maxBytes);
}

export function redactStatusPayloadJson(value: unknown, redact: (s: string) => string): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (
      Object.hasOwn(obj, "result")
      && obj.result !== null
      && typeof obj.result === "object"
      && !Array.isArray(obj.result)
    ) {
      const { result: nestedResult, ...outer } = obj;
      const redactedOuter = redactJsonValue(outer, redact) as Record<string, unknown>;
      const redactedNested = redactJsonValue(nestedResult, redact);
      return { ...redactedOuter, result: redactedNested };
    }
  }
  return redactJsonValue(value, redact);
}
