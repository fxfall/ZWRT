// SPDX-License-Identifier: GPL-2.0-only
/*
 * zte_nnp_ipsec_main.c — WOE-style Modular Zero-sk_buff NNP + BTTL SEC
 * Direct IPsec XFRM Fastpath Engine for ZTE ZX279133 / ZX279132.
 *
 * Architecture:
 *   - Decoupled from `nnp.ko` via narrow `nnp_ext_api.h` hooks (0 invasive
 *     datapath code in `nnp.ko`; 0 module dependency on `nf_flow_table.ko`).
 *   - Zero-sk_buff, zero-memcpy, zero-kmalloc, zero-dma_map hotpath: borrows
 *     pre-mapped `nnp` `rx_pool[rx_idx]` buffers (256B headroom + 2048B body),
 *     performs in-place BTTL SEC persistent-SA batch crypto (up to 64 frames per
 *     doorbell), and injects straight into `nnp` IDM TX (`nnp_xfrm_tx_batch`).
 *   - Strict `< 512B` AArch64 stack frames (`-Wframe-larger-than=512 -Werror`)
 *     and zero C bitfields.
 */
#include <linux/atomic.h>
#include <linux/debugfs.h>
#include <linux/delay.h>
#include <linux/dma-mapping.h>
#include <linux/etherdevice.h>
#include <linux/hashtable.h>
#include <linux/if_pppox.h>
#include <linux/if_vlan.h>
#include <linux/in.h>
#include <linux/in6.h>
#include <linux/ip.h>
#include <linux/ipv6.h>
#include <linux/jhash.h>
#include <linux/jiffies.h>
#include <linux/kthread.h>
#include <linux/ktime.h>
#include <linux/module.h>
#include <linux/netdevice.h>
#include <linux/percpu.h>
#include <linux/ppp_defs.h>
#include <linux/random.h>
#include <linux/rcupdate.h>
#include <linux/refcount.h>
#include <linux/sched.h>
#include <linux/seq_file.h>
#include <linux/skbuff.h>
#include <linux/slab.h>
#include <linux/spinlock.h>
#include <linux/tcp.h>
#include <linux/udp.h>
#include <linux/unaligned.h>
#include <linux/wait.h>
#include <linux/zx279133_ipsec_fast.h>
#include <net/arp.h>
#include <net/checksum.h>
#include <net/dst.h>
#include <net/flow_offload.h>
#include <net/pkt_cls.h>
#include <net/rtnetlink.h>
#include <net/ip.h>
#include <net/ip6_route.h>
#include <net/ndisc.h>
#include <net/neighbour.h>
#include <net/netfilter/nf_flow_table.h>
#include <net/route.h>
#include <net/xfrm.h>

#include "nnp_ext_api.h"

#define NNP_IPSEC_SA_BITS		6
#define NNP_IPSEC_FLOW_BITS		10
#define NNP_IPSEC_RX_RING_SZ		1024U
#define NNP_IPSEC_INFLIGHT_SZ		256U
#define NNP_IPSEC_BATCH_MAX		64U
#define NNP_IPSEC_PCPU_BATCH		32U
#define NNP_IPSEC_MAX_L2_HDR		48U
#define NNP_IPSEC_ZX201_TPID		0x0703U

static bool xfrm_fastpath = true;
module_param(xfrm_fastpath, bool, 0644);
MODULE_PARM_DESC(xfrm_fastpath,
		 "Enable zero-skb NNP+BTTL SEC direct IPsec XFRM fastpath (default: Y)");

static unsigned int xfrm_spin_us = 30U;
module_param(xfrm_spin_us, uint, 0644);
MODULE_PARM_DESC(xfrm_spin_us,
		 "XFRM kthread spin-poll window in us before hrtimer/RX sleep (default: 30)");

static unsigned int xfrm_wait_us = 60U;
module_param(xfrm_wait_us, uint, 0644);
MODULE_PARM_DESC(xfrm_wait_us,
		 "XFRM kthread max hrtimer sleep in us while SEC ops are inflight (default: 60)");

static bool xfrm_partial_sync = true;
module_param(xfrm_partial_sync, bool, 0644);
MODULE_PARM_DESC(xfrm_partial_sync,
		 "Sync only CPU-touched head/tail cachelines around non-coherent BTTL SEC DMA (default: Y)");

static unsigned int xfrm_ppu_inject = 2U;
module_param(xfrm_ppu_inject, uint, 0644);
MODULE_PARM_DESC(xfrm_ppu_inject,
		 "PPU PC 0 injection mode: 0=off, 1=Wi-Fi WOE decrypted, 2=Wi-Fi+wired decrypted (default: 2)");

struct nnp_ipsec_sa_key {
	u8 family;
	u8 pad[3];
	__be32 spi;
	union {
		__be32 v4;
		struct in6_addr v6;
	} daddr;
};

struct nnp_ipsec_sa {
	struct hlist_node hnode;
	struct rcu_head rcu;
	refcount_t refcnt;

	struct nnp_ipsec_sa_key key;
	struct xfrm_state *x;
	struct net_device *xfrm_dev;
	u32 if_id;
	int sec_sa_id;
	u8 alg;
	u8 dir;
	u8 outer_family;
	u8 iv_len;
	u8 icv_len;
	u8 blksize;
	u8 esn;
	u8 natt_udp;
	u8 salt[4];
	__be32 spi;
	__be16 natt_sport;
	__be16 natt_dport;
	union {
		__be32 v4;
		struct in6_addr v6;
	} saddr;
	union {
		__be32 v4;
		struct in6_addr v6;
	} daddr;
	atomic_t ip_id;
};

struct nnp_ipsec_flow_key {
	u8 family;
	u8 l4proto;
	u16 pad;
	u32 if_id;
	union {
		struct {
			__be32 saddr;
			__be32 daddr;
		} v4;
		struct {
			struct in6_addr saddr;
			struct in6_addr daddr;
		} v6;
	} ip;
	__be16 sport;
	__be16 dport;
};

struct nnp_ipsec_flow {
	struct hlist_node hnode;
	struct rcu_head rcu;
	refcount_t refcnt;

	struct nnp_ipsec_flow_key key;
	struct flow_offload *nf_flow;
	struct nnp_ipsec_sa *sa;
	struct net_device *egress_ndev;

	u8 is_out;
	u8 idm_tx;
	u8 is_pon;
	u8 is_wifi_woe;
	u8 wifi_band_idx;
	u8 wifi_vport;
	u8 tx_port;
	u8 nat_src;
	u8 nat_dst;
	u16 companion_tpid;
	u16 inner_mtu;
	u16 l2_hdr_len;
	u16 pppoe_off;
	u32 pon_meta4;
	u8 l2_hdr[NNP_IPSEC_MAX_L2_HDR];

	union {
		__be32 v4;
		struct in6_addr v6;
	} nat_saddr;
	union {
		__be32 v4;
		struct in6_addr v6;
	} nat_daddr;
	__be16 nat_sport;
	__be16 nat_dport;
	unsigned long last_refresh_jiffies;
};

struct nnp_ipsec_rx_item {
	u16 rx_idx;
	u16 data_off;
	u16 len;
	u16 l3_off;
	u16 esp_off;
	u8 dir;
	u8 outer_family;
	u8 outer_ip_hlen;
	u8 natt_len;
	void *alloc_virt;
	dma_addr_t alloc_dma;
	struct nnp_ipsec_sa *sa;
	struct nnp_ipsec_flow *flow;
};

struct nnp_ipsec_inflight {
	bool active;
	u8 dir;
	u16 rx_idx;
	u16 frame_off;
	u16 frame_len;
	u16 inner_len;
	u32 seq_lo;
	void *alloc_virt;
	dma_addr_t alloc_dma;
	dma_addr_t sec_dma;
	u32 sec_dma_len;
	struct nnp_ipsec_sa *sa;
	struct nnp_ipsec_flow *flow;
};

struct nnp_ipsec_pcpu_rx {
	struct nnp_ipsec_rx_item items[NNP_IPSEC_PCPU_BATCH];
	u32 count;
	u64 rx_hook_calls;
	u64 rx_esp_seen;
	u64 rx_dec_pkts;
	u64 rx_enc_pkts;
	u64 rx_ring_drops;
};

struct zte_nnp_ipsec_ctx {
	struct task_struct *worker;
	wait_queue_head_t wq;
	atomic_t need_wake;

	struct nnp_ipsec_pcpu_rx __percpu *pcpu_rx;
	struct nnp_ipsec_sa __rcu *fast_sa_in;

	spinlock_t rx_lock;
	struct nnp_ipsec_rx_item rx_ring[NNP_IPSEC_RX_RING_SZ];
	u32 rx_head;
	u32 rx_tail;
	u32 rx_count;

	struct nnp_ipsec_inflight inflight[NNP_IPSEC_INFLIGHT_SZ];
	u16 inf_free_ring[NNP_IPSEC_INFLIGHT_SZ];
	u32 inf_free_head;
	u32 inf_free_tail;
	u32 inf_free_count;
	u32 inf_active;

	/* Worker-only scratch arrays (keeps AArch64 stack frames < 512B) */
	struct nnp_ipsec_rx_item w_rx_batch[NNP_IPSEC_BATCH_MAX];
	struct zx_sec_xfrm_op w_sec_ops[NNP_IPSEC_BATCH_MAX];
	u16 w_inf_ids[NNP_IPSEC_BATCH_MAX];
	struct zx_sec_xfrm_done w_sec_done[NNP_IPSEC_BATCH_MAX];
	struct nnp_xfrm_tx_item w_tx_batch[NNP_IPSEC_BATCH_MAX];
	struct nnp_ipsec_flow *w_tx_flows[NNP_IPSEC_BATCH_MAX];
	u16 w_repost[NNP_IPSEC_BATCH_MAX];

	spinlock_t tbl_lock;
	DECLARE_HASHTABLE(sa_in_ht, NNP_IPSEC_SA_BITS);
	DECLARE_HASHTABLE(sa_out_ht, NNP_IPSEC_SA_BITS);
	DECLARE_HASHTABLE(flow_out_ht, NNP_IPSEC_FLOW_BITS);
	DECLARE_HASHTABLE(flow_in_ht, NNP_IPSEC_FLOW_BITS);
	u32 sa_in_cnt;
	u32 sa_out_cnt;
	u32 flow_out_cnt;
	u32 flow_in_cnt;

	struct work_struct active_key_work;
	struct notifier_block netdev_nb;
	struct dentry *dbg_file;
	struct list_head indr_block_cb_list;
	bool indr_registered;

	atomic64_t tx_enc_pkts;
	atomic64_t tx_dec_pkts;
	atomic64_t dec_slowpath_pkts;
	atomic64_t dec_wifi_xmit_pkts;
	atomic64_t dec_ppu_pkts;
	atomic64_t icv_errors;
	atomic64_t replay_drops;
	atomic64_t sec_busy_drops;
	atomic64_t tx_drops;
	atomic64_t tx_batches;
	atomic64_t flow_add_calls;
	atomic64_t flow_resolve_errs;
	atomic64_t flow_in_errs;
	atomic64_t sa_create_errs;
	int last_resolve_err;
	int last_in_err;
	int last_sa_err;
	char last_odev[IFNAMSIZ];
};

static struct zte_nnp_ipsec_ctx __rcu *g_nnp_ipsec_ctx;

/* ---------------- Refcount & RCU lifetime helpers ---------------- */

static void nnp_ipsec_sa_free_rcu(struct rcu_head *rcu)
{
	struct nnp_ipsec_sa *sa = container_of(rcu, struct nnp_ipsec_sa, rcu);

	if (sa->sec_sa_id >= 0)
		zx279133_sec_xfrm_free_sa(sa->sec_sa_id);
	if (sa->x)
		xfrm_state_put(sa->x);
	if (sa->xfrm_dev)
		dev_put(sa->xfrm_dev);
	kfree(sa);
}

static inline void nnp_ipsec_sa_put(struct nnp_ipsec_sa *sa)
{
	if (sa && refcount_dec_and_test(&sa->refcnt))
		call_rcu(&sa->rcu, nnp_ipsec_sa_free_rcu);
}

static void nnp_ipsec_flow_free_rcu(struct rcu_head *rcu)
{
	struct nnp_ipsec_flow *fl =
		container_of(rcu, struct nnp_ipsec_flow, rcu);

	nnp_ipsec_sa_put(fl->sa);
	if (fl->egress_ndev)
		dev_put(fl->egress_ndev);
	kfree(fl);
}

static inline void nnp_ipsec_flow_put(struct nnp_ipsec_flow *fl)
{
	if (fl && refcount_dec_and_test(&fl->refcnt))
		call_rcu(&fl->rcu, nnp_ipsec_flow_free_rcu);
}

static void nnp_ipsec_active_key_work_fn(struct work_struct *work)
{
	struct zte_nnp_ipsec_ctx *ctx =
		container_of(work, struct zte_nnp_ipsec_ctx, active_key_work);
	bool want = READ_ONCE(ctx->sa_in_cnt) > 0U ||
		    READ_ONCE(ctx->flow_out_cnt) > 0U;

	nnp_xfrm_set_active(want);
}

static void nnp_ipsec_schedule_key_sync(struct zte_nnp_ipsec_ctx *ctx)
{
	schedule_work(&ctx->active_key_work);
}

static inline u32 nnp_ipsec_sa_hash(const struct nnp_ipsec_sa_key *k)
{
	return jhash(k, sizeof(*k), 0x5a585341U);
}

static inline bool nnp_ipsec_sa_key_eq(const struct nnp_ipsec_sa_key *a,
				       const struct nnp_ipsec_sa_key *b)
{
	return memcmp(a, b, sizeof(*a)) == 0;
}

static inline u32 nnp_ipsec_flow_hash(const struct nnp_ipsec_flow_key *k)
{
	return jhash(k, sizeof(*k), 0x5a58464cU);
}

static inline bool nnp_ipsec_flow_key_eq(const struct nnp_ipsec_flow_key *a,
					 const struct nnp_ipsec_flow_key *b)
{
	return memcmp(a, b, sizeof(*a)) == 0;
}

/* ---------------- SA extraction from Linux xfrm_state ---------------- */

