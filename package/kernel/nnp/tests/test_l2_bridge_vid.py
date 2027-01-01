# SPDX-License-Identifier: GPL-2.0-only
"""Check wired bridge and sink VID selection against live SDT 1 owners."""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path, help='path to package/kernel/nnp/src')
src = parser.parse_args().source
kmod = (src / 'nnp_kmod.c').read_text(encoding='utf8')
state = (src / 'nnp_kmod.h').read_text(encoding='utf8')
manifest = (src / 'nnp_manifest.h').read_text(encoding='utf8')


def section(text, start, stop):
    pos = text.index(start)
    return text[pos:text.index(stop, pos)]


harness = r'''
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
typedef uint8_t u8;
typedef uint16_t u16;
typedef uint64_t u64;
typedef unsigned int seqlock_t;
#define ARRAY_SIZE(a) (sizeof(a) / sizeof((a)[0]))
#define BIT_ULL(n) (1ULL << (n))
struct nnp_priv { bool companion_port; };
struct nnp_kmod_priv {
'''
harness += section(manifest, '#define NNP_SDT0_MAX_PORTS', '\n') + '\n'
harness += section(state, '#define NNP_MAX_L2_BRIDGES', 'u32 profile_switches;')
harness += section(state, 'bool l2_fdb_work_busy;', '} mdb_shadow[32];') + '} mdb_shadow[32];\n'
harness += section(state, 'struct work_struct l2b_h_igmp_work;\n', '} l2b_h_mcast[NNP_L2B_H_MCAST_MAX];').split('\n', 1)[1]
harness += '} l2b_h_mcast[NNP_L2B_H_MCAST_MAX];\n};\n'
for signature in ('static int nnp_l2_br_snap_find(', 'static bool nnp_l2_br_new_vid_used(',
                  'static bool nnp_l2_shadow_vid_busy_locked(',
                  'static u16 nnp_l2_shadow_pseudo_vid_mask_locked('):
    if signature in kmod:
        harness += section(kmod, signature, '\n}') + '\n}\n'
