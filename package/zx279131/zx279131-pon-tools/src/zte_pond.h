/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef _ZX279131_BOB_ZTE_POND_H
#define _ZX279131_BOB_ZTE_POND_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define ZTE_PON_CALIB_LOCK	"/tmp/zx279131-bob.lock"
#define ZTE_PON_DEV_PATH	"/dev/zte-pon"
#define ZTE_PON_IOC_GET_INFO	0
#define ZTE_PON_MODE_GPON	6

struct zte_pon_bin_calib_res {
	char chip[16];
	bool already_calibrated;
	uint32_t wrote;
	uint8_t apd_head[4];
	uint8_t a2_60[10];
};

struct zte_pon_info {
	bool initialized;
	uint8_t pon_mode;
	bool tx_enabled;
};

bool zte_pon_calib_lock_acquire(char *lock_dir, size_t lock_dir_size,
				bool *lock_owned);
void zte_pon_calib_lock_release(const char *lock_dir, bool lock_owned);
int zte_find_pon_i2c_bus(void);
int zte_find_gpon_i2c_bus(void);
int zte_ponctl_calibrate_bin_run(const char *blob_path, int bus, bool force,
				 struct zte_pon_bin_calib_res *res_out);

#endif /* _ZX279131_BOB_ZTE_POND_H */
