// SPDX-License-Identifier: MIT
// Control & loopback benchmark utility for G7615 FPGA M1 (fpga0).
// - EtherType 0x88B6 + magic 0xF701: read/write/stats/clear-stats on ctrl_regs.
// - EtherType 0x88B5: byte-exact loopback benchmark (60..1966B) reporting PPS & Mbps.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <linux/if_ether.h>
#include <linux/if_packet.h>
#include <net/if.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#define ETH_TYPE_CTRL  0x88B6U
#define ETH_TYPE_DATA  0x88B5U
#define CTRL_MAGIC     0xF701U
#define CTRL_OP_READ   0x01U
#define CTRL_OP_WRITE  0x02U
#define MIN_FRAME_LEN  60U
#define MAX_FRAME_LEN  1966U

static int parse_mac(const char *s, uint8_t mac[6])
{
	unsigned int v[6];
	int i;
	if (sscanf(s, "%x:%x:%x:%x:%x:%x",
		   &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]) != 6)
		return -1;
	for (i = 0; i < 6; i++) {
		if (v[i] > 0xffU)
			return -1;
		mac[i] = (uint8_t)v[i];
	}
	return 0;
}

static uint64_t now_ns(void)
{
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static int open_raw_sock(const char *iface, uint16_t ethertype,
			 struct sockaddr_ll *sll, uint8_t src_mac[6])
{
	struct ifreq ifr;
	struct timeval tv;
	int fd;

	fd = socket(AF_PACKET, SOCK_RAW, htons(ethertype));
	if (fd < 0) {
		perror("socket(AF_PACKET)");
		return -1;
	}
	memset(&ifr, 0, sizeof(ifr));
	strncpy(ifr.ifr_name, iface, IFNAMSIZ - 1);
	if (ioctl(fd, SIOCGIFINDEX, &ifr) < 0) {
		perror("SIOCGIFINDEX");
		close(fd);
		return -1;
	}
	memset(sll, 0, sizeof(*sll));
	sll->sll_family   = AF_PACKET;
	sll->sll_protocol = htons(ethertype);
	sll->sll_ifindex  = ifr.ifr_ifindex;
	sll->sll_halen    = 6;

	if (ioctl(fd, SIOCGIFHWADDR, &ifr) < 0) {
		perror("SIOCGIFHWADDR");
		close(fd);
		return -1;
	}
	memcpy(src_mac, ifr.ifr_hwaddr.sa_data, 6);

	if (bind(fd, (struct sockaddr *)sll, sizeof(*sll)) < 0) {
		perror("bind(AF_PACKET)");
		close(fd);
		return -1;
	}
	tv.tv_sec  = 1;
	tv.tv_usec = 0;
	if (setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) < 0) {
		perror("SO_RCVTIMEO");
		close(fd);
		return -1;
	}
	return fd;
}

