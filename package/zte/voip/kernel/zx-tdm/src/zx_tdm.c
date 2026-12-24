// SPDX-License-Identifier: GPL-2.0-only
/*
 * ZTE ZX279133 TDM0 audio controller.
 *
 * Register model and DMA ring layout were recovered from the vendor
 * tdm.ko/zx_tdm code (F7015MV3/F7015TV3).  The controller exposes four
 * 0x2a0-byte DMA slots per direction:
 *
 *   dma_buf + 0x0000 + slot * 0x2a0   RX slots 0..3
 *   dma_buf + 0xa80  + slot * 0x2a0   TX slots 0..3
 *   dma_buf + 0x1500                  RX next slot index
 *   dma_buf + 0x1504                  TX next slot index
 *   dma_buf + 0x1508                  RX completed slot index
 *
 * Each slot holds 80 8-byte TDM frames (10 ms at 8 kHz).  In linear mode
 * channel 0 is a 16-bit big-endian sample in bytes 0..1 of each frame;
 * channel 1 uses bytes 2..3.  The remaining bytes are unused padding.
 */

#include <linux/atomic.h>
#include <linux/clk.h>
#include <linux/delay.h>
#include <linux/dma-mapping.h>
#include <linux/fs.h>
#include <linux/interrupt.h>
#include <linux/io.h>
#include <linux/kernel.h>
#include <linux/kfifo.h>
#include <linux/mfd/syscon.h>
#include <linux/module.h>
#include <linux/mutex.h>
#include <linux/of.h>
#include <linux/platform_device.h>
#include <linux/poll.h>
#include <linux/regmap.h>
#include <linux/reset.h>
#include <linux/slab.h>
#include <linux/string.h>
#include <linux/uaccess.h>
#include <linux/wait.h>

#include "zx_tdm.h"

#define DRV_NAME		"zx-tdm"

#define TDM_VERSION		0x00
#define TDM_TIMING_CTRL		0x04
#define TDM_OFFSET_CTRL		0x08
#define TDM_TX_FIFO_CTRL	0x0c
#define TDM_RX_FIFO_CTRL	0x10
#define TDM_INT_EN		0x1c
#define TDM_INT_STATUS		0x20
#define TDM_TS_MASK0		0x44
#define TDM_TS_MASK1		0x48
#define TDM_TS_MASK2		0x4c
#define TDM_TS_MASK3		0x50
#define TDM_PROCESS_CTRL	0x54
#define TDM_TX_DMA_SADDR	0x58
#define TDM_TX_DMA_CNT		0x5c
#define TDM_TX_DMA_STA		0x60
#define TDM_RX_DMA_DADDR	0x64
#define TDM_RX_DMA_CNT		0x68
#define TDM_RX_DMA_STA		0x6c

#define TDM_DMA_TOTAL_SIZE	0x1510
#define TDM_SLOT_SIZE		0x2a0
#define TDM_TX_BASE		0xa80
#define TDM_RING_SLOTS		4
#define TDM_TAIL_RX		0x1500
#define TDM_TAIL_TX		0x1504
#define TDM_DONE_RX		0x1508
#define TDM_DMA_CNT_VAL		0x9f

#define TDM_FRAME_SAMPLES	80
#define TDM_PCM_FRAME_BYTES	160
#define TDM_FRAME_STRIDE	8
#define TDM_FIFO_FRAMES		32
#define TDM_FIFO_BYTES		(TDM_FIFO_FRAMES * TDM_PCM_FRAME_BYTES)

#define TDM_INT_TX_DONE		BIT(9)
#define TDM_INT_RX_DONE		BIT(10)

struct zx_tdm {
	struct device *dev;
	void __iomem *base;
	struct clk *tdmclk;
	struct clk *zsiclk;
	struct clk *isiclk;
	struct reset_control *rstc;
	int irq;

	void *dma_buf;
	dma_addr_t dma_phys;

	struct kfifo rx_fifo;
	struct kfifo tx_fifo;
	spinlock_t fifo_lock;
	wait_queue_head_t rx_wait;
	struct mutex open_lock;
	atomic_t opened;
	bool streaming;

	u32 pcm_mode;
	u64 irq_count;
	u64 rx_overruns;
	u64 tx_underruns;
};

