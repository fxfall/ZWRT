# SPDX-License-Identifier: GPL-2.0-only
"""Exercise WED station updates and NNP flow gates during WCID replacement."""
import argparse
import os
from pathlib import Path
import shlex
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path, help='path to package/kernel/nnp/src')
src = parser.parse_args().source.resolve()
wed = src.parents[1] / 'zte-nnp-wed' / 'src'
api = (src / 'nnp_ext_api.h').read_text(encoding='utf8')
wifi = (src / 'nnp_wifi_accel.c').read_text(encoding='utf8')
core = (wed / 'zte_nnp_woe_core.h').read_text(encoding='utf8')
flow = (wed / 'zte_nnp_wed_flow.c').read_text(encoding='utf8')
ops = (wed / 'zte_nnp_wed_ops.c').read_text(encoding='utf8')


def section(text, start, stop='\n}'):
    pos = text.index(start)
    return text[pos:text.index(stop, pos) + len(stop)] + '\n'


def defines(text, start):
    return section(text, '#define ' + start, '\n\n')


harness = r'''
#include <assert.h>
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <netinet/in.h>
typedef uint8_t u8;
typedef int8_t s8;
typedef uint16_t u16;
typedef uint32_t u32;
typedef uint64_t u64;
typedef int64_t s64;
typedef int spinlock_t;
#define BIT(n) (1U << (n))
#define ARRAY_SIZE(a) (sizeof(a)/sizeof((a)[0]))
#define ETH_ALEN 6
#define is_valid_ether_addr(a) (!((a)[0] & 1) && memcmp((a), (u8[6]){0}, 6))
#define ether_addr_equal(a,b) (memcmp((a), (b), ETH_ALEN) == 0)
#define ether_addr_copy(a,b) memcpy((a), (b), ETH_ALEN)
#define READ_ONCE(x) (x)
#define WRITE_ONCE(x,y) ((x) = (y))
#define smp_wmb() ((void)0)
#define mutex_lock(p) assert((*(p))++ == 0)
#define mutex_unlock(p) assert(--(*(p)) == 0)
#define spin_lock_bh(p) mutex_lock(p)
#define spin_unlock_bh(p) mutex_unlock(p)
#define rcu_read_lock() ((void)0)
#define rcu_read_unlock() ((void)0)
#define atomic64_inc(p) (++*(p))
#define atomic64_add(v,p) (*(p) += (v))
'''
harness += defines(api, 'NNP_WIFI_VPORT_BAND0')
harness += defines(api, 'NNP_WIFI_FB_PS')
harness += section(api, 'struct nnp_wifi_sta_cfg {', '\n};')
harness += defines(wifi, 'NNP_WIFI_MAX_PEERS')
harness += section(wifi, 'struct nnp_wifi_peer_entry {', '\n};')
harness += r'''
struct nnp_wifi_accel_state {
    struct nnp_wifi_peer_entry peers[NNP_WIFI_MAX_PEERS];
    u16 wcid_to_peer[NNP_WIFI_MAX_WCID];
    u8 wcid_ba_tx_mask[NNP_WIFI_MAX_WCID];
    int peer_lock;
    u64 gate_ctrl_udp_cnt, gate_eagain_cnt, gate_eopnotsupp_cnt;
    u64 ps_demote_events, ps_demote_flows;
};
struct nnp_kmod_priv {
    struct { int is_zx279132, datapath_lock; } base;
    struct nnp_wifi_accel_state *wifi_accel;
    struct { bool fw_loaded; } *v2_drv;
};
static int g_wifi_bind_lock, syncs, resyncs;
static struct nnp_wifi_accel_state table;
static struct nnp_kmod_priv device = { .wifi_accel = &table }, *g_active_vpriv = &device;
static void sync_hw(int *counter)
{
    assert(!g_wifi_bind_lock && !device.base.datapath_lock && !table.peer_lock);
    ++*counter;
}
#define nf_flow_table_hw_sync_stats(net) sync_hw(&syncs)
#define nf_flow_table_hw_resync(net) sync_hw(&resyncs)
#define nnp_flow_offload_demote_wifi_peer_locked(...) 2U
#define nnp_wifi_flush_peer_flows_locked(...) ((void)0)
#define nnp_wifi_write_sdt17_row_locked(...) 0
#define nnp_wifi_upsert_sdt12_peer_locked(...) 0
#define nnp_wifi_sync_sdt4_nhs_for_peer_locked(...) ((void)0)
#define nnp_wifi_sync_l2_bridge_vports_locked(...) ((void)0)
#define nnp_wifi_bind_vap_locked(...) ((void)0)
#define nnp_wifi_lookup_vap_ifindex_rcu(...) 0
#define nnp_woe_pack_mlo_ext32(...) 0U
#define nnp_drv_plcr_meter_set(...) 0
#define nnp_zcam5120_delete(...) 0
'''
for name in ('static void nnp_wifi_unbind_peer_wcids(',
             'static void nnp_wifi_teardown_peer_locked(',
             'static bool nnp_wifi_peer_matches_cfg_mac(',
             'static bool nnp_wifi_peer_owns_wcid(',
             'int nnp_wifi_sta_upsert(',
             'static inline bool nnp_wifi_is_ctrl_udp_port(',
             'int nnp_wifi_check_flow_gate(',
             'void nnp_wifi_sta_set_fallback('):
    harness += section(wifi, name)

