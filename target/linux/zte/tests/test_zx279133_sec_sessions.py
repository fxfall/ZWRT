#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Verify ZX279133/ZX279132 BTTL SEC 1024-session ctxStatic ring geometry & allocator."""

from pathlib import Path
import os
import re
import shutil
import subprocess
import tempfile
import unittest


REPO_ROOT = Path(__file__).resolve().parents[4]
PATCH_257 = REPO_ROOT / "target/linux/zte/patches-7.3/257-crypto-zx279133-ipsec.patch"
PATCH_258 = REPO_ROOT / "target/linux/zte/patches-7.3/258-crypto-zx279133-ipsec-ktls-opt.patch"


def extract_uint_define(src: str, name: str) -> int:
    m = re.search(rf"^\s*#define\s+{re.escape(name)}\s+\(?(0x[0-9a-fA-F]+|[0-9]+)U?\)?", src, re.M)
    if not m:
        raise AssertionError(f"missing #define {name}")
    return int(m.group(1), 0)


class Zx279133SecSessionCapacityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmpdir = Path(tempfile.mkdtemp(prefix="zx_sec_sess_"))
        p257_txt = PATCH_257.read_text(encoding="utf-8")
        new_files_idx = p257_txt.index("--- /dev/null\n+++ b/drivers/crypto/zte/zx279133-ipsec.c\n")
        subprocess.run(
            ["patch", "-p1", "--fuzz=0", "--quiet"],
            cwd=cls.tmpdir,
            input=p257_txt[new_files_idx:],
            text=True,
            check=True,
        )
        subprocess.run(
            ["patch", "-p1", "--fuzz=0", "--quiet"],
            cwd=cls.tmpdir,
            input=PATCH_258.read_text(encoding="utf-8"),
            text=True,
            check=True,
        )
        cls.drv_src = (cls.tmpdir / "drivers/crypto/zte/zx279133-ipsec.c").read_text(encoding="utf-8")
        cls.uapi_src = (cls.tmpdir / "include/uapi/linux/zx279133_sec.h").read_text(encoding="utf-8")

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmpdir, ignore_errors=True)

    def test_1024_sessions_fit_disjoint_ctx_static_ring(self) -> None:
        max_sessions = extract_uint_define(self.uapi_src, "ZX_SEC_MAX_SESSIONS")
        ring_slots = extract_uint_define(self.drv_src, "ZX_RING_SLOTS")
        q_slots_4q = extract_uint_define(self.drv_src, "ZX_Q_SLOTS_4Q")
        pd0_slots = extract_uint_define(self.drv_src, "ZX_PD0_SLOTS")
        pd1_base = extract_uint_define(self.drv_src, "ZX_PD1_BASE")
        desc_stride = extract_uint_define(self.drv_src, "ZX_DESC_STRIDE")
        ctx_static_size = extract_uint_define(self.drv_src, "ZX_CTX_STATIC_SIZE")
        ctx_key_max = extract_uint_define(self.drv_src, "ZX_CTX_KEY_MAX")
        ctx_aad_off = extract_uint_define(self.drv_src, "ZX_CTX_AAD_OFFSET")
        ctx_aad_max = extract_uint_define(self.drv_src, "ZX_CTX_AAD_MAX")
        ctx_dyn_size = extract_uint_define(self.drv_src, "ZX_CTX_DYNAMIC_SIZE")
        ctx_static_off = extract_uint_define(self.drv_src, "ZX_CTX_STATIC_OFFSET")
        ctx_dyn_off = extract_uint_define(self.drv_src, "ZX_CTX_DYNAMIC_OFFSET")
        ring_total = extract_uint_define(self.drv_src, "ZX_RING_TOTAL_SIZE")

        self.assertEqual(max_sessions, 1024)
        self.assertEqual(ring_slots * desc_stride, ctx_static_off)
        self.assertLessEqual(pd0_slots, pd1_base)
        self.assertEqual(pd1_base + max_sessions * 2, ring_slots)
        self.assertEqual(ctx_aad_off % 64, 0)
        self.assertLessEqual(ctx_key_max, ctx_aad_off)
        self.assertLessEqual(ctx_aad_off + ctx_aad_max, ctx_static_size)
        self.assertEqual(ctx_static_off + ring_slots * ctx_static_size, ctx_dyn_off)
        self.assertEqual(ctx_dyn_off + ring_slots * ctx_dyn_size, ring_total)

        c_prog = rf"""
#include <assert.h>
#include <stdint.h>
#include <string.h>
#include "include/uapi/linux/zx279133_sec.h"

#define ZX_RING_SLOTS       {ring_slots}U
#define ZX_Q_SLOTS_4Q       {q_slots_4q}U
#define ZX_PD0_SLOTS        {pd0_slots}U
#define ZX_PD1_BASE         {pd1_base}U
#define ZX_CTX_STATIC_SIZE  {ctx_static_size}U
#define ZX_CTX_KEY_MAX      {ctx_key_max}U
#define ZX_CTX_AAD_OFFSET   {ctx_aad_off}U
#define ZX_CTX_AAD_MAX      {ctx_aad_max}U

int main(void) {{
    static uint8_t owner[ZX_RING_SLOTS * ZX_CTX_STATIC_SIZE];
    assert(ZX_SEC_MAX_SESSIONS == 1024U);
    memset(owner, 0, sizeof(owner));

    for (uint32_t s = 0; s < ZX_PD0_SLOTS; s++) {{
        uint32_t base = s * ZX_CTX_STATIC_SIZE;
        for (uint32_t b = 0; b < ZX_CTX_KEY_MAX; b++)
            owner[base + b] = 1;
        for (uint32_t b = ZX_CTX_AAD_OFFSET; b < ZX_CTX_AAD_OFFSET + ZX_CTX_AAD_MAX; b++)
            owner[base + b] = 1;
    }}

    for (uint32_t s = ZX_Q_SLOTS_4Q; s < ZX_RING_SLOTS; s++) {{
        uint32_t base = s * ZX_CTX_STATIC_SIZE;
        for (uint32_t b = ZX_CTX_AAD_OFFSET; b < ZX_CTX_AAD_OFFSET + ZX_CTX_AAD_MAX; b++) {{
            if (s >= ZX_PD0_SLOTS)
                assert(owner[base + b] == 0);
            owner[base + b] = 2;
        }}
    }}

    for (uint32_t sid = 0; sid < ZX_SEC_MAX_SESSIONS; sid++) {{
        uint32_t enc_slot = ZX_PD1_BASE + sid * 2U;
        uint32_t dec_slot = enc_slot + 1U;
        assert(dec_slot < ZX_RING_SLOTS);
        for (uint32_t slot = enc_slot; slot <= dec_slot; slot++) {{
            uint32_t base = slot * ZX_CTX_STATIC_SIZE;
            assert((base % 64U) == 0);
            for (uint32_t b = 0; b < ZX_CTX_KEY_MAX; b++) {{
                assert(owner[base + b] == 0);
                owner[base + b] = 3;
            }}
        }}
    }}
    return 0;
}}
"""
        c_src = self.tmpdir / "sim_ring.c"
        c_bin = self.tmpdir / "sim_ring"
        c_src.write_text(c_prog, encoding="utf-8")
        cc = os.environ.get("CC", "cc")
        subprocess.run([cc, "-O2", "-Wall", "-Wextra", "-Werror", "-I", str(self.tmpdir), str(c_src), "-o", str(c_bin)], check=True)
        subprocess.run([str(c_bin)], check=True)


if __name__ == "__main__":
    unittest.main()
