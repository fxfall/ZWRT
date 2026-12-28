#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Run the real autorate loop and rate writers with synthetic telemetry, ICMP and time.

    python3 target/linux/zte/tests/test_sqm_autorate.py

Uses $CC (default cc). No device, network or root access is used.
"""
import os
from pathlib import Path
import shlex
import subprocess
import tempfile

source = (Path(__file__).resolve().parents[4] /
          "package/zte/sqm-npu-policy/src/sqm-npu-autorate.c").read_text(encoding="utf-8")


def section(start, end):
    pos = source.index(start)
    return source[pos:source.index(end, pos)] + "\n"


code = r"""
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#define htons(x) (x)
#define ntohs(x) (x)
#else
#include <arpa/inet.h>
#include <poll.h>
#endif
#define CHECK(c) do { if (!(c)) { fprintf(stderr, "failed: %s\n", #c); exit(1); } } while (0)
#undef _IOW
#undef _IOR
#define _IOW(magic, nr, type) (nr)
#define _IOR(magic, nr, type) (nr)
"""
code += section("#define MAX_PORTS", "static volatile")
code += r"""
static struct zte_npu_qos_op_req last;
static struct zte_npu_qos_telemetry snap;
static unsigned step, writes, reported_up, reported_down, speed, change_at, rtt, up_kbps, down_kbps;
static unsigned outage_at, new_rtt;
static bool no_socket, lan_only, sysfs_only;
static unsigned int local_error_at, failed_port;
static const char *state;

static int autorate_ctl_ioctl(int fd, int cmd, void *arg)
{
	CHECK(fd == 7);
	if (cmd == ZTE_NPU_CTL_IOC_GET_QOS_TELEMETRY) {
		if (sysfs_only || (outage_at && step == outage_at))
			return -1;
		*(struct zte_npu_qos_telemetry *)arg = snap;
	} else {
		CHECK(cmd == ZTE_NPU_CTL_IOC_QOS_OP);
		last = *(struct zte_npu_qos_op_req *)arg;
		writes++;
	}
	return 0;
}

static void sleep_ms_interruptible(uint32_t ms)
{
	snap.mono_ns += (uint64_t)ms * 1000000;
	snap.ul_tx_bytes += (uint64_t)up_kbps * ms / 8;
	snap.dl_tx_bytes += (uint64_t)down_kbps * ms / 8;
	if (++step == change_at) {
		if (lan_only) {
			snap.flags ^= 1U << 18;
			snap.dl_tx_bytes += 1250000000ULL;
		} else {
			/* A second USB adapter takes over SMAC0 with unrelated history. */
			snap.flags += 1U << 24;
			snap.ul_tx_bytes += 1250000000ULL;
		}
		if (new_rtt)
			rtt = new_rtt;
	}
}

#define getpid() 1
#define access(...) 0
#define open(...) 7
#define open_icmp_socket(...) (-1)
#define maybe_sync_mac_policies(...)
#define maybe_flush_mac_history(...)
static uint64_t monotonic_ns(void) { return snap.mono_ns; }
static bool g_stop;
static int read_counter(int fd, char *buf, size_t n, int offset)
{
	CHECK(offset == 0);
	if (step == 1 && (unsigned int)fd == failed_port) {
		errno = EIO;
		return -1;
	}
	return snprintf(buf, n, "%u\n", 1250000000U);
}
#define pread read_counter
/* Exercise the real probe without opening any sockets. */
enum { PROBE_SEND_ERROR, PROBE_WAIT_ERROR, PROBE_WAIT_TIMEOUT, PROBE_POLL_ERROR, PROBE_RECV_ERROR };
static int failure;
static int wait_probe(struct pollfd *fd, int ms)
{
	CHECK(ms == 750);
	fd->revents = failure == PROBE_POLL_ERROR ? POLLERR : POLLIN;
	errno = EIO;
	return failure == PROBE_WAIT_ERROR ? -1 : failure == PROBE_WAIT_TIMEOUT ? 0 : 1;
}
#define sendto(fd,b,n,flags,to,len) ((void)(len), failure == PROBE_SEND_ERROR ? -1 : (int)(n))
#define poll(fd,n,ms) wait_probe(fd,ms)
#define recvfrom(fd,b,n,flags,from,len) ((void)(len), errno = EIO, -1)
"""
code += section("static uint16_t icmp_checksum", "static void init_port_set")
code += section("struct reflector_addr {", "static int parse_reflector_list")
code += section("static int\nprobe_icmp_rtt_us(", "static void write_state_file")
code += r"""
static void test_probe(void)
{
	struct reflector_addr dst = {.family = AF_INET6};

	puts("-- local ICMP errors and expired probes have distinct results");
	CHECK(probe_icmp_rtt_us(8, false, -1, false, &dst, 1, 2) < 0);
	for (failure = PROBE_SEND_ERROR; failure <= PROBE_RECV_ERROR; failure++) {
		int result = probe_icmp_rtt_us(8, false, 9, false, &dst, 1, 2);
		CHECK(failure == PROBE_WAIT_TIMEOUT ? result == 0 : result < 0);
	}
}

#define probe_icmp_rtt_us(a,b,c,d,e,id,seq) \
	((void)(id), (void)(seq), no_socket || step == local_error_at ? -1 : (int)rtt)