harness += defines(core, 'ZTE_WED_STA_FLAG_PS')
harness += section(core, 'struct zte_wed_sta_meta_msg {', '\n};')
harness += section(flow, 'struct zte_flow_sta {', 'static struct zte_flow_ctx g_flow;')
harness += r'''
struct mtk_wed_device;
struct mtk_wed_sta_info {
    u16 wcid;
    u8 bss_idx, band_idx, is_mlo, authorize, remove;
    u8 addr[ETH_ALEN], mld_addr[ETH_ALEN];
    u16 valid_links, link_wcids[NNP_WIFI_MAX_MLO_LINKS];
};
struct net_device { unsigned int reg_state; };
struct zte_nnp_woe_band_ctx { u8 attached, chip_gen, rx_offload_en; };
struct fake_ops {
    int (*sta_upsert)(const struct nnp_wifi_sta_cfg *);
    int (*register_vport)(u8, u8, struct net_device *, u8, void *);
};
struct zte_nnp_woe_dev {
    struct fake_ops *nnp_ops;
    u8 max_bands;
    struct zte_nnp_woe_band_ctx bands[NNP_WIFI_MAX_BANDS];
};
static struct fake_ops fake = { .sta_upsert = nnp_wifi_sta_upsert };
static struct zte_nnp_woe_dev provider = { .nnp_ops = &fake, .max_bands = NNP_WIFI_MAX_BANDS };
static struct zte_flow_sta sta[NNP_WIFI_MAX_WCID];
#define zte_nnp_woe_get_singleton() (&provider)
#define zte_wed_map_phy_to_woe_band(w,b) (b)
#define dev_get_by_index(n,id) NULL
#define dev_put(dev) ((void)0)
#define NETREG_REGISTERED 1
#define zte_wed_eval_sta_bridge(...) ((void)0)
#define dev_warn_ratelimited(...) ((void)0)
'''
for name in ('void zte_nnp_wed_flow_sta_meta(',
             'bool zte_nnp_wed_flow_get_sta_meta(',
             'void zte_nnp_wed_flow_set_sta_effective(',
             'bool zte_nnp_wed_flow_sta_event(',
             'void zte_nnp_wed_flow_sta_sync_failed('):
    harness += section(flow, name)
harness += section(ops, 'static int zte_nnp_wed_sta_update(')