static int ctrl_xfer(int fd, const struct sockaddr_ll *sll,
		     const uint8_t src_mac[6], const uint8_t dst_mac[6],
		     uint8_t op, uint16_t addr, uint32_t wval, uint32_t *rval)
{
	uint8_t tx[60], rx[128];
	struct sockaddr_ll sll_tx = *sll;
	ssize_t n;
	int tries;

	memset(tx, 0, sizeof(tx));
	memcpy(tx, dst_mac, 6);
	memcpy(tx + 6, src_mac, 6);
	tx[12] = (uint8_t)(ETH_TYPE_CTRL >> 8);
	tx[13] = (uint8_t)(ETH_TYPE_CTRL & 0xffU);
	tx[14] = (uint8_t)(CTRL_MAGIC >> 8);
	tx[15] = (uint8_t)(CTRL_MAGIC & 0xffU);
	tx[16] = op;
	tx[17] = 0x00;
	tx[18] = (uint8_t)(addr >> 8);
	tx[19] = (uint8_t)(addr & 0xffU);
	tx[20] = (uint8_t)(wval >> 24);
	tx[21] = (uint8_t)(wval >> 16);
	tx[22] = (uint8_t)(wval >> 8);
	tx[23] = (uint8_t)(wval & 0xffU);
	memcpy(sll_tx.sll_addr, dst_mac, 6);

	if (sendto(fd, tx, sizeof(tx), 0, (struct sockaddr *)&sll_tx, sizeof(sll_tx)) != (ssize_t)sizeof(tx)) {
		perror("sendto(0x88B6)");
		return -1;
	}
	for (tries = 0; tries < 8; tries++) {
		n = recv(fd, rx, sizeof(rx), 0);
		if (n < 0) {
			if (errno == EAGAIN || errno == EWOULDBLOCK)
				fprintf(stderr, "ERROR: timeout waiting for 0x88B6 reply\n");
			else
				perror("recv(0x88B6)");
			return -1;
		}
		if (n >= 24 &&
		    rx[12] == (uint8_t)(ETH_TYPE_CTRL >> 8) &&
		    rx[13] == (uint8_t)(ETH_TYPE_CTRL & 0xffU) &&
		    rx[14] == (uint8_t)(CTRL_MAGIC >> 8) &&
		    rx[15] == (uint8_t)(CTRL_MAGIC & 0xffU) &&
		    rx[16] == (uint8_t)(op | 0x80U) &&
		    (((uint16_t)rx[18] << 8) | rx[19]) == addr) {
			*rval = ((uint32_t)rx[20] << 24) |
				((uint32_t)rx[21] << 16) |
				((uint32_t)rx[22] << 8)  |
				((uint32_t)rx[23]);
			return 0;
		}
	}
	fprintf(stderr, "ERROR: no matching 0x88B6 reply received\n");
	return -1;
}

#include "fpgactl_modeb.h"
#include "fpgactl_modea.h"
#include "fpgactl_arena.h"
#include "fpgactl_json.h"

static int run_bench(const char *iface, const uint8_t dst_mac[6],
		     unsigned int count, unsigned int size)
{
	struct sockaddr_ll sll, sll_tx;
	uint8_t src_mac[6];
	uint8_t tx[MAX_FRAME_LEN], rx[2048];
	unsigned int i, j, rx_ok = 0, drops = 0, bad = 0;
	uint64_t t0, t1;
	double elapsed_s, pps, mbps;
	int fd;

	if (size < MIN_FRAME_LEN || size > MAX_FRAME_LEN) {
		fprintf(stderr, "ERROR: --size must be in %u..%u bytes\n",
			MIN_FRAME_LEN, MAX_FRAME_LEN);
		return 2;
	}
	fd = open_raw_sock(iface, ETH_TYPE_DATA, &sll, src_mac);
	if (fd < 0)
		return 1;
	sll_tx = sll;
	memcpy(sll_tx.sll_addr, dst_mac, 6);

	memset(tx, 0, sizeof(tx));
	memcpy(tx, dst_mac, 6);
	memcpy(tx + 6, src_mac, 6);
	tx[12] = (uint8_t)(ETH_TYPE_DATA >> 8);
	tx[13] = (uint8_t)(ETH_TYPE_DATA & 0xffU);

	t0 = now_ns();
	for (i = 0; i < count; i++) {
		ssize_t n;
		tx[14] = (uint8_t)(i >> 24);
		tx[15] = (uint8_t)(i >> 16);
		tx[16] = (uint8_t)(i >> 8);
		tx[17] = (uint8_t)(i & 0xffU);
		for (j = 18; j < size; j++)
			tx[j] = (uint8_t)((i + j) & 0xffU);

		if (sendto(fd, tx, size, 0, (struct sockaddr *)&sll_tx, sizeof(sll_tx)) != (ssize_t)size) {
			drops++;
			continue;
		}
		n = recv(fd, rx, sizeof(rx), 0);
		if (n < 0) {
			drops++;
			continue;
		}
		if ((unsigned int)n != size ||
		    memcmp(rx, src_mac, 6) != 0 ||
		    memcmp(rx + 6, dst_mac, 6) != 0 ||
		    memcmp(rx + 12, tx + 12, size - 12) != 0) {
			bad++;
		} else {
			rx_ok++;
		}
	}
	t1 = now_ns();
	close(fd);

	elapsed_s = (double)(t1 - t0) / 1e9;
	pps  = elapsed_s > 0.0 ? (double)rx_ok / elapsed_s : 0.0;
	mbps = elapsed_s > 0.0 ? ((double)rx_ok * (double)size * 8.0) / (elapsed_s * 1e6) : 0.0;

	printf("bench: iface=%s size=%uB tx=%u rx_ok=%u drops=%u mismatch=%u elapsed=%.3fms pps=%.0f mbps=%.2f\n",
	       iface, size, count, rx_ok, drops, bad, elapsed_s * 1000.0, pps, mbps);
	return (drops == 0 && bad == 0) ? 0 : 1;
}

