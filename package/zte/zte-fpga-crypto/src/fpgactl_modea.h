/* SPDX-License-Identifier: MIT
 * Milestone 4 Mode A (4-VLAN NPU Zero-CPU WireGuard / SS-2022 Hardware Tunnel)
 * control-plane commands for fpgactl over EtherType 0x88B6.
 */
#ifndef FPGACTL_MODEA_H
#define FPGACTL_MODEA_H

struct fpga_peer_cfg {
	uint8_t  peer_id;
	uint8_t  valid;
	uint8_t  proto;      /* 0 = WireGuard Type-4, 1 = SS-2022 AEAD-UDP */
	uint8_t  pad16_en;
	uint8_t  replay_en;
	uint16_t enc_key_id;
	uint16_t dec_key_id;
	uint16_t enc_in_vid;
	uint16_t enc_out_vid;
	uint16_t dec_in_vid;
	uint16_t dec_out_vid;
	uint8_t  wan_mac[6];
	uint8_t  fpga_mac[6];
	uint8_t  lan_mac[6];
	uint32_t src_ip;     /* host byte order */
	uint32_t dst_ip;     /* host byte order */
	uint16_t src_port;
	uint16_t dst_port;
	uint64_t tx_sid;
	uint64_t rx_sid;
	uint32_t nonce_pfx;
	uint32_t init_cnt;
};

static int parse_ip_port(const char *s, uint32_t *ip_be_val, uint16_t *port_val)
{
	char buf[64];
	char *colon;
	struct in_addr ina;
	unsigned long p;

	if (strlen(s) >= sizeof(buf))
		return -1;
	strcpy(buf, s);
	colon = strchr(buf, ':');
	if (!colon)
		return -1;
	*colon++ = '\0';
	if (inet_pton(AF_INET, buf, &ina) != 1)
		return -1;
	p = strtoul(colon, NULL, 0);
	if (p > 65535UL)
		return -1;
	*ip_be_val = ntohl(ina.s_addr);
	*port_val  = (uint16_t)p;
	return 0;
}

static uint32_t pack_be32(const uint8_t *b)
{
	return ((uint32_t)b[0] << 24) | ((uint32_t)b[1] << 16) |
	       ((uint32_t)b[2] << 8)  | ((uint32_t)b[3]);
}
static int fpga_peer_write(int fd, const struct sockaddr_ll *sll,
			   const uint8_t src_mac[6], const uint8_t dst_mac[6],
			   const struct fpga_peer_cfg *p)
{
	uint32_t w[16], rval = 0, ctrl_w;
	unsigned int k;

	if (p->peer_id > 3U || p->enc_key_id > 511U || p->dec_key_id > 511U)
		return -1;
	w[0]  = pack_be32(p->wan_mac);
	w[1]  = ((uint32_t)p->wan_mac[4] << 24) | ((uint32_t)p->wan_mac[5] << 16) |
		((uint32_t)p->fpga_mac[0] << 8) | (uint32_t)p->fpga_mac[1];
	w[2]  = pack_be32(p->fpga_mac + 2);
	w[3]  = pack_be32(p->lan_mac);
	w[4]  = ((uint32_t)p->lan_mac[4] << 24) | ((uint32_t)p->lan_mac[5] << 16);
	w[5]  = p->src_ip;
	w[6]  = p->dst_ip;
	w[7]  = ((uint32_t)p->src_port << 16) | (uint32_t)p->dst_port;
	w[8]  = (((uint32_t)p->enc_in_vid & 0xfffU) << 16) | ((uint32_t)p->enc_out_vid & 0xfffU);
	w[9]  = (((uint32_t)p->dec_in_vid & 0xfffU) << 16) | ((uint32_t)p->dec_out_vid & 0xfffU);
	w[10] = (uint32_t)(p->tx_sid >> 32);
	w[11] = (uint32_t)(p->tx_sid & 0xffffffffULL);
	w[12] = (uint32_t)(p->rx_sid >> 32);
	w[13] = (uint32_t)(p->rx_sid & 0xffffffffULL);
	w[14] = p->nonce_pfx;
	w[15] = p->init_cnt & 0x03ffffffU;

	for (k = 0; k < 16U; k++) {
		if (ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_WRITE,
			      (uint16_t)(0x0300U + k * 4U), w[k], &rval) != 0)
			return -1;
	}
	ctrl_w = (1U << 31) |
		 (((uint32_t)p->dec_key_id & 0x1ffU) << 17) |
		 (((uint32_t)p->enc_key_id & 0x1ffU) << 8)  |
		 ((uint32_t)(p->replay_en ? 1U : 0U) << 5)  |
		 ((uint32_t)(p->pad16_en  ? 1U : 0U) << 4)  |
		 ((uint32_t)(p->proto     ? 1U : 0U) << 3)  |
		 ((uint32_t)(p->valid     ? 1U : 0U) << 2)  |
		 ((uint32_t)p->peer_id & 0x3U);
	return ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_WRITE, 0x0340U, ctrl_w, &rval);
}

