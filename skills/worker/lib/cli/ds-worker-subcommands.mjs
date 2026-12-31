import { resolve } from "node:path";
import { applyNamed } from "../apply/apply.mjs";
import { buildRedactor, collectSecretValues, configPath, overlapsPi, readConfigSnapshot, resolveStateDirFromSnapshot, sandboxPolicy, } from "../config/config.mjs";
import { runCancel, runStatus, runWait } from "../detach/detach.mjs";
import { DEFAULT_GC_TTL_MS, parseDurationMs, runGc } from "../gc/gc.mjs";
import { callerDir } from "../platform/io.mjs";
import { Refusal, usage, maskFlag } from "./ds-worker-cli.mjs";
import { safeJson } from "./ds-worker-result.mjs";
import { checkStatePolicy, resolveSubcommandState } from "./ds-worker-validate.mjs";
export function applyCmd(args, onRedact) {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
        process.on(signal, () => { });
    let run = "";
    let allowFlagged = false;
    let allowVerifyDirty = false;
    for (const arg of args) {
        if (arg === "-h" || arg === "--help")
            usage();
        else if (arg === "--allow-flagged")
            allowFlagged = true;
        else if (arg === "--allow-verify-dirty")
            allowVerifyDirty = true;
        else if (arg.startsWith("-"))
            throw new Refusal(`apply: unknown option '${maskFlag(arg)}'`);
        else if (run !== "")
            throw new Refusal("apply: give one run");
        else
            run = arg;
    }
    if (run === "")
        throw new Refusal("apply: give the run to apply: the result's run, or its folder");
    const base = callerDir();
    if (overlapsPi(configPath, base))
        throw new Refusal(`DS_CONFIG (${configPath}) overlaps ~/.pi`);
    if (process.env.DS_STATE_DIR && overlapsPi(process.env.DS_STATE_DIR, base))
        throw new Refusal(`DS_STATE_DIR (${process.env.DS_STATE_DIR}) overlaps ~/.pi`);
    const snapshot = readConfigSnapshot(configPath);
    const redact = buildRedactor(collectSecretValues(snapshot, process.env));
    onRedact(redact);
    if (snapshot.error !== null)
        throw new Refusal(redact(snapshot.error), 2);
    const rawState = resolveStateDirFromSnapshot(snapshot, process.env);
    if (overlapsPi(rawState, base))
        throw new Refusal(`DS_STATE_DIR (${rawState}) overlaps ~/.pi`);
    const stateDir = resolve(base, rawState);
    if (overlapsPi(stateDir, base))
        throw new Refusal(`DS_STATE_DIR (${stateDir}) overlaps ~/.pi`);
    const policy = sandboxPolicy(stateDir, snapshot);
    for (const warning of policy.warnings)
        process.stderr.write(`ds-worker: warning: ${redact(warning)}\n`);
    checkStatePolicy(stateDir, policy, redact);
    const applied = applyNamed(stateDir, run, base, allowFlagged, allowVerifyDirty, policy.value);
    if (applied.code === 0)
        process.stdout.write(`${redact(applied.message)}\n`);
    else
        process.stderr.write(`ds-worker: apply: ${redact(applied.message)}\n`);
    process.exitCode = applied.code;
}
export function gcCmd(args, onRedact) {
    let olderThanMs = DEFAULT_GC_TTL_MS;
    let dryRun = true;
    let includeUnapplied = false;
    let json = false;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i] ?? "";
        if (arg === "-h" || arg === "--help")
            usage();
        else if (arg === "--dry-run")
            dryRun = true;
        else if (arg === "--yes")
            dryRun = false;
        else if (arg === "--include-unapplied")
            includeUnapplied = true;
        else if (arg === "--json")
            json = true;
        else if (arg === "--older-than") {
            const value = args[i + 1] ?? "";
            if (value === "")
                throw new Refusal("gc: --older-than needs a duration (e.g. 7d, 12h, 30m, 10s)");
            const parsed = parseDurationMs(value);
            if (parsed === null)
                throw new Refusal(`gc: invalid --older-than '${value}' (must be positive <n>s|m|h|d)`);
            olderThanMs = parsed;
            i += 1;
        }
        else {
            throw new Refusal(`gc: unknown option '${maskFlag(arg)}'`);
        }
    }
    const base = callerDir();
    if (overlapsPi(configPath, base))
        throw new Refusal(`DS_CONFIG (${configPath}) overlaps ~/.pi`);
    if (process.env.DS_STATE_DIR && overlapsPi(process.env.DS_STATE_DIR, base))
        throw new Refusal(`DS_STATE_DIR (${process.env.DS_STATE_DIR}) overlaps ~/.pi`);
    const snapshot = readConfigSnapshot(configPath);
    const redact = buildRedactor(collectSecretValues(snapshot, process.env));
    onRedact(redact);
    if (snapshot.error !== null)
        throw new Refusal(redact(snapshot.error), 2);
    const rawState = resolveStateDirFromSnapshot(snapshot, process.env);
    if (overlapsPi(rawState, base))
        throw new Refusal(`DS_STATE_DIR (${rawState}) overlaps ~/.pi`);
    const stateDir = resolve(base, rawState);
    if (overlapsPi(stateDir, base))
        throw new Refusal(`DS_STATE_DIR (${stateDir}) overlaps ~/.pi`);
    const policy = sandboxPolicy(stateDir, snapshot);
    for (const warning of policy.warnings)
        process.stderr.write(`ds-worker: warning: ${redact(warning)}\n`);
    checkStatePolicy(stateDir, policy, redact);
    const res = runGc(stateDir, { olderThanMs, dryRun, includeUnapplied, sandbox: policy.value });
    if (json) {
        process.stdout.write(`${safeJson(redact, res)}\n`);
    }
    else {
        const verb = dryRun ? "would delete" : "deleted";
        process.stdout.write(`gc (${dryRun ? "dry-run" : "apply"}): ${verb} ${res.deleted.length}, kept ${res.kept.length}, errors ${res.errors.length}\n`);
        for (const item of res.deleted)
            process.stdout.write(`  [${verb}] ${item.kind} ${item.name}: ${item.reason}\n`);
        for (const item of res.kept)
            process.stdout.write(`  [kept] ${item.kind} ${item.name}: ${item.reason}\n`);
        for (const item of res.errors)
            process.stderr.write(`  [error] ${item.kind} ${item.name}: ${item.reason}\n`);
    }
    process.exitCode = res.errors.length > 0 ? 1 : 0;
}
export function statusCmd(args, onRedact) {
    if (args.includes("-h") || args.includes("--help"))
        usage();
    const { base, stateDir, snapshot } = resolveSubcommandState(onRedact);
    process.exitCode = runStatus(stateDir, args, { cwd: base, snapshot, onHelp: usage });
}
export async function waitCmd(args, onRedact) {
    const earlyAbort = new AbortController();
    const onEarlySignal = () => { earlyAbort.abort(); };
    process.on("SIGINT", onEarlySignal);
    process.on("SIGTERM", onEarlySignal);
    try {
        if (args.includes("-h") || args.includes("--help"))
            usage();
        if (earlyAbort.signal.aborted) {
            process.exitCode = 130;
            return;
        }
        const { base, stateDir, snapshot } = resolveSubcommandState(onRedact);
        if (earlyAbort.signal.aborted) {
            process.exitCode = 130;
            return;
        }
        process.exitCode = await runWait(stateDir, args, {
            cwd: base,
            snapshot,
            onHelp: usage,
            signal: earlyAbort.signal,
        });
    }
    finally {
        process.off("SIGINT", onEarlySignal);
        process.off("SIGTERM", onEarlySignal);
    }
}
export async function cancelCmd(args, onRedact) {
    if (args.includes("-h") || args.includes("--help"))
        usage();
    const { base, stateDir, snapshot } = resolveSubcommandState(onRedact);
    process.exitCode = await runCancel(stateDir, args, { cwd: base, snapshot, onHelp: usage });
}