static struct zx_tdm *g_tdm;

static inline u32 tdm_read(struct zx_tdm *tdm, u32 off)
{
	return readl(tdm->base + off);
}

static inline void tdm_write(struct zx_tdm *tdm, u32 off, u32 val)
{
	writel(val, tdm->base + off);
}

static inline u32 *tdm_tail(struct zx_tdm *tdm, u32 off)
{
	return (u32 *)((u8 *)tdm->dma_buf + off);
}

static void zx_tdm_rx_slot_to_frame(const u8 *slot, s16 *out)
{
	unsigned int i;

	for (i = 0; i < TDM_FRAME_SAMPLES; i++) {
		const u8 *p = slot + i * TDM_FRAME_STRIDE;
		s16 sample = (p[0] << 8) | p[1];

		out[i] = sample;
	}
}

static void zx_tdm_tx_frame_to_slot(u8 *slot, const s16 *in)
{
	unsigned int i;

	memset(slot, 0, TDM_SLOT_SIZE);
	for (i = 0; i < TDM_FRAME_SAMPLES; i++) {
		u8 *p = slot + i * TDM_FRAME_STRIDE;
		s16 sample = in[i];

		p[0] = (sample >> 8) & 0xff;
		p[1] = sample & 0xff;
		/* channel 1 stays silent */
		p[2] = 0;
		p[3] = 0;
	}
}

static void zx_tdm_fill_tx_slot(struct zx_tdm *tdm, unsigned int slot_idx)
{
	struct device *dev = tdm->dev;
	u8 *slot = (u8 *)tdm->dma_buf + TDM_TX_BASE +
		   slot_idx * TDM_SLOT_SIZE;
	u8 frame[TDM_PCM_FRAME_BYTES];
	unsigned int n = 0;
	unsigned long flags;

	spin_lock_irqsave(&tdm->fifo_lock, flags);
	if (kfifo_len(&tdm->tx_fifo) >= TDM_PCM_FRAME_BYTES) {
		(void)kfifo_out(&tdm->tx_fifo, frame, TDM_PCM_FRAME_BYTES);
		n = TDM_PCM_FRAME_BYTES;
	}
	spin_unlock_irqrestore(&tdm->fifo_lock, flags);

	if (n) {
		zx_tdm_tx_frame_to_slot(slot, (const s16 *)frame);
	} else {
		if (atomic_read(&tdm->opened))
			tdm->tx_underruns++;
		memset(slot, 0, TDM_SLOT_SIZE);
	}
	dev_dbg_ratelimited(dev, "tx slot %u %s\n", slot_idx,
			    n ? "filled" : "silence");
}

static void zx_tdm_push_rx_slot(struct zx_tdm *tdm, unsigned int slot_idx)
{
	u8 *slot = (u8 *)tdm->dma_buf + slot_idx * TDM_SLOT_SIZE;
	s16 samples[TDM_FRAME_SAMPLES];
	unsigned long flags;

	if (!READ_ONCE(tdm->streaming))
		return;

	zx_tdm_rx_slot_to_frame(slot, samples);

	spin_lock_irqsave(&tdm->fifo_lock, flags);
	if (kfifo_avail(&tdm->rx_fifo) < TDM_PCM_FRAME_BYTES) {
		tdm->rx_overruns++;
		spin_unlock_irqrestore(&tdm->fifo_lock, flags);
		return;
	}
	(void)kfifo_in(&tdm->rx_fifo, (const u8 *)samples, TDM_PCM_FRAME_BYTES);
	spin_unlock_irqrestore(&tdm->fifo_lock, flags);
	wake_up_interruptible(&tdm->rx_wait);
}

static int zx_tdm_wait_dma_idle(struct zx_tdm *tdm, u32 sta_off)
{
	unsigned int i;

	for (i = 0; i < 100; i++) {
		if (!(tdm_read(tdm, sta_off) & BIT(0)))
			return 0;
		udelay(1);
	}
	return -ETIMEDOUT;
}

