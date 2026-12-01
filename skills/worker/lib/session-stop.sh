#!/usr/bin/env bash
# A run the watchdog gave up can live on in the background service; ask it to interrupt that session.

ds_stop_session() {
  local session="$1" url reply active
  [ -n "$session" ] || { printf 'no_session'; return 0; }
  url="$(opencode service status 2>/dev/null | head -n 1)" || url=""
  case "$url" in
    http://*|https://*) ;;
    *) printf 'no_service'; return 0 ;;
  esac
  reply="$(opencode api session.interrupt --param "sessionID=$session" 2>/dev/null)" || { printf 'failed'; return 0; }
  active="$(opencode api session.active 2>/dev/null)" || { printf 'failed'; return 0; }
  case "$active" in
    *"\"$session\""*) printf 'still_running'; return 0 ;;
  esac
  case "$reply" in
    *'"interrupted":true'*) printf 'interrupted' ;;
    *) printf 'not_running' ;;
  esac
}
