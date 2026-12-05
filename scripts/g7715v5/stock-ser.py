import os
import importlib.util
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

(out / 'ser.before').write_text(bench.snapshot())
with (out / 'ser.traffic').open('w') as log:
    traffic = subprocess.Popen([str(base / 'stock-udp'), bench.traffic.address('en0'),
                bench.traffic.address('en6'), 'up', '30000', '45', '1200'], stdout=log)
    time.sleep(3)
    remote('for crash in /sys/kernel/debug/ath12k/*/simulate_fw_crash; do echo assert > "$crash"; done')
    for attempt in range(24):
        time.sleep(5)
        logstate = remote('dmesg; echo __WOE__; cat /sys/kernel/debug/zx279133-woe; echo __RADIO__; iw dev; true')
        (out / 'ser.progress').write_text(logstate)
        if 'WOE TX stop failed' in logstate or 'WOE direct REO8 stop failed' in logstate:
            break
        if attempt > 2 and 'tx_running 1 ' in logstate and 'ssid G7715V5-ZWRT-5G' in logstate:
            break
    traffic.wait(timeout=55)
(out / 'ser.after').write_text(remote('dmesg; cat /sys/kernel/debug/zx279133-woe; iw dev'))