#define sync_plcr_caps(...) ((void)last_plcr_ns, (void)last_plcr_down)
#define write_state_file(z,l,u,d,k,up,dn,r,b,t,uq,dq,s) do { \
	state = (z); speed = (k); reported_up = (uq); reported_down = (dq); \
} while (0)
"""
code += section("static uint64_t read_port_set_tx_bytes", "#ifdef ZTE_CORE_UNIT_TEST")
code += section("static int write_npu_qos_rate", "#ifndef SOCK_CLOEXEC")
code += r"""
static void run(uint32_t base_up, uint32_t base_down, bool dl_use_plcr, unsigned ticks)
{
	struct port_set wan_ports = {.names = {"wan"}, .tx_fds = {1}, .count = 1};
	struct port_set lan_ports = {.names = {"lan"}, .tx_fds = {2, 3}, .count = sysfs_only ? 2 : 1};
	int ctl_fd = 7, icmp4_fd = no_socket ? -1 : 8, icmp6_fd = -1;
	int refl_cnt = 3, refl_idx = 0;
	bool has_v4_refl = true, has_v6_refl = false, ecn_ce_mark = true;
	uint32_t min_pct = 35, max_pct = 105, inc_ms = 5, dec_ms = 12;
	uint32_t q_caps[8] = {}, ecn_cir_pct = 85;
	uint64_t last_sock_retry_ns = 0;
	step = writes = speed = 0;
	state = "unset";
	snap.version = ZTE_NPU_CTL_VERSION;
	snap.flags = ZTE_NPU_QOS_TELEM_F_HW_READY | ZTE_NPU_QOS_TELEM_F_RED_VALID;
	if (change_at)
		snap.flags |= (1U << 15) | (1U << 24);
	snap.mono_ns = 1000000000ULL;
#define g_stop (step > ticks)
"""
code += section("uint32_t min_up = (uint32_t)", "maybe_flush_mac_history(&hs, true);")
code += r"""
}

int main(void)
{
	test_probe();
	puts("-- an unshaped queue remains visible but cannot cut the other direction");
	snap.usch_red_qlen_max = 12;
	run(0, 100000, true, 2);
	CHECK(!writes && !strcmp(state, "idle") && reported_up == 12);
	down_kbps = 30000;
	run(0, 100000, false, 2);
	CHECK(!writes && !strcmp(state, "hold") && reported_up == 12);
	down_kbps = 0;
	snap.usch_red_qlen_max = 0;
	snap.ssch_red_qlen_max = 12;
	run(100000, 0, false, 2);
	CHECK(!writes && !strcmp(state, "idle") && reported_down == 12);

	puts("-- real congestion still controls the correct port or ECN pipe");
	run(100000, 100000, false, 2);
	CHECK(writes == 1 && !strcmp(last.ifname, "lan") && last.rate_kbps == 85000);
	run(0, 100000, true, 2);
	CHECK(writes == 1 && last.op == ZTE_NPU_QOS_OP_WAN_DL_PIPE_SET);
	CHECK(last.rate_kbps == 85000 && last.cir_kbps == 72250);
	CHECK(last.pipe_flags == ZTE_NPU_QOS_PIPE_F_ECN_MARK);
	snap.ssch_red_qlen_max = 0;
	up_kbps = 80000;
	no_socket = true;
	run(100000, 0, false, 2);
	CHECK(!writes);
	no_socket = false;
	run(100000, 0, false, 2);
	CHECK(writes == 1 && !strcmp(last.ifname, "wan") && last.rate_kbps == 85000);

	puts("-- USB rebind discards the old baseline and timeout streak");
	change_at = 2;
	run(100000, 0, false, 3);
	CHECK(!writes && speed == 80000);
	run(100000, 0, false, 4);
	CHECK(writes == 1 && last.rate_kbps == 85000);
	up_kbps = 0;
	change_at = 1;
	rtt = 10000;
	run(100000, 0, false, 2);
	CHECK(!writes && !speed && !strcmp(state, "idle"));
	/* Learn 10 ms on all three reflectors, then sample a 40 ms path. */
	puts("-- a new WAN relearns RTT, a LAN change keeps the WAN reference");
	change_at = 4;
	new_rtt = 40000;
	up_kbps = 30000;
	run(100000, 0, false, 9);
	CHECK(!writes && !strcmp(state, "hold"));
	lan_only = true;
	rtt = 10000;
	run(100000, 0, false, 6);
	CHECK(writes == 1 && last.rate_kbps == 85000);

	puts("-- an interrupted telemetry stream breaks the loss streak");
	change_at = new_rtt = rtt = 0;
	outage_at = 2;
	up_kbps = 80000;
	run(100000, 0, false, 4);
	CHECK(!writes);
	run(100000, 0, false, 5);
	CHECK(writes == 1 && last.rate_kbps == 85000);
	puts("-- a local probe error is not a timeout, even between two real losses");
	outage_at = 0;
	local_error_at = 2;
	run(100000, 0, false, 3);
	CHECK(!writes && !strcmp(state, "hold"));
	run(100000, 0, false, 4);
	CHECK(writes == 1 && last.rate_kbps == 85000);

	puts("-- skip partial sysfs totals, including the recovery interval");
	sysfs_only = true;
	local_error_at = 0;
	rtt = 10000;
	up_kbps = 0;
	for (failed_port = 1; failed_port <= 3; failed_port++) {
		run(100000, 100000, false, 2);
		CHECK(!writes && !speed);
		run(100000, 100000, false, 3);
		CHECK(!writes && !speed && !strcmp(state, "idle"));
	}
	puts("PASSED");
}
"""

with tempfile.TemporaryDirectory() as tmp:
    c = Path(tmp) / "autorate.c"
    exe = Path(tmp) / ("test.exe" if os.name == "nt" else "test")
    c.write_text(code, encoding="utf-8")
    cc = shlex.split(os.environ.get("CC", "cc"))
    subprocess.run(cc + ["-std=gnu11", "-Wall", "-Wextra", "-Werror", "-o", exe, c], check=True)
    subprocess.run([exe], check=True)
