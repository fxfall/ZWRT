/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef _ZX_TDM_H
#define _ZX_TDM_H

#include <linux/file.h>
#include <linux/poll.h>
#include <linux/types.h>

#ifdef __KERNEL__
bool zx_tdm_pcm_ready(void);
int zx_tdm_pcm_open(struct file *file);
void zx_tdm_pcm_close(struct file *file);
ssize_t zx_tdm_pcm_read(struct file *file, char __user *buf,
			size_t count, loff_t *ppos);
ssize_t zx_tdm_pcm_write(struct file *file, const char __user *buf,
			 size_t count, loff_t *ppos);
__poll_t zx_tdm_pcm_poll(struct file *file, poll_table *wait);
int zx_tdm_pcm_set_echo_cancel(bool on);
#endif

#endif /* _ZX_TDM_H */
