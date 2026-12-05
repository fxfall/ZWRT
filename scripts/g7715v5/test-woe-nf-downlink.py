#!/usr/bin/env python3
"""Verify NF WOE forwarding through a macOS Ethernet/Wi-Fi pair."""

import argparse
import hashlib
import ipaddress
import json
import os
import re
import select
import shlex
import socket
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path


IP_BOUND_IF = 25
IPV6_BOUND_IF = 125
HEADER = struct.Struct("!16sQ")
SNAPSHOT = r"""
set -e
echo '[woe]'
cat /sys/kernel/debug/*-woe
echo '[ath12k]'
for path in /sys/kernel/debug/ath12k/*/woe_rx_sample; do
    [ ! -f "$path" ] || cat "$path"
done
echo '[flows]'
cat /proc/net/nf_flowtable_hw
echo '[cpu]'
cat /proc/stat
echo '[softirqs]'
cat /proc/softirqs
echo '[netdev]'
cat /proc/net/dev
echo '[admission]'
cat /sys/module/nft_flow_offload/parameters/admit_pkts
"""


def remote(ssh, command):
    return subprocess.check_output([*ssh, command], text=True, timeout=15)


def read_snapshot(ssh, uplink=False):
    command = SNAPSHOT
    if uplink:
        command += "\necho '[nppt]'\ncat /sys/kernel/debug/*-flows-*\n"
    for attempt in range(3):
        result = subprocess.run([*ssh, "LC_ALL=C; export LC_ALL; " + command],
                                text=True, capture_output=True, timeout=15)
        if result.returncode == 0:
            return result.stdout
        error = result.stderr.strip()
        if attempt == 2 or result.returncode != 1 or "Resource temporarily unavailable" not in error:
            raise RuntimeError(f"Router snapshot failed ({result.returncode}): {error}")
        time.sleep(0.05)


def performance_summary(snapshots):
    samples = sorted(snapshots, key=lambda sample: sample["time"])
    intervals = []
    cpu_total = 0
    cpu_busy = 0
    core_totals = {}
    core_busy = {}
    previous = None
    for sample in samples:
        cpu = list(map(int, re.search(r"^cpu +(.+)$", sample["text"], re.M)[1].split()))
        cores = {name: list(map(int, counters.split())) for name, counters in
                 re.findall(r"^(cpu\d+) +(.+)$", sample["text"], re.M)}
        devices = {}
        for line in sample["text"].split("[netdev]\n", 1)[1].split("\n[", 1)[0].splitlines():
            match = re.match(r"\s*([^:]+):\s*(.+)", line)
            if match:
                fields = list(map(int, match[2].split()))
                devices[match[1]] = (fields[0], fields[8])
        if previous:
            timestamp, old_cpu, old_devices, old_cores = previous
            seconds = sample["time"] - timestamp
            delta = [end - start for start, end in zip(old_cpu, cpu)]
            total = sum(delta[:8])
            busy = total - delta[3] - delta[4]
            cpu_total += total
            cpu_busy += busy
            core_usage = {}
            for name, counters in cores.items():
                if name not in old_cores:
                    continue
                change = [end - start for start, end in zip(old_cores[name], counters)]
                core_total = sum(change[:8])
                core_active = core_total - change[3] - change[4]
                core_totals[name] = core_totals.get(name, 0) + core_total
                core_busy[name] = core_busy.get(name, 0) + core_active
                core_usage[name] = 100 * core_active / max(core_total, 1)
            rates = {}
            for device, counters in devices.items():
                if device in old_devices and seconds > 0:
                    rates[device] = dict(zip(("rx_mbps", "tx_mbps"),
                        [(end - start) * 8 / seconds / 1000000
                         for start, end in zip(old_devices[device], counters)]))
            intervals.append({"end_time": sample["time"], "seconds": seconds,
                              "cpu_busy_percent": 100 * busy / max(total, 1),
                              "cpu_core_busy_percent": core_usage,
                              "interfaces": rates})
        previous = (sample["time"], cpu, devices, cores)
    return {"cpu_busy_percent": 100 * cpu_busy / max(cpu_total, 1),
            "cpu_core_busy_percent": {name: 100 * core_busy[name] / max(total, 1)
                                      for name, total in core_totals.items()},
            "intervals": intervals}


