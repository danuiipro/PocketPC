#!/usr/bin/env bash
# Install or update the PocketPC relay on Ubuntu 24.04. Safe to run repeatedly.
# Without --start nothing new is enabled or exposed.
#
#   sudo bash deploy/relay/install.sh --domain <name> [--start]
#
# POCKETPC_DEPLOY_ROOT prefixes every system path; it exists for the tests,
# which also substitute the system commands.
set -euo pipefail
export LC_ALL=C
umask 022

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "$here/common.sh"
source_root="$(cd "$here/../.." && pwd)"

domain=""
start=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --domain) [ "$#" -ge 2 ] || fail "--domain needs a value."; domain="$2"; shift 2 ;;
    --start) start=1; shift ;;
    *) fail "Unknown argument: $1" ;;
  esac
done

label='[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
[[ "$domain" =~ ^($label\.)+[a-z][a-z0-9-]*$ ]] || fail "Pass --domain with a lowercase DNS name."
[ "$domain" != "relay.example.com" ] || fail "Replace the placeholder domain."
require_target_system

node_bin="$root/usr/bin/node"
[ -x "$node_bin" ] || fail "Node.js 24 or newer is required at /usr/bin/node."
node_version="$("$node_bin" --version)"
node_major="${node_version#v}"
node_major="${node_major%%.*}"
if ! [[ "$node_major" =~ ^[0-9]+$ ]] || [ "$node_major" -lt 24 ]; then
  fail "Node.js 24 or newer is required, found $node_version."
fi
command -v nginx >/dev/null || fail "Install nginx first (see README.md)."

# Exactly the modules rendezvous-server.ts imports; no npm dependencies.
files=(package.json rendezvous-server.ts rendezvous.ts relay-transfer.ts relay-devices.ts relay-network.ts relay-admission.ts network-policy.ts)
for name in "${files[@]}"; do
  [ -f "$source_root/$name" ] || fail "Missing source file: $name"
done

id -u "$service_user" >/dev/null 2>&1 ||
  useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$service_user"

mkdir -p "$app_dir" "$config_dir" "$(dirname "$unit_file")" "$(dirname "$live_conf")"
chmod 0755 "$app_dir" "$config_dir"

# Code: replace only when it differs, keeping one previous release.
changed=0
for name in "${files[@]}"; do
  cmp -s "$source_root/$name" "$app_dir/current/$name" || changed=1
done
if [ "$changed" -eq 1 ]; then
  rm -rf "${app_dir:?}/staging"
  mkdir "$app_dir/staging"
  for name in "${files[@]}"; do
    cp "$source_root/$name" "$app_dir/staging/$name"
    chmod 0644 "$app_dir/staging/$name"
  done
  chmod 0755 "$app_dir/staging"
  if [ -d "$app_dir/current" ]; then
    rm -rf "${app_dir:?}/previous"
    mv "$app_dir/current" "$app_dir/previous"
  fi
  mv "$app_dir/staging" "$app_dir/current"
fi

# Operator files are created once and never overwritten.
if [ ! -e "$env_file" ]; then
  (umask 077; printf '%s\n' \
    "# Host provisioning for the relay. Keep private. See README.md." \
    "# POCKETPC_RENDEZVOUS_HOSTS='[{\"id\":\"...\",\"secret\":\"...\"}]'" >"$env_file")
fi
chmod 0600 "$env_file"
for list in senders recipients; do
  [ -e "$config_dir/$list.allow" ] ||
    printf '%s\n' "# One exact address per line: allow <address>;  An empty list denies everyone." >"$config_dir/$list.allow"
  chmod 0644 "$config_dir/$list.allow"
done

cp "$here/pocketpc-relay.service" "$unit_file"
chmod 0644 "$unit_file"
sed "s/relay\.example\.com/$domain/g" "$here/nginx.conf.template" >"$config_dir/nginx.conf"
chmod 0644 "$config_dir/nginx.conf"
systemctl daemon-reload

if [ "$start" -eq 1 ]; then
  check_environment
  check_allowlists
  for name in fullchain.pem privkey.pem; do
    [ -f "$root/etc/letsencrypt/live/$domain/$name" ] || fail "Missing TLS file $name for $domain (see README.md)."
  done
  systemctl enable "$service"
  systemctl restart "$service"
  systemctl is-active --quiet "$service" || fail "The relay did not start; see: journalctl -u $service"
  publish_proxy
  echo "Relay started behind the TLS proxy for $domain."
else
  if [ "$changed" -eq 1 ]; then systemctl try-restart "$service"; fi
  if [ -e "$live_conf" ]; then check_allowlists; publish_proxy; fi
  echo "Installed. Nothing new was enabled; see README.md, then rerun with --start."
fi
