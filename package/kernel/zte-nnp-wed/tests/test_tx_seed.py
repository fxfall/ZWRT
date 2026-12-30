"""Check WOE TX seed lock boundaries and the order of hardware publication."""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path, help='path to zte-nnp-wed/src')
src = parser.parse_args().source.resolve()
core = (src / 'zte_nnp_woe_core.h').read_text(encoding='utf8')
tx = (src / 'zte_nnp_woe_tx.c').read_text(encoding='utf8')


def function(signature):
    start = tx.index(signature)
    return tx[start:tx.index('\n}', start) + 2]


types = core[core.index('#define ZTE_NNP_WOE_MAX_BANDS'):core.index('#define ZTE_NNP_WOE_BA_BAR_SLOTS')]
writers = tx[tx.index('static inline void zte_woe_write_be32('):tx.index('void zte_nnp_woe_tx_clear_token_map(')]
ser = function('void zte_nnp_woe_tx_band_enter_ser(')
quiesce = function('void zte_nnp_woe_tx_band_quiesce(')
seed = function('int zte_nnp_woe_tx_band_seed(')

harness = r'''
#include <assert.h>
#include <endian.h>
#include <errno.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include "zte_nnp_woe_regs.h"

#define __iomem
#define __force
#define READ_ONCE(x) (x)
#define WRITE_ONCE(x,v) ((x) = (v))
#define unlikely(x) (x)
#define memset_io memset
#define __raw_writel(v,p) (*(p) = (v))
#define __raw_writew(v,p) (*(p) = (v))
#define cpu_to_be32 htobe32
#define cpu_to_be16 htobe16
#define cpu_to_le32 htole32
#define cpu_to_le16 htole16
typedef int spinlock_t;
#define spin_lock_irqsave(l,f) do { (f) = 0; assert(!*(l)); *(l) = 1; } while (0)
#define spin_unlock_irqrestore(l,f) do { (void)(f); assert(*(l)); *(l) = 0; } while (0)
struct delayed_work { int unused; };
struct sk_buff;
''' + types + writers + r'''
static struct zte_nnp_woe_dev {
    u8 *regs;
    bool is_zx279132, ser_in_progress;
    struct zte_nnp_woe_ddr_ledger ledger;
} chip;
static struct zte_nnp_woe_band_ctx band;
static u8 mmio[2 * ZX132_WOE_CORE_STRIDE];
static u32 buffers[ZTE_NNP_WOE_133_BUF_RING_DEPTH];
static u16 tokens[ZTE_NNP_WOE_RING_DEPTH_MAX];
static struct zte_nnp_wfdma_desc desc[ZTE_NNP_WOE_CPU_DMAD_DEPTH];
static enum { OK, FAIL_BP, SER, QUIESCE, DETACH } action;
static enum { INIT, FILLED, RESET, RD, SYNC, PUBLISHED } phase;
static unsigned resets;
#define wmb() do { assert(band.tx_lock); phase = FILLED; } while (0)

static u32 readl(const u8 *reg) {
    assert(band.tx_lock && reg == mmio + ZX133_WOE_TOK_SYNC_BARRIER && phase == RD);
    phase = SYNC;
    return 0;
}
static void writel(u32 value, u8 *reg) {
    assert(band.tx_lock);
    if (chip.is_zx279132) {
        if (reg == mmio + ZX132_WOE_CORE_STRIDE + ZX132_WOE_TX_BUF_RING_WR) {
            assert(phase == FILLED && value == 2047);
            phase = RD;
        } else if (reg == mmio + ZX132_WOE_CORE_STRIDE + ZX132_WOE_TX_TOK_RING_WR) {
            assert(phase == RD && value == 2047);
            phase = PUBLISHED;
        }
    } else if (reg == mmio + ZX133_WOE_TX_TOK_RING_RD(1)) {
        assert(phase == RESET && value == 0);
        phase = RD;
    } else if (reg == mmio + ZX133_WOE_TX_TOK_RING_WR(1)) {
        assert(phase == SYNC && value == 2047 && action == OK);
        phase = PUBLISHED;
    }
}
''' + ser + '\n' + quiesce + r'''
static int nnp_wifi_hw_bp_reset_band(u8 idx, u16 rd, u32 refill) {
    assert(!band.tx_lock);
    assert(!chip.is_zx279132 && idx == 1 && rd == 0 && refill == 2047);
    assert(phase == FILLED && !band.tx_seeded);
    assert(be32toh(buffers[0]) == 4096 && be16toh(tokens[2046]) == 8192 + 2046);
    resets++;
    phase = RESET;
    if (action == FAIL_BP) return -EIO;
    /* A full reset can begin and end while this sleepable call is in progress. */
    if (action == SER) {
        chip.ser_in_progress = true;
        zte_nnp_woe_tx_band_enter_ser(&band);
        chip.ser_in_progress = false;
    }
    if (action == QUIESCE) zte_nnp_woe_tx_band_quiesce(&band);
    if (action == DETACH) band.attached = false;
    return 0;
}
''' + seed + r'''
static void check(bool zx132, int fault) {
    chip = (struct zte_nnp_woe_dev){ .regs = mmio, .is_zx279132 = zx132 };
    chip.ledger.bands[1] = (struct zte_nnp_woe_band_rings){
        .tx_pool_pa = 4096, .buf_ring_va = buffers, .tok_ring_va = tokens, .cpu_dmad_va = desc
    };
    band = (struct zte_nnp_woe_band_ctx){
        .parent = &chip, .band_idx = 1, .token_count = 2048, .token_start = 8192,
        .attached = true, .tx_ring_ready = true, .started = true
    };
    phase = INIT;
    resets = 0;
    action = fault;
    int rc = zte_nnp_woe_tx_band_seed(&band);
    assert(!band.tx_lock && resets == (zx132 ? 0U : 1U));
    if (fault != OK) {
        assert(rc == (fault == FAIL_BP ? -EIO : -EAGAIN));
        assert(!band.tx_seeded && phase == RESET);
        return;
    }
    assert(rc == 0 && band.tx_seeded && phase == PUBLISHED);
    assert(band.tok_free == 2048 && !band.tok_inflight && !band.tok_quarantined);
    assert(band.has_rsv_pair && band.rsv_tok == 8192 + 2047);
    if (zx132) assert(le32toh(buffers[0]) == 4096 && le16toh(tokens[0]) == 8192);
}
int main(void) {
    check(false, OK);
    check(false, FAIL_BP);
    check(false, SER);
    check(false, QUIESCE);
    check(false, DETACH);
    check(true, OK);
    puts("PASS WOE TX seed: BP unlocked, order, failure, SER, quiesce, detach and ZX132");
}
'''

with tempfile.TemporaryDirectory() as temp:
    path = Path(temp)
    (path / 'test.c').write_text(harness, encoding='utf8')
    subprocess.run([os.getenv('CC', 'cc'), '-std=gnu11', '-O2', '-Wall', '-Wextra',
                    '-Werror', '-I', str(src), 'test.c', '-o', 'test'], cwd=path, check=True)
    subprocess.run([str(path / 'test')], check=True)
