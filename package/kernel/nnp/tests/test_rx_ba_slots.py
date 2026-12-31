# SPDX-License-Identifier: GPL-2.0-only
"""Drive the NNP RX BA command path against a slot-aware reorder engine."""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path, help='path to package/kernel/nnp/src')
src = parser.parse_args().source
api = (src / 'nnp_ext_api.h').read_text(encoding='utf8')
wifi = (src / 'nnp_wifi_accel.c').read_text(encoding='utf8')


def section(text, start, stop):
    pos = text.index(start)
    return text[pos:text.index(stop, pos)]


harness = r'''
#include <assert.h>
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
typedef uint8_t u8;
typedef uint16_t u16;
typedef uint32_t u32;
#define BIT(n) (1UL << (n))
#define min_t(t,a,b) ((t)(a) < (t)(b) ? (t)(a) : (t)(b))
#define time_before(a,b) ((long)((a) - (b)) < 0)
#define time_after_eq(a,b) (!time_before(a,b))
#define HZ 100U
#define mutex_lock(p) assert((*(p))++ == 0)
#define mutex_unlock(p) assert(--(*(p)) == 0)
static unsigned long jiffies;
static int g_wifi_bind_lock;
'''
harness += section(api, '#define NNP_WIFI_MAX_MLO_LINKS', '/* Chip generation')
harness += section(api, 'enum nnp_wifi_rx_ba_op {', 'struct nnp_wifi_hw_cfg {')
harness += section(wifi, '#define NNP_WIFI_SDT18_TID_VALID', '\n\n') + '\n'
harness += section(wifi, '#define NNP_REORDER_CMD_SETUP', '\n\n') + '\n'
harness += section(wifi, 'struct nnp_wifi_ba_slot {', 'struct nnp_wifi_accel_state {')
# Keep the same collision test usable against the original driver.
harness += '#define RETIRING(s) ' + ('((s)->retiring)' if '->retiring' in wifi else '0') + '\n'
harness += r'''
struct nnp_wifi_accel_state {
    u16 sdt18_shadow[NNP_WIFI_MAX_WCID][8];
    struct nnp_wifi_ba_slot ba_slots[NNP_WIFI_MAX_HW_BAIDS];
    u8 max_hw_baids;
};
struct nnp_priv { int datapath_lock, np_ind_lock; };
struct nnp_kmod_priv { struct nnp_priv base; struct nnp_wifi_accel_state *wifi_accel; };
static struct nnp_wifi_accel_state st;
static struct nnp_kmod_priv dev = { .wifi_accel = &st }, *g_active_vpriv = &dev;
static struct nnp_wifi_rx_ba_req req;
static u16 rows[NNP_WIFI_MAX_WCID][8], win[NNP_WIFI_MAX_HW_BAIDS];
static int fault, setups, flushed;
enum { ROW_WRITE = 4, ROW_WRITE_ONCE, ROW_WRITE_SECOND };

static int nnp_wifi_write_sdt18_row_locked(struct nnp_kmod_priv *v, u16 wcid)
{
    assert(v == &dev && v->base.datapath_lock && !v->base.np_ind_lock);
    if (fault == ROW_WRITE) return -EIO;
    if (fault == ROW_WRITE_ONCE || (fault == ROW_WRITE_SECOND && wcid == 2)) {
        fault = -1;
        return -EIO;
    }
    memcpy(rows[wcid], st.sdt18_shadow[wcid], sizeof(rows[wcid]));
    return 0;
}

static int nnp_reorder_exec_ba_cmd_locked(struct nnp_priv *p, u8 id, u8 cmd,
                                           u8 amsdu, u8 code, u16 ssn)
{
    (void)amsdu;
    (void)ssn;
    assert(p->datapath_lock && p->np_ind_lock && id < st.max_hw_baids);
    if (cmd == NNP_REORDER_CMD_SETUP) {
        setups++;
        assert(!win[id] && code <= 5);
        /* A 256-frame session uses both the even and following odd DDR slots. */
        if (code == 5) assert(!(id & 1) && id + 1 < st.max_hw_baids && !win[id + 1]);
        if (id & 1) assert(win[id - 1] != 256);
        if (fault == cmd) return -EIO;
        win[id] = 8U << code;
    } else {
        if (cmd == NNP_REORDER_CMD_BAR_SSN) {
            assert(win[id]);
            return 0;
        }
        assert(win[id] || fault == NNP_REORDER_CMD_SETUP);
        const struct nnp_wifi_ba_slot *s = &st.ba_slots[id];
        for (unsigned i = 0; i < s->num_links; i++)
            assert(!rows[s->link_wcids12[i]][s->tid3]);
        if (fault == cmd) return -EIO;
        if (cmd == NNP_REORDER_CMD_FLUSH) flushed = id;
        else {
            assert(cmd == NNP_REORDER_CMD_DELETE && flushed == id);
            win[id] = 0;
            flushed = -1;
        }
    }
    return 0;
}
#define nnp_reorder_sync_tu_aging_locked(v) ((void)(v))
'''
harness += section(wifi, 'static inline u8 nnp_wifi_win_size_to_code(', '\n}') + '\n}\n'
harness += section(wifi, 'static int nnp_find_ba_slot_locked(',
                   'EXPORT_SYMBOL_GPL(nnp_wifi_rx_ba_cmd)')
