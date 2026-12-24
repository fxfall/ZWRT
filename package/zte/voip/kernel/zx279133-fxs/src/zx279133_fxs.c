// SPDX-License-Identifier: GPL-2.0-only
/*
 * ZX279133 FXS provider for fxs-core.
 *
 * Binds the shared ZX279133 TDM PCM engine to whatever SLIC device
 * slic-core reports (currently the Si32192 ProSLIC).
 */

#include <linux/fs.h>
#include <linux/init.h>
#include <linux/kernel.h>
#include <linux/module.h>
#include <linux/poll.h>

#include "fxs.h"
#include "slic.h"
#include "zx_tdm.h"

static int zx_pcm_open(struct fxs_line *line, struct file *file)
{
	return zx_tdm_pcm_open(file);
}

static void zx_pcm_close(struct fxs_line *line, struct file *file)
{
	zx_tdm_pcm_close(file);
}

static ssize_t zx_pcm_read(struct fxs_line *line, struct file *file,
			   char __user *buf, size_t count, loff_t *ppos)
{
	return zx_tdm_pcm_read(file, buf, count, ppos);
}

static ssize_t zx_pcm_write(struct fxs_line *line, struct file *file,
			    const char __user *buf, size_t count,
			    loff_t *ppos)
{
	return zx_tdm_pcm_write(file, buf, count, ppos);
}

static __poll_t zx_pcm_poll(struct fxs_line *line, struct file *file,
			    poll_table *wait)
{
	return zx_tdm_pcm_poll(file, wait);
}

static int zx_pcm_set_echo_cancel(struct fxs_line *line, bool on)
{
	return zx_tdm_pcm_set_echo_cancel(on);
}

static const struct fxs_pcm_ops zx_pcm_ops = {
	.open		= zx_pcm_open,
	.close		= zx_pcm_close,
	.read		= zx_pcm_read,
	.write		= zx_pcm_write,
	.poll		= zx_pcm_poll,
	.set_echo_cancel = zx_pcm_set_echo_cancel,
};

static char *line_name = "line1";
module_param(line_name, charp, 0444);
MODULE_PARM_DESC(line_name, "FXS line name exposed through fxs-core");

static struct fxs_line *zx_line;
static struct slic_device *zx_slic;

static int zx_fxs_attach(struct slic_device *slic)
{
	int ret;

	if (zx_line)
		return 0;
	if (!zx_tdm_pcm_ready())
		return -EPROBE_DEFER;

	zx_line = fxs_register_line(slic->dev, line_name, THIS_MODULE,
				    slic->fxs_ops, slic->fxs_priv,
				    &zx_pcm_ops, NULL);
	if (IS_ERR(zx_line)) {
		ret = PTR_ERR(zx_line);
		zx_line = NULL;
		return ret;
	}
	zx_slic = slic;
	pr_info("zx279133-fxs: %s line registered\n", line_name);
	return 0;
}

static void zx_fxs_detach(struct slic_device *slic)
{
	if (zx_slic != slic)
		return;
	fxs_unregister_line(zx_line);
	zx_line = NULL;
	zx_slic = NULL;
}

static int zx_fxs_notify(struct notifier_block *nb, unsigned long event,
			 void *data)
{
	struct slic_device *slic = data;
	int ret;

	switch (event) {
	case SLIC_EVENT_DEVICE_ADD:
		ret = zx_fxs_attach(slic);
		if (ret == -EPROBE_DEFER)
			pr_warn("zx279133-fxs: PCM not ready for %s\n",
				dev_name(slic->dev));
		else if (ret)
			pr_err("zx279133-fxs: attach failed: %d\n", ret);
		break;
	case SLIC_EVENT_DEVICE_REMOVE:
		zx_fxs_detach(slic);
		break;
	default:
		break;
	}
	return NOTIFY_OK;
}

static struct notifier_block zx_fxs_nb = {
	.notifier_call = zx_fxs_notify,
};

static int __init zx_fxs_init(void)
{
	int ret;

	ret = slic_register_notifier(&zx_fxs_nb);
	if (ret) {
		pr_err("zx279133-fxs: notifier registration failed: %d\n", ret);
		return ret;
	}
	return 0;
}

static void __exit zx_fxs_exit(void)
{
	slic_unregister_notifier(&zx_fxs_nb);
	if (zx_line) {
		fxs_unregister_line(zx_line);
		zx_line = NULL;
		zx_slic = NULL;
	}
}

module_init(zx_fxs_init);
module_exit(zx_fxs_exit);

MODULE_DESCRIPTION("ZTE ZX279133 FXS line provider");
MODULE_LICENSE("GPL");
