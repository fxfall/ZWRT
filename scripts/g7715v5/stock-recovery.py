import os
import importlib.util
import json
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

def remote(command):
    return bench.traffic.remote(command)

def join():
    key = (base / 'wifi-test-key').read_text().strip()
    subprocess.run(['networksetup', '-setairportnetwork', 'en0', 'G7715V5-ZWRT-5G', key],
                   capture_output=True, timeout=30, check=True)
    for attempt in range(70):
        state = remote('iw dev phy0.1-ap0 station dump 2>/dev/null; true')
        if 'authorized:\tyes' in state:
            address = subprocess.run(['ipconfig', 'getifaddr', 'en0'], capture_output=True, text=True)
            if address.stdout.startswith('192.168.1.'):
                return
        if attempt % 3 == 2:
            subprocess.run(['networksetup', '-setairportnetwork', 'en0', 'G7715V5-ZWRT-5G', key],
                           capture_output=True, timeout=30)
        time.sleep(2)
    raise RuntimeError('station failed to rejoin')

def control(command):
    return remote('exec 3<>/sys/kernel/debug/zx279133-woe; echo ' + command + ' >&3; exec 3>&-')

def tx_running():
    for attempt in range(5):
        state = remote('cat /sys/kernel/debug/zx279133-woe; true')
        if 'tx_running ' in state:
            return 'tx_running 1 ' in state
        time.sleep(1)
    raise RuntimeError('WOE diagnostic remained busy')

for cycle in range(1, 4):
    name = 's6-cycle-' + str(cycle)
    (out / (name + '.before')).write_text(bench.snapshot())
    with (out / (name + '.traffic')).open('w') as log:
        traffic = subprocess.Popen([str(base / 'stock-udp'), bench.traffic.address('en0'),
                    bench.traffic.address('en6'), 'up', '30000', '120', '1200'], stdout=log)
        time.sleep(3)
        control('tx-stop')
        time.sleep(2)
        (out / (name + '.stopped')).write_text(bench.snapshot())
        control('tx-start')
        time.sleep(2)
        remote('wifi down')
        time.sleep(3)
        (out / (name + '.wifi-down')).write_text(bench.snapshot())
        remote('wifi up')
        join()
        if label != 'v82' and not tx_running():
            raise RuntimeError('TX failed to resume after wifi up')
        remote('ubus call hostapd.phy0.1-ap0 del_client \'{"addr":"b2:fc:13:22:8d:d3","reason":3,"deauth":true,"ban_time":0}\'')
        time.sleep(2)
        join()
        if label == 'v82':
            control('tx-start')
        elif not tx_running():
            raise RuntimeError('TX failed to resume after reassociation')
        traffic.wait(timeout=130)
    time.sleep(3)
    (out / (name + '.after')).write_text(bench.snapshot())
    remote('dmesg')
    for direction in ['up', 'down']:
        bench.measure(name + '-recovered-' + direction, 15, lambda: bench.traffic.tcp(15, direction, 1))
    (out / (name + '.dmesg')).write_text(remote('dmesg'))
    print('completed', name, flush=True)