static int nnp_ipsec_parse_sa_cfg(struct xfrm_state *x, u8 dir,
				  struct zx_sec_xfrm_sa_cfg *cfg,
				  u8 *iv_len_out, u8 *blksize_out,
				  u8 salt_out[4])
{
	memset(cfg, 0, sizeof(*cfg));
	cfg->dir = dir;

	if (x->aead) {
		u32 kbytes = (x->aead->alg_key_len + 7U) / 8U;
		u32 icv = x->aead->alg_icv_len / 8U;

		if (strcmp(x->aead->alg_name, "rfc4106(gcm(aes))") != 0)
			return -EOPNOTSUPP;
		if (kbytes < 20U || kbytes > 36U)
			return -EINVAL;
		cfg->alg = ZX_SEC_XFRM_ALG_RFC4106_GCM;
		cfg->cipher_key_len = (u8)(kbytes - 4U);
		cfg->icv_len = (u8)icv;
		memcpy(cfg->cipher_key, x->aead->alg_key, cfg->cipher_key_len);
		memcpy(salt_out, x->aead->alg_key + cfg->cipher_key_len, 4);
		*iv_len_out = 8U;
		*blksize_out = 4U;
		return 0;
	}

	if (x->ealg && x->aalg) {
		u32 ekbytes = (x->ealg->alg_key_len + 7U) / 8U;
		u32 akbytes = (x->aalg->alg_key_len + 7U) / 8U;
		u32 icv = x->aalg->alg_trunc_len / 8U;

		if (ekbytes > sizeof(cfg->cipher_key) ||
		    akbytes > sizeof(cfg->auth_key) || !icv)
			return -EINVAL;

		if (!strcmp(x->ealg->alg_name, "cbc(aes)")) {
			if (!strcmp(x->aalg->alg_name, "hmac(sha1)"))
				cfg->alg = ZX_SEC_XFRM_ALG_CBC_HMAC_SHA1;
			else if (!strcmp(x->aalg->alg_name, "hmac(sha256)"))
				cfg->alg = ZX_SEC_XFRM_ALG_CBC_HMAC_SHA256;
			else if (!strcmp(x->aalg->alg_name, "hmac(sha384)"))
				cfg->alg = ZX_SEC_XFRM_ALG_CBC_HMAC_SHA384;
			else if (!strcmp(x->aalg->alg_name, "hmac(sha512)"))
				cfg->alg = ZX_SEC_XFRM_ALG_CBC_HMAC_SHA512;
			else if (!strcmp(x->aalg->alg_name, "hmac(md5)"))
				cfg->alg = ZX_SEC_XFRM_ALG_CBC_HMAC_MD5;
			else
				return -EOPNOTSUPP;
		} else if (!strcmp(x->ealg->alg_name, "cbc(sm4)") &&
			   !strcmp(x->aalg->alg_name, "hmac(sm3)")) {
			cfg->alg = ZX_SEC_XFRM_ALG_SM4_CBC_HMAC_SM3;
		} else {
			return -EOPNOTSUPP;
		}

		cfg->cipher_key_len = (u8)ekbytes;
		cfg->auth_key_len = (u8)akbytes;
		cfg->icv_len = (u8)icv;
		memcpy(cfg->cipher_key, x->ealg->alg_key, ekbytes);
		memcpy(cfg->auth_key, x->aalg->alg_key, akbytes);
		*iv_len_out = 16U;
		*blksize_out = 16U;
		return 0;
	}

	return -EOPNOTSUPP;
}

static struct nnp_ipsec_sa *
nnp_ipsec_get_or_create_sa(struct zte_nnp_ipsec_ctx *ctx,
			   struct xfrm_state *x, u8 dir,
			   struct net_device *xfrm_dev)
{
	struct nnp_ipsec_sa_key key = {};
	struct nnp_ipsec_sa *sa, *found = NULL;
	struct zx_sec_xfrm_sa_cfg *cfg;
	u8 alg = 0U, icv_len = 0U, iv_len = 0U, blksize = 4U, salt[4] = {};
	u32 h;
	int sec_id;
	unsigned long flags;

	if (!zx279133_sec_xfrm_available() || !zx279133_sec_xfrm_unaligned_ok()) {
		atomic64_inc(&ctx->sa_create_errs);
		WRITE_ONCE(ctx->last_sa_err, -ENODEV);
		return NULL;
	}
	if (!x || x->id.proto != IPPROTO_ESP ||
	    x->props.mode != XFRM_MODE_TUNNEL || !x->if_id ||
	    READ_ONCE(x->km.state) != XFRM_STATE_VALID)
		return NULL;
	if (x->props.family != AF_INET && x->props.family != AF_INET6)
		return NULL;
	if (x->encap && x->encap->encap_type != UDP_ENCAP_ESPINUDP)
		return NULL;
	if (x->encap && x->props.family != AF_INET)
		return NULL;
	if ((x->props.flags & XFRM_STATE_ESN) && !x->aead)
		return NULL;
	if (x->replay_esn && x->replay_esn->bmp_len > 128U)
		return NULL;
	if (x->tfcpad)
		return NULL;

	key.family = (u8)x->props.family;
	key.spi = x->id.spi;
	if (key.family == AF_INET)
		key.daddr.v4 = x->id.daddr.a4;
	else
		memcpy(&key.daddr.v6, x->id.daddr.a6, 16);
	h = nnp_ipsec_sa_hash(&key);

	rcu_read_lock();
	if (dir == 1U) {
		hash_for_each_possible_rcu(ctx->sa_in_ht, sa, hnode, h) {
			if (nnp_ipsec_sa_key_eq(&sa->key, &key) && sa->x == x) {
				if (refcount_inc_not_zero(&sa->refcnt))
					found = sa;
				break;
			}
		}
	} else {
		hash_for_each_possible_rcu(ctx->sa_out_ht, sa, hnode, h) {
			if (nnp_ipsec_sa_key_eq(&sa->key, &key) && sa->x == x) {
				if (refcount_inc_not_zero(&sa->refcnt))
					found = sa;
				break;
			}
		}
	}
	rcu_read_unlock();
	if (found)
		return found;

	cfg = kzalloc(sizeof(*cfg), GFP_ATOMIC);
	if (!cfg)
		return NULL;
	if (nnp_ipsec_parse_sa_cfg(x, dir, cfg, &iv_len, &blksize, salt)) {
		kfree_sensitive(cfg);
		return NULL;
	}
	alg = cfg->alg;
	icv_len = cfg->icv_len;
	sec_id = zx279133_sec_xfrm_alloc_sa(cfg);
	kfree_sensitive(cfg);
	if (sec_id < 0) {
		atomic64_inc(&ctx->sa_create_errs);
		WRITE_ONCE(ctx->last_sa_err, sec_id);
		return NULL;
	}

	sa = kzalloc(sizeof(*sa), GFP_ATOMIC);
	if (!sa) {
		zx279133_sec_xfrm_free_sa(sec_id);
		return NULL;
	}
	refcount_set(&sa->refcnt, 2);
	sa->key = key;
	sa->x = x;
	xfrm_state_hold(x);
	sa->if_id = x->if_id;
	sa->sec_sa_id = sec_id;
	sa->alg = alg;
	sa->dir = dir;
	sa->outer_family = (u8)x->props.family;
	sa->iv_len = iv_len;
	sa->icv_len = icv_len;
	sa->blksize = blksize;
	sa->esn = (x->props.flags & XFRM_STATE_ESN) ? 1U : 0U;
	memcpy(sa->salt, salt, 4);
	sa->spi = x->id.spi;
	if (sa->outer_family == AF_INET) {
		sa->saddr.v4 = x->props.saddr.a4;
		sa->daddr.v4 = x->id.daddr.a4;
	} else {
		memcpy(&sa->saddr.v6, x->props.saddr.a6, 16);
		memcpy(&sa->daddr.v6, x->id.daddr.a6, 16);
	}
	if (x->encap) {
		sa->natt_udp = 1U;
		sa->natt_sport = x->encap->encap_sport;
		sa->natt_dport = x->encap->encap_dport;
	}
	if (xfrm_dev) {
		dev_hold(xfrm_dev);
		sa->xfrm_dev = xfrm_dev;
	}

	spin_lock_irqsave(&ctx->tbl_lock, flags);
	{
		struct nnp_ipsec_sa *dup;

		if (dir == 1U) {
			hash_for_each_possible(ctx->sa_in_ht, dup, hnode, h) {
				if (nnp_ipsec_sa_key_eq(&dup->key, &key) &&
				    dup->x == x) {
					if (refcount_inc_not_zero(&dup->refcnt))
						found = dup;
					break;
				}
			}
			if (!found) {
				hash_add_rcu(ctx->sa_in_ht, &sa->hnode, h);
				ctx->sa_in_cnt++;
				rcu_assign_pointer(ctx->fast_sa_in, sa);
			}
		} else {
			hash_for_each_possible(ctx->sa_out_ht, dup, hnode, h) {
				if (nnp_ipsec_sa_key_eq(&dup->key, &key) &&
				    dup->x == x) {
					if (refcount_inc_not_zero(&dup->refcnt))
						found = dup;
					break;
				}
			}
			if (!found) {
				hash_add_rcu(ctx->sa_out_ht, &sa->hnode, h);
				ctx->sa_out_cnt++;
			}
		}
	}
	spin_unlock_irqrestore(&ctx->tbl_lock, flags);

	if (found) {
		refcount_set(&sa->refcnt, 1);
		nnp_ipsec_sa_put(sa);
		return found;
	}
	nnp_ipsec_schedule_key_sync(ctx);
	return sa;
}

/* ---------------- Egress L2 & NNP IDM port resolution ---------------- */

static int nnp_ipsec_finish_egress_port(struct net_device *phys_dev,
					bool require_idm,
					struct nnp_ipsec_flow *fl)
{
	struct nnp_xfrm_port_info pinfo = {};
	int rc;

	rc = nnp_xfrm_resolve_port(phys_dev, fl->l2_hdr, fl->l2_hdr_len, &pinfo);
	if (rc == 0 && pinfo.is_wifi_woe) {
		fl->idm_tx = 0U;
		fl->is_wifi_woe = 1U;
		fl->wifi_band_idx = pinfo.wifi_band_idx;
		fl->wifi_vport = pinfo.wifi_vport;
		fl->tx_port = pinfo.hw_port;
		if (require_idm)
			return -EOPNOTSUPP;
	} else if (rc == 0) {
		fl->idm_tx = 1U;
		fl->is_wifi_woe = 0U;
		fl->tx_port = pinfo.hw_port;
		fl->is_pon = pinfo.is_pon;
		fl->pon_meta4 = pinfo.pon_meta4;
		fl->companion_tpid = pinfo.companion_tpid;
		if (pinfo.companion_tpid != 0U) {
			if (fl->l2_hdr_len + 4U > NNP_IPSEC_MAX_L2_HDR)
				return -EINVAL;
			memmove(fl->l2_hdr + 2U * ETH_ALEN + 4U,
				fl->l2_hdr + 2U * ETH_ALEN,
				fl->l2_hdr_len - 2U * ETH_ALEN);
			put_unaligned_be16(pinfo.companion_tpid,
					   fl->l2_hdr + 2U * ETH_ALEN);
			put_unaligned_be16(0U, fl->l2_hdr + 2U * ETH_ALEN + 2U);
			fl->l2_hdr_len += 4U;
			if (fl->pppoe_off)
				fl->pppoe_off += 4U;
		}
	} else {
		fl->idm_tx = 0U;
		if (require_idm)
			return rc;
	}

	dev_hold(phys_dev);
	fl->egress_ndev = phys_dev;
	return 0;
}

static int nnp_ipsec_build_direct_l2(struct net_device *top_dev,
				     const u8 *dmac, const u8 *smac,
				     __be16 l3_proto,
				     const struct flow_offload_tuple *t,
				     struct nnp_ipsec_flow *fl)
{
	struct net_device *phys_dev = top_dev;
	u8 *p = fl->l2_hdr;
	u16 encap_idx;

	if (!top_dev || !dmac || !smac)
		return -EINVAL;

	if (t && t->xmit_type == FLOW_OFFLOAD_XMIT_DIRECT) {
		phys_dev = dev_get_by_index_rcu(dev_net(top_dev), t->out.ifidx);
		if (!phys_dev)
			return -ENOENT;
	}

	memcpy(p, dmac, ETH_ALEN);
	p += ETH_ALEN;
	memcpy(p, smac, ETH_ALEN);
	p += ETH_ALEN;

	if (t) {
		for (encap_idx = 0U; encap_idx < t->encap_num; ++encap_idx) {
			if (t->encap[encap_idx].proto == htons(ETH_P_8021Q) ||
			    t->encap[encap_idx].proto == htons(ETH_P_8021AD)) {
				put_unaligned(t->encap[encap_idx].proto,
					      (__be16 *)p);
				p += 2;
				put_unaligned_be16(t->encap[encap_idx].id, p);
				p += 2;
			} else if (t->encap[encap_idx].proto ==
				   htons(ETH_P_PPP_SES)) {
				put_unaligned_be16(ETH_P_PPP_SES, p);
				p += 2;
				fl->pppoe_off = (u16)(p - fl->l2_hdr);
				p[0] = 0x11;
				p[1] = 0x00;
				put_unaligned_be16(t->encap[encap_idx].id,
						   p + 2);
				put_unaligned_be16(0U, p + 4);
				put_unaligned_be16(l3_proto == htons(ETH_P_IP) ?
						   PPP_IP : PPP_IPV6, p + 6);
				p += 8;
				fl->l2_hdr_len = (u16)(p - fl->l2_hdr);
				goto finish;
			}
		}
	}

	put_unaligned(l3_proto, (__be16 *)p);
	p += 2;
	fl->l2_hdr_len = (u16)(p - fl->l2_hdr);

finish:
	if (fl->l2_hdr_len > NNP_IPSEC_MAX_L2_HDR)
		return -EINVAL;
	return nnp_ipsec_finish_egress_port(phys_dev, false, fl);
}

static int nnp_ipsec_resolve_dst_egress(struct zte_nnp_ipsec_ctx *ctx,
					struct dst_entry *dst,
					u8 family, __be32 daddr_v4,
					const struct in6_addr *daddr_v6,
					bool require_idm,
					struct nnp_ipsec_flow *fl)
{
	struct net_device *odev, *phys_dev;
	struct net_device_path_stack *stack;
	struct net_device_path_ctx pctx = {};
	struct neighbour *n = NULL;
	u8 dmac[ETH_ALEN], smac[ETH_ALEN];
	u8 *p = fl->l2_hdr;
	__be16 l3_proto = (family == AF_INET) ?
			  htons(ETH_P_IP) : htons(ETH_P_IPV6);
	bool is_p2p;
	int i, err;

	if (!dst || !dst->dev) {
		err = -ENOENT;
		goto fail;
	}
	odev = dst->dev;
	strscpy(ctx->last_odev, odev->name, sizeof(ctx->last_odev));

	eth_zero_addr(dmac);
	eth_zero_addr(smac);
	is_p2p = (odev->flags & (IFF_NOARP | IFF_POINTOPOINT)) != 0U;

	if (!is_p2p) {
		if (family == AF_INET) {
			struct rtable *rt = dst_rtable(dst);
			__be32 nexthop = rt_nexthop(rt, daddr_v4);

			n = ip_neigh_gw4(odev, nexthop);
		} else {
			struct rt6_info *rt6 = dst_rt6_info(dst);
			const struct in6_addr *nexthop =
				rt6_nexthop(rt6, daddr_v6);

			n = ip_neigh_gw6(odev, nexthop);
		}
		if (IS_ERR_OR_NULL(n)) {
			err = -EHOSTUNREACH;
			goto fail;
		}
		/* ip_neigh_gw4/6 are RCU noref lookups: never call neigh_release */
		if (!(READ_ONCE(n->nud_state) & NUD_VALID)) {
			err = -EAGAIN;
			goto fail;
		}
		neigh_ha_snapshot(dmac, n, odev);
	}

	if (odev->type == ARPHRD_ETHER)
		memcpy(smac, odev->dev_addr, ETH_ALEN);

	stack = kmalloc(sizeof(*stack), GFP_ATOMIC);
	if (!stack) {
		err = -ENOMEM;
		goto fail;
	}