static irqreturn_t zx_tdm_irq(int irq, void *data)
{
	struct zx_tdm *tdm = data;
	u32 status;
	u32 *tail;
	unsigned int slot, next;
	dma_addr_t addr;

	status = tdm_read(tdm, TDM_INT_STATUS);
	tdm_write(tdm, TDM_INT_STATUS, status);
	tdm->irq_count++;

	if (status & TDM_INT_TX_DONE) {
		tail = tdm_tail(tdm, TDM_TAIL_TX);
		slot = *tail;
		next = (slot + 1) % TDM_RING_SLOTS;
		*tail = next;
		zx_tdm_fill_tx_slot(tdm, next);
		addr = tdm->dma_phys + TDM_TX_BASE + next * TDM_SLOT_SIZE;
		(void)zx_tdm_wait_dma_idle(tdm, TDM_TX_DMA_STA);
		tdm_write(tdm, TDM_TX_DMA_SADDR, (u32)addr);
		tdm_write(tdm, TDM_TX_DMA_STA,
			  tdm_read(tdm, TDM_TX_DMA_STA) | BIT(0));
	}

	if (status & TDM_INT_RX_DONE) {
		tail = tdm_tail(tdm, TDM_TAIL_RX);
		slot = *tail;
		/* Vendor reads the slot completed by the previous transfer. */
		*tdm_tail(tdm, TDM_DONE_RX) =
			slot ? slot - 1 : TDM_RING_SLOTS - 1;
		next = (slot + 1) % TDM_RING_SLOTS;
		*tail = next;
		addr = tdm->dma_phys + next * TDM_SLOT_SIZE;
		(void)zx_tdm_wait_dma_idle(tdm, TDM_RX_DMA_STA);
		tdm_write(tdm, TDM_RX_DMA_DADDR, (u32)addr);
		tdm_write(tdm, TDM_RX_DMA_STA,
			  tdm_read(tdm, TDM_RX_DMA_STA) | BIT(0));
		zx_tdm_push_rx_slot(tdm, *tdm_tail(tdm, TDM_DONE_RX));
	}

	return IRQ_HANDLED;
}

