#!/usr/bin/env bash
# Inner half of c15-netns-enter.sh — runs already inside the namespace.
# Args: WORK ROOT PCAP TDERR HOLDER_LOG RESOLV_DIR -- <command...>
# WORK is the session work dir (paths below are absolute); accepted for API
# symmetry with enter.sh and not referenced directly here.
set -euo pipefail

[[ -n "${1:-}" ]] || {
  echo "usage: c15-netns-inner.sh WORK ROOT PCAP TDERR HOLDER_LOG RESOLV_DIR -- <command...>" >&2
  exit 2
}
ROOT="${2:?}"
PCAP="${3:?}"
TDERR="${4:?}"
HOLDER_LOG="${5:?}"
RESOLV_DIR="${6:?}"
shift 6
if [[ "${1:-}" == "--" ]]; then shift; fi
if [[ "$#" -lt 1 ]]; then
  echo "usage: c15-netns-inner.sh WORK ROOT PCAP TDERR HOLDER_LOG RESOLV_DIR -- <command...>" >&2
  exit 2
fi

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

# Inline trap body so ShellCheck does not flag an "unused" cleanup function.
trap 'kill -INT "$TD_PID" 2>/dev/null || true; wait "$TD_PID" 2>/dev/null || true; kill "$HOLDER_PID" 2>/dev/null || true; wait "$HOLDER_PID" 2>/dev/null || true' EXIT

export CLAWQL_C15_PCAP_PATH="$PCAP"
export CLAWQL_C15_TCPDUMP_ERR="$TDERR"
export CLAWQL_C15_TCPDUMP_PID="$TD_PID"
"$@"
STATUS=$?
exit "$STATUS"
