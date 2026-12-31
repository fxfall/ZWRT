# SPDX-License-Identifier: GPL-2.0-only
"""Exercise a late WED station refresh after the bridge learns a new port."""
import argparse
import os
from pathlib import Path
import shlex
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path, help='path to zte-nnp-wed/src')
parser.add_argument('--patch', type=Path, help='ZTE bridge patch 369')
args = parser.parse_args()
src = args.source.resolve()


def function(text, signature):
    start = text.index(signature)
    return text[start:text.index('\n}', start) + 2] + '\n'


touch = function((src / 'zte_nnp_wed_flow.c').read_text(encoding='utf8'),
                 'int zte_nnp_wed_flow_fdb_touch(')
if 'br_fdb_refresh_port_rcu(' in touch:
    patch = args.patch or (src.parents[3] / 'target/linux/zte/patches-7.3' /
                           '369-net-bridge-export-fdb-replay-and-stp-rcu.patch')
    diff = patch.read_text(encoding='utf8').split('+++ b/net/bridge/br_fdb.c\n', 1)[1]
    added = '\n'.join(line[1:] for line in diff.splitlines() if line.startswith('+'))
    refresh = function(added, 'int br_fdb_refresh_port_rcu(')
else:
    refresh = ''

harness = r'''
#include <assert.h>
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

typedef uint8_t u8;
typedef uint16_t u16;
#define BIT(i) (1UL << (i))
#define READ_ONCE(x) (x)
#define WRITE_ONCE(x, v) ((x) = (v))
#define test_bit(i, bits) (*(bits) & BIT(i))
enum { BR_FDB_LOCAL, BR_FDB_STATIC, BR_FDB_ADDED_BY_USER, BR_FDB_LOCKED,
       BR_FDB_STICKY, BR_FDB_ADDED_BY_EXT_LEARN };
struct net_bridge { bool hash_lock; } br0;
struct net_bridge_port { struct net_bridge *br; } ap = {&br0}, fttr = {&br0};
struct net_device { struct net_bridge_port *port; u16 vlan, pvid; } wifi = {&ap, 0, 0};
struct net_bridge_fdb_entry {
    struct net_bridge_port *dst;
    unsigned long flags, updated, used;
} entries[4096];
static const u8 phone[6] = {2, 0, 0, 0, 0, 1};
static bool in_rcu, detached, no_memory, vlan_filter;
static unsigned int notifications, touches;
static int nnp_result;
static unsigned long jiffies = 100;

#define is_valid_ether_addr(mac) (!((mac)[0] & 1) && memcmp(mac, (u8[6]){0}, 6))
#define netif_is_bridge_port(dev) ((dev)->port != NULL)
#define is_vlan_dev(dev) ((dev)->vlan != 0)
#define vlan_dev_vlan_id(dev) ((dev)->vlan)
#define netdev_master_upper_dev_get_rcu(dev) (assert(in_rcu), (dev))
#define br_vlan_enabled(dev) (vlan_filter)
#define br_vlan_get_pvid_rcu(dev, vid) (*(vid) = (dev)->pvid, 0)
static void rcu_read_lock(void) { assert(!in_rcu); in_rcu = true; }
static void rcu_read_unlock(void) { assert(in_rcu && !br0.hash_lock); in_rcu = false; }
static int nnp_wifi_l2_fdb_touch(const u8 *mac)
{
    assert(!in_rcu && !br0.hash_lock && !memcmp(mac, phone, 6));
    touches++;
    return nnp_result;
}
'''
legacy = r'''
/* The old ADD_TO_BRIDGE notification moves an existing dynamic entry. */
struct switchdev_notifier_fdb_info {
    int info;
    const u8 *addr;
    u16 vid;
    bool added_by_user, offloaded;
};
#define call_switchdev_notifiers(event, dev, data, extack) \
    (entries[((struct switchdev_notifier_fdb_info *)(data))->vid].dst = (dev)->port)
'''
bridge = r'''
#define br_port_get_check_rcu(dev) (assert(in_rcu), detached ? NULL : (dev)->port)
#define RTM_NEWNEIGH 1
static void spin_lock_bh(bool *lock)
{
    assert(in_rcu && lock == &br0.hash_lock && !*lock);
    *lock = true;
}
static void spin_unlock_bh(bool *lock)
{
    assert(in_rcu && lock == &br0.hash_lock && *lock);
    *lock = false;
}
static struct net_bridge_fdb_entry *br_fdb_find(struct net_bridge *br, const u8 *mac, u16 vid)
{
    assert(br == &br0 && br->hash_lock && !memcmp(mac, phone, 6) && vid < 4096);
    return entries[vid].dst ? &entries[vid] : NULL;
}
static struct net_bridge_fdb_entry *fdb_create(struct net_bridge *br, struct net_bridge_port *p,
                                               const u8 *mac, u16 vid, unsigned long flags)
{
    assert(!br_fdb_find(br, mac, vid) && p == &ap && flags == BIT(BR_FDB_ADDED_BY_EXT_LEARN));
    if (no_memory) return NULL;
    entries[vid] = (struct net_bridge_fdb_entry){p, flags, jiffies, jiffies};
    return &entries[vid];
}
static void fdb_notify(struct net_bridge *br, struct net_bridge_fdb_entry *f, int type, bool swdev)
{
    assert(br == &br0 && br->hash_lock && f->dst == &ap && type == RTM_NEWNEIGH && !swdev);
    notifications++;
}
'''
harness += (bridge + refresh if refresh else legacy) + touch + r'''

static int tick(struct net_device *dev)
{
    int err = zte_nnp_wed_flow_fdb_touch(1, phone, dev);
    assert(!in_rcu && !br0.hash_lock);
    return err;
}
static void reject(struct net_bridge_port *dst, unsigned long flags, int expected)
{
    entries[0] = (struct net_bridge_fdb_entry){dst, flags, 1, 2};
    int err = tick(&wifi);
    assert(entries[0].dst == dst && entries[0].flags == flags);
    assert(entries[0].updated == 1 && entries[0].used == 2);
    assert(err == expected && !touches && !notifications);
}
int main(void)
{
    /* The old station's 15 s timer fires after the first frame on fttr0. */
    reject(&fttr, 0, -EXDEV);
    reject(&fttr, BIT(BR_FDB_ADDED_BY_EXT_LEARN), -EXDEV);
    for (unsigned i = BR_FDB_LOCAL; i <= BR_FDB_STICKY; i++)
        reject(&ap, BIT(i), -EPERM);
    detached = true;
    reject(&ap, 0, -ENODEV);
    detached = false;

    /* A genuine return on the AP permits refresh without changing ownership. */
    entries[0] = (struct net_bridge_fdb_entry){&fttr, 0, 1, 2};
    entries[0].dst = &ap;
    assert(!tick(&wifi) && touches == 1 && !notifications);
    assert(entries[0].dst == &ap && !entries[0].flags);
    assert(entries[0].updated == jiffies && entries[0].used == 2);

    /* The same MAC can have independent owners on VID 0, the PVID and a VLAN. */
    entries[0].dst = &fttr;
    wifi.pvid = 9;
    assert(tick(&wifi) == -EXDEV && touches == 1);
    vlan_filter = true;
    no_memory = true;
    assert(tick(&wifi) == -ENOMEM && !entries[9].dst && !notifications && touches == 1);
    no_memory = false;
    assert(!tick(&wifi) && entries[9].dst == &ap && notifications == 1 && touches == 2);
    jiffies++;
    assert(!tick(&wifi) && notifications == 1 && touches == 3);
    assert(entries[9].updated == jiffies && entries[9].used == jiffies);
    assert(entries[9].flags == BIT(BR_FDB_ADDED_BY_EXT_LEARN));
    wifi.vlan = 17;
    assert(!tick(&wifi) && entries[17].dst == &ap && notifications == 2 && touches == 4);
    assert(entries[0].dst == &fttr && entries[9].dst == &ap);

    const u8 invalid[6] = {1};
    assert(zte_nnp_wed_flow_fdb_touch(1, invalid, &wifi) == -EINVAL);
    assert(zte_nnp_wed_flow_fdb_touch(1, NULL, &wifi) == -EINVAL && touches == 4);
    struct net_device standalone = {0};
    nnp_result = -ENOENT;
    assert(!tick(&standalone) && touches == 5);
    nnp_result = -EIO;
    assert(tick(NULL) == -EIO && touches == 6 && notifications == 2);
    puts("PASS WED FDB refresh, roam, protected entries, VLAN, allocation and lock scope");
}
'''

with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp)
    (path / 'test.c').write_text(harness, encoding='utf8')
    subprocess.run([os.environ.get('CC', 'cc'), '-std=gnu11', '-O2', '-Wall', '-Wextra',
                    '-Werror', *shlex.split(os.environ.get('CFLAGS', '')), 'test.c', '-o', 'test'],
                   cwd=path, check=True)
    subprocess.run([str(path / 'test')], cwd=path, check=True)
