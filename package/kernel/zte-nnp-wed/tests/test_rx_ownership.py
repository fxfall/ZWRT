# SPDX-License-Identifier: GPL-2.0-only
"""Exercise real RX ring, slot and quarantine transitions with emulated MMIO."""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path, help='path to zte-nnp-wed/src')
src = parser.parse_args().source.resolve()
core = (src / 'zte_nnp_woe_core.h').read_text(encoding='utf8')
rx = (src / 'zte_nnp_woe_rx.c').read_text(encoding='utf8')


def function(signature):
    start = rx.index(signature)
    return rx[start:rx.index('\n}', start) + 2]


types = core[core.index('#define ZTE_NNP_WOE_MAX_BANDS'):core.index('#define ZTE_NNP_WOE_BA_BAR_SLOTS')]
slots = core[core.index('u8  rx_slot_state['):core.index('struct delayed_work rx_recycle_work;')]
functions = '\n'.join(function(s) for s in (
    'void zte_nnp_woe_rx_slab_init(',
    'static inline u32 zte_rx_chunk_capacity(',
    'static void zte_rx_release_chunk_locked(',
    'static void zte_rx_sync_hw_consumed_locked(',
    'static u32 zte_rx_refill_band_ring_locked(',
    'void zte_nnp_woe_rx_enter_ser_quarantine(',
    'int zte_nnp_woe_rx_ingest_free_pa_locked(',
    'void zte_nnp_woe_ser_quar_gc_work_fn(',
))
timeout = next(line for line in rx.splitlines() if line.startswith('#define ZTE_SER_QUAR_TIMEOUT_MS'))