harness += r'''
enum { OLD = 27, NEW = 51 };
static const u8 phone[6] = { 2, 0, 0, 0, 0, 1 };
static const u8 other[6] = { 2, 0, 0, 0, 0, 2 };

static void reset(void)
{
    assert(!g_wifi_bind_lock && !device.base.datapath_lock && !table.peer_lock && !g_flow.lock);
    memset(&table, 0, sizeof(table));
    for (unsigned i = 0; i < NNP_WIFI_MAX_WCID; i++)
        table.wcid_to_peer[i] = NNP_WIFI_PEER_NONE;
    memset(sta, 0, sizeof(sta));
    g_flow = (struct zte_flow_ctx){ .sta = sta, .w = &provider };
    provider.bands[0].attached = provider.bands[1].attached = 1;
    syncs = resyncs = 0;
}

static void event(const u8 *mac, u16 id, bool authorize, bool remove, bool mlo)
{
    unsigned band = id == OLD ? 0 : 1;
    struct mtk_wed_sta_info info = {
        .wcid = id, .authorize = authorize, .remove = remove,
        .band_idx = band, .is_mlo = mlo, .valid_links = mlo ? 3U : BIT(band),
    };
    ether_addr_copy(info.addr, mac);
    ether_addr_copy(info.mld_addr, mac);
    info.link_wcids[band] = id;
    if (mlo) info.link_wcids[!band] = id == OLD ? NEW : OLD;
    if (!remove) {
        struct zte_wed_sta_meta_msg meta = {
            .wcid = id, .band_idx = band, .vap_ifindex = 100 + (int)band,
        };
        zte_nnp_wed_flow_sta_meta(&meta);
    }
    assert(!zte_nnp_wed_sta_update(NULL, &info));
}

static void update(u16 id, u8 flags)
{
    struct zte_wed_sta_meta_msg meta = {
        .wcid = id, .band_idx = id == OLD ? 0 : 1,
        .rssi = -44, .link_flags = ZTE_WED_STA_FLAG_LINK_UPDATE | flags,
    };
    zte_nnp_wed_flow_sta_meta(&meta);
}

static void gate(const u8 *mac, u16 want, int expected)
{
    for (int out = 0; out < 2; out++) {
        u16 wcid = 0;
        int rc = nnp_wifi_check_flow_gate(&device, mac, out, 0, 0, IPPROTO_TCP,
                                           12001, 443, NULL, &wcid, NULL, NULL, NULL);
        if (rc != expected)
            fprintf(stderr, "gate out=%d want_wcid=%u fb=%u rc=%d expected=%d\n",
                    out, (unsigned)want, (unsigned)sta[want].cpu_fallback, rc, expected);
        assert(rc == expected);
        assert(wcid == (expected ? 0 : want));
    }
}

static void asleep(u8 reason)
{
    event(phone, OLD, false, false, false);
    event(phone, OLD, true, false, false);
    gate(phone, OLD, 0);
    update(OLD, reason);
    assert(sta[OLD].cpu_fallback && table.ps_demote_events == 1 && syncs == 1);
    gate(phone, OLD, -EAGAIN);
}

int main(void)
{
    const u8 reasons[] = { ZTE_WED_STA_FLAG_PS, ZTE_WED_STA_FLAG_TWT,
                           ZTE_WED_STA_FLAG_WEAK_LINK, ZTE_WED_STA_FLAG_PS | ZTE_WED_STA_FLAG_TWT };
    reset();
    asleep(ZTE_WED_STA_FLAG_PS);
    event(phone, OLD, true, false, false); /* same WCID metadata refresh */
    gate(phone, OLD, -EAGAIN);
    update(OLD, ZTE_WED_STA_FLAG_WEAK_LINK);
    assert(table.ps_demote_events == 1 && !resyncs);
    gate(phone, OLD, -EAGAIN);
    update(OLD, 0);
    assert(resyncs == 1);
    gate(phone, OLD, 0);

    reset();
    asleep(ZTE_WED_STA_FLAG_PS);
    event(phone, OLD, false, true, false); /* remove before new association */
    assert(!sta[OLD].valid && !sta[OLD].cpu_fallback);
    assert(table.wcid_to_peer[OLD] == NNP_WIFI_PEER_NONE);
    event(phone, NEW, true, false, false);
    gate(phone, NEW, 0);

    reset();
    asleep(ZTE_WED_STA_FLAG_PS);
    event(other, OLD, true, false, false); /* slot reused by a different client */
    event(phone, OLD, false, true, false);
    assert(g_flow.roam_stale_remove_drop == 1);
    gate(other, OLD, 0);

    reset();
    event(phone, OLD, true, false, true);
    update(OLD, ZTE_WED_STA_FLAG_PS);
    event(phone, NEW, true, false, true); /* MLO primary changed, both links live */
    assert(table.wcid_to_peer[OLD] == table.wcid_to_peer[NEW]);
    gate(phone, NEW, -EAGAIN);
    update(OLD, 0);
    gate(phone, NEW, 0);
    puts("PASS same WCID, conventional disconnect, WCID reuse, MLO primary change");
    fflush(stdout);

    for (unsigned i = 0; i < ARRAY_SIZE(reasons); i++) {
        reset();
        asleep(reasons[i]);
        event(phone, NEW, false, false, false); /* associate before removing OLD */
        assert(!sta[OLD].valid && sta[NEW].valid && !sta[NEW].cpu_fallback);
        assert(table.wcid_to_peer[OLD] == NNP_WIFI_PEER_NONE);
        gate(phone, NEW, -EAGAIN); /* not authorized yet */
        event(phone, NEW, true, false, false);
        update(NEW, 0); /* awake LINK_UPDATE does not emit a fallback edge */
        assert(!sta[NEW].cpu_fallback);
        gate(phone, NEW, 0);
        update(OLD, ZTE_WED_STA_FLAG_PS);
        gate(phone, NEW, 0);
        update(NEW, ZTE_WED_STA_FLAG_PS);
        update(OLD, 0);
        event(phone, OLD, false, true, false);
        gate(phone, NEW, -EAGAIN);
        assert(sta[NEW].cpu_fallback && table.ps_demote_events == 2);
        update(NEW, 0);
        gate(phone, NEW, 0);
        assert(resyncs == 1 && syncs == 2);
    }
    puts("PASS single-link roam, both flow gates, stale LINK_UPDATE and remove");
}
'''
with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp)
    (path / 'test.c').write_text(harness, encoding='utf8')
    subprocess.run([os.environ.get('CC', 'cc'), '-std=gnu11', '-O2', '-Wall', '-Wextra',
                    '-Werror', *shlex.split(os.environ.get('CFLAGS', '')), 'test.c', '-o', 'test'],
                   cwd=path, check=True)
    subprocess.run([str(path / 'test')], cwd=path, check=True)
