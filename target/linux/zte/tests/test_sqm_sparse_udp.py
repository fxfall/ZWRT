#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Test paired hardware deltas with the actual patched classifier.

    python3 target/linux/zte/tests/test_sqm_sparse_udp.py <patched kernel tree>
"""
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile

root = Path(sys.argv[1]) / "net/netfilter"
src = (root / "nf_flow_table_sqm.c").read_text(encoding="utf-8")
offload = (root / "nf_flow_table_offload.c").read_text(encoding="utf-8")


def function(name, text=src):
    return re.search(r"^\w[^;{}]*?\b" + name + r"\([^;{}]*?\)\n\{.*?^\}\n",
                     text, re.M | re.S).group()


# Both paths must request the same queue or REPLACE can leave stale actions.
for caller in ("nf_flow_sqm_qos_token", "nf_flow_sqm_rule_actions"):
    assert "mark_explicit = nf_sqm_hw_queue(" in function(caller)
work = function("flow_offload_work_stats", offload)
assert work.index("flow_offload_stats_account(") < work.index("nf_flow_sqm_sample_udp(")
assert "offload->cmd == FLOW_CLS_STATS" in work

model = r"""
#undef NDEBUG
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
typedef uint64_t u64;
typedef uint32_t u32;
typedef uint16_t u16;
typedef uint8_t u8;
#define BIT(n) (1U << (n))
#define READ_ONCE(x) (x)
#define WRITE_ONCE(x, y) ((x) = (y))
#define rcu_read_lock()
#define rcu_read_unlock()
#define rcu_dereference(x) (x)
#define rcu_dereference_raw(x) (x)
#define unlikely(x) (x)
#define NF_SQM_MAX_FLOW_CAPS 1
#define nf_sqm_hw_dscp6_supported() false
#define nf_sqm_ds_bt_plcr_active(s, mode) false
#define nf_sqm_ds_bulk_plcr_active(s, mode) false
#define nf_sqm_flow_queue(s, f, fl, m) 4U
#define nf_ct_net(ct) (&net)
#define atomic64_inc(p) (++*(p))
#define time_before(a, b) time_after(b, a)
#define time_after(a, b) ((long)((b) - (a)) < 0)
#define min_t(t, a, b) ((t)(a) < (t)(b) ? (t)(a) : (t)(b))
#define ntohs(x) (x)
#define IPPROTO_UDP 17
#define IP_CT_DIR_ORIGINAL 0
#define FLOW_OFFLOAD_DIR_ORIGINAL 0
#define FLOW_OFFLOAD_DIR_REPLY 1
#define FLOW_OFFLOAD_DIR_MAX 2
#define NF_SQM_MAC_POL_NONE 0
static unsigned long jiffies;
struct flow_stats { u64 pkts, bytes; bool used_hw_stats_valid; };
struct nf_conntrack_tuple {
    struct { int protonum; struct { struct { u16 port; } udp; } u; } src, dst;
};
struct nf_conn {
    u32 mark;
    struct { struct nf_conntrack_tuple tuple; } tuplehash[2];
};
struct flow_offload {
    struct nf_conn *ct;
    unsigned long sqm_probe_ts;
    u8 sqm_probe_polls, sqm_hw_demoted, sqm_mac_pol_applied, hw_mask;
    u16 sqm_cap_id, sqm_cap_cookie;
    u8 sqm_mac_slot;
    bool sqm_hw_probe;
};
struct nf_sqm_flow_cap { bool used; u16 cookie; u32 gen; };
struct nf_sqm_net {
    bool enabled, sparse_udp;
    u32 sigs_count, domains_count, udp_game_max_pps;
    u64 sparse_udp_promotions;
    unsigned long sparse_reset;
    struct nf_sqm_flow_cap flow_caps[NF_SQM_MAX_FLOW_CAPS];
    u8 wash_dscp_up, wash_dscp_down, ds_bt_mode;
    u64 pcq_up_pir_bytes_ps, pcq_down_pir_bytes_ps, ds_bt_rate_bytes_ps, ds_bulk_rate_bytes_ps;
    u32 policy_gen;
};
static struct nf_sqm_net sqm = {.enabled = true, .sparse_udp = true, .sigs_count = 1,
                                .udp_game_max_pps = 450};
