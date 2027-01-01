# SPDX-License-Identifier: GPL-2.0-only
"""Keep live SDT1 statistics on failed bridge DEL, explicit eviction and age-out."""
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
    return text[a:text.index(stop, a) + len(stop)] + '\n'


code = r'''
#include <assert.h>
#include <errno.h>
#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
typedef uint8_t u8;
typedef uint16_t u16;
typedef uint32_t u32;
typedef uint64_t u64;
typedef int seqlock_t, spinlock_t;
#define BIT_ULL(n) (1ULL << (n))
#define ARRAY_SIZE(a) (sizeof(a)/sizeof((a)[0]))
#define READ_ONCE(a) (a)
#define NNP_NNP_FTTR_UNI_PORT 56
#define NNP_SE_FAST_STAT_KEY0(id) (id)
#define ether_addr_equal(a,b) (!memcmp((a),(b),6))
#define is_valid_ether_addr(m) ((m)[0] == 2)
'''
code += section((src / 'nnp_zcam5120.h').read_text(encoding='utf8'),
                'struct nnp_l2_fdb_spec {', '\n};')
code += r'''
struct list_head { int dummy; };
struct work_struct { int dummy; };
struct delayed_work { struct work_struct work; };
struct driver { bool fw_loaded; unsigned l2_fdb_installed; };
struct nnp_kmod_priv {
    struct driver *v2_drv;
    struct { int datapath_lock; } base;
    struct delayed_work l2_fdb_age_work;
    void *l2_fdb_wq;
    u64 l2_port_retry;
'''
code += section(h, 'int l2_br_ifindex;', '} l2_bridges[NNP_MAX_L2_BRIDGES];')
code += section(h, 'seqlock_t l2b_h_snap_lock;', 'l2b_h_sync_new[NNP_L2B_H_MAX_VLANS];')
code += section(h, 'bool l2_fdb_work_busy;', '} l2b_h_mcast[NNP_L2B_H_MCAST_MAX];')
code += '};\n'
code += section(c, 'struct nnp_l2_fdb_event {', '\n};')
code += section(c, 'static int nnp_l2b_h_find_by_br_vid_locked(', '\n}')
code += r'''
static struct driver drv = { true, 1 };
static struct nnp_kmod_priv dev;
static int rc_hw;
static unsigned deletes, freed, expired, alt_deletes, alt_freed;
static bool dual;
#define nnp_pon_resolve_l2b_uplink(...) (assert(false), -EIO)
#define row dev.l2_fdb_shadow[0]
static int nnp_drv_l2_fdb_del(struct driver *d, const struct nnp_l2_fdb_spec *s)
{
    assert(d == &drv && s->dmac[0] == 2);
    if (s->vid12 == 23)
        ++deletes;
    else {
        assert(dual && s->vid12 == 17);
        ++alt_deletes;
    }
    return rc_hw;
}
#define nnp_drv_l2_fdb_upsert_lru(d,s) (assert(false), 0)
#define nnp_ft_stat_slot_free_locked(d,id) do { \
    if ((id) == 7) ++freed; else { assert(dual && (id) == 8); ++alt_freed; } \
} while (0)
#define nnp_ft_stat_slot_alloc_locked(d,id,b) (assert(false), 0)
#define nnp_kmod_sync_l2_bridge_ports_locked(d) assert(false)
#define nnp_l2_bridge_vid_allowed_locked(d,br,vid) true
#define nnp_se_fast_stat_read(d,id,pkts,bytes) (*(pkts) = *(bytes) = 0, 0)
#define container_of(p,t,m) ((t *)((char *)(p) - offsetof(t,m)))
#define to_delayed_work(w) container_of(w,struct delayed_work,work)
#define jiffies 30001UL
#define HZ 100UL
#define time_after(a,b) ((a) > (b))
#define mutex_lock(l) assert(++*(l) == 1)
#define mutex_unlock(l) assert(--*(l) == 0)
#define queue_work(q,w) assert(false)
#define queue_delayed_work(q,w,t) ((void)0)
#define nnp_l2_retry_flushes_locked(d) false
#define rcu_read_lock() ((void)0)
#define rcu_read_unlock() ((void)0)
struct net_device { int ifindex; };
static struct net_device port = {9}, bridge = {1};
#define dev_get_by_index_rcu(ns,i) ((i) == 9 ? &port : NULL)
#define netif_is_bridge_port(p) ((p) == &port)
#define netdev_master_upper_dev_get_rcu(p) (&bridge)
#define netif_is_bridge_master(b) ((b) == &bridge)
#define br_vlan_enabled(b) ((b) == &bridge)
#define br_vlan_get_pvid_rcu(d,v) (*(v) = 23, 0)
enum { SWITCHDEV_FDB_ADD_TO_BRIDGE, SWITCHDEV_FDB_DEL_TO_BRIDGE };
struct switchdev_notifier_fdb_info { int info; const u8 *addr; u16 vid; bool offloaded; };
static void call_switchdev_notifiers(int event, struct net_device *p, int *base, void *ack)
{
    struct switchdev_notifier_fdb_info *info =
        container_of(base, struct switchdev_notifier_fdb_info, info);
    assert(!dev.base.datapath_lock && !ack && p == &port);
    assert(event == SWITCHDEV_FDB_DEL_TO_BRIDGE && !info->offloaded && info->vid == 23);
    ++expired;
}
'''
code += section(c, '#define NNP_L2_FLUSH_ATTEMPTS', '\n')
for signature in ('static int nnp_l2_bridge_find_locked(',
                  'static void nnp_l2_fdb_clear_slot_locked(',
                  'static bool nnp_l2_drop_key_locked(',
                  'static bool nnp_l2_fdb_drop_slot_locked(',
                  'static bool nnp_l2b_h_mcast_drop_slot_locked(',
                  'bool nnp_l2_fdb_evict_mac_locked(',
                  'static void nnp_l2_fdb_apply_one_locked(',
                  'static void nnp_l2_fdb_age_work_fn('):
    if signature == 'static bool nnp_l2b_h_mcast_drop_slot_locked(' and signature not in c:
        continue
    code += section(c[c.rindex(signature):], signature, '\n}')