def payload(nonce, sequence, size):
    header = HEADER.pack(nonce, sequence)
    return header + hashlib.shake_256(header).digest(size - HEADER.size)


def recv_exact(sock, size):
    data = bytearray()
    while len(data) < size:
        block = sock.recv(size - len(data))
        if not block:
            raise RuntimeError(f"TCP closed after {len(data)} of {size} frame bytes")
        data.extend(block)
    return bytes(data)


def bound_socket(interface, address, kind, port=0):
    ipv6 = ipaddress.ip_address(address).version == 6
    sock = socket.socket(socket.AF_INET6 if ipv6 else socket.AF_INET, kind)
    try:
        sock.setsockopt(socket.IPPROTO_IPV6 if ipv6 else socket.IPPROTO_IP,
                        IPV6_BOUND_IF if ipv6 else IP_BOUND_IF,
                        socket.if_nametoindex(interface))
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.settimeout(10)
        sock.bind((address, port))
        return sock
    except BaseException:
        sock.close()
        raise


def run_pair(server, client):
    errors = []
    result = {}

    def serve():
        try:
            result.update(server())
        except BaseException as error:
            errors.append(error)

    worker = threading.Thread(target=serve, daemon=True)
    worker.start()
    try:
        received = client()
    finally:
        worker.join(timeout=12)
    if worker.is_alive():
        raise RuntimeError("Server did not finish")
    if errors:
        raise errors[0]
    if result["frames"] != received["frames"]:
        raise RuntimeError(f"Server/client count mismatch {result} / {received}")
    return {**result, **received}


PHASES = ("udp_64", "tcp", "udp_sustained")


def udp_phase(args, port, count, rate, result):
    nonce = os.urandom(16)
    with bound_socket(args.server_interface, args.server_ip, socket.SOCK_DGRAM, port) as server, \
            bound_socket(args.client_interface, args.client_ip, socket.SOCK_DGRAM) as client:
        client.connect((args.server_target, port))
        result["client_port"] = client.getsockname()[1]

        def serve():
            # Two round trips make the UDP conntrack established before the train.
            peer = None
            for token in (b"hello", b"ready", b"go"):
                request, source = server.recvfrom(2048)
                if request != nonce + token or (peer is not None and source != peer):
                    raise RuntimeError("UDP handshake mismatch")
                peer = source
                if token != b"go":
                    server.sendto(request, peer)
            server.connect(peer)
            return receive(server) if args.direction == "uplink" else send(server)

        def send(sock):
            started = time.monotonic()
            for sequence in range(count):
                delay = started + sequence / rate - time.monotonic()
                if delay > 0:
                    time.sleep(delay)
                sock.send(payload(nonce, sequence, args.udp_size))
            return {"frames": count, "nonce": nonce.hex()}

        def initiate():
            for token in (b"hello", b"ready"):
                client.send(nonce + token)
                if client.recv(2048) != nonce + token:
                    raise RuntimeError("UDP handshake response mismatch")
            client.send(nonce + b"go")
            return send(client) if args.direction == "uplink" else receive(client)

        def receive(sock):
            seen = set()
            reordered = 0
            maximum = -1
            started = time.monotonic()
            deadline = started + count / rate + 5
            while len(seen) < count:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeError(f"UDP received {len(seen)}/{count}; missing "
                                       f"{sorted(set(range(count)) - seen)[:32]}")
                sock.settimeout(min(remaining, 1))
                try:
                    data = sock.recv(65535)
                except socket.timeout:
                    continue
                if len(data) < HEADER.size:
                    raise RuntimeError("Short UDP frame")
                received_nonce, sequence = HEADER.unpack_from(data)
                if received_nonce != nonce or sequence >= count:
                    raise RuntimeError("UDP nonce or sequence mismatch")
                if data != payload(nonce, sequence, args.udp_size):
                    raise RuntimeError(f"UDP payload corruption at sequence {sequence}")
                if sequence in seen:
                    raise RuntimeError(f"Duplicate UDP sequence {sequence}")
                reordered += sequence < maximum
                maximum = max(maximum, sequence)
                seen.add(sequence)
            elapsed = time.monotonic() - started
            # Observe late duplicate packets after the expected train finishes.
            sock.settimeout(0.2)
            try:
                sock.recv(65535)
                raise RuntimeError("Extra UDP packet after complete train")
            except socket.timeout:
                pass
            return {"frames": len(seen), "bytes": len(seen) * args.udp_size,
                    "seconds": elapsed, "reordered": reordered}

        return run_pair(serve, initiate)