static int parse_vids4(const char *s, uint16_t v[4])
{
	unsigned int a, b, c, d;
	if (sscanf(s, "%u,%u,%u,%u", &a, &b, &c, &d) != 4)
		return -1;
	if (a > 4094U || b > 4094U || c > 4094U || d > 4094U)
		return -1;
	v[0] = (uint16_t)a; v[1] = (uint16_t)b;
	v[2] = (uint16_t)c; v[3] = (uint16_t)d;
	return 0;
}
static int cmd_peer_set(int fd, const struct sockaddr_ll *sll,
			const uint8_t src_mac[6], const uint8_t dst_mac[6],
			int argc, char **argv)
{
	struct fpga_peer_cfg cfg;
	uint16_t vids[4];
	int i;

	if (argc < 2)
		return 2;
	memset(&cfg, 0, sizeof(cfg));
	cfg.peer_id    = (uint8_t)strtoul(argv[0], NULL, 0);
	cfg.valid      = 1U;
	cfg.replay_en  = 1U;
	cfg.enc_in_vid = 100U; cfg.enc_out_vid = 102U;
	cfg.dec_in_vid = 101U; cfg.dec_out_vid = 103U;
	memcpy(cfg.fpga_mac, dst_mac, 6);
	if (strcmp(argv[1], "wg") == 0) {
		cfg.proto = 0U; cfg.pad16_en = 1U;
	} else if (strcmp(argv[1], "ss2022") == 0) {
		cfg.proto = 1U; cfg.pad16_en = 0U;
	} else {
		fprintf(stderr, "ERROR: proto must be wg|ss2022\n");
		return 2;
	}
	for (i = 2; i < argc; i++) {
		if (strcmp(argv[i], "--ekey") == 0 && i + 1 < argc)
			cfg.enc_key_id = (uint16_t)strtoul(argv[++i], NULL, 0);
		else if (strcmp(argv[i], "--dkey") == 0 && i + 1 < argc)
			cfg.dec_key_id = (uint16_t)strtoul(argv[++i], NULL, 0);
		else if (strcmp(argv[i], "--src") == 0 && i + 1 < argc) {
			if (parse_ip_port(argv[++i], &cfg.src_ip, &cfg.src_port) != 0) return 2;
		} else if (strcmp(argv[i], "--dst") == 0 && i + 1 < argc) {
			if (parse_ip_port(argv[++i], &cfg.dst_ip, &cfg.dst_port) != 0) return 2;
		} else if (strcmp(argv[i], "--wan-mac") == 0 && i + 1 < argc) {
			if (parse_mac(argv[++i], cfg.wan_mac) != 0) return 2;
		} else if (strcmp(argv[i], "--lan-mac") == 0 && i + 1 < argc) {
			if (parse_mac(argv[++i], cfg.lan_mac) != 0) return 2;
		} else if (strcmp(argv[i], "--vids") == 0 && i + 1 < argc) {
			if (parse_vids4(argv[++i], vids) != 0) return 2;
			cfg.enc_in_vid = vids[0]; cfg.enc_out_vid = vids[1];
			cfg.dec_in_vid = vids[2]; cfg.dec_out_vid = vids[3];
		} else if (strcmp(argv[i], "--tsid") == 0 && i + 1 < argc)
			cfg.tx_sid = strtoull(argv[++i], NULL, 0);
		else if (strcmp(argv[i], "--rsid") == 0 && i + 1 < argc)
			cfg.rx_sid = strtoull(argv[++i], NULL, 0);
		else if (strcmp(argv[i], "--npfx") == 0 && i + 1 < argc)
			cfg.nonce_pfx = (uint32_t)strtoul(argv[++i], NULL, 0);
		else if (strcmp(argv[i], "--cnt") == 0 && i + 1 < argc)
			cfg.init_cnt = (uint32_t)strtoul(argv[++i], NULL, 0);
		else if (strcmp(argv[i], "--pad16") == 0 && i + 1 < argc)
			cfg.pad16_en = (uint8_t)strtoul(argv[++i], NULL, 0);
		else if (strcmp(argv[i], "--replay") == 0 && i + 1 < argc)
			cfg.replay_en = (uint8_t)strtoul(argv[++i], NULL, 0);
		else
			return 2;
	}
	if (fpga_peer_write(fd, sll, src_mac, dst_mac, &cfg) != 0)
		return 1;
	printf("peer-set id=%u proto=%s vids=%u->%u/%u->%u ekey=%u dkey=%u OK\n",
	       cfg.peer_id, cfg.proto ? "ss2022" : "wg",
	       cfg.enc_in_vid, cfg.enc_out_vid, cfg.dec_in_vid, cfg.dec_out_vid,
	       cfg.enc_key_id, cfg.dec_key_id);
	return 0;
}

#endif /* FPGACTL_MODEA_H */
