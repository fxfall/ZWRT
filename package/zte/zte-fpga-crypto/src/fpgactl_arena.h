/* SPDX-License-Identifier: MIT */
#ifndef FPGACTL_ARENA_H
#define FPGACTL_ARENA_H

#include <fcntl.h>
#include <sys/mman.h>

struct zte_fpga_info_u {
	uint32_t arena_size;
	uint32_t slot_size;
	uint32_t num_slots;
	uint32_t ring_window;
	uint32_t max_record_bytes;
	uint32_t magic_ver;
	uint32_t crypto_cap;
	uint32_t link_up;
	uint64_t tx_frames;
	uint64_t rx_frames;
	uint64_t batch_calls;
	uint64_t total_jobs;
	uint64_t total_bytes;
	uint64_t timeouts;
};

struct zte_fpga_key_req_u {
	uint16_t slot;
	uint8_t  alg;
	uint8_t  valid;
	uint8_t  key[32];
};

struct zte_fpga_job_desc_u {
	uint32_t aad_off;
	uint32_t in_off;
	uint32_t out_off;
	uint16_t key_id;
	uint16_t aad_len;
	uint16_t data_len;
	uint8_t  alg;
	uint8_t  decrypt;
	uint8_t  nonce[12];
	uint8_t  tag[16];
	uint8_t  status;
	uint8_t  reserved[7];
};

struct zte_fpga_batch_req_u {
	uint64_t jobs_ptr;
	uint32_t num_jobs;
	uint32_t flags;
};

#define ZTE_FPGA_IOC_GET_INFO_U     _IOR('Z', 0x01, struct zte_fpga_info_u)
#define ZTE_FPGA_IOC_KEY_OP_U       _IOW('Z', 0x03, struct zte_fpga_key_req_u)
struct zte_fpga_async_req_u {
	uint64_t jobs_ptr;
	uint32_t num_jobs;
	uint32_t cookie;
};
#define ZTE_FPGA_IOC_SUBMIT_BATCH_U _IOWR('Z', 0x04, struct zte_fpga_batch_req_u)
#define ZTE_FPGA_IOC_SUBMIT_ASYNC_U _IOWR('Z', 0x05, struct zte_fpga_async_req_u)
#define ZTE_FPGA_IOC_REAP_U         _IOWR('Z', 0x06, struct zte_fpga_async_req_u)

