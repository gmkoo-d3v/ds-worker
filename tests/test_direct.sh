#!/usr/bin/env bash
# direct: one chat request to a stub endpoint, no OpenCode and no network.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
cat >"$TMP/bin/curl" <<'STUB'
#!/usr/bin/env bash
cat >"$TMP/curl.stdin"
[ -z "${STUB_DOWN:-}" ] || { echo "curl: (7) refused" >&2; printf 000; exit 7; }
printf '%s\n' "$@" >"$TMP/curl.args"
out=""; data=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    @*) data="${1#@}" ;;
  esac
  shift
done
cp "$data" "$TMP/request"
printf '%s' "${STUB_BODY:-}" >"$out"
printf '%s' "${STUB_HTTP:-200}"
STUB
chmod +x "$TMP/bin/curl"
export DS_MODEL_ENDPOINT=http://stub/v1 STUB_BODY='{"choices":[{"message":{"content":"hello"},"finish_reason":"stop"}]}' STUB_HTTP=200
ds direct "say hi"
check "a normal reply is printed and the exit is 0" [ "$OUT" = hello -a "$RC" -eq 0 ]
check "the request holds the instruction" grep -q 'say hi' "$TMP/request"
check "curl restricts protocols and passes URL via --url" \
  eval 'grep -qx -- "--proto" "$TMP/curl.args" && grep -qx -- "=http,https" "$TMP/curl.args" && grep -qx -- "--proto-redir" "$TMP/curl.args" && grep -qx -- "--url" "$TMP/curl.args"'
DS_MODEL_ENDPOINT="http://127.0.0.1:8080/v1?k=secret_tok#frag" "$SKILL/bin/ds-worker" direct "hi" >/dev/null 2>"$TMP/d.err"
check "direct preserves query, strips fragment, and hides raw endpoint on stderr" \
  eval '[ "$(tail -n1 "$TMP/curl.args")" = "http://127.0.0.1:8080/v1/chat/completions?k=secret_tok" ] && grep -q "endpoint=http (loopback, port 8080)" "$TMP/d.err" && ! grep -qF "secret_tok" "$TMP/d.err"'
for bad_ep in "file:///etc/passwd" "localhost:8000/v1" "http://localhost:0/v1" "--option"; do
  DS_MODEL_ENDPOINT="$bad_ep" ds direct "hi"
  check "invalid endpoint $bad_ep is refused with exit 2" eval '[ "$RC" -eq 2 ] && ! grep -qF "$bad_ep" "$TMP/stderr"'
