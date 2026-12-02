#!/usr/bin/env python3
"""Hold the C15 TUN fd so the kernel delivers egress packets to userspace / tcpdump."""
from __future__ import annotations

import fcntl
import os
import select
import struct
import sys
import time

TUNSETIFF = 0x400454CA
IFF_TUN = 0x0001
IFF_NO_PI = 0x1000


def main() -> int:
    name = (sys.argv[1] if len(sys.argv) > 1 else "c15tun").encode()
    log_path = sys.argv[2] if len(sys.argv) > 2 else ""
    fd = os.open("/dev/net/tun", os.O_RDWR)
    fcntl.ioctl(fd, TUNSETIFF, struct.pack("16sH", name, IFF_TUN | IFF_NO_PI))
    if log_path:
        open(log_path, "w").close()
    while True:
        r, _, _ = select.select([fd], [], [], 1.0)
        if not r:
            continue
        data = os.read(fd, 65535)
        if log_path:
            # One line per IP packet length (tcpdump is the authoritative capture).
            with open(log_path, "a", encoding="utf-8") as f:
                f.write(f"{len(data)}\n")
                f.flush()


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(0)
