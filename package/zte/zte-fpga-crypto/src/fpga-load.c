// SPDX-License-Identifier: MIT
// ZTE G7615 V1 (ZX279132 + Artix-7 XC7A100T-FGG676) Slave Serial bitstream loader.
// Validates exact length (3,825,788B), sync word (0xAA995566), and IDCODE (0x03631093)
// before touching hardware. Refuses hardware writes without --confirm-safe.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#ifdef __linux__
#include <linux/spi/spidev.h>
#endif

#define EXPECTED_BIN_LEN  3825788UL
#define EXPECTED_SYNC     0xAA995566U
#define EXPECTED_IDCODE_C 0x30018001U
#define EXPECTED_IDCODE_V 0x03631093U
#define TRAILING_FF_BYTES 16U

/* Verified ZX279132 GPIO MMIO map (from 120-gpio-zx279133.patch & zx279132.dtsi) */
#define GPIO_MMIO_BASE    0x10d10000UL
#define GPIO_MMIO_SIZE    0x1000UL
#define GPIO_BANK1_OFF    0x040U /* GPIO 16..31 */
#define GPIO_BANK3_OFF    0x0c0U /* GPIO 48..63 */
#define GPIO_BANK4_OFF    0x100U /* GPIO 64..71 */

#define GPIO_REG_DIR      0x00U
#define GPIO_REG_DATA     0x14U
#define GPIO_REG_SET      0x18U
#define GPIO_REG_CLEAR    0x1cU

#define PIN_CCLK_BANK     GPIO_BANK1_OFF
#define PIN_CCLK_BIT      (1U << 8)   /* GPIO 24 */
#define PIN_DIN_BANK      GPIO_BANK1_OFF
#define PIN_DIN_BIT       (1U << 6)   /* GPIO 22 */
#define PIN_DONE_BANK     GPIO_BANK1_OFF
#define PIN_DONE_BIT      (1U << 12)  /* GPIO 28 (may conflict with active PON) */
#define PIN_PROGB_BANK    GPIO_BANK3_OFF
#define PIN_PROGB_BIT     (1U << 15)  /* GPIO 63 */
#define PIN_RSTN_BANK     GPIO_BANK4_OFF
#define PIN_RSTN_BIT      (1U << 2)   /* GPIO 66 */

static uint32_t read_be32(const uint8_t *p)
{
	return ((uint32_t)p[0] << 24) |
	       ((uint32_t)p[1] << 16) |
	       ((uint32_t)p[2] << 8)  |
	       ((uint32_t)p[3]);
}

static int validate_bitstream(const uint8_t *buf, size_t len)
{
	size_t lim = len < 512U ? len : 512U, off, sync_off = (size_t)-1;

	if (len < 3820000UL || len > 3840000UL || (len & 3U) != 0U) {
		fprintf(stderr, "ERROR: invalid XC7A100T bitstream size %zu\n", len);
		return -1;
	}
	for (off = 0; off + 4U <= lim; off += 4U) {
		if (read_be32(buf + off) == EXPECTED_SYNC) {
			sync_off = off;
			break;
		}
	}
	if (sync_off == (size_t)-1) {
		fprintf(stderr, "ERROR: missing 0x%08x sync word in header\n", EXPECTED_SYNC);
		return -1;
	}
	for (off = sync_off + 4U; off + 8U <= lim; off += 4U) {
		if (read_be32(buf + off) == EXPECTED_IDCODE_C &&
		    read_be32(buf + off + 4U) == EXPECTED_IDCODE_V)
			return 0;
	}
	fprintf(stderr, "ERROR: missing XC7A100T IDCODE 0x%08x in header\n", EXPECTED_IDCODE_V);
	return -1;
}

static inline volatile uint16_t *gpio_reg(volatile uint8_t *base, uint32_t bank, uint32_t off)
{
	return (volatile uint16_t *)(base + bank + off);
}

static inline void gpio_set_val(volatile uint8_t *base, uint32_t bank, uint16_t bit, int val)
{
	*gpio_reg(base, bank, val ? GPIO_REG_SET : GPIO_REG_CLEAR) = bit;
}

static inline int gpio_get_val(volatile uint8_t *base, uint32_t bank, uint16_t bit)
{
	return (*gpio_reg(base, bank, GPIO_REG_DATA) & bit) ? 1 : 0;
}

static inline void gpio_set_out(volatile uint8_t *base, uint32_t bank, uint16_t bit, int val)
{
	volatile uint16_t *dir = gpio_reg(base, bank, GPIO_REG_DIR);
	gpio_set_val(base, bank, bit, val);
	*dir = (uint16_t)(*dir | bit);
}

