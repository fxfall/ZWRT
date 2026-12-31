/* SPDX-License-Identifier: MIT
 * Mode B (0x88B5 / 0xF701) helpers for host/fpgactl.c.
 */
#ifndef FPGACTL_MODEB_H
#define FPGACTL_MODEB_H

static int parse_hex_bytes(const char *s, uint8_t *out, size_t max_len, size_t *out_len)
{
	size_t n = strlen(s), i;
	if (n == 0 || (n & 1U) || (n / 2U) > max_len)
		return -1;
	for (i = 0; i < n / 2U; i++) {
		unsigned int v;
		if (sscanf(s + i * 2U, "%2x", &v) != 1)
			return -1;
		out[i] = (uint8_t)v;
	}
	*out_len = n / 2U;
	return 0;
}

static int parse_alg(const char *s, uint8_t *alg, size_t *key_len)
{
	if (strcmp(s, "aes128") == 0)        { *alg = 0; *key_len = 16; return 0; }
	if (strcmp(s, "aes256") == 0)        { *alg = 1; *key_len = 32; return 0; }
	if (strcmp(s, "chacha20") == 0 ||
	    strcmp(s, "chacha20poly1305") == 0) { *alg = 2; *key_len = 32; return 0; }
	return -1;
}

static int fpga_key_write(int fd, const struct sockaddr_ll *sll,
			  const uint8_t src_mac[6], const uint8_t dst_mac[6],
			  uint16_t slot, uint8_t alg, int valid,
			  const uint8_t *key, size_t key_len)
{
	uint8_t kbuf[32];
	uint32_t rval = 0, meta;
	int i;

	if (slot >= 512U || alg > 2U || key_len > 32U)
		return -1;
	memset(kbuf, 0, sizeof(kbuf));
	if (key && key_len > 0)
		memcpy(kbuf, key, key_len);
	for (i = 0; i < 8; i++) {
		uint32_t w = ((uint32_t)kbuf[i * 4] << 24) |
			     ((uint32_t)kbuf[i * 4 + 1] << 16) |
			     ((uint32_t)kbuf[i * 4 + 2] << 8) |
			     ((uint32_t)kbuf[i * 4 + 3]);
		if (ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_WRITE,
			      (uint16_t)(0x0100U + i * 4U), w, &rval) != 0)
			return -1;
	}
	meta = 0x80000000U | (valid ? (1U << 12) : 0U) |
	       ((uint32_t)alg << 9) | (uint32_t)(slot & 0x1ffU);
	return ctrl_xfer(fd, sll, src_mac, dst_mac, CTRL_OP_WRITE, 0x0120U, meta, &rval);
}

static size_t mb_put_job(uint8_t *buf, size_t off, uint16_t key_id, uint8_t alg,
			 uint8_t decrypt, const uint8_t nonce[12],
			 const uint8_t *aad, uint16_t aad_len,
			 const uint8_t *data, uint16_t data_len,
			 const uint8_t tag[16], uint32_t ctx)
{
	uint8_t op = (uint8_t)(((decrypt ? 1U : 0U) << 7) | (alg & 0x0fU));
	size_t pad = (size_t)((-(int)(aad_len + data_len)) & 7);

	buf[off + 0] = (uint8_t)(key_id >> 8);
	buf[off + 1] = (uint8_t)(key_id & 0xffU);
	buf[off + 2] = op;
	buf[off + 3] = 0x00;
	buf[off + 4] = (uint8_t)(aad_len >> 8);
	buf[off + 5] = (uint8_t)(aad_len & 0xffU);
	buf[off + 6] = (uint8_t)(data_len >> 8);
	buf[off + 7] = (uint8_t)(data_len & 0xffU);
	memcpy(buf + off + 8, nonce, 12);
	buf[off + 20] = (uint8_t)(ctx >> 24);
	buf[off + 21] = (uint8_t)(ctx >> 16);
	buf[off + 22] = (uint8_t)(ctx >> 8);
	buf[off + 23] = (uint8_t)(ctx & 0xffU);
	off += 24;
	if (aad_len > 0) { memcpy(buf + off, aad, aad_len); off += aad_len; }
	if (data_len > 0) { memcpy(buf + off, data, data_len); off += data_len; }
	if (tag) memcpy(buf + off, tag, 16);
	else     memset(buf + off, 0, 16);
	off += 16;
	if (pad > 0) { memset(buf + off, 0, pad); off += pad; }
	return off;
}