def tcp_phase(args, port, result):
    nonce = os.urandom(16)
    size = 16384
    with bound_socket(args.server_interface, args.server_ip, socket.SOCK_STREAM, port) as server, \
            bound_socket(args.client_interface, args.client_ip, socket.SOCK_STREAM) as client:
        server.listen(1)
        result["client_port"] = client.getsockname()[1]

        def serve():
            connection, _ = server.accept()
            with connection:
                connection.settimeout(10)
                if recv_exact(connection, len(nonce)) != nonce:
                    raise RuntimeError("TCP handshake mismatch")
                return receive(connection) if args.direction == "uplink" else send(connection)

        def send(sock):
            deadline = time.monotonic() + args.seconds
            sequence = 0
            while time.monotonic() < deadline:
                sock.sendall(payload(nonce, sequence, size))
                sequence += 1
            sock.shutdown(socket.SHUT_WR)
            return {"frames": sequence, "nonce": nonce.hex()}

        def initiate():
            client.connect((args.server_target, port))
            client.sendall(nonce)
            return send(client) if args.direction == "uplink" else receive(client)

        def receive(sock):
            sequence = 0
            started = time.monotonic()
            while True:
                first = sock.recv(1)
                if not first:
                    break
                data = first + recv_exact(sock, size - 1)
                if data != payload(nonce, sequence, size):
                    raise RuntimeError(f"TCP payload mismatch at sequence {sequence}")
                sequence += 1
            return {"frames": sequence, "bytes": sequence * size,
                    "seconds": time.monotonic() - started}

        return run_pair(serve, initiate)


def ipv6_key_crc(data):
    # SPA uses unreflected CRC-32, with an initial register of zero.
    crc = 0
    for octet in data:
        crc ^= octet << 24
        for _ in range(8):
            crc = ((crc << 1) ^ (0x04c11db7 if crc & 0x80000000 else 0)) & 0xffffffff
    return crc


def uplink_evidence(args, name, result, samples):
    src = ipaddress.ip_address(args.client_ip)
    dst = ipaddress.ip_address(args.server_target)
    offset = PHASES.index(name)
    proto = 6 if name == "tcp" else 17
    sport, dport = result["client_port"], args.port + offset
    dip, sip = int(dst), int(src)
    if src.version == 6:
        dip = ipv6_key_crc(dst.packed + src.packed)
        sip = ipv6_key_crc(src.packed + dst.packed)
    suffix = struct.pack("<HHIIB", dport, sport, dip, sip, proto).hex()
    wanted = {"priority": str(-10 - offset), "dir": "original", "proto": str(proto),
              "sport": str(sport), "dport": str(dport), "state": "installed"}
    previous = None
    packets = byte_count = usable = 0
    installed = False
    observations = []
    rx = []
    for sample in samples:
        text = sample["text"]
        counters = {}
        for line in text.splitlines():
            group, _, fields = line.partition(" ")
            if group in {"rx_direct", "rx_direct_miss", "rx_stream", "rx_copy", "release0"}:
                counters.update({f"{group}.{key}": int(value) for key, value in
                                 re.findall(r"(\w+) (\d+)", fields)})
        rx.append(counters)
        found = False
        for line in text.split("[flows]\n", 1)[1].split("\n[", 1)[0].splitlines():
            row = dict(re.findall(r"\b(\w+)=([^\s]+)", line))
            if (wanted.items() <= row.items() and ipaddress.ip_address(row["src"]) == src
                    and ipaddress.ip_address(row["dst"]) == dst):
                found = installed = True
                break
        rows = re.findall(r"^([0-9a-f]{32}) (?:up|down|lan) .*? stat (\d+) packets (\d+) bytes (\d+)$",
                          text.split("[nppt]\n", 1)[1], re.M)
        matches = [row for row in rows if row[0][6:] == suffix and
                   int(row[0][4:6], 16) & 0xc0 == (0xc0 if src.version == 6 else 0x80)]
        if not found or len(matches) != 1:
            previous = None
            continue
        key, slot, pkts, size = matches[0]
        pkts, size = int(pkts), int(size)
        shared = sum(row[1] == slot for row in rows) != 1
        observations.append({"time": sample["time"], "key": key, "stat": int(slot),
                             "packets": pkts, "bytes": size, "shared": shared})
        if shared:
            previous = None
            continue
        if previous and previous[:2] == (key, slot):
            dp, db = pkts - previous[2], size - previous[3]
            if dp < 0 or db < 0:
                raise RuntimeError(f"{name} NPPT counter reset during traffic")
            packets += dp
            byte_count += db
            usable += 1
        previous = (key, slot, pkts, size)

    rx_delta = {key: rx[-1][key] - value for key, value in rx[0].items() if key in rx[-1]}
    errors = []
    if not installed:
        errors.append("original NF tuple was never installed")
    # Require data beyond TCP control frames or the three small UDP requests.
    hit = packets > 0 and byte_count > (packets * 160 if proto == 6 else 3 * 160)
    if not hit:
        errors.append("no measured original-direction NPPT payload hits")
    for key in ("rx_direct.frames", "release0.acked"):
        if rx_delta.get(key, 0) <= 0:
            errors.append(f"no progress in {key}")
    for key in ("rx_direct.fault", "rx_stream.fault", "release0.fault"):
        if any(snapshot.get(key) != 0 for snapshot in rx):
            errors.append(f"missing or nonzero {key}")
    if rx_delta.get("rx_copy.dropped") != 0:
        errors.append("missing or increasing rx_copy.dropped")
    return {"original_installed": installed, "hardware_payload_hit": hit,
            "nppt_packets_delta": packets, "nppt_bytes_delta": byte_count,
            "nppt_intervals": usable, "nppt_samples": observations,
            "rx_before": rx[0], "rx_after": rx[-1], "rx_delta": rx_delta, "errors": errors}


