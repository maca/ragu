#!/usr/bin/env python3
"""Deterministic, model-free PocketPal UI smoke for an Android emulator.

It only drives the stock Navigation/Onboarding/Models flow through
uiautomator, so it needs no model, network or account. Remote id is the
emulator serial (for example emulator-5554).
"""

import argparse
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path


class SmokeFailure(RuntimeError):
    pass


class Device:
    def __init__(self, serial, artifacts=None):
        self.serial = serial
        self.artifacts = Path(artifacts) if artifacts else None
        self.adb = ["adb", "-s", serial]

    def run(self, *args, check=True, timeout=120):
        command = self.adb + list(args)
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        if check and result.returncode != 0:
            raise SmokeFailure(
                f"{' '.join(command)} failed ({result.returncode}): "
                f"{result.stderr.strip() or result.stdout.strip()}"
            )
        return result

    def shell(self, *args, check=True, timeout=120):
        return self.run("shell", *args, check=check, timeout=timeout)

    def dump(self):
        self.shell("uiautomator", "dump", "/sdcard/ragu-ui.xml", check=False)
        result = self.run("exec-out", "cat", "/sdcard/ragu-ui.xml", check=False)
        if result.returncode != 0 or not result.stdout.strip():
            return None, []
        try:
            root = ET.fromstring(result.stdout)
        except ET.ParseError:
            return None, []
        return result.stdout, root

    def capture(self, prefix):
        if not self.artifacts:
            return
        self.artifacts.mkdir(parents=True, exist_ok=True)
        (self.artifacts / f"{prefix}-ui.xml").write_text(
            self.dump()[0] or "", encoding="utf-8"
        )
        screenshot = subprocess.run(
            self.adb + ["exec-out", "screencap", "-p"],
            capture_output=True,
            timeout=60,
        )
        if screenshot.returncode == 0 and screenshot.stdout:
            (self.artifacts / f"{prefix}-screen.png").write_bytes(screenshot.stdout)


def nodes(root):
    if root is None:
        return []
    result = []
    parents = {}
    for parent in root.iter():
        for child in parent:
            parents[child] = parent
    for node in root.iter("node"):
        label = node.get("text", "") or node.get("content-desc", "")
        result.append((label, node, parents))
    return result


def matches(label, wanted):
    return label == wanted or wanted in label


def find_node(root, wanted):
    for label, node, parents in nodes(root):
        if matches(label, wanted):
            return node, parents
    return None, None


def has_text(root, wanted):
    return find_node(root, wanted)[0] is not None


def center(bounds):
    start, end = bounds.strip("[]").split("][")
    left, top = (int(part) for part in start.split(","))
    right, bottom = (int(part) for part in end.split(","))
    return (left + right) // 2, (top + bottom) // 2


def clickable_bounds(node, parents):
    current = node
    while current is not None:
        if current.get("clickable") == "true":
            return current.get("bounds")
        current = parents.get(current)
    return node.get("bounds")


def tap(device, wanted, timeout=60):
    deadline = time.time() + timeout
    root = None
    while time.time() < deadline:
        _, root = device.dump()
        node, parents = find_node(root, wanted)
        if node is not None:
            bounds = clickable_bounds(node, parents)
            x, y = center(bounds)
            device.shell("input", "tap", str(x), str(y))
            return
        time.sleep(2)
    device.capture("tap-failed")
    labels = sorted({label for label, _, _ in nodes(root) if label})[:30]
    raise SmokeFailure(
        f"timed out waiting to tap {wanted!r}; visible labels: {labels}"
    )


def wait_for(device, wanted, timeout=120):
    deadline = time.time() + timeout
    while time.time() < deadline:
        _, root = device.dump()
        if has_text(root, wanted):
            return root
        time.sleep(2)
    device.capture(f"wait-{wanted.split()[0].lower()}")
    labels = sorted({label for label, _, _ in nodes(root) if label})[:30]
    raise SmokeFailure(
        f"timed out waiting for {wanted!r}; visible labels: {labels}"
    )


def wait_for_any(device, wanted_list, timeout=150):
    deadline = time.time() + timeout
    while time.time() < deadline:
        _, root = device.dump()
        for wanted in wanted_list:
            if has_text(root, wanted):
                return wanted, root
        time.sleep(2)
    device.capture("launch")
    labels = sorted({label for label, _, _ in nodes(root) if label})[:30]
    raise SmokeFailure(
        f"timed out waiting for any of {wanted_list!r}; visible labels: {labels}"
    )


def run(device):
    print("ui-smoke: launching com.pocketpalai/com.pocketpal.MainActivity")
    device.shell("am", "force-stop", "com.pocketpalai", check=False)
    device.shell("input", "keyevent", "82", check=False)
    device.shell(
        "am", "start", "-W", "-n",
        "com.pocketpalai/com.pocketpal.MainActivity",
        check=False,
    )

    first, root = wait_for_any(
        device,
        ["Welcome to PocketPal", "No Models Available", "Download Model"],
        timeout=180,
    )
    if first == "Welcome to PocketPal":
        print("ui-smoke: skipping onboarding")
        tap(device, "Skip")
        first, root = wait_for_any(
            device,
            ["No Models Available", "Download the model", "Download Model"],
            timeout=90,
        )

    if has_text(root, "Download Model"):
        print("ui-smoke: opening model management")
        tap(device, "Download Model")
    else:
        # Some builds expose the Models screen directly from the drawer/home.
        print("ui-smoke: already on a model-capable screen")

    root = wait_for(device, "Models", timeout=90)
    wait_for(device, "Available to Download", timeout=30)
    if not has_text(root, "Gemma 3 4B"):
        tap(device, "Available to Download")
        root = wait_for(device, "Gemma 3 4B", timeout=60)
    for label in ("Available to Download", "Gemma 3 4B", "Download"):
        if not has_text(root, label):
            device.capture("ui-assert")
            raise SmokeFailure(f"model management UI is missing {label!r}")

    pid = device.shell("pidof", "com.pocketpalai", check=False).stdout.strip()
    if not pid:
        device.capture("ui-process")
        raise SmokeFailure("PocketPal process is not running")
    print(f"ui-smoke: PASS (pid {pid})")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("serial")
    parser.add_argument("--artifacts", help="directory for failure artifacts")
    args = parser.parse_args()
    device = Device(args.serial, args.artifacts)
    try:
        run(device)
    except Exception as error:
        try:
            device.capture("failure")
        except Exception:
            pass
        print(f"ui-smoke: FAIL: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
