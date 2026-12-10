import { spawnSync } from "node:child_process";
const DARWIN = String.raw `open(my $ps, "-|", "ps", "-axo", "pid=,ppid=,pgid=,stat=,lstart=") or exit 1;
while (<$ps>) {
  my ($pid, $ppid, $pgid, $stat, $start) = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*?)\s*$/ or do { print "?\n"; next };
  my $sid = syscall(310, $pid + 0);
  if ($sid < 0) { next if $!{ESRCH}; $sid = -1; }
  print "$pid $ppid $pgid $sid $stat $start\n";
}
close($ps) or exit 1;`;
const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.*?)\s*$/;
const STARTED = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \d{4}$/;
const LIST_TIMEOUT = 5000;
export function parseTable(text) {
    const rows = [];
    let degraded = false;
    for (const line of text.split("\n")) {
        if (line.trim() === "")
            continue;
        const match = ROW.exec(line);
        if (!match) {
            degraded = true;
            continue;
        }
        const sid = Number(match[4]);
        const started = STARTED.test(match[6] ?? "") ? match[6] ?? "" : "";
        if (sid < 0 || started === "")
            degraded = true;
        rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), sid, state: match[5] ?? "", started });
    }
    return rows.length > 0 ? { rows, degraded } : null;
}
export function processTable(timeout = LIST_TIMEOUT) {
    const options = { encoding: "utf8", timeout: Math.max(1, Math.min(LIST_TIMEOUT, Math.floor(timeout))), maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } };
    const run = process.platform === "darwin"
        ? spawnSync("perl", ["-e", DARWIN], options)
        : spawnSync("ps", ["-e", "-o", "pid=,ppid=,pgid=,sid=,stat=,lstart="], options);
    if (run.status !== 0 || typeof run.stdout !== "string")
        return null;
    return parseTable(run.stdout);
}
function selfOf(rows) {
    const row = rows.find((item) => item.pid === process.pid);
    return row === undefined ? null : { pgid: row.pgid, sid: row.sid };
}
function validLeader(leader, self) {
    return Number.isSafeInteger(leader) && leader > 1 && leader !== process.pid && leader !== self?.pgid && leader !== self?.sid;
}
export function targets(rows, leader, snapshot, leaderReused = false) {
    const self = selfOf(rows);
    if (!validLeader(leader, self))
        return [];
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    const first = snapshot.get(leader);
    const current = byPid.get(leader);
    const reused = leaderReused || (first !== undefined && current !== undefined && (current.started === "" || current.started !== first));
    const bySession = self !== null && self.sid > 0 && !reused;
    const marked = new Set();
    for (const row of rows) {
        const known = (!reused || row.pid !== leader) && row.started !== "" && snapshot.get(row.pid) === row.started;
        if ((bySession && row.sid === leader) || (!reused && row.pgid === leader) || known)
            marked.add(row.pid);
    }
    const found = [];
    for (const row of rows) {
        let at = row;
        for (let hops = 0; at !== undefined && hops <= rows.length; hops += 1) {
            if (marked.has(at.pid)) {
                found.push(row.pid);
                break;
            }
            if (at.ppid <= 1 || at.ppid === at.pid)
                break;
            at = byPid.get(at.ppid);
        }
    }
    return found.filter((pid) => pid > 1 && pid !== process.pid && !(byPid.get(pid)?.state.startsWith("Z") ?? true));
}
let known = null;
let warnedList = false;
let warnedPartial = false;
function look(timeout) {
    const table = processTable(timeout);
    if (table === null)
        return null;
    known = selfOf(table.rows) ?? known;
    if (table.degraded && !warnedPartial) {
        process.stderr.write("ds-worker: some processes could not be identified (session or start time unknown): stopping what a step started may miss some\n");
        warnedPartial = true;
    }
    return table;
}
export function snapshotOf(leader) {
    const table = look(LIST_TIMEOUT);
    if (table === null)
        return new Map();
    const byPid = new Map(table.rows.map((row) => [row.pid, row]));
    return new Map(targets(table.rows, leader, new Map()).map((pid) => [pid, byPid.get(pid)?.started ?? ""]));
}
export async function sweep(leader, snapshot, leaderAlive) {
    if (!validLeader(leader, known)) {
        process.stderr.write(`ds-worker: not stopping anything for ${leader}: not a process ds-worker started\n`);
        return;
    }
    const isAlive = () => (typeof leaderAlive === "function" ? leaderAlive() : leaderAlive);
    const deadline = performance.now() + 2000;
    let killed = [];
    let reused = false;
    for (let round = 0;; round += 1) {
        const remaining = deadline - performance.now();
        if (round > 0 && remaining <= 0) {
            process.stderr.write(`ds-worker: could not confirm that these stopped: ${killed.join(" ")}\n`);
            return;
        }
        const table = look(round === 0 ? LIST_TIMEOUT : remaining);
        if (table === null && round > 0) {
            process.stderr.write(`ds-worker: could not confirm that these stopped: ${killed.join(" ")}\n`);
            return;
        }
        if (table === null) {
            if (!warnedList)
                process.stderr.write("ds-worker: cannot list processes here: check that OpenCode has really stopped\n");
            warnedList = true;
            try {
                process.kill(-leader, "SIGKILL");
            }
            catch { }
            if (isAlive()) {
                try {
                    process.kill(leader, "SIGKILL");
                }
                catch { }
            }
            return;
        }
        if (!isAlive() && table.rows.some((row) => row.pid === leader)) {
            reused = true;
            snapshot.delete(leader);
        }
        const left = targets(table.rows, leader, snapshot, reused);
        if (left.length === 0)
            return;
        if (round > 0 && performance.now() >= deadline) {
            process.stderr.write(`ds-worker: still running after the stop: ${left.join(" ")}\n`);
            return;
        }
        for (const pid of left) {
            try {
                process.kill(pid, "SIGKILL");
            }
            catch { }
        }
        killed = left;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}
