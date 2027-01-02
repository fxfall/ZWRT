#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Verify ZX279133/ZX279132 BTTL SEC cached & WC arena order-9 step-down & __GFP_NOWARN."""

from pathlib import Path
import os
import shutil
import subprocess
import tempfile
import unittest


REPO_ROOT = Path(__file__).resolve().parents[4]
PATCH_257 = REPO_ROOT / "target/linux/zte/patches-7.3/257-crypto-zx279133-ipsec.patch"
PATCH_258 = REPO_ROOT / "target/linux/zte/patches-7.3/258-crypto-zx279133-ipsec-ktls-opt.patch"
PATCH_259 = REPO_ROOT / "target/linux/zte/patches-7.3/259-crypto-zx279133-ipsec-arena-fallback.patch"


class Zx279133SecArenaFallbackTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmpdir = Path(tempfile.mkdtemp(prefix="zx_sec_arena_"))
        p257_txt = PATCH_257.read_text(encoding="utf-8")
        new_files_idx = p257_txt.index("--- /dev/null\n+++ b/drivers/crypto/zte/zx279133-ipsec.c\n")
        for raw in (p257_txt[new_files_idx:], PATCH_258.read_text(encoding="utf-8"), PATCH_259.read_text(encoding="utf-8")):
            res = subprocess.run(
                ["patch", "-p1", "--fuzz=0"],
                cwd=cls.tmpdir,
                input=raw,
                text=True,
                capture_output=True,
                check=True,
            )
            if "offset" in (res.stdout + res.stderr).lower():
                raise AssertionError(f"Non-zero patch offset: {res.stdout} {res.stderr}")
        cls.drv_src = (cls.tmpdir / "drivers/crypto/zte/zx279133-ipsec.c").read_text(encoding="utf-8")

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmpdir, ignore_errors=True)

    def test_cached_and_wc_arena_stepdown_without_warn_alloc(self) -> None:
        start = self.drv_src.index("static int zx_sec_ensure_arena(")
        end = self.drv_src.index("\nstatic ", start + 1)
        fn_body = self.drv_src[start:end]
        self.assertIn("__GFP_NOWARN", fn_body)
        self.assertIn("__GFP_NORETRY", fn_body)

        lines = [
            "#include <assert.h>",
            "#include <stdbool.h>",
            "#include <stdint.h>",
            "#include <stdlib.h>",
            "#include <string.h>",
            "typedef uint32_t u32;",
            "typedef uint64_t u64;",
            "typedef uint64_t dma_addr_t;",
            "typedef uint32_t gfp_t;",
            "#define PAGE_SIZE 4096U",
            "#define PAGE_ALIGN(x) (((x) + PAGE_SIZE - 1U) & ~(PAGE_SIZE - 1U))",
            "#define ZX_SEC_MIN_ARENA_SIZE 65536U",
            "#define ZX_SEC_MAX_ARENA_SIZE (4096U * 1024U)",
            "#define GFP_KERNEL        0x01U",
            "#define GFP_DMA32         0x02U",
            "#define __GFP_ZERO        0x04U",
            "#define __GFP_NOWARN      0x08U",
            "#define __GFP_NORETRY     0x10U",
            "#define DMA_BIDIRECTIONAL 0",
            "#define EBUSY  16",
            "#define EINVAL 22",
            "#define ENOMEM 12",
            "#define EIO    5",
            "#define likely(x)   (x)",
            "#define unlikely(x) (x)",
            "#define upper_32_bits(n) ((u32)(((n) >> 16) >> 16))",
            "#define smp_store_release(p, v) do { *(p) = (v); } while (0)",
            "struct mutex { int locked; };",
            "static void mutex_lock(struct mutex *m) { assert(!m->locked); m->locked = 1; }",
            "static void mutex_unlock(struct mutex *m) { assert(m->locked); m->locked = 0; }",
            "struct zx279133_ipsec_dev { void *dev; };",
            "struct zx_sec_ufile {",
            "    struct zx279133_ipsec_dev *priv;",
            "    struct mutex arena_lock;",
            "    void *arena_cpu;",
            "    dma_addr_t arena_dma;",
            "    bool arena_cached;",
            "    u32 arena_size;",
            "};",
            "static bool sec_cached_arena = true;",
            "static u32 zx_sec_default_arena_bytes(void) { return 2048U * 1024U; }",
            "static u32 g_max_cached_bytes = 1024U * 1024U;",
            "static u32 g_max_wc_bytes = 512U * 1024U;",
            "static dma_addr_t g_mock_dma_base = 0x20000000ULL;",
            "static int g_unwarned_calls = 0;",
            "static void *alloc_pages_exact(size_t sz, gfp_t gfp) {",
            "    if (!(gfp & __GFP_NOWARN) || !(gfp & __GFP_NORETRY)) g_unwarned_calls++;",
            "    if (sz > g_max_cached_bytes) return NULL;",
            "    return calloc(1, sz);",
            "}",
            "static void free_pages_exact(void *virt, size_t sz) { (void)sz; free(virt); }",
            "static dma_addr_t dma_map_single(void *dev, void *ptr, size_t sz, int dir) {",
            "    (void)dev; (void)ptr; (void)sz; (void)dir; return g_mock_dma_base;",
            "}",
            "static int dma_mapping_error(void *dev, dma_addr_t addr) { (void)dev; return addr == 0ULL; }",
            "static void dma_unmap_single(void *dev, dma_addr_t addr, size_t sz, int dir) {",
            "    (void)dev; (void)addr; (void)sz; (void)dir;",
            "}",
            "static void *dma_alloc_wc(void *dev, u32 sz, dma_addr_t *dma_handle, gfp_t gfp) {",
            "    (void)dev;",
            "    if (sz > ZX_SEC_MIN_ARENA_SIZE) {",
            "        if (!(gfp & __GFP_NOWARN) || !(gfp & __GFP_NORETRY)) g_unwarned_calls++;",
            "    } else {",
            "        assert((gfp & (__GFP_NOWARN | __GFP_NORETRY)) == 0U);",
            "    }",
            "    if (sz > g_max_wc_bytes) return NULL;",
            "    *dma_handle = g_mock_dma_base;",
            "    return calloc(1, sz);",
            "}",
            "static void dma_free_wc(void *dev, u32 sz, void *cpu, dma_addr_t dma) {",
            "    (void)dev; (void)sz; (void)dma; free(cpu);",
            "}",
            fn_body,
            "int main(void) {",
            "    struct zx279133_ipsec_dev priv = { .dev = NULL };",
            "    struct zx_sec_ufile uf = { .priv = &priv };",
            "    /* Case 1: Cached order-9 fragmented, order-8 (1 MiB) free -> keeps WB cached 1 MiB, 0 warn_alloc */",
            "    sec_cached_arena = true; g_max_cached_bytes = 1024U * 1024U; g_max_wc_bytes = 2048U * 1024U;",
            "    assert(zx_sec_ensure_arena(&uf, 2048U * 1024U) == 0);",
            "    assert(uf.arena_cached && uf.arena_size == 1024U * 1024U && g_unwarned_calls == 0 && !uf.arena_lock.locked);",
            "    free(uf.arena_cpu); memset(&uf, 0, sizeof(uf)); uf.priv = &priv;",
            "    /* Case 2: Non-CMA exhausted, CMA WC has 512 KiB -> steps down to 512 KiB WC, 0 warn_alloc */",
            "    g_max_cached_bytes = 0U; g_max_wc_bytes = 512U * 1024U;",
            "    assert(zx_sec_ensure_arena(&uf, 2048U * 1024U) == 0);",
            "    assert(!uf.arena_cached && uf.arena_size == 512U * 1024U && g_unwarned_calls == 0 && !uf.arena_lock.locked);",
            "    free(uf.arena_cpu); memset(&uf, 0, sizeof(uf)); uf.priv = &priv;",
            "    /* Case 3: Total exhaustion (< 64 KiB) -> returns -ENOMEM cleanly */",
            "    g_max_cached_bytes = 0U; g_max_wc_bytes = 0U;",
            "    assert(zx_sec_ensure_arena(&uf, 2048U * 1024U) == -ENOMEM);",
            "    assert(uf.arena_cpu == NULL && uf.arena_size == 0U && g_unwarned_calls == 0 && !uf.arena_lock.locked);",
            "    /* Case 4: >32-bit DMA address at all sizes -> returns -EIO with zero leak */",
            "    g_max_cached_bytes = 2048U * 1024U; g_max_wc_bytes = 2048U * 1024U; g_mock_dma_base = 0x100000000ULL;",
            "    assert(zx_sec_ensure_arena(&uf, 128U * 1024U) == -EIO);",
            "    assert(uf.arena_cpu == NULL && !uf.arena_lock.locked);",
            "    return 0;",
            "}",
        ]
        c_src = self.tmpdir / "sim_arena.c"
        c_bin = self.tmpdir / "sim_arena"
        c_src.write_text("\n".join(lines) + "\n", encoding="utf-8")
        cc = os.environ.get("CC", "cc")
        subprocess.run([cc, "-O2", "-Wall", "-Wextra", "-Werror", str(c_src), "-o", str(c_bin)], check=True)
        subprocess.run([str(c_bin)], check=True)


if __name__ == "__main__":
    unittest.main()
