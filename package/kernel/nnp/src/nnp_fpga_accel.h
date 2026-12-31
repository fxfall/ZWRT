/* SPDX-License-Identifier: GPL-2.0-only */
/*
 * nnp_fpga_accel.h — Zero-Copy mmap Arena, 16-Slot HW Out-of-Order Burst &
 * Async Non-Blocking XMAC0 IDM Fastpath (/dev/zte-fpga-crypto).
 */
#ifndef __NNP_FPGA_ACCEL_H__
#define __NNP_FPGA_ACCEL_H__

#include <linux/ioctl.h>
#include <linux/types.h>

#define ZTE_FPGA_DEV_NAME		"zte-fpga-crypto"
#define ZTE_FPGA_ARENA_SLOT_SIZE	(64U * 1024U)
#define ZTE_FPGA_ARENA_NUM_SLOTS	16U
#define ZTE_FPGA_ARENA_SIZE		(ZTE_FPGA_ARENA_SLOT_SIZE * ZTE_FPGA_ARENA_NUM_SLOTS)
#define ZTE_FPGA_MAX_BATCH_JOBS		128U
#define ZTE_FPGA_ASYNC_MAX_JOBS		32U
#define ZTE_FPGA_ASYNC_NUM_SLOTS	16U

#define ZTE_FPGA_CAP_MB_RING8		(1U << 4)
#define ZTE_FPGA_CAP_MB_CONT64K		(1U << 5)
#define ZTE_FPGA_CAP_MB_RING16_OOO	(1U << 6)
#define ZTE_FPGA_CAP_MB_FAST2G5		(1U << 7)

struct zte_fpga_info {
	__u32 arena_size;
	__u32 slot_size;
	__u32 num_slots;
	__u32 ring_window;
	__u32 max_record_bytes;
	__u32 magic_ver;
	__u32 crypto_cap;
	__u32 link_up;
	__u64 tx_frames;
	__u64 rx_frames;
	__u64 batch_calls;
	__u64 total_jobs;
	__u64 total_bytes;
	__u64 timeouts;
};

struct zte_fpga_ctrl_req {
	__u16 addr;
	__u8  write;
	__u8  reserved;
	__u32 val;
};

struct zte_fpga_key_req {
	__u16 slot;
	__u8  alg;
	__u8  valid;
	__u8  key[32];
};

/* Exact 56-byte 8B-aligned job descriptor (zero C/Go ABI padding ambiguity) */
struct zte_fpga_job_desc {
	__u32 aad_off;
	__u32 in_off;
	__u32 out_off;
	__u16 key_id;
	__u16 aad_len;
	__u16 data_len;
	__u8  alg;
	__u8  decrypt;
	__u8  nonce[12];
	__u8  tag[16];
	__u8  status;
	__u8  reserved[7];
};

struct zte_fpga_batch_req {
	__u64 jobs_ptr;
	__u32 num_jobs;
	__u32 flags;
};

struct zte_fpga_async_req {
	__u64 jobs_ptr;
	__u32 num_jobs;
	__u32 cookie;
};

#define ZTE_FPGA_IOC_MAGIC		'Z'
#define ZTE_FPGA_IOC_GET_INFO		_IOR(ZTE_FPGA_IOC_MAGIC, 0x01, struct zte_fpga_info)
#define ZTE_FPGA_IOC_CTRL_OP		_IOWR(ZTE_FPGA_IOC_MAGIC, 0x02, struct zte_fpga_ctrl_req)
#define ZTE_FPGA_IOC_KEY_OP		_IOW(ZTE_FPGA_IOC_MAGIC, 0x03, struct zte_fpga_key_req)
#define ZTE_FPGA_IOC_SUBMIT_BATCH	_IOWR(ZTE_FPGA_IOC_MAGIC, 0x04, struct zte_fpga_batch_req)
#define ZTE_FPGA_IOC_SUBMIT_ASYNC	_IOWR(ZTE_FPGA_IOC_MAGIC, 0x05, struct zte_fpga_async_req)
#define ZTE_FPGA_IOC_REAP		_IOWR(ZTE_FPGA_IOC_MAGIC, 0x06, struct zte_fpga_async_req)

#ifdef __KERNEL__
struct nnp_priv;
struct nnp_kmod_priv;

int nnp_fpga_accel_init(struct nnp_kmod_priv *vpriv);
void nnp_fpga_accel_exit(struct nnp_kmod_priv *vpriv);
bool nnp_fpga_fast_rx(struct nnp_kmod_priv *vpriv, const void *data, u16 len);
int nnp_fpga_xmit_raw_dma(struct nnp_priv *priv, dma_addr_t dma, u16 len, bool sync_tx_done);
void nnp_fpga_kick_rx_poll(struct nnp_kmod_priv *vpriv);
#endif

#endif /* __NNP_FPGA_ACCEL_H__ */
