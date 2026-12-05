# Runs one command under two limits and never leaves it running behind us.

# The given pids and everything they started. OpenCode puts its server and each
# shell in their own process groups, so killing a group would miss them.
ds_process_tree() {
  ps -axo pid=,ppid= 2>/dev/null | awk -v roots="$*" '
    BEGIN { n = split(roots, r, " "); for (i = 1; i <= n; i++) root[r[i]] = 1 }
    { parent[$1] = $2 }
    END {
      for (pid in parent) {
        p = pid
        while (p + 0 > 1 && !(p in root)) p = (p in parent) ? parent[p] : 0
        if (p in root) print pid
      }
    }' || true
}

# TERM lets OpenCode close its own server and shells; KILL takes what is left,
# including anything the survivors started meanwhile. A sandbox can forbid `ps`;
# then only the command's own process group is certain to be gone.
ds_kill_tree() {   # $1 = pid, the leader of its process group
  local tree i=0
  tree="$(ds_process_tree "$1")"
  [ -n "$tree" ] || printf 'ds-worker: cannot list processes here: check that OpenCode has really stopped\n' >&2
  {
    kill -TERM "$1"
    while kill -0 "$1" && [ "$i" -lt 30 ]; do sleep 0.1; i=$((i + 1)); done
    # shellcheck disable=SC2046,SC2086  # one argument per pid
    kill -KILL -- "-$1" "$1" $tree $(ds_process_tree $tree)
  } 2>/dev/null || true
}

# ds_run_with_watchdog <idle-s> <max-s> <stdout-file> <stderr-file> <command...>
#
# Any growth of the stdout file is activity (reasoning and tool events too);
# the max limit also ends a stream that never goes quiet. 0 disables a limit.
# Returns the command's status, 124 when a limit ended it, or 130 when this
# script was told to stop. DS_WATCHDOG_REASON: idle | max-runtime | interrupted.
ds_run_with_watchdog() {
  local idle="$1" max="$2" out="$3" err="$4" pid size last="" rc=0
  local start="$SECONDS" active="$SECONDS" beat="$SECONDS"
  shift 4
  DS_WATCHDOG_REASON=""
  # Without this, cancelling ds-worker leaves OpenCode editing files on its own.
  trap 'DS_WATCHDOG_REASON=interrupted' INT TERM HUP
  : >"$out"
  set -m   # the command leads its own process group
  "$@" >"$out" 2>"$err" &
  pid=$!
  set +m
  while kill -0 "$pid" 2>/dev/null; do
    size="$(wc -c <"$out")" || true
    [ "$size" = "$last" ] || { last="$size"; active="$SECONDS"; }
    if [ -n "$DS_WATCHDOG_REASON" ]; then :
    elif [ "$max" -gt 0 ] && [ $((SECONDS - start)) -ge "$max" ]; then DS_WATCHDOG_REASON="max-runtime"
    elif [ "$idle" -gt 0 ] && [ $((SECONDS - active)) -ge "$idle" ]; then DS_WATCHDOG_REASON=idle
    fi
    [ -z "$DS_WATCHDOG_REASON" ] || { ds_kill_tree "$pid"; break; }
    if [ "${QUIET:-0}" -eq 0 ] && [ "${PROGRESS:-0}" -gt 0 ] && [ $((SECONDS - beat)) -ge "$PROGRESS" ]; then
      beat="$SECONDS"
      printf 'ds-worker: still running after %ss\n' "$((SECONDS - start))" >&2
    fi
    sleep 0.2 || true
  done
  wait "$pid" 2>/dev/null || rc=$?
  trap - INT TERM HUP
  case "$DS_WATCHDOG_REASON" in
    '') return "$rc" ;;
    interrupted) return 130 ;;
    *) return 124 ;;
  esac
}
