#!/usr/bin/env bash
# Enter a user+mount+net namespace with:
#   - loopback up (operator / sink traffic)
#   - TUN c15tun as the only default route (leaving packets)
#   - private resolv.conf pointing at 10.255.255.254 (off-box via TUN)
#   - tcpdump capturing SYN/UDP on c15tun
#
# Dummy interfaces are unavailable in many CI images; TUN + default-route +
# tcpdump is the packet-layer equivalent of the Z1 review fix.
#
# Prefer unprivileged user namespaces. On hosts that block uid_map writes
# (Ubuntu 24.04 AppArmor on GitHub Actions), fall back to sudo unshare
# without --user so mount+net still isolate the capture.
#
# Usage: c15-netns-enter.sh <work-dir> -- <command...>
set -euo pipefail

WORK="${1:?work dir}"
shift
if [[ "${1:-}" == "--" ]]; then shift; fi
if [[ "$#" -lt 1 ]]; then
  echo "usage: $0 <work-dir> -- <command...>" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
INNER="$ROOT/scripts/security/c15-netns-inner.sh"
PCAP="$WORK/c15-egress.pcap"
TDERR="$WORK/tcpdump.err"
HOLDER_LOG="$WORK/tun-holder.log"
RESOLV_DIR="$WORK/resolv"

mkdir -p "$WORK" "$RESOLV_DIR"
# Point DNS at a non-local address so queries leave via the TUN default route
# (and appear in tcpdump). Do not use the TUN's own address as nameserver.
echo "nameserver 10.255.255.254" >"$RESOLV_DIR/resolv.conf"

chmod +x "$INNER" 2>/dev/null || true

# Probe unprivileged userns; AppArmor on ubuntu-latest often denies uid_map.
if unshare --user --map-root-user --mount --net true >/dev/null 2>&1; then
  exec unshare --user --map-root-user --mount --net \
    "$INNER" "$WORK" "$ROOT" "$PCAP" "$TDERR" "$HOLDER_LOG" "$RESOLV_DIR" -- "$@"
fi

if command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
  exec sudo -n unshare --mount --net \
    "$INNER" "$WORK" "$ROOT" "$PCAP" "$TDERR" "$HOLDER_LOG" "$RESOLV_DIR" -- "$@"
fi

echo "c15-netns-enter: unprivileged userns denied and passwordless sudo unavailable" >&2
echo "  (try: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0)" >&2
exit 1
