// SPDX-License-Identifier: GPL-2.0-only
/*
 * Skyworks Si32192 ProSLIC driver for ZTE ZXHN F7015TV3.
 *
 * The user-visible interface follows the shared slic-core/fxs-core stack.
 * Register/RAM access uses the exact byte-sequential SPD protocol recovered
 * from the vendor usrline.ko wrapper (SSP0 CS0, frame format 2, 8-bit,
 * one-byte transactions, 2 us between bytes).
 *
 * The initialization sequence in si32192_initdata.c is a faithful trace of
 * the vendor ProSLIC API init and line setup calls, with dynamic polling
 * for calibration and the DC/DC converter.
 */

#include <linux/delay.h>
#include <linux/device.h>
#include <linux/gpio/consumer.h>
#include <linux/kernel.h>
#include <linux/module.h>
#include <linux/mutex.h>
#include <linux/of.h>
#include <linux/slab.h>
#include <linux/spi/spi.h>
#include <linux/workqueue.h>

#include "fxs.h"
#include "slic.h"
#include "si32192.h"

#define DRV_NAME		"si32192"

#define SI_BANK_BITS		{ 0x00, 0x10, 0x08, 0x18 }

#define REG_PCMMODE		0x0b
#define REG_LINEFEED		0x1e
#define REG_HOOK_STATUS		0x22
#define REG_CAL_STATUS		0x1d
#define REG_CDT		0x44

#define HOOK_DEBOUNCE		3
#define HOOK_POLL_MS		30
#define HOOK_OFFHOOK_POLL_MS	20

struct si32192 {
	struct spi_device *spi;
	struct gpio_desc *reset_gpio;
	struct mutex io_lock;		/* SPI transactions */
	struct mutex state_lock;	/* hook/ring state */
	struct slic_device slic;
	bool initialised;

	bool hook_offhook;
	bool hook_known;
	unsigned int hook_streak;
	struct fxs_line *line;

	bool ringing;
	bool ring_on;
	unsigned int ring_idx;
	struct fxs_ring_cadence cadence;
	struct delayed_work hook_work;
	struct delayed_work ring_work;
};

/* ---- low level SPI / ProSLIC register and RAM access ---- */

static int si_spi_byte(struct spi_device *spi, u8 *val, bool write)
{
	struct spi_transfer xfer = {
		.len = 1,
		.bits_per_word = 8,
	};
	u8 tx;
	int ret;

	if (write) {
		tx = *val;
		xfer.tx_buf = &tx;
	} else {
		xfer.rx_buf = val;
	}
	ret = spi_sync_transfer(spi, &xfer, 1);
	if (!ret)
		udelay(2);
	return ret;
}

static int __si_read_reg(struct si32192 *s, u8 reg, u8 *val)
{
	static const u8 bank_bits[] = SI_BANK_BITS;
	struct spi_device *spi = s->spi;
	u8 b;
	int ret;

	b = 0x60 | (bank_bits[0] & 0x1f);
	ret = si_spi_byte(spi, &b, true);
	if (ret)
		return ret;
	ret = si_spi_byte(spi, &reg, true);
	if (ret)
		return ret;
	return si_spi_byte(spi, val, false);
}

static int __si_write_reg(struct si32192 *s, u8 reg, u8 val)
{
	static const u8 bank_bits[] = SI_BANK_BITS;
	struct spi_device *spi = s->spi;
	u8 b;
	int ret;

	b = 0x20 | (bank_bits[0] & 0x1f);
	ret = si_spi_byte(spi, &b, true);
	if (ret)
		return ret;
	ret = si_spi_byte(spi, &reg, true);
	if (ret)
		return ret;
	return si_spi_byte(spi, &val, true);
}

static int si_read_reg(struct si32192 *s, u8 reg, u8 *val)
{
	int ret;

	mutex_lock(&s->io_lock);
	ret = __si_read_reg(s, reg, val);
	mutex_unlock(&s->io_lock);
	return ret;
}

static int si_write_reg(struct si32192 *s, u8 reg, u8 val)
{
	int ret;

	mutex_lock(&s->io_lock);
	ret = __si_write_reg(s, reg, val);
	mutex_unlock(&s->io_lock);
	return ret;
}

