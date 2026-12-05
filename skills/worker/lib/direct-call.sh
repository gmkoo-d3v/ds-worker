# The direct role: one chat request to an OpenAI-compatible endpoint. Nothing
# here calls OpenCode, so it keeps working when that CLI changes.

# The provider's baseURL in opencode.jsonc, which allows comments and trailing
# commas; both are stripped outside string literals so "http://host" survives.
ds_provider_baseurl() {   # $1 = provider
  local cfg="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.jsonc"
  [ -f "$cfg" ] || return 0
  perl -0777 -pe '
    s{("(?:\\.|[^"\\])*")|//[^\n]*|/\*.*?\*/}{defined $1 ? $1 : ""}gse;
    s{("(?:\\.|[^"\\])*")|,(\s*[\]\}])}{defined $1 ? $1 : $2}gse;' "$cfg" \
    | jq -r --arg p "$1" '.providers[$p]?.settings?.baseURL? // .provider[$p]?.options?.baseURL? // empty' 2>/dev/null || true
}

# The endpoint's API key as a curl config line. It comes from the environment
# variable that DS_MODEL_API_KEY_ENV names and is fed to curl on stdin, so it
# reaches neither the config file nor the process list.
ds_auth_config() {
  local name="${DS_MODEL_API_KEY_ENV:-}" key
  [ -n "$name" ] || return 0
  case "$name" in *[!A-Za-z0-9_]*|[0-9]*) return 1 ;; esac
  key="$(printf '%s' "${!name:-}" | tr -d '[:space:]')"
  [ -n "$key" ] || return 1
  key="${key//\\/\\\\}"
  printf 'header = "Authorization: Bearer %s"\n' "${key//\"/\\\"}"
}

ds_direct_request() {   # stdin = the user message; $1 = model id
  jq -Rs --arg model "$1" '{model: $model, stream: false, messages: [
    {role: "system", content: "You are a read-only analyst working for a supervisor. You have no tools: you cannot open files, run commands or browse. Everything you may rely on is in the user message, including any attached files. Quote file paths and lines exactly as given. If the material does not establish something, say so explicitly instead of guessing."},
    {role: "user", content: .}]}'
}

ds_direct_post() {   # $1 = endpoint, $2 = request file, $3 = reply file; prints the HTTP status
  ds_auth_config | curl -q -gsS -K - -o "$3" -w '%{http_code}' -H 'Content-Type: application/json' \
    --data-binary @"$2" "${1%/}/chat/completions"
}

# The reply in the shape ds-worker builds from an OpenCode run; tolerates a body
# that is empty or not JSON.
ds_direct_parse() {   # $1 = reply file, $2 = HTTP status, $3 = curl's stderr
  jq -Rs --arg http "$2" --rawfile curl "$3" '
    . as $raw | ((fromjson? // {}) | if type == "object" then . else {} end) as $body
    | (($body.choices[0]? | objects) // {}) as $choice
    | (($choice.message | objects | .content | strings) // "" | sub("^\\s+"; "") | sub("\\s+$"; "")) as $text
    | {session: null, tools: [], tokens: $body.usage, text: $text,
       errors: (if ($http | startswith("2") | not)
                then ["HTTP \($http): " + (($body.error.message? // $body.detail? // ($raw + $curl)) | tostring | .[0:500])]
                elif $body.error? then ["\($body.error.message? // $body.error)"]
                elif $text == "" or ($choice.finish_reason | . == "length" or . == "content_filter")
                then ["no complete reply (finish_reason: \($choice.finish_reason? // "none"))"] else [] end)}' "$1"
}
