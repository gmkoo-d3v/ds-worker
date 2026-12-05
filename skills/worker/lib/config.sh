# ds-worker settings: the one place that knows the keys, their defaults and how
# the config file is read. Precedence: environment > config file > default.
# The file is parsed, never sourced: a settings file must not run commands.
DS_CONFIG="${DS_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/ds-worker/config}"
DS_KEYS="DS_MODEL DS_MODEL_CRITIC DS_MODEL_ENDPOINT DS_MODEL_API_KEY_ENV DS_IDLE_TIMEOUT DS_MAX_RUNTIME DS_STATE_DIR"

ds_default() {   # $1 = key
  case "$1" in
    DS_IDLE_TIMEOUT) printf 1200 ;;
    DS_MAX_RUNTIME)  printf 3600 ;;
    DS_STATE_DIR)    printf '%s/ds-worker' "${XDG_STATE_HOME:-$HOME/.local/state}" ;;
  esac
}

# The last non-empty `KEY = value` line, without quotes or a trailing ` # comment`.
ds_file_value() {   # $1 = key
  [ -f "$DS_CONFIG" ] || return 0
  sed -n "s/^[[:space:]]*$1[[:space:]]*=//p" "$DS_CONFIG" | sed -E \
    -e 's/[[:space:]]#.*$//' -e 's/^[[:space:]]+//' -e 's/[[:space:]]+$//' \
    -e 's/^"(.*)"$/\1/' -e "s/^'(.*)'\$/\\1/" -e '/^$/d' | tail -n 1
}

# Sets VALUE and SOURCE (environment | config file | default) for one key.
ds_setting() {
  SOURCE=environment; VALUE="${!1:-}"
  [ -n "$VALUE" ] || { SOURCE="config file"; VALUE="$(ds_file_value "$1")"; }
  [ -n "$VALUE" ] || { SOURCE=default; VALUE="$(ds_default "$1")"; }
  [ "$1" != DS_STATE_DIR ] || VALUE="${VALUE/#\~/$HOME}"
}

ds_load_config() {
  local key
  for key in $DS_KEYS; do ds_setting "$key"; printf -v "$key" '%s' "$VALUE"; done
}
