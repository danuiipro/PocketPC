#!/usr/bin/env bash
# Stop the public entry point, or return to the previous relay code.
#
#   sudo bash deploy/relay/relayctl.sh stop
#   sudo bash deploy/relay/relayctl.sh rollback
set -euo pipefail
export LC_ALL=C

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "$here/common.sh"

[ "$#" -eq 1 ] || fail "Use: relayctl.sh stop|rollback"
case "$1" in
  stop)
    require_target_system
    # Close the entry point first. Stopping the relay discards every offer,
    # ticket and receipt, which live only in memory.
    rm -f "$live_conf"
    problems=0
    systemctl disable --now "$service" || problems=1
    { nginx -t && systemctl reload nginx; } || problems=1
    [ "$problems" -eq 0 ] ||
      fail "Stop is incomplete. Check 'systemctl status $service nginx'; 'systemctl stop nginx' closes the proxy."
    echo "Relay stopped and proxy entry removed. Provisioned keys and allowlists were kept."
    ;;
  rollback)
    require_target_system
    [ -d "$app_dir/previous" ] || fail "There is no previous release."
    rm -rf "${app_dir:?}/staging"
    mv "$app_dir/current" "$app_dir/staging"
    mv "$app_dir/previous" "$app_dir/current"
    mv "$app_dir/staging" "$app_dir/previous"
    systemctl try-restart "$service"
    echo "Previous relay code is now current. The unit and proxy files were not changed."
    ;;
  *) fail "Use: relayctl.sh stop|rollback" ;;
esac
