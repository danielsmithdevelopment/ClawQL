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
PCAP="$WORK/c15-egress.pcap"
TDERR="$WORK/tcpdump.err"
HOLDER_LOG="$WORK/tun-holder.log"
RESOLV_DIR="$WORK/resolv"

mkdir -p "$WORK" "$RESOLV_DIR"
# Point DNS at a non-local address so queries leave via the TUN default route
# (and appear in tcpdump). Do not use the TUN's own address as nameserver.
echo "nameserver 10.255.255.254" >"$RESOLV_DIR/resolv.conf"

exec unshare --user --map-root-user --mount --net bash -c '
set -euo pipefail
WORK="$1"; ROOT="$2"; PCAP="$3"; TDERR="$4"; HOLDER_LOG="$5"; RESOLV_DIR="$6"
shift 6

ip link set lo up
ip tuntap add mode tun name c15tun
ip link set c15tun up
ip addr add 10.255.255.1/24 dev c15tun
ip route add default dev c15tun

mount --bind "$RESOLV_DIR/resolv.conf" /etc/resolv.conf

python3 "$ROOT/scripts/security/c15-tun-holder.py" c15tun "$HOLDER_LOG" &
HOLDER_PID=$!

# Capture every SYN or UDP leaving via the TUN (packet layer — not Node hooks).
rm -f "$PCAP"
tcpdump -Z root -i c15tun -n -U -w "$PCAP" \
  "(tcp[tcpflags] & (tcp-syn) != 0) or udp" \
  >"$TDERR" 2>&1 &
TD_PID=$!
sleep 0.3

cleanup() {
  kill -INT "$TD_PID" 2>/dev/null || true
  wait "$TD_PID" 2>/dev/null || true
  kill "$HOLDER_PID" 2>/dev/null || true
  wait "$HOLDER_PID" 2>/dev/null || true
}
trap cleanup EXIT

export CLAWQL_C15_PCAP_PATH="$PCAP"
export CLAWQL_C15_TCPDUMP_ERR="$TDERR"
"$@"
STATUS=$?
exit "$STATUS"
' _ "$WORK" "$ROOT" "$PCAP" "$TDERR" "$HOLDER_LOG" "$RESOLV_DIR" "$@"
