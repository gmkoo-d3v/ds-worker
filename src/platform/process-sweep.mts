import { creationTime } from "./win32-job.mts";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { IS_WIN32 } from "./io.mts";

export type Row = { pid: number; ppid: number; pgid: number; sid: number; state: string; started: string };
export type Table = { rows: Row[]; degraded: boolean; malformed: boolean };
export type Snapshot = Map<number, string>;
type Self = { pgid: number; sid: number };

const DARWIN = String.raw`open(my $ps, "-|", "ps", "-axo", "pid=,ppid=,pgid=,stat=,lstart=") or exit 1;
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

export function parseTable(text: string): Table | null {
  const rows: Row[] = [];
  let degraded = false;
  let malformed = false;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const match = ROW.exec(line);
    if (!match) {
      degraded = true;
      malformed = true;
      continue;
    }
    const sid = Number(match[4]);
    const started = STARTED.test(match[6] ?? "") ? match[6] ?? "" : "";
    if (sid < 0 || started === "") degraded = true;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), sid, state: match[5] ?? "", started });
  }
  return rows.length > 0 ? { rows, degraded, malformed } : null;
}

const WIN32_CIM_CMD = `
$ErrorActionPreference='Stop'
$rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object {
  $d = $_.CreationDate
  $ft = $null
  if ($d -is [datetime] -and $d.Kind -ne [DateTimeKind]::Unspecified) {
    $tz = [TimeZoneInfo]::Local
    if ($d.Kind -eq [DateTimeKind]::Utc -or (!$tz.IsInvalidTime($d) -and !$tz.IsAmbiguousTime($d))) {
      $ft = $d.ToUniversalTime().ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture)
    }
  }
  [pscustomobject]@{pid=$_.ProcessId;ppid=$_.ParentProcessId;ft=$ft}
})
ConvertTo-Json -InputObject $rows -Compress
`;

export type WinRow = { pid: number; ppid: number; ft: string | null };
type WinTable = { status: "ok" | "partial" | "list-failed"; rows: WinRow[] };

const validId = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 0xffffffff;

function indexRows(items: unknown[]): WinTable {
  const byId = new Map<number, WinRow>();
  const seen = new Set<number>();
  let partial = false;
  for (const item of items) {
    const r = item as WinRow;
    if (!r || !validId(r.pid)) { partial = true; continue; }
    if (r.pid <= 1) continue;
    const duplicate = seen.has(r.pid);
    seen.add(r.pid);
    if (duplicate || !validId(r.ppid) || r.ppid === r.pid) {
      partial = true;
      byId.delete(r.pid);
      continue;
    }
    if (!Object.hasOwn(r, "ft")) partial = true;
    byId.set(r.pid, { pid: r.pid, ppid: r.ppid, ft: creationTime(r.ft) ? r.ft : null });
  }
  return { status: !byId.size ? "list-failed" : partial ? "partial" : "ok", rows: [...byId.values()] };
}

export function parseWin32Table(text: string): WinTable {
  try {
    const raw: unknown = JSON.parse(text);
    if (Array.isArray(raw)) return indexRows(raw);
  } catch {}
  return { status: "list-failed", rows: [] };
}

type LaunchEvidence = {
  floorMs: number; live: ReadonlyMap<number, string>; history?: ReadonlyMap<number, string>;
  suppressed?: ReadonlySet<number>; self: number;
};

export function selectWin32Candidates(items: WinRow[], evidence: LaunchEvidence) {
  const { rows, status } = indexRows(items);
  const { floorMs, live, history, suppressed, self } = evidence;
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const children = new Map<number, WinRow[]>();
  for (const row of rows) {
    const list = children.get(row.ppid) ?? [];
    list.push(row);
    children.set(row.ppid, list);
  }
  const found = new Set<number>();
  let uncertain = status !== "ok";
  const accept = (pid: number, parentUs?: bigint): void => {
    const row = byPid.get(pid);
    const time = creationTime(row?.ft);
    if (!row || !time || pid === self || suppressed?.has(pid) || !Number.isSafeInteger(floorMs) || floorMs <= 0
      || time.ms < floorMs - 32 || (parentUs !== undefined && time.us <= parentUs)
      || [live, history].some(map => map?.has(pid) && creationTime(map.get(pid))?.us !== time.us)) {
      uncertain = true;
      return;
    }
    found.add(pid);
  };
  for (const pid of live.keys()) accept(pid);
  for (const pid of found) {
    const parent = creationTime(byPid.get(pid)!.ft)!;
    for (const child of children.get(pid) ?? []) accept(child.pid, parent.us);
  }
  return { candidates: [...found].sort((a, b) => a - b), uncertain };
}

export function observeWin32Leaders(leaders: ReadonlySet<number>, starts: ReadonlyMap<number, string> | undefined, rows: Pick<Row, "pid" | "ppid" | "started">[]): SweepResult {
  const survivors: number[] = [];
  for (const pid of leaders) {
    if (!validLeader(pid, null)) continue;
    const hint = starts?.get(pid) ?? "";
    const parsed = /^(?:(floor|exact):)?([1-9]\d*)(?::([1-9]\d*))?$/.exec(hint);
    const floor = parsed?.[1] === "floor";
    const start = Number(parsed?.[2]);
    const end = Number(parsed?.[3]);
    const valid = Number.isSafeInteger(start) && (parsed?.[3] === undefined || (!!parsed[1] && Number.isSafeInteger(end) && end >= start));
    const min = start - (floor ? 32 : 0);
    const max = Number.isFinite(end) ? end + 32 : floor ? start + 300000 : Infinity;
    const root = rows.find(r => r.pid === pid);
    const possible = (r: typeof rows[number], exact: boolean): boolean => {
      const t = Number(r.started);
      return !valid || !Number.isSafeInteger(t) || t <= 0 || (exact ? t === start : t >= min && t <= max);
    };
    if (root ? possible(root, !floor) : rows.some(r => r.ppid === pid && validLeader(r.pid, null) && possible(r, false))) survivors.push(pid);
  }
  return { ok: !survivors.length, survivors };
}

export function processTable(timeout = LIST_TIMEOUT): Table | null {
  if (IS_WIN32) {
    const run = spawnSync(join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", WIN32_CIM_CMD], {
      encoding: "utf8",
      timeout: Math.max(1, Math.min(LIST_TIMEOUT, Math.floor(timeout))),
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    if (run.status !== 0 || typeof run.stdout !== "string") return null;
    if (run.error) return null;
    const table = parseWin32Table(run.stdout);
    if (table.status === "list-failed") return null;
    const rows = table.rows.map(({ pid, ppid, ft }) => ({
      pid, ppid, pgid: 0, sid: 0, state: "R", started: String(creationTime(ft)?.ms ?? ""),
    }));
    return { rows, malformed: table.status !== "ok", degraded: false };
  }
  const options = { encoding: "utf8" as const, timeout: Math.max(1, Math.min(LIST_TIMEOUT, Math.floor(timeout))), maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } };
  const run = process.platform === "darwin"
    ? spawnSync("perl", ["-e", DARWIN], options)
    : spawnSync("ps", ["-e", "-o", "pid=,ppid=,pgid=,sid=,stat=,lstart="], options);
  if (run.status !== 0 || typeof run.stdout !== "string") return null;
  return parseTable(run.stdout);
}

function selfOf(rows: Row[]): Self | null {
  const row = rows.find((item) => item.pid === process.pid);
  return row === undefined ? null : { pgid: row.pgid, sid: row.sid };
}

function validLeader(leader: number, self: Self | null): boolean {
  return Number.isSafeInteger(leader) && leader > 1 && leader !== process.pid && leader !== self?.pgid && leader !== self?.sid;
}

export function targets(rows: Row[], leader: number, snapshot: Snapshot, leaderReused = false): number[] {
  const self = selfOf(rows);
  if (!validLeader(leader, self)) return [];
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const first = snapshot.get(leader);
  const current = byPid.get(leader);
  const reused = leaderReused || (first !== undefined && current !== undefined && (current.started === "" || current.started !== first));
  const hasSelfSid = self !== null && self.sid > 0;
  const bySession = hasSelfSid && !reused;
  const marked = new Set<number>();
  const ppidAncestors = new Set<number>();
  const groupAncestors = new Set<number>();

  const markAncestor = (pid: number): void => {
    if (pid <= 1 || pid === process.pid) return;
    ppidAncestors.add(pid);
    if (validLeader(pid, self)) groupAncestors.add(pid);
  };

  for (const row of rows) {
    if (row.pid <= 1 || row.pid === process.pid) continue;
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
    if (snapStart === "" || (reused && snapPid === leader)) continue;
    if (!byPid.has(snapPid)) {
      markAncestor(snapPid);
    }
  }

  let changed = true;
  for (let pass = 0; changed && pass <= rows.length; pass += 1) {
    changed = false;
    for (const row of rows) {
      if (row.pid <= 1 || row.pid === process.pid || marked.has(row.pid)) continue;
      if (
        ppidAncestors.has(row.ppid)
        || (row.pgid > 0 && groupAncestors.has(row.pgid))
        || (hasSelfSid && row.sid > 0 && groupAncestors.has(row.sid))
      ) {
        marked.add(row.pid);
        markAncestor(row.pid);
        changed = true;
      }
    }
  }

  const found: number[] = [];
  for (const row of rows) {
    if (marked.has(row.pid) && row.pid > 1 && row.pid !== process.pid && !row.state.startsWith("Z")) {
      found.push(row.pid);
    }
  }
  return found;
}

let known: Self | null = null;
let warnedList = false;
let warnedPartial = false;

function look(timeout: number): Table | null {
  const table = processTable(timeout);
  if (table === null) return null;
  if (!table.malformed) known = selfOf(table.rows) ?? known;
  if (table.degraded && !warnedPartial) {
    process.stderr.write("ds-worker: some processes could not be identified (session or start time unknown): stopping what a step started may miss some\n");
    warnedPartial = true;
  }
  return table;
}

const unreliableSnapshots = new WeakSet<Snapshot>();

export function snapshotOf(leader: number): Snapshot {
  if (IS_WIN32) return new Map();
  const table = look(LIST_TIMEOUT);
  if (!table || table.malformed) {
    const snap: Snapshot = new Map();
    unreliableSnapshots.add(snap);
    return snap;
  }
  const byPid = new Map(table.rows.map((row) => [row.pid, row]));
  return new Map(targets(table.rows, leader, new Map()).map((pid) => [pid, byPid.get(pid)?.started ?? ""]));
}

export type SweepResult = { ok: boolean; survivors: number[] };

export function finalSweep(
  leaders: ReadonlySet<number>,
  leaderStarts?: ReadonlyMap<number, string>,
  timeout = LIST_TIMEOUT,
): SweepResult {
  if (leaders.size === 0) return { ok: true, survivors: [] };
  const table = look(timeout);
  if (!table || table.malformed) return { ok: false, survivors: [...leaders] };
  if (IS_WIN32) return observeWin32Leaders(leaders, leaderStarts, table.rows);
  const survivors = table.rows
    .filter((row) => !row.state.startsWith("Z") && (leaders.has(row.pgid) || leaders.has(row.sid)))
    .map((row) => row.pid);
  return { ok: survivors.length === 0, survivors };
}

export async function sweep(leader: number, snapshot: Snapshot, leaderAlive: boolean | (() => boolean)): Promise<SweepResult> {
  if (!validLeader(leader, known)) {
    process.stderr.write(`ds-worker: not stopping anything for ${leader}: not a process ds-worker started\n`);
    return { ok: true, survivors: [] };
  }
  if (IS_WIN32) return { ok: false, survivors: [leader] };
  const snapshotFailed = unreliableSnapshots.has(snapshot);
  const isAlive = (): boolean => (typeof leaderAlive === "function" ? leaderAlive() : leaderAlive);
  const deadline = performance.now() + 2000;
  let killed: number[] = [];
  let reused = false;
  for (let round = 0; ; round += 1) {
    const remaining = deadline - performance.now();
    if (round > 0 && remaining <= 0) {
      process.stderr.write(`ds-worker: could not confirm that these stopped: ${killed.join(" ")}\n`);
      return { ok: false, survivors: killed };
    }
    const table = look(round === 0 ? LIST_TIMEOUT : remaining);
    if (table?.malformed) {
      return { ok: false, survivors: round === 0 ? [leader] : killed };
    }
    if (table === null && round > 0) {
      process.stderr.write(`ds-worker: could not confirm that these stopped: ${killed.join(" ")}\n`);
      return { ok: false, survivors: killed };
    }
    if (table === null) {
      if (!warnedList) process.stderr.write("ds-worker: cannot list processes here: check that child processes have really stopped\n");
      warnedList = true;
      if (isAlive()) {
        try { process.kill(-leader, "SIGKILL"); } catch {}
        try { process.kill(leader, "SIGKILL"); } catch {}
      }
      return { ok: false, survivors: [leader] };
    }
    if (!isAlive() && table.rows.some((row) => row.pid === leader)) {
      reused = true;
      snapshot.delete(leader);
    }
    const left = targets(table.rows, leader, snapshot, reused);
    if (left.length === 0) {
      if (snapshotFailed) return { ok: false, survivors: killed.length > 0 ? killed : [leader] };
      return { ok: true, survivors: [] };
    }
    if (round > 0 && performance.now() >= deadline) {
      process.stderr.write(`ds-worker: still running after the stop: ${left.join(" ")}\n`);
      return { ok: false, survivors: left };
    }
    for (const pid of left) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
    killed = left;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
