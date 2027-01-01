# SPDX-License-Identifier: GPL-2.0-only
"""Inject SDT1 delete errors into the live FDB/MDB flush and replay paths."""
import argparse
import os
from pathlib import Path
import shlex
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path, help='path to package/kernel/nnp/src')
src = parser.parse_args().source
c = (src / 'nnp_kmod.c').read_text(encoding='utf8')
h = (src / 'nnp_kmod.h').read_text(encoding='utf8')


def section(text, start, stop):
    a = text.index(start)
    return text[a:text.index(stop, a)]


def function(start):
    return section(c, start, '\n}') + '\n}\n'


code = r'''
#include <assert.h>
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "nnp_zcam5120.h"
typedef uint8_t u8;
typedef uint16_t u16;
typedef uint32_t u32;
typedef uint64_t u64;
#define ARRAY_SIZE(a) (sizeof(a) / sizeof((a)[0]))
#define READ_ONCE(v) (v)
#define BIT_ULL(n) (1ULL << (n))
#define HZ 100UL
#define time_after(a, b) ((long)((b) - (a)) < 0)
static unsigned long jiffies = 100UL;
#define ether_addr_equal(a,b) (!memcmp((a), (b), 6))
#define hweight64(v) __builtin_popcountll(v)
#define __ffs64(v) __builtin_ctzll(v)
struct nnp_driver { bool fw_loaded; unsigned l2_fdb_installed; };
struct list_head { int unused; };
struct work_struct { int unused; };
typedef int seqlock_t;
typedef int spinlock_t;
struct nnp_priv { bool has_pon_port; u8 pon_hw_port; };
struct nnp_kmod_priv {
    struct nnp_driver *v2_drv;
    struct nnp_priv base;
'''
code += section(h, 'int l2_br_ifindex;', 'u32 profile_switches;')
code += section(h, 'bool l2_fdb_work_busy;', '/* ZX279201A FTTR')
code += '};\n'
code += section(c, 'struct nnp_l2_fdb_event {', '\n};') + '\n};\n'
code += r'''
static struct nnp_driver drv;
static struct nnp_kmod_priv dev;
static int del_rc, add_rc;
static unsigned freed, deletes, writes, deletes_by_vid[4096];
static const u8 mac[] = {2, 0, 0, 0, 0, 1};
static const u8 group[] = {1, 0, 94, 0, 0, 3};
#define unicast dev.l2_fdb_shadow[0]
#define multicast dev.mdb_shadow[0]
#define nnp_ft_stat_slot_free_locked(d, id) do { assert((id) == 7); ++freed; } while (0)
#define nnp_ft_stat_slot_alloc_locked(d, id, base) (*(id) = 7, *(base) = 123, NNP_SE_FAST_STAT_KEY0(7))
#define nnp_kmod_sync_l2_bridge_ports_locked(d) assert(false)
static int nnp_pon_resolve_l2b_uplink(struct nnp_priv *priv, u16 vid,
                                      u16 *qid9, u16 *gem, u8 *pcp, bool *rx_only)
{
    assert(priv == &dev.base && vid == 100);
    *qid9 = 0x12a;
    *gem = 0x234;
    *pcp = 3;
    *rx_only = false;
    return 0;
}
static int nnp_drv_l2_fdb_del(struct nnp_driver *d, const struct nnp_l2_fdb_spec *s)
{
    struct nnp_l2_fdb_spec loc = *s;
    struct nnp_sdt1_l2_fdb_val val;
    u8 key[8];
    /* Mirror nnp_drv_l2_fdb_del's placeholder port, then use the real
     * compiler: an ordinary unicast spec rejects multicast destinations. */
    if (!loc.dst_port6)
        loc.dst_port6 = 1;
    assert(nnp_compile_sdt1_l2_fdb(&loc, 0, key, &val) == 0);
    assert(s->is_mc2uc == !!(s->dmac[0] & 1));
    assert(d == &drv && drv.fw_loaded);
    assert(ether_addr_equal(s->dmac, mac) || ether_addr_equal(s->dmac, group));
    ++deletes;
    ++deletes_by_vid[s->vid12];
    return del_rc;
}
static int nnp_drv_l2_fdb_upsert_lru(struct nnp_driver *d, const struct nnp_l2_fdb_spec *s)
{
    struct nnp_sdt1_l2_fdb_val val;
    u8 key[8];
    assert(d == &drv && drv.fw_loaded && s->dst_port6 == (s->pon_uplink ? 6 : 4));
    assert(nnp_compile_sdt1_l2_fdb(s, 0, key, &val) == 0);
    assert(s->is_mc2uc || s->stat_slot == NNP_SE_FAST_STAT_KEY0(7));
    ++writes;
    return add_rc;
}
'''
if 'nnp_l2_drop_key_locked(' in c:
    code += r'''
static const void *memchr_inv(const void *p, int value, size_t len)
{
    const u8 *b = p;
    for (size_t i = 0; i < len; ++i)
        if (b[i] != value)
            return b + i;
    return NULL;
}
'''
    code += section(c, 'static int nnp_l2_br_snap_find(', 'static bool nnp_l2_br_new_vid_used(')
