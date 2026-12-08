#!/usr/bin/env bash
# One OpenCode run: which agent, which arguments, what counts as a result, and
# what is refused before anything starts.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stub_opencode
export HOME="$TMP/home"; mkdir -p "$HOME"
arg() { grep -qxF -- "$1" "$TMP/argv"; }

# role, agent, complete report, the same without its last part
while IFS='|' read -r role agent report partial; do
  export STUB_TEXT="${!report}"; ds "$role" --json --dir "$TMP/work" x
  check "$role: a complete report, from $agent" eval '[ "$RC" -eq 0 ] && [ "$(field .outcome)" = CLEAN_RESULT ] && arg "$agent"'
  export STUB_TEXT="$partial"; ds "$role" --dir "$TMP/work" x
  check "$role: an incomplete report is exit 4, and still printed" [ "$RC" -eq 4 -a "$OUT" = "$partial" ]
done <<'ROLES'
explorer|ds-explorer|EXPLORER_REPORT|### SUMMARY
reviewer|ds-reviewer|REVIEWER_REPORT|### VERDICT
worker|ds-worker|WORKER_REPORT|### STATUS
ROLES
export STUB_TEXT="$EXPLORER_REPORT" STUB_RUN='echo "{\"type\":\"text\",\"part\":{\"text\":\"I will look.\"}}"'
ds explorer x; check "a report after another message still counts" [ "$RC" -eq 0 ]; export STUB_RUN=""
export STUB_TEXT=$'Read it.\nVERDICT: PASS'; ds critic --json x
check "critic: a VERDICT line counts; no DS_MODEL_CRITIC means no --model" \
  eval '[ "$RC" -eq 0 ] && [ "$(field .model)" = null ] && arg doc-critic && ! arg --model'
DS_MODEL_CRITIC=other/model ds critic x; check "critic: DS_MODEL_CRITIC is passed" arg other/model
export STUB_TEXT="The VERDICT: PASS comes later"; ds critic x; check "critic: VERDICT in a sentence does not count" [ "$RC" -eq 4 ]

export STUB_TEXT="$EXPLORER_REPORT"; echo hi >"$TMP/note.txt"
cd "$TMP" && ds explorer --dir work --variant high --session ses_9 --file note.txt x
check "it works in --dir, with a private server" eval '[ "$(cat "$TMP/cwd")" = "$TMP/work" ] && arg --standalone && ! arg --dir'
check "variant, session and file are passed on" eval 'arg local/model#high && arg ses_9 && arg "$TMP/note.txt"'

check "the instruction reaches the model" grep -q "find the bug" <<<"$(ds explorer "find the bug"; cat "$TMP/argv")"
check "logs are private" [ "$(ls -ld "$TMP/state/runs" | cut -c1-10)" = drwx------ ]
ds explorer x; check "a summary goes to stderr" grep -q 'role=explorer outcome=CLEAN_RESULT' "$TMP/stderr"
ds explorer --quiet x; check "--quiet says nothing else" [ -z "$ERR_OUT" ]
cd "$TMP" || exit 1; CDPATH=. OPENCODE_CONFIG_CONTENT='{}' STUB_RUN='printf %s "${OPENCODE_CONFIG_CONTENT-unset}" >"$TMP/env"' ds explorer --dir work x
check "settings the agent check cannot see are dropped, CDPATH does no harm" [ "$RC" -eq 0 -a "$(cat "$TMP/env")" = unset ]
STUB_COLD="$TMP/cold" ds explorer x; check "a cold start of OpenCode is tried again" [ "$RC" -eq 0 -a -e "$TMP/cold" ]

ds explorer --raw --continue --progress-interval 5 x
check "--raw, --continue and --progress-interval work" eval '[ "$RC" -eq 0 ] && arg --continue && jq -e .part.text <<<"$OUT" >/dev/null'
for opt in --no-serve --recover-readonly --no-recover-readonly --timeout; do
  want="ds-worker: unknown option '$opt'"
  ds explorer "$opt" x; check "$opt is refused as unknown" eval '[ "$RC" -eq 2 ] && grep -qxF -- "$want" "$TMP/stderr"'
done
want="ds-worker: unknown option '--timeout'"
ds explorer --timeout; check "--timeout without a value is refused as unknown, not as needing a value" eval '[ "$RC" -eq 2 ] && grep -qxF -- "$want" "$TMP/stderr"'
ds explorer --json x; check "the summary is not mixed into --raw" [ -z "$(ds explorer --raw x; grep outcome= "$TMP/stderr")" ]
check "the status field of earlier versions is there" [ "$(field .status)" = completed ]

export STUB_TEXT="" STUB_RUN='echo run >>"$TMP/runs"; echo "{\"type\":\"error\",\"error\":{\"message\":\"boom\"}}"; exit 7'
ds worker --json --dir "$TMP/work" x
check "a failed run is exit 1 with its error, tried once" \
  [ "$RC" -eq 1 -a "$(field '.outcome + .errors[0]')" = FAILEDboom -a "$(wc -l <"$TMP/runs")" -eq 1 ]
ds worker --quiet --dir "$TMP/work" x; check "and its error is shown" grep -qx boom "$TMP/stderr"

