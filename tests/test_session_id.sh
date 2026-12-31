#!/usr/bin/env bash
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
ps -axo pid= >/dev/null 2>&1 || { echo "SKIP ps cannot run here (inside another sandbox?): the session id is not read"; exit 0; }
export TMP
cat >"$TMP/family.pl" <<'PL'
sub rec { open my $f, ">", "$ENV{TMP}/.$_[0]"; print $f $$; close $f; rename "$ENV{TMP}/.$_[0]", "$ENV{TMP}/$_[0]"; }
if (fork == 0) { setpgrp(0, 0); rec("own"); sleep 3; exit 0; }
if (fork == 0) { if (fork == 0) { select(undef, undef, undef, 0.2); rec("orphan"); sleep 3; exit 0; } exit 0; }
if (fork == 0) { require POSIX; POSIX::setsid(); rec("apart"); sleep 3; exit 0; }
sleep 3;
PL
out="$(node --input-type=module -e '
  import { spawn } from "node:child_process";
  import { existsSync, readFileSync } from "node:fs";
  const { processTable } = await import(process.argv[1]);
  const dir = process.argv[2];
  const child = spawn("perl", [`${dir}/family.pl`], { detached: true, stdio: "ignore" });
  child.unref();
  const names = ["own", "orphan", "apart"];
  for (let i = 0; i < 100 && !names.every((n) => existsSync(`${dir}/${n}`)); i += 1) await new Promise((r) => setTimeout(r, 50));
  const pids = Object.fromEntries(names.map((n) => [n, Number(readFileSync(`${dir}/${n}`, "utf8"))]));
  const rows = processTable()?.rows ?? [];
  const sid = (pid) => rows.find((row) => row.pid === pid)?.sid ?? "none";
  console.log(JSON.stringify({ leader: child.pid, leaderSid: sid(child.pid), own: sid(pids.own), orphan: sid(pids.orphan), apart: pids.apart, apartSid: sid(pids.apart), self: sid(process.pid), started: rows.find((row) => row.pid === child.pid)?.started ?? "" }));
' "$SKILL/lib/platform/process-sweep.mjs" "$TMP" 2>&1)"
echo "$out" | grep -q '^{' || echo "$out"
v() { jq -r "$1" <<<"$out" 2>/dev/null; }
same() { [[ "$1" =~ ^[0-9]+$ ]] && [ "$1" = "$2" ]; }
check "a child spawned detached leads a session of its own: its session id is its pid ($(v .leader) has $(v .leaderSid))" \
  same "$(v .leaderSid)" "$(v .leader)"
check "a child that made a process group of its own stays in that session ($(v .own))" same "$(v .own)" "$(v .leader)"
check "a grandchild whose parent has ended stays in that session ($(v .orphan))" same "$(v .orphan)" "$(v .leader)"
check "a child that called setsid leaves it: its session is its own ($(v .apart) has $(v .apartSid))" \
  eval 'same "$(v .apartSid)" "$(v .apart)" && [ "$(v .apartSid)" != "$(v .leader)" ]'
check "the leader's start time is read from this system's ps ($(v .started))" eval '[ -n "$(v .started)" ]'
check "the caller's own session is another one ($(v .self))" eval '[[ "$(v .self)" =~ ^[0-9]+$ ]] && [ "$(v .self)" != "$(v .leader)" ]'
finish