static int __si_write_ram(struct si32192 *s, u16 addr, u32 data)
{
	int i, ret;
	u8 v;

	ret = __si_write_reg(s, 5, (addr >> 3) & 0xe0);
	if (ret)
		return ret;
	ret = __si_write_reg(s, 6, (data << 3) & 0xf8);
	if (ret)
		return ret;
	ret = __si_write_reg(s, 7, (data >> 5) & 0xff);
	if (ret)
		return ret;
	ret = __si_write_reg(s, 8, (data >> 13) & 0xff);
	if (ret)
		return ret;
	ret = __si_write_reg(s, 9, (data >> 21) & 0xff);
	if (ret)
		return ret;
	ret = __si_write_reg(s, 10, addr & 0xff);
	if (ret)
		return ret;

	for (i = 0; i < 201; i++) {
		ret = __si_read_reg(s, 4, &v);
		if (ret)
			return ret;
		if (!(v & 0x01))
			return 0;
	}
	dev_err_ratelimited(&s->spi->dev, "RAM write timeout at 0x%x\n", addr);
	return -EIO;
}

static int __si_read_ram(struct si32192 *s, u16 addr, u32 *data)
{
	int i, ret;
	u8 r6, r7, r8, r9, r4;

	ret = __si_write_reg(s, 5, (addr >> 3) & 0xe0);
	if (ret)
		return ret;
	ret = __si_write_reg(s, 10, addr & 0xff);
	if (ret)
		return ret;
	for (i = 0; i < 201; i++) {
		ret = __si_read_reg(s, 4, &r4);
		if (ret)
			return ret;
		if (!(r4 & 0x01))
			break;
	}
	if (i == 201) {
		dev_err_ratelimited(&s->spi->dev, "RAM read timeout at 0x%x\n",
				    addr);
		return -EIO;
	}
	ret = __si_read_reg(s, 6, &r6);
	if (ret)
		return ret;
	ret = __si_read_reg(s, 7, &r7);
	if (ret)
		return ret;
	ret = __si_read_reg(s, 8, &r8);
	if (ret)
		return ret;
	ret = __si_read_reg(s, 9, &r9);
	if (ret)
		return ret;
	*data = ((u32)r6 >> 3) | ((u32)r7 << 5) |
		((u32)r8 << 13) | ((u32)r9 << 21);
	return 0;
}

static int si_write_ram(struct si32192 *s, u16 addr, u32 data)
{
	int ret;

	mutex_lock(&s->io_lock);
	ret = __si_write_ram(s, addr, data);
	mutex_unlock(&s->io_lock);
	return ret;
}

static int si_read_ram(struct si32192 *s, u16 addr, u32 *data)
{
	int ret;

	mutex_lock(&s->io_lock);
	ret = __si_read_ram(s, addr, data);
	mutex_unlock(&s->io_lock);
	return ret;
}

/* ---- ProSLIC control sequences ---- */

static int si_pcm_timeslot(struct si32192 *s, u16 tx_slot, u16 rx_slot)
{
	u8 v;
	int ret;

	mutex_lock(&s->io_lock);
	ret = __si_write_reg(s, 0x0c, rx_slot & 0xff);
	if (ret)
		goto out;
	ret = __si_read_reg(s, 0x0d, &v);
	if (ret)
		goto out;
	ret = __si_write_reg(s, 0x0d, ((rx_slot >> 8) & 3) | (v & 0x10));
	if (ret)
		goto out;
	ret = __si_write_reg(s, 0x0e, tx_slot & 0xff);
	if (ret)
		goto out;
	ret = __si_read_reg(s, 0x0f, &v);
	if (ret)
		goto out;
	ret = __si_write_reg(s, 0x0f, ((tx_slot >> 8) & 3) | (v & 0xfc));
out:
	mutex_unlock(&s->io_lock);
	return ret;
}

static int si_pcm_enable(struct si32192 *s, bool enable)
{
	u8 v;
	int ret;

	mutex_lock(&s->io_lock);
	ret = __si_read_reg(s, REG_PCMMODE, &v);
	if (ret)
		goto out;
	if (enable)
		v |= 0x10;
	else
		v &= ~0x10;
	ret = __si_write_reg(s, REG_PCMMODE, v);
out:
	mutex_unlock(&s->io_lock);
	return ret;
}