static size_t mb_init_frame(uint8_t *buf, const uint8_t dst_mac[6],
			    const uint8_t src_mac[6], uint16_t batch_id,
			    uint8_t job_count)
{
	memcpy(buf, dst_mac, 6);
	memcpy(buf + 6, src_mac, 6);
	buf[12] = (uint8_t)(ETH_TYPE_DATA >> 8);
	buf[13] = (uint8_t)(ETH_TYPE_DATA & 0xffU);
	buf[14] = (uint8_t)(CTRL_MAGIC >> 8);
	buf[15] = (uint8_t)(CTRL_MAGIC & 0xffU);
	buf[16] = (uint8_t)(batch_id >> 8);
	buf[17] = (uint8_t)(batch_id & 0xffU);
	buf[18] = job_count;
	buf[19] = 0x00;
	buf[20] = 0x00;
	buf[21] = 0x00;
	return 22;
}

static int run_modeb_selftest(const char *iface, const uint8_t dst_mac[6])
{
	static const uint8_t k_a128[16] = {
		0xfe,0xff,0xe9,0x92,0x86,0x65,0x73,0x1c,
		0x6d,0x6a,0x8f,0x94,0x67,0x30,0x83,0x08
	};
	static const uint8_t nonce[12] = {
		0xca,0xfe,0xba,0xbe,0xfa,0xce,0xdb,0xad,0xde,0xca,0xf8,0x88
	};
	static const uint8_t aad[13] = { 1,2,3,4,5,6,7,8,9,10,11,12,13 };
	uint8_t pt[64], tx[MAX_FRAME_LEN], rx[2048], src_mac[6];
	struct sockaddr_ll sll, sll_tx;
	size_t flen, j;
	ssize_t n;
	int cfd, dfd, rc = 1;
	uint32_t ver = 0, cap = 0;

	cfd = open_raw_sock(iface, ETH_TYPE_CTRL, &sll, src_mac);
	if (cfd < 0) return 1;
	if (ctrl_xfer(cfd, &sll, src_mac, dst_mac, CTRL_OP_READ, 0x0000, 0, &ver) != 0 ||
	    ctrl_xfer(cfd, &sll, src_mac, dst_mac, CTRL_OP_READ, 0x0030, 0, &cap) != 0) {
		close(cfd);
		return 1;
	}
	printf("modeb-selftest: MAGIC_VER=0x%08x CRYPTO_CAP=0x%08x\n", ver, cap);
	if (ver != 0xa7e50003U && ver != 0xa7e50004U) {
		fprintf(stderr, "ERROR: expected M3/M4 MAGIC_VER 0xa7e50003..4 (got 0x%08x)\n", ver);
		close(cfd);
		return 1;
	}
	if (fpga_key_write(cfd, &sll, src_mac, dst_mac, 0, 0, 1, k_a128, 16) != 0) {
		close(cfd);
		return 1;
	}
	close(cfd);

	dfd = open_raw_sock(iface, ETH_TYPE_DATA, &sll, src_mac);
	if (dfd < 0) return 1;
	sll_tx = sll;
	memcpy(sll_tx.sll_addr, dst_mac, 6);
	for (j = 0; j < sizeof(pt); j++) pt[j] = (uint8_t)j;

	/* 1. Encrypt -> Decrypt roundtrip */
	flen = mb_init_frame(tx, dst_mac, src_mac, 0x0101, 1);
	flen = mb_put_job(tx, flen, 0, 0, 0, nonce, aad, 13, pt, 64, NULL, 0x11223344U);
	if (sendto(dfd, tx, flen, 0, (struct sockaddr *)&sll_tx, sizeof(sll_tx)) != (ssize_t)flen)
		goto out;
	n = recv(dfd, rx, sizeof(rx), 0);
	if (n != (ssize_t)flen || (rx[19] & 0x80U) == 0 || rx[25] != 0) {
		fprintf(stderr, "FAIL: encrypt reply len=%zd flags=0x%02x status=0x%02x\n",
			n, n > 19 ? rx[19] : 0, n > 25 ? rx[25] : 0);
		goto out;
	}
	/* 2. Decrypt valid CT+Tag */
	flen = mb_init_frame(tx, dst_mac, src_mac, 0x0102, 1);
	flen = mb_put_job(tx, flen, 0, 0, 1, nonce, aad, 13, rx + 59, 64, rx + 123, 0x11223345U);
	if (sendto(dfd, tx, flen, 0, (struct sockaddr *)&sll_tx, sizeof(sll_tx)) != (ssize_t)flen)
		goto out;
	n = recv(dfd, rx, sizeof(rx), 0);
	if (n != (ssize_t)flen || rx[25] != 0 || memcmp(rx + 59, pt, 64) != 0) {
		fprintf(stderr, "FAIL: decrypt roundtrip mismatch (status=0x%02x)\n", n > 25 ? rx[25] : 0);
		goto out;
	}
	/* 3. Tampered tag negative test */
	tx[123] ^= 0x01U;
	tx[17] = 0x03;
	if (sendto(dfd, tx, flen, 0, (struct sockaddr *)&sll_tx, sizeof(sll_tx)) != (ssize_t)flen)
		goto out;
	n = recv(dfd, rx, sizeof(rx), 0);
	if (n != (ssize_t)flen || rx[25] != 0x01) {
		fprintf(stderr, "FAIL: tampered tag expected status=0x01 got 0x%02x\n", n > 25 ? rx[25] : 0);
		goto out;
	}
	for (j = 0; j < 80; j++) {
		if (rx[59 + j] != 0) {
			fprintf(stderr, "FAIL: tampered tag leaked byte at offset %zu\n", j);
			goto out;
		}
	}
	printf("modeb-selftest: PASS (encrypt, decrypt, tampered-tag reject + zero-leak)\n");
	rc = 0;
out:
	close(dfd);
	return rc;
}