	pctx.dev = odev;
	memcpy(pctx.daddr, dmac, ETH_ALEN);
	if (dev_fill_forward_path(&pctx, stack) < 0 || stack->num_paths == 0) {
		kfree(stack);
		phys_dev = odev;
		if (phys_dev->type != ARPHRD_ETHER || is_zero_ether_addr(dmac)) {
			err = -EOPNOTSUPP;
			goto fail;
		}
		memcpy(smac, phys_dev->dev_addr, ETH_ALEN);
		memcpy(p, dmac, ETH_ALEN);
		p += ETH_ALEN;
		memcpy(p, smac, ETH_ALEN);
		p += ETH_ALEN;
		put_unaligned(l3_proto, (__be16 *)p);
		p += 2;
		fl->l2_hdr_len = (u16)(p - fl->l2_hdr);
	} else {
		const struct net_device_path *last =
			&stack->path[stack->num_paths - 1];
		bool have_pppoe = false;
		u16 pppoe_sid = 0U;

		if ((last->type != DEV_PATH_ETHERNET &&
		     last->type != DEV_PATH_DSA) || !last->dev) {
			kfree(stack);
			err = -EPROTONOSUPPORT;
			goto fail;
		}
		phys_dev = (struct net_device *)last->dev;

		for (i = 0; i < stack->num_paths; ++i) {
			if (is_zero_ether_addr(smac) && stack->path[i].dev &&
			    stack->path[i].dev->type == ARPHRD_ETHER)
				memcpy(smac, stack->path[i].dev->dev_addr,
				       ETH_ALEN);
			if (stack->path[i].type == DEV_PATH_PPPOE) {
				memcpy(dmac, stack->path[i].encap.h_dest,
				       ETH_ALEN);
				pppoe_sid = stack->path[i].encap.id;
				have_pppoe = true;
			}
		}
		if (is_zero_ether_addr(smac))
			memcpy(smac, phys_dev->dev_addr, ETH_ALEN);
		if (is_zero_ether_addr(dmac)) {
			kfree(stack);
			err = -EDESTADDRREQ;
			goto fail;
		}

		memcpy(p, dmac, ETH_ALEN);
		p += ETH_ALEN;
		memcpy(p, smac, ETH_ALEN);
		p += ETH_ALEN;
		for (i = stack->num_paths - 1; i >= 0; --i) {
			if (stack->path[i].type == DEV_PATH_VLAN) {
				put_unaligned(stack->path[i].encap.proto,
					      (__be16 *)p);
				p += 2;
				put_unaligned_be16(stack->path[i].encap.id, p);
				p += 2;
			}
		}
		if (have_pppoe) {
			put_unaligned_be16(ETH_P_PPP_SES, p);
			p += 2;
			fl->pppoe_off = (u16)(p - fl->l2_hdr);
			p[0] = 0x11;
			p[1] = 0x00;
			put_unaligned_be16(pppoe_sid, p + 2);
			put_unaligned_be16(0U, p + 4);
			put_unaligned_be16(l3_proto == htons(ETH_P_IP) ?
					   PPP_IP : PPP_IPV6, p + 6);
			p += 8;
		} else {
			put_unaligned(l3_proto, (__be16 *)p);
			p += 2;
		}
		fl->l2_hdr_len = (u16)(p - fl->l2_hdr);
		kfree(stack);
	}

	if (fl->l2_hdr_len > NNP_IPSEC_MAX_L2_HDR) {
		err = -EINVAL;
		goto fail;
	}
	err = nnp_ipsec_finish_egress_port(phys_dev, require_idm, fl);
	if (err < 0)
		goto fail;
	return 0;

fail:
	atomic64_inc(&ctx->flow_resolve_errs);
	WRITE_ONCE(ctx->last_resolve_err, err);
	return err;
}

static int nnp_ipsec_resolve_outer_egress(struct zte_nnp_ipsec_ctx *ctx,
					  struct xfrm_dst *xdst,
					  struct nnp_ipsec_sa *sa,
					  struct nnp_ipsec_flow *fl)
{
	struct dst_entry *outer_dst = xfrm_dst_child(&xdst->u.dst);

	if (!outer_dst || dst_xfrm(outer_dst)) {
		atomic64_inc(&ctx->flow_resolve_errs);
		WRITE_ONCE(ctx->last_resolve_err, -ELOOP);
		return -ELOOP;
	}
	return nnp_ipsec_resolve_dst_egress(ctx, outer_dst, sa->outer_family,
					    sa->daddr.v4, &sa->daddr.v6,
					    true, fl);
}

/* ---------------- nf_flow_table & xfrm_input callbacks ---------------- */

static void nnp_ipsec_flow_add_cb(struct nf_flowtable *ft,
				  struct flow_offload *flow)
{
	struct zte_nnp_ipsec_ctx *ctx;
	const struct flow_offload_tuple *t_out, *t_in;
	enum flow_offload_tuple_dir out_dir;
	struct dst_entry *dst;
	struct xfrm_dst *xdst;
	struct xfrm_state *x_out;
	struct nnp_ipsec_sa *sa_out;
	struct nnp_ipsec_flow *fl_out = NULL, *fl_in = NULL;
	u32 h_out, h_in;
	unsigned long flags;

	if (!READ_ONCE(xfrm_fastpath) || !flow)
		return;

	rcu_read_lock();
	ctx = rcu_dereference(g_nnp_ipsec_ctx);
	if (!ctx) {
		rcu_read_unlock();
		return;
	}

	if (flow->tuplehash[FLOW_OFFLOAD_DIR_ORIGINAL].tuple.xmit_type ==
	    FLOW_OFFLOAD_XMIT_XFRM) {
		out_dir = FLOW_OFFLOAD_DIR_ORIGINAL;
	} else if (flow->tuplehash[FLOW_OFFLOAD_DIR_REPLY].tuple.xmit_type ==
		   FLOW_OFFLOAD_XMIT_XFRM) {
		out_dir = FLOW_OFFLOAD_DIR_REPLY;
	} else {
		rcu_read_unlock();
		return;
	}

	t_out = &flow->tuplehash[out_dir].tuple;
	t_in = &flow->tuplehash[!out_dir].tuple;

	if ((t_out->l3proto != NFPROTO_IPV4 && t_out->l3proto != NFPROTO_IPV6) ||
	    (t_out->l4proto != IPPROTO_TCP && t_out->l4proto != IPPROTO_UDP)) {
		rcu_read_unlock();
		return;
	}

	dst = t_out->dst_cache;
	if (!dst || !dst_xfrm(dst)) {
		rcu_read_unlock();
		return;
	}
	xdst = (struct xfrm_dst *)dst;
	x_out = dst->xfrm;
	if (!x_out || !x_out->if_id) {
		rcu_read_unlock();
		return;
	}

	atomic64_inc(&ctx->flow_add_calls);
	sa_out = nnp_ipsec_get_or_create_sa(ctx, x_out, 0U, NULL);
	if (!sa_out) {
		rcu_read_unlock();
		return;
	}

	fl_out = kzalloc(sizeof(*fl_out), GFP_ATOMIC);
	if (!fl_out) {
		nnp_ipsec_sa_put(sa_out);
		rcu_read_unlock();
		return;
	}
	refcount_set(&fl_out->refcnt, 1);
	fl_out->nf_flow = flow;
	fl_out->is_out = 1U;
	fl_out->sa = sa_out;
	fl_out->key.family = t_out->l3proto;
	fl_out->key.l4proto = t_out->l4proto;
	fl_out->key.if_id = 0U;
	fl_out->key.sport = t_out->src_port;
	fl_out->key.dport = t_out->dst_port;
	if (t_out->l3proto == NFPROTO_IPV4) {
		fl_out->key.ip.v4.saddr = t_out->src_v4.s_addr;
		fl_out->key.ip.v4.daddr = t_out->dst_v4.s_addr;
		if (t_out->src_v4.s_addr != t_in->dst_v4.s_addr ||
		    t_out->src_port != t_in->dst_port) {
			fl_out->nat_src = 1U;
			fl_out->nat_saddr.v4 = t_in->dst_v4.s_addr;
			fl_out->nat_sport = t_in->dst_port;
		}
		if (t_out->dst_v4.s_addr != t_in->src_v4.s_addr ||
		    t_out->dst_port != t_in->src_port) {
			fl_out->nat_dst = 1U;
			fl_out->nat_daddr.v4 = t_in->src_v4.s_addr;
			fl_out->nat_dport = t_in->src_port;
		}
	} else {
		fl_out->key.ip.v6.saddr = t_out->src_v6;
		fl_out->key.ip.v6.daddr = t_out->dst_v6;
		if (!ipv6_addr_equal(&t_out->src_v6, &t_in->dst_v6) ||
		    t_out->src_port != t_in->dst_port) {
			fl_out->nat_src = 1U;
			fl_out->nat_saddr.v6 = t_in->dst_v6;
			fl_out->nat_sport = t_in->dst_port;
		}
		if (!ipv6_addr_equal(&t_out->dst_v6, &t_in->src_v6) ||
		    t_out->dst_port != t_in->src_port) {
			fl_out->nat_dst = 1U;
			fl_out->nat_daddr.v6 = t_in->src_v6;
			fl_out->nat_dport = t_in->src_port;
		}
	}
	fl_out->inner_mtu = (u16)dst_mtu(dst);
	if (fl_out->inner_mtu < 576U || fl_out->inner_mtu > 1500U)
		fl_out->inner_mtu = 1400U;

	if (nnp_ipsec_resolve_outer_egress(ctx, xdst, sa_out, fl_out) < 0) {
		nnp_ipsec_flow_put(fl_out);
		rcu_read_unlock();
		return;
	}

	/* Build inbound flow (WAN ESP decrypted -> LAN) for DIRECT or NEIGH */
	if ((t_in->xmit_type == FLOW_OFFLOAD_XMIT_DIRECT &&
	     !is_zero_ether_addr(t_in->out.h_dest)) ||
	    (t_in->xmit_type == FLOW_OFFLOAD_XMIT_NEIGH && t_in->dst_cache)) {
		fl_in = kzalloc(sizeof(*fl_in), GFP_ATOMIC);
		if (fl_in) {
			__be16 in_proto = (t_in->l3proto == NFPROTO_IPV4) ?
					  htons(ETH_P_IP) : htons(ETH_P_IPV6);
			int l2_err = -ENOENT;

			refcount_set(&fl_in->refcnt, 1);
			fl_in->nf_flow = flow;
			fl_in->is_out = 0U;
			fl_in->key.family = t_in->l3proto;
			fl_in->key.l4proto = t_in->l4proto;
			fl_in->key.if_id = x_out->if_id;
			fl_in->key.sport = t_in->src_port;
			fl_in->key.dport = t_in->dst_port;
			if (t_in->l3proto == NFPROTO_IPV4) {
				fl_in->key.ip.v4.saddr = t_in->src_v4.s_addr;
				fl_in->key.ip.v4.daddr = t_in->dst_v4.s_addr;
				if (t_in->dst_v4.s_addr != t_out->src_v4.s_addr ||
				    t_in->dst_port != t_out->src_port) {
					fl_in->nat_dst = 1U;
					fl_in->nat_daddr.v4 = t_out->src_v4.s_addr;
					fl_in->nat_dport = t_out->src_port;
				}
				if (t_in->src_v4.s_addr != t_out->dst_v4.s_addr ||
				    t_in->src_port != t_out->dst_port) {
					fl_in->nat_src = 1U;
					fl_in->nat_saddr.v4 = t_out->dst_v4.s_addr;
					fl_in->nat_sport = t_out->dst_port;
				}
			} else {
				fl_in->key.ip.v6.saddr = t_in->src_v6;
				fl_in->key.ip.v6.daddr = t_in->dst_v6;
				if (!ipv6_addr_equal(&t_in->dst_v6, &t_out->src_v6) ||
				    t_in->dst_port != t_out->src_port) {
					fl_in->nat_dst = 1U;
					fl_in->nat_daddr.v6 = t_out->src_v6;
					fl_in->nat_dport = t_out->src_port;
				}
				if (!ipv6_addr_equal(&t_in->src_v6, &t_out->dst_v6) ||
				    t_in->src_port != t_out->dst_port) {
					fl_in->nat_src = 1U;
					fl_in->nat_saddr.v6 = t_out->dst_v6;
					fl_in->nat_sport = t_out->dst_port;
				}
			}

			if (t_in->xmit_type == FLOW_OFFLOAD_XMIT_DIRECT) {
				struct net_device *lan_dev =
					dev_get_by_index_rcu(read_pnet(&ft->net),
							     t_in->out.ifidx);

				if (lan_dev)
					l2_err = nnp_ipsec_build_direct_l2(
						lan_dev, t_in->out.h_dest,
						t_in->out.h_source, in_proto,
						t_in, fl_in);
			} else {
				u8 af = (t_in->l3proto == NFPROTO_IPV4) ?
					AF_INET : AF_INET6;
				__be32 d4 = fl_in->nat_dst ?
					    fl_in->nat_daddr.v4 :
					    t_in->dst_v4.s_addr;
				const struct in6_addr *d6 = fl_in->nat_dst ?
					&fl_in->nat_daddr.v6 : &t_in->dst_v6;

				l2_err = nnp_ipsec_resolve_dst_egress(
					ctx, t_in->dst_cache, af, d4, d6,
					false, fl_in);
			}
			if (l2_err < 0) {
				atomic64_inc(&ctx->flow_in_errs);
				WRITE_ONCE(ctx->last_in_err, l2_err);
				nnp_ipsec_flow_put(fl_in);
				fl_in = NULL;
			}
		}
	}

	h_out = nnp_ipsec_flow_hash(&fl_out->key);
	h_in = fl_in ? nnp_ipsec_flow_hash(&fl_in->key) : 0U;

	spin_lock_irqsave(&ctx->tbl_lock, flags);
	hash_add_rcu(ctx->flow_out_ht, &fl_out->hnode, h_out);
	ctx->flow_out_cnt++;
	if (fl_in) {
		hash_add_rcu(ctx->flow_in_ht, &fl_in->hnode, h_in);
		ctx->flow_in_cnt++;
	}
	spin_unlock_irqrestore(&ctx->tbl_lock, flags);
	nnp_ipsec_schedule_key_sync(ctx);
	rcu_read_unlock();
}

static void nnp_ipsec_flow_del_cb(struct flow_offload *flow)
{
	struct zte_nnp_ipsec_ctx *ctx;
	struct nnp_ipsec_flow *fl;
	struct hlist_node *tmp;
	unsigned long flags;
	int bkt;

	if (!flow)
		return;
	rcu_read_lock();
	ctx = rcu_dereference(g_nnp_ipsec_ctx);
	if (!ctx || (!READ_ONCE(ctx->flow_out_cnt) &&
		     !READ_ONCE(ctx->flow_in_cnt))) {
		rcu_read_unlock();
		return;
	}

	spin_lock_irqsave(&ctx->tbl_lock, flags);
	hash_for_each_safe(ctx->flow_out_ht, bkt, tmp, fl, hnode) {
		if (READ_ONCE(fl->nf_flow) == flow) {
			WRITE_ONCE(fl->nf_flow, NULL);
			hash_del_rcu(&fl->hnode);
			ctx->flow_out_cnt--;
			nnp_ipsec_flow_put(fl);
		}
	}
	hash_for_each_safe(ctx->flow_in_ht, bkt, tmp, fl, hnode) {
		if (READ_ONCE(fl->nf_flow) == flow) {
			WRITE_ONCE(fl->nf_flow, NULL);
			hash_del_rcu(&fl->hnode);
			ctx->flow_in_cnt--;
			nnp_ipsec_flow_put(fl);
		}
	}
	spin_unlock_irqrestore(&ctx->tbl_lock, flags);
	nnp_ipsec_schedule_key_sync(ctx);
	rcu_read_unlock();
}

