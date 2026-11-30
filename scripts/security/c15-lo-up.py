#!/usr/bin/env python3
"""Bring up the loopback interface (needed inside unshare --net without iproute2)."""
from __future__ import annotations

import fcntl
import socket
import struct
import sys

SIOCGIFFLAGS = 0x8913
SIOCSIFFLAGS = 0x8914
IFF_UP = 0x1


def main() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    ifr = struct.pack("16sH", b"lo", 0)
    flags = struct.unpack("16sH", fcntl.ioctl(sock.fileno(), SIOCGIFFLAGS, ifr))[1]
    fcntl.ioctl(sock.fileno(), SIOCSIFFLAGS, struct.pack("16sH", b"lo", flags | IFF_UP))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except OSError as err:
        print(f"c15-lo-up failed: {err}", file=sys.stderr)
        raise SystemExit(1)