static void zx_tdm_setup_hw(struct zx_tdm *tdm)
{
	u32 v, phys = (u32)tdm->dma_phys;
	int i;

	tdm_write(tdm, TDM_PROCESS_CTRL, 0);
	tdm_write(tdm, TDM_TIMING_CTRL, 0);

	v = tdm_read(tdm, TDM_TIMING_CTRL) & ~BIT(22);
	tdm_write(tdm, TDM_TIMING_CTRL, v);
	v = tdm_read(tdm, TDM_TIMING_CTRL) | BIT(21);
	tdm_write(tdm, TDM_TIMING_CTRL, v);
	v = tdm_read(tdm, TDM_TIMING_CTRL) & ~BIT(20);
	tdm_write(tdm, TDM_TIMING_CTRL, v);
	v = tdm_read(tdm, TDM_TIMING_CTRL) & ~BIT(19);
	tdm_write(tdm, TDM_TIMING_CTRL, v);
	v = tdm_read(tdm, TDM_TIMING_CTRL) | 0x780;
	tdm_write(tdm, TDM_TIMING_CTRL, v);
	tdm_write(tdm, TDM_TIMING_CTRL, tdm_read(tdm, TDM_TIMING_CTRL));
	tdm_write(tdm, TDM_TIMING_CTRL, tdm_read(tdm, TDM_TIMING_CTRL));
	v = tdm_read(tdm, TDM_TIMING_CTRL) | BIT(1);
	tdm_write(tdm, TDM_TIMING_CTRL, v);
	v = tdm_read(tdm, TDM_TIMING_CTRL) | BIT(0);
	tdm_write(tdm, TDM_TIMING_CTRL, v);

	tdm_write(tdm, TDM_OFFSET_CTRL, 0);
	v = tdm_read(tdm, TDM_OFFSET_CTRL) | BIT(16);
	tdm_write(tdm, TDM_OFFSET_CTRL, v);
	v = tdm_read(tdm, TDM_OFFSET_CTRL) | BIT(0);
	tdm_write(tdm, TDM_OFFSET_CTRL, v);

	tdm_write(tdm, TDM_TS_MASK0, 0x000f000f);
	tdm_write(tdm, TDM_TS_MASK1, 0);
	tdm_write(tdm, TDM_TS_MASK2, 0);
	tdm_write(tdm, TDM_TS_MASK3, 0);
	/* pcmtype == 3 (Si3219x) uses 0x0f0f. */
	tdm_write(tdm, TDM_TS_MASK0, 0x00000f0f);
	tdm_write(tdm, TDM_TS_MASK1, 0);
	tdm_write(tdm, TDM_TS_MASK2, 0);
	tdm_write(tdm, TDM_TS_MASK3, 0);

	tdm_write(tdm, TDM_TX_FIFO_CTRL, 1);
	tdm_write(tdm, TDM_RX_FIFO_CTRL, 1);
	tdm_write(tdm, TDM_TX_FIFO_CTRL, 0);
	tdm_write(tdm, TDM_RX_FIFO_CTRL, 0);
	v = tdm_read(tdm, TDM_TX_FIFO_CTRL) | 0x1e;
	tdm_write(tdm, TDM_TX_FIFO_CTRL, v);
	v = tdm_read(tdm, TDM_RX_FIFO_CTRL) | 0x1e;
	tdm_write(tdm, TDM_RX_FIFO_CTRL, v);

	tdm_write(tdm, TDM_TX_DMA_CNT, TDM_DMA_CNT_VAL);
	tdm_write(tdm, TDM_RX_DMA_CNT, TDM_DMA_CNT_VAL);

	tdm_write(tdm, TDM_TX_DMA_SADDR, phys + TDM_TX_BASE);
	*tdm_tail(tdm, TDM_TAIL_TX) = 0;
	tdm_write(tdm, TDM_TX_DMA_STA,
		  tdm_read(tdm, TDM_TX_DMA_STA) | BIT(0));
	tdm_write(tdm, TDM_RX_DMA_DADDR, phys);
	*tdm_tail(tdm, TDM_TAIL_RX) = 0;
	tdm_write(tdm, TDM_RX_DMA_STA,
		  tdm_read(tdm, TDM_RX_DMA_STA) | BIT(0));

	tdm_write(tdm, TDM_INT_EN, 0);
	tdm_write(tdm, TDM_INT_STATUS, 0xffffffff);
	for (i = 6; i <= 12; i++) {
		v = tdm_read(tdm, TDM_INT_EN) | BIT(i);
		tdm_write(tdm, TDM_INT_EN, v);
	}
	tdm_write(tdm, TDM_PROCESS_CTRL, 7);

	tdm_write(tdm, TDM_TX_DMA_SADDR, phys + TDM_TX_BASE + TDM_SLOT_SIZE);
	*tdm_tail(tdm, TDM_TAIL_TX) = 1;
	tdm_write(tdm, TDM_TX_DMA_STA,
		  tdm_read(tdm, TDM_TX_DMA_STA) | BIT(0));
	tdm_write(tdm, TDM_RX_DMA_DADDR, phys + TDM_SLOT_SIZE);
	*tdm_tail(tdm, TDM_TAIL_RX) = 1;
	tdm_write(tdm, TDM_RX_DMA_STA,
		  tdm_read(tdm, TDM_RX_DMA_STA) | BIT(0));
}

bool zx_tdm_pcm_ready(void)
{
	return g_tdm != NULL;
}
EXPORT_SYMBOL_GPL(zx_tdm_pcm_ready);

int zx_tdm_pcm_open(struct file *file)
{
	struct zx_tdm *tdm = g_tdm;
	unsigned long flags;
	u8 silence[TDM_PCM_FRAME_BYTES] = {};
	int ret, i;

	if (!tdm)
		return -ENODEV;
	mutex_lock(&tdm->open_lock);
	if (atomic_cmpxchg(&tdm->opened, 0, 1)) {
		mutex_unlock(&tdm->open_lock);
		return -EBUSY;
	}

	spin_lock_irqsave(&tdm->fifo_lock, flags);
	kfifo_reset(&tdm->rx_fifo);
	kfifo_reset(&tdm->tx_fifo);
	for (i = 0; i < 4; i++)
		(void)kfifo_in(&tdm->tx_fifo, silence, TDM_PCM_FRAME_BYTES);
	spin_unlock_irqrestore(&tdm->fifo_lock, flags);

	WRITE_ONCE(tdm->streaming, true);
	mutex_unlock(&tdm->open_lock);

	dev_info(tdm->dev, "PCM stream opened\n");
	ret = 0;
	return ret;
}
EXPORT_SYMBOL_GPL(zx_tdm_pcm_open);

