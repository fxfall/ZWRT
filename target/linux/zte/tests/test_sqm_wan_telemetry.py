#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Host test for PON and Ethernet WAN queue telemetry on ZX279132/133.

    python3 target/linux/zte/tests/test_sqm_wan_telemetry.py <patched kernel tree>

Compile the driver's sampler, port shaper check, PON mapping and telemetry ABI with the
host compiler ($CC, default cc). Synthetic RED registers record every read.
Only an active WAN can contribute to upstream queue depth. Moving a port
into a bridge must stop those reads at the next fresh sample.
"""
import os
import re
import shlex
import subprocess
import sys
import tempfile

T = sys.argv[1]
D = os.path.join(T, "drivers/net/ethernet/zte")


def read(*p):
    with open(os.path.join(*p), encoding="utf-8") as f:
        return f.read()


def pick(text, pattern):
    m = re.search(pattern, text, re.M | re.S)
    if not m:
        sys.exit("Missing driver declaration: " + pattern)
    return m.group(0)


qos, hdr = read(D, "zx279133-qos.c"), read(D, "zx279133.h")
uapi = read(T, "include/uapi/linux/zte_npu_ctl.h")
defines = pick(read(T, "include/linux/zte_nppt_native.h"), r"^#define ZTE_NPPT_SHAPER_PORT\b[^\n]*\n")
for name in ("ZX279133_QOS_SSCH_PORTS", "ZX279133_QOS_PORT_PON", "ZX279133_QOS_PORTS"):
    defines += pick(read(D, "zx279133-qos.h"), r"^#define %s\b[^\n]*\n" % name)
for name in ("ZTE_NPU_CTL_VERSION", "ZTE_NPU_QOS_TELEM_F_HW_READY", "ZTE_NPU_QOS_TELEM_F_RED_VALID"):
    defines += pick(uapi, r"^#define %s\b[^\n]*\n" % name)
abi = pick(uapi, r"^struct zte_npu_qos_telemetry \{.*?^\};\n")
port = pick(hdr, r"^static inline u8 zx279133_pon_hw_port\([^;{}]*\)\n\{.*?^\}\n")
shaped = pick(qos, r"^bool zx279133_qos_port_shaped\([^;{}]*\)\n\{.*?^\}\n")
sample = pick(qos, r"^int zx279133_qos_sample_telemetry\([^;{}]*\)\n\{.*?^\}\n")

PRE = r"""
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(cond) do { \
	if (!(cond)) { \
		fprintf(stderr, "%s:%d failed: %s\n", __FILE__, __LINE__, #cond); \
		exit(1); \
	} \
} while (0)

typedef uint8_t u8;
typedef uint16_t u16;
typedef uint32_t u32;
typedef uint64_t u64;
typedef u16 __u16; typedef u32 __u32; typedef u64 __u64;
#define static_assert(cond) _Static_assert((cond), #cond)
#define ARRAY_SIZE(a) (sizeof(a) / sizeof((a)[0]))
#define READ_ONCE(a) (a)
#define BIT(i) (1UL << (i))
#define test_bit(i, p) (!!(*(p) & BIT(i)))
#define U16_MAX UINT16_MAX
#define NSEC_PER_MSEC 1000000ULL
#define min_t(t, a, b) ((t)(a) < (t)(b) ? (t)(a) : (t)(b))
#define rcu_read_lock() (++rcu_depth)
#define rcu_read_unlock() (--rcu_depth)
#define rcu_dereference(p) (p)
#define mutex_lock(p) CHECK(++*(p) == 1)
#define mutex_unlock(p) CHECK(--*(p) == 0)
#define atomic64_read(p) (*(p))
#define atomic_inc(p) (++*(p))
#define atomic_dec_and_test(p) (--*(p) == 0)
#define wake_up(p) ((void)(p))
#define cond_resched() ((void)0)
#define netif_running(d) ((d)->running)
#define netif_carrier_ok(d) ((d)->carrier)
#define netif_is_bridge_port(d) ((d)->bridged)
#define zx279133_qos_dev_tx_bytes(d) ((d)->tx_bytes)
#define zx279133_qos_enabled() (enabled)
#define ktime_get_ns() (now_ns_fake)

struct net_device {
	u64 tx_bytes;
	bool running, carrier, bridged;
};
struct zx279133_eth {
	struct net_device *ndev, *lan_ndev, *pon_ndev, *companion_lan_ndev;
	unsigned long multi_wan_ports;
	int datapath_lock, plcr_active_buckets;
	u64 rx_sqm_port_hints;
	u8 primary_xmac_index, primary_hw_port, pon_mode;
	bool has_pon_port, primary_link_up, hardware_prepared, multi_port_mode;
	bool red_prepared, ppu_sqm_ext_active, zx201_tagging, ssch_prepared, usch_prepared;
	struct { struct net_device *usb_ndev; bool smac0_active; } usb;
	struct { struct net_device *ndev; u8 hw_port, mac_index; bool opened, link_up; } phys_ports[4];
	struct {
		struct { struct { bool applied, configured; } status; }
			policy[ZX279133_QOS_PORTS][ZTE_NPPT_SHAPER_PORT + 1];
		int telem_lock, telem_readers, telem_wq;
		bool telem_cached, telem_hw_open;
		u32 telem_cached_epoch, telem_epoch;
		u64 telem_cache[12];
	} qos;
};
static u64 now_ns_fake;
static bool enabled = true;
static int rcu_depth, close_after, fail_at, nreads;
static u32 values[368];
static bool readq[368];

static int zx279133_native_red_output_qlen_get(struct zx279133_eth *eth, u16 index, u32 *value)
{
	CHECK(!eth->datapath_lock && eth->qos.telem_readers == 1 && !rcu_depth);
	CHECK(index < 128 || (index >= 320 && index < ARRAY_SIZE(values)));
	CHECK(!readq[index]);
	readq[index] = true;
	if (++nreads == fail_at)
		return -ETIMEDOUT;
	*value = values[index];
	if (nreads == close_after) {
		eth->qos.telem_hw_open = false;
		eth->qos.telem_epoch++;
	}
	return 0;
}

"""
POST = r"""
static struct net_device pon, xmac, lan, ge, usb, companion;
static struct zx279133_eth e;
static struct zte_npu_qos_telemetry s;

static void shape(u8 slot, bool applied)
{
	e.qos.policy[slot][ZTE_NPPT_SHAPER_PORT].status.configured = true;
	e.qos.policy[slot][ZTE_NPPT_SHAPER_PORT].status.applied = applied;
}

static void reset(void)
{
	memset(&e, 0, sizeof(e));
	memset(&s, 0, sizeof(s));
	memset(values, 0, sizeof(values));
	memset(readq, 0, sizeof(readq));
	nreads = close_after = fail_at = 0;
	now_ns_fake = 1000 * NSEC_PER_MSEC;
	enabled = true;
	pon = (struct net_device){100, true, true, false};
	xmac = (struct net_device){200, true, true, false};
	lan = (struct net_device){300, true, true, false};
	ge = (struct net_device){400, true, true, false};
	usb = (struct net_device){500, true, true, false};
	companion = (struct net_device){600, true, true, false};
	e.has_pon_port = e.multi_port_mode = e.hardware_prepared = true;
	e.red_prepared = e.usch_prepared = e.ssch_prepared = true;
	e.qos.telem_hw_open = true;
	e.pon_ndev = &pon;
	e.ndev = &xmac;
	e.primary_hw_port = 5;
	e.primary_xmac_index = 0;
	e.primary_link_up = true;
	e.pon_mode = 2;
	e.multi_wan_ports = BIT(zx279133_pon_hw_port(&e));
	e.phys_ports[0].ndev = &ge;
	e.phys_ports[0].hw_port = 3;
	e.phys_ports[0].mac_index = 2;
	e.phys_ports[0].opened = e.phys_ports[0].link_up = true;
	values[3] = 999;           /* EPON only. T-CONT 0 is reserved on GPON. */
	values[11] = 22;
	values[320 + 3] = 11;      /* USB SMAC0 */
	values[320 + 2 * 8 + 3] = 66;
	values[320 + 4 * 8 + 3] = 44;
	values[320 + 5 * 8 + 3] = 55;
}

static void run_sample(void)
{
	CHECK(!zx279133_qos_sample_telemetry(&e, &s));
	CHECK(!rcu_depth && !e.qos.telem_readers && !e.datapath_lock && !e.qos.telem_lock);
}

static void expect(u32 ul, u32 dl, int reads)
{
	run_sample();
	if (nreads != reads || s.usch_red_qlen_max != ul || s.ssch_red_qlen_max != dl)
		fprintf(stderr, "WAN mask %#lx: %d RED reads, UL %u, DL %u; expected %d, %u, %u\n",
				e.multi_wan_ports, nreads, s.usch_red_qlen_max, s.ssch_red_qlen_max,
				reads, ul, dl);
	CHECK(nreads == reads);
	CHECK(s.usch_red_qlen_max == ul && s.ssch_red_qlen_max == dl);
	CHECK(s.usch_q_blocks[3] == ul && s.ssch_q_blocks[3] == dl);
	CHECK(!!(s.flags & ZTE_NPU_QOS_TELEM_F_RED_VALID) == !!reads);
}

static void next_sample(void)
{
	now_ns_fake += 100 * NSEC_PER_MSEC;
	memset(readq, 0, sizeof(readq));
	nreads = 0;
}

static void expect_incomplete(int reads, u32 flags)
{
	run_sample();
	CHECK(nreads == reads && s.flags == flags && !e.qos.telem_cached);
	CHECK(!s.usch_red_qlen_sum && !s.ssch_red_qlen_sum);
	CHECK(!s.usch_red_qlen_max && !s.ssch_red_qlen_max);
	CHECK(!s.usch_q_blocks[3] && !s.ssch_q_blocks[3]);
}

int main(void)
{
	puts("-- GPON protects T-CONT 0, EPON includes it");
	reset();
	expect(22, 66, 136);
	CHECK(!readq[3] && s.ul_tx_bytes == 100 && s.dl_tx_bytes == 600);
	e.pon_mode = 4;
	next_sample();
	expect(999, 66, 144);

	puts("-- PON carrier follows data service, independent of admin state");
	reset();
	pon.carrier = false;
	expect(0, 0, 0);
	CHECK(s.ul_tx_bytes == 100 && s.dl_tx_bytes == 600);
	e.multi_wan_ports |= BIT(5);
	values[11] = 900;
	next_sample();
	expect(44, 66, 16);
	CHECK(!readq[11] && s.ul_tx_bytes == 300);
	pon.carrier = true;
	next_sample();
	expect(900, 66, 136);
	CHECK(s.ul_tx_bytes == 300);
	e.pon_mode = 4;
	pon.carrier = false;
	next_sample();
	expect(44, 66, 16);
	CHECK(!readq[3] && !readq[11]);

	puts("-- USB keeps byte counters while SMAC0 is active but unavailable");
	reset();
	e.multi_wan_ports = 0;
	e.usb.smac0_active = true;
	shape(0, true);
	e.usb.usb_ndev = &usb;
	usb.carrier = false;
	expect(0, 0, 0);
	CHECK(s.ul_tx_bytes == 500);
	usb.carrier = true;
	next_sample();
	expect(11, 66, 24);
	usb.bridged = true;
	next_sample();
	expect(0, 0, 0);
	usb.bridged = usb.running = false;
	next_sample();
	expect(0, 0, 0);

	puts("-- ZX279132 uses PON port 0 and XMAC1 on hardware port 6");
	reset();
	e.primary_hw_port = 6;
	e.primary_xmac_index = 1;
	e.multi_wan_ports = BIT(zx279133_pon_hw_port(&e));
	CHECK(e.multi_wan_ports == BIT(0));
	expect(22, 66, 136);
	e.multi_wan_ports = BIT(6);
	next_sample();
	expect(55, 66, 16);
	CHECK(!readq[11]);
	e.multi_wan_ports |= BIT(0);
	shape(ZX279133_QOS_PORT_PON, true);
	next_sample();
	expect(22, 66, 128);
	CHECK(s.ul_tx_bytes == 100 && !readq[363]);

	puts("-- ZX279133 uses PON port 6, XMAC0 and direct Ethernet");
	reset();
	e.multi_wan_ports = BIT(5);
	expect(44, 66, 16);
	CHECK(!readq[11] && s.ul_tx_bytes == 200 && s.dl_tx_bytes == 400);
	e.multi_wan_ports = BIT(3);
	now_ns_fake += NSEC_PER_MSEC;
	expect(44, 66, 16);
	CHECK(s.mono_ns == 1000 * NSEC_PER_MSEC);
	next_sample();
	expect(66, 44, 16);
	CHECK(s.ul_tx_bytes == 400 && s.dl_tx_bytes == 200);
	ge.bridged = true;
	next_sample();
	expect(0, 0, 0);
	ge.bridged = false;
	e.phys_ports[0].link_up = false;
	next_sample();
	expect(0, 0, 0);
	e.phys_ports[0].link_up = true;
	next_sample();
	expect(66, 44, 16);
	e.multi_wan_ports = BIT(6);
	next_sample();
	expect(22, 66, 136);

	puts("-- LAN download shaper, queue caps and staged uplink do not select a WAN");
	reset();
	e.multi_wan_ports |= BIT(3);
	shape(4, true);
	e.qos.policy[2][3].status.applied = true;
	shape(ZX279133_QOS_PORT_PON, false);
	expect(66, 44, 136);
	CHECK(s.ul_tx_bytes == 500 && s.dl_tx_bytes == 200);

	puts("-- the shaped PON ignores a busy backup, even while offline");
	shape(ZX279133_QOS_PORT_PON, true);
	ge.tx_bytes = 1250000000ULL;
	next_sample();
	expect(22, 44, 128);
	CHECK(!readq[339] && s.ul_tx_bytes == 100 && s.dl_tx_bytes == 200);
	pon.carrier = false;
	next_sample();
	expect(0, 0, 0);
	CHECK(s.ul_tx_bytes == 100 && s.dl_tx_bytes == 200);

	puts("-- move the shaper to GE, keep counters stable over role and bridge changes");
	pon.carrier = true;
	shape(ZX279133_QOS_PORT_PON, false);
	shape(2, true);
	next_sample();
	expect(66, 44, 16);
	CHECK(!readq[11] && s.ul_tx_bytes == ge.tx_bytes);
	e.multi_wan_ports = BIT(3);
	ge.bridged = true;
	next_sample();
	expect(0, 0, 0);
	CHECK(s.ul_tx_bytes == ge.tx_bytes);
	e.multi_wan_ports |= BIT(6);
	pon.tx_bytes = 2500000000ULL;
	ge.bridged = false;
	next_sample();
	expect(66, 44, 16);
	CHECK(s.ul_tx_bytes == ge.tx_bytes && s.dl_tx_bytes == 200);

	puts("-- an XMAC shaper excludes both unshaped PON and GE, including on link loss");
	reset();
	e.multi_wan_ports |= BIT(3) | BIT(5);
	shape(4, true);
	expect(44, 0, 8);
	CHECK(s.ul_tx_bytes == 200 && !s.dl_tx_bytes && !readq[11] && !readq[339]);
	xmac.carrier = e.primary_link_up = false;
	next_sample();
	expect(0, 0, 0);
	CHECK(s.ul_tx_bytes == 200 && !s.dl_tx_bytes);
	shape(4, false);
	next_sample();
	expect(66, 0, 128);
	CHECK(s.ul_tx_bytes == 700 && !s.dl_tx_bytes);

	puts("-- mixed PON, XMAC, SMAC and USB, no duplicate reads");
	reset();
	e.multi_wan_ports = BIT(6) | BIT(3) | BIT(5);
	e.usb.smac0_active = true;
	e.usb.usb_ndev = &usb;
	shape(0, true);
	expect(11, 0, 8);
	CHECK(s.ul_tx_bytes == 500 && !s.dl_tx_bytes);
	shape(2, true);
	shape(4, true);
	shape(ZX279133_QOS_PORT_PON, true);
	next_sample();
	expect(66, 0, 144);
	CHECK(s.usch_red_qlen_sum == 143 && s.ul_tx_bytes == 1200);
	pon.running = false;
	e.phys_ports[0].link_up = false;
	next_sample();
	expect(44, 0, 16);
	CHECK(!readq[11] && !readq[339]);

	puts("-- ambiguous USB / GE slot is never charged to either direction");
	reset();
	e.multi_wan_ports = BIT(3);
	e.phys_ports[0].mac_index = 0;
	e.usb.smac0_active = true;
	e.usb.usb_ndev = &usb;
	shape(0, true);
	expect(0, 0, 0);
	CHECK(!s.ul_tx_bytes && s.dl_tx_bytes == 200);
	e.multi_wan_ports = 0;
	next_sample();
	expect(0, 0, 0);
	CHECK(!s.ul_tx_bytes && s.dl_tx_bytes == 200);

	puts("-- unavailable WAN, invalid slots and bridge membership");
	reset(); e.multi_wan_ports = 0; expect(0, 0, 0);
	reset(); e.multi_wan_ports = BIT(3); e.phys_ports[0].mac_index = 8; expect(0, 0, 0);
	reset(); e.multi_wan_ports = BIT(3); e.phys_ports[0].mac_index = 4; expect(0, 0, 0);
	reset(); e.multi_wan_ports = BIT(5); xmac.carrier = e.primary_link_up = false;
	expect(0, 0, 0);
	reset(); e.multi_wan_ports = BIT(5); xmac.bridged = true; expect(0, 0, 0);
	reset(); e.multi_wan_ports = BIT(5); e.ssch_prepared = false; expect(0, 0, 0);
	reset(); e.pon_ndev = NULL; expect(0, 0, 0);
	reset(); e.usch_prepared = false; expect(0, 0, 0);
	reset(); e.qos.telem_hw_open = false; expect(0, 0, 0);
	reset(); e.red_prepared = false; expect(0, 0, 0);
	reset(); enabled = false; expect(0, 0, 0);

	puts("-- FTTR companion and standalone router");
	reset();
	e.multi_wan_ports = BIT(5);
	e.zx201_tagging = true;
	e.companion_lan_ndev = &companion;
	expect(44, 66, 16);
	CHECK(s.ul_tx_bytes == 600);
	companion.bridged = true;
	next_sample();
	expect(0, 0, 0);
	e.companion_lan_ndev = NULL;
	next_sample();
	expect(0, 0, 0);
	reset();
	e.multi_port_mode = e.has_pon_port = false;
	e.primary_xmac_index = 1;
	e.primary_hw_port = 6;
	e.lan_ndev = &lan;
	e.phys_ports[0].ndev = NULL;
	e.multi_wan_ports = 0;
	expect(55, 44, 16);

	puts("-- a RED timeout discards partial queues but keeps byte counters");
	reset();
	fail_at = 5;
	expect_incomplete(5, ZTE_NPU_QOS_TELEM_F_HW_READY);
	CHECK(s.ul_tx_bytes == 100 && s.dl_tx_bytes == 600);
	fail_at = 0;
	next_sample();
	expect(22, 66, 136);
	reset();
	e.multi_wan_ports = BIT(5);
	fail_at = 1;
	expect_incomplete(1, ZTE_NPU_QOS_TELEM_F_HW_READY);
	CHECK(s.ul_tx_bytes == 200 && s.dl_tx_bytes == 400);
	fail_at = 16;
	next_sample();
	expect_incomplete(16, ZTE_NPU_QOS_TELEM_F_HW_READY);

	puts("-- stop mid-poll or during final read, invalidate cache on restart");
	reset();
	e.multi_wan_ports = BIT(5);
	close_after = 1;
	expect_incomplete(1, 0);
	reset();
	e.multi_wan_ports = BIT(5);
	close_after = 9;
	expect_incomplete(9, 0);
	reset();
	e.multi_wan_ports = BIT(5);
	close_after = 16;
	expect_incomplete(16, 0);
	reset();
	expect(22, 66, 136);
	e.qos.telem_epoch++;
	e.qos.telem_hw_open = false;
	nreads = 0;
	expect(0, 0, 0);
	puts("PASSED");
	return 0;
}
"""

with tempfile.TemporaryDirectory() as tmp:
    c = os.path.join(tmp, "test.c")
    exe = os.path.join(tmp, "test.exe" if os.name == "nt" else "test")
    with open(c, "w", encoding="utf-8") as f:
        f.write(defines + PRE + abi + port + shaped + sample + POST)
    flags = ["-std=gnu11", "-Wall", "-Wextra", "-Werror"]
    if os.name != "nt":
        flags += ["-fsanitize=address,undefined", "-fno-sanitize-recover=all"]
    subprocess.run(shlex.split(os.environ.get("CC", "cc")) + flags + ["-o", exe, c], check=True)
    sys.exit(subprocess.run([exe]).returncode)
