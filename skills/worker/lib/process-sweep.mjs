import { spawnSync } from "node:child_process";
import { IS_WIN32 } from "./io.mjs";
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
    let malformed = false;
    for (const line of text.split("\n")) {
        if (line.trim() === "")
            continue;
        const match = ROW.exec(line);
        if (!match) {
            degraded = true;
            malformed = true;
            continue;
        }
        const sid = Number(match[4]);
        const started = STARTED.test(match[6] ?? "") ? match[6] ?? "" : "";
        if (sid < 0 || started === "")
            degraded = true;
        rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), sid, state: match[5] ?? "", started });
    }
    return rows.length > 0 ? { rows, degraded, malformed } : null;
}
export function killProcessTreeWin32(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid)
        return;
    spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 3000,
    });
    let stillAlive = false;
    try {
        process.kill(pid, 0);
        stillAlive = true;
    }
    catch (error) {
        stillAlive = error?.code === "EPERM";
    }
    if (stillAlive) {
        try {
            process.kill(pid, "SIGKILL");
        }
        catch { }
    }
}
const WIN32_CIM_CMD = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{N='StartMs';E={if($_.CreationDate){[int64]($_.CreationDate.ToUniversalTime()-[datetime]'1970-01-01').TotalMilliseconds}else{0}}} | ConvertTo-Json -Compress";
function parseWin32Table(text) {
    const trimmed = text.trim();
    if (trimmed === "")
        return null;
    let parsed;
    try {
        parsed = JSON.parse(trimmed);
    }
    catch {
        return null;
    }
    const items = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === "object" ? [parsed] : []);
    const rows = [];
    let degraded = false;
    for (const item of items) {
        if (item === null || typeof item !== "object")
            continue;
        const rec = item;
        const pid = typeof rec.ProcessId === "number" ? rec.ProcessId : Number.NaN;
        if (!Number.isSafeInteger(pid) || pid <= 0)
            continue;
        const ppid = typeof rec.ParentProcessId === "number" && Number.isSafeInteger(rec.ParentProcessId) && rec.ParentProcessId >= 0
            ? rec.ParentProcessId
            : 0;
        const startMs = typeof rec.StartMs === "number" && Number.isFinite(rec.StartMs) && rec.StartMs > 0
            ? Math.trunc(rec.StartMs)
            : 0;
        const started = startMs > 0 ? String(startMs) : "";
        if (started === "")
            degraded = true;
        rows.push({ pid, ppid, pgid: 0, sid: 0, state: "R", started });
    }
    return rows.length > 0 ? { rows, degraded, malformed: false } : null;
}
export function processTable(timeout = LIST_TIMEOUT) {
    if (IS_WIN32) {
        const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WIN32_CIM_CMD], {
            encoding: "utf8",
            timeout: Math.max(1, Math.min(LIST_TIMEOUT, Math.floor(timeout))),
            maxBuffer: 8 * 1024 * 1024,
            windowsHide: true,
        });
        if (run.status !== 0 || typeof run.stdout !== "string")
            return null;
        return parseWin32Table(run.stdout);
    }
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
    const hasSelfSid = self !== null && self.sid > 0;
    const bySession = hasSelfSid && !reused;
    const marked = new Set();
    const ppidAncestors = new Set();
    const groupAncestors = new Set();
    const markAncestor = (pid) => {
        if (pid <= 1 || pid === process.pid)
            return;
        ppidAncestors.add(pid);
        if (validLeader(pid, self))
            groupAncestors.add(pid);
    };
    for (const row of rows) {
        if (row.pid <= 1 || row.pid === process.pid)
            continue;
        const known = (!reused || row.pid !== leader) && row.started !== "" && snapshot.get(row.pid) === row.started;
        const isLeader = !reused && row.pid === leader;
        if (isLeader || (bySession && row.sid > 0 && row.sid === leader) || (!reused && row.pgid > 0 && row.pgid === leader) || known) {
            marked.add(row.pid);
            markAncestor(row.pid);
        }
    }
    if (!reused && current === undefined) {
        markAncestor(leader);
    }
    for (const [snapPid, snapStart] of snapshot) {
        if (snapStart === "" || (reused && snapPid === leader))
            continue;
        if (!byPid.has(snapPid)) {
            markAncestor(snapPid);
        }
    }
    let changed = true;
    for (let pass = 0; changed && pass <= rows.length; pass += 1) {
        changed = false;
        for (const row of rows) {
            if (row.pid <= 1 || row.pid === process.pid || marked.has(row.pid))
                continue;
            if (ppidAncestors.has(row.ppid)
                || (row.pgid > 0 && groupAncestors.has(row.pgid))
                || (hasSelfSid && row.sid > 0 && groupAncestors.has(row.sid))) {
                marked.add(row.pid);
                markAncestor(row.pid);
                changed = true;
            }
        }
    }
    const found = [];
    for (const row of rows) {
        if (marked.has(row.pid) && row.pid > 1 && row.pid !== process.pid && !row.state.startsWith("Z")) {
            found.push(row.pid);
        }
    }
    return found;
}
let known = null;
let warnedList = false;
let warnedPartial = false;
function look(timeout) {
    const table = processTable(timeout);
    if (table === null)
        return null;
    if (!table.malformed)
        known = selfOf(table.rows) ?? known;
    if (table.degraded && !warnedPartial) {
        process.stderr.write("ds-worker: some processes could not be identified (session or start time unknown): stopping what a step started may miss some\n");
        warnedPartial = true;
    }
    return table;
}
const unreliableSnapshots = new WeakSet();
export function snapshotOf(leader) {
    const table = look(LIST_TIMEOUT);
    if (!table || table.malformed) {
        const snap = new Map();
        unreliableSnapshots.add(snap);
        return snap;
    }
    const byPid = new Map(table.rows.map((row) => [row.pid, row]));
    return new Map(targets(table.rows, leader, new Map()).map((pid) => [pid, byPid.get(pid)?.started ?? ""]));
}
// Recheck all detached groups in one table immediately before freezing Stage A.
// Never signal a historical PID here. An unconfirmed group blocks capture.
export function finalSweep(leaders, leaderStarts, timeout = LIST_TIMEOUT) {
    if (leaders.size === 0)
        return { ok: true, survivors: [] };
    const table = look(timeout);
    if (!table || table.malformed)
        return { ok: false, survivors: [...leaders] };
    if (IS_WIN32) {
        const byPid = new Map(table.rows.map((row) => [row.pid, row]));
        const ancestors = new Set();
        const marked = new Set();
        for (const leader of leaders) {
            if (!Number.isSafeInteger(leader) || leader <= 1 || leader === process.pid)
                continue;
            const expectedStart = leaderStarts?.get(leader) ?? "";
            let isFloor = false;
            let expStr = expectedStart;
            let endNum = Number.NaN;
            if (expectedStart !== undefined) {
                let rest = expectedStart;
                if (expectedStart.startsWith("floor:")) {
                    isFloor = true;
                    rest = expectedStart.slice(6);
                }
                else if (expectedStart.startsWith("exact:")) {
                    rest = expectedStart.slice(6);
                }
                const parts = rest.split(":");
                expStr = parts[0] ?? "";
                if (parts.length >= 2 && parts[1] !== "") {
                    endNum = Number(parts[1]);
                }
            }
            const expNum = expStr !== "" ? Number(expStr) : Number.NaN;
            const leaderRow = byPid.get(leader);
            if (leaderRow !== undefined) {
                const curNum = leaderRow.started !== "" ? Number(leaderRow.started) : Number.NaN;
                const matchesLeader = expStr === ""
                    || leaderRow.started === ""
                    || (isFloor
                        ? (Number.isFinite(expNum) && Number.isFinite(curNum) && curNum >= expNum - 32 && curNum <= expNum + 5000)
                        : leaderRow.started === expStr);
                if (!matchesLeader) {
                    if (Number.isFinite(expNum) && Number.isFinite(curNum)) {
                        for (const row of table.rows) {
                            if (row.pid <= 1 || row.pid === process.pid || row.ppid !== leader)
                                continue;
                            const childNum = Number(row.started);
                            if (row.started !== "" && Number.isFinite(childNum) && childNum >= (isFloor ? expNum - 32 : expNum) && childNum < curNum) {
                                marked.add(row.pid);
                                ancestors.add(row.pid);
                            }
                        }
                    }
                    continue;
                }
                marked.add(leader);
                ancestors.add(leader);
            }
            else {
                for (const row of table.rows) {
                    if (row.pid <= 1 || row.pid === process.pid || row.ppid !== leader)
                        continue;
                    const childNum = row.started !== "" ? Number(row.started) : Number.NaN;
                    if (Number.isFinite(expNum) && Number.isFinite(childNum) && childNum < (isFloor ? expNum - 32 : expNum))
                        continue;
                    if (Number.isFinite(endNum) && Number.isFinite(childNum) && childNum > endNum + 32) {
                        continue;
                    }
                    if (!Number.isFinite(endNum) && isFloor && Number.isFinite(expNum) && Number.isFinite(childNum) && childNum > expNum + 300_000) {
                        continue;
                    }
                    marked.add(row.pid);
                    ancestors.add(row.pid);
                }
            }
        }
        let changed = true;
        for (let pass = 0; changed && pass <= table.rows.length; pass += 1) {
            changed = false;
            for (const row of table.rows) {
                if (row.pid <= 1 || row.pid === process.pid || marked.has(row.pid))
                    continue;
                if (ancestors.has(row.ppid)) {
                    marked.add(row.pid);
                    ancestors.add(row.pid);
                    changed = true;
                }
            }
        }
        const survivors = [...marked];
        return { ok: survivors.length === 0, survivors };
    }
    const survivors = table.rows
        .filter((row) => !row.state.startsWith("Z") && (leaders.has(row.pgid) || leaders.has(row.sid)))
        .map((row) => row.pid);
    return { ok: survivors.length === 0, survivors };
}
export async function sweep(leader, snapshot, leaderAlive) {
    if (!validLeader(leader, known)) {
        process.stderr.write(`ds-worker: not stopping anything for ${leader}: not a process ds-worker started\n`);
        return { ok: true, survivors: [] };
    }
    const snapshotFailed = unreliableSnapshots.has(snapshot);
    const isAlive = () => (typeof leaderAlive === "function" ? leaderAlive() : leaderAlive);
    const deadline = performance.now() + 2000;
    let killed = [];
    let reused = false;
    for (let round = 0;; round += 1) {
        const remaining = deadline - performance.now();
        if (round > 0 && remaining <= 0) {
            process.stderr.write(`ds-worker: could not confirm that these stopped: ${killed.join(" ")}\n`);
            return { ok: false, survivors: killed };
        }
        const table = look(round === 0 ? LIST_TIMEOUT : remaining);
        if (table?.malformed) {
            // Never select signal targets from an incomplete listing.
            return { ok: false, survivors: round === 0 ? [leader] : killed };
        }
        if (table === null && round > 0) {
            process.stderr.write(`ds-worker: could not confirm that these stopped: ${killed.join(" ")}\n`);
            return { ok: false, survivors: killed };
        }
        if (table === null) {
            if (!warnedList)
                process.stderr.write("ds-worker: cannot list processes here: check that child processes have really stopped\n");
            warnedList = true;
            // An exited leader's numeric id may already belong to an unrelated group.
            if (isAlive()) {
                if (IS_WIN32) {
                    killProcessTreeWin32(leader);
                }
                else {
                    try {
                        process.kill(-leader, "SIGKILL");
                    }
                    catch { }
                    try {
                        process.kill(leader, "SIGKILL");
                    }
                    catch { }
                }
            }
            return { ok: false, survivors: [leader] };
        }
        if (!isAlive() && table.rows.some((row) => row.pid === leader)) {
            reused = true;
            snapshot.delete(leader);
        }
        const left = targets(table.rows, leader, snapshot, reused);
        if (left.length === 0) {
            if (snapshotFailed)
                return { ok: false, survivors: killed.length > 0 ? killed : [leader] };
            return { ok: true, survivors: [] };
        }
        if (round > 0 && performance.now() >= deadline) {
            process.stderr.write(`ds-worker: still running after the stop: ${left.join(" ")}\n`);
            return { ok: false, survivors: left };
        }
        for (const pid of left) {
            if (IS_WIN32)
                killProcessTreeWin32(pid);
            else
                try {
                    process.kill(pid, "SIGKILL");
                }
                catch { }
        }
        killed = left;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}