void zx_tdm_pcm_close(struct file *file)
{
	struct zx_tdm *tdm = g_tdm;
	unsigned long flags;

	if (!tdm)
		return;
	mutex_lock(&tdm->open_lock);
	WRITE_ONCE(tdm->streaming, false);
	spin_lock_irqsave(&tdm->fifo_lock, flags);
	kfifo_reset(&tdm->rx_fifo);
	kfifo_reset(&tdm->tx_fifo);
	spin_unlock_irqrestore(&tdm->fifo_lock, flags);
	atomic_set(&tdm->opened, 0);
	wake_up_interruptible(&tdm->rx_wait);
	mutex_unlock(&tdm->open_lock);
	dev_info(tdm->dev, "PCM stream closed\n");
}
EXPORT_SYMBOL_GPL(zx_tdm_pcm_close);

ssize_t zx_tdm_pcm_read(struct file *file, char __user *ubuf,
			size_t count, loff_t *ppos)
{
	struct zx_tdm *tdm = g_tdm;
	u8 frame[TDM_PCM_FRAME_BYTES];
	unsigned long flags;
	size_t done = 0;
	unsigned int got;
	int ret;

	if (!tdm)
		return -ENODEV;
	if (!count)
		return 0;
	if (count < TDM_PCM_FRAME_BYTES)
		return -EINVAL;

	while (done + TDM_PCM_FRAME_BYTES <= count) {
		if (file->f_flags & O_NONBLOCK) {
			if (kfifo_len(&tdm->rx_fifo) < TDM_PCM_FRAME_BYTES &&
			    READ_ONCE(tdm->streaming))
				return done ? done : -EAGAIN;
		} else {
			ret = wait_event_interruptible(tdm->rx_wait,
				kfifo_len(&tdm->rx_fifo) >= TDM_PCM_FRAME_BYTES ||
				!READ_ONCE(tdm->streaming));
			if (ret)
				return done ? done : ret;
		}
		if (!READ_ONCE(tdm->streaming) &&
		    kfifo_len(&tdm->rx_fifo) < TDM_PCM_FRAME_BYTES)
			break;

		spin_lock_irqsave(&tdm->fifo_lock, flags);
		got = kfifo_out(&tdm->rx_fifo, frame, TDM_PCM_FRAME_BYTES);
		spin_unlock_irqrestore(&tdm->fifo_lock, flags);
		if (got != TDM_PCM_FRAME_BYTES)
			break;
		if (copy_to_user(ubuf + done, frame, TDM_PCM_FRAME_BYTES))
			return done ? done : -EFAULT;
		done += TDM_PCM_FRAME_BYTES;
	}

	return done;
}
EXPORT_SYMBOL_GPL(zx_tdm_pcm_read);

ssize_t zx_tdm_pcm_write(struct file *file, const char __user *ubuf,
			 size_t count, loff_t *ppos)
{
	struct zx_tdm *tdm = g_tdm;
	u8 frame[TDM_PCM_FRAME_BYTES];
	unsigned long flags;
	size_t done = 0;

	if (!tdm)
		return -ENODEV;
	if (!count)
		return 0;

	while (done + TDM_PCM_FRAME_BYTES <= count) {
		if (copy_from_user(frame, ubuf + done, TDM_PCM_FRAME_BYTES))
			return done ? done : -EFAULT;
		spin_lock_irqsave(&tdm->fifo_lock, flags);
		if (kfifo_avail(&tdm->tx_fifo) < TDM_PCM_FRAME_BYTES) {
			spin_unlock_irqrestore(&tdm->fifo_lock, flags);
			break;
		}
		(void)kfifo_in(&tdm->tx_fifo, frame, TDM_PCM_FRAME_BYTES);
		spin_unlock_irqrestore(&tdm->fifo_lock, flags);
		done += TDM_PCM_FRAME_BYTES;
	}

	return done;
}
EXPORT_SYMBOL_GPL(zx_tdm_pcm_write);