harness += r'''
static struct nnp_kmod_priv dev;
static bool defer_delete;

/* The handoff fixture has one old hardware key. Allow a delayed retirement. */
static void nnp_l2_fdb_flush_bridge_locked(struct nnp_kmod_priv *vpriv, int bridge)
{
    if (!defer_delete && vpriv->l2_fdb_shadow[0].br_ifindex == bridge)
        vpriv->l2_fdb_shadow[0].active = false;
}

/* Slot 0 is the primary bridge. Bridge 2 uses either two bare ports or
 * two VLAN subinterfaces on otherwise unbridged parent ports. */
static bool check_bridge(u16 subif_vid, u16 old_sink_vid, u16 pon_vid, u16 mcast_vid,
                         u16 expected_vid, u16 expected_sink)
{
    struct nnp_kmod_priv *vpriv = &dev;
    const struct nnp_priv *priv = &(struct nnp_priv){0};
    unsigned int i, cand_cnt = 1, next_slot = 1;
    const u64 ports = BIT_ULL(4) | BIT_ULL(5);
    u64 direct_br_hp_mask = 0, subif_l2_en_mask = 0;
    u16 sys_pseudo_vid_mask = 0, new_sink_vid = 0;
    u8 primary_hp = 3, comp_hp = 6;
    bool primary_in_direct_br, shared_comp_blocks_subif, comp_lan_in_slot0 = false;
    bool any_br_remapped = false;

    memset(dev.l2_sync_new, 0, sizeof(dev.l2_sync_new));
    dev.l2_sync_new[0].active = dev.l2_sync_new[0].is_primary = true;
    dev.l2_sync_new[0].br_ifindex = 1;
    dev.l2_sync_cands[0] = (typeof(dev.l2_sync_cands[0])){
        .br_ifindex = 2, .direct_cnt = subif_vid ? 0 : 2,
        .subif_cnt = subif_vid ? 2 : 0, .subif_vid = subif_vid,
        .pon_uc_cnt = !!pon_vid, .pon_uc_vid = pon_vid,
        .pon_mc_cnt = !!mcast_vid, .pon_mc_vid = mcast_vid,
        .direct_hp_mask = subif_vid ? 0 : ports, .subif_hp_mask = subif_vid ? ports : 0
    };
'''
# Use the driver's four secondary bridge passes before H-mode publication.
harness += section(kmod, '/* Pass 1: Keep existing Type A', 'rcu_read_unlock();')
harness += section(kmod, '/* Flush only bridges that disappeared', '\n\t}\n') + '\n\t}\n'
harness += r'''
    assert(next_slot == (expected_vid ? 2U : 1U));
    assert(dev.l2_sync_new[1].active == !!expected_vid);
    assert(dev.l2_sync_new[1].untagged_vid12 == expected_vid);
    assert(dev.l2_sync_new[1].br_ifindex == (expected_vid ? 2 : 0));
    assert(dev.l2_sync_new[1].is_pon_br == !!(pon_vid && expected_vid));
    if (pon_vid && expected_vid) {
        assert(dev.l2_sync_new[1].pon_vid12 == pon_vid);
        assert(dev.l2_sync_new[1].pon_mcast_vid12 == mcast_vid);
        assert(dev.l2_sync_new[1].lan_subif_vid12 == subif_vid);
        assert(dev.l2_sync_new[1].lan_strict_untagged == !subif_vid);
    }
    assert(new_sink_vid == expected_sink);
    assert(direct_br_hp_mask == (expected_vid && !subif_vid ? ports : 0));
    assert(subif_l2_en_mask == (expected_vid && subif_vid ? ports : 0));
    return any_br_remapped;
}

static bool check(u16 subif_vid, u16 old_sink_vid, u16 expected_vid, u16 expected_sink)
{
    return check_bridge(subif_vid, old_sink_vid, 0, 0, expected_vid, expected_sink);
}

/* One LAN port on the VLAN-filtered primary bridge. Feed its membership into
 * the driver's H-mode key selection and secondary-bridge collision checks. */
static bool h_active(u16 br_vid, u16 pon_vid, bool untagged)
{
    struct nnp_kmod_priv *vpriv = &dev;
    unsigned int i, j;
    bool any_active = false;
    memset(dev.l2b_h_sync_new, 0, sizeof(dev.l2b_h_sync_new));
    dev.l2b_h_sync_new[0].active = true;
    dev.l2b_h_sync_new[0].br_vid = br_vid;
    dev.l2b_h_sync_new[0].pon_vid = pon_vid;
    for (i = 0; i < 1; ++i) {
        u8 sole_hp = 3;
        int sole_ifidx = 9;
        bool sole_untag = untagged;
        unsigned int lan_cnt = 1;
        u64 untag_mask = untagged ? BIT_ULL(sole_hp) : 0;
        u64 tag_mask = untagged ? 0 : BIT_ULL(sole_hp);
'''
harness += section(kmod, '/* Require >= 1 LAN member', 'rcu_read_unlock();')
harness += r'''
    return any_active;
}

static void pon_ownership(void)
{
    const u16 top = NNP_L2_PSEUDO_VID_TOP;
    memset(&dev, 0, sizeof(dev));

    /* Standalone PON bridges must respect live keys on both sides of a swap. */
    dev.l2_fdb_shadow[0].active = true;
    dev.l2_fdb_shadow[0].br_ifindex = 1;
    dev.l2_fdb_shadow[0].vid12 = 100;
    check_bridge(10, 0, 100, 200, 0, 0);
    dev.l2_fdb_shadow[0].vid12 = 10;
    check_bridge(10, 0, 100, 200, 0, 0);
    dev.l2_fdb_shadow[0].active = false;
    check_bridge(0, 0, 100, 200, 100, 0);
    check_bridge(10, 0, 100, 200, 10, top);

    /* Tagged LAN uses the bridge VID, untagged LAN the PON VID. Neither key
     * may collide with the standalone bridge's RX-only multicast VID. */
    assert(h_active(201, 300, false));
    assert(h_active(200, 300, true));
    assert(!h_active(201, 200, false));
    assert(!h_active(200, 300, false));

    /* Q5 can still own the multicast key after its bridge changes. */
    dev.l2b_h_mcast[0].active = true;
    dev.l2b_h_mcast[0].br_ifindex = 1;
    dev.l2b_h_mcast[0].pon_vid = 200;
    check_bridge(10, 0, 100, 200, 0, 0);
    dev.l2b_h_mcast[0].br_ifindex = 2;
    check_bridge(10, 0, 100, 200, 10, top);
    dev.l2b_h_mcast[0].active = false;

    dev.mdb_shadow[0].active = true;
    dev.mdb_shadow[0].br_ifindex = 1;
    dev.mdb_shadow[0].vid12 = 200;
    check_bridge(10, 0, 100, 200, 0, 0);
    dev.mdb_shadow[0].br_ifindex = 2; /* Own multicast key remains reusable. */
    check_bridge(10, 0, 100, 200, 10, top);
    check_bridge(10, 0, 100, 10, 0, 0);
    check_bridge(10, 0, 100, top, 10, top - 1);
}

static void handoff(bool delayed)
{
    memset(&dev, 0, sizeof(dev));
    dev.l2_sync_old[1].active = dev.l2_sync_old[1].subif_only = true;
    dev.l2_sync_old[1].br_ifindex = 3;
    dev.l2_sync_old[1].untagged_vid12 = 23;
    dev.l2_fdb_shadow[0].active = true;
    dev.l2_fdb_shadow[0].br_ifindex = 3;
    dev.l2_fdb_shadow[0].vid12 = 23;
    defer_delete = delayed;

    /* The disappearing bridge still owns VID 23 during selection. */
    assert(check(23, 0, 0, 0));
    memcpy(dev.l2_sync_old, dev.l2_sync_new, sizeof(dev.l2_sync_old));
    assert(dev.l2_fdb_shadow[0].active == delayed);
    if (delayed) {
        assert(!check(23, 0, 0, 0)); /* No workqueue loop on a busy key. */
        dev.l2_fdb_shadow[0].active = false;
    }
    assert(!check(23, 0, 23, NNP_L2_PSEUDO_VID_TOP));
}

int main(void)
{
    const u16 top = NNP_L2_PSEUDO_VID_TOP;

    /* An existing tagged unicast or multicast owner blocks a new bridge. */
    dev.l2_fdb_shadow[0].active = true;
    dev.l2_fdb_shadow[0].br_ifindex = 1;
    dev.l2_fdb_shadow[0].br_raw_vid = dev.l2_fdb_shadow[0].vid12 = 23;
    check(23, 0, 0, 0);
    dev.l2_fdb_shadow[0].active = false;
    check(23, 0, 23, top);
    dev.mdb_shadow[0].active = true;
    dev.mdb_shadow[0].br_ifindex = 1;
    dev.mdb_shadow[0].vid12 = 23;
    check(23, 0, 0, 0);
    dev.mdb_shadow[0].br_ifindex = 2;
    check(23, 0, 23, top);
    dev.mdb_shadow[0].active = false;
    dev.l2_fdb_shadow[0].active = true;
    dev.l2_fdb_shadow[0].vid12 = 0; /* PVID 23 normalized to zero. */
    check(23, 0, 23, top);

    /* A new pseudo-VID or a reused sink must skip occupied keys. */
    dev.l2_fdb_shadow[0].vid12 = top;
    dev.mdb_shadow[0].active = true;
    dev.mdb_shadow[0].br_ifindex = 1;
    dev.mdb_shadow[0].vid12 = top - 1;
    check(0, 0, top - 2, 0);
    check(23, top, 23, top - 2);
    dev.l2_sync_old[1].active = true;
    dev.l2_sync_old[1].br_ifindex = 2;
    dev.l2_sync_old[1].untagged_vid12 = top;
    check(0, 0, top - 2, 0);
    dev.l2_fdb_shadow[0].br_ifindex = 2;
    check(0, 0, top, 0); /* Keep the bridge's own live mapping. */

    for (unsigned i = 0; i <= top - NNP_L2_PSEUDO_VID_MIN; ++i) {
        dev.l2_fdb_shadow[i].active = true;
        dev.l2_fdb_shadow[i].br_ifindex = 1;
        dev.l2_fdb_shadow[i].vid12 = top - i;
    }
    check(0, 0, 0, 0);
    check(23, 0, 0, 0);
    handoff(false);
    handoff(true);
    pon_ownership();
    puts("PASS bridge VID allocation, FDB/MDB ownership, PON, H-mode, sink fallback and handoff");
}
'''

with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp)
    (path / 'test.c').write_text(harness, encoding='utf8')
    subprocess.run([os.getenv('CC', 'cc'), '-std=gnu11', '-O2', '-Wall', '-Wextra',
                    '-Werror', 'test.c', '-o', 'test'], cwd=path, check=True)
    subprocess.run([str(path / 'test')], cwd=path, check=True)
