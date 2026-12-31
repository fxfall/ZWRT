# SPDX-License-Identifier: GPL-2.0-only
"""Exercise the mesh roam ioctl, FTTR relearning and switchdev FDB replay."""
import argparse
import os
from pathlib import Path
import re
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path, help='path to package/kernel/nnp/src')
src = parser.parse_args().source.resolve()
kmod = (src / 'nnp_kmod.c').read_text(encoding='utf8')
ctl = (src / 'nnp_ctl_cdev.c').read_text(encoding='utf8')
state = (src / 'nnp_kmod.h').read_text(encoding='utf8')
abi = (src / 'nnp_abi.h').read_text(encoding='utf8')
uapi = (src / 'nnp_uapi.h').read_text(encoding='utf8')


def section(text, begin, end):
    start = text.index(begin)
    return text[start:text.index(end, start) + len(end)] + '\n'


def function(text, name):
    match = re.search(r'^[\w ]+ ' + name + r'\([^;{}]*\)\n\{.*?^\}', text, re.M | re.S)
    if not match:
        raise ValueError(name)
    return match.group() + '\n'


harness = r'''
#include <assert.h>
#include <errno.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

typedef uint8_t u8, __u8;
typedef uint16_t u16, __u16;
typedef uint32_t u32, __u32;
typedef uint64_t u64;
#define __user
#define ETH_ALEN 6
#define ARRAY_SIZE(a) (sizeof(a) / sizeof((a)[0]))
#define READ_ONCE(x) (x)
#define ether_addr_equal(x, y) (!memcmp(x, y, ETH_ALEN))
#define ether_addr_copy(x, y) memcpy(x, y, ETH_ALEN)
#define is_zero_ether_addr(x) ether_addr_equal(x, zero)
#define is_multicast_ether_addr(x) ((x)[0] & 1U)
#define is_valid_ether_addr(x) (!is_zero_ether_addr(x) && !is_multicast_ether_addr(x))
#define copy_from_user(d, s, n) (memcpy(d, s, n), 0)
#define copy_to_user(d, s, n) (memcpy(d, s, n), 0)
#define time_before(a, b) ((long)((a) - (b)) < 0)
#define mutex_lock(l) assert(++*(l) == 1)
#define mutex_unlock(l) assert(--*(l) == 0)
#define spin_lock_irqsave(l, f) do { mutex_lock(l); (f) = 7; } while (0)
#define spin_unlock_irqrestore(l, f) do { assert((f) == 7); mutex_unlock(l); } while (0)
#define lockdep_assert_held(l) assert(*(l))
#define NNP_CTL_FTTR_MAX_TRACK 2U
'''
harness += section(abi, '#define NNP_NNP_FTTR_UNI_PORT', '\n')
harness += section(abi, '#define NNP_NNP_FTTR_BC_GEM_ID', '\n')
harness += section(uapi, '#define ZTE_NPU_MESH_ROAM_F_ALL_BACKHAUL', '\n};')
harness += section(ctl, 'struct nnp_fttr_track_entry {', '\n};')
harness += r'''
struct nnp_l2_fdb_spec {
    u8 dmac[6], dst_port6, tm_qid3, vlan_op;
    u16 vid12, stat_slot;
    bool static_pin, push_comp_0703;
};
struct nnp_driver { bool fw_loaded; unsigned l2_fdb_installed; };
struct nnp_priv {
    int datapath_lock, companion_port;
    struct net_device *primary_ndev, *companion_fttr_ndev, *companion_lan_ndev;
    u8 primary_hw_port, comp_hw_port;
    u32 ge_port_count;
    struct { bool active; struct net_device *ndev; u8 hw_port; } ge_ports[1];
};
struct notifier_block { int (*notifier_call)(struct notifier_block *, unsigned long, void *); };
struct work_struct { int unused; };
struct nnp_kmod_priv {
    struct nnp_priv base;
    struct nnp_driver *v2_drv;
    struct notifier_block switchdev_nb;
    int fttr_fdb_lock, l2_br_ifindex, l2_fdb_q_lock;
    unsigned l2_fdb_q_len;
    struct work_struct fttr_sync_work, l2_fdb_work;
    void *l2_fdb_wq;
'''
harness += section(state, 'bool l2_fdb_work_busy;', '} l2_fdb_shadow[1024];')
harness += section(state, 'bool fttr_up_hw_active;', '} fttr_fdb[NNP_FTTR_FDB_MAX];')
harness += r'''
};
struct nnp_ctl_state {
    struct nnp_kmod_priv *vpriv;
    struct nnp_fttr_track_entry fttr_nodes[NNP_CTL_FTTR_MAX_TRACK];
};
static const u8 zero[6], sta[6] = {2, 0, 0, 0, 0, 1}, other[6] = {2, 0, 0, 0, 0, 2};
static struct nnp_kmod_priv dev;
static struct nnp_driver drv;
static struct nnp_ctl_state ctl = { .vpriv = &dev };
static unsigned long jiffies = 100;
static int g_nnp_ctl_lock, rcu, queued, moved, resync, freed;
static bool sdt1, sdt13, all, late_rx, *delete_fail;
enum { VID = 17, FTTR = 8, LAN = 9 };

struct net_device { int ifindex, stp; u16 pvid; };
static struct net_device net[10];
#define rcu_read_lock() (++rcu)
#define rcu_read_unlock() assert(--rcu >= 0)
#define dev_get_by_index_rcu(ns, i) (&net[i])
#define netif_is_bridge_master(d) ((d) == &net[1])
#define netif_is_bridge_port(d) ((d)->ifindex > 0)
#define nf_flow_table_mac_moved(ns, m, v, port) \
    do { assert(rcu && (v) == VID && ether_addr_equal(m, sta)); \
         moved = port ? (port)->ifindex : -1; } while (0)
#define nf_flow_table_hw_resync(ns) (++resync)
#define nnp_wifi_lookup_wcid_by_mac(d, m) 31U
#define netdev_master_upper_dev_get_rcu(d) (&net[1])
#define nnp_ft_stat_slot_free_locked(d, id) do { assert((id) == 7); ++freed; } while (0)
#define queue_work(wq, job) do { \
    assert((wq) == ctl.vpriv->l2_fdb_wq && !ctl.vpriv->fttr_fdb_lock); \
    if ((job) == &ctl.vpriv->fttr_sync_work) ++queued; \
} while (0)

static u32 nnp_flow_offload_evict_roam_locked(struct nnp_kmod_priv *d, const u8 *mac,
                                               u16 wcid, bool flush_all)
{
    assert(d == &dev && d->base.datapath_lock && !d->fttr_fdb_lock);
    assert(all == flush_all && wcid == (all ? 0 : 31));
    assert(ether_addr_equal(mac, sta));
    return 1;
}

static void nnp_fttr_learn_rx(struct nnp_kmod_priv *, const u8 *, u16, u16);

static int remove_entry(struct nnp_driver *d, const u8 *mac, u16 vid, bool *entry)
{
    assert(d == &drv && dev.base.datapath_lock && !dev.fttr_fdb_lock);
    assert(!all && vid == VID && ether_addr_equal(mac, sta));
    if (entry == delete_fail)
        return -EIO;
    if (!*entry)
        return -ENOENT;
    *entry = false;
    if (late_rx && entry == &sdt13)
        nnp_fttr_learn_rx(&dev, mac, vid, 0x101);
    return 0;
}

#define nnp_drv_fttr_node_del(d, m, v) remove_entry(d, m, v, &sdt13)
#define nnp_drv_l2_fdb_del(d, s) remove_entry(d, (s)->dmac, (s)->vid12, &sdt1)
'''
if 'nnp_fttr_queue_sync(' in kmod:
    harness += function(kmod, 'nnp_fttr_queue_sync')