__poll_t zx_tdm_pcm_poll(struct file *file, poll_table *wait)
{
	struct zx_tdm *tdm = g_tdm;
	__poll_t mask = 0;

	if (!tdm)
		return EPOLLERR;
	poll_wait(file, &tdm->rx_wait, wait);
	if (kfifo_len(&tdm->rx_fifo) >= TDM_PCM_FRAME_BYTES ||
	    !READ_ONCE(tdm->streaming))
		mask |= EPOLLIN | EPOLLRDNORM;
	return mask;
}
EXPORT_SYMBOL_GPL(zx_tdm_pcm_poll);

int zx_tdm_pcm_set_echo_cancel(bool on)
{
	return 0;
}
EXPORT_SYMBOL_GPL(zx_tdm_pcm_set_echo_cancel);

static int zx_tdm_configure_mux(struct device *dev, struct device_node *np)
{
	struct device_node *syscon_np;
	struct regmap *map;
	u32 mux_args[4], config[4], value;
	int config_len, ret;

	syscon_np = of_parse_phandle(np, "voip-mode-mux", 0);
	if (!syscon_np)
		return 0;
	map = syscon_node_to_regmap(syscon_np);
	if (IS_ERR(map)) {
		ret = PTR_ERR(map);
		of_node_put(syscon_np);
		return ret;
	}
	ret = of_property_read_u32_array(np, "voip-mode-mux", mux_args, 4);
	if (ret) {
		of_node_put(syscon_np);
		return ret;
	}
	config_len = of_property_count_u32_elems(np, "voip-mode-config");
	if (config_len > 0) {
		config_len = min(config_len, (int)ARRAY_SIZE(config));
		ret = of_property_read_u32_array(np, "voip-mode-config",
						 config, config_len);
		if (ret) {
			of_node_put(syscon_np);
			return ret;
		}
		/* silicon type 3 (Si3219x) selects entry 2. */
		value = config[config_len > 2 ? 2 : config_len - 1];
	} else {
		value = mux_args[3];
	}
	ret = regmap_update_bits(map, mux_args[1],
				 GENMASK(mux_args[2] + 1, mux_args[2]),
				 value << mux_args[2]);
	of_node_put(syscon_np);
	return ret;
}