static const struct nf_flow_xfrm_ops nnp_ipsec_nf_ops = {
	.flow_add = nnp_ipsec_flow_add_cb,
	.flow_del = nnp_ipsec_flow_del_cb,
};

static void nnp_ipsec_observe_in_sa_cb(struct xfrm_state *x,
				       struct net_device *xfrm_dev)
{
	struct zte_nnp_ipsec_ctx *ctx;
	struct nnp_ipsec_sa *sa;

	if (!READ_ONCE(xfrm_fastpath) || !x || !xfrm_dev)
		return;
	rcu_read_lock();
	ctx = rcu_dereference(g_nnp_ipsec_ctx);
	if (ctx) {
		sa = nnp_ipsec_get_or_create_sa(ctx, x, 1U, xfrm_dev);
		if (sa)
			nnp_ipsec_sa_put(sa);
	}
	rcu_read_unlock();
}

/* ---------------- NNP IDM RX Hook (Zero-sk_buff Borrow) ---------------- */

static void nnp_ipsec_flush_pcpu(struct zte_nnp_ipsec_ctx *ctx,
				 struct nnp_ipsec_pcpu_rx *pcpu)
{
	u16 drop_idxs[NNP_IPSEC_PCPU_BATCH];
	u32 cnt = pcpu->count, take, i, n_drop = 0U;
	unsigned long flags;

	if (!cnt)
		return;

	spin_lock_irqsave(&ctx->rx_lock, flags);
	take = min_t(u32, cnt, NNP_IPSEC_RX_RING_SZ - ctx->rx_count);
	for (i = 0U; i < take; ++i) {
		ctx->rx_ring[ctx->rx_tail] = pcpu->items[i];
		ctx->rx_tail = (ctx->rx_tail + 1U) & (NNP_IPSEC_RX_RING_SZ - 1U);
	}
	ctx->rx_count += take;
	spin_unlock_irqrestore(&ctx->rx_lock, flags);

	if (unlikely(take < cnt)) {
		for (i = take; i < cnt; ++i) {
			nnp_ipsec_flow_put(pcpu->items[i].flow);
			nnp_ipsec_sa_put(pcpu->items[i].sa);
			drop_idxs[n_drop++] = pcpu->items[i].rx_idx;
		}
		pcpu->rx_ring_drops += n_drop;
		nnp_xfrm_rx_repost_batch(drop_idxs, n_drop);
	}
	pcpu->count = 0U;
}

static inline void nnp_ipsec_stage_rx(struct zte_nnp_ipsec_ctx *ctx,
				      struct nnp_ipsec_pcpu_rx *pcpu,
				      const struct nnp_ipsec_rx_item *item)
{
	pcpu->items[pcpu->count++] = *item;
	if (unlikely(pcpu->count >= NNP_IPSEC_PCPU_BATCH))
		nnp_ipsec_flush_pcpu(ctx, pcpu);
}

static bool nnp_ipsec_rx_hook(u16 rx_idx, void *alloc_virt,
			      dma_addr_t alloc_dma, u16 data_off,
			      u16 len, struct net_device *rx_dev,
			      u8 src_hw_port, u32 w1, u32 m3, void *cb_ctx)
{
	struct zte_nnp_ipsec_ctx *ctx = cb_ctx;
	struct nnp_ipsec_pcpu_rx *pcpu;
	const u8 *pkt = (const u8 *)alloc_virt + data_off;
	u16 l3_off = ETH_HLEN, eth_proto;

	if (!ctx || !READ_ONCE(xfrm_fastpath) || len < ETH_HLEN + 20U)
		return false;
	pcpu = this_cpu_ptr(ctx->pcpu_rx);
	pcpu->rx_hook_calls++;

	eth_proto = get_unaligned_be16(pkt + 12);
	/* Peel ZX201 4B companion tag (0x0703) if present */
	if (eth_proto == NNP_IPSEC_ZX201_TPID) {
		if (len < l3_off + 4U + 20U)
			return false;
		eth_proto = get_unaligned_be16(pkt + l3_off + 2U);
		l3_off += 4U;
	}
	/* Peel up to 2 VLAN tags */
	if (eth_proto == ETH_P_8021Q || eth_proto == ETH_P_8021AD) {
		if (len < l3_off + 4U + 20U)
			return false;
		eth_proto = get_unaligned_be16(pkt + l3_off + 2U);
		l3_off += 4U;
		if (eth_proto == ETH_P_8021Q) {
			if (len < l3_off + 4U + 20U)
				return false;
			eth_proto = get_unaligned_be16(pkt + l3_off + 2U);
			l3_off += 4U;
		}
	}
	/* Peel PPPoE session header */
	if (eth_proto == ETH_P_PPP_SES) {
		u16 ppp_proto;

		if (len < l3_off + 8U + 20U)
			return false;
		ppp_proto = get_unaligned_be16(pkt + l3_off + 6U);
		if (ppp_proto == PPP_IP)
			eth_proto = ETH_P_IP;
		else if (ppp_proto == PPP_IPV6)
			eth_proto = ETH_P_IPV6;
		else
			return false;
		l3_off += 8U;
	}

	if (eth_proto != ETH_P_IP && eth_proto != ETH_P_IPV6)
		return false;

	/* ---- Fast Path 1: Inbound WAN ESP / IPv4 NAT-T UDP-4500 ---- */
	if (READ_ONCE(ctx->sa_in_cnt) > 0U) {
		u8 ip_hlen = 0U, natt_len = 0U;
		struct nnp_ipsec_sa_key skey = {};
		struct nnp_ipsec_sa *sa;
		bool is_esp = false;

		if (eth_proto == ETH_P_IP) {
			const struct iphdr *iph =
				(const struct iphdr *)(pkt + l3_off);

			if (iph->version != 4 || iph->ihl < 5)
				return false;
			ip_hlen = (u8)(iph->ihl * 4U);
			if (len < l3_off + ip_hlen + 16U)
				return false;
			if (iph->frag_off & htons(IP_MF | IP_OFFSET))
				return false;
			if (iph->protocol == IPPROTO_ESP) {
				is_esp = true;
			} else if (iph->protocol == IPPROTO_UDP &&
				   len >= l3_off + ip_hlen + 8U + 16U) {
				const struct udphdr *uh =
					(const struct udphdr *)(pkt + l3_off + ip_hlen);

				if ((uh->dest == htons(4500) ||
				     uh->source == htons(4500)) &&
				    get_unaligned_be32(pkt + l3_off + ip_hlen + 8U) != 0U) {
					natt_len = 8U;
					is_esp = true;
				}
			}
			if (is_esp) {
				skey.family = AF_INET;
				skey.daddr.v4 = iph->daddr;
			}
		} else {
			const struct ipv6hdr *ip6h =
				(const struct ipv6hdr *)(pkt + l3_off);

			if (len < l3_off + 40U + 16U || ip6h->version != 6)
				return false;
			ip_hlen = 40U;
			if (ip6h->nexthdr == IPPROTO_ESP) {
				is_esp = true;
				skey.family = AF_INET6;
				skey.daddr.v6 = ip6h->daddr;
			}
		}

		if (is_esp) {
			u16 esp_rel = l3_off + ip_hlen + natt_len;
			struct nnp_ipsec_sa *matched = NULL;
			struct nnp_ipsec_sa *fast_sa;

			pcpu->rx_esp_seen++;
			skey.spi = *(__be32 *)(pkt + esp_rel);
			fast_sa = rcu_dereference(ctx->fast_sa_in);
			if (likely(fast_sa &&
				   nnp_ipsec_sa_key_eq(&fast_sa->key, &skey) &&
				   READ_ONCE(fast_sa->x->km.state) == XFRM_STATE_VALID &&
				   refcount_inc_not_zero(&fast_sa->refcnt))) {
				matched = fast_sa;
			} else {
				u32 h = nnp_ipsec_sa_hash(&skey);

				hash_for_each_possible_rcu(ctx->sa_in_ht, sa, hnode, h) {
					if (nnp_ipsec_sa_key_eq(&sa->key, &skey) &&
					    READ_ONCE(sa->x->km.state) == XFRM_STATE_VALID &&
					    refcount_inc_not_zero(&sa->refcnt)) {
						matched = sa;
						break;
					}
				}
			}
			if (likely(matched)) {
				struct nnp_ipsec_rx_item item = {
					.rx_idx = rx_idx,
					.data_off = data_off,
					.len = len,
					.l3_off = l3_off,
					.esp_off = (u16)(data_off + esp_rel),
					.dir = 1U,
					.outer_family = skey.family,
					.outer_ip_hlen = ip_hlen,
					.natt_len = natt_len,
					.alloc_virt = alloc_virt,
					.alloc_dma = alloc_dma,
					.sa = matched,
				};

				nnp_ipsec_stage_rx(ctx, pcpu, &item);
				pcpu->rx_dec_pkts++;
				return true;
			}
		}
	}

	/* ---- Fast Path 2: Outbound LAN -> XFRM plaintext ---- */
	if (READ_ONCE(ctx->flow_out_cnt) > 0U) {
		struct nnp_ipsec_flow_key fkey = {};
		struct nnp_ipsec_flow *fl;
		u16 l4_off, ip_len;
		u32 h;

		if (eth_proto == ETH_P_IP) {
			const struct iphdr *iph =
				(const struct iphdr *)(pkt + l3_off);

			if (len < l3_off + 20U || iph->version != 4 ||
			    iph->ihl != 5 || iph->ttl <= 1 ||
			    (iph->frag_off & htons(IP_MF | IP_OFFSET)))
				return false;
			if (iph->protocol != IPPROTO_TCP &&
			    iph->protocol != IPPROTO_UDP)
				return false;
			l4_off = l3_off + 20U;
			if (len < l4_off + 8U)
				return false;
			ip_len = ntohs(iph->tot_len);
			if (ip_len < 20U || ip_len > len - l3_off)
				return false;
			fkey.family = NFPROTO_IPV4;
			fkey.l4proto = iph->protocol;
			fkey.ip.v4.saddr = iph->saddr;
			fkey.ip.v4.daddr = iph->daddr;
		} else {
			const struct ipv6hdr *ip6h =
				(const struct ipv6hdr *)(pkt + l3_off);

			if (len < l3_off + 48U || ip6h->version != 6 ||
			    ip6h->hop_limit <= 1)
				return false;
			if (ip6h->nexthdr != IPPROTO_TCP &&
			    ip6h->nexthdr != IPPROTO_UDP)
				return false;
			l4_off = l3_off + 40U;
			ip_len = 40U + ntohs(ip6h->payload_len);
			if (ip_len > len - l3_off)
				return false;
			fkey.family = NFPROTO_IPV6;
			fkey.l4proto = ip6h->nexthdr;
			fkey.ip.v6.saddr = ip6h->saddr;
			fkey.ip.v6.daddr = ip6h->daddr;
		}
		fkey.sport = *(__be16 *)(pkt + l4_off);
		fkey.dport = *(__be16 *)(pkt + l4_off + 2U);
		h = nnp_ipsec_flow_hash(&fkey);

		hash_for_each_possible_rcu(ctx->flow_out_ht, fl, hnode, h) {
			if (nnp_ipsec_flow_key_eq(&fl->key, &fkey) &&
			    fl->sa &&
			    READ_ONCE(fl->sa->x->km.state) == XFRM_STATE_VALID) {
				if (ip_len > fl->inner_mtu)
					return false;
				if (fkey.l4proto == IPPROTO_TCP &&
				    len >= l4_off + 20U &&
				    (pkt[l4_off + 13U] & 0x05U))
					return false;
				if (!refcount_inc_not_zero(&fl->refcnt))
					return false;
				{
					struct nnp_ipsec_rx_item item = {
						.rx_idx = rx_idx,
						.data_off = data_off,
						.len = (u16)(l3_off + ip_len),
						.l3_off = l3_off,
						.dir = 0U,
						.alloc_virt = alloc_virt,
						.alloc_dma = alloc_dma,
						.flow = fl,
					};

					nnp_ipsec_stage_rx(ctx, pcpu, &item);
					pcpu->rx_enc_pkts++;
					return true;
				}
			}
		}
	}

	return false;
}

static void nnp_ipsec_kick_cb(void *cb_ctx)
{
	struct zte_nnp_ipsec_ctx *ctx = cb_ctx;
	struct nnp_ipsec_pcpu_rx *pcpu;

	if (unlikely(!ctx))
		return;
	pcpu = this_cpu_ptr(ctx->pcpu_rx);
	if (pcpu->count > 0U)
		nnp_ipsec_flush_pcpu(ctx, pcpu);
	if (READ_ONCE(ctx->rx_count) > 0U &&
	    !atomic_read(&ctx->need_wake)) {
		atomic_set(&ctx->need_wake, 1);
		wake_up_interruptible(&ctx->wq);
	}
}

/* ---------------- Inner NAT & TTL rewrite helpers ---------------- */

static inline void nnp_ipsec_l4_csum_replace4(__sum16 *sum, __be32 from,
					      __be32 to, bool is_udp)
{
	csum_replace4(sum, from, to);
	if (is_udp && !*sum)
		*sum = CSUM_MANGLED_0;
}

static inline void nnp_ipsec_l4_csum_replace2(__sum16 *sum, __be16 from,
					      __be16 to, bool is_udp)
{
	csum_replace2(sum, from, to);
	if (is_udp && !*sum)
		*sum = CSUM_MANGLED_0;
}

