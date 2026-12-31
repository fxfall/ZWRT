/* SPDX-License-Identifier: MIT
 * Fast JSON telemetry & Slot-511 non-disruptive hardware KAT self-test for LuCI rpcd.
 */
#ifndef FPGACTL_JSON_H
#define FPGACTL_JSON_H

static void read_sysfs_line(const char *path, char *out, size_t cap, const char *defval)
{
	FILE *f = fopen(path, "r");
	size_t n;
	if (!f) {
		snprintf(out, cap, "%s", defval);
		return;
	}
	if (!fgets(out, (int)cap, f)) {
		fclose(f);
		snprintf(out, cap, "%s", defval);
		return;
	}
	fclose(f);
	n = strlen(out);
	while (n > 0 && (out[n - 1] == '\n' || out[n - 1] == '\r' || out[n - 1] == ' '))
		out[--n] = '\0';
}

static unsigned long long read_sysfs_ull(const char *path)
{
	char buf[64];
	read_sysfs_line(path, buf, sizeof(buf), "0");
	return strtoull(buf, NULL, 0);
}

static void json_print_escaped(const char *s)
{
	const unsigned char *p = (const unsigned char *)s;
	putchar('"');
	while (*p) {
		if (*p == '"' || *p == '\\') { putchar('\\'); putchar(*p); }
		else if (*p >= 0x20) putchar(*p);
		p++;
	}
	putchar('"');
}

struct kat_vec16 {
	uint8_t  alg;
	size_t   klen;
	uint8_t  key[32];
	uint32_t nonce[3];
	uint32_t aad[4];
	uint32_t pt[4];
	uint32_t ct[4];
	uint32_t tag[4];
};

static int kat_run_vec(int fd, const struct sockaddr_ll *sll,
		       const uint8_t src_mac[6], const uint8_t dst_mac[6],
		       const struct kat_vec16 *v, int *tamper_ok)
{
	uint32_t rval = 0, st = 0, dout[4], tout[4];
	int k, poll;

	if (fpga_key_write(fd, sll, src_mac, dst_mac, 511U, v->alg, 1, v->key, v->klen) != 0)
		return -1;
	for (k = 0; k < 3; k++)
		if (ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_WRITE, (uint16_t)(0x0204U + k * 4U), v->nonce[k], &rval) != 0)
			return -1;
	for (k = 0; k < 4; k++) {
		if (ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_WRITE, (uint16_t)(0x0210U + k * 4U), v->aad[k], &rval) != 0 ||
		    ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_WRITE, (uint16_t)(0x0220U + k * 4U), v->pt[k], &rval) != 0)
			return -1;
	}
	/* 1. Encrypt: key_id=511, decrypt=0, has_aad=1 (bit10), has_data=1 (bit11), start=bit31 */
	if (ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_WRITE, 0x0200U, (1U << 31) | (3U << 10) | 511U, &rval) != 0)
		return -1;
	for (poll = 0; poll < 16; poll++) {
		if (ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_READ, 0x0260U, 0, &st) != 0)
			return -1;
		if (st & 2U) break;
	}
	if (!(st & 2U)) return -1;
	for (k = 0; k < 4; k++) {
		if (ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_READ, (uint16_t)(0x0240U + k * 4U), 0, &dout[k]) != 0 ||
		    ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_READ, (uint16_t)(0x0250U + k * 4U), 0, &tout[k]) != 0)
			return -1;
		if (dout[k] != v->ct[k] || tout[k] != v->tag[k]) return -1;
	}
	/* 2. Decrypt valid ciphertext + expected tag */
	for (k = 0; k < 4; k++) {
		if (ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_WRITE, (uint16_t)(0x0220U + k * 4U), v->ct[k], &rval) != 0 ||
		    ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_WRITE, (uint16_t)(0x0230U + k * 4U), v->tag[k], &rval) != 0)
			return -1;
	}
	if (ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_WRITE, 0x0200U, (1U << 31) | (3U << 10) | (1U << 9) | 511U, &rval) != 0)
		return -1;
	for (poll = 0; poll < 16; poll++) {
		if (ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_READ, 0x0260U, 0, &st) != 0) return -1;
		if (st & 2U) break;
	}
	if ((st & 6U) != 6U) return -1;
	for (k = 0; k < 4; k++) {
		if (ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_READ, (uint16_t)(0x0240U + k * 4U), 0, &dout[k]) != 0) return -1;
		if (dout[k] != v->pt[k]) return -1;
	}
	/* 3. Tampered tag negative test */
	if (ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_WRITE, 0x023CU, v->tag[3] ^ 1U, &rval) != 0 ||
	    ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_WRITE, 0x0200U, (1U << 31) | (3U << 10) | (1U << 9) | 511U, &rval) != 0)
		return -1;
	for (poll = 0; poll < 16; poll++) {
		if (ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_READ, 0x0260U, 0, &st) != 0) return -1;
		if (st & 2U) break;
	}
	if (!(st & 2U) || (st & 4U) != 0U) return -1;
	*tamper_ok = 1;
	return 0;
}