static void print_usage(const char *prog)
{
	fprintf(stderr,
		"Usage: %s [--iface <if>] [--dst-mac <aa:bb:cc:dd:ee:ff>] <cmd> ...\n"
		"Commands:\n"
		"  read <hex_addr>\n"
		"  write <hex_addr> <hex_val>\n"
		"  stats\n"
		"  clear-stats\n"
		"  bench [--count N] [--size S]   (S in %u..%u)\n"
		"  key-set <slot> <aes128|aes256|chacha20> <hexkey>\n"
		"  key-del <slot>\n"
		"  peer-set <0..3> <wg|ss2022> --ekey S --dkey S --src IP:P --dst IP:P [--vids a,b,c,d] [--tsid H] [--rsid H] [--npfx H]\n"
		"  peer-del <0..3>\n"
		"  qos <rr|modea>\n"
		"  modeb-selftest\n"
		"  modeb-bench <aes128|aes256|chacha20> [payload_len] [batch_jobs] [frames]\n",
		prog, MIN_FRAME_LEN, MAX_FRAME_LEN);
}

int main(int argc, char **argv)
{
	const char *iface = "fpga0";
	uint8_t dst_mac[6] = { 0x02, 0xa7, 0xe5, 0x00, 0x00, 0x01 };
	uint8_t src_mac[6];
	struct sockaddr_ll sll;
	int i = 1, fd, ret = 0;

	while (i < argc) {
		if ((strcmp(argv[i], "--iface") == 0 || strcmp(argv[i], "-i") == 0) && i + 1 < argc) {
			iface = argv[++i];
		} else if (strcmp(argv[i], "--dst-mac") == 0 && i + 1 < argc) {
			if (parse_mac(argv[++i], dst_mac) != 0) {
				fprintf(stderr, "ERROR: invalid MAC address\n");
				return 2;
			}
		} else if (strcmp(argv[i], "-h") == 0 || strcmp(argv[i], "--help") == 0) {
			print_usage(argv[0]);
			return 0;
		} else {
			break;
		}
		i++;
	}
	if (i >= argc) {
		print_usage(argv[0]);
		return 2;
	}

	if (strcmp(argv[i], "bench") == 0) {
		unsigned int count = 1000, size = 1514;
		for (i++; i < argc; i++) {
			if (strcmp(argv[i], "--count") == 0 && i + 1 < argc)
				count = (unsigned int)strtoul(argv[++i], NULL, 0);
			else if (strcmp(argv[i], "--size") == 0 && i + 1 < argc)
				size = (unsigned int)strtoul(argv[++i], NULL, 0);
			else {
				print_usage(argv[0]);
				return 2;
			}
		}
		return run_bench(iface, dst_mac, count, size);
	}

	if (strcmp(argv[i], "status-json") == 0)
		return run_status_json(iface, dst_mac);
	if (strcmp(argv[i], "kat-json") == 0)
		return run_kat_json(iface, dst_mac);
	if (strcmp(argv[i], "modeb-selftest") == 0)
		return run_modeb_selftest(iface, dst_mac);
	if (strcmp(argv[i], "arena-bench") == 0 && i + 1 < argc) {
		const char *alg = argv[i + 1];
		unsigned int plen = (i + 2 < argc) ? (unsigned int)strtoul(argv[i + 2], NULL, 0) : 16384U;
		unsigned int bjobs = (i + 3 < argc) ? (unsigned int)strtoul(argv[i + 3], NULL, 0) : 3U;
		unsigned int nf = (i + 4 < argc) ? (unsigned int)strtoul(argv[i + 4], NULL, 0) : 256U;
		return run_arena_bench(alg, plen, bjobs, nf);
	}
	if (strcmp(argv[i], "modeb-bench") == 0 && i + 1 < argc) {
		const char *alg = argv[i + 1];
		unsigned int plen = (i + 2 < argc) ? (unsigned int)strtoul(argv[i + 2], NULL, 0) : 1440U;
		unsigned int bjobs = (i + 3 < argc) ? (unsigned int)strtoul(argv[i + 3], NULL, 0) : 1U;
		unsigned int nf = (i + 4 < argc) ? (unsigned int)strtoul(argv[i + 4], NULL, 0) : 256U;
		return run_modeb_bench(iface, dst_mac, alg, plen, bjobs, nf);
	}

	fd = open_raw_sock(iface, ETH_TYPE_CTRL, &sll, src_mac);
	if (fd < 0)
		return 1;

	if (strcmp(argv[i], "read") == 0 && i + 1 < argc) {
		uint16_t addr = (uint16_t)strtoul(argv[i + 1], NULL, 0);
		uint32_t val = 0;
		ret = ctrl_xfer(fd, &sll, src_mac, dst_mac, CTRL_OP_READ, addr, 0, &val);
		if (ret == 0)
			printf("0x%04x = 0x%08x\n", addr, val);
	} else if (strcmp(argv[i], "write") == 0 && i + 2 < argc) {
		uint16_t addr = (uint16_t)strtoul(argv[i + 1], NULL, 0);
		uint32_t wval = (uint32_t)strtoul(argv[i + 2], NULL, 0);
		uint32_t rval = 0;
		ret = ctrl_xfer(fd, &sll, src_mac, dst_mac, CTRL_OP_WRITE, addr, wval, &rval);
		if (ret == 0)
			printf("0x%04x <= 0x%08x (readback 0x%08x)\n", addr, wval, rval);
	} else if (strcmp(argv[i], "stats") == 0) {
		static const struct { uint16_t addr; const char *name; } regs[] = {
			{ 0x0000, "MAGIC_VER"   },
			{ 0x0004, "CTRL"        },
			{ 0x000C, "MB_RX_FRAMES"},
			{ 0x0024, "AES_BLOCKS"  },
			{ 0x0028, "CHACHA_BLKS" },
			{ 0x002C, "AUTH_FAIL"   },
			{ 0x0030, "CRYPTO_CAP"  },
			{ 0x0034, "MB_TX_FRAMES"},
			{ 0x0038, "MB_OPS_DONE" },
			{ 0x003C, "MB_DROPS"    },
			{ 0x0040, "MA_ENC_PKTS" },
			{ 0x0044, "MA_DEC_PKTS" },
			{ 0x0048, "MA_AUTH_DRP" },
			{ 0x004C, "MA_RPL_DRP"  },
			{ 0x0050, "MA_PRT_DRP"  },
			{ 0x0054, "MA_PEERS"    },
			{ 0x0008, "STATUS"      },
			{ 0x0010, "RX_FRAMES"   },
			{ 0x0014, "TX_FRAMES"   },
			{ 0x0018, "CRC_ERR"     },
			{ 0x001c, "CTRL_FRAMES" },
			{ 0x0020, "SCRATCH"     },
		};
		size_t k;
		for (k = 0; k < sizeof(regs) / sizeof(regs[0]); k++) {
			uint32_t val = 0;
			if (ctrl_xfer(fd, &sll, src_mac, dst_mac, CTRL_OP_READ, regs[k].addr, 0, &val) != 0) {
				ret = 1;
				break;
			}
			printf("%-12s (0x%04x) = 0x%08x (%u)\n", regs[k].name, regs[k].addr, val, val);
		}
	} else if (strcmp(argv[i], "key-set") == 0 && i + 3 < argc) {
		uint16_t slot = (uint16_t)strtoul(argv[i + 1], NULL, 0);
		uint8_t alg = 0, key[32];
		size_t need = 0, got = 0;
		if (parse_alg(argv[i + 2], &alg, &need) != 0 ||
		    parse_hex_bytes(argv[i + 3], key, sizeof(key), &got) != 0 || got != need) {
			fprintf(stderr, "ERROR: invalid alg or hex key length\n");
			ret = 2;
		} else {
			ret = fpga_key_write(fd, &sll, src_mac, dst_mac, slot, alg, 1, key, got);
			if (ret == 0) printf("key-set slot=%u alg=%s len=%zu OK\n", slot, argv[i + 2], got);
		}
	} else if (strcmp(argv[i], "key-del") == 0 && i + 1 < argc) {
		uint16_t slot = (uint16_t)strtoul(argv[i + 1], NULL, 0);
		ret = fpga_key_write(fd, &sll, src_mac, dst_mac, slot, 0, 0, NULL, 0);
		if (ret == 0) printf("key-del slot=%u OK\n", slot);
	} else if (strcmp(argv[i], "peer-set") == 0 && i + 2 < argc) {
		ret = cmd_peer_set(fd, &sll, src_mac, dst_mac, argc - (i + 1), argv + i + 1);
	} else if (strcmp(argv[i], "peer-del") == 0 && i + 1 < argc) {
		struct fpga_peer_cfg zcfg;
		memset(&zcfg, 0, sizeof(zcfg));
		zcfg.peer_id = (uint8_t)strtoul(argv[i + 1], NULL, 0);
		ret = fpga_peer_write(fd, &sll, src_mac, dst_mac, &zcfg);
		if (ret == 0) printf("peer-del id=%u OK\n", zcfg.peer_id);
	} else if (strcmp(argv[i], "qos") == 0 && i + 1 < argc) {
		uint32_t val = 0;
		if (ctrl_xfer(fd, &sll, src_mac, dst_mac, CTRL_OP_READ, 0x0004, 0, &val) == 0) {
			uint32_t w = (strcmp(argv[i + 1], "modea") == 0) ? ((val & 0x1fU) | 0x10U) : (val & 0x0fU);
			ret = ctrl_xfer(fd, &sll, src_mac, dst_mac, CTRL_OP_WRITE, 0x0004, w, &val);
			if (ret == 0) printf("qos=%s (CTRL=0x%08x)\n", argv[i + 1], val);
		} else {
			ret = 1;
		}
	} else if (strcmp(argv[i], "clear-stats") == 0) {
		uint32_t val = 0;
		if (ctrl_xfer(fd, &sll, src_mac, dst_mac, CTRL_OP_READ, 0x0004, 0, &val) == 0) {
			uint32_t w = (val & 0x1fU) | (1U << 31);
			ret = ctrl_xfer(fd, &sll, src_mac, dst_mac, CTRL_OP_WRITE, 0x0004, w, &val);
			if (ret == 0)
				printf("Stats cleared (CTRL=0x%08x)\n", val);
		} else {
			ret = 1;
		}
	} else {
		print_usage(argv[0]);
		ret = 2;
	}

	close(fd);
	return ret;
}
