import { formatJsonRedacted, parseRunArgs } from "./detach-command.mts";
import type { SubcommandContext } from "./detach-command.mts";
import { inspectDetachedRun } from "./detach-inspect.mts";
import type { RunInspection } from "./detach-inspect.mts";
import { resolveDetachedRunDir } from "./detach-runs.mts";

export function statusPayload(insp: RunInspection): Record<string, unknown> {
  if (insp.state === "completed") {
    return {
      schema_version: 2,
      run: insp.run,
      state: "completed",
      role: insp.role,
      pid: insp.pid,
      elapsed_sec: insp.elapsedSec,
      outcome: insp.outcome,
      verdict: insp.verdict,
      exit: insp.exit,
      patch: insp.patch,
      changed_files: insp.changedFiles,
      last_progress: insp.lastProgress,
      stderr_tail: insp.stderrTail,
      stderr_log: insp.stderrLog,
      result_path: insp.resultPath,
      result: insp.result,
    };
  }
  return {
    schema_version: 2,
    run: insp.run,
    state: insp.state,
    role: insp.role,
    pid: insp.pid,
    elapsed_sec: insp.elapsedSec,
    ...(insp.startedAt !== null ? { started_at: insp.startedAt } : {}),
    last_progress: insp.lastProgress,
    stderr_tail: insp.stderrTail,
    stderr_log: insp.stderrLog,
    result_path: insp.resultPath,
  };
}

export function formatStatusText(insp: RunInspection, redact: (s: string) => string): string {
  const lines: string[] = [];
  const elapsed = insp.elapsedSec === null ? "?" : `${insp.elapsedSec}s`;
  if (insp.state === "completed") {
    lines.push(
      `run=${insp.run} state=completed role=${insp.role} outcome=${insp.outcome} verdict=${insp.verdict ?? "null"} exit=${insp.exit} elapsed=${elapsed}`,
    );
    if (insp.changedFiles !== null) {
      lines.push(`changed_files=${insp.changedFiles.join(", ")}`);
    }
    if (insp.patch !== null) {
      lines.push(`patch=${insp.patch}`);
    }
    lines.push(`result=${insp.resultPath}`);
  } else {
    lines.push(
      `run=${insp.run} state=${insp.state} role=${insp.role} pid=${insp.pid ?? "null"} elapsed=${elapsed}`,
    );
    if (insp.lastProgress !== null) {
      lines.push(`last_progress: ${insp.lastProgress}`);
    }
  }
  if (insp.stderrTail.length > 0 && (insp.state === "crashed" || insp.state === "running")) {
    lines.push("stderr_tail:");
    for (const line of insp.stderrTail) {
      lines.push(`  ${line}`);
    }
  }
  return `${redact(lines.join("\n"))}\n`;
}

export function runStatus(
  stateDir: string,
  args: string[],
  ctx: SubcommandContext,
): number {
  const { runArg, json } = parseRunArgs("status", args, ctx);
  const out = ctx.stdout ?? process.stdout;
  const env = ctx.env ?? process.env;
  const { run, runDir } = resolveDetachedRunDir(stateDir, runArg, ctx.cwd);
  const { inspection, redact } = inspectDetachedRun(stateDir, runDir, run, ctx.snapshot, env);

  if (json) {
    out.write(formatJsonRedacted(statusPayload(inspection), redact));
  } else {
    out.write(formatStatusText(inspection, redact));
  }
  return inspection.state === "crashed" ? 1 : 0;
}