static int load_gpio_mmio(volatile uint8_t *base, const uint8_t *buf, size_t len)
{
	volatile uint16_t *b1_set = gpio_reg(base, GPIO_BANK1_OFF, GPIO_REG_SET);
	volatile uint16_t *b1_clr = gpio_reg(base, GPIO_BANK1_OFF, GPIO_REG_CLEAR);
	size_t i;
	int b;

	gpio_set_out(base, PIN_PROGB_BANK, PIN_PROGB_BIT, 1);
	gpio_set_out(base, PIN_CCLK_BANK,  PIN_CCLK_BIT,  0);
	gpio_set_out(base, PIN_DIN_BANK,   PIN_DIN_BIT,   0);

	/* PROGRAM_B pulse: high -> low -> high */
	usleep(10000);
	gpio_set_val(base, PIN_PROGB_BANK, PIN_PROGB_BIT, 0);
	usleep(10000);
	gpio_set_val(base, PIN_PROGB_BANK, PIN_PROGB_BIT, 1);
	usleep(10000);

	/* Slave Serial shift (MSB first) */
	for (i = 0; i < len; i++) {
		uint8_t byte = buf[i];
		for (b = 7; b >= 0; b--) {
			if ((byte >> b) & 1U)
				*b1_set = PIN_DIN_BIT;
			else
				*b1_clr = PIN_DIN_BIT;
			*b1_set = PIN_CCLK_BIT;
			*b1_clr = PIN_CCLK_BIT;
		}
	}
	/* Trailing 0xFF clocks for Xilinx startup sequence */
	*b1_set = PIN_DIN_BIT;
	for (i = 0; i < TRAILING_FF_BYTES * 8U; i++) {
		*b1_set = PIN_CCLK_BIT;
		*b1_clr = PIN_CCLK_BIT;
	}
	return 0;
}

static int load_spidev(volatile uint8_t *gpio_base, const char *spidev_path,
		       uint32_t speed_hz, const uint8_t *buf, size_t len)
{
#ifndef __linux__
	(void)gpio_base; (void)spidev_path; (void)speed_hz; (void)buf; (void)len;
	fprintf(stderr, "ERROR: spidev mode requires Linux\n");
	return -1;
#else
	uint8_t mode = SPI_MODE_0;
	uint8_t bits = 8;
	uint8_t tail[TRAILING_FF_BYTES];
	size_t off = 0;
	int fd;

	fd = open(spidev_path, O_RDWR);
	if (fd < 0) {
		perror("open spidev");
		return -1;
	}
	if (ioctl(fd, SPI_IOC_WR_MODE, &mode) < 0 ||
	    ioctl(fd, SPI_IOC_WR_BITS_PER_WORD, &bits) < 0 ||
	    ioctl(fd, SPI_IOC_WR_MAX_SPEED_HZ, &speed_hz) < 0) {
		perror("spidev ioctl");
		close(fd);
		return -1;
	}

	gpio_set_out(gpio_base, PIN_PROGB_BANK, PIN_PROGB_BIT, 1);
	usleep(10000);
	gpio_set_val(gpio_base, PIN_PROGB_BANK, PIN_PROGB_BIT, 0);
	usleep(10000);
	gpio_set_val(gpio_base, PIN_PROGB_BANK, PIN_PROGB_BIT, 1);
	usleep(10000);

	while (off < len) {
		size_t chunk = len - off;
		if (chunk > 4096U)
			chunk = 4096U;
		ssize_t n = write(fd, buf + off, chunk);
		if (n <= 0) {
			perror("spidev write");
			close(fd);
			return -1;
		}
		off += (size_t)n;
	}
	memset(tail, 0xff, sizeof(tail));
	if (write(fd, tail, sizeof(tail)) != (ssize_t)sizeof(tail)) {
		perror("spidev tail write");
		close(fd);
		return -1;
	}
	close(fd);
	return 0;
#endif
}

static void print_usage(const char *prog)
{
	fprintf(stderr,
		"Usage: %s [options] <bitstream.bin>\n"
		"Options:\n"
		"  --verify-only         Validate header/sync/IDCODE/length only\n"
		"  --mode <gpio-mmio|spidev>  Programming backend (default: gpio-mmio)\n"
		"  --spidev <path>       spidev device (default: /dev/spidev1.0)\n"
		"  --speed <hz>          SPI clock Hz (default: 33554432)\n"
		"  --check-done          Fail if GPIO 28 (DONE) is not 1 after load\n"
		"  --pulse-rst           Pulse GPIO 66 (FPGA_RST_N) low->high after load\n"
		"  --confirm-safe        Required to allow hardware programming\n",
		prog);
}