static struct net { struct { struct nf_sqm_net *sqm; } ft; } net = {{&sqm}};
static struct nf_conn ct;
static struct flow_offload flow = {.ct = &ct, .sqm_hw_probe = true, .hw_mask = 3};
static struct flow_stats stats[2] = {{20, 2000, true}, {30, 3000, true}};
"""

model += re.search(r"^#define NF_SQM_MARK_L7_DROP[^\n]*\n", src, re.M).group()
model += src[src.index("#define NF_SQM_MARK_PREFIX_MASK"):src.index("enum nf_sqm_hi_stage")]
model += function("nf_sqm_decode_mark")
for fn in ("nf_sqm_split_active", "nf_sqm_mark_is_explicit", "nf_sqm_encode_final_mark"):
    model += function(fn)
model += src[src.index("#define NF_SQM_SPARSE_POLLS"):src.index("bool nf_flow_sqm_hw_poll_fast")]
model += function("nf_flow_sqm_qos_token")
model += r"""
static int queue(void)
{
    u8 q = ct.mark & NF_SQM_QUEUE_MASK;
    return nf_sqm_hw_queue(&sqm, &flow, ct.mark, ct.mark & NF_SQM_FLAGS_MASK, &q) ? q : -1;
}

static void sample(int expected)
{
    u32 mark = ct.mark;
    jiffies += HZ;
    nf_flow_sqm_sample_udp(&flow, stats);
    assert(ct.mark == mark);
    if (queue() != expected)
        fprintf(stderr, "tick %lu: expected %d, got %d (polls %u)\n",
                jiffies, expected, queue(), flow.sqm_probe_polls);
    assert(queue() == expected);
}

#define veto(field, value) do { \
    __typeof__(field) saved = field; \
    field = value; assert(queue() == -1); field = saved; \
} while (0)

"""
# Exercise the live config commit path, including omission on legacy uploads.
cfg = function("nf_sqm_cmd_config")
start = cfg.index("if (((st.mask & BIT(NF_SQM_CFG_SPARSE_UDP))")
end = cfg.index("if (st.mask & BIT(NF_SQM_CFG_ACK_RATIO))", start)
model += "#define IFNAMSIZ 16\ntypedef int32_t s32;\n"
model += src[src.index("enum nf_sqm_cfg_bit {"):src.index("static noinline int nf_sqm_cmd_config")]
model += r"""
static bool apply(struct nf_sqm_net *sqm, struct nf_sqm_cfg_stage st)
{
    bool bump_policy = false;
"""
model += cfg[start:end]
model += r"""
    return bump_policy;
}

