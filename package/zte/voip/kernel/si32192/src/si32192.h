/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef _SI32192_H
#define _SI32192_H

#include <linux/types.h>

enum si32192_op_type {
	SI_OP_WREG = 1,
	SI_OP_WRAM,
	SI_OP_DELAY,
	SI_OP_RMW44,
	SI_OP_RMW2C,
	SI_OP_CAL,
	SI_OP_POWERUP,
	SI_OP_TIMESLOT,
	SI_OP_LINEFEED,
	SI_OP_USERMODE,
};

struct si32192_op {
	u8 type;
	u16 addr;
	u32 val;
};

extern const struct si32192_op si32192_init_ops[];
extern const unsigned int si32192_init_ops_count;

#endif /* _SI32192_H */