static inline void nnp_ipsec_apply_nat_v4(u8 *ip_ptr, u16 ip_len,
					  const struct nnp_ipsec_flow *fl)
{
	struct iphdr *iph = (struct iphdr *)ip_ptr;
	u8 ihl = (u8)(iph->ihl * 4U);
	u8 *l4 = ip_ptr + ihl;
	__sum16 *l4_csum = NULL;
	bool is_udp = iph->protocol == IPPROTO_UDP;

	if (iph->protocol == IPPROTO_TCP && ip_len >= ihl + 20U)
		l4_csum = &((struct tcphdr *)l4)->check;
	else if (is_udp && ip_len >= ihl + 8U &&
		 ((struct udphdr *)l4)->check != 0)
		l4_csum = &((struct udphdr *)l4)->check;

	if (fl->nat_src) {
		__be32 old_ip = iph->saddr;
		__be16 old_p = *(__be16 *)l4;

		if (old_ip != fl->nat_saddr.v4) {
			iph->saddr = fl->nat_saddr.v4;
			csum_replace4(&iph->check, old_ip, fl->nat_saddr.v4);
			if (l4_csum)
				nnp_ipsec_l4_csum_replace4(
					l4_csum, old_ip, fl->nat_saddr.v4,
					is_udp);
		}
		if (old_p != fl->nat_sport) {
			*(__be16 *)l4 = fl->nat_sport;
			if (l4_csum)
				nnp_ipsec_l4_csum_replace2(
					l4_csum, old_p, fl->nat_sport, is_udp);
		}
	}
	if (fl->nat_dst) {
		__be32 old_ip = iph->daddr;
		__be16 old_p = *(__be16 *)(l4 + 2U);

		if (old_ip != fl->nat_daddr.v4) {
			iph->daddr = fl->nat_daddr.v4;
			csum_replace4(&iph->check, old_ip, fl->nat_daddr.v4);
			if (l4_csum)
				nnp_ipsec_l4_csum_replace4(
					l4_csum, old_ip, fl->nat_daddr.v4,
					is_udp);
		}
		if (old_p != fl->nat_dport) {
			*(__be16 *)(l4 + 2U) = fl->nat_dport;
			if (l4_csum)
				nnp_ipsec_l4_csum_replace2(
					l4_csum, old_p, fl->nat_dport, is_udp);
		}
	}
	ip_decrease_ttl(iph);
}

static inline void nnp_ipsec_apply_nat_v6(u8 *ip_ptr, u16 ip_len,
					  const struct nnp_ipsec_flow *fl)
{
	struct ipv6hdr *ip6h = (struct ipv6hdr *)ip_ptr;
	u8 *l4 = ip_ptr + 40U;
	__sum16 *l4_csum = NULL;
	bool is_udp = ip6h->nexthdr == IPPROTO_UDP;
	int w;

	if (ip6h->nexthdr == IPPROTO_TCP && ip_len >= 60U)
		l4_csum = &((struct tcphdr *)l4)->check;
	else if (is_udp && ip_len >= 48U &&
		 ((struct udphdr *)l4)->check != 0)
		l4_csum = &((struct udphdr *)l4)->check;

	if (fl->nat_src) {
		__be16 old_p = *(__be16 *)l4;

		if (!ipv6_addr_equal(&ip6h->saddr, &fl->nat_saddr.v6)) {
			if (l4_csum) {
				for (w = 0; w < 4; ++w)
					csum_replace4(
						l4_csum,
						ip6h->saddr.s6_addr32[w],
						fl->nat_saddr.v6.s6_addr32[w]);
				if (is_udp && !*l4_csum)
					*l4_csum = CSUM_MANGLED_0;
			}
			ip6h->saddr = fl->nat_saddr.v6;
		}
		if (old_p != fl->nat_sport) {
			*(__be16 *)l4 = fl->nat_sport;
			if (l4_csum)
				nnp_ipsec_l4_csum_replace2(
					l4_csum, old_p, fl->nat_sport, is_udp);
		}
	}
	if (fl->nat_dst) {
		__be16 old_p = *(__be16 *)(l4 + 2U);

		if (!ipv6_addr_equal(&ip6h->daddr, &fl->nat_daddr.v6)) {
			if (l4_csum) {
				for (w = 0; w < 4; ++w)
					csum_replace4(
						l4_csum,
						ip6h->daddr.s6_addr32[w],
						fl->nat_daddr.v6.s6_addr32[w]);
				if (is_udp && !*l4_csum)
					*l4_csum = CSUM_MANGLED_0;
			}
			ip6h->daddr = fl->nat_daddr.v6;
		}
		if (old_p != fl->nat_dport) {
			*(__be16 *)(l4 + 2U) = fl->nat_dport;
			if (l4_csum)
				nnp_ipsec_l4_csum_replace2(
					l4_csum, old_p, fl->nat_dport, is_udp);
		}
	}
	ip6h->hop_limit--;
}

/* ---------------- RFC 4303 Anti-Replay & Outbound Seq ---------------- */

static bool nnp_ipsec_replay_check_and_advance_locked(struct xfrm_state *x,
						      u32 seq, u16 inner_len)
{
	bool ok = true;
	if (unlikely(x->km.state != XFRM_STATE_VALID)) {
		ok = false;
		goto out;
	}
	if (x->replay_esn) {
		struct xfrm_replay_state_esn *r = x->replay_esn;

		if (r->replay_window) {
			u32 diff;

			if (unlikely(seq == 0U)) {
				ok = false;
				goto out;
			}
			if (seq > r->seq) {
				diff = seq - r->seq;
				if (diff >= r->replay_window) {
					memset(r->bmp, 0, r->bmp_len * sizeof(u32));
					r->bmp[0] = 1U;
				} else {
					u32 i;

					for (i = 0U; i < diff; ++i) {
						u32 nr = (r->seq + 1U + i) %
							 r->replay_window;
						r->bmp[nr >> 5] &= ~(1U << (nr & 31U));
					}
					{
						u32 nr = seq % r->replay_window;

						r->bmp[nr >> 5] |= 1U << (nr & 31U);
					}
				}
				r->seq = seq;
			} else {
				u32 nr;

				diff = r->seq - seq;
				if (diff >= r->replay_window) {
					ok = false;
					goto out;
				}
				nr = seq % r->replay_window;
				if (r->bmp[nr >> 5] & (1U << (nr & 31U))) {
					ok = false;
					goto out;
				}
				r->bmp[nr >> 5] |= 1U << (nr & 31U);
			}
		}
	} else if (x->props.replay_window) {
		u32 diff;

		if (unlikely(seq == 0U)) {
			ok = false;
			goto out;
		}
		if (seq > x->replay.seq) {
			diff = seq - x->replay.seq;
			if (diff < x->props.replay_window)
				x->replay.bitmap = (x->replay.bitmap << diff) | 1U;
			else
				x->replay.bitmap = 1U;
			x->replay.seq = seq;
		} else {
			diff = x->replay.seq - seq;
			if (diff >= x->props.replay_window ||
			    (x->replay.bitmap & (1U << diff))) {
				ok = false;
				goto out;
			}
			x->replay.bitmap |= 1U << diff;
		}
	}
	x->curlft.packets++;
	x->curlft.bytes += inner_len;
out:
	return ok;
}

static bool nnp_ipsec_alloc_out_seq_locked(struct xfrm_state *x, u16 inner_len,
					   u32 *seq_lo_out, u32 *seq_hi_out)
{
	bool ok = true;
	if (unlikely(x->km.state != XFRM_STATE_VALID)) {
		ok = false;
		goto out;
	}
	if (x->replay_esn) {
		if (unlikely(x->replay_esn->oseq >= 0xfffffff0U)) {
			ok = false;
			goto out;
		}
		*seq_lo_out = ++x->replay_esn->oseq;
		*seq_hi_out = x->replay_esn->oseq_hi;
	} else {
		if (unlikely(x->replay.oseq >= 0xfffffff0U)) {
			ok = false;
			goto out;
		}
		*seq_lo_out = ++x->replay.oseq;
		*seq_hi_out = 0U;
	}
	x->curlft.packets++;
	x->curlft.bytes += inner_len;
out:
	return ok;
}

/* ---------------- Worker Kthread Core Pipeline ---------------- */

static inline int nnp_ipsec_alloc_inf(struct zte_nnp_ipsec_ctx *ctx)
{
	u16 idx;

	if (!ctx->inf_free_count)
		return -EBUSY;
	idx = ctx->inf_free_ring[ctx->inf_free_head];
	ctx->inf_free_head = (ctx->inf_free_head + 1U) &
			     (NNP_IPSEC_INFLIGHT_SZ - 1U);
	ctx->inf_free_count--;
	ctx->inf_active++;
	return (int)idx;
}

static inline void nnp_ipsec_free_inf(struct zte_nnp_ipsec_ctx *ctx, u16 idx)
{
	ctx->inflight[idx].active = false;
	ctx->inf_free_ring[ctx->inf_free_tail] = idx;
	ctx->inf_free_tail = (ctx->inf_free_tail + 1U) &
			     (NNP_IPSEC_INFLIGHT_SZ - 1U);
	ctx->inf_free_count++;
	ctx->inf_active--;
}

static void nnp_ipsec_deliver_dec_slowpath(struct zte_nnp_ipsec_ctx *ctx,
					   struct nnp_ipsec_inflight *inf,
					   const u8 *inner_ptr, u16 inner_len,
					   __be16 inner_proto)
{
	struct net_device *xfrm_dev = inf->sa->xfrm_dev;
	struct sec_path *sp;
	struct sk_buff *skb;

	if (!xfrm_dev || !netif_running(xfrm_dev))
		return;
	skb = netdev_alloc_skb_ip_align(xfrm_dev, inner_len);
	if (!skb)
		return;
	skb_put_data(skb, inner_ptr, inner_len);
	skb_reset_mac_header(skb);
	skb_reset_network_header(skb);
	skb_reset_transport_header(skb);
	skb->dev = xfrm_dev;
	skb->protocol = inner_proto;
	skb->pkt_type = PACKET_HOST;
	skb->ip_summed = CHECKSUM_NONE;

	sp = secpath_set(skb);
	if (unlikely(!sp)) {
		kfree_skb(skb);
		return;
	}
	xfrm_state_hold(inf->sa->x);
	sp->xvec[sp->len++] = inf->sa->x;
	sp->olen = 0;

	dev_sw_netstats_rx_add(xfrm_dev, inner_len);
	atomic64_inc(&ctx->dec_slowpath_pkts);

	local_bh_disable();
	netif_receive_skb(skb);
	local_bh_enable();
}

static inline void nnp_ipsec_sync_sec_for_dev(struct device *sec_dev,
					      dma_addr_t dma, u32 len,
					      bool is_dec, u32 head_len,
					      dma_addr_t tail_dma, u32 tail_len)
{
	if (!READ_ONCE(xfrm_partial_sync) || len <= head_len + tail_len) {
		dma_sync_single_for_device(sec_dev, dma, len,
					   DMA_BIDIRECTIONAL);
		return;
	}
	if (is_dec)
		return;
	dma_sync_single_for_device(sec_dev, dma, head_len, DMA_BIDIRECTIONAL);
	dma_sync_single_for_device(sec_dev, tail_dma, tail_len,
				   DMA_BIDIRECTIONAL);
}

static inline void nnp_ipsec_sync_sec_for_cpu(struct device *sec_dev,
					      const struct nnp_ipsec_inflight *inf,
					      bool *out_partial)
{
	u32 head_len, tail_pos, tail_off, tail_len;

	*out_partial = false;
	if (!READ_ONCE(xfrm_partial_sync)) {
		dma_sync_single_for_cpu(sec_dev, inf->sec_dma,
					inf->sec_dma_len, DMA_BIDIRECTIONAL);
		return;
	}
	if (!inf->dir)
		return;
	head_len = (inf->sa->alg == ZX_SEC_XFRM_ALG_RFC4106_GCM) ? 128U : 192U;
	if (inf->sec_dma_len <= head_len + 128U || inf->frame_len < 2U) {
		dma_sync_single_for_cpu(sec_dev, inf->sec_dma,
					inf->sec_dma_len, DMA_FROM_DEVICE);
		return;
	}
	dma_sync_single_for_cpu(sec_dev, inf->sec_dma, head_len,
				DMA_FROM_DEVICE);
	tail_pos = (u32)inf->frame_off + (u32)inf->frame_len - 2U;
	tail_off = tail_pos & ~63U;
	tail_len = ((tail_pos & 63U) == 63U) ? 128U : 64U;
	dma_sync_single_for_cpu(sec_dev, inf->alloc_dma + tail_off, tail_len,
				DMA_FROM_DEVICE);
	*out_partial = true;
}

static void nnp_ipsec_prepare_and_submit(struct zte_nnp_ipsec_ctx *ctx,
					 struct device *sec_dev)
{
	struct xfrm_state *locked_x = NULL;
	u32 n_rx = 0U, n_ops = 0U, n_repost = 0U, submitted = 0U, i;
	unsigned long flags;

	if (!READ_ONCE(ctx->rx_count) || !ctx->inf_free_count)
		return;

	spin_lock_irqsave(&ctx->rx_lock, flags);
	while (n_rx < NNP_IPSEC_BATCH_MAX && n_rx < ctx->inf_free_count &&
	       ctx->rx_count > 0U) {
		ctx->w_rx_batch[n_rx++] = ctx->rx_ring[ctx->rx_head];
		ctx->rx_head = (ctx->rx_head + 1U) & (NNP_IPSEC_RX_RING_SZ - 1U);
		ctx->rx_count--;
	}
	spin_unlock_irqrestore(&ctx->rx_lock, flags);

