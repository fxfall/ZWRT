import os
import importlib.util
import json
import socket
import subprocess
import sys
import time
from pathlib import Path

base = Path(os.environ.get("G7715_TEST_DIR", ".")).resolve()
script_dir = Path(__file__).resolve().parent
label = sys.argv[1]
out = base / (label + '-live')
spec = importlib.util.spec_from_file_location('bench', script_dir / 'stock-bench.py')
bench = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bench)
remote = bench.traffic.remote

with (out / 's4-pings.txt').open('w') as log:
    for size in ['64', '2000', '4000']:
        for target in ['192.168.1.1', '192.168.9.1', bench.traffic.address('en6')]:
            command = ['ping', '-b', 'en0', '-S', bench.traffic.address('en0'), '-c', '3', '-s', size,
                       '-W', '1000', target]
            log.write(' '.join(command) + '\n')
            log.flush()
            subprocess.run(command, stdout=log, stderr=log, timeout=10)

for size in [64, 2000, 4000]:
    for direction in ['up', 'down']:
        bench.measure('s4-udp-' + direction + '-' + str(size), 8,
                      lambda: bench.udp(direction, 6000, size))

remote('iperf3 -s -p 5203 -D')
try:
    for direction in ['up', 'down']:
        bench.measure('s4-router-local-' + direction, 15, lambda: bench.traffic.local(15, direction))
finally:
    remote('kill $(pidof iperf3)')

if label != 'v82':
    (out / 's4-raw.before').write_text(bench.snapshot())
    remote('echo 1 > /sys/module/ath12k/parameters/woe_rx_stock_raw_probe')
    result = subprocess.run(['ping', '-b', 'en0', '-S', bench.traffic.address('en0'), '-c', '5', '-W',
                             '1000', '192.168.1.1'], capture_output=True, text=True, timeout=15)
    (out / 's4-raw.ping').write_text(result.stdout + result.stderr)
    time.sleep(2)
    (out / 's4-raw.after').write_text(bench.snapshot())

(out / 's4-dmesg.txt').write_text(remote('dmesg'))