static int run_kat_json(const char *iface, const uint8_t dst_mac[6])
{
	static const struct kat_vec16 vecs[3] = {
		{ 0, 16, { 0xfe, 0xff, 0xe9, 0x92, 0x86, 0x65, 0x73, 0x1c, 0x6d, 0x6a, 0x8f, 0x94, 0x67, 0x30, 0x83, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00 }, { 0xcafebabeU, 0xfacedbadU, 0xdecaf888U }, { 0xfeedfaceU, 0xdeadbeefU, 0xfeedfaceU, 0xdeadbeefU }, { 0xd9313225U, 0xf88406e5U, 0xa55909c5U, 0xaff5269aU }, { 0x42831ec2U, 0x21777424U, 0x4b7221b7U, 0x84d0d49cU }, { 0x803a1770U, 0x9e281bcbU, 0xd7e920f1U, 0x3cf41505U } },
		{ 1, 32, { 0xfe, 0xff, 0xe9, 0x92, 0x86, 0x65, 0x73, 0x1c, 0x6d, 0x6a, 0x8f, 0x94, 0x67, 0x30, 0x83, 0x08, 0xfe, 0xff, 0xe9, 0x92, 0x86, 0x65, 0x73, 0x1c, 0x6d, 0x6a, 0x8f, 0x94, 0x67, 0x30, 0x83, 0x08 }, { 0xcafebabeU, 0xfacedbadU, 0xdecaf888U }, { 0xfeedfaceU, 0xdeadbeefU, 0xfeedfaceU, 0xdeadbeefU }, { 0xd9313225U, 0xf88406e5U, 0xa55909c5U, 0xaff5269aU }, { 0x522dc1f0U, 0x99567d07U, 0xf47f37a3U, 0x2a84427dU }, { 0x03a2864bU, 0xe371e377U, 0x53a80e8eU, 0x240ff2f0U } },
		{ 2, 32, { 0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x8b, 0x8c, 0x8d, 0x8e, 0x8f, 0x90, 0x91, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0x9b, 0x9c, 0x9d, 0x9e, 0x9f }, { 0xcafebabeU, 0xfacedbadU, 0xdecaf888U }, { 0xfeedfaceU, 0xdeadbeefU, 0xfeedfaceU, 0xdeadbeefU }, { 0xd9313225U, 0xf88406e5U, 0xa55909c5U, 0xaff5269aU }, { 0x7e2b1e46U, 0xc6feebfbU, 0x9f498192U, 0xe7b1c754U }, { 0x3d0de3b3U, 0x1fd39afaU, 0x67f48464U, 0x47a36dcbU } },
	};
	struct sockaddr_ll sll;
	struct timeval tv = { .tv_sec = 0, .tv_usec = 200000 };
	uint8_t src_mac[6];
	int fd, ok[3] = {0, 0, 0}, t_ok[3] = {0, 0, 0}, all_ok, idx;
	uint64_t t0 = now_ns(), dt_us;

	fd = open_raw_sock(iface, ETH_TYPE_CTRL, &sll, src_mac);
	if (fd < 0) {
		printf("{\"ok\":false,\"error\":\"cannot open %s raw socket\"}\n", iface);
		return 1;
	}
	(void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
	for (idx = 0; idx < 3; idx++) {
		if (kat_run_vec(fd, &sll, src_mac, dst_mac, &vecs[idx], &t_ok[idx]) == 0)
			ok[idx] = 1;
	}
	(void)fpga_key_write(fd, &sll, src_mac, dst_mac, 511U, 0, 0, NULL, 0);
	close(fd);
	dt_us = (now_ns() - t0) / 1000ULL;
	all_ok = ok[0] && ok[1] && ok[2] && t_ok[0] && t_ok[1] && t_ok[2];
	printf("{\"ok\":%s,\"elapsed_us\":%llu,\"aes128_ok\":%s,\"aes256_ok\":%s,\"chacha20_ok\":%s,\"tamper_reject_ok\":%s}\n",
	       all_ok ? "true" : "false", (unsigned long long)dt_us,
	       ok[0] ? "true" : "false", ok[1] ? "true" : "false", ok[2] ? "true" : "false",
	       (t_ok[0] && t_ok[1] && t_ok[2]) ? "true" : "false");
	return all_ok ? 0 : 1;
}

static int run_status_json(const char *iface, const uint8_t dst_mac[6])
{
	char mode[32], state[32], vendor[32], fw[64], oper[32], mac_s[32], pbuf[128];
	unsigned long long carrier, mtu, net_rxb, net_txb, net_rxp, net_txp;
	uint32_t rv[21];
	static const uint16_t addrs[21] = {
		0x0000, 0x0004, 0x0008, 0x000C, 0x0010, 0x0014, 0x0018, 0x001C,
		0x0024, 0x0028, 0x002C, 0x0030, 0x0034, 0x0038, 0x003C, 0x0040,
		0x0044, 0x0048, 0x004C, 0x0050, 0x0054
	};
	int reg_ok = 0, fd = -1, k;

	memset(rv, 0, sizeof(rv));
	read_sysfs_line("/sys/class/misc/peripheral/device/fpga_mode", mode, sizeof(mode), "unknown");
	read_sysfs_line("/sys/class/misc/peripheral/device/fpga_state", state, sizeof(state), "absent");
	read_sysfs_line("/sys/class/misc/peripheral/device/fpga_vendor", vendor, sizeof(vendor), "none");
	read_sysfs_line("/sys/class/misc/peripheral/device/fpga_firmware", fw, sizeof(fw), "none");
	snprintf(pbuf, sizeof(pbuf), "/sys/class/net/%s/operstate", iface);
	read_sysfs_line(pbuf, oper, sizeof(oper), "down");
	snprintf(pbuf, sizeof(pbuf), "/sys/class/net/%s/address", iface);
	read_sysfs_line(pbuf, mac_s, sizeof(mac_s), "00:00:00:00:00:00");
	snprintf(pbuf, sizeof(pbuf), "/sys/class/net/%s/carrier", iface);
	carrier = read_sysfs_ull(pbuf);
	snprintf(pbuf, sizeof(pbuf), "/sys/class/net/%s/mtu", iface);
	mtu = read_sysfs_ull(pbuf);
	snprintf(pbuf, sizeof(pbuf), "/sys/class/net/%s/statistics/rx_bytes", iface);
	net_rxb = read_sysfs_ull(pbuf);
	snprintf(pbuf, sizeof(pbuf), "/sys/class/net/%s/statistics/tx_bytes", iface);
	net_txb = read_sysfs_ull(pbuf);
	snprintf(pbuf, sizeof(pbuf), "/sys/class/net/%s/statistics/rx_packets", iface);
	net_rxp = read_sysfs_ull(pbuf);
	snprintf(pbuf, sizeof(pbuf), "/sys/class/net/%s/statistics/tx_packets", iface);
	net_txp = read_sysfs_ull(pbuf);

	/* Aggregate zero-copy /dev/zte-fpga-crypto fastpath bytes & frames (bypasses sk_buff netdev stats) */
	{
		int afd = open("/dev/zte-fpga-crypto", O_RDONLY | O_CLOEXEC);
		if (afd >= 0) {
			struct zte_fpga_info_u ainfo;
			memset(&ainfo, 0, sizeof(ainfo));
			if (ioctl(afd, ZTE_FPGA_IOC_GET_INFO_U, &ainfo) == 0) {
				unsigned long long tx_wire = (unsigned long long)ainfo.total_bytes +
					(unsigned long long)ainfo.tx_frames * 22ULL +
					(unsigned long long)ainfo.total_jobs * 40ULL;
				unsigned long long rx_wire = (unsigned long long)ainfo.total_bytes +
					(unsigned long long)ainfo.rx_frames * 22ULL +
					(unsigned long long)ainfo.total_jobs * 40ULL;
				net_txb += tx_wire;
				net_rxb += rx_wire;
				net_txp += (unsigned long long)ainfo.tx_frames;
				net_rxp += (unsigned long long)ainfo.rx_frames;
			}
			close(afd);
		}
	}

	if (carrier == 1ULL && strcmp(mode, "olt") != 0) {
		struct sockaddr_ll sll;
		struct timeval tv = { .tv_sec = 0, .tv_usec = 120000 };
		uint8_t src_mac[6];
		fd = open_raw_sock(iface, ETH_TYPE_CTRL, &sll, src_mac);
		if (fd >= 0) {
			(void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
			if (ctrl_xfer(fd, &sll, src_mac, dst_mac, CTRL_OP_READ, 0x0000U, 0, &rv[0]) == 0 &&
			    (rv[0] & 0xffff0000U) == 0xa7e50000U) {
				reg_ok = 1;
				for (k = 1; k < 21; k++)
					(void)ctrl_xfer(fd, &sll, src_mac, dst_mac, CTRL_OP_READ, addrs[k], 0, &rv[k]);
			}
			close(fd);
		}
	}

	printf("{\"iface\":"); json_print_escaped(iface);
	printf(",\"if_mac\":"); json_print_escaped(mac_s);
	printf(",\"operstate\":"); json_print_escaped(oper);
	printf(",\"carrier\":%llu,\"mtu\":%llu", carrier, mtu);
	printf(",\"net_rx_bytes\":%llu,\"net_tx_bytes\":%llu,\"net_rx_packets\":%llu,\"net_tx_packets\":%llu",
	       net_rxb, net_txb, net_rxp, net_txp);
	printf(",\"driver_mode\":"); json_print_escaped(mode);
	printf(",\"driver_state\":"); json_print_escaped(state);
	printf(",\"driver_vendor\":"); json_print_escaped(vendor);
	printf(",\"driver_firmware\":"); json_print_escaped(fw);
	printf(",\"mgmt_online\":%s,\"magic_ver\":\"0x%08x\",\"crypto_cap\":\"0x%08x\"",
	       reg_ok ? "true" : "false", rv[0], rv[11]);
	printf(",\"ctrl_raw\":\"0x%08x\",\"status_raw\":\"0x%08x\"", rv[1], rv[2]);
	printf(",\"gtp_link\":%s,\"mode_b_en\":%s,\"mode_a_en\":%s,\"qos\":\"%s\"",
	       (rv[2] & 1U) ? "true" : "false", (rv[1] & 4U) ? "true" : "false",
	       (rv[1] & 8U) ? "true" : "false", (rv[1] & 16U) ? "modea" : "rr");
	printf(",\"rx_frames\":%u,\"tx_frames\":%u,\"crc_err\":%u,\"ctrl_frames\":%u",
	       rv[4], rv[5], rv[6], rv[7]);
	printf(",\"aes_blocks\":%u,\"chacha_blocks\":%u,\"auth_fail\":%u",
	       rv[8], rv[9], rv[10]);
	printf(",\"mb_rx_frames\":%u,\"mb_tx_frames\":%u,\"mb_ops_done\":%u,\"mb_drops\":%u",
	       rv[3], rv[12], rv[13], rv[14]);
	printf(",\"ma_enc_pkts\":%u,\"ma_dec_pkts\":%u,\"ma_auth_drops\":%u,\"ma_replay_drops\":%u,\"ma_proto_drops\":%u,\"ma_peer_mask\":%u}\n",
	       rv[15], rv[16], rv[17], rv[18], rv[19], rv[20] & 0x0fU);
	return 0;
}

#endif /* FPGACTL_JSON_H */
