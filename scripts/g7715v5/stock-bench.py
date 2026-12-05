import os
import concurrent.futures
import importlib.util
import json
import re
import subprocess
import sys
import time
from pathlib import Path

base = Path(os.environ.get("G7715_TEST_DIR", ".")).resolve()
script_dir = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('traffic', script_dir / 'stock-traffic.py')
traffic = importlib.util.module_from_spec(spec)
spec.loader.exec_module(traffic)
label = sys.argv[1]
out = base / (label + '-live')
out.mkdir(exist_ok=True)

def snapshot():
    return traffic.remote('echo __STAT__; cat /proc/stat; echo __IRQ__; cat /proc/interrupts; '
                          'echo __WOE__; cat /sys/kernel/debug/zx279133-woe; '
                          'echo __FLOW__; cat /sys/kernel/debug/zx279133-flows-*; '
                          'echo __HARDWARE__; cat /proc/net/nf_flowtable_hw; '
                          'echo __CONNTRACK__; cat /proc/net/nf_conntrack; '
                          'echo __STA__; iw dev phy0.1-ap0 station dump; true')

def irq_parse(text):
    return {match[0]: [int(match[1]), int(match[2])] for match in
            re.findall(r'^\s*(\d+):\s+(\d+)\s+(\d+).*?(?:DP_EXT_IRQ|[iI][dD][mM]).*$', text, re.M)}

def measure(name, duration, action):
    before = snapshot()
    snapshot_started = time.monotonic()
    (out / (name + '.before')).write_text(before)
    command = ('for count in $(seq 0 ' + str(duration) + '); do echo __SAMPLE__; '
               'cat /proc/uptime; grep "^cpu" /proc/stat; '
               '[ "$count" -eq ' + str(duration) + ' ] || sleep 1; done')
    with (out / (name + '.samples')).open('w') as handle:
        sampler = subprocess.Popen([traffic.ssh, command], stdout=handle, text=True)
        with concurrent.futures.ThreadPoolExecutor() as pool:
            task = pool.submit(action)
            time.sleep(min(4, duration / 2))
            (out / (name + '.during')).write_text(snapshot())
            result = task.result()
        sampler.wait(timeout=duration + 15)
    after = snapshot()
    snapshot_seconds = time.monotonic() - snapshot_started
    (out / (name + '.after')).write_text(after)
    samples = (out / (name + '.samples')).read_text().split('__SAMPLE__')[1:]
    first = 2 if duration > 5 else 0
    last = min(duration - 2, len(samples) - 1) if duration > 5 else len(samples) - 1
    result['cpu_middle'] = traffic.cpu_delta(samples[first], samples[last])
    result['cpu_sample_window'] = [first, last]
    initial, final = irq_parse(samples[first] if '__IRQ__' in samples[first] else before), irq_parse(after)
    result['irq_delta'] = {key: [final[key][cpu] - counters[cpu] for cpu in range(2)]
                           for key, counters in initial.items() if key in final}
    result['snapshot_seconds'] = round(snapshot_seconds, 3)
    result['irq_per_second'] = {key: [round(value / snapshot_seconds, 2) for value in counters]
                                for key, counters in result['irq_delta'].items()}
    result['hardware_flows'] = re.findall(r'^.*hw_mask[^\n]*$', (out / (name + '.during')).read_text(), re.M)
    result['name'] = name
    (out / (name + '.json')).write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps(result), flush=True)
    return result

def bidirectional():
    with concurrent.futures.ThreadPoolExecutor() as pool:
        uplink = pool.submit(traffic.tcp, 15, 'up', 1)
        downlink = pool.submit(traffic.tcp, 15, 'down', 1)
        up, down = uplink.result(), downlink.result()
    return {'mbps': round(up['mbps'] + down['mbps'], 2), 'up': up, 'down': down}

def udp(direction, rate, size=1200):
    return json.loads(subprocess.check_output([str(base / 'stock-udp'), traffic.address('en0'),
                     traffic.address('en6'), direction, str(rate), '8', str(size)], text=True, timeout=20))

if __name__ == '__main__':
    selection = sys.argv[2] if len(sys.argv) > 2 else 'all'
    if selection in ('all', 'idle'):
        measure('idle', 4, lambda: (time.sleep(4) or {'seconds': 4}))
    if selection in ('all', 'tcp'):
        for streams in [1, 4]:
            for direction in ['up', 'down']:
                measure('tcp-' + direction + '-p' + str(streams), 15,
                        lambda: traffic.tcp(15, direction, streams))
        measure('tcp-bidirectional', 15, bidirectional)
    if selection in ('all', 'udp'):
        for rate in [6000, 30000, 50000, 80000]:
            for direction in ['up', 'down']:
                measure('udp-' + direction + '-' + str(rate), 8, lambda: udp(direction, rate))
