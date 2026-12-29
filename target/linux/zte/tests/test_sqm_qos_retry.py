#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Exercise partial SQM REPLACE and retry with the patched flowtable worker.

    python3 target/linux/zte/tests/test_sqm_qos_retry.py <patched kernel tree>

The classifier supplies a temporary Q2 token. Fail the second direction and
let Q2 expire before retry. The first direction must also return to default.
Then exhaust either direction through repeated GC ticks and check backoff.
"""
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile

src = (Path(sys.argv[1]) / "net/netfilter/nf_flow_table_offload.c").read_text(encoding="utf-8")


def function(name):
    return re.search(r"^static \w+ " + name + r"\([^;{}]*?\)\n\{.*?^\}\n",
                     src, re.M | re.S).group()


model = r"""
#undef NDEBUG
#include <assert.h>
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
typedef uint32_t u32;
typedef uint8_t u8;
#define CONFIG_NF_FLOW_TABLE_SQM 1
#define __maybe_unused __attribute__((unused))
#define BIT(n) (1U << (n))
#define READ_ONCE(x) (x)
#define WRITE_ONCE(x, y) ((x) = (y))
#define U32_MAX UINT32_MAX
#define min_t(t, a, b) ((t)(a) < (t)(b) ? (t)(a) : (t)(b))
#define strscpy(a,b,c) ((void)0)
#define spin_lock_bh(l)
#define spin_unlock_bh(l)
#define test_bit(n,p) (*(p) & BIT(n))
#define HZ 100
#define nf_flowtable_time_stamp now
#define nf_flow_timeout_delta(t) ((int32_t)((t) - now))
#define read_pnet(p) (*(p))
#define nf_flowtable_closing(t) false
#define nf_flow_sqm_should_teardown(n,f) false
#define nf_flow_sqm_dir_allow_hw(n,f,d) true
#define flow_offload_teardown(f) ((void)0)
#define flow_offload_stats_account(w,d,s) ((void)0)
#define flow_offload_tuple_del(w,d,s,r) 0
#define nf_flow_hw_sync(f) ((void)0)
#define IS_ERR(r) false
#define __nf_flow_offload_destroy(r) ((void)0)
enum { FLOW_OFFLOAD_DIR_ORIGINAL, FLOW_OFFLOAD_DIR_REPLY, FLOW_OFFLOAD_DIR_MAX };
enum { NF_FLOW_HW_BIDIRECTIONAL, NF_FLOW_TEARDOWN, NF_FLOW_CLOSING,
       NF_FLOW_WANT_DEL, NF_FLOW_HW_DYING };
enum { NF_FLOW_HW_UNTRIED, NF_FLOW_HW_INSTALLED, NF_FLOW_HW_RETRY,
       NF_FLOW_HW_REMOVED, NF_FLOW_HW_QUARANTINED, NF_FLOW_HW_UNSUPPORTED };
struct nf_flow_hw_result { int error; };
struct nf_flow_hw_dir { u32 retry_at, attempts, failures; int error, stats_error; u8 state; };
struct flow_offload {
    struct nf_flow_hw_dir hw[2];
    u32 flags, sqm_qos_token;
    u8 hw_mask;
};
struct net { u32 baseline, expires; };
struct nf_flowtable { struct net *net; };
struct flow_offload_work { struct nf_flowtable *flowtable; struct flow_offload *flow; };
struct flow_stats { u32 pkts; };
struct nf_flow_rule { u32 token; };

#define TEMP_Q2 (BIT(23) | BIT(22) | 2U)
static u32 now, installed[2];
static bool fail_reply;
static u32 exhausted;
#define nf_flow_sqm_qos_token(n,f) (now < (n)->expires ? TEMP_Q2 : (n)->baseline)
#define nf_flow_sqm_sync_needed(n,f) (nf_flow_sqm_qos_token(n,f) != (f)->sqm_qos_token)
#define nf_flow_offload_rule_alloc(n,w,d,r) \
    (&(struct nf_flow_rule){nf_flow_sqm_qos_token(n,(w)->flow)})