static int si_set_linefeed(struct si32192 *s, u8 status)
{
	u8 v, old50, cur1e;
	int ret;

	mutex_lock(&s->io_lock);

	if ((status & 0x0f) == 4) {
		ret = __si_read_reg(s, REG_LINEFEED, &v);
		if (ret)
			goto out;
		if ((v & 0x0f) == 4) {
			ret = 0;
			goto out;
		}
		/* General cfg byte 0x98 = 0x50, bit 7 clear. */
		ret = __si_write_reg(s, REG_LINEFEED, 4);
		goto out;
	}

	ret = __si_read_reg(s, 0x50, &old50);
	if (ret)
		goto out;
	ret = __si_write_reg(s, 0x50, old50 & ~0x04);
	if (ret)
		goto out;
	ret = __si_read_reg(s, REG_LINEFEED, &cur1e);
	if (ret)
		goto out;

	if ((cur1e & 0x0f) == 4) {
		ret = __si_write_reg(s, REG_LINEFEED, status);
		if (ret)
			goto out;
	} else if ((cur1e & 0xf0) == 0x40) {
		ret = __si_write_reg(s, 0x50, old50);
		goto out;
	} else {
		ret = __si_write_reg(s, REG_LINEFEED, status);
		if (ret)
			goto out;
	}
	ret = __si_write_reg(s, 0x50, old50);
out:
	mutex_unlock(&s->io_lock);
	return ret;
}

static int si_cal_wait(struct si32192 *s, unsigned int max_iters)
{
	unsigned int i;
	u8 v;
	int ret;

	for (i = 0; i < max_iters; i++) {
		msleep(10);
		ret = si_read_reg(s, REG_CAL_STATUS, &v);
		if (ret)
			return ret;
		if (!(v & 0x80))
			return 0;
	}
	dev_err(&s->spi->dev, "calibration timeout (%u x 10 ms)\n",
		max_iters);
	return -ETIMEDOUT;
}

static int si_powerup_converter(struct si32192 *s)
{
	u8 r47;
	u32 r2ff, r3;
	s32 w20, w22;
	s64 threshold;
	int i, ret;

	ret = si_read_reg(s, 0x2f, &r47);
	if (ret)
		return ret;
	ret = si_write_reg(s, REG_LINEFEED, 2);
	if (ret)
		return ret;
	ret = si_write_reg(s, REG_LINEFEED, 0);
	if (ret)
		return ret;
	ret = si_write_reg(s, 0x2f, r47 & 0x07);
	if (ret)
		return ret;
	ret = si_write_ram(s, 0x602, 0x700000);
	if (ret)
		return ret;
	ret = si_write_ram(s, 0x663, 0);
	if (ret)
		return ret;
	ret = si_write_ram(s, 0x611, 0);
	if (ret)
		return ret;
	ret = si_write_ram(s, 0x613, 0x100000);
	if (ret)
		return ret;
	msleep(20);
	ret = si_write_ram(s, 0x602, 0x600000);
	if (ret)
		return ret;
	ret = si_write_ram(s, 0x585, 0x200000);
	if (ret)
		return ret;
	ret = si_write_ram(s, 0x596, 0x200000);
	if (ret)
		return ret;
	msleep(50);

	ret = si_read_ram(s, 0x2ff, &r2ff);
	if (ret)
		return ret;
	ret = si_read_ram(s, 3, &r3);
	if (ret)
		return ret;
	w22 = (s32)r2ff;
	w22 += w22 >> 31;
	w20 = (s32)r3;
	if (w20 & 0x10000000)
		w20 |= 0xf0000000;
	if (w20 < (w22 >> 1)) {
		dev_err(&s->spi->dev,
			"DC/DC converter check failed (r3=%x r2ff=%x)\n",
			r3, r2ff);
		si_write_ram(s, 0x602, 0x300000);
		return -EIO;
	}

	ret = si_write_ram(s, 0x60f, 0);
	if (ret)
		return ret;
	ret = si_write_ram(s, 0x602, 0x400000);
	if (ret)
		return ret;
	ret = si_write_reg(s, 0x2f, r47 & 0x07);
	if (ret)
		return ret;
	msleep(50);

	ret = si_read_ram(s, 0x2ff, &r2ff);
	if (ret)
		return ret;
	threshold = (s64)(s32)0xffae147e + (s32)r2ff;

	for (i = 0; i < 201; i++) {
		ret = si_read_ram(s, 3, &r3);
		if (ret)
			return ret;
		w20 = (s32)r3;
		if (w20 & 0x10000000)
			w20 |= 0xf0000000;
		msleep(10);
		if (threshold <= w20)
			return 0;
	}
	dev_err(&s->spi->dev, "DC/DC converter did not rise\n");
	si_write_ram(s, 0x602, 0x900000);
	return -EIO;
}

