# shellcheck shell=bash
# Shared by install.sh and relayctl.sh.
# The path variables are read by the scripts that source this file.
# shellcheck disable=SC2034

fail() {
  echo "Error: $*" >&2
  exit 1
}

root="${POCKETPC_DEPLOY_ROOT:-}"
service="pocketpc-relay.service"
service_user="pocketpc-relay"
app_dir="$root/opt/pocketpc-relay"
config_dir="$root/etc/pocketpc-relay"
env_file="$config_dir/relay.env"
unit_file="$root/etc/systemd/system/$service"
live_conf="$root/etc/nginx/conf.d/pocketpc-relay.conf"

require_target_system() {
  if [ -n "$root" ]; then
    [ -d "$root" ] || fail "POCKETPC_DEPLOY_ROOT is not a directory."
    return
  fi
  [ "$(uname -s)" = "Linux" ] || fail "This script only runs on the Linux relay host."
  [ "$(id -u)" -eq 0 ] || fail "Run as root (sudo)."
}

# Only the host list belongs in the environment file.
check_environment() {
  local line found=0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      '' | '#'*) ;;
      POCKETPC_RENDEZVOUS_HOSTS=?*) found=1 ;;
      *) fail "relay.env may only set POCKETPC_RENDEZVOUS_HOSTS." ;;
    esac
  done <"$env_file"
  [ "$found" -eq 1 ] || fail "Provision POCKETPC_RENDEZVOUS_HOSTS in relay.env first."
}

# Exact addresses only: no ranges, no "all".
check_allowlists() {
  local list line
  local entry='^allow ([0-9]{1,3}(\.[0-9]{1,3}){3}|[0-9a-fA-F]*:[0-9a-fA-F:]+);$'
  for list in senders recipients; do
    [ -f "$config_dir/$list.allow" ] || fail "Missing $list.allow."
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        '' | '#'*) ;;
        *)
          [[ "$line" =~ $entry ]] || fail "$list.allow accepts only lines of the form: allow <address>;"
          ;;
      esac
    done <"$config_dir/$list.allow"
  done
}

# Put the rendered proxy config live; restore the previous state if nginx rejects it.
publish_proxy() {
  local backup="$config_dir/nginx.conf.before"
  rm -f "$backup"
  if [ -e "$live_conf" ]; then cp "$live_conf" "$backup"; fi
  cp "$config_dir/nginx.conf" "$live_conf"
  if ! nginx -t; then
    if [ -e "$backup" ]; then mv "$backup" "$live_conf"; else rm -f "$live_conf"; fi
    fail "nginx rejected the configuration; the previous proxy state was restored."
  fi
  rm -f "$backup"
  systemctl reload nginx
}