#define flow_offload_tuple_add(w,r,d,res,s) install((r)->token, d, res)
static void install(u32 token, int dir, struct nf_flow_hw_result *result)
{
    if (exhausted & BIT(dir)) {
        installed[dir] = UINT32_MAX;
        result->error = -ENOSPC;
    } else if (dir == FLOW_OFFLOAD_DIR_REPLY && fail_reply) {
        installed[dir] = UINT32_MAX;
        result->error = -EIO;
        fail_reply = false;
    } else {
        installed[dir] = token;
    }
}
"""
model += re.search(r"^#define NF_FLOW_HW_RETRY_MAX_SHIFT\s+\d+\n", src, re.M).group()
for fn in ("nf_flow_hw_dir_due", "nf_flow_hw_add_needed", "nf_flow_hw_record",
           "flow_offload_work_add"):
    model += function(fn)
model += r"""
static void test_retry(u32 baseline, bool expire)
{
    struct net net = {.baseline = baseline};
    struct nf_flowtable table = {&net};
    struct flow_offload flow = {.flags = BIT(NF_FLOW_HW_BIDIRECTIONAL)};
    struct flow_offload_work work = {&table, &flow};

    now = 0;
    flow_offload_work_add(&work);
    assert(flow.hw_mask == 3 && flow.sqm_qos_token == baseline);
    net.expires = now + 4 * HZ;
    fail_reply = true;
    flow_offload_work_add(&work);
    assert(flow.hw_mask == 1 && installed[0] == TEMP_Q2);
    assert(flow.hw[1].state == NF_FLOW_HW_RETRY);

    now = expire ? net.expires + 1 : flow.hw[1].retry_at;
    assert(nf_flow_hw_add_needed(&table, &flow));
    flow_offload_work_add(&work);
    assert(flow.hw_mask == 3);
    assert(!nf_flow_hw_add_needed(&table, &flow));
    assert(flow.sqm_qos_token == (expire ? baseline : TEMP_Q2));
    assert(installed[0] == flow.sqm_qos_token && installed[1] == flow.sqm_qos_token);
}

static void test_backoff(int dir)
{
    struct net net = {.baseline = BIT(31) | BIT(22) | 4U};
    struct nf_flowtable table = {&net};
    struct flow_offload flow = {.flags = BIT(NF_FLOW_HW_BIDIRECTIONAL)};
    struct flow_offload_work work = {&table, &flow};
    struct nf_flow_hw_dir *hw = &flow.hw[dir];
    int tick;

    now = 0;
    flow_offload_work_add(&work);
    assert(flow.hw_mask == 3);
    net.expires = 4 * HZ;
    exhausted = BIT(dir);
    flow_offload_work_add(&work);
    assert(flow.hw_mask == BIT(!dir) && installed[!dir] == TEMP_Q2);
    for (tick = 1; tick <= 40; tick++) {
        u32 attempts = hw->attempts, retry_at = hw->retry_at;

        now = tick * HZ;
        if (nf_flow_hw_add_needed(&table, &flow))
            flow_offload_work_add(&work);
        assert(hw->state == NF_FLOW_HW_RETRY);
        if (now < retry_at)
            assert(hw->attempts == attempts && hw->retry_at == retry_at);
        else
            assert(hw->attempts > attempts);
        assert(installed[!dir] == (now < net.expires ? TEMP_Q2 : net.baseline));
    }
    exhausted = 0;
    now = hw->retry_at;
    assert(nf_flow_hw_add_needed(&table, &flow));
    flow_offload_work_add(&work);
    assert(flow.hw_mask == 3 && flow.sqm_qos_token == net.baseline);
    assert(installed[0] == net.baseline && installed[1] == net.baseline);
    assert(!nf_flow_hw_add_needed(&table, &flow));
}

static void test_regular_q2(void)
{
    const u32 normal = BIT(31) | BIT(22) | 4U;
    struct net net = {.baseline = normal};
    struct nf_flowtable table = {&net};
    struct flow_offload flow = {.flags = BIT(NF_FLOW_HW_BIDIRECTIONAL)};
    struct flow_offload_work work = {&table, &flow};

    /* An explicit Q2 rule must retain the ordinary token and peer retry. */
    now = 0;
    flow_offload_work_add(&work);
    net.baseline = BIT(31) | TEMP_Q2;
    fail_reply = true;
    flow_offload_work_add(&work);
    assert(flow.hw_mask == 1 && flow.sqm_qos_token == normal);
    now = flow.hw[1].retry_at;
    flow_offload_work_add(&work);
    assert(flow.hw_mask == 3 && flow.sqm_qos_token == net.baseline);

    /* Ordinary policy changes still permit immediate peer-assisted bind. */
    flow.hw[0].state = NF_FLOW_HW_RETRY;
    flow.hw[0].retry_at = now + HZ;
    flow.hw_mask = BIT(1);
    net.baseline = normal;
    flow_offload_work_add(&work);
    assert(flow.hw_mask == 3 && installed[0] == normal && installed[1] == normal);
}