int main(void)
{
    struct nf_conntrack_tuple *t = &ct.tuplehash[0].tuple;
    u32 def = nf_sqm_encode_final_mark(4, 0, NF_SQM_FIN_ECT);

    t->dst.protonum = IPPROTO_UDP;
    t->src.u.udp.port = 1024;
    t->dst.u.udp.port = 32000;
    ct.mark = def;
    /* With the option off, probes do not collect sparse samples. Even
     * explicit Q2 keeps the same regular token as before this feature. */
    sqm.sparse_udp = false;
    for (int i = 0; i < 4; i++) {
        sample(-1);
        assert(!flow.sqm_probe_polls && !flow.sqm_probe_ts && !sqm.sparse_udp_promotions);
        assert(nf_flow_sqm_qos_token(&net, &flow) == (BIT(31) | BIT(22) | 4U));
    }
    ct.mark = nf_sqm_encode_final_mark(2, NF_SQM_F_PINNED, 0);
    sample(2);
    assert(nf_flow_sqm_qos_token(&net, &flow) == (BIT(31) | BIT(23) | BIT(22) | 2U));
    ct.mark = def;
    sqm.sparse_udp = true;
    /* A wrap between the two samples must not reset the window. */
    sqm.sparse_reset = jiffies = flow.sqm_probe_ts = 0UL - HZ - 1;
    sample(-1); sample(2); sample(2);
    assert(sqm.sparse_udp_promotions == 1);
    assert(nf_flow_sqm_qos_token(&net, &flow) == (BIT(23) | BIT(22) | 2U));
    /* Off and on between polls, in the same tick as the last good sample. */
    struct nf_sqm_cfg_stage on = {.mask = BIT(NF_SQM_CFG_SPARSE_UDP), .sparse_udp = 1};
    struct nf_sqm_cfg_stage off = {.mask = BIT(NF_SQM_CFG_SPARSE_UDP)};
    struct nf_sqm_cfg_stage pps = {.mask = BIT(NF_SQM_CFG_UDP_GAME_PPS),
                                   .udp_game_max_pps = 450};
    assert(!apply(&sqm, on) && !apply(&sqm, pps) && queue() == 2);
    assert(apply(&sqm, off) && queue() == -1);
    assert(nf_flow_sqm_qos_token(&net, &flow) == (BIT(31) | BIT(22) | 4U));
    assert(apply(&sqm, on) && queue() == -1);
    sample(-1); sample(2);
    assert(sqm.sparse_udp_promotions == 2);
    /* Tighten the rate between samples: the straddling window is unusable. */
    jiffies += HZ / 4;
    pps.udp_game_max_pps = 49;
    assert(apply(&sqm, pps) && queue() == -1);
    sample(-1); sample(-1);
    jiffies += HZ / 4;
    pps.udp_game_max_pps = 450;
    assert(apply(&sqm, pps));
    sample(-1); sample(-1); sample(2);
    assert(sqm.sparse_udp_promotions == 3);
    /* Invalidate a single qualifying sample too. */
    assert(apply(&sqm, (struct nf_sqm_cfg_stage){.mask = BIT(NF_SQM_CFG_ENABLED)}));
    assert(!sqm.sparse_udp && apply(&sqm, on));
    sample(-1);
    assert(apply(&sqm, off) && apply(&sqm, on));
    sample(-1); sample(2);
    assert(sqm.sparse_udp_promotions == 4);
    veto(sqm.enabled, false);
    veto(sqm.sparse_udp, false);
    veto(sqm.sigs_count, 0);
    veto(sqm.udp_game_max_pps, 0);
    veto(flow.sqm_hw_probe, false);
    veto(flow.sqm_mac_pol_applied, 1);
    veto(flow.sqm_cap_id, 1);
    veto(flow.sqm_hw_demoted, 1);
    veto(t->dst.protonum, 6);
    veto(t->dst.u.udp.port, 443);
    veto(t->src.u.udp.port, 1023);
    veto(ct.mark, 0);
    veto(ct.mark, def | NF_SQM_FIN_BULK);
    veto(ct.mark, def | NF_SQM_F_EXEMPT);
    for (int i = 0; i < 8; i++) {
        ct.mark = nf_sqm_encode_final_mark(i, NF_SQM_F_PINNED, 0);
        sample(i);
    }
    ct.mark = def;
    sample(-1); sample(2);
    stats[1].bytes = 30 * 257;
    sample(-1);
    stats[1].bytes = 30 * 256;
    sample(-1); sample(2);
    for (int mask = 0; mask < 3; mask++) {
        flow.hw_mask = mask;
        sample(-1); /* Even valid final deltas cannot seed a replacement. */
        flow.hw_mask = 3;
        sample(-1); sample(-1); sample(2);
    }
    for (int d = 0; d < 2; d++) {
        struct flow_stats saved = stats[d];
        u64 promotions = sqm.sparse_udp_promotions;

        stats[d].used_hw_stats_valid = false;
        sample(-1); sample(-1);
        /* A failed read retained 30 x 100 B. The next poll only had
         * 2 x 1500 B, but its combined mean still passes the size test. */
        stats[d] = (struct flow_stats){32, 6000, true};
        sample(-1);
        stats[d] = saved;
        sample(-1);
        assert(sqm.sparse_udp_promotions == promotions);
        sample(2);
        assert(sqm.sparse_udp_promotions == promotions + 1);

        /* A valid idle read advances the baseline, so no extra wait. */
        stats[d] = (struct flow_stats){0, 0, true};
        sample(-1);
        stats[d] = saved;
        sample(-1); sample(2);
    }
    jiffies += 4 * HZ + 1;
    assert(queue() == -1);
    sample(-1); sample(-1); sample(2);
    sqm.sparse_udp = false;
    sample(-1);
    sqm.sparse_udp = true;
    sample(-1); sample(2);

    for (int d = 0; d < 2; d++) {
        stats[d] = (struct flow_stats){0, 0, true};
        sample(-1);
        stats[d] = (struct flow_stats){UINT64_MAX, UINT64_MAX, true};
        sample(-1);
        stats[d] = (struct flow_stats){64, 16384, true};
    }
    assert(nf_sqm_sparse_window(stats, HZ, 128));
    assert(!nf_sqm_sparse_window(stats, HZ, 127));
    assert(!nf_sqm_sparse_window(stats, HZ / 2, 450));
    assert(!nf_sqm_sparse_window(stats, HZ / 2 - 1, 450));
    assert(nf_sqm_sparse_window(stats, 3 * HZ + 1, 450));
    assert(!nf_sqm_sparse_window(stats, 4 * HZ + 1, 450));
    stats[0].pkts++;
    stats[0].bytes++;
    assert(!nf_sqm_sparse_window(stats, HZ, 450));
    assert(nf_sqm_sparse_window(stats, 2 * HZ, 450));
    printf("SQM sparse UDP OK (HZ=%d)\n", HZ);
}
"""

with tempfile.TemporaryDirectory() as tmp:
    c = Path(tmp) / "test.c"
    exe = Path(tmp) / ("test.exe" if os.name == "nt" else "test")
    c.write_text(model, encoding="utf-8")
    for hz in (100, 250, 1000):
        subprocess.run(shlex.split(os.environ.get("CC", "cc")) +
                       ["-std=gnu11", "-Wall", "-Wextra", "-Werror", f"-DHZ={hz}",
                        str(c), "-o", str(exe)], check=True)
        subprocess.run([str(exe)], check=True)