code += section(c, 'static void nnp_l2_fdb_clear_slot_locked(', '/*\n * Seed ')
code += section(c[c.rindex('static void nnp_l2_fdb_flush_port_locked('):],
    'static void nnp_l2_fdb_flush_port_locked(', 'void nnp_kmod_flush_port_l2_fdb(')
code += function('static int nnp_l2b_h_find_by_br_vid_locked(')
code += function('static int nnp_l2_bridge_find_locked(')
code += function('static bool nnp_l2_shadow_vid_busy_locked(')
code += function('static bool nnp_l2_bridge_vid_allowed_locked(')
code += function('static void nnp_l2_fdb_apply_one_locked(')
# Exercise the same group keys through flush, IGMP leave and age expiry.
if 'static bool nnp_l2b_h_mcast_join_locked(' in c:
    code += function('static bool nnp_l2b_h_mcast_join_locked(')
if 'static void nnp_l2b_h_mcast_forget_locked(' in c:
    code += function('static void nnp_l2b_h_mcast_forget_locked(')
code += function('static void nnp_l2b_h_mcast_flush_locked(')
code += function('u32 nnp_kmod_flush_pon_l2b_locked(')
if 'static void nnp_l2b_h_retire_removed_locked(' in c:
    code += function('static void nnp_l2b_h_retire_removed_locked(')
# Run the real retirement call site before the seqlock publishes the new map.
sync = function('static bool nnp_kmod_sync_l2b_h_locked(')
code += r'''
static void before_publish(struct nnp_kmod_priv *vpriv)
{
    bool changed = false;
'''
code += sync.rsplit('rcu_read_unlock();', 1)[1].split('write_seqlock_irqsave(', 1)[0]
code += r'''
    (void)changed;
}
'''
code += section(c, 'struct nnp_l2b_h_igmp_ev {', '\n};') + '\n};\n'
code += r'''
struct net_device { int ifindex; bool master, snooping; };
static struct net_device bridge;
static int init_net;
static bool rcu_held;
#define rcu_read_lock() do { assert(!rcu_held); rcu_held = true; } while (0)
#define rcu_read_unlock() do { assert(rcu_held); rcu_held = false; } while (0)
#define netif_is_bridge_master(br) ((br)->master)
#define br_multicast_enabled(br) ((br)->snooping)
static struct net_device *dev_get_by_index_rcu(const int *net, int ifindex)
{
    assert(rcu_held && net == &init_net);
    return bridge.ifindex == ifindex ? &bridge : NULL;
}
static void igmp_event(struct nnp_kmod_priv *vpriv, const struct nnp_l2b_h_igmp_ev *ev)
{
'''
worker = function('static void nnp_l2b_h_igmp_work_fn(')
check = '/* If standard Linux bridge IGMP snooping'
code += section(worker, 'struct nnp_l2_fdb_spec spec;', check)
code += section(worker, check, '\nnext_ev:')
mcast_loop = 'for (i = 0U; i < NNP_L2B_H_MCAST_MAX; ++i)'
code += r'''
next_ev:
    assert(!rcu_held);
}
static void igmp_expire(struct nnp_kmod_priv *vpriv)
{
    unsigned int i;
    (void)nnp_l2_retry_flushes_locked(vpriv);
'''
code += section(c[c.index('/* RFC 2236 Group Membership Interval'):],
                mcast_loop, '\n\t\tmutex_unlock(')
