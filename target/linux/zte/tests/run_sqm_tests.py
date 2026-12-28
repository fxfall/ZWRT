#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Run the SQM host regressions using a patched Linux tree, a C compiler and Node.js."""
import argparse
from pathlib import Path
import subprocess
import sys

tests = Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("kernel", type=Path, help="Linux source tree with the ZTE patches applied")
args = parser.parse_args()
if not (args.kernel / "net/netfilter/nf_flow_table_sqm.c").is_file():
    parser.error("expected nf_flow_table_sqm.c in the patched kernel tree")

ui = tests.parents[3] / "package/zte/luci-app-zte-sqm/tests/test_sparse_udp.js"
commands = [
    [sys.executable, tests / "test_sqm_sparse_udp.py", args.kernel],
    [sys.executable, tests / "test_sqm_qos_retry.py", args.kernel],
    [sys.executable, tests / "test_sqm_wan_telemetry.py", args.kernel],
    [sys.executable, tests / "test_sqm_autorate.py"],
    ["node", ui],
]
failed = []
for cmd in commands:
    print("==", cmd[1].name, flush=True)
    try:
        subprocess.run(cmd, check=True)
    except (OSError, subprocess.CalledProcessError) as err:
        print(err, file=sys.stderr)
        failed.append(cmd[1].name)
if failed:
    sys.exit("Failed tests: " + ", ".join(failed))
print("All SQM host tests passed.")