for name in ('nnp_fttr_gem_to_onu_id', 'nnp_fttr_learn_rx', 'nnp_fttr_lookup_tx_gem',
             'nnp_l2_fdb_clear_slot_locked'):
    harness += function(kmod, name)
# Run the same sequence on a pre-fix tree to reproduce the stale GEM.
if 'nnp_mesh_roam_fdb_locked(' in kmod:
    driver = (src / 'nnp_drv.h').read_text(encoding='utf8')
    harness += section(driver, '#define NNP_DEFAULT_PRIMARY_HW_PORT', '\n')
    harness += function(driver, 'nnp_effective_comp_hw_port')
    harness += function(kmod, 'nnp_owns_wired_lan_netdev')
    harness += function(kmod, 'nnp_roam_wired_target')
    harness += function(kmod, 'nnp_l2_fdb_evict_old_locked')
    harness += function(kmod, 'nnp_mesh_roam_fdb_locked')
    harness += r'''
#define HAVE_ROAM_WORKER
#define container_of(p, t, member) ((t *)((char *)(p) - offsetof(t, member)))
#define BIT(i) (1UL << (i))
#define BITS (sizeof(unsigned long) * 8)
#define DECLARE_BITMAP(name, n) unsigned long name[((n) + BITS - 1) / BITS]
#define __set_bit(i, m) ((m)[(i) / BITS] |= BIT((i) % BITS))
#define test_bit(i, m) ((m)[(i) / BITS] & BIT((i) % BITS))
#define bitmap_empty(m, n) (!memcmp((m), (unsigned long[ARRAY_SIZE(m)]){0}, sizeof(m)))

struct switchdev_notifier_fdb_info {
    struct net_device *dev;
    const u8 *addr;
    u16 vid;
    bool is_local;
};
struct nnp_fttr_node_spec {
    u8 node_mac[6], roam_gen4;
    u16 vid12, gem16, expected_in_gem16;
};
struct list_head { int unused; };
enum { NOTIFY_DONE, SWITCHDEV_FDB_ADD_TO_DEVICE, SWITCHDEV_FDB_DEL_TO_DEVICE,
       BR_STATE_FORWARDING };
static int rtnl, adds, walks, l2_writes;
static bool change_gem, fail_upsert, fail_l2;
static u16 programmed;
static struct switchdev_notifier_fdb_info row;
#define rtnl_lock() do { assert(!ctl.vpriv->base.datapath_lock); mutex_lock(&rtnl); } while (0)
#define rtnl_unlock() mutex_unlock(&rtnl)
#define switchdev_notifier_info_to_dev(p) (((struct switchdev_notifier_fdb_info *)(p))->dev)
#define br_port_get_stp_state(d) ((d)->stp)
#define netdev_master_upper_dev_get(d) (&net[1])
#define br_vlan_enabled(b) ((b)->pvid != 0)
#define br_vlan_get_pvid_rcu(d, out) (*(out) = (d)->pvid, 0)
#define NNP_SE_FAST_STAT_KEY0(id) ((id) + 1)
#define nnp_ft_stat_slot_alloc_locked(d, id, pkts) (*(id) = 7, 8)
#define nnp_kmod_sync_l2_bridge_ports_locked(d) assert(false)

static int nnp_drv_l2_fdb_upsert_lru(struct nnp_driver *d, const struct nnp_l2_fdb_spec *s)
{
    assert(d == &drv && dev.base.datapath_lock && !dev.fttr_fdb_lock);
    assert(s->stat_slot == 8);
    if (row.dev == &net[LAN])
        assert(s->push_comp_0703 && s->dst_port6 == nnp_effective_comp_hw_port(&dev.base));
    else
        assert(sdt13 && s->dst_port6 == NNP_NNP_FTTR_UNI_PORT && !s->push_comp_0703);
    ++l2_writes;
    if (fail_l2)
        return -EIO;
    sdt1 = true;
    return 0;
}

static int nnp_drv_fttr_node_upsert(struct nnp_driver *d, struct nnp_fttr_node_spec *s)
{
    assert(d == &drv && dev.base.datapath_lock && !dev.fttr_fdb_lock);
    assert(s->gem16 == s->expected_in_gem16);
    if (change_gem)
        nnp_fttr_learn_rx(&dev, s->node_mac, s->vid12, 0x101);
    if (fail_upsert)
        return -EIO;
    programmed = s->gem16;
    sdt13 = true;
    return 0;
}

static int br_fdb_replay(struct net_device *br, struct notifier_block *nb)
{
    assert(br == &net[1] && rtnl && !dev.base.datapath_lock);
    ++walks;
    rcu_read_lock();
    nb->notifier_call(nb, SWITCHDEV_FDB_ADD_TO_DEVICE, &row);
    rcu_read_unlock();
    return 0;
}
'''
    harness += section(kmod, 'struct nnp_l2_fdb_event {', '\n};')
    harness += section(kmod, 'struct nnp_fttr_replay {', '\n};')
    harness += r'''
/* Single producer, one bridge row. Drain it explicitly after changing state. */
static struct nnp_l2_fdb_event pending;
#define kzalloc(sz, flags) (memset(&pending, 0, (sz)), &pending)
#define kfree(ev) assert(false)
#define list_add_tail(n, q) do { assert(rcu && rtnl && ctl.vpriv->l2_fdb_q_lock); ++adds; } while (0)
'''
    for name in ('nnp_fttr_onu_allowed', 'nnp_fttr_fdb_evict_mac', 'nnp_fttr_l2_ready',
                 'nnp_fttr_retry_l2', 'nnp_l2_fdb_apply_one_locked', 'nnp_bridge_normalize_vid_rcu',
                 'nnp_switchdev_event', 'nnp_fttr_replay_one', 'nnp_fttr_replay_l2',
                 'nnp_fttr_withdraw_locked', 'nnp_fttr_sync_work_fn', 'nnp_fttr_retry_pending'):
        harness += function(kmod, name)
