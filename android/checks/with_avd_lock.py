#!/usr/bin/env python3
"""Run a command while holding an exclusive advisory lock on an AVD file."""

import fcntl
import os
import subprocess
import sys


def main():
    if len(sys.argv) < 3:
        print(
            "usage: with_avd_lock.py LOCK_FILE COMMAND [ARG ...]",
            file=sys.stderr,
        )
        return 2
    lock_path = sys.argv[1]
    command = sys.argv[2:]
    os.makedirs(os.path.dirname(lock_path), exist_ok=True)
    descriptor = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o644)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print(f"waiting for AVD lock {lock_path}", file=sys.stderr, flush=True)
        fcntl.flock(descriptor, fcntl.LOCK_EX)
    os.ftruncate(descriptor, 0)
    os.write(
        descriptor,
        f"pid={os.getpid()} command={' '.join(command)}\n".encode(),
    )
    process = subprocess.Popen(command, close_fds=True)
    try:
        return process.wait()
    except BaseException:
        process.terminate()
        process.wait()
        raise
    finally:
        os.close(descriptor)


if __name__ == "__main__":
    raise SystemExit(main())