	for (i = 0U; i < n_rx; ++i) {
		struct nnp_ipsec_rx_item *it = &ctx->w_rx_batch[i];
		u8 *base_va = it->alloc_virt;
		int inf_idx;
		struct nnp_ipsec_inflight *inf;
		struct zx_sec_xfrm_op *op;

		if (it->dir == 0U) {
			/* ---- Outbound: NAT + TTL + ESP framing + outer L2/IP ---- */
			struct nnp_ipsec_flow *fl = it->flow;
			struct nnp_ipsec_sa *sa = fl->sa;
			u8 *inner_ip = base_va + it->data_off + it->l3_off;
			u16 inner_len = it->len - it->l3_off;
			u8 inner_proto = (fl->key.family == NFPROTO_IPV4) ?
					 IPPROTO_IPIP : IPPROTO_IPV6;
			u16 pad_len, plain_len, esp_len;
			u16 outer_ip_len = (sa->outer_family == AF_INET) ? 20U : 40U;
			u16 natt_len = sa->natt_udp ? 8U : 0U;
			u16 esp_hdr_len = 8U + sa->iv_len;
			u16 total_head = fl->l2_hdr_len + outer_ip_len +
					 natt_len + esp_hdr_len;
			u8 *esp_hdr, *outer_l3, *outer_l2, *crypto_start, *crypto_end;
			u32 dma_off, dma_end_off, seq_lo = 0U, seq_hi = 0U;
			u16 min_len, frame_len, j;

			if ((u32)(inner_ip - base_va) < total_head)
				goto drop_out;

			if (locked_x != sa->x) {
				if (locked_x)
					spin_unlock_bh(&locked_x->lock);
				locked_x = sa->x;
				spin_lock_bh(&locked_x->lock);
			}
			if (!nnp_ipsec_alloc_out_seq_locked(sa->x, inner_len,
							    &seq_lo, &seq_hi))
				goto drop_out;

			if (fl->key.family == NFPROTO_IPV4)
				nnp_ipsec_apply_nat_v4(inner_ip, inner_len, fl);
			else
				nnp_ipsec_apply_nat_v6(inner_ip, inner_len, fl);

			plain_len = (u16)ALIGN(inner_len + 2U, sa->blksize);
			pad_len = plain_len - inner_len - 2U;
			if ((u32)((inner_ip - base_va) + plain_len +
				  sa->icv_len + 64U) >
			    NNP_XFRM_RX_HEADROOM + NNP_XFRM_RX_BUF_BYTES)
				goto drop_out;

			u32 enc_tail_off =
				(u32)((inner_ip - base_va) + inner_len) & ~63U;
			u32 enc_tail_len =
				ALIGN((u32)((inner_ip - base_va) + plain_len), 64U) -
				enc_tail_off;

			if (READ_ONCE(xfrm_partial_sync))
				dma_sync_single_for_cpu(sec_dev,
							it->alloc_dma + enc_tail_off,
							enc_tail_len, DMA_FROM_DEVICE);
			for (j = 0U; j < pad_len; ++j)
				inner_ip[inner_len + j] = (u8)(j + 1U);
			inner_ip[inner_len + pad_len] = (u8)pad_len;
			inner_ip[inner_len + pad_len + 1U] = inner_proto;

			esp_len = esp_hdr_len + plain_len + sa->icv_len;
			esp_hdr = inner_ip - esp_hdr_len;
			put_unaligned(sa->spi, (__be32 *)esp_hdr);
			put_unaligned_be32(seq_lo, esp_hdr + 4U);

			outer_l3 = esp_hdr - natt_len - outer_ip_len;
			outer_l2 = outer_l3 - fl->l2_hdr_len;
			memcpy(outer_l2, fl->l2_hdr, fl->l2_hdr_len);
			if (fl->pppoe_off)
				put_unaligned_be16(2U + outer_ip_len + natt_len + esp_len,
						   outer_l2 + fl->pppoe_off + 4U);

			if (sa->outer_family == AF_INET) {
				struct iphdr *oiph = (struct iphdr *)outer_l3;

				oiph->version = 4;
				oiph->ihl = 5;
				oiph->tos = 0;
				oiph->tot_len = htons(outer_ip_len + natt_len + esp_len);
				oiph->id = htons((u16)atomic_inc_return(&sa->ip_id));
				oiph->frag_off = 0;
				oiph->ttl = 64;
				oiph->protocol = sa->natt_udp ? IPPROTO_UDP : IPPROTO_ESP;
				oiph->check = 0;
				oiph->saddr = sa->saddr.v4;
				oiph->daddr = sa->daddr.v4;
				oiph->check = ip_fast_csum((u8 *)oiph, 5);
			} else {
				struct ipv6hdr *oip6 = (struct ipv6hdr *)outer_l3;

				put_unaligned_be32(0x60000000U, oip6);
				oip6->payload_len = htons(natt_len + esp_len);
				oip6->nexthdr = IPPROTO_ESP;
				oip6->hop_limit = 64;
				oip6->saddr = sa->saddr.v6;
				oip6->daddr = sa->daddr.v6;
			}
			if (sa->natt_udp) {
				struct udphdr *uh = (struct udphdr *)(esp_hdr - 8U);

				uh->source = sa->natt_sport;
				uh->dest = sa->natt_dport;
				uh->len = htons(8U + esp_len);
				uh->check = 0;
			}

			inf_idx = nnp_ipsec_alloc_inf(ctx);
			if (inf_idx < 0)
				goto drop_out;
			inf = &ctx->inflight[inf_idx];
			op = &ctx->w_sec_ops[n_ops];
			memset(op, 0, sizeof(*op));

			if (sa->alg == ZX_SEC_XFRM_ALG_RFC4106_GCM) {
				__be64 exp_iv = cpu_to_be64(((u64)seq_hi << 32) | seq_lo);

				memcpy(esp_hdr + 8U, &exp_iv, 8);
				memcpy(op->iv, sa->salt, 4);
				memcpy(op->iv + 4U, &exp_iv, 8);
				op->iv_len = 12U;
				put_unaligned(sa->spi, (__be32 *)op->aad);
				if (sa->esn) {
					put_unaligned_be32(seq_hi, op->aad + 4U);
					put_unaligned_be32(seq_lo, op->aad + 8U);
					op->aad_len = 12U;
				} else {
					put_unaligned_be32(seq_lo, op->aad + 4U);
					op->aad_len = 8U;
				}
				crypto_start = inner_ip;
				crypto_end = inner_ip + plain_len + sa->icv_len;
			} else {
				get_random_bytes(op->iv, 16);
				memcpy(esp_hdr + 8U, op->iv, 16);
				op->iv_len = 16U;
				op->assoc_len = esp_hdr_len;
				crypto_start = esp_hdr;
				crypto_end = inner_ip + plain_len + sa->icv_len;
			}

			dma_off = (u32)(crypto_start - base_va) & ~63U;
			dma_end_off = ALIGN((u32)(crypto_end - base_va), 64U);
			nnp_ipsec_sync_sec_for_dev(
				sec_dev, it->alloc_dma + dma_off,
				dma_end_off - dma_off, false,
				(sa->alg == ZX_SEC_XFRM_ALG_RFC4106_GCM) ? 128U : 192U,
				it->alloc_dma + enc_tail_off, enc_tail_len);

			frame_len = (u16)(crypto_end - outer_l2);
			min_len = fl->companion_tpid ? (ETH_ZLEN + 4U) : ETH_ZLEN;
			if (unlikely(frame_len < min_len)) {
				memset(outer_l2 + frame_len, 0, min_len - frame_len);
				frame_len = min_len;
			}

			op->cookie = (u64)inf_idx;
			op->sa_id = sa->sec_sa_id;
			op->dir = 0U;
			op->plain_len = plain_len;
			op->icv_len = sa->icv_len;
			op->src_phys = (u32)(it->alloc_dma + (crypto_start - base_va));
			op->dst_phys = (sa->alg == ZX_SEC_XFRM_ALG_RFC4106_GCM) ?
				       op->src_phys :
				       (op->src_phys + op->assoc_len);

			inf->active = true;
			inf->dir = 0U;
			inf->rx_idx = it->rx_idx;
			inf->alloc_virt = base_va;
			inf->sa = NULL;
			inf->flow = fl;
			inf->sec_dma = it->alloc_dma + dma_off;
			inf->sec_dma_len = dma_end_off - dma_off;
			inf->frame_off = (u16)(outer_l2 - base_va);
			inf->frame_len = frame_len;
			inf->inner_len = inner_len;
			ctx->w_inf_ids[n_ops++] = (u16)inf_idx;
			continue;

drop_out:
			nnp_ipsec_flow_put(fl);
			ctx->w_repost[n_repost++] = it->rx_idx;
		} else {
			/* ---- Inbound: ESP decrypt in-place ---- */
			struct nnp_ipsec_sa *sa = it->sa;
			u8 *esp_hdr = base_va + it->esp_off;
			u8 *pkt_end = base_va + it->data_off + it->len;
			u16 outer_ip_tot, esp_tot, esp_hdr_len = 8U + sa->iv_len;
			u16 plain_len;
			u32 seq_lo, dma_off, dma_end_off;
			u8 *payload_ptr, *crypto_start, *crypto_end;

			if (it->outer_family == AF_INET) {
				const struct iphdr *oiph =
					(const struct iphdr *)(base_va + it->data_off + it->l3_off);

				outer_ip_tot = ntohs(oiph->tot_len);
				if (outer_ip_tot < it->outer_ip_hlen + it->natt_len +
				    esp_hdr_len + sa->icv_len + 4U)
					goto drop_in;
				esp_tot = outer_ip_tot - it->outer_ip_hlen - it->natt_len;
			} else {
				const struct ipv6hdr *oip6 =
					(const struct ipv6hdr *)(base_va + it->data_off + it->l3_off);

				esp_tot = ntohs(oip6->payload_len);
				if (esp_tot < esp_hdr_len + sa->icv_len + 4U)
					goto drop_in;
			}
			if (esp_hdr + esp_tot > pkt_end)
				goto drop_in;
			plain_len = esp_tot - esp_hdr_len - sa->icv_len;
			if (!plain_len || (plain_len & (sa->blksize - 1U)))
				goto drop_in;

			seq_lo = get_unaligned_be32(esp_hdr + 4U);
			payload_ptr = esp_hdr + esp_hdr_len;

			inf_idx = nnp_ipsec_alloc_inf(ctx);
			if (inf_idx < 0)
				goto drop_in;
			inf = &ctx->inflight[inf_idx];
			op = &ctx->w_sec_ops[n_ops];
			memset(op, 0, sizeof(*op));

			if (sa->alg == ZX_SEC_XFRM_ALG_RFC4106_GCM) {
				memcpy(op->iv, sa->salt, 4);
				memcpy(op->iv + 4U, esp_hdr + 8U, 8);
				op->iv_len = 12U;
				put_unaligned(sa->spi, (__be32 *)op->aad);
				if (sa->esn) {
					u32 seq_hi = sa->x->replay_esn ?
						     READ_ONCE(sa->x->replay_esn->seq_hi) : 0U;

					put_unaligned_be32(seq_hi, op->aad + 4U);
					put_unaligned_be32(seq_lo, op->aad + 8U);
					op->aad_len = 12U;
				} else {
					put_unaligned_be32(seq_lo, op->aad + 4U);
					op->aad_len = 8U;
				}
				crypto_start = payload_ptr;
				crypto_end = payload_ptr + plain_len + sa->icv_len;
			} else {
				memcpy(op->iv, esp_hdr + 8U, 16);
				op->iv_len = 16U;
				op->assoc_len = esp_hdr_len;
				crypto_start = esp_hdr;
				crypto_end = payload_ptr + plain_len + sa->icv_len;
			}

			dma_off = (u32)(crypto_start - base_va) & ~63U;
			dma_end_off = ALIGN((u32)(crypto_end - base_va), 64U);
			nnp_ipsec_sync_sec_for_dev(
				sec_dev, it->alloc_dma + dma_off,
				dma_end_off - dma_off, true, 128U, 0, 64U);

			op->cookie = (u64)inf_idx;
			op->sa_id = sa->sec_sa_id;
			op->dir = 1U;
			op->plain_len = plain_len;
			op->icv_len = sa->icv_len;
			op->src_phys = (u32)(it->alloc_dma + (crypto_start - base_va));
			op->dst_phys = (sa->alg == ZX_SEC_XFRM_ALG_RFC4106_GCM) ?
				       op->src_phys :
				       (op->src_phys + op->assoc_len);

			inf->active = true;
			inf->dir = 1U;
			inf->rx_idx = it->rx_idx;
			inf->alloc_virt = base_va;
			inf->alloc_dma = it->alloc_dma;
			inf->sa = sa;
			inf->flow = NULL;
			inf->sec_dma = it->alloc_dma + dma_off;
			inf->sec_dma_len = dma_end_off - dma_off;
			inf->frame_off = (u16)(payload_ptr - base_va);
			inf->frame_len = plain_len;
			inf->seq_lo = seq_lo;
			ctx->w_inf_ids[n_ops++] = (u16)inf_idx;
			continue;

drop_in:
			nnp_ipsec_sa_put(sa);
			ctx->w_repost[n_repost++] = it->rx_idx;
		}
	}

	if (locked_x)
		spin_unlock_bh(&locked_x->lock);

	if (n_ops) {
		(void)zx279133_sec_xfrm_submit_batch(ctx->w_sec_ops, n_ops,
						     &submitted);
		for (i = submitted; i < n_ops; ++i) {
			struct nnp_ipsec_inflight *inf =
				&ctx->inflight[ctx->w_inf_ids[i]];

			nnp_ipsec_flow_put(inf->flow);
			nnp_ipsec_sa_put(inf->sa);
			ctx->w_repost[n_repost++] = inf->rx_idx;
			nnp_ipsec_free_inf(ctx, ctx->w_inf_ids[i]);
			atomic64_inc(&ctx->sec_busy_drops);
		}
	}

	if (n_repost)
		nnp_xfrm_rx_repost_batch(ctx->w_repost, n_repost);
}

static void nnp_ipsec_complete_and_tx(struct zte_nnp_ipsec_ctx *ctx,
				      struct device *sec_dev)
{
	struct xfrm_state *locked_x = NULL;
	struct nnp_ipsec_flow *prev_dec_fl = NULL;
	unsigned int ppu_cfg;
	bool ppu_ready;
	u32 n_done, n_tx = 0U, n_repost = 0U, sent, i;
	u32 b_tx_enc = 0U, b_dec_ppu = 0U, b_tx_dec = 0U;
	u32 b_icv_err = 0U, b_replay_drop = 0U;

	if (!ctx->inf_active)
		return;

	n_done = zx279133_sec_xfrm_poll(ctx->w_sec_done, NNP_IPSEC_BATCH_MAX);
	if (!n_done)
		return;

	ppu_cfg = READ_ONCE(xfrm_ppu_inject);
	ppu_ready = (ppu_cfg != 0U) && nnp_xfrm_ppu_inject_ready();

