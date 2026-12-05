# OpenCode v2 CLI adapter: what ds-worker, ds-doctor and install.sh need to know
# about its command line. tests/test_opencode_v2_contract.sh checks it against
# the real binary.

# OpenCode commands that answer at once, or have hung.
oc() { perl -e 'alarm shift; exec @ARGV' 30 opencode "$@" </dev/null; }

# Prints `ok` when an agent may be used in a directory, else what is wrong.
# OpenCode can replace an unusable agent with the unrestricted default one, and a
# project can redefine an agent, so this reads the permissions in effect there:
# after the last deny-everything rule, only the role's own tools may be allowed.
oc_check_agent() {   # $1 = agent, $2 = directory, $3 = write | read-only
  local list server answer=""
  list="$(mktemp "${TMPDIR:-/tmp}/oc-agents.XXXXXX")"
  # Ask a private server first, like the one that will do the run. It starts cold,
  # and one that is still loading answers with a part of the list: on a busy
  # computer our agents were missing every time (2026-12-05). Then the background
  # service, which is warm but may be down, and which can be a second behind. A
  # file, not a pipe, because the CLI can exit before a pipe is drained.
  for server in --standalone "" --standalone ""; do
    (cd "$2" && oc debug agents ${server:+"$server"}) >"$list" 2>/dev/null \
      && jq -e --arg agent "$1" 'any(.[]; .name == $agent)' "$list" >/dev/null 2>&1 && break
    : >"$list"
  done
  answer="$(jq -r --arg agent "$1" --arg access "$3" '
    (["read", "glob", "grep", "list", "lsp"] + (if $access == "write" then ["edit", "shell"] else [] end)) as $tools
    | map(select(.name == $agent))
    | if length > 1 then "is defined more than once" else .[0] end
    | if type != "object" then .
      elif .mode == "subagent" then "is mode=subagent, which `opencode run` cannot use (run install.sh)"
      else (.permissions | map(.action == "*" and .resource == "*" and .effect == "deny") | rindex(true)) as $deny
        | if .mode != null and $deny != null and ([.permissions[$deny + 1:][] | select(.effect != "deny") | .action] - $tools) == []
          then "ok" else "has more permissions here than its role allows (run install.sh, or look for an agent of the same name in this project)" end
      end' "$list" 2>/dev/null)" || answer=""
  rm -f "$list"
  printf '%s' "${answer:-is not listed by \`opencode debug agents\` (run install.sh; in a sandbox or on a busy computer that command can fail)}"
}

# v2 `run` has no --dir: the agent works in the process's cwd. stdin is
# /dev/null because `run` reads an open pipe to its end before it starts.
# Meant as the command of ds_run_with_watchdog, which runs it in a subshell.
oc_in_dir() {   # $1 = directory, rest = command
  cd "$1" || exit 1
  shift
  exec "$@" </dev/null
}

# A run we gave up can live on in OpenCode's background service (seen
# 2026-11-30); ask the service to interrupt that session and say what it did.
oc_stop_session() {   # $1 = session id, may be empty
  local reply active
  [ -n "$1" ] || { printf 'no_session'; return 0; }
  case "$(oc service status 2>/dev/null | head -n 1)" in
    http*) ;;
    *) printf 'no_service'; return 0 ;;
  esac
  reply="$(oc api session.interrupt --param "sessionID=$1" 2>/dev/null)" \
    && active="$(oc api session.active 2>/dev/null)" || { printf 'failed'; return 0; }
  case "$active" in *"\"$1\""*) printf 'still_running'; return 0 ;; esac
  if jq -e '.interrupted == true' <<<"$reply" >/dev/null 2>&1; then printf 'interrupted'; else printf 'not_running'; fi
}
