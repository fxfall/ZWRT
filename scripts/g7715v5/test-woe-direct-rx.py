#!/usr/bin/env python3
"""Exercise the G7715V5 WOE REO8 probe from a macOS Wi-Fi station."""

import argparse
import re
import select
import shlex
import socket
import struct
import subprocess
import time
from pathlib import Path


DEST_PORT = 49200
TEST_PORT = 49101
CONTROL_PORT = 49102
IP_BOUND_IF = 25
MARKER = b"G7715RXB"
STATS = re.compile(r"^rx_direct windows (\d+) frames (\d+) raw (\d+) fault (\d+)$", re.M)
TRAPS = re.compile(r"^rx_raw matched (\d+) dropped (\d+)$", re.M)
MISSES = re.compile(r"^rx_direct_miss enabled (\d+) returned (\d+)$", re.M)


def remote(ssh, command, **kwargs):
    return subprocess.run([*ssh, command], check=True, timeout=15, **kwargs)


def counters(ssh, miss):
    output = remote(ssh, 'cat /sys/kernel/debug/*-woe', capture_output=True, text=True).stdout
    stats, traps = STATS.search(output), TRAPS.search(output)
    if not stats or not traps:
        raise RuntimeError("WOE lease counters are missing. Check the image and module parameters.")
    values = tuple(map(int, stats.groups() + traps.groups()))
    if values[3]:
        raise RuntimeError("WOE RX ownership fault. Reboot before trying another window.")
    release = re.search(r"^release0 cursor \d+ acked (\d+) outstanding (\d+) fault (\d+)$", output, re.M)
    acked, outstanding, fault = map(int, release.groups()) if release else (0, 0, 0)
    if outstanding or fault:
        raise RuntimeError("WOE RX release0 still has outstanding buffers or a fault.")
    misses = MISSES.search(output)
    if miss and (not misses or misses[1] != "1"):
        raise RuntimeError("Load the NPU with g7715v5_woe_miss_identity=1 first.")
    batch = re.search(r"^rx_miss_probe_returns (\d+)$", output, re.M)
    returns_per_miss = int(batch[1]) if batch else 1
    return (*values, acked, int(misses[2]) if misses else 0), returns_per_miss


def phase(args, ssh, listener, source, port):
    with subprocess.Popen([*ssh, f"{shlex.quote(listener)} {DEST_PORT} 5"],
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) as receiver:
        if not select.select([receiver.stdout], [], [], 5)[0]:
            receiver.kill()
            raise RuntimeError("UDP listener startup timed out")
        ready = receiver.stdout.readline()
        if not ready.startswith("LISTENING "):
            receiver.kill()
            raise RuntimeError(f"UDP listener failed to start: {ready.strip()}")
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sender:
            sender.setsockopt(socket.IPPROTO_IP, IP_BOUND_IF, socket.if_nametoindex(args.interface))
            sender.setsockopt(socket.IPPROTO_IP, socket.IP_TOS, args.tos)
            sender.bind((source, port))
            for seq in range(1, args.count + 1):
                payload = MARKER + struct.pack(">Q", seq) + b"A" * 128
                sender.sendto(payload, (args.destination, DEST_PORT))
                time.sleep(0.08)
        try:
            output, _ = receiver.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            receiver.kill()
            receiver.communicate()
            raise
    print(f"UDP {port} -> {DEST_PORT}\n{output.strip()}", flush=True)
    result = next((line for line in output.splitlines() if line.startswith("RESULT ")), "")
    fields = {field: int(value) for field, value in re.findall(r"(\w+)=(\d+)", result)}
    expected = {"total": args.count, "matched": args.count, "bad_magic": 0,
                "out_of_order": 0, "dup": 0, "min_seq": 1, "max_seq": args.count}
    if fields != expected:
        raise RuntimeError(f"UDP {port} sequence check failed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ssh-command", required=True, help="SSH command with the router target or a wrapper")
    parser.add_argument("--listener", required=True, type=Path, help="Local ARM64 woe-batch-listener binary")
    parser.add_argument("--interface", default="en0")
    parser.add_argument("--destination", default="192.168.1.1")
    parser.add_argument("--count", type=int, choices=range(1, 33), default=12, metavar="1-32")
    parser.add_argument("--tos", type=lambda value: int(value, 0), default=0xb8)
    parser.add_argument("--miss", action="store_true", help="Check CPU miss identity and return0 ACKs")
    args = parser.parse_args()
    ssh = shlex.split(args.ssh_command)
    source = subprocess.check_output(["ipconfig", "getifaddr", args.interface], text=True).strip()
    params = remote(ssh, "cd /sys/module/ath12k/parameters && "
                    "for p in woe_queue_probe woe_rx_pool woe_rx_direct woe_rx_direct_peer "
                    "woe_reo_probe woe_rx_batch_probe; do printf '%s=' \"$p\"; cat \"$p\"; done; "
                    "if [ -r woe_rx_direct_miss ]; then printf 'woe_rx_direct_miss='; cat woe_rx_direct_miss; fi",
                    capture_output=True, text=True).stdout
    print(params.strip(), flush=True)
    required = {"woe_queue_probe": "Y", "woe_rx_pool": "Y", "woe_rx_direct": "Y",
                "woe_reo_probe": "N", "woe_rx_batch_probe": "N"}
    actual = dict(line.split("=", 1) for line in params.splitlines())
    if any(actual.get(name) != value for name, value in required.items()) or not re.fullmatch(
            r"(?:[\da-fA-F]{2}:){5}[\da-fA-F]{2}", actual.get("woe_rx_direct_peer", "")):
        parser.error("load ath12k with the direct RX peer probe parameters first")
    if actual.get("woe_rx_direct_miss", "N") != ("Y" if args.miss else "N"):
        parser.error("the --miss flag must match the woe_rx_direct_miss module parameter")
    interface_state = subprocess.check_output(["ifconfig", args.interface], text=True)
    station = re.search(r"\bether\s+([\da-fA-F:]{17})\b", interface_state)
    if not station or station[1].lower() != actual["woe_rx_direct_peer"].lower():
        parser.error("the client interface MAC must match woe_rx_direct_peer before probing")

    listener = remote(ssh, "mktemp /tmp/woe-direct-listener.XXXXXX",
                      capture_output=True, text=True).stdout.strip()
    quoted = shlex.quote(listener)
    try:
        with args.listener.open("rb") as binary:
            remote(ssh, f"cat > {quoted} && chmod 700 {quoted}", stdin=binary)
        before, batch = counters(ssh, args.miss)
        phase(args, ssh, listener, source, CONTROL_PORT)
        control, control_batch = counters(ssh, args.miss)
        phase(args, ssh, listener, source, TEST_PORT)
        after, final_batch = counters(ssh, args.miss)
    finally:
        remote(ssh, f"rm -f {quoted}")

    if batch != control_batch or batch != final_batch or batch not in (1, 32):
        raise RuntimeError("Unexpected CPU-miss probe return batch size")
    if control != before:
        raise RuntimeError(f"Control traffic changed WOE counters: {before} -> {control}")
    delta = tuple(final - start for start, final in zip(control, after))
    print("WOE deltas windows frames raw fault matched dropped acked misses", *delta)
    raw = 0 if args.miss else args.count
    miss = args.count if args.miss else 0
    if delta != (args.count, args.count, raw, 0, raw, 0, miss * batch, miss):
        raise RuntimeError("Fixed-flow traffic did not complete every real REO8 window")


if __name__ == "__main__":
    main()