static int run_arena_bench(const char *alg_name, unsigned int plen,
			   unsigned int batch_jobs, unsigned int iters)
{
	struct zte_fpga_info_u info;
	struct zte_fpga_key_req_u kreq;
	struct zte_fpga_job_desc_u jobs[128];
	struct zte_fpga_batch_req_u breq;
	uint8_t alg = 0;
	size_t kl = 0, i;
	uint8_t *arena;
	uint64_t t0, t1, total_ops, total_bytes;
	double sec, pps, mbps, us_per_op;
	unsigned int it, j;
	int fd;

	if (parse_alg(alg_name, &alg, &kl) != 0) {
		fprintf(stderr, "ERROR: unknown alg '%s' (use aes128|aes256|chacha20)\n", alg_name);
		return 2;
	}
	if (batch_jobs == 0U || batch_jobs > 128U) {
		fprintf(stderr, "ERROR: batch_jobs must be 1..128\n");
		return 2;
	}

	fd = open("/dev/zte-fpga-crypto", O_RDWR);
	if (fd < 0) {
		perror("open(/dev/zte-fpga-crypto)");
		return 1;
	}
	memset(&info, 0, sizeof(info));
	if (ioctl(fd, ZTE_FPGA_IOC_GET_INFO_U, &info) < 0) {
		perror("ZTE_FPGA_IOC_GET_INFO");
		close(fd);
		return 1;
	}
	if (plen == 0U || plen > info.max_record_bytes ||
	    (uint64_t)plen * batch_jobs > info.arena_size) {
		fprintf(stderr, "ERROR: plen=%u batch=%u exceeds max_record=%u or arena=%u\n",
			plen, batch_jobs, info.max_record_bytes, info.arena_size);
		close(fd);
		return 2;
	}

	arena = (uint8_t *)mmap(NULL, info.arena_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	if (arena == MAP_FAILED) {
		perror("mmap(/dev/zte-fpga-crypto)");
		close(fd);
		return 1;
	}

	memset(&kreq, 0, sizeof(kreq));
	kreq.slot = 511U;
	kreq.alg = alg;
	kreq.valid = 1U;
	for (i = 0; i < kl; ++i)
		kreq.key[i] = (uint8_t)(0x40U + i);
	if (ioctl(fd, ZTE_FPGA_IOC_KEY_OP_U, &kreq) < 0) {
		perror("ZTE_FPGA_IOC_KEY_OP");
		munmap(arena, info.arena_size);
		close(fd);
		return 1;
	}

	for (i = 0; i < (size_t)plen * batch_jobs; ++i)
		arena[i] = (uint8_t)((i * 29U + 11U) & 0xffU);

	memset(jobs, 0, sizeof(jobs));
	for (j = 0U; j < batch_jobs; ++j) {
		uint32_t off = j * plen;
		jobs[j].in_off = off;
		jobs[j].out_off = off;
		jobs[j].key_id = 511U;
		jobs[j].data_len = (uint16_t)plen;
		jobs[j].alg = alg;
		jobs[j].decrypt = 0U;
		jobs[j].nonce[0] = (uint8_t)j;
		jobs[j].nonce[11] = 0x55U;
	}
	breq.jobs_ptr = (uint64_t)(uintptr_t)jobs;
	breq.num_jobs = batch_jobs;
	breq.flags = 0U;

	/* Warmup + roundtrip decrypt self-check */
	if (ioctl(fd, ZTE_FPGA_IOC_SUBMIT_BATCH_U, &breq) < 0 || jobs[0].status != 0U) {
		fprintf(stderr, "ERROR: warmup encrypt failed (status=%u)\n", jobs[0].status);
		munmap(arena, info.arena_size);
		close(fd);
		return 1;
	}
	for (j = 0U; j < batch_jobs; ++j)
		jobs[j].decrypt = 1U;
	if (ioctl(fd, ZTE_FPGA_IOC_SUBMIT_BATCH_U, &breq) < 0 || jobs[0].status != 0U) {
		fprintf(stderr, "ERROR: warmup decrypt auth check failed (status=%u)\n", jobs[0].status);
		munmap(arena, info.arena_size);
		close(fd);
		return 1;
	}
	for (i = 0; i < (size_t)plen * batch_jobs; ++i) {
		if (arena[i] != (uint8_t)((i * 29U + 11U) & 0xffU)) {
			fprintf(stderr, "ERROR: roundtrip byte mismatch at %zu\n", i);
			munmap(arena, info.arena_size);
			close(fd);
			return 1;
		}
	}
	for (j = 0U; j < batch_jobs; ++j)
		jobs[j].decrypt = 0U;

	t0 = now_ns();
	if ((info.crypto_cap & 0x40U) && batch_jobs <= 32U &&
	    (uint64_t)plen * batch_jobs * 2ULL <= info.arena_size && iters >= 2U) {
		struct zte_fpga_job_desc_u jobs2[2][32];
		struct zte_fpga_async_req_u areq[2];
		uint32_t off2 = ((plen * batch_jobs) + 65535U) & ~65535U;
		if (off2 + plen * batch_jobs > info.arena_size) off2 = plen * batch_jobs;
		memcpy(jobs2[0], jobs, batch_jobs * sizeof(jobs[0]));
		memcpy(jobs2[1], jobs, batch_jobs * sizeof(jobs[0]));
		for (j = 0U; j < batch_jobs; ++j) {
			jobs2[1][j].in_off += off2;
			jobs2[1][j].out_off += off2;
		}
		areq[0].jobs_ptr = (uint64_t)(uintptr_t)jobs2[0]; areq[0].num_jobs = batch_jobs;
		areq[1].jobs_ptr = (uint64_t)(uintptr_t)jobs2[1]; areq[1].num_jobs = batch_jobs;
		if (ioctl(fd, ZTE_FPGA_IOC_SUBMIT_ASYNC_U, &areq[0]) < 0) { perror("SUBMIT_ASYNC"); return 1; }
		for (it = 1U; it < iters; ++it) {
			unsigned int cur = it & 1U, prev = (it - 1U) & 1U;
			if (ioctl(fd, ZTE_FPGA_IOC_SUBMIT_ASYNC_U, &areq[cur]) < 0) { perror("SUBMIT_ASYNC"); return 1; }
			if (ioctl(fd, ZTE_FPGA_IOC_REAP_U, &areq[prev]) < 0) { perror("REAP"); return 1; }
		}
		if (ioctl(fd, ZTE_FPGA_IOC_REAP_U, &areq[(iters - 1U) & 1U]) < 0) { perror("REAP"); return 1; }
	} else {
		for (it = 0U; it < iters; ++it) {
			if (ioctl(fd, ZTE_FPGA_IOC_SUBMIT_BATCH_U, &breq) < 0) {
				perror("SUBMIT_BATCH");
				munmap(arena, info.arena_size);
				close(fd);
				return 1;
			}
		}
	}
	t1 = now_ns();

	sec = (double)(t1 - t0) / 1e9;
	total_ops = (uint64_t)iters * batch_jobs;
	total_bytes = total_ops * plen;
	pps = (double)total_ops / sec;
	mbps = ((double)total_bytes * 8.0) / (sec * 1e6);
	us_per_op = ((double)(t1 - t0) / 1000.0) / (double)total_ops;

	printf("ARENA-BENCH [%s] cap=0x%08x win=%u max_rec=%u | plen=%uB batch=%u iters=%u: "
	       "%.2f Mbps | %.0f ops/s | %.2f us/op (roundtrip verified)\n",
	       alg_name, info.crypto_cap, info.ring_window, info.max_record_bytes,
	       plen, batch_jobs, iters, mbps, pps, us_per_op);

	kreq.valid = 0U;
	(void)ioctl(fd, ZTE_FPGA_IOC_KEY_OP_U, &kreq);
	munmap(arena, info.arena_size);
	close(fd);
	return 0;
}

#endif