code += r'''
}
static void notify_group(struct nnp_kmod_priv *vpriv, u64 pm, unsigned nw_cnt)
{
    int match = 0;
    int l2b_h_idx = nnp_l2b_h_find_by_br_vid_locked(vpriv, multicast.br_ifindex, 10);
    bool is_pon_mc = l2b_h_idx >= 0;
    u8 mc_vlan_op = 0;
    u16 mc_egress_tci = 0;
    struct nnp_l2_fdb_spec spec = { .vid12 = multicast.vid12 };
    memcpy(spec.dmac, group, 6);
    multicast.port_mask = pm;
    multicast.non_wired_ifidx[0] = nw_cnt ? 11 : 0;
'''
code += section(c, 'if (hweight64(pm) == 1U && nw_cnt == 0U &&',
                '\n\t\t\t\t}\n\t\t\t}\n\t\t\tmutex_unlock(')
code += r'''
}

static void seed(u16 vid)
{
    memset(&dev, 0, sizeof(dev));
    drv = (struct nnp_driver){ .fw_loaded = true, .l2_fdb_installed = 1 };
    dev.v2_drv = &drv;
    dev.l2_br_ifindex = 1;
    dev.l2_bridges[0].active = dev.l2_bridges[0].is_primary = true;
    dev.l2_bridges[0].br_ifindex = 1;
    unicast.active = unicast.has_stat = true;
    unicast.stat_id = 7;
    unicast.vid12 = unicast.br_raw_vid = vid;
    unicast.br_ifindex = 1;
    unicast.hw_port = NNP_NNP_FTTR_UNI_PORT;
    unicast.ifindex = 9;
    memcpy(unicast.dmac, mac, 6);
    multicast.vid12 = vid;
    multicast.br_ifindex = 1;
    memcpy(multicast.addr, group, 6);
    memset(deletes_by_vid, 0, sizeof(deletes_by_vid));
    deletes = writes = freed = add_rc = 0;
    del_rc = -EIO;
}

static void flush(unsigned which)
{
    switch (which) {
    case 0: nnp_l2_fdb_flush_bridge_locked(&dev, 1); break;
    case 1: nnp_l2_fdb_flush_ifindex_locked(&dev, 9); break;
    case 2: nnp_l2_fdb_flush_port_locked(&dev, NNP_NNP_FTTR_UNI_PORT); break;
    case 3: nnp_l2_fdb_flush_all_locked(&dev); break;
    default: assert(false);
    }
}

static void capacity(bool full)
{
    struct nnp_l2_fdb_event ev = {
        .is_add = true, .br_ifindex = 1, .ifindex = 8,
        .hw_port = 4, .vid12 = 23, .br_raw_vid = 23
    };
    seed(23);
    memcpy(ev.dmac, mac, 6);
    if (full) {
        for (unsigned i = 1; i < ARRAY_SIZE(dev.l2_fdb_shadow); ++i) {
            dev.l2_fdb_shadow[i].active = true;
            dev.l2_fdb_shadow[i].vid12 = 23 + i;
        }
        ev.dmac[5] = 2;
    } else {
        /* Matching key without a stat. The tentative new slot is ours
         * to release on error, but its old destination stays live. */
        unicast.has_stat = false;
    }
    add_rc = -EIO;
    nnp_l2_fdb_apply_one_locked(&dev, &ev);
    assert(unicast.active && unicast.has_stat == full && unicast.hw_port == 56);
    assert(ether_addr_equal(unicast.dmac, mac));
    assert(writes == !full && freed == !full && !deletes);
}

/* A wireless move must retire both directions of the translated SDT1
 * key. A failing hardware delete retains the corresponding stat slot. */
static void translated_move(bool primary)
{
    struct nnp_l2_fdb_event ev = {
        .br_ifindex = 1, .ifindex = 12, .hw_port = 6, .is_pon = true,
        .is_add = true, .subif_vid = 100
    };
    typeof(dev.l2_fdb_shadow[0]) *uplink = &dev.l2_fdb_shadow[1];

    seed(100);
    if (primary) {
        dev.l2b_h_vlans[0].active = true;
        dev.l2b_h_vlans[0].br_ifindex = 1;
        dev.l2b_h_vlans[0].pon_vid = 100;
        dev.l2b_h_vlans[0].br_vid = dev.l2b_h_vlans[0].lan_key_vid = 10;
        dev.l2b_h_vlans[0].tagged_lan_hp_mask = BIT_ULL(4);
        ev.br_raw_vid = ev.vid12 = 10;
    } else {
        dev.l2_bridges[0].is_primary = false;
        dev.l2_bridges[0].is_pon_br = dev.l2_bridges[0].subif_only = true;
        dev.l2_bridges[0].pon_vid12 = 100;
        dev.l2_bridges[0].lan_subif_vid12 = 10;
    }
    unicast.hw_port = 4;
    unicast.br_raw_vid = ev.br_raw_vid;
    unicast.has_stat = false;
    memcpy(ev.dmac, mac, 6);
    nnp_l2_fdb_apply_one_locked(&dev, &ev);
    assert(writes == 1 && !deletes && uplink->active && uplink->pon_uplink);
    assert(uplink->vid12 == 10 && uplink->vlan_op == 3 &&
           uplink->egress_tci16 == ((3U << 13) | 100U) &&
           uplink->pon_gem_id16 == 0x234 && uplink->pon_qid9 == 0x12a);
    ev.any_port = true;
    ev.is_add = ev.is_pon = false;
    ev.subif_vid = ev.hw_port = 0;
    nnp_l2_fdb_apply_one_locked(&dev, &ev);
    assert(deletes == 2 && deletes_by_vid[100] == 1 && deletes_by_vid[10] == 1);
    assert(unicast.active && uplink->active && uplink->has_stat && !freed);
    del_rc = primary ? 0 : -ENOENT;
    assert(nnp_l2_retry_flushes_locked(&dev));
    assert(deletes == 4 && deletes_by_vid[100] == 2 && deletes_by_vid[10] == 2);
    assert(!unicast.active && !uplink->active && !dev.l2_flush_pending && freed == 1);
}

static void pon_cleanup(u8 port)
{
    seed(23);
    unicast.hw_port = dev.base.pon_hw_port = port;
    unicast.pon_uplink = true;
    dev.l2_fdb_shadow[1] = unicast;
    dev.l2_fdb_shadow[1].hw_port = 4;
    dev.l2_fdb_shadow[1].vid12 = 24;
    dev.l2_fdb_shadow[1].has_stat = dev.l2_fdb_shadow[1].pon_uplink = false;
    assert(!nnp_kmod_flush_pon_l2b_locked(&dev) && !deletes);
    dev.base.has_pon_port = true;
    /* An attempted delete is not yet an eviction. */
    assert(!nnp_kmod_flush_pon_l2b_locked(&dev));
    assert(deletes == 1 && unicast.active && unicast.has_stat && !freed);
    del_rc = port ? 0 : -ENOENT;
    assert(nnp_kmod_flush_pon_l2b_locked(&dev) == 1);
    assert(!unicast.active && freed == 1 && dev.l2_fdb_shadow[1].active);
    assert(!nnp_kmod_flush_pon_l2b_locked(&dev) && deletes == 2);
}

static struct nnp_l2b_h_igmp_ev seed_igmp(void)
{
    struct nnp_l2b_h_igmp_ev ev = {
        .is_join = true, .br_ifindex = 1, .br_vid = 10,
        .pon_vid = 100, .dst_hw_port = 4
    };
    seed(100);
    memcpy(ev.dmac, group, 6);
    bridge = (struct net_device){ .ifindex = 1, .master = true };
    dev.l2b_h_vlans[0].active = true;
    dev.l2b_h_vlans[0].sole_lan_ifindex = 9;
    dev.l2b_h_vlans[0].sole_lan_hp = ev.dst_hw_port;
    dev.l2b_h_vlans[0].br_ifindex = 1;
    dev.l2b_h_vlans[0].pon_vid = 100;
    dev.l2b_h_vlans[0].br_vid = 10;
    return ev;
}

static struct nnp_l2b_h_igmp_ev igmp_join(void)
{
    struct nnp_l2b_h_igmp_ev ev = seed_igmp();

    igmp_event(&dev, &ev);
    assert(dev.l2b_h_mcast[0].active && writes == 1);
    ev.is_join = false;
    return ev;
}

static void igmp_cleanup(unsigned path, bool rejoin, int join_rc)
{
    struct nnp_l2b_h_igmp_ev ev = igmp_join();

    if (path == 2) {
        jiffies += 260UL * HZ;
        igmp_expire(&dev);
        assert(!deletes && dev.l2b_h_mcast[0].active);
        ++jiffies;
    }
    if (path == 0)
        nnp_l2b_h_mcast_flush_locked(&dev);
    else if (path == 1)
        igmp_event(&dev, &ev);
    else
        igmp_expire(&dev);
    assert(deletes == 1 && deletes_by_vid[100] == 1 && dev.l2b_h_mcast[0].active);
    assert(nnp_l2_vid_retiring_locked(&dev, 100));
    if (rejoin) {
        ev.is_join = true;
        add_rc = join_rc;
        igmp_event(&dev, &ev);
        assert(writes == 2 && dev.l2b_h_mcast[0].active);
    }
    /* A failed flush/leave is due at the next tick, even for a fresh
     * group. Only a successful JOIN may supersede that pending delete. */
    del_rc = path == 1 ? -ENOENT : 0;
    igmp_expire(&dev);
    if (rejoin && !join_rc) {
        assert(deletes == 1 && dev.l2b_h_mcast[0].active);
        jiffies += 260UL * HZ + 1;
        igmp_expire(&dev);
    }
    assert(deletes == 2 && deletes_by_vid[100] == 2 && !dev.l2b_h_mcast[0].active);
}

static void igmp_retry_limit(void)
{
    struct nnp_l2b_h_igmp_ev ev = igmp_join();

    igmp_event(&dev, &ev);
    assert(deletes == 1 && dev.l2b_h_mcast[0].active);
    jiffies += 260UL * HZ + 1;
    for (unsigned i = 1; i < NNP_L2_FLUSH_ATTEMPTS; ++i) {
        igmp_expire(&dev);
        assert(deletes == i + 1);
    }
    for (unsigned i = 0; i < 20; ++i)
        igmp_expire(&dev);
    assert(deletes == NNP_L2_FLUSH_ATTEMPTS && dev.l2b_h_mcast[0].active);
    del_rc = -ENOENT;
    nnp_l2b_h_mcast_flush_locked(&dev);
    assert(deletes == NNP_L2_FLUSH_ATTEMPTS + 1 && !dev.l2b_h_mcast[0].active);
}

/* Enabling bridge snooping transfers this key to PORT_MDB. A queued
 * deletion from the earlier Q5 subscriber must leave the new owner alone. */
static void igmp_to_mdb(void)
{
    struct nnp_l2b_h_igmp_ev ev = igmp_join();

    igmp_event(&dev, &ev);
    assert(deletes == 1 && dev.l2b_h_mcast[0].active);
    multicast.active = true;
    add_rc = -EIO;
    notify_group(&dev, BIT_ULL(4), 0);
    assert(writes == 2 && dev.l2b_h_mcast[0].active);
    add_rc = 0;
    notify_group(&dev, BIT_ULL(4), 0);
    assert(writes == 3 && !dev.l2b_h_mcast[0].active);
    assert(multicast.pon_mcast && multicast.vlan_op == 3 && multicast.egress_tci16 == 10);
    del_rc = 0;
    jiffies += 260UL * HZ + 1;
    igmp_expire(&dev);
    assert(deletes == 1 && multicast.active);
    notify_group(&dev, 0, 0);
    assert(deletes == 2 && !multicast.active);
}

/* The final PORT_MDB deletion may still be pending after bridge
 * snooping is disabled and the Q5 subscriber takes over. */
static void mdb_to_igmp(bool accepted)
{
    struct nnp_l2b_h_igmp_ev ev = seed_igmp();

    multicast.active = true;
    notify_group(&dev, BIT_ULL(4), 0);
    notify_group(&dev, 0, 0);
    assert(deletes == 1 && multicast.active && multicast.flush_failures);
    add_rc = accepted ? 0 : -EIO;
    igmp_event(&dev, &ev);
    assert(writes == 2 && dev.l2b_h_mcast[0].active == accepted);
    del_rc = 0;
    igmp_expire(&dev);
    assert(!multicast.active && deletes == (accepted ? 1U : 2U));
    assert(dev.l2b_h_mcast[0].active == accepted);
    nnp_l2b_h_mcast_flush_locked(&dev);
    assert(deletes == 2 && !dev.l2b_h_mcast[0].active);
}

static void mdb_owner(void)
{
    struct nnp_l2b_h_igmp_ev ev = seed_igmp();

    multicast.active = true;
    multicast.br_ifindex = 2;
    igmp_event(&dev, &ev);
    assert(!writes && multicast.active && !dev.l2b_h_mcast[0].active);
    multicast.br_ifindex = 1;
    multicast.port_mask = BIT_ULL(4);
    igmp_event(&dev, &ev);
    assert(!writes && multicast.port_mask == BIT_ULL(4));
    multicast.port_mask = 0;
    multicast.non_wired_ifidx[0] = 11;
    igmp_event(&dev, &ev);
    assert(!writes && multicast.non_wired_ifidx[0] == 11);
    /* A different VID is a different owner even on the same group. */
    multicast.vid12 = 101;
    igmp_event(&dev, &ev);
    assert(writes == 1 && dev.l2b_h_mcast[0].active && multicast.active);
    assert(!deletes && multicast.non_wired_ifidx[0] == 11);
}

static void igmp_to_cpu(bool fail)
{
    struct nnp_l2b_h_igmp_ev ev = igmp_join();

    igmp_event(&dev, &ev);
    assert(deletes == 1 && dev.l2b_h_mcast[0].active);
    /* A wired and a wireless listener need CPU replication. The MDB
     * owns any further retry, even if the initial delete failed. */
    multicast.active = true;
    del_rc = fail ? -EIO : 0;
    notify_group(&dev, BIT_ULL(4), 1);
    assert(deletes == 2 && !dev.l2b_h_mcast[0].active);
    assert(multicast.active && multicast.flush_failures == fail);
    del_rc = 0;
    igmp_expire(&dev);
    assert(deletes == 2U + fail && multicast.active && !multicast.flush_failures);
    assert(multicast.port_mask == BIT_ULL(4) && multicast.non_wired_ifidx[0] == 11);
}

/* A queued report or leave must still match the bridge and egress policy. */
static void stale_igmp(unsigned change)
{
    struct nnp_l2b_h_igmp_ev ev = seed_igmp();
    typeof(dev.l2b_h_vlans[0]) *v = &dev.l2b_h_vlans[0];

    ev.dst_untagged = v->sole_lan_untagged = (change == 4);
    igmp_event(&dev, &ev);
    assert(writes == 1 && dev.l2b_h_mcast[0].active);
    switch (change) {
    case 0: bridge.ifindex = 0; break;
    case 1: bridge.master = false; break;
    case 2: bridge.snooping = true; break;
    case 3:
    case 4: v->sole_lan_untagged = !ev.dst_untagged; break;
    case 5: v->sole_lan_ifindex = 0; break;
    case 6: v->sole_lan_hp = 5; break;
    default: assert(false);
    }
    ++jiffies;
    igmp_event(&dev, &ev);
    assert(writes == 1 && dev.l2b_h_mcast[0].last_report_jiffies == jiffies - 1);
    ev.is_join = false;
    del_rc = 0;
    igmp_event(&dev, &ev);
    assert(!deletes && dev.l2b_h_mcast[0].active);
}

static void retire_mapping(unsigned change)
{
    typeof(dev.l2b_h_sync_new[0]) *next = &dev.l2b_h_sync_new[3];

    seed_igmp();
    unicast.hw_port = 4;
    unicast.br_raw_vid = 10;
    multicast.active = multicast.pon_mcast = true;
    multicast.port_mask = BIT_ULL(4);
    multicast.non_wired_ifidx[2] = 11;
    for (unsigned i = 1; i <= 3; ++i) {
        dev.l2_fdb_shadow[i] = unicast;
        dev.l2_fdb_shadow[i].has_stat = false;
        dev.mdb_shadow[i] = multicast;
    }
    dev.l2_fdb_shadow[1].br_ifindex = dev.mdb_shadow[1].br_ifindex = 2;
    dev.l2_fdb_shadow[2].vid12 = dev.mdb_shadow[2].vid12 = 101;
    dev.l2_fdb_shadow[3].br_raw_vid = 11;
    dev.mdb_shadow[3].pon_mcast = false;

    /* A mere slot reorder keeps both keys and all subscribers. */
    *next = dev.l2b_h_vlans[0];
    before_publish(&dev);
    assert(!deletes && multicast.port_mask && multicast.non_wired_ifidx[2] == 11);
    switch (change) {
    case 0: next->active = false; break;
    case 1: next->br_ifindex = 2; break;
    case 2: next->br_vid = 11; break;
    case 3: next->pon_vid = 101; break;
    default: assert(false);
    }
    before_publish(&dev);
    assert(deletes == 2 && deletes_by_vid[100] == 2 && !freed);
    assert(unicast.active && unicast.has_stat && unicast.flush_failures);
    assert(multicast.active && multicast.flush_failures && !multicast.port_mask);
    assert(!multicast.non_wired_ifidx[2] && dev.l2_flush_pending);
    del_rc = change % 2 ? -ENOENT : 0;
    assert(nnp_l2_retry_flushes_locked(&dev));
    assert(deletes == 4 && !unicast.active && !multicast.active && freed == 1);
    for (unsigned i = 1; i <= 3; ++i) {
        assert(dev.l2_fdb_shadow[i].active && dev.mdb_shadow[i].active);
        assert(dev.mdb_shadow[i].port_mask == BIT_ULL(4));
        assert(dev.mdb_shadow[i].non_wired_ifidx[2] == 11);
    }
}

/* A retained LAN VID does not make a changed PON mapping identical. */
static void retiring_pon_key(unsigned kind)
{
    u16 sink = 0;
    u64 mask = 0;
    typeof(dev.l2_sync_new[0]) *row = &dev.l2_sync_new[1];

    seed(kind == 0 ? 10 : kind == 1 ? 100 : 200);
    if (kind == 2) {
        unicast.active = false;
        multicast.active = true;
    }
    flush(0);
    assert(dev.l2_flush_pending);
    row->active = row->subif_only = row->is_pon_br = true;
    row->br_ifindex = 1;
    row->untagged_vid12 = row->lan_subif_vid12 = 10;
    row->pon_vid12 = 100;
    row->pon_mcast_vid12 = 200;
    dev.l2_sync_old[1] = *row;
    nnp_l2_defer_retiring_vids_locked(&dev, 0, &sink, &mask);
    assert(row->active);
    row->pon_mcast_vid12 = kind == 0 ? 201 : 200;
    if (kind != 0)
        dev.l2_sync_old[1].pon_vid12 = 99;
    nnp_l2_defer_retiring_vids_locked(&dev, 0, &sink, &mask);
    assert(!row->active);
    del_rc = 0;
    assert(nnp_l2_retry_flushes_locked(&dev));
    row->active = true;
    nnp_l2_defer_retiring_vids_locked(&dev, 0, &sink, &mask);
    assert(row->active);
}

int main(void)
{
    for (unsigned i = 0; i < 3; ++i)
        retiring_pon_key(i);
    for (unsigned i = 0; i < 7; ++i)
        stale_igmp(i);
    for (unsigned i = 0; i < 4; ++i)
        retire_mapping(i);
    for (unsigned i = 0; i < 3; ++i)
        igmp_cleanup(i, false, 0);
    igmp_cleanup(1, true, 0);
    igmp_cleanup(1, true, -EIO);
    igmp_retry_limit();
    igmp_to_mdb();
    mdb_to_igmp(false);
    mdb_to_igmp(true);
    mdb_owner();
    igmp_to_cpu(false);
    igmp_to_cpu(true);
    translated_move(false);
    translated_move(true);
    pon_cleanup(0);
    pon_cleanup(6);
    capacity(true);
    capacity(false);
    for (unsigned i = 0; i < 4; ++i) {
        seed(23);
        flush(i);
        assert(deletes == 1 && !freed && unicast.active && unicast.has_stat);
        assert(unicast.stat_id == 7 && unicast.br_ifindex == 1 && unicast.vid12 == 23);
        del_rc = i % 2 ? 0 : -ENOENT;
        flush(i);
        flush(i);
        assert(deletes == 2 && freed == 1 && !unicast.active && !unicast.has_stat);
    }
    seed(23);
    multicast.active = true;
    notify_group(&dev, 0, 0);
    assert(multicast.active && multicast.br_ifindex == 1 && deletes == 1);

#ifdef NNP_L2_FLUSH_ATTEMPTS
    /* A fresh switchdev ADD can replace the old SDT1 key, but only if
     * the hardware actually accepted it. */
    for (int fail = 0; fail < 2; ++fail) {
        struct nnp_l2_fdb_event ev = {
            .is_add = true, .br_ifindex = 1, .ifindex = 8,
            .hw_port = 4, .vid12 = 23, .br_raw_vid = 23
        };
        seed(23);
        flush(1);
        memcpy(ev.dmac, mac, 6);
        add_rc = fail ? -EIO : 0;
        nnp_l2_fdb_apply_one_locked(&dev, &ev);
        assert(writes == 1 && !freed);
        del_rc = 0;
        assert(nnp_l2_retry_flushes_locked(&dev));
        assert(!nnp_l2_retry_flushes_locked(&dev));
        assert(deletes == 1U + fail && freed == (unsigned)fail);
        assert(unicast.active == !fail);
        if (!fail)
            assert(unicast.hw_port == 4 && unicast.stat_id == 7 &&
                   unicast.has_stat && unicast.last_active_jiffies == jiffies);
    }
    /* Exhausted retries retain ownership. A later explicit delete works. */
    seed(23);
    flush(3);
    for (unsigned i = 0; i < 20; ++i)
        assert(!nnp_l2_retry_flushes_locked(&dev));
    assert(deletes == 4 && !freed && unicast.active && dev.l2_flush_pending);
    del_rc = -ENOENT;
    flush(1);
    assert(freed == 1 && !unicast.active && deletes == 5);

    seed(23);
    unicast.has_stat = false;
    flush(2);
    del_rc = 0;
    assert(nnp_l2_retry_flushes_locked(&dev) && !unicast.active && !freed);

    for (int hardware = 0; hardware < 2; ++hardware) {
        seed(23);
        unicast.active = false;
        multicast.active = true;
        multicast.port_mask = 1ULL << 3;
        multicast.non_wired_ifidx[0] = 17;
        flush(0);
        assert(multicast.active && multicast.br_ifindex == 1 && !multicast.port_mask);
        assert(!multicast.non_wired_ifidx[0] && nnp_l2_vid_retiring_locked(&dev, 23));
        notify_group(&dev, 1ULL << 4, !hardware);
        del_rc = 0;
        assert(nnp_l2_retry_flushes_locked(&dev));
        assert(multicast.active && multicast.port_mask == (1ULL << 4));
        assert(deletes == (hardware ? 1U : 3U) && writes == (unsigned)hardware);
        notify_group(&dev, 0, 0);
        assert(!multicast.active);
    }
    /* An old VID cannot become a new primary, a trunk or its no-FDB sink. */
    for (int kind = 0; kind < 4; ++kind) {
        u16 vid = kind == 0 ? 0 : 4094;
        u16 sink = kind == 2 ? vid : 4090;
        u64 mask = 0x18;
        seed(vid);
        if (kind == 3) {
            unicast.active = false;
            multicast.active = true;
        }
        flush(0);
        dev.l2_sync_new[0].active = true;
        dev.l2_sync_new[0].br_ifindex = 2;
        dev.l2_sync_new[0].untagged_vid12 = kind == 2 ? 23 : vid;
        dev.l2_sync_new[0].subif_only = kind != 0;
        dev.l2_sync_cands[0].br_ifindex = 2;
        dev.l2_sync_cands[0].subif_hp_mask = 0x18;
        dev.l2_sync_new[1].active = dev.l2_sync_new[1].subif_only = true;
        dev.l2_sync_new[1].br_ifindex = 3;
        dev.l2_sync_new[1].untagged_vid12 = 25;
        dev.l2_sync_old[1] = dev.l2_sync_new[1];
        dev.l2_sync_cands[1].br_ifindex = 3;
        dev.l2_sync_cands[1].subif_hp_mask = 0x10;
        nnp_l2_defer_retiring_vids_locked(&dev, 2, &sink, &mask);
        assert(!dev.l2_sync_new[0].active && dev.l2_sync_new[1].active);
        assert(mask == 0x10 && sink == (kind == 2 ? 0 : 4090));
        del_rc = 0;
        assert(nnp_l2_retry_flushes_locked(&dev));
        assert(!dev.l2_flush_pending && !nnp_l2_vid_retiring_locked(&dev, vid));
    }
#endif
    puts("PASS SDT1 FDB/MDB delete, bounded retry, replacement, VID ownership, PON translation and IGMP cleanup");
}
'''
with tempfile.TemporaryDirectory() as temp:
    binary = str(Path(temp) / 'test_l2_flush')
    subprocess.run([*shlex.split(os.environ.get('CC', 'cc')), '-std=gnu11',
                    '-Wall', '-Werror', '-O2', '-I', str(src), '-x', 'c', '-',
                    str(src / 'nnp_zcam5120.c'), '-o', binary],
                   input=code, text=True, check=True)
    subprocess.run([binary], check=True)