static int run_modeb_bench(const char *iface, const uint8_t dst_mac[6],
			   const char *alg_name, unsigned int payload_len,
			   unsigned int batch_jobs, unsigned int frames)
{
	uint8_t alg = 0, key[32], nonce[12], pt[1860], src_mac[6];
	uint8_t tx_buf[4][MAX_FRAME_LEN], rx_buf[4][2048];
	struct sockaddr_ll sll, sll_tx;
	struct iovec tx_iov[4], rx_iov[4];
	struct mmsghdr tx_msg[4], rx_msg[4];
	size_t key_len = 0, flen = 0;
	unsigned int sent = 0, recvd = 0, bad = 0, k;
	uint64_t t0, t1;
	double sec, mbps, ops_s;
	int cfd, dfd;

	if (parse_alg(alg_name, &alg, &key_len) != 0) {
		fprintf(stderr, "ERROR: unknown alg '%s' (use aes128|aes256|chacha20)\n", alg_name);
		return 2;
	}
	if (batch_jobs < 1 || batch_jobs > 32) {
		fprintf(stderr, "ERROR: batch_jobs must be 1..32\n");
		return 2;
	}
	memset(key, 0x42, sizeof(key));
	memset(nonce, 0x11, sizeof(nonce));
	memset(pt, 0x5a, payload_len <= sizeof(pt) ? payload_len : sizeof(pt));

	/* Check frame fits inside MAX_FRAME_LEN */
	{
		size_t pad = (size_t)((-(int)payload_len) & 7);
		size_t need = 22U + (size_t)batch_jobs * (24U + payload_len + 16U + pad);
		if (need > MAX_FRAME_LEN) {
			fprintf(stderr, "ERROR: batch frame size %zu exceeds %u\n", need, MAX_FRAME_LEN);
			return 2;
		}
	}

	cfd = open_raw_sock(iface, ETH_TYPE_CTRL, &sll, src_mac);
	if (cfd < 0) return 1;
	if (fpga_key_write(cfd, &sll, src_mac, dst_mac, 0, alg, 1, key, key_len) != 0) {
		close(cfd);
		return 1;
	}
	close(cfd);

	dfd = open_raw_sock(iface, ETH_TYPE_DATA, &sll, src_mac);
	if (dfd < 0) return 1;
	sll_tx = sll;
	memcpy(sll_tx.sll_addr, dst_mac, 6);

	for (k = 0; k < 4; k++) {
		unsigned int j;
		flen = mb_init_frame(tx_buf[k], dst_mac, src_mac, (uint16_t)k, (uint8_t)batch_jobs);
		for (j = 0; j < batch_jobs; j++)
			flen = mb_put_job(tx_buf[k], flen, 0, alg, 0, nonce, NULL, 0,
					  pt, (uint16_t)payload_len, NULL, j);
		memset(&tx_msg[k], 0, sizeof(tx_msg[k]));
		tx_iov[k].iov_base = tx_buf[k];
		tx_iov[k].iov_len  = flen;
		tx_msg[k].msg_hdr.msg_name    = &sll_tx;
		tx_msg[k].msg_hdr.msg_namelen = sizeof(sll_tx);
		tx_msg[k].msg_hdr.msg_iov     = &tx_iov[k];
		tx_msg[k].msg_hdr.msg_iovlen  = 1;

		memset(&rx_msg[k], 0, sizeof(rx_msg[k]));
		rx_iov[k].iov_base = rx_buf[k];
		rx_iov[k].iov_len  = sizeof(rx_buf[k]);
		rx_msg[k].msg_hdr.msg_iov    = &rx_iov[k];
		rx_msg[k].msg_hdr.msg_iovlen = 1;
	}

	t0 = now_ns();
	while (sent < frames) {
		unsigned int win = frames - sent;
		int ns, nr;
		if (win > 4U) win = 4U; /* respect 4-slot FPGA RX ring */
		for (k = 0; k < win; k++) {
			uint16_t bid = (uint16_t)(sent + k);
			tx_buf[k][16] = (uint8_t)(bid >> 8);
			tx_buf[k][17] = (uint8_t)(bid & 0xffU);
		}
		ns = sendmmsg(dfd, tx_msg, win, 0);
		if (ns <= 0) { perror("sendmmsg"); break; }
		sent += (unsigned int)ns;
		nr = recvmmsg(dfd, rx_msg, (unsigned int)ns, 0, NULL);
		if (nr < 0) { perror("recvmmsg"); break; }
		for (k = 0; k < (unsigned int)nr; k++) {
			if (rx_msg[k].msg_len != (unsigned int)flen || (rx_buf[k][19] & 0x80U) == 0)
				bad++;
			else
				recvd++;
		}
	}
	t1 = now_ns();
	close(dfd);

	sec = (double)(t1 - t0) / 1e9;
	ops_s = sec > 0.0 ? ((double)recvd * (double)batch_jobs) / sec : 0.0;
	mbps = sec > 0.0 ? ((double)recvd * (double)batch_jobs * (double)payload_len * 8.0) / (sec * 1e6) : 0.0;
	printf("modeb-bench: alg=%s payload=%uB batch=%u frame=%zuB ok=%u/%u bad=%u elapsed=%.3fms ops/s=%.0f mbps=%.2f\n",
	       alg_name, payload_len, batch_jobs, flen, recvd, frames, bad, sec * 1000.0, ops_s, mbps);
	return (recvd == frames && bad == 0) ? 0 : 1;
}

#endif /* FPGACTL_MODEB_H */