	for (i = 0U; i < n_done; ++i) {
		u16 idx = (u16)ctx->w_sec_done[i].cookie;
		struct nnp_ipsec_inflight *inf;
		u8 *base_va;

		if (unlikely(idx >= NNP_IPSEC_INFLIGHT_SZ ||
			     !ctx->inflight[idx].active))
			continue;
		bool partial_sync = false;

		inf = &ctx->inflight[idx];
		nnp_ipsec_sync_sec_for_cpu(sec_dev, inf, &partial_sync);
		base_va = inf->alloc_virt;

		if (unlikely(ctx->w_sec_done[i].err)) {
			b_icv_err++;
			nnp_ipsec_flow_put(inf->flow);
			nnp_ipsec_sa_put(inf->sa);
			ctx->w_repost[n_repost++] = inf->rx_idx;
			nnp_ipsec_free_inf(ctx, idx);
			continue;
		}

		if (inf->dir == 0U) {
			struct nnp_ipsec_flow *fl = inf->flow;

			if (locked_x) {
				spin_unlock_bh(&locked_x->lock);
				locked_x = NULL;
			}

			if (time_after(jiffies, fl->last_refresh_jiffies + HZ)) {
				struct flow_offload *nff;
				unsigned long tflags;

				fl->last_refresh_jiffies = jiffies;
				spin_lock_irqsave(&ctx->tbl_lock, tflags);
				nff = READ_ONCE(fl->nf_flow);
				if (nff)
					nf_flow_xfrm_touch(nff);
				spin_unlock_irqrestore(&ctx->tbl_lock, tflags);
			}
			ctx->w_tx_batch[n_tx].rx_idx = inf->rx_idx;
			ctx->w_tx_batch[n_tx].head_off = inf->frame_off;
			ctx->w_tx_batch[n_tx].len = inf->frame_len;
			ctx->w_tx_batch[n_tx].hw_port = fl->tx_port;
			ctx->w_tx_batch[n_tx].is_pon = fl->is_pon;
			ctx->w_tx_batch[n_tx].ppu_inject = 0U;
			ctx->w_tx_batch[n_tx].ppu_src_port = 0U;
			ctx->w_tx_batch[n_tx].pad0 = 0U;
			ctx->w_tx_batch[n_tx].pon_meta4 = fl->pon_meta4;
			ctx->w_tx_batch[n_tx].ndev = fl->egress_ndev;
			ctx->w_tx_flows[n_tx] = fl;
			n_tx++;
			b_tx_enc++;
			nnp_ipsec_free_inf(ctx, idx);
		} else {
			struct nnp_ipsec_sa *sa = inf->sa;
			u8 *inner_ip = base_va + inf->frame_off;
			u16 plain_len = inf->frame_len;
			u8 pad_len, next_hdr;
			u16 inner_len;
			__be16 inner_eth_proto;
			struct nnp_ipsec_flow_key fkey = {};
			struct nnp_ipsec_flow *fl = NULL, *cand;
			u32 h;

			if (plain_len < 22U)
				goto drop_dec;
			pad_len = inner_ip[plain_len - 2U];
			next_hdr = inner_ip[plain_len - 1U];
			if ((u16)pad_len + 2U >= plain_len)
				goto drop_dec;
			inner_len = plain_len - pad_len - 2U;

			if (next_hdr == IPPROTO_IPIP) {
				const struct iphdr *iph =
					(const struct iphdr *)inner_ip;
				u16 tot;

				if (inner_len < 20U || iph->version != 4 ||
				    iph->ihl < 5)
					goto drop_dec;
				tot = ntohs(iph->tot_len);
				if (tot < 20U || tot > inner_len)
					goto drop_dec;
				inner_len = tot;
				inner_eth_proto = htons(ETH_P_IP);
				if (iph->ihl == 5 && iph->ttl > 1 &&
				    !(iph->frag_off & htons(IP_MF | IP_OFFSET)) &&
				    (iph->protocol == IPPROTO_TCP ||
				     iph->protocol == IPPROTO_UDP) &&
				    inner_len >= 28U) {
					fkey.family = NFPROTO_IPV4;
					fkey.l4proto = iph->protocol;
					fkey.if_id = sa->if_id;
					fkey.ip.v4.saddr = iph->saddr;
					fkey.ip.v4.daddr = iph->daddr;
					fkey.sport = *(__be16 *)(inner_ip + 20U);
					fkey.dport = *(__be16 *)(inner_ip + 22U);
				}
			} else if (next_hdr == IPPROTO_IPV6) {
				const struct ipv6hdr *ip6h =
					(const struct ipv6hdr *)inner_ip;
				u16 plen;

				if (inner_len < 40U || ip6h->version != 6)
					goto drop_dec;
				plen = ntohs(ip6h->payload_len);
				if (40U + plen > inner_len)
					goto drop_dec;
				inner_len = 40U + plen;
				inner_eth_proto = htons(ETH_P_IPV6);
				if (ip6h->hop_limit > 1 &&
				    (ip6h->nexthdr == IPPROTO_TCP ||
				     ip6h->nexthdr == IPPROTO_UDP) &&
				    inner_len >= 48U) {
					fkey.family = NFPROTO_IPV6;
					fkey.l4proto = ip6h->nexthdr;
					fkey.if_id = sa->if_id;
					fkey.ip.v6.saddr = ip6h->saddr;
					fkey.ip.v6.daddr = ip6h->daddr;
					fkey.sport = *(__be16 *)(inner_ip + 40U);
					fkey.dport = *(__be16 *)(inner_ip + 42U);
				}
			} else {
				goto drop_dec;
			}

			if (locked_x != sa->x) {
				if (locked_x)
					spin_unlock_bh(&locked_x->lock);
				locked_x = sa->x;
				spin_lock_bh(&locked_x->lock);
			}
			if (!nnp_ipsec_replay_check_and_advance_locked(
				    sa->x, inf->seq_lo, inner_len)) {
				b_replay_drop++;
				goto drop_dec;
			}

			if (fkey.l4proto == IPPROTO_TCP) {
				u16 l4o = (fkey.family == NFPROTO_IPV4) ? 20U : 40U;

				if (inner_len >= l4o + 20U &&
				    (inner_ip[l4o + 13U] & 0x05U))
					fkey.family = 0U;
			}

			if (fkey.family && READ_ONCE(ctx->flow_in_cnt) > 0U) {
				if (likely(prev_dec_fl &&
					   nnp_ipsec_flow_key_eq(&prev_dec_fl->key,
								 &fkey))) {
					refcount_inc(&prev_dec_fl->refcnt);
					fl = prev_dec_fl;
				} else {
					h = nnp_ipsec_flow_hash(&fkey);
					rcu_read_lock();
					hash_for_each_possible_rcu(ctx->flow_in_ht,
								   cand, hnode, h) {
						if (nnp_ipsec_flow_key_eq(&cand->key,
									  &fkey) &&
						    refcount_inc_not_zero(&cand->refcnt)) {
							fl = cand;
							break;
						}
					}
					rcu_read_unlock();
				}
			}

			if (!fl) {
				if (locked_x) {
					spin_unlock_bh(&locked_x->lock);
					locked_x = NULL;
				}
				if (unlikely(partial_sync))
					dma_sync_single_for_cpu(
						sec_dev, inf->sec_dma,
						inf->sec_dma_len,
						DMA_FROM_DEVICE);
				nnp_ipsec_deliver_dec_slowpath(
					ctx, inf, inner_ip, inner_len,
					inner_eth_proto);
				nnp_ipsec_sa_put(sa);
				ctx->w_repost[n_repost++] = inf->rx_idx;
				nnp_ipsec_free_inf(ctx, idx);
				continue;
			}

			if (fl->key.family == NFPROTO_IPV4)
				nnp_ipsec_apply_nat_v4(inner_ip, inner_len, fl);
			else
				nnp_ipsec_apply_nat_v6(inner_ip, inner_len, fl);

			if (time_after(jiffies, fl->last_refresh_jiffies + HZ)) {
				struct flow_offload *nff;
				unsigned long tflags;

				if (locked_x) {
					spin_unlock_bh(&locked_x->lock);
					locked_x = NULL;
				}
				fl->last_refresh_jiffies = jiffies;
				spin_lock_irqsave(&ctx->tbl_lock, tflags);
				nff = READ_ONCE(fl->nf_flow);
				if (nff)
					nf_flow_xfrm_touch(nff);
				spin_unlock_irqrestore(&ctx->tbl_lock, tflags);
			}
			if (sa->xfrm_dev)
				dev_sw_netstats_rx_add(sa->xfrm_dev, inner_len);

			{
				bool use_ppu = false;

				if (likely(ppu_ready)) {
					if ((ppu_cfg >= 1U && fl->is_wifi_woe) ||
					    (ppu_cfg >= 2U && fl->idm_tx &&
					     !fl->is_pon && !fl->companion_tpid))
						use_ppu = true;
				}

			if (likely((fl->idm_tx || use_ppu) &&
				   (u32)(inner_ip - base_va) >= fl->l2_hdr_len)) {
				u8 *lan_l2 = inner_ip - fl->l2_hdr_len;
				u16 out_len = fl->l2_hdr_len + inner_len;
				u16 min_len = (!use_ppu && fl->companion_tpid) ?
					      (ETH_ZLEN + 4U) : ETH_ZLEN;

				memcpy(lan_l2, fl->l2_hdr, fl->l2_hdr_len);
				if (unlikely(out_len < min_len)) {
					memset(lan_l2 + out_len, 0,
					       min_len - out_len);
					out_len = min_len;
				}
				ctx->w_tx_batch[n_tx].rx_idx = inf->rx_idx;
				ctx->w_tx_batch[n_tx].head_off = (u16)(lan_l2 - base_va);
				ctx->w_tx_batch[n_tx].len = out_len;
				ctx->w_tx_batch[n_tx].hw_port = fl->tx_port;
				ctx->w_tx_batch[n_tx].is_pon = fl->is_pon;
				ctx->w_tx_batch[n_tx].ppu_inject = use_ppu ? 1U : 0U;
				ctx->w_tx_batch[n_tx].ppu_src_port = 0U;
				ctx->w_tx_batch[n_tx].pad0 = 0U;
				ctx->w_tx_batch[n_tx].pon_meta4 = fl->pon_meta4;
				ctx->w_tx_batch[n_tx].ndev = fl->egress_ndev;
				prev_dec_fl = fl;
				ctx->w_tx_flows[n_tx] = fl;
				fl = NULL;
				n_tx++;
				if (use_ppu)
					b_dec_ppu++;
				else
					b_tx_dec++;
			} else if (fl->egress_ndev &&
				   netif_running(fl->egress_ndev)) {
				/* Non-IDM egress (e.g. Wi-Fi): fast skb + direct xmit */
				struct sk_buff *skb;

				if (locked_x) {
					spin_unlock_bh(&locked_x->lock);
					locked_x = NULL;
				}
				if (unlikely(partial_sync))
					dma_sync_single_for_cpu(
						sec_dev, inf->sec_dma,
						inf->sec_dma_len,
						DMA_FROM_DEVICE);
				skb = netdev_alloc_skb(
					fl->egress_ndev,
					fl->l2_hdr_len + inner_len + NET_IP_ALIGN);

				if (skb) {
					skb_reserve(skb, NET_IP_ALIGN);
					skb_put_data(skb, fl->l2_hdr,
						     fl->l2_hdr_len);
					skb_put_data(skb, inner_ip, inner_len);
					skb->dev = fl->egress_ndev;
					skb->protocol = ((const struct ethhdr *)fl->l2_hdr)->h_proto;
					skb_reset_mac_header(skb);
					skb_set_network_header(skb, fl->l2_hdr_len);
					local_bh_disable();
					dev_queue_xmit(skb);
					local_bh_enable();
					atomic64_inc(&ctx->dec_wifi_xmit_pkts);
				}
				ctx->w_repost[n_repost++] = inf->rx_idx;
			} else {
				ctx->w_repost[n_repost++] = inf->rx_idx;
			}
			}

			nnp_ipsec_flow_put(fl);
			nnp_ipsec_sa_put(sa);
			nnp_ipsec_free_inf(ctx, idx);
			continue;

drop_dec:
			nnp_ipsec_sa_put(sa);
			ctx->w_repost[n_repost++] = inf->rx_idx;
			nnp_ipsec_free_inf(ctx, idx);
		}
	}

	if (locked_x)
		spin_unlock_bh(&locked_x->lock);

	if (b_tx_enc)
		atomic64_add(b_tx_enc, &ctx->tx_enc_pkts);
	if (b_dec_ppu)
		atomic64_add(b_dec_ppu, &ctx->dec_ppu_pkts);
	if (b_tx_dec)
		atomic64_add(b_tx_dec, &ctx->tx_dec_pkts);
	if (b_icv_err)
		atomic64_add(b_icv_err, &ctx->icv_errors);
	if (b_replay_drop)
		atomic64_add(b_replay_drop, &ctx->replay_drops);

	if (n_repost)
		nnp_xfrm_rx_repost_batch(ctx->w_repost, n_repost);

	if (n_tx) {
		sent = nnp_xfrm_tx_batch(ctx->w_tx_batch, n_tx);
		atomic64_inc(&ctx->tx_batches);
		if (unlikely(sent < n_tx))
			atomic64_add(n_tx - sent, &ctx->tx_drops);
		for (i = 0U; i < n_tx; ++i)
			nnp_ipsec_flow_put(ctx->w_tx_flows[i]);
	}
}

static int nnp_ipsec_worker_fn(void *arg)
{
	struct zte_nnp_ipsec_ctx *ctx = arg;

	set_user_nice(current, -5);

	while (!kthread_should_stop()) {
		struct device *sec_dev = zx279133_sec_xfrm_dma_dev();

		if (unlikely(!sec_dev)) {
			wait_event_interruptible_timeout(
				ctx->wq,
				kthread_should_stop() ||
				zx279133_sec_xfrm_dma_dev() != NULL,
				HZ);
			continue;
		}

		if (READ_ONCE(ctx->rx_count) > 0U || ctx->inf_active > 0U) {
			u64 spin_end = 0ULL;

			for (;;) {
				u32 prev_inf = ctx->inf_active;
				unsigned int spin_us, wait_us;
				bool did_work = false;

				if (READ_ONCE(ctx->rx_count) > 0U) {
					nnp_ipsec_prepare_and_submit(ctx, sec_dev);
					did_work = true;
				}
				if (ctx->inf_active > 0U) {
					nnp_ipsec_complete_and_tx(ctx, sec_dev);
					if (ctx->inf_active != prev_inf)
						did_work = true;
				}

				if (kthread_should_stop())
					break;
				if (READ_ONCE(ctx->rx_count) > 0U) {
					spin_end = 0ULL;
					cond_resched();
					continue;
				}
				if (ctx->inf_active == 0U)
					break;
				if (did_work) {
					spin_end = 0ULL;
					continue;
				}
				spin_us = READ_ONCE(xfrm_spin_us);
				if (spin_us) {
					u64 now = ktime_get_ns();

					if (!spin_end)
						spin_end = now +
							(u64)spin_us * 1000ULL;
					if (now < spin_end) {
						cpu_relax();
						continue;
					}
				}
				atomic_set(&ctx->need_wake, 0);
				smp_mb__after_atomic();
				if (READ_ONCE(ctx->rx_count) > 0U) {
					spin_end = 0ULL;
					continue;
				}
				wait_us = clamp_t(unsigned int,
						  READ_ONCE(xfrm_wait_us),
						  10U, 2000U);
				wait_event_interruptible_hrtimeout(
					ctx->wq,
					kthread_should_stop() ||
					atomic_read(&ctx->need_wake) != 0 ||
					READ_ONCE(ctx->rx_count) > 0U,
					ns_to_ktime((u64)wait_us * 1000ULL));
				spin_end = 0ULL;
			}
			continue;
		}

		atomic_set(&ctx->need_wake, 0);
		wait_event_interruptible(
			ctx->wq,
			kthread_should_stop() ||
			atomic_read(&ctx->need_wake) != 0 ||
			READ_ONCE(ctx->rx_count) > 0U ||
			ctx->inf_active > 0U);
	}

	{
		struct device *sec_dev = zx279133_sec_xfrm_dma_dev();
		unsigned int tries = 0U;

		while (ctx->inf_active > 0U && sec_dev && tries++ < 100U) {
			nnp_ipsec_complete_and_tx(ctx, sec_dev);
			if (ctx->inf_active > 0U)
				usleep_range(500, 1000);
		}
	}
	return 0;
}

/* ---------------- Netdev Notifier & Debugfs ---------------- */

static void nnp_ipsec_flush_dev(struct zte_nnp_ipsec_ctx *ctx,
				struct net_device *dev)
{
	struct nnp_ipsec_flow *fl;
	struct nnp_ipsec_sa *sa;
	struct hlist_node *tmp;
	unsigned long flags;
	int bkt;

	spin_lock_irqsave(&ctx->tbl_lock, flags);
	hash_for_each_safe(ctx->flow_out_ht, bkt, tmp, fl, hnode) {
		if (!dev || fl->egress_ndev == dev) {
			WRITE_ONCE(fl->nf_flow, NULL);
			hash_del_rcu(&fl->hnode);
			ctx->flow_out_cnt--;
			nnp_ipsec_flow_put(fl);
		}
	}
	hash_for_each_safe(ctx->flow_in_ht, bkt, tmp, fl, hnode) {
		if (!dev || fl->egress_ndev == dev) {
			WRITE_ONCE(fl->nf_flow, NULL);
			hash_del_rcu(&fl->hnode);
			ctx->flow_in_cnt--;
			nnp_ipsec_flow_put(fl);
		}
	}
	hash_for_each_safe(ctx->sa_in_ht, bkt, tmp, sa, hnode) {
		if (!dev || sa->xfrm_dev == dev ||
		    READ_ONCE(sa->x->km.state) != XFRM_STATE_VALID) {
			if (rcu_access_pointer(ctx->fast_sa_in) == sa)
				rcu_assign_pointer(ctx->fast_sa_in, NULL);
			hash_del_rcu(&sa->hnode);
			ctx->sa_in_cnt--;
			nnp_ipsec_sa_put(sa);
		}
	}
	hash_for_each_safe(ctx->sa_out_ht, bkt, tmp, sa, hnode) {
		if (!dev || READ_ONCE(sa->x->km.state) != XFRM_STATE_VALID) {
			hash_del_rcu(&sa->hnode);
			ctx->sa_out_cnt--;
			nnp_ipsec_sa_put(sa);
		}
	}
	spin_unlock_irqrestore(&ctx->tbl_lock, flags);
	nnp_ipsec_schedule_key_sync(ctx);
}

