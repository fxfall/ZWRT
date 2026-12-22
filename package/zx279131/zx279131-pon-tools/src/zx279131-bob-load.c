// SPDX-License-Identifier: GPL-2.0-only
/*
 * Loader for the stock ZX279131 GN28L97 BOSA calibration image.
 *
 * The stock F4610U initramfs contains
 *   /etc/BOB_GN28L96_EPON_ZX279131_187.bin  (ZTE_XEPON_ASY + GN28L97)
 *   /etc/BOB_GN28L96_GPON_ZX279131_187.bin  (ZTE_XGPON1ASY + GN28L97)
 * and programs them through a 1 KiB BOB image.  This tool keeps the
 * F7005/SG350H GN28L96/GN28L97 blob programmer from zte-pon-tools and
 * exposes just the subset needed by the standalone ZX279131 PON stack.
 */
#include "zte_pond.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

bool zte_pon_calib_lock_acquire(char *lock_dir, size_t lock_dir_size,
				bool *lock_owned)
{
	if (lock_dir && lock_dir_size)
		lock_dir[0] = '\0';
	if (lock_owned)
		*lock_owned = false;
	return true;
}

void zte_pon_calib_lock_release(const char *lock_dir, bool lock_owned)
{
	(void)lock_dir;
	(void)lock_owned;
}

int zte_find_pon_i2c_bus(void)
{
	return 0;
}

/*
 * The 279131 F4610U/ZX279131 BOSA is an EPON-only path; keep the GPON
 * keep-TX workaround in the shared programmer disabled.
 */
int zte_find_gpon_i2c_bus(void)
{
	return -1;
}

static void usage(const char *prog)
{
	fprintf(stderr,
		"Usage: %s [--force] [--bus N] <BOB_GN28L96_..._ZX279131.bin>\n",
		prog);
}

int main(int argc, char **argv)
{
	struct zte_pon_bin_calib_res res;
	const char *blob = NULL;
	int bus = 0;
	bool force = false;
	int i, rc;

	for (i = 1; i < argc; i++) {
		if (!strcmp(argv[i], "--force")) {
			force = true;
		} else if (!strcmp(argv[i], "--bus")) {
			if (++i >= argc) {
				usage(argv[0]);
				return 2;
			}
			bus = atoi(argv[i]);
		} else if (!strcmp(argv[i], "-h") || !strcmp(argv[i], "--help")) {
			usage(argv[0]);
			return 0;
		} else if (!blob) {
			blob = argv[i];
		} else {
			usage(argv[0]);
			return 2;
		}
	}

	if (!blob) {
		usage(argv[0]);
		return 2;
	}

	memset(&res, 0, sizeof(res));
	rc = zte_ponctl_calibrate_bin_run(blob, bus, force, &res);
	if (rc) {
		fprintf(stderr, "zx279131-bob-load: calibration failed (%d)\n", rc);
		return rc;
	}

	printf("bob_chip=%s bob_already=%u bob_wrote=%u\n",
	       res.chip[0] ? res.chip : "GN28L97",
	       res.already_calibrated ? 1U : 0U, res.wrote);
	return 0;
}