else:
    harness += function(kmod, 'nnp_l2_fdb_evict_mac_locked')
harness += function(ctl, 'nnp_ctl_mesh_roam')
harness += r'''
static void seed(void)
{
    memset(&dev, 0, sizeof(dev));
    drv = (struct nnp_driver){ .fw_loaded = true, .l2_fdb_installed = 1 };
    dev.v2_drv = &drv;
    dev.l2_br_ifindex = 1;
    dev.base.companion_port = 1;
    dev.base.companion_fttr_ndev = &net[FTTR];
    dev.base.companion_lan_ndev = &net[LAN];
    dev.fttr_up_hw_active = true;
    dev.l2_fdb_wq = &dev;
    nnp_fttr_learn_rx(&dev, sta, VID, 0x100);
    nnp_fttr_learn_rx(&dev, other, VID, 0x102);
    nnp_fttr_learn_rx(&dev, sta, VID + 1, 0x103);
    for (int i = 0; i < 3; ++i) {
        dev.fttr_fdb[i].dirty = false;
        dev.fttr_fdb[i].hw_installed = true;
    }
    dev.l2_fdb_shadow[0] = (typeof(dev.l2_fdb_shadow[0])){
        .active = true, .has_stat = true, .stat_id = 7, .vid12 = VID,
        .ifindex = FTTR, .hw_port = NNP_NNP_FTTR_UNI_PORT
    };
    ether_addr_copy(dev.l2_fdb_shadow[0].dmac, sta);
    sdt1 = sdt13 = true;
    queued = moved = resync = freed = 0;
    all = late_rx = false;
    delete_fail = NULL;
#ifdef HAVE_ROAM_WORKER
    net[FTTR].stp = BR_STATE_FORWARDING;
    row = (struct switchdev_notifier_fdb_info){ &net[FTTR], sta, VID, false };
    walks = adds = l2_writes = 0;
    programmed = 0;
    fail_upsert = fail_l2 = change_gem = false;
#endif
}

static u32 roam(unsigned target)
{
    struct zte_npu_mesh_roam_req req = { .new_ifindex = target, .vid = VID };
    ether_addr_copy(req.sta_mac, sta);
    if (all)
        req.flags = ZTE_NPU_MESH_ROAM_F_ALL_BACKHAUL;
    assert(nnp_ctl_mesh_roam(&ctl, &req) == 0);
    assert(!dev.base.datapath_lock && !dev.fttr_fdb_lock && !g_nnp_ctl_lock && !rcu);
    assert(req.flushed_flows == 1 && resync == 1);
    assert(moved == (all ? 0 : target ? (int)target : -1));
    assert(nnp_fttr_lookup_tx_gem(&dev, other, VID) == 0x102);
    assert(nnp_fttr_lookup_tx_gem(&dev, sta, VID + 1) == 0x103);
    assert(dev.fttr_fdb[1].hw_installed && dev.fttr_fdb[2].hw_installed);
    return req.flushed_fdb;
}

#ifdef HAVE_ROAM_WORKER
static void sync_work(void)
{
    assert(queued);
    queued = 0;
    nnp_fttr_sync_work_fn(&dev.fttr_sync_work);
    assert(!rcu && !rtnl && !dev.base.datapath_lock && !dev.fttr_fdb_lock);
}

static void age_tick(bool needs_retry)
{
    assert(!queued);
    nnp_fttr_retry_pending(&dev);
    assert(queued == needs_retry && !dev.fttr_fdb_lock);
}

static void apply(void)
{
    assert(dev.l2_fdb_q_len);
    mutex_lock(&dev.base.datapath_lock);
    nnp_l2_fdb_apply_one_locked(&dev, &pending);
    mutex_unlock(&dev.base.datapath_lock);
}

static void companion_cases(void)
{
    /* A 0x0703 LAN ADD may beat the old FTTR withdrawal or the roam ioctl.
     * Exercise both the shared primary port and a separate companion port.
     */
    for (int split = 0; split < 2; ++split) {
        seed();
        dev.base.comp_hw_port = split ? 4 : 0;
        row.dev = &net[LAN];
        rtnl_lock();
        rcu_read_lock();
        nnp_switchdev_event(&dev.switchdev_nb, SWITCHDEV_FDB_ADD_TO_DEVICE, &row);
        rcu_read_unlock();
        rtnl_unlock();
        assert(queued && adds == 1 && pending.is_add && pending.push_comp_0703);
        assert(pending.ifindex == LAN && pending.hw_port == (split ? 4 : 5));
        apply();
        assert(sdt1 && sdt13 && !freed && dev.l2_fdb_shadow[0].ifindex == LAN);
        if (split)
            assert(roam(LAN) == 1);
        sync_work();
        if (!split)
            assert(roam(LAN) == 0);
        assert(sdt1 && !sdt13 && !freed && dev.l2_fdb_shadow[0].has_stat);
        assert(nnp_fttr_lookup_tx_gem(&dev, sta, VID) == NNP_NNP_FTTR_BC_GEM_ID);

        /* The same station returns through FTTR. Do not inherit the LAN tag. */
        row.dev = &net[FTTR];
        nnp_fttr_learn_rx(&dev, sta, VID, 0x101);
        sync_work();
        assert(sdt13 && programmed == 0x101 && adds == 2);
        assert(pending.ifindex == FTTR && !pending.push_comp_0703);
        apply();
        assert(sdt1 && !freed && dev.l2_fdb_shadow[0].ifindex == FTTR);
        assert(dev.l2_fdb_shadow[0].hw_port == NNP_NNP_FTTR_UNI_PORT);
    }
}

static void replay_cases(void)
{
    DECLARE_BITMAP(batch, NNP_FTTR_FDB_MAX) = {0};
    __set_bit(0, batch);
    seed();
    assert(roam(FTTR) == 2);
    nnp_fttr_learn_rx(&dev, sta, VID, 0x100);
    sync_work();
    assert(walks == 1 && adds == 1 && sdt13 && programmed == 0x100 && !sdt1);
    assert(!dev.fttr_fdb[0].dirty && dev.fttr_fdb[0].hw_installed);

    /* The key may change again while switchdev's ADD waits for the worker. */
    dev.fttr_fdb[0].del_pending = true;
    apply();
    assert(!sdt1);
    dev.fttr_fdb[0].del_pending = false;
    dev.fttr_fdb[0].dirty = true;
    apply();
    assert(!sdt1);
    dev.fttr_fdb[0].dirty = false;
    apply();
    assert(sdt1 && dev.l2_fdb_shadow[0].active && dev.l2_fdb_shadow[0].ifindex == FTTR);

    /* Only the exact dynamic bridge entry in this learned batch may replay. */
    net[FTTR].stp = 0;
    nnp_fttr_replay_l2(&dev, batch);
    net[FTTR].stp = BR_STATE_FORWARDING;
    dev.l2_br_ifindex = 2;
    nnp_fttr_replay_l2(&dev, batch);
    assert(walks == 1);
    dev.l2_br_ifindex = 1;
    row.dev = &net[LAN];
    nnp_fttr_replay_l2(&dev, batch);
    row.dev = &net[FTTR];
    row.is_local = true;
    nnp_fttr_replay_l2(&dev, batch);
    row.is_local = false;
    row.addr = other;
    nnp_fttr_replay_l2(&dev, batch);
    row.addr = sta;
    row.vid = VID + 1;
    nnp_fttr_replay_l2(&dev, batch);
    row.vid = VID;
    dev.fttr_up_hw_active = false;
    nnp_fttr_replay_l2(&dev, batch);
    dev.fttr_up_hw_active = true;
    dev.fttr_onu_mask_set = true;
    dev.fttr_onu_mask = BIT(1);
    nnp_fttr_replay_l2(&dev, batch);
    dev.fttr_onu_mask = BIT(0);
    ether_addr_copy(dev.fttr_fdb[0].mac, other);
    nnp_fttr_replay_l2(&dev, batch);
    assert(adds == 1);

    /* A PVID bridge record is keyed as untagged in both SDTs. */
    ether_addr_copy(dev.fttr_fdb[0].mac, sta);
    net[1].pvid = net[FTTR].pvid = VID;
    dev.fttr_fdb[0].vid12 = 0;
    nnp_fttr_replay_l2(&dev, batch);
    assert(adds == 2 && pending.vid12 == 0);
    net[1].pvid = net[FTTR].pvid = 0;

    /* A newer GEM arrives during SDT13 programming. Only it can replay. */
    seed();
    assert(roam(FTTR) == 2);
    nnp_fttr_learn_rx(&dev, sta, VID, 0x100);
    change_gem = true;
    sync_work();
    assert(!sdt13 && !sdt1 && !adds && dev.fttr_fdb[0].dirty);
    assert(nnp_fttr_lookup_tx_gem(&dev, sta, VID) == 0x101);
    change_gem = false;
    sync_work();
    assert(adds == 1 && sdt13 && programmed == 0x101);
    apply();
    assert(sdt1);

    seed();
    nnp_fttr_fdb_evict_mac(&dev, sta, VID);
    dev.l2_fdb_shadow[0].ifindex = LAN;
    dev.l2_fdb_shadow[0].hw_port = 5;
    sync_work();
    assert(!sdt13 && sdt1 && !freed && dev.l2_fdb_shadow[0].active);
}

static void l2_cases(void)
{
    /* A transient SDT1 error must replay the current GEM without another RX. */
    seed();
    assert(roam(FTTR) == 2);
    nnp_fttr_learn_rx(&dev, sta, VID, 0x101);
    sync_work();
    assert(sdt13 && programmed == 0x101 && adds == 1);
    fail_l2 = true;
    apply();
    assert(!sdt1 && sdt13 && freed == 2 && !dev.l2_fdb_shadow[0].active);
    assert(dev.fttr_fdb[0].dirty && !dev.fttr_fdb[1].dirty && !dev.fttr_fdb[2].dirty);
    fail_l2 = false;
    age_tick(true);
    sync_work();
    assert(adds == 2 && programmed == 0x101 && !dev.fttr_fdb[0].dirty);
    apply();
    assert(sdt1 && l2_writes == 2 && dev.l2_fdb_shadow[0].active);
    age_tick(false);

    /* A full SDT1 shadow admits an update, never a replacement of slot zero. */
    DECLARE_BITMAP(batch, NNP_FTTR_FDB_MAX) = {0};
    __set_bit(0, batch);
    __set_bit(1, batch);
    seed();
    dev.l2_fdb_shadow[0].ifindex = LAN;
    dev.l2_fdb_shadow[0].hw_port = 5;
    for (unsigned i = 1; i < ARRAY_SIZE(dev.l2_fdb_shadow); ++i) {
        dev.l2_fdb_shadow[i] = dev.l2_fdb_shadow[0];
        dev.l2_fdb_shadow[i].has_stat = false;
        dev.l2_fdb_shadow[i].vid12 = VID + i;
    }
    row.addr = other;
    nnp_fttr_replay_l2(&dev, batch);
    apply();
    assert(!l2_writes && !freed && dev.l2_fdb_shadow[0].ifindex == LAN);
    assert(dev.l2_fdb_shadow[0].has_stat && ether_addr_equal(dev.l2_fdb_shadow[0].dmac, sta));
    row.addr = sta;
    nnp_fttr_replay_l2(&dev, batch);
    apply();
    assert(adds == 2 && l2_writes == 1 && !freed && dev.l2_fdb_shadow[0].ifindex == FTTR);
}

static void reject_reserved_vid(const u8 *fresh)
{
    nnp_fttr_learn_rx(&dev, fresh, 0x0fff, 0x101);
    nnp_fttr_learn_rx(&dev, fresh, 0xffff, 0x101);
    assert(!queued && !dev.fttr_fdb[0].del_pending);
    assert(nnp_fttr_lookup_tx_gem(&dev, fresh, 0x0fff) == NNP_NNP_FTTR_BC_GEM_ID);
    assert(nnp_fttr_lookup_tx_gem(&dev, sta, VID) == 0x100);
}

static void error_cases(void)
{
    seed();
    age_tick(false);
    memset(dev.fttr_fdb, 0, sizeof(dev.fttr_fdb));
    age_tick(false);

    /* Keep ownership and the statistic slot until hardware confirms deletion. */
    for (int i = 0; i < 2; ++i) {
        seed();
        delete_fail = i ? &sdt13 : &sdt1;
        assert(roam(FTTR) == (unsigned)i);
        assert(sdt13 && sdt1 == !i && freed == i);
        assert(dev.fttr_fdb[0].active && dev.fttr_fdb[0].del_pending && queued);
        assert(nnp_fttr_lookup_tx_gem(&dev, sta, VID) == NNP_NNP_FTTR_BC_GEM_ID);
        sync_work();
        assert(sdt13 && sdt1 == !i && freed == i && dev.fttr_fdb[0].del_pending);
        delete_fail = NULL;
        age_tick(true);
        sync_work();
        assert(!sdt1 && !sdt13 && freed == 1 && !dev.fttr_fdb[0].active);
        age_tick(false);
    }

    /* A late RX or a periodic retry may not requeue during removal. */
    seed();
    dev.fttr_stopping = true;
    nnp_fttr_learn_rx(&dev, sta, VID, 0x101);
    age_tick(false);
    assert(!queued && !dev.l2_fdb_q_lock);

    /* Both a port DEL and a local ADD retire the SDT1 destination. */
    for (int local = 0; local < 2; ++local) {
        seed();
        row.is_local = local;
        rtnl_lock();
        rcu_read_lock();
        nnp_switchdev_event(&dev.switchdev_nb,
                            local ? SWITCHDEV_FDB_ADD_TO_DEVICE : SWITCHDEV_FDB_DEL_TO_DEVICE,
                            &row);
        rcu_read_unlock();
        rtnl_unlock();
        assert(!pending.is_add && pending.any_port == local);
        delete_fail = &sdt1;
        apply();
        assert(sdt1 && !freed && dev.l2_fdb_shadow[0].active && dev.l2_fdb_shadow[0].has_stat);
        delete_fail = NULL;
        if (!local) {
            /* A newer LAN ADD has already replaced this port's entry. */
            dev.l2_fdb_shadow[0].hw_port = 5;
            apply();
            assert(sdt1 && !freed && dev.l2_fdb_shadow[0].active);
            dev.l2_fdb_shadow[0].hw_port = NNP_NNP_FTTR_UNI_PORT;
        }
        sdt1 = false; /* hardware now returns -ENOENT */
        apply();
        assert(freed == 1 && !dev.l2_fdb_shadow[0].active && !dev.l2_fdb_shadow[0].has_stat);
    }

    seed();
    nnp_fttr_learn_rx(&dev, sta, VID, 0x101);
    fail_upsert = true;
    delete_fail = &sdt1;
    sync_work();
    assert(sdt1 && sdt13 && dev.fttr_fdb[0].hw_installed && dev.fttr_fdb[0].dirty);
    /* A disabled uplink still needs to retire the old GEM. */
    delete_fail = NULL;
    dev.fttr_up_hw_active = false;
    age_tick(true);
    sync_work();
    assert(!sdt1 && !sdt13 && dev.fttr_fdb[0].dirty);
    age_tick(false);
    dev.fttr_up_hw_active = true;
    dev.fttr_onu_mask_set = true;
    dev.fttr_onu_mask = BIT(0);
    age_tick(false);
    dev.fttr_onu_mask = BIT(1);
    age_tick(true);
    sync_work();
    assert(!sdt13 && dev.fttr_fdb[0].dirty);
    fail_upsert = false;
    age_tick(true);
    sync_work();
    assert(sdt13 && !dev.fttr_fdb[0].dirty);
    age_tick(false);
    apply();
    assert(sdt1);

    /* A full table retires its oldest owner before reusing the slot. */
    const u8 fresh[6] = {2, 0, 0, 0, 1, 1};
    seed();
    reject_reserved_vid(fresh);
    assert(!dev.fttr_fdb[3].active);
    dev.fttr_fdb[0].last_jiffies = 1;
    for (unsigned i = 3; i < NNP_FTTR_FDB_MAX; ++i) {
        dev.fttr_fdb[i] = dev.fttr_fdb[1];
        dev.fttr_fdb[i].mac[5] = (u8)i;
    }
    reject_reserved_vid(fresh);
    nnp_fttr_learn_rx(&dev, fresh, VID, 0x101);
    assert(queued && dev.fttr_fdb[0].del_pending && ether_addr_equal(dev.fttr_fdb[0].mac, sta));
    sync_work();
    assert(!sdt1 && !sdt13 && !dev.fttr_fdb[0].active);
    nnp_fttr_learn_rx(&dev, fresh, VID, 0x101);
    assert(dev.fttr_fdb[0].dirty && ether_addr_equal(dev.fttr_fdb[0].mac, fresh));
}
#endif

int main(void)
{
    net[1].ifindex = 1;
    net[FTTR].ifindex = FTTR;
    net[LAN].ifindex = LAN;
    for (unsigned gem = 0x100; gem <= 0x101; ++gem) {
        /* A late ioctl can arrive after the bridge and GEM installs. */
        seed();
        nnp_fttr_learn_rx(&dev, sta, VID, 0x100);
        assert(!queued);
        u32 removed = roam(FTTR);
        assert(!sdt13 && !sdt1 && freed == 1);
        assert(nnp_fttr_lookup_tx_gem(&dev, sta, VID) == NNP_NNP_FTTR_BC_GEM_ID);
        assert(removed == 2);
        assert(!dev.fttr_fdb[0].hw_installed && !dev.l2_fdb_shadow[0].active);
        nnp_fttr_learn_rx(&dev, sta, VID, gem);
        assert(queued == 1 && dev.fttr_fdb[0].dirty && !dev.fttr_fdb[0].del_pending);
        assert(dev.fttr_fdb[0].onu_id == gem - 0x100U);
        assert(nnp_fttr_lookup_tx_gem(&dev, sta, VID) == gem);
    }

    /* The old owner can already have queued removal or be awaiting install. */
    for (int del = 0; del < 2; ++del) {
        seed();
        dev.fttr_fdb[0].dirty = !del;
        dev.fttr_fdb[0].del_pending = del;
        dev.fttr_fdb[0].hw_installed = sdt13 = del;
        assert(roam(0) == 1U + del);
        assert(!sdt13 && !sdt1 && !dev.fttr_fdb[0].active);
        assert(nnp_fttr_lookup_tx_gem(&dev, sta, VID) == NNP_NNP_FTTR_BC_GEM_ID);
    }

    /* A new LAN entry can precede the stale FTTR owner's notification. */
    seed();
    dev.l2_fdb_shadow[0].hw_port = 5;
    dev.l2_fdb_shadow[0].ifindex = LAN;
    assert(roam(LAN) == 1);
    assert(!sdt13 && sdt1 && !freed && dev.l2_fdb_shadow[0].active);
    assert(nnp_fttr_lookup_tx_gem(&dev, sta, VID) == NNP_NNP_FTTR_BC_GEM_ID);

    seed();
    dev.l2_fdb_shadow[0].hw_port = 5;
    dev.l2_fdb_shadow[0].ifindex = LAN;
    dev.l2_br_ifindex = 2;
    assert(roam(LAN) == 2 && !sdt1 && freed == 1);

    /* RX can acquire fttr_fdb_lock while the ioctl retires the SDT13 entry. */
    seed();
    late_rx = true;
    assert(roam(FTTR) == 2 && queued == 1);
    assert(nnp_fttr_lookup_tx_gem(&dev, sta, VID) == 0x101);
    assert(dev.fttr_fdb[0].dirty && !dev.fttr_fdb[0].hw_installed);

    seed();
    all = true;
    assert(roam(FTTR) == 0);
    assert(sdt13 && sdt1 && !freed && !queued);
    assert(nnp_fttr_lookup_tx_gem(&dev, sta, VID) == 0x100);
#ifdef HAVE_ROAM_WORKER
    companion_cases();
    replay_cases();
    l2_cases();
    error_cases();
#endif
    puts("PASS FTTR late roam, same and changed GEM, pending work, VLAN and LAN isolation, 0x0703");
}
'''

with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp)
    (path / 'test.c').write_text(harness, encoding='utf8')
    subprocess.run([os.getenv('CC', 'cc'), '-std=gnu11', '-O2', '-Wall', '-Wextra',
                    '-Werror', 'test.c', '-o', 'test'], cwd=path, check=True)
    subprocess.run([str(path / 'test')], cwd=path, check=True)