code += r'''
enum path { EVICT, DETACHED, LOCAL, PORT, AGE };

static void remove_row(enum path which)
{
    struct nnp_l2_fdb_event ev = {
        .dmac = {2}, .vid12 = 23, .br_raw_vid = 23,
        .hw_port = 4, .ifindex = 9, .br_ifindex = which == DETACHED ? 0 : 1,
        .any_port = which == LOCAL
    };
    if (which == AGE) {
        nnp_l2_fdb_age_work_fn(&dev.l2_fdb_age_work.work);
        return;
    }
    mutex_lock(&dev.base.datapath_lock);
    if (which == EVICT)
        assert(nnp_l2_fdb_evict_mac_locked(&dev, ev.dmac, 23) == (rc_hw == 0));
    else
        nnp_l2_fdb_apply_one_locked(&dev, &ev);
    mutex_unlock(&dev.base.datapath_lock);
}

static void check_dual_evict(bool foreign)
{
    /* A local move on a tagged H bridge can evict both directional keys. */
    struct nnp_l2_fdb_event ev = { .dmac = {2}, .vid12 = 17, .br_raw_vid = 17,
        .br_ifindex = 1, .any_port = true };
    typeof(row) *alt = &dev.l2_fdb_shadow[1];

    memset(&dev, 0, sizeof(dev));
    dev.v2_drv = &drv;
    dev.l2_br_ifindex = 1;
    dev.l2_bridges[0].active = dev.l2_bridges[0].is_primary = true;
    dev.l2_bridges[0].br_ifindex = 1;
    dev.l2b_h_vlans[0].active = true;
    dev.l2b_h_vlans[0].br_ifindex = 1;
    dev.l2b_h_vlans[0].pon_vid = 23;
    dev.l2b_h_vlans[0].br_vid = dev.l2b_h_vlans[0].lan_key_vid = 17;
    dev.l2b_h_vlans[0].tagged_lan_hp_mask = BIT_ULL(4);
    row.active = row.has_stat = true;
    row.dmac[0] = 2;
    row.vid12 = 23;
    row.br_raw_vid = 17;
    row.br_ifindex = 1;
    row.stat_id = 7;
    *alt = row;
    alt->vid12 = 17;
    alt->br_ifindex = foreign ? 2 : 1;
    alt->stat_id = 8;
    dual = true;
    deletes = freed = alt_deletes = alt_freed = 0;
    mutex_lock(&dev.base.datapath_lock);
    rc_hw = -EIO;
    nnp_l2_fdb_apply_one_locked(&dev, &ev);
    assert(deletes == 1 && alt_deletes == !foreign && !freed && !alt_freed);
    assert(row.active && row.has_stat && row.stat_id == 7 && row.flush_failures == 1);
    assert(alt->active && alt->has_stat && alt->stat_id == 8 && alt->flush_failures == !foreign);
    assert(dev.l2_flush_pending);
    rc_hw = -ENOENT;
    nnp_l2_fdb_apply_one_locked(&dev, &ev);
    mutex_unlock(&dev.base.datapath_lock);
    assert(deletes == 2 && freed == 1 && !row.active && !row.has_stat);
    assert(alt_deletes == (foreign ? 0U : 2U) && alt_freed == !foreign);
    assert(alt->active == foreign && alt->has_stat == foreign);
    dual = false;
}

int main(void)
{
    for (enum path i = EVICT; i <= AGE; ++i) {
        for (int absent = 0; absent <= 1; ++absent) {
            memset(&dev, 0, sizeof(dev));
            dev.v2_drv = &drv;
            dev.l2_br_ifindex = 1;
            dev.l2_bridges[0].active = dev.l2_bridges[0].is_primary = true;
            dev.l2_bridges[0].br_ifindex = 1;
            row.active = row.has_stat = row.ext_learned = true;
            row.dmac[0] = 2;
            row.vid12 = row.br_raw_vid = 23;
            row.ifindex = 9;
            row.br_ifindex = 1;
            row.hw_port = 4;
            row.stat_id = 7;
            deletes = freed = expired = 0;
            rc_hw = -EIO;
            remove_row(i);
            assert(deletes == 1 && !freed && !expired);
            assert(row.active && row.has_stat && row.stat_id == 7 && row.ext_learned);
            rc_hw = absent ? -ENOENT : 0;
            remove_row(i);
            assert(deletes == 2 && freed == 1 && expired == (i == AGE));
            assert(!row.active && !row.has_stat);
        }
    }
    check_dual_evict(false);
    check_dual_evict(true);
    puts("PASS SDT1 eviction, detached DEL, local move, port DEL and expiry errors");
}
'''
with tempfile.TemporaryDirectory() as temp:
    binary = str(Path(temp) / 'test_l2_delete_stats')
    subprocess.run([*shlex.split(os.environ.get('CC', 'cc')), '-std=gnu11',
                    '-O2', '-Wall', '-Werror', '-x', 'c', '-', '-o', binary],
                   input=code, text=True, check=True)
    subprocess.run([binary], check=True)
