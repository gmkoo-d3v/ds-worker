// Runs one command under two limits and never leaves it running behind us.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync } from "node:fs";
import { constants } from "node:os";
// The given pids and everything they started. OpenCode puts its server and each
// shell in their own process groups, so killing a group would miss them.
function processTree(roots) {
    const run = spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", maxBuffer: Infinity });
    if (run.status !== 0 || typeof run.stdout !== "string")
        return [];
    const parent = new Map();
    for (const line of run.stdout.split("\n")) {
        const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
        if (match)
            parent.set(Number(match[1]), Number(match[2]));
    }
    const root = new Set(roots);
    const tree = [];
    for (const pid of parent.keys()) {
        let p = pid;
        while (p > 1 && !root.has(p)) {
            const next = parent.get(p);
            if (next === undefined) {
                p = 0;
                break;
            }
            p = next;
        }
        if (root.has(p))
            tree.push(pid);
    }
    return tree;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function runWithWatchdog(command, at, limits) {
    const outFd = openSync(at.stdout, "w");
    const errFd = openSync(at.stderr, "w");
    try {
        let child;
        try {
            child = spawn(command[0] ?? "", command.slice(1), {
                cwd: at.cwd,
                detached: true,
                stdio: [at.input === undefined ? "ignore" : "pipe", outFd, errFd],
                env: { ...process.env, ...at.env, PWD: at.cwd },
            });
        }
        finally {
            closeSync(errFd);
        }
        if (at.input !== undefined && child.stdin) {
            child.stdin.on("error", (error) => {
                if (error.code !== "EPIPE")
                    throw error;
            });
            child.stdin.end(at.input);
        }
        let exited = false;
        let exitCode = null;
        let exitSignal = null;
        let spawnFailed = false;
        let notify = () => { };
        const exitedPromise = new Promise((resolve) => { notify = resolve; });
        child.on("exit", (code, signal) => {
            exited = true;
            exitCode = code;
            exitSignal = signal;
            notify();
        });
        child.on("error", () => {
            spawnFailed = true;
            exited = true;
            notify();
        });
        // An object, so that the type check sees the change the signal handler makes.
        const state = { givenUp: "" };
        const interrupt = () => { state.givenUp = "interrupted"; };
        process.on("SIGINT", interrupt);
        process.on("SIGTERM", interrupt);
        process.on("SIGHUP", interrupt);
        try {
            // TERM lets OpenCode close its own server and shells; KILL takes what is
            // left, including anything the survivors started meanwhile.
            const stopTree = async () => {
                const pid = child.pid;
                if (pid === undefined)
                    return;
                const tree = processTree([pid]);
                if (tree.length === 0)
                    process.stderr.write("ds-worker: cannot list processes here: check that OpenCode has really stopped\n");
                try {
                    process.kill(pid, "SIGTERM");
                }
                catch { }
                for (let i = 0; i < 30 && !exited; i += 1)
                    await sleep(100);
                const treeAgain = processTree(tree);
                try {
                    process.kill(-pid, "SIGKILL");
                }
                catch { }
                try {
                    process.kill(pid, "SIGKILL");
                }
                catch { }
                for (const p of tree) {
                    try {
                        process.kill(p, "SIGKILL");
                    }
                    catch { }
                }
                for (const p of treeAgain) {
                    try {
                        process.kill(p, "SIGKILL");
                    }
                    catch { }
                }
            };
            const start = Date.now();
            let active = start;
            let beat = start;
            let last = "";
            try {
                while (!exited) {
                    const size = String(fstatSync(outFd).size);
                    if (size !== last) {
                        last = size;
                        active = Date.now();
                    }
                    if (state.givenUp === "") {
                        if (limits.max > 0 && (Date.now() - start) / 1000 >= limits.max)
                            state.givenUp = "max-runtime";
                        else if (limits.idle > 0 && (Date.now() - active) / 1000 >= limits.idle)
                            state.givenUp = "idle";
                    }
                    if (state.givenUp !== "") {
                        await stopTree();
                        break;
                    }
                    if (limits.progress > 0 && (Date.now() - beat) / 1000 >= limits.progress) {
                        beat = Date.now();
                        process.stderr.write(`ds-worker: still running after ${Math.floor((Date.now() - start) / 1000)}s\n`);
                    }
                    await sleep(200);
                }
            }
            catch (error) {
                // A throw inside the loop leaves no process running behind us.
                await stopTree();
                throw error;
            }
            if (state.givenUp !== "")
                await exitedPromise;
            let code;
            if (spawnFailed)
                code = 127;
            else if (exitSignal !== null)
                code = 128 + (constants.signals[exitSignal] ?? 0);
            else
                code = exitCode ?? 127;
            if (state.givenUp === "interrupted")
                return { code: 130, givenUp: state.givenUp };
            if (state.givenUp !== "")
                return { code: 124, givenUp: state.givenUp };
            return { code, givenUp: state.givenUp };
        }
        finally {
            process.off("SIGINT", interrupt);
            process.off("SIGTERM", interrupt);
            process.off("SIGHUP", interrupt);
        }
    }
    finally {
        closeSync(outFd);
    }
}
