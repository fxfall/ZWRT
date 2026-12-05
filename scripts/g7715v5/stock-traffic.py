import concurrent.futures
import json
import os
import re
import socket
import subprocess
import threading
import time
from pathlib import Path

base = Path(os.environ.get("G7715_TEST_DIR", ".")).resolve()
ssh = str(base / "ssh-rtest")

def remote(command):
    return subprocess.check_output([ssh, command], text=True, timeout=20)

def cpu_parse(text):
    return {line.split()[0]: list(map(int, line.split()[1:9]))
            for line in text.splitlines() if re.match(r'^cpu[01]? ', line)}


def cpu_delta(before, after):
    result = {}
    for name, values in cpu_parse(before).items():
        delta = [last - first for first, last in zip(values, cpu_parse(after)[name])]
        result[name] = round(100 * (1 - (delta[3] + delta[4]) / sum(delta)), 2)
    return result


def address(interface):
    return subprocess.check_output(['ipconfig', 'getifaddr', interface], text=True).strip()


def bound(interface, kind, port=0):
    connection = socket.socket(socket.AF_INET, kind)
    connection.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    connection.setsockopt(socket.IPPROTO_IP, 25, socket.if_nametoindex(interface))
    connection.bind((address(interface), port))
    connection.settimeout(5)
    return connection


def tcp(duration, direction, streams=1):
    received = [0] * streams
    sent = [0] * streams
    failures = []
    barrier = threading.Barrier(streams * 2 + 1)
    deadline = [0]
    buffer = os.urandom(256 * 1024)

    def receive(connection, index):
        barrier.wait()
        try:
            while True:
                data = connection.recv(1024 * 1024)
                if not data:
                    break
                received[index] += len(data)
        except OSError as error:
            failures.append(str(error))
        finally:
            connection.close()

    def send(connection, index):
        barrier.wait()
        try:
            while time.monotonic() < deadline[0]:
                sent[index] += connection.send(buffer)
        except OSError as error:
            failures.append(str(error))
        finally:
            connection.close()

    threads = []
    with bound('en6', socket.SOCK_STREAM) as server:
        server.listen(streams)
        for index in range(streams):
            client = bound('en0', socket.SOCK_STREAM)
            client.connect((address('en6'), server.getsockname()[1]))
            accepted, peer = server.accept()
            accepted.settimeout(5)
            sender, receiver = (client, accepted) if direction == 'up' else (accepted, client)
            threads += [threading.Thread(target=send, args=(sender, index)),
                        threading.Thread(target=receive, args=(receiver, index))]
        for thread in threads:
            thread.start()
        started = time.monotonic()
        deadline[0] = started + duration
        barrier.wait()
        for thread in threads:
            thread.join(duration + 10)
        elapsed = time.monotonic() - started
    return {'mbps': round(sum(received) * 8 / elapsed / 1e6, 2), 'received_bytes': sum(received),
            'sent_bytes': sum(sent), 'seconds': elapsed, 'streams': streams, 'errors': failures}


def local(duration, direction):
    command = ['iperf3', '-c', '192.168.1.1', '-p', '5203', '-B', address('en0'),
               '--bind-dev', 'en0', '-t', str(duration), '-J']
    if direction == 'down':
        command.append('-R')
    process = subprocess.run(command, capture_output=True, text=True, timeout=duration + 15)
    result = json.loads(process.stdout)
    if result.get('error'):
        return {'error': result['error']}
    return {'mbps': round(result['end']['sum_received']['bits_per_second'] / 1e6, 2),
            'retransmits': result['end']['sum_sent'].get('retransmits')}


