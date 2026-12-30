"""Exercise the driver's PON echo filter and its place in the TX/RX paths."""
import argparse
import os
from pathlib import Path
import re
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path, help='path to package/kernel/nnp/src')
src = parser.parse_args().source
hdr = (src / 'nnp_pon_hw.h').read_text(encoding='utf8')
pon = (src / 'nnp_pon_hw.c').read_text(encoding='utf8')
mod = (src / 'nnp_kmod.c').read_text(encoding='utf8')
slots = hdr[hdr.index('#define NNP_PON_ECHO_BUCKETS'):hdr.index('struct nnp_pon_serdes_desc {')]
echo = pon[pon.index('static u16 nnp_pon_extract_skb_vid('):pon.index('bool nnp_pon_select_tx_meta4(')]

# Keep the actual order of VLAN fixup, padding and echo handling. The PON
# netdev has no companion tag, so omit the unrelated companion branch.
start = mod.index('if (unlikely(np->is_pon_port && priv->pon_has_vlan_rewrite))')
tx = mod[start:mod.index('dma = dma_map_single(', start)]
tx = re.sub(r'if \(unlikely\(np->companion_tpid != 0U\)\) \{.*?\n\t}', '', tx, flags=re.S)
rx = '\n'.join(m[0] for m in re.finditer(
    r'^([ \t]*)if \(unlikely\(rx_dev == READ_ONCE\(priv->pon_ndev\) &&.*?\n\1}',
    mod, re.M | re.S))
assert tx.count('nnp_pon_record_bcast_tx(') == rx.count('nnp_pon_should_drop_bcast_echo(') == 1
assert rx.count('nnp_pon_rx_vlan_fixup(') == 1

harness = r'''
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
typedef uint8_t u8;
typedef uint16_t u16;
typedef uint32_t u32;
#define ETH_ALEN 6
#define ETH_HLEN 14
#define ETH_ZLEN 60
#define ETH_P_8021Q 0x8100
#define ETH_P_8021AD 0x88a8
#define READ_ONCE(x) (x)
#define unlikely(x) (x)
#define min_t(t,a,b) ((t)(a) < (t)(b) ? (a) : (b))
#define is_multicast_ether_addr(a) ((a)[0] & 1)
#define is_link_local_ether_addr(a) (!memcmp(a, "\x01\x80\xc2\x00\x00", 5) && (a)[5] < 16)
#define ether_addr_copy(a,b) memcpy(a,b,ETH_ALEN)
#define ether_addr_equal(a,b) (!memcmp(a,b,ETH_ALEN))
#define skb_vlan_tag_present(s) false
#define skb_vlan_tag_get_id(s) 0
#define netif_is_bridge_port(d) (*(d))
#define spin_lock_bh(l) assert(!(*(l))++)
#define spin_unlock_bh(l) assert(--(*(l)) == 0)
#define time_after(a,b) ((a) > (b))
#define msecs_to_jiffies(t) (t)
#define dev_kfree_skb_any(s) ((void)(s))
#define NETDEV_TX_OK false
static unsigned long jiffies;
static u16 get_unaligned_be16(const u8 *p) { return (p[0] << 8) | p[1]; }
struct sk_buff { u8 data[128]; u32 len; };
''' + slots + r'''
struct nnp_pon_ctx {
    bool *ndev;
    int echo_lock;
    struct nnp_pon_echo_slot echo_ring[NNP_PON_ECHO_BUCKETS][NNP_PON_ECHO_WAYS];
    u8 echo_repl[NNP_PON_ECHO_BUCKETS];
    unsigned echo_drops;
};
struct nnp_priv { struct nnp_pon_ctx *pon; bool *pon_ndev, pon_has_vlan_rewrite; };
''' + echo + r'''
static int skb_put_padto(struct sk_buff *s, u32 n) {
    assert(n >= s->len && n <= sizeof(s->data));
    memset(s->data + s->len, 0, n - s->len);
    s->len = n;
    return 0;
}
/* Model PUSH_ANI: TX adds a wire tag and RX removes it. */
static int nnp_pon_tx_vlan_fixup(struct nnp_priv *p, struct sk_buff **ps) {
    struct sk_buff *s = *ps;
    assert(p->pon_has_vlan_rewrite && s->len + 4 <= sizeof(s->data));
    memmove(s->data + 16, s->data + 12, s->len - 12);
    memcpy(s->data + 12, "\x81\x00\x00\x25", 4);
    s->len += 4;
    return 0;
}
static int nnp_pon_rx_vlan_fixup(struct nnp_priv *p, struct sk_buff *s) {
    assert(p->pon_has_vlan_rewrite && s->len >= 18);
    memmove(s->data + 12, s->data + 16, s->len - 16);
    s->len -= 4;
    return 0;
}
static bool send_frame(struct nnp_priv *priv, struct sk_buff *skb) {
    struct { bool is_pon_port; } port = {true}, *np = &port;
''' + tx + r'''
    return true;
}
static bool dropped(struct nnp_priv *priv, struct sk_buff frame) {
    struct sk_buff *skb = &frame;
    bool *rx_dev = priv->pon_ndev;
''' + rx + r'''
    return false;
repost_rx_buf:
    return true;
}
static void check(u32 len, bool tag) {
    bool bridged = true;
    struct nnp_pon_ctx ctx = {.ndev = &bridged};
    struct nnp_priv p = {&ctx, &bridged, tag};
    struct sk_buff wire = {.len = len};
    memset(wire.data, 0xff, 6);
    wire.data[6] = 2;
    wire.data[12] = 8;
    wire.data[13] = 6;
    wire.data[41] = 1;
    memset(wire.data + len, 0xa5, sizeof(wire.data) - len);
    jiffies = 0;
    assert(send_frame(&p, &wire));
    u32 n = len + (tag ? 4 : 0);
    assert(wire.len == (n < ETH_ZLEN ? ETH_ZLEN : n));
    for (u32 i = n; i < wire.len; i++) assert(wire.data[i] == 0);
    assert(dropped(&p, wire));
    /* Same source, different ARP target; different source; different VID. */
    struct sk_buff other = wire;
    other.data[tag ? 45 : 41]++;
    assert(!dropped(&p, other));
    other = wire;
    other.data[7]++;
    assert(!dropped(&p, other));
    if (tag) {
        other = wire;
        other.data[15]++;
        assert(!dropped(&p, other));
    }
    bridged = false;
    assert(!dropped(&p, wire));
    bridged = true;
    jiffies = 101;
    assert(!dropped(&p, wire));
    /* Reserved link-local destinations, including STP, must pass. */
    memcpy(wire.data, "\x01\x80\xc2\x00\x00\x00", 6);
    for (u8 i = 0; i < 16; ++i) {
        wire.data[5] = i;
        nnp_pon_record_bcast_tx(&p, &wire);
        assert(!dropped(&p, wire));
    }
    assert(ctx.echo_drops == 1 && ctx.echo_lock == 0);
}
int main(void) {
    for (unsigned i = 0; i < 2; i++) {
        check(42, i);
        check(60, i);
        check(96, i);
    }
    puts("PASS PON echo: padding, wire VID, distinct frames, bridge, expiry and STP");
}
'''

with tempfile.TemporaryDirectory() as temp:
    path = Path(temp)
    (path / 'test.c').write_text(harness, encoding='utf8')
    subprocess.run([os.getenv('CC', 'cc'), '-std=gnu11', '-O2', '-Wall', '-Wextra',
                    '-Werror', 'test.c', '-o', 'test'], cwd=path, check=True)
    subprocess.run([str(path / 'test')], cwd=path, check=True)