static int si_enter_user_mode(struct si32192 *s)
{
	u8 v;
	int ret;

	ret = si_read_reg(s, 0x7e, &v);
	if (ret)
		return ret;
	if (v & 0x01)
		return 0;
	ret = si_write_reg(s, 0x7e, 0x02);
	if (ret)
		return ret;
	ret = si_write_reg(s, 0x7e, 0x08);
	if (ret)
		return ret;
	ret = si_write_reg(s, 0x7e, 0x0e);
	if (ret)
		return ret;
	return si_write_reg(s, 0x7e, 0x00);
}

static int si_run_init_script(struct si32192 *s)
{
	unsigned int i;
	int ret;

	for (i = 0; i < si32192_init_ops_count; i++) {
		const struct si32192_op *op = &si32192_init_ops[i];
		u8 v;

		switch (op->type) {
		case SI_OP_WREG:
			ret = si_write_reg(s, op->addr, op->val & 0xff);
			break;
		case SI_OP_WRAM:
			ret = si_write_ram(s, op->addr, op->val);
			break;
		case SI_OP_DELAY:
			msleep(op->val);
			ret = 0;
			break;
		case SI_OP_RMW44:
			ret = si_read_reg(s, REG_CDT, &v);
			if (!ret)
				ret = si_write_reg(s, REG_CDT,
						   (v & 0xf9) | 0x60);
			break;
		case SI_OP_RMW2C:
			ret = si_read_reg(s, 0x2c, &v);
			if (!ret)
				ret = si_write_reg(s, 0x2c, v & 0xf3);
			break;
		case SI_OP_CAL:
			ret = si_cal_wait(s, op->val);
			break;
		case SI_OP_POWERUP:
			ret = si_powerup_converter(s);
			break;
		case SI_OP_TIMESLOT:
			ret = si_pcm_timeslot(s, 0x7f, 0x7f);
			break;
		case SI_OP_LINEFEED:
			ret = si_set_linefeed(s, 1);
			break;
		case SI_OP_USERMODE:
			ret = si_enter_user_mode(s);
			break;
		default:
			ret = -EINVAL;
			break;
		}
		if (ret) {
			dev_err(&s->spi->dev,
				"init op %u type %u addr 0x%x failed: %d\n",
				i, op->type, op->addr, ret);
			return ret;
		}
	}
	/* Keep the linear PCM path running; TDM always streams silence. */
	return si_pcm_enable(s, true);
}

/* ---- fxs-core SLIC backend ---- */

static void si_ring_phase(struct si32192 *s, bool *on, unsigned int *delay_ms)
{
	const struct fxs_ring_component *c;
	unsigned int idx;

	if (!s->cadence.components ||
	    s->cadence.components > FXS_RING_CADENCE_MAX) {
		*on = !s->ring_on;
		*delay_ms = *on ? 1000 : 4000;
		return;
	}
	idx = s->ring_idx;
	if (idx >= s->cadence.components)
		idx = 0;
	c = &s->cadence.component[idx];
	if (!s->ring_on) {
		*on = true;
		*delay_ms = c->on_ms;
		s->ring_on = true;
	} else {
		*on = false;
		*delay_ms = c->off_ms;
		s->ring_on = false;
		s->ring_idx = idx + 1;
		if (s->ring_idx >= s->cadence.components)
			s->ring_idx = 0;
	}
}

static void si_ring_work(struct work_struct *work)
{
	struct si32192 *s = container_of(work, struct si32192, ring_work.work);
	bool on;
	unsigned int delay_ms;

	mutex_lock(&s->state_lock);
	if (!s->ringing) {
		mutex_unlock(&s->state_lock);
		return;
	}
	si_ring_phase(s, &on, &delay_ms);
	mutex_unlock(&s->state_lock);

	si_set_linefeed(s, on ? 4 : 1);

	mutex_lock(&s->state_lock);
	if (s->ringing)
		schedule_delayed_work(&s->ring_work,
				      msecs_to_jiffies(delay_ms));
	mutex_unlock(&s->state_lock);
}