harness += r'''
static void reset(u8 cap)
{
    memset(&st, 0, sizeof(st));
    memset(rows, 0, sizeof(rows));
    memset(win, 0, sizeof(win));
    st.max_hw_baids = cap;
    fault = flushed = -1;
    setups = 0;
}

static int run(u8 op, u16 wcid, u8 tid, u16 size, u16 link)
{
    req = (struct nnp_wifi_rx_ba_req){
        .op = op, .primary_wcid12 = wcid, .tid3 = tid, .win_size = size,
        .ssn12 = 71, .num_links = link ? 2 : 0, .is_mlo_shared = !!link,
        .link_wcids12 = { wcid, link },
    };
    jiffies += 31 * HZ;
    int rc = nnp_wifi_rx_ba_cmd(&req);
    assert(!g_wifi_bind_lock && !dev.base.datapath_lock && !dev.base.np_ind_lock);
    if (rc) return rc;
    for (unsigned i = 0; i < NNP_WIFI_MAX_HW_BAIDS; i++) {
        const struct nnp_wifi_ba_slot *s = &st.ba_slots[i];
        assert(!!s->in_use == !!win[i]); /* companions are not live sessions */
        if (!win[i]) continue;
        assert(s->win_size == win[i]);
        u16 value = 0x8000 | (s->is_mlo_shared ? 0x4000 : 0) | s->win_code3 << 8 | i;
        for (unsigned j = 0; j < s->num_links; j++)
            assert(rows[s->link_wcids12[j]][s->tid3] == (RETIRING(s) ? 0 : value));
    }
    assert(!memcmp(rows, st.sdt18_shadow, sizeof(rows)));
    return req.out_baid;
}
#define add(w,n) run(NNP_WIFI_RX_BA_SETUP, w, 0, n, 0)
#define del(w) run(NNP_WIFI_RX_BA_TEARDOWN, w, 0, 0, 0)
#define bar(w) run(NNP_WIFI_RX_BA_BAR_SSN, w, 0, 0, 0)

int main(void)
{
    static const u16 sizes[] = { 256, 256, 129, 512, 1024 };
    reset(32);
    for (int i = 0; i < 16; i++) {
        int id = add(i + 1, sizes[i % 5]);
        assert(id >= 0 && win[id] == 256 && !req.evicted);
    }
    assert(bar(1) >= 0);
    assert(add(17, 256) >= 0 && req.evicted && req.evicted_wcid12 == 2);
    assert(rows[1][0] && !rows[2][0] && rows[17][0]);

    reset(0);
    assert(add(1, 64) == -ENOSPC && !setups);
    reset(1);
    assert(add(1, 256) == -ENOSPC && !setups);
    assert(add(1, 128) == 0);
    assert(add(1, 256) == -ENOSPC && !rows[1][0] && !win[0]);
    reset(11);
    for (int w = 1; w <= 5; w++) assert(add(w, 256) >= 0 && !req.evicted);
    assert(add(6, 64) == 10 && !req.evicted);

    /* Two independent narrow sessions cannot both be reported as evicted. */
    reset(3);
    assert(add(1, 256) == 0 && add(2, 64) == 2);
    assert(del(1) == 0 && !rows[1][0] && bar(1) == -ENOENT);
    int a = add(3, 64), b = add(4, 128);
    assert(a >= 0 && b >= 0 && a + b == 1 && !req.evicted);
    assert(add(5, 256) == -ENOSPC && !req.evicted);
    assert(rows[2][0] && rows[3][0] && rows[4][0]);
    assert(del(a ? 4 : 3) == 0);
    assert(add(5, 256) == 0 && req.evicted && req.evicted_wcid12 == (a ? 3 : 4));
    assert(rows[2][0] && win[2] == 64);

    /* Grow an odd BAID with its neighbour busy. Shrink and reuse the buddy. */
    reset(4);
    int owner[4] = {0};
    for (int w = 1; w <= 4; w++) {
        int id = add(w, 64);
        assert(id >= 0 && id < 4 && !owner[id] && !req.evicted);
        owner[id] = w;
    }
    assert(del(owner[2]) == 2 && del(owner[3]) == 3);
    assert(add(owner[1], 512) == 2 && !req.evicted && !win[1] && win[0] == 64);
    assert(add(5, 64) == 1 && !req.evicted);
    assert(add(owner[1], 64) == 2 && add(6, 128) == 3 && !req.evicted);

    reset(2);
    assert(run(NNP_WIFI_RX_BA_SETUP, 1, 0, 256, 2) == 0);
    assert(rows[1][0] == 0xc500 && rows[2][0] == 0xc500 && bar(2) == 0);
    assert(del(2) == 0 && !rows[1][0] && !rows[2][0]);
    assert(add(1, 32) >= 0 && run(NNP_WIFI_RX_BA_SETUP, 1, 1, 16, 0) >= 0);
    assert(rows[1][0] && rows[1][1] && rows[1][0] != rows[1][1]);

    /* A shared request cannot silently absorb two existing sessions. */
    reset(4);
    a = add(1, 64);
    b = add(2, 128);
    assert(a >= 0 && b >= 0 && a != b);
    u16 left = rows[1][0], right = rows[2][0];
    assert(run(NNP_WIFI_RX_BA_SETUP, 1, 0, 256, 2) == -EBUSY);
    assert(!req.evicted && setups == 2 && rows[1][0] == left && rows[2][0] == right);
    assert(bar(1) == a && bar(2) == b);

    /* STOP also carries the MLO link list. The other link may have its
     * own session at a lower BAID after a rejected shared setup. */
    reset(4);
    b = add(2, 128);
    a = add(1, 64);
    assert(b >= 0 && a > b);
    assert(run(NNP_WIFI_RX_BA_SETUP, 1, 0, 256, 2) == -EBUSY);
    assert(run(NNP_WIFI_RX_BA_BAR_SSN, 1, 0, 0, 2) == a);
    assert(run(NNP_WIFI_RX_BA_TEARDOWN, 1, 0, 0, 2) == a);
    assert(!rows[1][0] && rows[2][0] && bar(2) == b);
    assert(run(NNP_WIFI_RX_BA_TEARDOWN, 1, 0, 0, 2) >= 0);
    assert(rows[2][0] && bar(2) == b);

    /* On a partial MLO unbind failure keep the first link usable too.
     * Failed SETUP must instead remove the partially published row. */
    reset(2);
    assert(run(NNP_WIFI_RX_BA_SETUP, 1, 0, 256, 2) == 0);
    fault = ROW_WRITE_SECOND;
    assert(add(3, 256) == -EIO && !req.evicted && setups == 1);
    assert(rows[1][0] == 0xc500 && rows[2][0] == 0xc500);
    assert(bar(1) == 0 && bar(2) == 0 && del(1) == 0);
    fault = ROW_WRITE_SECOND;
    assert(run(NNP_WIFI_RX_BA_SETUP, 1, 0, 256, 2) == -EIO);
    assert(!rows[1][0] && !rows[2][0] && !win[0] && bar(2) == -ENOENT);
    assert(add(3, 256) == 0);

    /* Notify mt76 once the victim is unbound, even if retirement fails. */
    for (int f = NNP_REORDER_CMD_DELETE; f <= ROW_WRITE; f++) {
        reset(2);
        assert(run(NNP_WIFI_RX_BA_SETUP, 1, 7, 256, 0) == 0);
        fault = f;
        assert(add(2, 256) < 0 && setups == 1 && win[0] == 256 && !rows[2][0]);
        if (f == ROW_WRITE)
            assert(!req.evicted && rows[1][7] == 0x8500 &&
                   st.sdt18_shadow[1][7] == rows[1][7]);
        else
            assert(req.evicted && req.evicted_wcid12 == 1 && req.evicted_tid3 == 7 &&
                   !rows[1][7]);
        assert(add(3, 64) < 0 && setups == 1); /* companion is still reserved */
        fault = -1;
        assert(run(NNP_WIFI_RX_BA_TEARDOWN, 1, 7, 0, 0) == 0 && !win[0]);
    }
    reset(2);
    fault = NNP_REORDER_CMD_SETUP;
    assert(add(1, 256) == -EIO && !req.evicted && !rows[1][0] && !win[0]);
    fault = -1;
    assert(run(NNP_WIFI_RX_BA_SETUP, 2, 4, 256, 0) == 0 && win[0] == 256);
    fault = NNP_REORDER_CMD_SETUP;
    assert(add(3, 256) == -EIO && !rows[2][4] && !rows[3][0] && !win[0]);
    assert(req.evicted && req.evicted_wcid12 == 2 && req.evicted_tid3 == 4);

    reset(2);
    fault = ROW_WRITE_ONCE;
    assert(add(1, 256) == -EIO && !req.evicted && !rows[1][0] && !win[0]);
    assert(!st.sdt18_shadow[1][0] && bar(1) == -ENOENT && add(2, 256) == 0);
    /* A failed bind followed by a failed unbind must not be republished
     * by the next whole-row write to another TID of the same station. */
    reset(4);
    fault = ROW_WRITE;
    assert(add(1, 256) == -EIO && !st.sdt18_shadow[1][0] && !rows[1][0]);
    fault = -1;
    assert(RETIRING(&st.ba_slots[0]) && bar(1) == -ENOENT);
    assert(run(NNP_WIFI_RX_BA_SETUP, 1, 1, 64, 0) >= 2);
    assert(!rows[1][0] && rows[1][1] && del(1) == 0);
    puts("PASS RX BA slot pairs, capacity, eviction, resize, BAR, MLO and errors");
}
'''

with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp)
    (path / 'test.c').write_text(harness, encoding='utf8')
    subprocess.run([os.getenv('CC', 'cc'), '-std=gnu11', '-O2', '-Wall', '-Wextra',
                    '-Werror', 'test.c', '-o', 'test'], cwd=path, check=True)
    subprocess.run([str(path / 'test')], cwd=path, check=True)