static int nnp_ipsec_netdev_event(struct notifier_block *nb,
				  unsigned long event, void *ptr)
{
	struct net_device *dev = netdev_notifier_info_to_dev(ptr);
	struct zte_nnp_ipsec_ctx *ctx =
		container_of(nb, struct zte_nnp_ipsec_ctx, netdev_nb);

	if (event == NETDEV_DOWN || event == NETDEV_UNREGISTER)
		nnp_ipsec_flush_dev(ctx, dev);
	return NOTIFY_DONE;
}

static void nnp_ipsec_sec_wakeup_cb(void *arg)
{
	struct zte_nnp_ipsec_ctx *ctx = arg;

	if (ctx) {
		atomic_set(&ctx->need_wake, 1);
		wake_up_interruptible(&ctx->wq);
	}
}

static int nnp_ipsec_dbg_show(struct seq_file *s, void *unused)
{
	struct zte_nnp_ipsec_ctx *ctx = s->private;
	u64 q2_pkts = 0ULL, q1_pkts = 0ULL, ppu_pkts = 0ULL;
	u64 rx_enc = 0ULL, rx_dec = 0ULL, rx_drop = 0ULL;
	u64 rx_hooks = 0ULL, rx_esp = 0ULL;
	u8 ppu_mode = 0U;
	int cpu;

	for_each_possible_cpu(cpu) {
		const struct nnp_ipsec_pcpu_rx *pcpu =
			per_cpu_ptr(ctx->pcpu_rx, cpu);

		rx_enc += READ_ONCE(pcpu->rx_enc_pkts);
		rx_dec += READ_ONCE(pcpu->rx_dec_pkts);
		rx_drop += READ_ONCE(pcpu->rx_ring_drops);
		rx_hooks += READ_ONCE(pcpu->rx_hook_calls);
		rx_esp += READ_ONCE(pcpu->rx_esp_seen);
	}
	nnp_xfrm_get_tx_stats(&q2_pkts, &q1_pkts, &ppu_pkts, &ppu_mode);
	seq_printf(s, "enabled=%u sec_avail=%u unaligned=%u indr=%u ppu_inj=%u psync=%u spin_us=%u wait_us=%u\n",
		   READ_ONCE(xfrm_fastpath) ? 1U : 0U,
		   zx279133_sec_xfrm_available() ? 1U : 0U,
		   zx279133_sec_xfrm_unaligned_ok() ? 1U : 0U,
		   ctx->indr_registered ? 1U : 0U,
		   READ_ONCE(xfrm_ppu_inject),
		   READ_ONCE(xfrm_partial_sync) ? 1U : 0U,
		   READ_ONCE(xfrm_spin_us),
		   READ_ONCE(xfrm_wait_us));
	seq_printf(s, "tables: sa_in=%u sa_out=%u flow_out=%u flow_in=%u\n",
		   READ_ONCE(ctx->sa_in_cnt), READ_ONCE(ctx->sa_out_cnt),
		   READ_ONCE(ctx->flow_out_cnt), READ_ONCE(ctx->flow_in_cnt));
	seq_printf(s, "queues: rx_pending=%u sec_inflight=%u nnp_borrowed=%u\n",
		   READ_ONCE(ctx->rx_count), READ_ONCE(ctx->inf_active),
		   nnp_xfrm_borrowed_count());
	seq_printf(s, "txring: q2=%llu q1=%llu ppu=%llu ppu_mode=%u\n",
		   (unsigned long long)q2_pkts,
		   (unsigned long long)q1_pkts,
		   (unsigned long long)ppu_pkts,
		   ppu_mode);
	seq_printf(s, "pkts  : rx_enc=%llu rx_dec=%llu tx_enc=%lld tx_dec=%lld dec_ppu=%lld dec_slow=%lld dec_wifi=%lld\n",
		   (unsigned long long)rx_enc,
		   (unsigned long long)rx_dec,
		   atomic64_read(&ctx->tx_enc_pkts),
		   atomic64_read(&ctx->tx_dec_pkts),
		   atomic64_read(&ctx->dec_ppu_pkts),
		   atomic64_read(&ctx->dec_slowpath_pkts),
		   atomic64_read(&ctx->dec_wifi_xmit_pkts));
	seq_printf(s, "errs  : icv=%lld replay=%lld rx_drop=%llu sec_busy=%lld tx_drop=%lld tx_batches=%lld\n",
		   atomic64_read(&ctx->icv_errors),
		   atomic64_read(&ctx->replay_drops),
		   (unsigned long long)rx_drop,
		   atomic64_read(&ctx->sec_busy_drops),
		   atomic64_read(&ctx->tx_drops),
		   atomic64_read(&ctx->tx_batches));
	seq_printf(s, "flows : add_calls=%lld resolve_errs=%lld last_err=%d in_errs=%lld last_in_err=%d last_odev=%s\n",
		   atomic64_read(&ctx->flow_add_calls),
		   atomic64_read(&ctx->flow_resolve_errs),
		   READ_ONCE(ctx->last_resolve_err),
		   atomic64_read(&ctx->flow_in_errs),
		   READ_ONCE(ctx->last_in_err),
		   ctx->last_odev[0] ? ctx->last_odev : "-");
	seq_printf(s, "diag  : rx_hooks=%llu rx_esp=%llu sa_errs=%lld last_sa_err=%d\n",
		   (unsigned long long)rx_hooks,
		   (unsigned long long)rx_esp,
		   atomic64_read(&ctx->sa_create_errs),
		   READ_ONCE(ctx->last_sa_err));
	return 0;
}
DEFINE_SHOW_ATTRIBUTE(nnp_ipsec_dbg);

/*
 * Indirect hardware flowtable binding for kernel XFRM interface netdevs
 * (`xfrm0`, `rtnl_link_ops->kind == "xfrm"`). Acts as a non-masking
 * software-only member shim so `fw4` (`flags offload`) admits `xfrm0` into
 * `flowtable ft`, letting `nf_flow_xfrm_ops` dispatch XFRM flows to this
 * zero-skb NNP+BTTL SEC engine while ZCAM ignores XFRM flows cleanly.
 */
static int nnp_ipsec_ft_block_cb(enum tc_setup_type type, void *type_data,
				 void *cb_priv)
{
	struct flow_cls_offload *f = type_data;

	(void)cb_priv;
	if (type != TC_SETUP_CLSFLOWER || !f)
		return -EOPNOTSUPP;
	if (f->command == FLOW_CLS_DESTROY)
		return 0;
	return -EOPNOTSUPP;
}

static void nnp_ipsec_ft_indr_release(void *cb_priv)
{
	(void)cb_priv;
}

static bool nnp_ipsec_is_xfrm_dev(const struct net_device *dev)
{
	return dev && dev->rtnl_link_ops && dev->rtnl_link_ops->kind &&
	       !strcmp(dev->rtnl_link_ops->kind, "xfrm");
}

static int nnp_ipsec_ft_indr_cb(struct net_device *dev, struct Qdisc *sch,
				void *cb_priv, enum tc_setup_type type,
				void *type_data, void *data,
				void (*cleanup)(struct flow_block_cb *block_cb))
{
	struct zte_nnp_ipsec_ctx *ctx = cb_priv;
	struct flow_block_offload *f = type_data;
	struct flow_block *block;
	struct flow_block_cb *block_cb;

	if (!ctx || !nnp_ipsec_is_xfrm_dev(dev))
		return -EOPNOTSUPP;
	if (type != TC_SETUP_FT || !f ||
	    f->binder_type != FLOW_BLOCK_BINDER_TYPE_CLSACT_INGRESS)
		return -EOPNOTSUPP;

	block = f->block ? f->block :
		(data ? &((struct nf_flowtable *)data)->flow_block : NULL);
	if (!block)
		return -EOPNOTSUPP;

	switch (f->command) {
	case FLOW_BLOCK_BIND:
		if (flow_block_cb_lookup(block, nnp_ipsec_ft_block_cb, dev))
			return -EEXIST;
		block_cb = flow_indr_block_cb_alloc(nnp_ipsec_ft_block_cb,
						    dev, ctx,
						    nnp_ipsec_ft_indr_release,
						    f, dev, sch, data, ctx,
						    cleanup);
		if (IS_ERR(block_cb))
			return PTR_ERR(block_cb);
		flow_block_cb_add(block_cb, f);
		list_add_tail(&block_cb->driver_list,
			      &ctx->indr_block_cb_list);
		return 0;
	case FLOW_BLOCK_UNBIND:
		block_cb = flow_block_cb_lookup(block,
						nnp_ipsec_ft_block_cb, dev);
		if (!block_cb)
			return -ENOENT;
		flow_indr_block_cb_remove(block_cb, f);
		list_del(&block_cb->driver_list);
		return 0;
	default:
		return -EOPNOTSUPP;
	}
}

static int __init zte_nnp_ipsec_init(void)
{
	struct zte_nnp_ipsec_ctx *ctx;
	u32 i;
	int ret;

	ctx = kzalloc(sizeof(*ctx), GFP_KERNEL);
	if (!ctx)
		return -ENOMEM;

	ctx->pcpu_rx = alloc_percpu(struct nnp_ipsec_pcpu_rx);
	if (!ctx->pcpu_rx) {
		kfree(ctx);
		return -ENOMEM;
	}

	init_waitqueue_head(&ctx->wq);
	spin_lock_init(&ctx->rx_lock);
	spin_lock_init(&ctx->tbl_lock);
	INIT_WORK(&ctx->active_key_work, nnp_ipsec_active_key_work_fn);
	INIT_LIST_HEAD(&ctx->indr_block_cb_list);
	hash_init(ctx->sa_in_ht);
	hash_init(ctx->sa_out_ht);
	hash_init(ctx->flow_out_ht);
	hash_init(ctx->flow_in_ht);

	for (i = 0U; i < NNP_IPSEC_INFLIGHT_SZ; ++i)
		ctx->inf_free_ring[i] = (u16)i;
	ctx->inf_free_count = NNP_IPSEC_INFLIGHT_SZ;

	ctx->worker = kthread_run(nnp_ipsec_worker_fn, ctx, "nnp-ipsec");
	if (IS_ERR(ctx->worker)) {
		ret = PTR_ERR(ctx->worker);
		free_percpu(ctx->pcpu_rx);
		kfree(ctx);
		return ret;
	}

	ret = nnp_xfrm_register_hooks(nnp_ipsec_rx_hook, nnp_ipsec_kick_cb, ctx);
	if (ret) {
		kthread_stop(ctx->worker);
		free_percpu(ctx->pcpu_rx);
		kfree(ctx);
		return ret;
	}

	rcu_assign_pointer(g_nnp_ipsec_ctx, ctx);
	zx279133_sec_xfrm_register_wakeup(nnp_ipsec_sec_wakeup_cb, ctx);
	nf_flow_xfrm_register_ops(&nnp_ipsec_nf_ops);
	xfrm_input_register_fast_cb(nnp_ipsec_observe_in_sa_cb);
	if (flow_indr_dev_register(nnp_ipsec_ft_indr_cb, ctx) == 0)
		ctx->indr_registered = true;

	ctx->netdev_nb.notifier_call = nnp_ipsec_netdev_event;
	register_netdevice_notifier(&ctx->netdev_nb);
	ctx->dbg_file = debugfs_create_file("zte-nnp-ipsec", 0444, NULL,
					    ctx, &nnp_ipsec_dbg_fops);

	pr_info("zte-nnp-ipsec: WOE-style zero-skb NNP+BTTL SEC XFRM engine loaded (spin_us=%u)\n",
		xfrm_spin_us);
	return 0;
}

static void __exit zte_nnp_ipsec_exit(void)
{
	struct zte_nnp_ipsec_ctx *ctx;
	unsigned long flags;
	u16 rx_repost[32];
	u32 nr = 0U;

	ctx = rcu_dereference_protected(g_nnp_ipsec_ctx, true);
	if (!ctx)
		return;

	if (ctx->indr_registered) {
		flow_indr_dev_unregister(nnp_ipsec_ft_indr_cb, ctx,
					 nnp_ipsec_ft_indr_release);
		ctx->indr_registered = false;
	}
	nnp_xfrm_unregister_hooks(nnp_ipsec_rx_hook);
	nf_flow_xfrm_register_ops(NULL);
	xfrm_input_register_fast_cb(NULL);
	zx279133_sec_xfrm_register_wakeup(NULL, NULL);
	unregister_netdevice_notifier(&ctx->netdev_nb);
	debugfs_remove(ctx->dbg_file);
	rcu_assign_pointer(g_nnp_ipsec_ctx, NULL);
	synchronize_rcu();

	cancel_work_sync(&ctx->active_key_work);

	if (ctx->worker) {
		kthread_stop(ctx->worker);
		ctx->worker = NULL;
	}

	{
		int cpu;

		for_each_possible_cpu(cpu) {
			struct nnp_ipsec_pcpu_rx *pcpu =
				per_cpu_ptr(ctx->pcpu_rx, cpu);

			if (pcpu->count > 0U)
				nnp_ipsec_flush_pcpu(ctx, pcpu);
		}
	}

	spin_lock_irqsave(&ctx->rx_lock, flags);
	while (ctx->rx_count > 0U) {
		struct nnp_ipsec_rx_item *it = &ctx->rx_ring[ctx->rx_head];

		ctx->rx_head = (ctx->rx_head + 1U) & (NNP_IPSEC_RX_RING_SZ - 1U);
		ctx->rx_count--;
		nnp_ipsec_flow_put(it->flow);
		nnp_ipsec_sa_put(it->sa);
		rx_repost[nr++] = it->rx_idx;
		if (nr == ARRAY_SIZE(rx_repost)) {
			spin_unlock_irqrestore(&ctx->rx_lock, flags);
			nnp_xfrm_rx_repost_batch(rx_repost, nr);
			nr = 0U;
			spin_lock_irqsave(&ctx->rx_lock, flags);
		}
	}
	spin_unlock_irqrestore(&ctx->rx_lock, flags);
	if (nr)
		nnp_xfrm_rx_repost_batch(rx_repost, nr);

	nnp_ipsec_flush_dev(ctx, NULL);
	rcu_barrier();
	free_percpu(ctx->pcpu_rx);
	kfree(ctx);
}

module_init(zte_nnp_ipsec_init);
module_exit(zte_nnp_ipsec_exit);

MODULE_LICENSE("GPL");
MODULE_AUTHOR("ZWRT");
MODULE_DESCRIPTION("ZTE ZX279133/ZX279132 WOE-style Zero-sk_buff NNP+BTTL SEC IPsec XFRM Engine");