static void si_hook_work(struct work_struct *work)
{
	struct si32192 *s = container_of(work, struct si32192,
					 hook_work.work);
	unsigned int tick = HOOK_POLL_MS;
	u8 v = 0;
	bool offhook;

	if (!READ_ONCE(s->initialised))
		return;

	mutex_lock(&s->state_lock);
	if (s->ringing && s->ring_on) {
		mutex_unlock(&s->state_lock);
		goto resched;
	}
	mutex_unlock(&s->state_lock);

	if (!si_read_reg(s, REG_HOOK_STATUS, &v)) {
		offhook = !!(v & 0x02);

		mutex_lock(&s->state_lock);
		if (!s->hook_known) {
			s->hook_known = true;
			s->hook_offhook = offhook;
			s->hook_streak = 0;
		} else if (offhook == s->hook_offhook) {
			s->hook_streak = 0;
		} else if (++s->hook_streak >= HOOK_DEBOUNCE) {
			struct fxs_event ev = {
				.type = FXS_EV_HOOK,
				.value = offhook,
			};

			s->hook_streak = 0;
			s->hook_offhook = offhook;
			if (s->line)
				fxs_event_push(s->line, &ev);
			dev_info(&s->spi->dev, "hook: %s\n",
				 offhook ? "offhook" : "onhook");
		}
		if (!s->ringing && s->hook_offhook)
			tick = HOOK_OFFHOOK_POLL_MS;
		mutex_unlock(&s->state_lock);
	}

resched:
	mutex_lock(&s->state_lock);
	if (READ_ONCE(s->initialised) && s->line)
		schedule_delayed_work(&s->hook_work,
				      msecs_to_jiffies(tick));
	mutex_unlock(&s->state_lock);
}

static int si_slic_init(struct fxs_line *line)
{
	struct si32192 *s = fxs_line_get_slic_priv(line);
	u8 v;
	int ret;

	if (!s)
		return -ENODEV;

	mutex_lock(&s->state_lock);
	s->line = line;
	s->hook_known = false;
	s->hook_streak = 0;
	s->ringing = false;
	s->ring_on = false;
	s->ring_idx = 0;
	mutex_unlock(&s->state_lock);

	if (!si_read_reg(s, REG_HOOK_STATUS, &v)) {
		mutex_lock(&s->state_lock);
		s->hook_offhook = !!(v & 0x02);
		s->hook_known = true;
		mutex_unlock(&s->state_lock);
	}
	ret = si_set_linefeed(s, 1);
	if (ret)
		return ret;
	schedule_delayed_work(&s->hook_work, msecs_to_jiffies(HOOK_POLL_MS));
	return 0;
}

static void si_slic_exit(struct fxs_line *line)
{
	struct si32192 *s = fxs_line_get_slic_priv(line);

	if (!s)
		return;
	mutex_lock(&s->state_lock);
	s->ringing = false;
	s->line = NULL;
	mutex_unlock(&s->state_lock);
	cancel_delayed_work_sync(&s->ring_work);
	cancel_delayed_work_sync(&s->hook_work);
}

static int si_slic_set_ring(struct fxs_line *line, bool on)
{
	struct si32192 *s = fxs_line_get_slic_priv(line);
	int ret;

	if (!s)
		return -ENODEV;

	if (on) {
		mutex_lock(&s->state_lock);
		s->ringing = true;
		s->ring_on = false;
		s->ring_idx = 0;
		mutex_unlock(&s->state_lock);
		schedule_delayed_work(&s->ring_work, 0);
		return 0;
	}

	mutex_lock(&s->state_lock);
	s->ringing = false;
	s->ring_on = false;
	s->ring_idx = 0;
	mutex_unlock(&s->state_lock);
	cancel_delayed_work_sync(&s->ring_work);
	ret = si_set_linefeed(s, 1);
	return ret;
}

static int si_slic_set_active(struct fxs_line *line, bool on)
{
	struct si32192 *s = fxs_line_get_slic_priv(line);

	if (!s)
		return -ENODEV;

	mutex_lock(&s->state_lock);
	s->ringing = false;
	s->ring_on = false;
	mutex_unlock(&s->state_lock);
	cancel_delayed_work_sync(&s->ring_work);
	return si_set_linefeed(s, 1);
}

static int si_slic_get_hook(struct fxs_line *line, bool *offhook)
{
	struct si32192 *s = fxs_line_get_slic_priv(line);

	if (!s)
		return -ENODEV;
	mutex_lock(&s->state_lock);
	*offhook = s->hook_offhook;
	mutex_unlock(&s->state_lock);
	return 0;
}