export STUB_TEXT="$EXPLORER_REPORT" STUB_RUN='echo "{\"type\":\"error\",\"error\":{\"message\":\"boom\"}}"'
ds explorer --json x
check "an explorer with every heading and an error event is exit 4" [ "$RC" -eq 4 -a "$(field '.outcome + .errors[0]')" = FINAL_ARTIFACT_MISSINGboom ]
export STUB_TEXT=$'### SUMMARY_PLACEHOLDER\n### FINDINGS\n### SEARCH COVERAGE\n### GAPS' STUB_RUN=""
ds explorer x; check "a heading that is only the start of a line does not count" [ "$RC" -eq 4 ]
export STUB_TEXT=$'  ### SUMMARY  \n### FINDINGS\n### SEARCH COVERAGE\n### GAPS'
ds explorer x; check "a heading with blanks around it still counts" [ "$RC" -eq 0 ]
export STUB_TEXT=$'### STATUS\n'
ds worker --json --dir "$TMP/work" --verify 'exit 3' x
check "an incomplete worker report and a failing --verify is exit 5" [ "$RC" -eq 5 -a "$(field .outcome)" = VERIFY_FAILED ]
export STUB_TEXT="$EXPLORER_REPORT" STUB_RUN='echo "Falling back to default agent" >&2'
ds explorer --json x; check "the unrestricted agent is exit 3" [ "$RC" -eq 3 -a "$(field .outcome)" = UNRESTRICTED_AGENT ]

export STUB_TEXT="$EXPLORER_REPORT" STUB_RUN='jq -nc "{type: \"text\", part: {text: (\"x\" * 200000)}}"'
"$SKILL/bin/ds-worker" explorer --json --quiet x | (sleep 1; cat) >"$TMP/long"
check "a long report arrives whole through a slow pipe" \
  jq -e --arg end "$EXPLORER_REPORT" '.text == "x" * 200000 + "\n" + $end' "$TMP/long"
"$SKILL/bin/ds-worker" explorer --quiet x 2>"$TMP/stderr" | head -c 5 >/dev/null
check "a reader that stops early causes no error text" [ ! -s "$TMP/stderr" ]
export STUB_RUN=""; ln -s work "$TMP/link"; cd "$TMP" && ds explorer --dir link x
check "a linked --dir keeps its name" [ "$(cat "$TMP/cwd")" = "$TMP/link" ]
printf 'a\0b\n' | "$SKILL/bin/ds-worker" explorer --quiet - >/dev/null 2>&1; rc=$?
check "a NUL on stdin is dropped, the rest of the prompt arrives" eval '[ "$rc" -eq 0 ] && grep -qx ab "$TMP/argv"'
export STUB_RUN=""
refused() { local what="$1"; shift; rm -f "$TMP/argv"; ds "$@"; check "refused: $what" [ "$RC" -eq 2 -a ! -e "$TMP/argv" ]; }
refused "an unknown role" nobody x
refused "no prompt" explorer
refused "an unknown option" explorer --nope x
refused "an option without its value" explorer x --model
refused "a time limit that is no number" explorer --max-runtime soon x
refused "an idle limit that is no number" explorer --idle-timeout soon x
refused "a time limit of zero" explorer --max-runtime 0 x
refused "a missing folder" explorer --dir "$TMP/none" x
STUB_AGENTS_EXIT=9 refused "an agent list from a failing command" explorer x
rm -f "$TMP/loading"; STUB_LOADING="$TMP/loading" STUB_TEXT="$EXPLORER_REPORT" ds explorer x   # seen 2026-12-05 on a busy computer
check "a run starts although the first agent list is not complete yet" [ "$RC" -eq 0 -a -e "$TMP/loading" ]
rm -f "$TMP/opencode.calls"; STUB_AGENTS_EXIT=9 ds explorer x
check "the agent check asks a private server only, four times" eval \
  '[ "$(grep -c "^debug agents" "$TMP/opencode.calls")" -eq 4 ] && [ "$(grep -c "^debug agents --standalone$" "$TMP/opencode.calls")" -eq 4 ]'
refused "a missing file" explorer --file "$TMP/none" x
refused "--verify for a reader" explorer --verify true x
refused "a writer in the home folder" worker --dir "$HOME" x
DS_MODEL="" refused "no model" explorer x
agents() { jq "$1" "$TMP/agents.json"; }
STUB_AGENTS=""   refused "an empty agent list" explorer x
STUB_AGENTS="[]" refused "no agents" explorer x
STUB_AGENTS="$(agents 'map(select(.name != "ds-explorer"))')" refused "a missing agent" explorer x
STUB_AGENTS="$(agents '. + .')" refused "an agent defined twice" explorer x
STUB_AGENTS="$(agents 'map(.mode = "subagent")')" refused "a subagent" explorer x
STUB_AGENTS="$(agents 'map(.permissions += [{action: "edit", resource: "src/*", effect: "allow"}])')" \
  refused "a reader that may edit one folder" explorer x
# A folder inside DS_STATE_DIR (for example a worker run's work_dir) holds worker-made files: OpenCode is not run there.
mkdir -p "$DS_STATE_DIR/runs/20990101-000000-1-worker/work/.opencode/plugin"
for role in explorer reviewer critic; do
  rm -f "$TMP/opencode.calls"
  refused "$role with --dir inside DS_STATE_DIR" "$role" --dir "$DS_STATE_DIR/runs/20990101-000000-1-worker/work" x
  check "$role: and OpenCode is not started at all" [ ! -e "$TMP/opencode.calls" ]
done
check "and says why" grep -q "is inside DS_STATE_DIR" "$TMP/stderr"
finish