done
mkdir "$TMP/t"; TMPDIR="$TMP/t" ds direct "hi"; check "no copy of the request stays in the temp folder" [ -z "$(ls "$TMP/t")" ]
check "OpenCode was never run" [ ! -e "$TMP/opencode.calls" ]
check "the request model is model" [ "$(jq -r .model "$TMP/request")" = model ]
check "the URL is the chat completions path" [ "$(tail -n1 "$TMP/curl.args")" = http://stub/v1/chat/completions ]
printf 'attached body\n' >"$TMP/note.txt"
ds direct --file "$TMP/note.txt" "read it"
check "the request contains the attached file" grep -q 'attached body' "$TMP/request"
unset DS_MODEL_ENDPOINT
mkdir -p "$XDG_CONFIG_HOME/opencode"
printf '{\n  // local\n  "provider": {"local": {"options": {"baseURL": "http://127.0.0.1:9/v1"}}},\n}\n' >"$XDG_CONFIG_HOME/opencode/opencode.jsonc"
ds direct "hi"
check "the baseURL comes from opencode.jsonc" [ "$(tail -n1 "$TMP/curl.args")" = http://127.0.0.1:9/v1/chat/completions ]
printf '{"providers": {"local": {"settings": {"baseURL": "http://127.0.0.1:8/v1"}}}}' >"$XDG_CONFIG_HOME/opencode/opencode.jsonc"
ds direct "hi"
check "also from the v2 form of that file" [ "$(tail -n1 "$TMP/curl.args")" = http://127.0.0.1:8/v1/chat/completions ]
# What OpenCode itself reads: every source in order, the last one that sets the provider's baseURL wins.
export STUB_CONFIG='[{"type": "document", "path": "/g/opencode.jsonc", "info": {"providers": {"local": {"settings": {"baseURL": "http://127.0.0.1:7/v1"}}}}},
  {"type": "directory", "path": "/g"},
  {"type": "document", "path": "/p/opencode.json", "info": {"provider": {"local": {"options": {"baseURL": "{env:LLM_URL}"}}}}},
  {"type": "document", "path": "/p/.opencode/opencode.json", "info": {"providers": {"other": {"settings": {"baseURL": "http://127.0.0.1:6/v1"}}}}}]'
rm -f "$TMP/opencode.calls" "$TMP/config.cwd"; LLM_URL=http://127.0.0.1:8888/v1 ds direct "hi"
check "the baseURL comes from opencode debug config: its last source, {env:...} expanded" \
  [ "$RC" -eq 0 -a "$(tail -n1 "$TMP/curl.args")" = http://127.0.0.1:8888/v1/chat/completions ]
check "asked in the folder of the call, of a private server" \
  eval '[ "$(cat "$TMP/config.cwd")" = "$TMP" ] && grep -qx "debug config --standalone" "$TMP/opencode.calls"'
unset STUB_CONFIG
export DS_MODEL_ENDPOINT=http://stub/v1 DS_MODEL_API_KEY_ENV=MY_KEY MY_KEY=sekret
ds direct "hi"
check "the key is in curl.stdin" grep -q sekret "$TMP/curl.stdin"
check "the key is not in curl.args" [ "$(grep -c sekret "$TMP/curl.args")" -eq 0 ]
MY_KEY='a"b\c' ds direct "hi"; check "quotes in the key are escaped for curl" grep -qF 'Bearer a\"b\\c"' "$TMP/curl.stdin"
DS_MODEL_API_KEY_ENV='a[$(touch "$TMP/pwned")]' ds direct "hi"
check "a command hidden in the key's name is refused, not run" [ "$RC" -eq 2 -a ! -e "$TMP/pwned" ]
unset MY_KEY; ds direct "hi"
check "an unset key is refused with exit 2" [ "$RC" -eq 2 ]
export MY_KEY="  "; ds direct "hi"
check "a blank key is refused with exit 2" [ "$RC" -eq 2 ]
unset DS_MODEL_API_KEY_ENV MY_KEY
STUB_HTTP=500 ds direct --json "hi"
check "HTTP 500 is JSON with exit 1" [ "$RC" -eq 1 -a "$(jq -e .exit <<<"$OUT")" = 1 ]
STUB_DOWN=1 ds direct --json "hi"
check "a server that cannot be reached: exit 1 and the reason" [ "$RC" -eq 1 -a "$(jq -r '.errors[0] | contains("refused")' <<<"$OUT")" = true ]
export STUB_BODY=""; ds direct --json "hi"
check "an empty body is JSON with exit 4" [ "$RC" -eq 4 -a "$(jq -e .exit <<<"$OUT")" = 4 ]
export STUB_BODY='not json'; ds direct --json "hi"
check "not json is JSON with exit 4" [ "$RC" -eq 4 -a "$(jq -e .exit <<<"$OUT")" = 4 ]
export STUB_BODY='[]'; ds direct --json "hi"
check "[] is JSON with exit 4" [ "$RC" -eq 4 -a "$(jq -e .exit <<<"$OUT")" = 4 ]
export STUB_BODY='{"choices":[{"message":{"content":"   "},"finish_reason":"stop"}]}'; ds direct --json "hi"
check "blank content is JSON with exit 4" [ "$RC" -eq 4 -a "$(jq -e .exit <<<"$OUT")" = 4 ]
export STUB_BODY='{"choices":[{"message":{"content":"partial"},"finish_reason":"length"}]}'; ds direct --json "hi"
check "finish_reason length: exit 4 and .text is partial" [ "$RC" -eq 4 -a "$(jq -e '.exit == 4 and .text == "partial"' <<<"$OUT")" = true ]
export STUB_BODY='{"choices":[{"message":{"content":"cut"},"finish_reason":"content_filter"}]}'; ds direct --json "hi"
check "finish_reason content_filter: exit 4 and .text is cut" [ "$RC" -eq 4 -a "$(jq -e '.exit == 4 and .text == "cut" and (.errors[0] | contains("content_filter"))' <<<"$OUT")" = true ]
export STUB_BODY='{"error":{"message":"bad"}}'; ds direct --json "hi"
check "a 200 with error: exit 4 and .errors[0] is bad" [ "$RC" -eq 4 -a "$(jq -e '.errors[0] == "bad"' <<<"$OUT")" = true ]
export STUB_BODY='{"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}' STUB_HTTP=200
printf 'a\0b' >"$TMP/nul.txt"; ds direct --file "$TMP/nul.txt" "hi"
check "a file with a NUL byte is refused with exit 2" [ "$RC" -eq 2 ]
head -c 2097152 /dev/zero | tr '\000' 'x' >"$TMP/big.txt"; ds direct --file "$TMP/big.txt" "hi"
check "a 2 MB text attachment works" [ "$RC" -eq 0 ]
printf '\n\n\n' >"$TMP/blank.txt"; ds direct --file "$TMP/blank.txt" "hi"
check "a file of blank lines works" [ "$RC" -eq 0 ]
ds direct --model nameless "hi"; check "a model without provider is refused" [ "$RC" -eq 2 ]
DS_MODEL_ENDPOINT="" ds direct --model other/m "hi"; check "no known address is refused" [ "$RC" -eq 2 ]
for o in --dir --session --variant --idle-timeout --continue --raw; do ds direct "$o" x "hi"; check "$o is refused with exit 2" [ "$RC" -eq 2 ]; done
mkdir -p "$DS_STATE_DIR/runs/x-worker/work"; rm -f "$TMP/opencode.calls"
cd "$DS_STATE_DIR/runs/x-worker/work" || exit 1; RC=9; DS_MODEL_ENDPOINT="" ds direct "hi"; cd "$TMP" || exit 1
check "direct from a folder inside DS_STATE_DIR is refused, and runs no opencode debug config there" \
  eval '[ "$RC" -eq 2 ] && grep -q "the current folder is inside DS_STATE_DIR" "$TMP/stderr" && [ ! -e "$TMP/opencode.calls" ]'
cd "$TMP" || exit 1
export DS_MODEL_ENDPOINT=http://stub/v1 STUB_BODY='{"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}' STUB_HTTP=200
head -c 4194305 /dev/zero | tr '\000' 'x' >"$TMP/too-big.txt"
ds direct --file "$TMP/too-big.txt" "hi"
check "a file over 4 MiB is refused with exit 2" [ "$RC" -eq 2 ]
head -c 3145728 /dev/zero | tr '\000' 'x' >"$TMP/three-mb-1.txt"
cp "$TMP/three-mb-1.txt" "$TMP/three-mb-2.txt"
cp "$TMP/three-mb-1.txt" "$TMP/three-mb-3.txt"
ds direct --file "$TMP/three-mb-1.txt" --file "$TMP/three-mb-2.txt" --file "$TMP/three-mb-3.txt" "hi"
check "attached files exceeding 8 MiB total are refused with exit 2" [ "$RC" -eq 2 ]
STUB_HTTP=500 STUB_BODY='{"error":{"message":""}}' ds direct --json "hi"
check "HTTP 500 with blank error message falls back past empty message" \
  eval '[ "$RC" -eq 1 ] && [ "$(jq -e '\''.errors[0] | startswith("HTTP 500: ") and (contains("message") or contains("error"))'\'' <<<"$OUT")" = true ]'
STUB_HTTP=200 STUB_BODY='{"error":{"message":""}}' ds direct --json "hi"
check "HTTP 200 with blank error message still reports non-empty error at exit 4" \
  eval '[ "$RC" -eq 4 ] && [ "$(jq -e "(.errors[0] | length) > 0" <<<"$OUT")" = true ]'
finish