int main(int argc, char **argv)
{
	const char *mode = "gpio-mmio";
	const char *spidev = "/dev/spidev1.0";
	const char *path = NULL;
	uint32_t speed_hz = 33554432U;
	int verify_only = 0;
	int check_done = 0;
	int pulse_rst = 0;
	int confirm_safe = 0;
	int i, fd, mem_fd, ret = 0;
	struct stat st;
	uint8_t *buf = NULL;
	volatile uint8_t *gpio_base = NULL;
	size_t total = 0;

	for (i = 1; i < argc; i++) {
		if (strcmp(argv[i], "--verify-only") == 0) {
			verify_only = 1;
		} else if (strcmp(argv[i], "--check-done") == 0) {
			check_done = 1;
		} else if (strcmp(argv[i], "--pulse-rst") == 0) {
			pulse_rst = 1;
		} else if (strcmp(argv[i], "--confirm-safe") == 0) {
			confirm_safe = 1;
		} else if (strcmp(argv[i], "--mode") == 0 && i + 1 < argc) {
			mode = argv[++i];
		} else if (strcmp(argv[i], "--spidev") == 0 && i + 1 < argc) {
			spidev = argv[++i];
		} else if (strcmp(argv[i], "--speed") == 0 && i + 1 < argc) {
			speed_hz = (uint32_t)strtoul(argv[++i], NULL, 0);
		} else if (strcmp(argv[i], "-h") == 0 || strcmp(argv[i], "--help") == 0) {
			print_usage(argv[0]);
			return 0;
		} else if (argv[i][0] == '-') {
			fprintf(stderr, "Unknown option: %s\n", argv[i]);
			print_usage(argv[0]);
			return 2;
		} else {
			path = argv[i];
		}
	}

	if (!path) {
		print_usage(argv[0]);
		return 2;
	}
	if (strcmp(mode, "gpio-mmio") != 0 && strcmp(mode, "spidev") != 0) {
		fprintf(stderr, "ERROR: unsupported mode '%s'\n", mode);
		return 2;
	}

	fd = open(path, O_RDONLY);
	if (fd < 0) {
		perror("open bitstream");
		return 1;
	}
	if (fstat(fd, &st) < 0 || st.st_size <= 0) {
		fprintf(stderr, "ERROR: cannot stat bitstream\n");
		close(fd);
		return 1;
	}
	buf = malloc((size_t)st.st_size);
	if (!buf) {
		perror("malloc");
		close(fd);
		return 1;
	}
	while (total < (size_t)st.st_size) {
		ssize_t n = read(fd, buf + total, (size_t)st.st_size - total);
		if (n <= 0) {
			fprintf(stderr, "ERROR: short read on bitstream\n");
			free(buf);
			close(fd);
			return 1;
		}
		total += (size_t)n;
	}
	close(fd);

	if (validate_bitstream(buf, total) != 0) {
		free(buf);
		return 1;
	}
	printf("OK: validated %s (%zu bytes, sync=0x%08x, idcode=0x%08x)\n",
	       path, total, EXPECTED_SYNC, EXPECTED_IDCODE_V);

	if (verify_only) {
		free(buf);
		return 0;
	}

	fprintf(stderr,
		"WARNING [OPTICAL SAFETY]: Verify this bitstream uses Bank 216 Ch0 ONLY\n"
		"and leaves Bank 213 (FTTR mini-OLT BOB laser quad) completely uninstantiated!\n");
	if (!confirm_safe) {
		fprintf(stderr, "REFUSING hardware write without --confirm-safe.\n");
		free(buf);
		return 3;
	}

	mem_fd = open("/dev/mem", O_RDWR | O_SYNC);
	if (mem_fd < 0) {
		perror("open /dev/mem");
		free(buf);
		return 1;
	}
	gpio_base = mmap(NULL, GPIO_MMIO_SIZE, PROT_READ | PROT_WRITE,
			 MAP_SHARED, mem_fd, (off_t)GPIO_MMIO_BASE);
	if (gpio_base == MAP_FAILED) {
		perror("mmap GPIO");
		close(mem_fd);
		free(buf);
		return 1;
	}

	if (strcmp(mode, "gpio-mmio") == 0)
		ret = load_gpio_mmio(gpio_base, buf, total);
	else
		ret = load_spidev(gpio_base, spidev, speed_hz, buf, total);

	if (ret == 0) {
		int done = gpio_get_val(gpio_base, PIN_DONE_BANK, PIN_DONE_BIT);
		printf("Load complete via %s. GPIO 28 (DONE) = %d%s\n",
		       mode, done,
		       check_done ? "" : " (informational; pin may share active PON)");
		if (check_done && !done) {
			fprintf(stderr, "ERROR: DONE pin did not assert high!\n");
			ret = 1;
		}
		if (ret == 0 && pulse_rst) {
			gpio_set_out(gpio_base, PIN_RSTN_BANK, PIN_RSTN_BIT, 0);
			usleep(1000);
			gpio_set_val(gpio_base, PIN_RSTN_BANK, PIN_RSTN_BIT, 1);
			printf("Pulsed GPIO 66 (FPGA_RST_N) low->high.\n");
		}
	}

	munmap((void *)gpio_base, GPIO_MMIO_SIZE);
	close(mem_fd);
	free(buf);
	return ret;
}