static void test_no_qos_peer_install(void)
{
    struct net net = {};
    struct nf_flowtable table = {&net};
    struct flow_offload flow = {.flags = BIT(NF_FLOW_HW_BIDIRECTIONAL)};
    struct flow_offload_work work = {&table, &flow};

    /* Preserve the existing immediate peer-assisted install without SQM. */
    now = 0;
    flow.hw[0].state = NF_FLOW_HW_RETRY;
    flow.hw[0].retry_at = HZ;
    assert(nf_flow_hw_add_needed(&table, &flow));
    flow_offload_work_add(&work);
    assert(flow.hw_mask == 3 && !flow.sqm_qos_token);
}

/* At each of five ticks, flip temporary Q2 and independently fail either
 * direction. Then leave the default in place for a full backoff interval. */
static void test_transitions(void)
{
    for (u32 pattern = 0; pattern < BIT(15); pattern++) {
        struct net net = {.baseline = BIT(31) | BIT(22) | 4U};
        struct nf_flowtable table = {&net};
        struct flow_offload flow = {.flags = BIT(NF_FLOW_HW_BIDIRECTIONAL)};
        struct flow_offload_work work = {&table, &flow};

        now = exhausted = 0;
        flow_offload_work_add(&work);
        for (int tick = 0; tick <= 5 + (1 << NF_FLOW_HW_RETRY_MAX_SHIFT); tick++) {
            struct flow_offload prev = flow;
            u32 inputs = tick < 5 ? (pattern >> (3 * tick)) & 7U : 0;
            u32 want;

            now = tick * HZ;
            exhausted = inputs & 3U;
            net.expires = (inputs & 4U) ? now + HZ : 0;
            want = nf_flow_sqm_qos_token(&net, &flow);
            if (nf_flow_hw_add_needed(&table, &flow))
                flow_offload_work_add(&work);
            for (int d = 0; d < FLOW_OFFLOAD_DIR_MAX; d++) {
                /* Without a token change, a newly installed reply can
                 * trigger the existing immediate peer-assisted retry. */
                bool peer = d == 0 && !(prev.hw_mask & BIT(1)) &&
                            (flow.hw_mask & BIT(1)) && prev.sqm_qos_token == want;

                if (prev.hw[d].state == NF_FLOW_HW_RETRY &&
                    now < prev.hw[d].retry_at && !peer)
                    assert(flow.hw[d].attempts == prev.hw[d].attempts);
                if (flow.hw_mask & BIT(d))
                    assert(installed[d] == want);
            }
        }
        assert(flow.hw_mask == 3 && flow.sqm_qos_token == net.baseline);
        assert(!nf_flow_hw_add_needed(&table, &flow));
    }
}

int main(void)
{
    test_retry(BIT(31) | BIT(22) | 4U, false);
    test_retry(BIT(31) | BIT(22) | 4U, true);
    test_retry(0, true);
    test_retry(BIT(31) | TEMP_Q2, true);
    test_regular_q2();
    test_backoff(FLOW_OFFLOAD_DIR_ORIGINAL);
    test_backoff(FLOW_OFFLOAD_DIR_REPLY);
    test_no_qos_peer_install();
    test_transitions();
    puts("SQM partial REPLACE and retry OK");
}
"""

with tempfile.TemporaryDirectory() as tmp:
    c = Path(tmp) / "test.c"
    exe = Path(tmp) / ("test.exe" if os.name == "nt" else "test")
    c.write_text(model, encoding="utf-8")
    subprocess.run(shlex.split(os.environ.get("CC", "cc")) +
                   ["-std=gnu11", "-Wall", "-Wextra", "-Werror", str(c), "-o", str(exe)],
                   check=True)
    subprocess.run([str(exe)], check=True)