harness = r'''
#include <assert.h>
#include <endian.h>
#include <errno.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include "zte_nnp_woe_regs.h"

#define __iomem
#define __force
#define READ_ONCE(x) (x)
#define WRITE_ONCE(x,v) ((x) = (v))
#define unlikely(x) (x)
#define min_t(t,a,b) ((t)(a) < (t)(b) ? (t)(a) : (t)(b))
#define max(a,b) ((a) > (b) ? (a) : (b))
#define BIT(x) (1U << (x))
#define le32_to_cpu le32toh
#define cpu_to_le32 htole32
#define readl(p) (*(u32 *)(p))
#define writel(v,p) (*(u32 *)(p) = (v))
#define wmb() do {} while (0)
#define ZTE_WFDMA_RING_CIDX_OFF 0x08U
typedef int spinlock_t;
struct work_struct { int unused; };
struct delayed_work { struct work_struct work; };
static unsigned long jiffies;
static unsigned int reschedules;
#define spin_lock_irqsave(p,f) do { (f) = 1; assert(!(*(p))++); } while (0)
#define spin_unlock_irqrestore(p,f) do { assert((f) && !--(*(p))); } while (0)
#define container_of(ptr,type,field) ((type *)((char *)(ptr) - offsetof(type,field)))
#define to_delayed_work(p) container_of(p,struct delayed_work,work)
#define schedule_delayed_work(p,delay) do { assert((delay) > 0); reschedules++; } while (0)
#define msecs_to_jiffies(ms) (ms)
#define time_after_eq(a,b) ((long)((a) - (b)) >= 0)
#define zte_nnp_woe_rx_poll_band(b,budget) 0
struct sk_buff;
''' + timeout + '\n' + types + r'''
static struct zte_nnp_woe_dev {
    struct zte_nnp_woe_ddr_ledger ledger;
    struct zte_nnp_woe_band_ctx bands[ZTE_NNP_WOE_MAX_BANDS];
    void *regs;
    bool is_zx279132, ser_in_progress;
    u8 max_bands;
    u32 ser_quar_chunk_releases, ser_quar_timeout_releases;
    unsigned long ser_quar_deadline;
    bool ser_quar_flush_ok;
    spinlock_t rx_slab_lock;
    struct delayed_work ser_quar_gc_work;
    ''' + slots + r'''
} w;
''' + functions + r'''

static void check(bool zx132)
{
    static u32 regs[2 * ZX132_WOE_CORE_STRIDE / sizeof(u32)];
    struct zte_nnp_wfdma_desc desc[4] = {};
    struct zte_nnp_woe_band_ctx *b = &w.bands[1];
    const u32 base = 0x08000000U;
    const u32 stride = ZTE_NNP_WOE_RX_SLAB_SLOT_BYTES;
    const u32 rd = zx132 ? ZX132_WOE_CORE_STRIDE + ZX132_WOE_RX_DESC_Q_RD
                         : ZX133_WOE_RX_DESC_Q_RD(2);

    memset(&w, 0, sizeof(w));
    memset(regs, 0, sizeof(regs));
    w.regs = regs;
    w.is_zx279132 = zx132;
    w.max_bands = 2;
    w.ledger.rx_slab_slots = 4;
    w.ledger.rx_slab_pa = base;
    memset(w.rx_slot_band, ZTE_NNP_WOE_UNMAPPED_BAND, sizeof(w.rx_slot_band));
    for (int i = 3; i >= 0; --i)
        w.rx_free_stack[w.rx_free_top++] = i;
    b->parent = &w;
    b->band_idx = 1;
    b->hw_ring_idx = zx132 ? 1 : 2;
    b->wfdma_rx_desc_va = desc;
    b->rx_ring_depth = 4;
    b->attached = b->started = b->rx_seeded = true;
    assert(zte_rx_refill_band_ring_locked(b) == 3);
    assert(w.rx_in_wfdma == 3 && w.rx_free_top == 1);

    /* RD passed A. A stale release of B must not put B on the stack. */
    writel(1, w.regs + rd);
    zte_rx_sync_hw_consumed_locked(b, false);
    assert(w.rx_in_ppu_ba == 1 && w.rx_in_wfdma == 2);
    assert(zte_nnp_woe_rx_ingest_free_pa_locked(&w, 1, base + stride) < 0);
    assert(w.rx_slot_state[1] == ZTE_RX_SLOT_IN_WFDMA);
    assert(w.rx_free_top == 1 && w.rx_in_wfdma == 2);
    assert(zte_rx_refill_band_ring_locked(b) == 1);
    assert(le32_to_cpu(desc[3].buf0) == base + 3 * stride);
    assert(le32_to_cpu(desc[1].buf0) == base + stride);

    /* No owner or no MMIO must not turn the descriptor into a free slot. */
    w.rx_slot_band[1] = 2;
    assert(zte_nnp_woe_rx_ingest_free_pa_locked(&w, 0, base + stride) < 0);
    w.rx_slot_band[1] = 1;
    w.regs = NULL;
    assert(zte_nnp_woe_rx_ingest_free_pa_locked(&w, 0, base + stride) < 0);
    w.regs = regs;
    assert(w.rx_slot_state[1] == ZTE_RX_SLOT_IN_WFDMA && !w.rx_free_top);

    /* A different return ring can report B after its owner's RD advances. */
    writel(2, w.regs + rd);
    assert(!zte_nnp_woe_rx_ingest_free_pa_locked(&w, 0, base + stride + 44));
    assert(b->rx_sync_idx == 2 && desc[1].buf0 == 0);
    assert(w.rx_free_top == 1 && w.rx_in_wfdma == 2 && w.rx_in_ppu_ba == 1);
    assert(zte_nnp_woe_rx_ingest_free_pa_locked(&w, 1, base + stride) == -EALREADY);
    assert(zte_rx_refill_band_ring_locked(b) == 1);
    assert(le32_to_cpu(desc[0].buf0) == base + stride);
    assert(zte_nnp_woe_rx_ingest_free_pa_locked(&w, 0, base + stride) < 0);
    assert(w.rx_free_top == 0 && w.rx_in_wfdma == 3);
    assert(zte_nnp_woe_rx_ingest_free_pa_locked(&w, 0, base + 512) == -ERANGE);
    assert(zte_nnp_woe_rx_ingest_free_pa_locked(&w, 0, base + 4 * stride) == -ERANGE);

    /* Slot 0 belongs to a stopped HIF. Live HIF 1 still owns slots 1..3. */
    w.rx_slot_band[0] = 0;
    zte_nnp_woe_rx_enter_ser_quarantine(&w, BIT(0), true);
    assert(w.rx_slot_state[0] == ZTE_RX_SLOT_SER_PENDING);
    writel(3, w.regs + rd);
    assert(!zte_nnp_woe_rx_ingest_free_pa_locked(&w, 0, base + 2 * stride));
    assert(w.quar_chunks[0].in_flight_slots == 1 && w.rx_quarantined_slots == 1);
    assert(!w.rx_free_top && !w.ser_quar_chunk_releases);
    writel(0, w.regs + rd);
    zte_rx_sync_hw_consumed_locked(b, false);
    assert(w.rx_slot_state[3] == ZTE_RX_SLOT_IN_PPU_BA);
    if (zx132) {
        jiffies = w.ser_quar_deadline;
        zte_nnp_woe_ser_quar_gc_work_fn(&w.ser_quar_gc_work.work);
        assert(w.ser_quar_timeout_releases == 1);
    } else {
        assert(!zte_nnp_woe_rx_ingest_free_pa_locked(&w, 1, base + 52));
    }
    assert(!w.quar_chunks[0].draining && w.ser_quar_chunk_releases == 1);
    assert(w.rx_free_top == 2 && w.rx_in_wfdma == 1 && w.rx_in_ppu_ba == 1);
    assert(!w.rx_quarantined_slots && w.rx_slot_state[3] == ZTE_RX_SLOT_IN_PPU_BA);
    assert(zte_nnp_woe_rx_ingest_free_pa_locked(&w, 1, base) == -EALREADY);
    assert(!zte_nnp_woe_rx_ingest_free_pa_locked(&w, 1, base + 3 * stride));
    assert(w.rx_free_top == 3 && !w.rx_in_ppu_ba && w.rx_in_wfdma == 1);
}

static void check_resets(u32 total, u32 occupied)
{
    bool seen[ZTE_NNP_WOE_RX_SLAB_SLOTS] = {};
    const u32 base = 0x08000000U;
    memset(&w, 0, sizeof(w));
    w.max_bands = 2;
    w.ledger.rx_slab_slots = total;
    w.ledger.rx_slab_pa = base;
    zte_nnp_woe_rx_slab_init(&w);
    for (u32 i = 0; i < occupied; i++) {
        u16 id = w.rx_free_stack[--w.rx_free_top];
        assert(id == i);
        w.rx_slot_state[id] = ZTE_RX_SLOT_IN_PPU_BA;
        w.rx_slot_band[id] = i & 1;
        w.rx_in_ppu_ba++;
    }

    /* A failed flush supersedes the previous deadline, even across wrap. */
    jiffies = ~0UL - ZTE_SER_QUAR_TIMEOUT_MS / 2;
    zte_nnp_woe_rx_enter_ser_quarantine(&w, BIT(0), true);
    unsigned long old = w.ser_quar_deadline;
    jiffies++;
    zte_nnp_woe_rx_enter_ser_quarantine(&w, BIT(0), false);
    assert(!w.rx_free_top && w.rx_quarantined_slots == total - occupied);
    assert(w.rx_slot_state[1] == ZTE_RX_SLOT_IN_PPU_BA);
    reschedules = 0;
    jiffies = old;
    zte_nnp_woe_ser_quar_gc_work_fn(&w.ser_quar_gc_work.work);
    assert(reschedules == 1 && !w.rx_free_top);
    jiffies++;
    zte_nnp_woe_ser_quar_gc_work_fn(&w.ser_quar_gc_work.work);
    assert(!w.ser_quar_timeout_releases && !w.rx_free_top && reschedules == 1);
    assert(w.rx_in_ppu_ba == occupied);
    assert(!zte_nnp_woe_rx_ingest_free_pa_locked(&w, 1, base));
    assert(!w.rx_free_top && w.rx_in_ppu_ba == occupied - 1);

    /* A later global flush covers the old pending slots too. */
    zte_nnp_woe_rx_enter_ser_quarantine(&w, BIT(1), true);
    assert(w.rx_slot_state[2] == ZTE_RX_SLOT_SER_PENDING);
    assert(w.rx_slot_state[1] == ZTE_RX_SLOT_SER_PENDING);
    jiffies = w.ser_quar_deadline;
    w.ser_in_progress = true;
    zte_nnp_woe_ser_quar_gc_work_fn(&w.ser_quar_gc_work.work);
    assert(!w.rx_free_top && !w.ser_quar_timeout_releases);
    w.ser_in_progress = false;
    zte_nnp_woe_ser_quar_gc_work_fn(&w.ser_quar_gc_work.work);
    zte_nnp_woe_ser_quar_gc_work_fn(&w.ser_quar_gc_work.work);
    assert(w.ser_quar_timeout_releases == occupied - 1);
    assert(w.rx_free_top == total && !w.rx_quarantined_slots && !w.rx_in_ppu_ba);
    for (u32 i = 0; i < total; i++) {
        u16 id = w.rx_free_stack[i];
        assert(id < total && !seen[id]);
        seen[id] = true;
        assert(w.rx_slot_state[id] == ZTE_RX_SLOT_FREE_POOL);
        assert(w.rx_slot_band[id] == ZTE_NNP_WOE_UNMAPPED_BAND);
    }
}

int main(void)
{
    check(false);
    check(true);
    check_resets(8, 4);
    check_resets(ZTE_NNP_WOE_RX_SLAB_SLOTS, ZTE_NNP_WOE_RX_SLAB_SLOTS);
    puts("PASS RX owner RD, duplicate returns, partial SER, repeat reset, flush failure and full slab");
    return 0;
}
'''

with tempfile.TemporaryDirectory() as temp:
    path = Path(temp)
    (path / 'test.c').write_text(harness, encoding='utf8')
    subprocess.run([os.getenv('CC', 'cc'), '-std=gnu11', '-O2', '-Wall', '-Wextra',
                    '-Werror', '-I', str(src), 'test.c', '-o', 'test'], cwd=path, check=True)
    subprocess.run([str(path / 'test')], check=True)
