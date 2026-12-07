import { spawnSync } from "node:child_process";
const DARWIN = String.raw `open(my $ps, "-|", "ps", "-axo", "pid=,ppid=,pgid=,stat=,lstart=") or exit 1;
while (<$ps>) {
  my ($pid, $ppid, $pgid, $stat, $start) = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*?)\s*$/ or next;
  my $sid = syscall(310, $pid + 0);
  print "$pid $ppid $pgid $sid $stat $start\n";
}
close($ps) or exit 1;`;
const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.*?)\s*$/;
export function processTable() {
    const options = { encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } };
    const run = process.platform === "darwin"
        ? spawnSync("perl", ["-e", DARWIN], options)
        : spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,sid=,stat=,lstart="], options);
    if (run.status !== 0 || typeof run.stdout !== "string")
        return null;
    const rows = [];
    for (const line of run.stdout.split("\n")) {
        const match = ROW.exec(line);
        if (match)
            rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), sid: Number(match[4]), state: match[5] ?? "", started: match[6] ?? "" });
    }
    return rows.length > 0 ? rows : null;
}
export function targets(rows, leader, own, snapshot) {
    if (leader <= 1)
        return [];
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    const first = snapshot.get(leader);
    const current = byPid.get(leader);
    const reused = first !== undefined && current !== undefined && current.started !== first;
    const byLeader = leader !== own && !reused;
    const marked = new Set();
    for (const row of rows) {
        if ((byLeader && (row.sid === leader || row.pgid === leader)) || snapshot.get(row.pid) === row.started)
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
function ownSession(rows) {
    return rows.find((row) => row.pid === process.pid)?.sid ?? -1;
}
let warned = false;
function cannotList() {
    if (!warned)
        process.stderr.write("ds-worker: cannot list processes here: check that OpenCode has really stopped\n");
    warned = true;
}
export function snapshotOf(leader) {
    const rows = processTable();
    if (rows === null)
        return new Map();
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    return new Map(targets(rows, leader, ownSession(rows), new Map()).map((pid) => [pid, byPid.get(pid)?.started ?? ""]));
}
export async function sweep(leader, snapshot, leaderAlive) {
    const deadline = performance.now() + 2000;
    for (;;) {
        const rows = processTable();
        if (rows === null) {
            cannotList();
            try {
                process.kill(-leader, "SIGKILL");
            }
            catch { }
            if (leaderAlive) {
                try {
                    process.kill(leader, "SIGKILL");
                }
                catch { }
            }
            return;
        }
        const left = targets(rows, leader, ownSession(rows), snapshot);
        if (left.length === 0)
            return;
        if (performance.now() >= deadline) {
            process.stderr.write(`ds-worker: still running after the stop: ${left.join(" ")}\n`);
            return;
        }
        for (const pid of left) {
            try {
                process.kill(pid, "SIGKILL");
            }
            catch { }
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}