static int zx_tdm_probe(struct platform_device *pdev)
{
	struct device *dev = &pdev->dev;
	struct device_node *np = dev->of_node;
	struct zx_tdm *tdm;
	int ret;

	tdm = devm_kzalloc(dev, sizeof(*tdm), GFP_KERNEL);
	if (!tdm)
		return -ENOMEM;
	tdm->dev = dev;

	tdm->base = devm_platform_ioremap_resource(pdev, 0);
	if (IS_ERR(tdm->base))
		return dev_err_probe(dev, PTR_ERR(tdm->base), "map TDM failed\n");

	tdm->irq = platform_get_irq(pdev, 0);
	if (tdm->irq < 0)
		return tdm->irq;

	tdm->tdmclk = devm_clk_get(dev, "tdmclk");
	if (IS_ERR(tdm->tdmclk))
		return dev_err_probe(dev, PTR_ERR(tdm->tdmclk),
				     "tdmclk unavailable\n");
	tdm->zsiclk = devm_clk_get_optional(dev, "zsiclk");
	if (IS_ERR(tdm->zsiclk))
		return dev_err_probe(dev, PTR_ERR(tdm->zsiclk),
				     "zsiclk unavailable\n");
	tdm->isiclk = devm_clk_get_optional(dev, "isiclk");
	if (IS_ERR(tdm->isiclk))
		return dev_err_probe(dev, PTR_ERR(tdm->isiclk),
				     "isiclk unavailable\n");

	tdm->rstc = devm_reset_control_array_get_exclusive(dev);
	if (IS_ERR(tdm->rstc))
		return dev_err_probe(dev, PTR_ERR(tdm->rstc),
				     "TDM resets unavailable\n");

	tdm->dma_buf = dma_alloc_coherent(dev, TDM_DMA_TOTAL_SIZE,
					  &tdm->dma_phys, GFP_KERNEL);
	if (!tdm->dma_buf)
		return -ENOMEM;
	memset(tdm->dma_buf, 0, TDM_DMA_TOTAL_SIZE);

	spin_lock_init(&tdm->fifo_lock);
	mutex_init(&tdm->open_lock);
	init_waitqueue_head(&tdm->rx_wait);
	atomic_set(&tdm->opened, 0);
	tdm->streaming = false;

	ret = kfifo_alloc(&tdm->rx_fifo, TDM_FIFO_BYTES, GFP_KERNEL);
	if (ret)
		goto err_dma;
	ret = kfifo_alloc(&tdm->tx_fifo, TDM_FIFO_BYTES, GFP_KERNEL);
	if (ret)
		goto err_rx_fifo;

	ret = zx_tdm_configure_mux(dev, np);
	if (ret) {
		dev_err_probe(dev, ret, "failed to configure voip-mode-mux\n");
		goto err_tx_fifo;
	}

	ret = clk_set_rate(tdm->tdmclk, 1024000);
	if (ret)
		dev_warn(dev, "tdmclk set_rate: %d\n", ret);
	if (tdm->isiclk) {
		ret = clk_set_rate(tdm->isiclk, 12288000);
		if (ret)
			dev_warn(dev, "isiclk set_rate: %d\n", ret);
	}
	ret = clk_prepare_enable(tdm->tdmclk);
	if (ret)
		goto err_tx_fifo;
	if (tdm->isiclk) {
		ret = clk_prepare_enable(tdm->isiclk);
		if (ret)
			goto err_tdmclk;
	}
	if (tdm->zsiclk) {
		ret = clk_prepare_enable(tdm->zsiclk);
		if (ret)
			goto err_isiclk;
	}

	reset_control_assert(tdm->rstc);
	udelay(50);
	reset_control_deassert(tdm->rstc);

	ret = request_irq(tdm->irq, zx_tdm_irq, 0, DRV_NAME, tdm);
	if (ret) {
		dev_err_probe(dev, ret, "request IRQ failed\n");
		goto err_clks;
	}

	platform_set_drvdata(pdev, tdm);
	g_tdm = tdm;
	zx_tdm_setup_hw(tdm);

	dev_info(dev,
		 "TDM ready: base %p, phys 0x%llx, irq %d, tdmclk %lu Hz, isiclk %lu Hz\n",
		 tdm->base, (unsigned long long)tdm->dma_phys, tdm->irq,
		 clk_get_rate(tdm->tdmclk),
		 tdm->isiclk ? clk_get_rate(tdm->isiclk) : 0);
	return 0;

err_clks:
	if (tdm->zsiclk)
		clk_disable_unprepare(tdm->zsiclk);
err_isiclk:
	if (tdm->isiclk)
		clk_disable_unprepare(tdm->isiclk);
err_tdmclk:
	clk_disable_unprepare(tdm->tdmclk);
err_tx_fifo:
	kfifo_free(&tdm->tx_fifo);
err_rx_fifo:
	kfifo_free(&tdm->rx_fifo);
err_dma:
	dma_free_coherent(dev, TDM_DMA_TOTAL_SIZE, tdm->dma_buf,
			  tdm->dma_phys);
	return ret;
}

static void zx_tdm_remove(struct platform_device *pdev)
{
	struct zx_tdm *tdm = platform_get_drvdata(pdev);

	if (!tdm)
		return;
	if (g_tdm == tdm)
		g_tdm = NULL;
	free_irq(tdm->irq, tdm);
	tdm_write(tdm, TDM_PROCESS_CTRL, 0);
	if (tdm->zsiclk)
		clk_disable_unprepare(tdm->zsiclk);
	if (tdm->isiclk)
		clk_disable_unprepare(tdm->isiclk);
	clk_disable_unprepare(tdm->tdmclk);
	kfifo_free(&tdm->tx_fifo);
	kfifo_free(&tdm->rx_fifo);
	dma_free_coherent(tdm->dev, TDM_DMA_TOTAL_SIZE, tdm->dma_buf,
			  tdm->dma_phys);
}

static const struct of_device_id zx_tdm_of_match[] = {
	{ .compatible = "zte,zx27913x-tdm" },
	{ }
};
MODULE_DEVICE_TABLE(of, zx_tdm_of_match);

static struct platform_driver zx_tdm_driver = {
	.probe = zx_tdm_probe,
	.remove = zx_tdm_remove,
	.driver = {
		.name = DRV_NAME,
		.of_match_table = zx_tdm_of_match,
	},
};
module_platform_driver(zx_tdm_driver);

MODULE_DESCRIPTION("ZTE ZX279133 TDM/PCM controller");
MODULE_LICENSE("GPL");