static int si_slic_set_ring_cadence(struct fxs_line *line,
				    const struct fxs_ring_cadence *cadence)
{
	struct si32192 *s = fxs_line_get_slic_priv(line);

	if (!s)
		return -ENODEV;
	mutex_lock(&s->state_lock);
	s->cadence = *cadence;
	s->ring_idx = 0;
	s->ring_on = false;
	mutex_unlock(&s->state_lock);
	return 0;
}

static const struct fxs_slic_ops si32192_fxs_ops = {
	.caps = FXS_CAP_RING | FXS_CAP_HOOK,
	.init = si_slic_init,
	.exit = si_slic_exit,
	.set_ring = si_slic_set_ring,
	.set_active = si_slic_set_active,
	.get_hook = si_slic_get_hook,
	.set_ring_cadence = si_slic_set_ring_cadence,
};

/* ---- SPI driver glue ---- */

static int si32192_probe(struct spi_device *spi)
{
	struct si32192 *s;
	u8 id;
	int ret;

	s = devm_kzalloc(&spi->dev, sizeof(*s), GFP_KERNEL);
	if (!s)
		return -ENOMEM;
	s->spi = spi;
	spi_set_drvdata(spi, s);
	mutex_init(&s->io_lock);
	mutex_init(&s->state_lock);
	INIT_DELAYED_WORK(&s->hook_work, si_hook_work);
	INIT_DELAYED_WORK(&s->ring_work, si_ring_work);
	s->cadence.version = 1;
	s->cadence.components = 1;
	s->cadence.component[0].on_ms = 1000;
	s->cadence.component[0].off_ms = 4000;

	spi->mode = SPI_MODE_0;
	spi->bits_per_word = 8;
	ret = spi_setup(spi);
	if (ret)
		return dev_err_probe(&spi->dev, ret, "spi_setup failed\n");

	s->reset_gpio = devm_gpiod_get(&spi->dev, "reset", GPIOD_OUT_HIGH);
	if (IS_ERR(s->reset_gpio))
		return dev_err_probe(&spi->dev, PTR_ERR(s->reset_gpio),
				     "reset GPIO unavailable\n");
	msleep(1);
	gpiod_set_value_cansleep(s->reset_gpio, 0);
	msleep(10);

	ret = si_read_reg(s, 0x00, &id);
	if (ret)
		return dev_err_probe(&spi->dev, ret, "chip ID read failed\n");
	if ((id & 0xfc) < 0xa0 || (id & 0xfc) > 0xc0) {
		dev_err(&spi->dev, "unexpected ProSLIC ID 0x%02x\n", id);
		return -ENODEV;
	}

	ret = si_run_init_script(s);
	if (ret)
		return dev_err_probe(&spi->dev, ret,
				     "Si3219x initialization failed\n");

	s->initialised = true;
	s->slic.dev = &spi->dev;
	s->slic.fxs_ops = &si32192_fxs_ops;
	s->slic.fxs_priv = s;
	ret = slic_register_device(&s->slic);
	if (ret) {
		s->initialised = false;
		cancel_delayed_work_sync(&s->hook_work);
		return ret;
	}
	dev_info(&spi->dev, "Si3219x ProSLIC ready (id 0x%02x)\n", id);
	return 0;
}

static void si32192_remove(struct spi_device *spi)
{
	struct si32192 *s = spi_get_drvdata(spi);

	if (!s)
		return;
	WRITE_ONCE(s->initialised, false);
	cancel_delayed_work_sync(&s->ring_work);
	cancel_delayed_work_sync(&s->hook_work);
	mutex_lock(&s->state_lock);
	s->ringing = false;
	s->line = NULL;
	mutex_unlock(&s->state_lock);
	slic_unregister_device(&s->slic);
}

static const struct of_device_id si32192_of_match[] = {
	{ .compatible = "skyworks,si32192" },
	{ }
};
MODULE_DEVICE_TABLE(of, si32192_of_match);

static struct spi_driver si32192_driver = {
	.driver = {
		.name = DRV_NAME,
		.of_match_table = si32192_of_match,
	},
	.probe = si32192_probe,
	.remove = si32192_remove,
};
module_spi_driver(si32192_driver);

MODULE_DESCRIPTION("Skyworks Si32192 ProSLIC driver");
MODULE_LICENSE("GPL");