def guardian_script(args, table):
    devices = ", ".join(json.dumps(device) for device in args.router_devices)
    family = "ip6" if ipaddress.ip_address(args.server_ip).version == 6 else "ip"
    # Before fw4's flow-add rule so its existing flowtable cannot claim this tuple.
    # Match the conntrack tuple in either direction across NAT. The kernel's
    # flow-add expression checks confirmation and TCP state, as in fw4.
    # NPPT shares a stat slot between flows in the same accounting domain.
    # Give each uplink phase its own domain and match only its service port.
    tables = {table: (-10, f"{args.port}-{args.port + 2}")}
    if getattr(args, "direction", "downlink") == "uplink":
        tables = {f"{table}_{i}": (-10 - i, args.port + i) for i in range(3)}
    rules = "\n".join(f"""
table inet {name} {{
    flowtable ft {{ hook ingress priority {priority}; devices = {{ {devices} }}; flags offload; }}
    chain forward {{
        type filter hook forward priority -1; policy accept;
        meta l4proto {{ tcp, udp }} ct original {family} saddr {args.client_ip} \
            ct original {family} daddr {args.server_target} \
            ct original proto-dst {ports} counter flow add @ft
    }}
}}
""" for name, (priority, ports) in tables.items())
    return f"""
set -eu
started=0
created=0
woe=
admit_path=/sys/module/nft_flow_offload/parameters/admit_pkts
admit_saved=
cleanup() {{
    rc=$?
    trap - EXIT HUP INT TERM
    if [ "$created" = 1 ]; then
        for table in {' '.join(map(shlex.quote, tables))}; do nft delete table inet "$table" || rc=1; done
    fi
    if [ -n "$admit_saved" ]; then echo "$admit_saved" > "$admit_path" || rc=1; fi
    if [ "$started" = 1 ]; then echo tx-stop > "$woe" || rc=1; fi
    echo CLEANUP_RC=$rc
    exit "$rc"
}}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
for path in /sys/kernel/debug/*-woe; do
    [ -f "$path" ] || continue
    [ -z "$woe" ] || {{ echo 'Multiple WOE providers'; exit 1; }}
    woe=$path
done
[ -n "$woe" ]
grep -q '^tx_pool_fault 0$' "$woe"
grep -q '^tx_running [01] tx_stopping [01] tx_status 0 ' "$woe"
if grep -q '^tx_running 0 ' "$woe"; then
    started=1
    echo tx-start > "$woe"
fi
grep -q '^tx_running 1 tx_stopping 0 tx_status 0 ' "$woe"
# Both tables increment the same conntrack admission counter. Admit at the
# first eligible packet so the earlier test rule owns the test connection.
nft -f - <<'NFT'
{rules}
NFT
created=1
admit_saved=$(cat "$admit_path")
echo 0 > "$admit_path"
echo READY
while IFS= read -r -t 15 token; do
    [ "$token" = KEEPALIVE ] || break
done
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ssh-command", required=True)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--direction", choices=("downlink", "uplink"), default="downlink")
    parser.add_argument("--server-interface", default="en4")
    parser.add_argument("--server-ip", default="192.168.6.231")
    parser.add_argument("--server-target", help="Routed destination when the gateway translates the server address")
    parser.add_argument("--client-interface", default="en0")
    parser.add_argument("--client-ip")
    parser.add_argument("--router-devices", nargs="+", default=["lan3", "phy0.0-ap0", "phy0.1-ap0"])
    parser.add_argument("--port", type=int, default=49320)
    parser.add_argument("--seconds", type=int, default=20)
    parser.add_argument("--udp-rate", type=int, default=1000, help="Datagrams per second")
    parser.add_argument("--udp-size", type=int, default=1200)
    parser.add_argument("--phases", nargs="+", choices=PHASES, default=list(PHASES),
                        help="Phases to run, in the fixed order udp_64, tcp, udp_sustained")
    args = parser.parse_args()
    if sys.platform != "darwin":
        parser.error("Run on macOS with Ethernet and Wi-Fi interfaces")
    server_address = ipaddress.ip_address(args.server_ip)
    if not args.client_ip:
        if server_address.version == 6:
            parser.error("Provide --client-ip with the routed Wi-Fi IPv6 address")
        args.client_ip = subprocess.check_output(
            ["ipconfig", "getifaddr", args.client_interface], text=True).strip()
    client_address = ipaddress.ip_address(args.client_ip)
    target_address = ipaddress.ip_address(args.server_target or args.server_ip)
    if client_address.version != server_address.version or target_address.version != server_address.version:
        parser.error("Server and client addresses must use the same IP family")
    if server_address.version == 6 and any(
            address.is_link_local for address in (server_address, client_address, target_address)):
        parser.error("Use routable IPv6 addresses for the forwarded test")
    args.server_ip, args.client_ip = str(server_address), str(client_address)
    args.server_target = str(target_address)
    if not (1024 <= args.port <= 65533 and 1 <= args.seconds <= 3600
            and 1 <= args.udp_rate <= 100000 and HEADER.size <= args.udp_size <= 1400):
        parser.error("Invalid port, duration, UDP rate, or UDP size")
    if any(not re.fullmatch(r"[\w.-]+", device) for device in args.router_devices):
        parser.error("Invalid router interface name")
    ssh = shlex.split(args.ssh_command)
    table = "woe_test_" + os.urandom(6).hex()
    report = {"arguments": {key: str(value) if isinstance(value, Path) else value
                             for key, value in vars(args).items()},
              "table": table, "snapshots": [], "phases": {}, "errors": []}
    stop = threading.Event()
    guardian = None
    sampler = None
    heartbeat = None

    def snapshot(label):
        sample = {"label": label, "text": read_snapshot(ssh, args.direction == "uplink"), "time": time.time()}
        report["snapshots"].append(sample)
        return sample

    def monitor():
        while not stop.wait(1):
            try:
                snapshot("traffic")
            except Exception as error:
                report["errors"].append(f"Sampling failed: {error}")
                return

    def keepalive():
        while not stop.wait(2):
            try:
                guardian.stdin.write("KEEPALIVE\n")
                guardian.stdin.flush()
            except (BrokenPipeError, OSError) as error:
                report["errors"].append(f"Router guardian stopped: {error}")
                return

    try:
        report["client_interface_state"] = subprocess.check_output(
            ["ifconfig", args.client_interface], text=True)
        report["wireless_stations"] = remote(ssh,
            "iw dev; for device in $(iw dev | awk '$1 == \"Interface\" {print $2}'); "
            "do iw dev \"$device\" station dump; done")
        params = remote(ssh, "cat /sys/module/*/parameters/qca_woe_flow")
        if "Y" not in params.split():
            raise RuntimeError("Load the offload module with qca_woe_flow=1")
        before = snapshot("before")["text"]
        guardian = subprocess.Popen([*ssh, "sh -c " + shlex.quote(guardian_script(args, table))],
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, text=True, bufsize=1)
        if not select.select([guardian.stdout], [], [], 15)[0]:
            raise RuntimeError("Router guardian startup timed out")
        line = guardian.stdout.readline()
        if line.strip() != "READY":
            raise RuntimeError(f"Router guardian startup failed: {line.strip()}")
        heartbeat = threading.Thread(target=keepalive, daemon=True)
        heartbeat.start()
        sampler = threading.Thread(target=monitor, daemon=True)
        sampler.start()
        for name, run in (
                ("udp_64", lambda r: udp_phase(args, args.port, 64, 10, r)),
                ("tcp", lambda r: tcp_phase(args, args.port + 1, r)),
                ("udp_sustained", lambda r: udp_phase(
                    args, args.port + 2, args.seconds * args.udp_rate, args.udp_rate, r))):
            if name not in args.phases:
                continue
            print(f"Running {name}", flush=True)
            phase_start = snapshot(name + "_start")["time"]
            result = report["phases"][name] = {}
            try:
                result.update(run(result))
                result["mbps"] = result["bytes"] * 8 / result["seconds"] / 1000000
            except Exception as error:
                result["error"] = str(error)
                report["errors"].append(f"{name}: {error}")
            phase_end = snapshot(name)["time"]
            samples = sorted((s for s in report["snapshots"] if phase_start <= s["time"] <= phase_end),
                             key=lambda s: s["time"])
            result["performance"] = performance_summary(samples)
            if args.direction == "uplink" and "client_port" in result:
                evidence = result["offload"] = uplink_evidence(args, name, result, samples)
                report["errors"].extend(f"{name}: {error}" for error in evidence["errors"])
            print(json.dumps({key: value for key, value in result.items()
                              if key not in ("performance", "offload")}), flush=True)
        after = snapshot("after")["text"]
        reclaimed = re.compile(r"^tx_running \d+ tx_stopping \d+ tx_status -?\d+ reclaimed (\d+)$", re.M)
        report["wbm_reclaimed_delta"] = int(reclaimed.search(after)[1]) - int(reclaimed.search(before)[1])
        if args.direction == "downlink" and report["wbm_reclaimed_delta"] <= 0:
            raise RuntimeError("No WBM TX completions during test")
        installed = set()
        for sample in report["snapshots"]:
            if re.search(r"^tx_pool_fault [1-9]", sample["text"], re.M):
                raise RuntimeError("WOE TX pool fault recorded")
            for line in sample["text"].splitlines():
                source = re.search(r"\bsrc=(\S+) ", line)
                if ("dir=reply " in line and "state=installed " in line and source and
                        ipaddress.ip_address(source[1]) == server_address):
                    match = re.search(r"\bsport=(\d+)\b", line)
                    if match:
                        installed.add(int(match[1]))
        report["installed_reply_ports"] = sorted(installed)
        missing = set(range(args.port, args.port + 3)) - installed
        if missing and args.direction == "downlink":
            raise RuntimeError(f"No installed NF reply sample for ports {sorted(missing)}")
    except (Exception, KeyboardInterrupt) as error:
        report["errors"].append(str(error) or type(error).__name__)
    finally:
        stop.set()
        for worker in (sampler, heartbeat):
            if worker:
                worker.join(timeout=17)
        if guardian:
            try:
                output, _ = guardian.communicate(timeout=20)
                report["cleanup"] = output
                if guardian.returncode or "CLEANUP_RC=0" not in output:
                    report["errors"].append(f"Router cleanup failed: {output.strip()}")
            except Exception as error:
                guardian.kill()
                guardian.communicate()
                report["errors"].append(f"Router cleanup unconfirmed: {error}")
        try:
            report["performance"] = performance_summary(report["snapshots"])
        except Exception as error:
            report["errors"].append(f"Performance summary failed: {error}")
        report["passed"] = not report["errors"]
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(f"{'PASS' if report['passed'] else 'FAIL'} {args.output}")
    for error in report["errors"]:
        print(error, file=sys.stderr)
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
