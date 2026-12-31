# SPDX-License-Identifier: GPL-2.0-only
"""Exercise the reorder engine's real MMIO helpers with synthetic timeouts."""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path, help='path to package/kernel/nnp/src')
wifi = (parser.parse_args().source / 'nnp_wifi_accel.c').read_text(encoding='utf8')


def section(start, stop):
    at = wifi.index(start)
    return wifi[at:wifi.index(stop, at)]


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
#define __iomem
#define BIT(n) (1U << (n))
#define NNP_WIFI_MAX_HW_BAIDS 32U
#define min_t(t, a, b) ((t)(a) < (t)(b) ? (t)(a) : (t)(b))
#define dev_warn(...) ((void)0)
#define NNP_PPS_AGCLK_PPU_REORDER BIT(3)
'''
harness += section('#define NNP_REORDER_BASE', '\n\n/* ===')
harness += r'''
struct nnp_priv { void *nppt_base; bool is_zx279132; };
static u32 regs[0x18100/4], commands[12], writes, fail, polls, clk, addresses;
static struct nnp_priv dev = { .nppt_base = regs };
#define reg32(offset) regs[(offset) / 4]
#define readl(addr) (*(u32 *)(addr))
#define readl_poll_timeout_atomic(addr, value, cond, delay, timeout) \
    ((value) = readl(addr), (++polls == fail || !(cond)) ? -ETIMEDOUT : 0)

static void writel(u32 val, void *addr)
{
    assert(clk);
    if (addr == &reg32(NNP_REORDER_BA_CMD_REG)) {
        u32 id = (val >> 25) & 31U, cmd = (val >> 23) & 3U;
        assert(writes < 12 && (val & NNP_REORDER_CMD_BUSY));
        commands[writes++] = (id << 8) | cmd;
        if (cmd == NNP_REORDER_CMD_DELETE)
            reg32(NNP_REORDER_STA_31_0_REG) &= ~BIT(id);
        return;
    }
    if (addr == &reg32(NNP_REORDER_IND_DATA0_REG)) {
        u32 stride = dev.is_zx279132 ? 0x5a800 : 0x5b000;
        assert(reg32(NNP_REORDER_IND_CMD_REG) ==
               (NNP_REORDER_IND_TABLE_DDR_BASE | addresses));
        assert(val == 0x10000000U + addresses * stride);
        addresses++;
    }
    readl(addr) = val;
}

static u32 nnp_pps_agclk_get(struct nnp_priv *p, u32 mask)
{
    assert(p == &dev && mask == BIT(3) && !clk);
    return clk = 1;
}
static void nnp_pps_agclk_put(struct nnp_priv *p, u32 old)
{
    assert(p == &dev && old == 1 && clk);
    clk = 0;
}
'''
harness += section('static int nnp_reorder_write_baid_ddr_locked(',
                   'static void nnp_reorder_sync_tu_aging_locked(')
harness += r'''
static unsigned int init(void)
{
    struct nnp_priv *priv = &dev;
    struct { unsigned int max_hw_baids; } state = { 32 }, *st = &state;
    struct {
        u32 rx_offload_en, reorder_ddr_phys, reorder_ba_stride;
        u32 reorder_num_baids, tu_aging_single;
    } config = { 1, 0x10000000, 0, 11, 0 }, *cfg = &config;
    u32 agclk, en_reg;
'''
block = section('/*\n\t\t * Program `NPPT + 0x18000',
                'mutex_unlock(&priv->np_ind_lock);')
harness += block
harness += r'''
    return st->max_hw_baids;
}

static void reset(unsigned int at)
{
    assert(!clk);
    memset(regs, 0, sizeof(regs));
    polls = writes = addresses = 0;
    fail = at;
    reg32(NNP_REORDER_EN_REG) = 0x3f;
    reg32(NNP_REORDER_RAM_DONE_REG) = 0xff;
    reg32(NNP_REORDER_IND_STA_REG) = 1;
}

int main(void)
{
    for (unsigned int i = 0; i < 2; ++i) {
        dev.is_zx279132 = i;
        reset(0);
        assert(init() == 11 && addresses == 11 && !clk);
        assert(reg32(NNP_REORDER_EN_REG) == 0x3f);
        for (unsigned int t = 1; t <= 1 + 3 * 11; ++t) {
            reset(t);
            assert(init() == 0 && !clk);
            assert(reg32(NNP_REORDER_EN_REG) == 0x3e && polls == t);
        }
    }
    for (unsigned int t = 0; t <= 12; t++) {
        reset(t);
        reg32(NNP_REORDER_STA_31_0_REG) = BIT(30) | BIT(31);
        int rc = nnp_reorder_exec_ba_cmd_locked(&dev, 30, 0, 177, 5, 9);
        assert(!clk);
        if (t) {
            assert(rc == -ETIMEDOUT && polls == t);
            if (t <= 11) assert(writes < 5);
        } else {
            assert(!rc && writes == 5 && polls == 12);
            assert(commands[0] == 0x1e03 && commands[1] == 0x1e02);
            assert(commands[2] == 0x1f03 && commands[3] == 0x1f02);
            assert(commands[4] == 0x1e00);
        }
    }
    reset(0);
    assert(nnp_reorder_exec_ba_cmd_locked(&dev, 31, 0, 177, 5, 9) == -EINVAL);
    assert(!writes && !clk);
    reg32(NNP_REORDER_STA_31_0_REG) = BIT(31);
    assert(!nnp_reorder_exec_ba_cmd_locked(&dev, 30, 0, 177, 4, 9));
    assert(writes == 1 && commands[0] == 0x1e00 && !clk);
    puts("PASS BA RAM, addresses, command ordering, timeout and clock restoration");
}
'''

with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp)
    (path / 'test.c').write_text(harness, encoding='utf8')
    subprocess.run([os.getenv('CC', 'cc'), '-std=gnu11', '-O2', '-Wall', '-Wextra',
                    '-Werror', 'test.c', '-o', 'test'], cwd=path, check=True)
    subprocess.run([str(path / 'test')], cwd=path, check=True)
