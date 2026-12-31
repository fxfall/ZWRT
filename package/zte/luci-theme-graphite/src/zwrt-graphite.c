// SPDX-License-Identifier: Apache-2.0
/*
 * ZWRT Graphite native C rpcd plugin
 * Direct AF_NETLINK collector for:
 *   - Neighbors (NETLINK_ROUTE / RTM_GETNEIGH, AF_INET + AF_INET6)
 *   - Bridge FDB (NETLINK_ROUTE / RTM_GETNEIGH, AF_BRIDGE)
 *   - Conntrack  (NETLINK_NETFILTER / IPCTNL_MSG_CT_GET, IPS_OFFLOAD / IPS_HW_OFFLOAD)
 * Zero forks, zero ucode interpreter overhead.
 */

#define _GNU_SOURCE

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <net/if.h>
#include <netinet/in.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysinfo.h>
#include <sys/utsname.h>
#include <time.h>
#include <unistd.h>

#include <linux/netfilter/nf_conntrack_common.h>
#include <linux/netfilter/nfnetlink.h>
#include <linux/netfilter/nfnetlink_conntrack.h>
#include <linux/netlink.h>
#include <linux/neighbour.h>
#include <linux/rtnetlink.h>

#include <json-c/json.h>
#include <libubox/blobmsg_json.h>
#include <libubus.h>
#include <rpcd/plugin.h>

#define TOPO_DIR   "/etc/zwrt-graphite"
#define TOPO_FILE  "/etc/zwrt-graphite/topology.json"
#define MAX_CLIENTS 256
#define MAX_IPS_PER_CLIENT 8
#define MAX_FDB 512
#define MAX_LEASES 512
#define NL_BUF_SIZE 65536
#define MAX_CT_ENTRIES 8192

static struct blob_buf b;
static bool board_cached = false;
static char g_model[128] = "ZWRT Device";
static char g_kernel[128] = "";
static char g_hostname[128] = "ZWRT";
static char g_release[128] = "ZWRT";

static bool g_fw_cached = false;
static time_t g_fw_ts = 0;
static bool g_fw_sw = false;
static bool g_fw_hw = false;

static char *g_store_json = NULL;
static struct blob_buf g_store_blob;
static bool g_store_blob_ok = false;

static int g_nl_route_fd = -1;
static int g_nl_nf_fd = -1;
static uint32_t g_nl_seq = 1;
static char g_nl_buf[NL_BUF_SIZE];

/* cached dhcp.leases (invalidated on mtime/size change) */
static time_t g_leases_mtime = 0;
static off_t g_leases_size = -1;
static int g_n_leases = 0;

/* cached netifd object id & wan_state (2s TTL) */
static uint32_t g_netif_id = 0;
static struct wan_state g_wan_cache;
static time_t g_wan_ts = 0;

/* cached port names that exist on this board */
static bool g_ports_probed = false;
static const char *g_existing_ports[10];
static int g_n_existing_ports = 0;

/* cached ifindex -> ifname (30s TTL) */
#define IFCACHE_SIZE 64
struct if_cache_entry {
	unsigned int idx;
	char name[IFNAMSIZ];
};
static struct if_cache_entry g_ifcache[IFCACHE_SIZE];
static int g_n_ifcache = 0;
static time_t g_ifcache_ts = 0;

/* O(1) IP -> client index hash table */
#define IP_HASH_SIZE 1024
#define IP_HASH_MASK (IP_HASH_SIZE - 1)
struct ip_hash_slot {
	int family;
	uint8_t addr[16];
	int client_idx;
};
static struct ip_hash_slot g_ip_hash[IP_HASH_SIZE];

struct netdev_stat {
	char name[IFNAMSIZ];
	uint64_t rx_bytes;
	uint64_t rx_pkts;
	uint64_t tx_bytes;
	uint64_t tx_pkts;
};

struct lease_entry {
	uint8_t mac[6];
	char ip[INET6_ADDRSTRLEN];
	char hostname[64];
};

struct fdb_entry {
	uint8_t mac[6];
	char ifname[IFNAMSIZ];
};

struct client_ip {
	int family;
	uint8_t addr[16];
	char str[INET6_ADDRSTRLEN];
};

struct client_entry {
	uint8_t mac[6];
	char mac_str[18];
	char ip[INET6_ADDRSTRLEN];
	char dev[IFNAMSIZ];
	char port[IFNAMSIZ];
	char hostname[64];
	bool active;
	bool has_v4;
	int n_ips;
	struct client_ip ips[MAX_IPS_PER_CLIENT];
	uint32_t hw_flows;
	uint32_t sw_flows;
	uint32_t cpu_flows;
};

struct ct_stats {
	uint32_t hw_flows;
	uint32_t sw_flows;
	uint32_t cpu_flows;
	uint32_t tcp_flows;
	uint32_t udp_flows;
	uint32_t total_flows;
};

struct wan_state {
	bool up;
	bool lan_up;
	char proto[32];
	char iface[32];
	char device[IFNAMSIZ];
	char ipv4[INET_ADDRSTRLEN];
	char ipv6[INET6_ADDRSTRLEN];
	bool has_v6_global;
	uint32_t uptime;
};

/* ---------------- small sysfs/proc helpers ---------------- */

static char *read_file_buf(const char *path, size_t max_len, size_t *out_len)
{
	int fd = open(path, O_RDONLY);
	if (fd < 0)
		return NULL;
	char *buf = malloc(max_len + 1);
	if (!buf) {
		close(fd);
		return NULL;
	}
	size_t total = 0;
	while (total < max_len) {
		ssize_t n = read(fd, buf + total, max_len - total);
		if (n <= 0)
			break;
		total += (size_t)n;
	}
	close(fd);
	buf[total] = '\0';
	if (out_len)
		*out_len = total;
	return buf;
}

static void trim_inplace(char *s)
{
	if (!s)
		return;
	size_t len = strlen(s);
	while (len > 0 && isspace((unsigned char)s[len - 1]))
		s[--len] = '\0';
	char *p = s;
	while (*p && isspace((unsigned char)*p))
		p++;
	if (p != s)
		memmove(s, p, strlen(p) + 1);
}

static bool read_long_file(const char *path, long *out)
{
	char buf[64];
	int fd = open(path, O_RDONLY);
	if (fd < 0)
		return false;
	ssize_t n = read(fd, buf, sizeof(buf) - 1);
	close(fd);
	if (n <= 0)
		return false;
	buf[n] = '\0';
	char *end = NULL;
	long v = strtol(buf, &end, 10);
	if (end == buf)
		return false;
	*out = v;
	return true;
}

static void load_board_info(void)
{
	if (board_cached)
		return;
	board_cached = true;

	char *m = read_file_buf("/tmp/sysinfo/model", sizeof(g_model) - 1, NULL);
	if (m) {
		trim_inplace(m);
		if (m[0])
			snprintf(g_model, sizeof(g_model), "%s", m);
		free(m);
	}

	struct utsname un;
	if (uname(&un) == 0) {
		snprintf(g_kernel, sizeof(g_kernel), "%s", un.release);
		snprintf(g_hostname, sizeof(g_hostname), "%s", un.nodename);
	}

	char *hn = read_file_buf("/proc/sys/kernel/hostname", sizeof(g_hostname) - 1, NULL);
	if (hn) {
		trim_inplace(hn);
		if (hn[0])
			snprintf(g_hostname, sizeof(g_hostname), "%s", hn);
		free(hn);
	}

	char *osr = read_file_buf("/etc/os-release", 2048, NULL);
	if (osr) {
		char *line = osr;
		while (line && *line) {
			char *nl = strchr(line, '\n');
			if (nl) *nl = '\0';
			if (strncmp(line, "OPENWRT_RELEASE=", 16) == 0 ||
			    strncmp(line, "PRETTY_NAME=", 12) == 0) {
				char *val = strchr(line, '=') + 1;
				size_t vl = strlen(val);
				if (vl >= 2 && val[0] == '"' && val[vl - 1] == '"') {
					val[vl - 1] = '\0';
					val++;
				}
				snprintf(g_release, sizeof(g_release), "%s", val);
				if (strncmp(line, "OPENWRT_RELEASE=", 16) == 0)
					break;
			}
			line = nl ? nl + 1 : NULL;
		}
		free(osr);
	}
}

static bool get_thermal(double *out_c)
{
	static const char *zones[] = {
		"/sys/class/thermal/thermal_zone0/temp",
		"/sys/class/thermal/thermal_zone1/temp",
		NULL
	};
	for (int i = 0; zones[i]; i++) {
		long v = 0;
		if (read_long_file(zones[i], &v) && v > 0) {
			*out_c = v > 1000 ? (double)v / 1000.0 : (double)v;
			return true;
		}
	}
	return false;
}

static bool read_cpu_stat(uint64_t *total_out, uint64_t *idle_out)
{
	char buf[256];
	int fd = open("/proc/stat", O_RDONLY);
	if (fd < 0)
		return false;
	ssize_t n = read(fd, buf, sizeof(buf) - 1);
	close(fd);
	if (n <= 0)
		return false;
	buf[n] = '\0';
	if (strncmp(buf, "cpu ", 4) != 0)
		return false;

	uint64_t total = 0, idle = 0;
	char *p = buf + 4;
	int col = 0;
	while (*p && *p != '\n') {
		while (*p == ' ' || *p == '\t') p++;
		if (!isdigit((unsigned char)*p)) break;
		uint64_t v = strtoull(p, &p, 10);
		total += v;
		if (col == 3 || col == 4)
			idle += v;
		col++;
	}
	if (col < 4)
		return false;
	*total_out = total;
	*idle_out = idle;
	return true;
}

static int read_ram_pct(uint32_t *uptime_out)
{
	struct sysinfo si;
	if (uptime_out)
		*uptime_out = 0;
	if (sysinfo(&si) == 0 && uptime_out)
		*uptime_out = (uint32_t)si.uptime;

	char raw[2048];
	int fd = open("/proc/meminfo", O_RDONLY);
	if (fd >= 0) {
		ssize_t rn = read(fd, raw, sizeof(raw) - 1);
		close(fd);
		if (rn > 0) {
			raw[rn] = '\0';
			uint64_t total = 0, avail = 0, free_kb = 0;
			char *line = raw;
			while (line && *line) {
				char *nl = strchr(line, '\n');
				if (nl) *nl = '\0';
				if (strncmp(line, "MemTotal:", 9) == 0)
					total = strtoull(line + 9, NULL, 10);
				else if (strncmp(line, "MemAvailable:", 13) == 0)
					avail = strtoull(line + 13, NULL, 10);
				else if (strncmp(line, "MemFree:", 8) == 0)
					free_kb = strtoull(line + 8, NULL, 10);
				line = nl ? nl + 1 : NULL;
			}
			if (total > 0) {
				uint64_t left = avail > 0 ? avail : free_kb;
				if (left > total) left = total;
				return (int)(((total - left) * 100ULL) / total);
			}
		}
	}
	if (si.totalram > 0) {
		uint64_t used = si.totalram - si.freeram;
		return (int)((used * 100ULL) / si.totalram);
	}
	return 0;
}

static void read_fw_offload(bool *sw, bool *hw)
{
	time_t now = time(NULL);
	if (g_fw_cached && (now - g_fw_ts) < 15) {
		*sw = g_fw_sw;
		*hw = g_fw_hw;
		return;
	}
	g_fw_sw = false;
	g_fw_hw = false;
	char *raw = read_file_buf("/etc/config/firewall", 16384, NULL);
	if (raw) {
		char *line = raw;
		while (line && *line) {
			char *nl = strchr(line, '\n');
			if (nl) *nl = '\0';
			trim_inplace(line);
			if (strncmp(line, "option", 6) == 0) {
				if (strstr(line, "flow_offloading_hw")) {
					if (strstr(line, "'1'") || strstr(line, " 1"))
						g_fw_hw = true;
				} else if (strstr(line, "flow_offloading")) {
					if (strstr(line, "'1'") || strstr(line, " 1"))
						g_fw_sw = true;
				}
			}
			line = nl ? nl + 1 : NULL;
		}
		free(raw);
	}
	g_fw_cached = true;
	g_fw_ts = now;
	*sw = g_fw_sw;
	*hw = g_fw_hw;
}

static int read_netdevs(struct netdev_stat *out, int max_n)
{
	char raw[8192];
	int fd = open("/proc/net/dev", O_RDONLY);
	if (fd < 0)
		return 0;
	ssize_t rn = read(fd, raw, sizeof(raw) - 1);
	close(fd);
	if (rn <= 0)
		return 0;
	raw[rn] = '\0';

	int count = 0;
	char *line = raw;
	while (line && *line && count < max_n) {
		char *nl = strchr(line, '\n');
		if (nl) *nl = '\0';
		char *colon = strchr(line, ':');
		if (colon) {
			*colon = '\0';
			char *name = line;
			trim_inplace(name);
			char *p = colon + 1;
			uint64_t rx_b = strtoull(p, &p, 10);
			uint64_t rx_p = strtoull(p, &p, 10);
			for (int k = 0; k < 6; k++)
				(void)strtoull(p, &p, 10);
			uint64_t tx_b = strtoull(p, &p, 10);
			uint64_t tx_p = strtoull(p, &p, 10);
			if (name[0]) {
				snprintf(out[count].name, IFNAMSIZ, "%.*s", IFNAMSIZ - 1, name);
				out[count].rx_bytes = rx_b;
				out[count].rx_pkts = rx_p;
				out[count].tx_bytes = tx_b;
				out[count].tx_pkts = tx_p;
				count++;
			}
		}
		line = nl ? nl + 1 : NULL;
	}
	return count;
}

static const struct netdev_stat *find_netdev(const struct netdev_stat *devs, int n, const char *name)
{
	if (!name || !name[0])
		return NULL;
	for (int i = 0; i < n; i++) {
		if (strcmp(devs[i].name, name) == 0)
			return &devs[i];
	}
	return NULL;
}

static const char *cached_ifname(unsigned int idx, char tmp[IFNAMSIZ])
{
	time_t now = time(NULL);
	if (now - g_ifcache_ts > 30) {
		g_n_ifcache = 0;
		g_ifcache_ts = now;
	}
	for (int i = 0; i < g_n_ifcache; i++) {
		if (g_ifcache[i].idx == idx)
			return g_ifcache[i].name;
	}
	if (!if_indextoname(idx, tmp))
		return NULL;
	if (g_n_ifcache < IFCACHE_SIZE) {
		g_ifcache[g_n_ifcache].idx = idx;
		snprintf(g_ifcache[g_n_ifcache].name, IFNAMSIZ, "%s", tmp);
		g_n_ifcache++;
	}
	return tmp;
}

static void add_ports_blob(const struct netdev_stat *devs, int ndev_n, bool lan_only)
{
	if (!g_ports_probed) {
		static const char *candidates[] = { "pon", "lan1", "lan2", "lan3", "lan4", "lan5", "eth0", "wan", NULL };
		g_ports_probed = true;
		g_n_existing_ports = 0;
		for (int i = 0; candidates[i]; i++) {
			char path[128];
			snprintf(path, sizeof(path), "/sys/class/net/%s/operstate", candidates[i]);
			if (access(path, R_OK) == 0)
				g_existing_ports[g_n_existing_ports++] = candidates[i];
		}
	}

	void *arr = blobmsg_open_array(&b, "ports");
	for (int i = 0; i < g_n_existing_ports; i++) {
		const char *pname = g_existing_ports[i];
		if (lan_only && strncmp(pname, "lan", 3) != 0)
			continue;
		char path[128], op[32] = "";
		snprintf(path, sizeof(path), "/sys/class/net/%s/operstate", pname);
		int fd = open(path, O_RDONLY);
		if (fd < 0)
			continue;
		ssize_t rn = read(fd, op, sizeof(op) - 1);
		close(fd);
		if (rn <= 0)
			continue;
		op[rn] = '\0';
		trim_inplace(op);

		long carrier = 0, spd = 0;
		snprintf(path, sizeof(path), "/sys/class/net/%s/carrier", pname);
		read_long_file(path, &carrier);
		snprintf(path, sizeof(path), "/sys/class/net/%s/speed", pname);
		read_long_file(path, &spd);

		const struct netdev_stat *nd = find_netdev(devs, ndev_n, pname);
		void *tbl = blobmsg_open_table(&b, NULL);
		blobmsg_add_string(&b, "name", pname);
		blobmsg_add_string(&b, "operstate", op);
		blobmsg_add_u8(&b, "up", (carrier == 1) || (strcmp(op, "up") == 0));
		blobmsg_add_u32(&b, "speed", spd > 0 ? (uint32_t)spd : 0);
		blobmsg_add_u64(&b, "rx_bytes", nd ? nd->rx_bytes : 0);
		blobmsg_add_u64(&b, "tx_bytes", nd ? nd->tx_bytes : 0);
		blobmsg_add_u64(&b, "rx_pkts", nd ? nd->rx_pkts : 0);
		blobmsg_add_u64(&b, "tx_pkts", nd ? nd->tx_pkts : 0);
		blobmsg_close_table(&b, tbl);
	}
	blobmsg_close_array(&b, arr);
}

static bool parse_mac(const char *s, uint8_t out[6])
{
	unsigned int m[6];
	if (sscanf(s, "%x:%x:%x:%x:%x:%x", &m[0], &m[1], &m[2], &m[3], &m[4], &m[5]) != 6)
		return false;
	for (int i = 0; i < 6; i++)
		out[i] = (uint8_t)m[i];
	return true;
}

static int read_leases(struct lease_entry *out, int max_n)
{
	char *raw = read_file_buf("/tmp/dhcp.leases", 32768, NULL);
	if (!raw)
		return 0;
	int count = 0;
	char *line = raw;
	while (line && *line && count < max_n) {
		char *nl = strchr(line, '\n');
		if (nl) *nl = '\0';
		unsigned long ts;
		char mac_s[32], ip_s[INET6_ADDRSTRLEN], host[64];
		if (sscanf(line, "%lu %31s %45s %63s", &ts, mac_s, ip_s, host) == 4) {
			if (parse_mac(mac_s, out[count].mac)) {
				snprintf(out[count].ip, sizeof(out[count].ip), "%s", ip_s);
				if (strcmp(host, "*") == 0)
					out[count].hostname[0] = '\0';
				else
					snprintf(out[count].hostname, sizeof(out[count].hostname), "%s", host);
				count++;
			}
		}
		line = nl ? nl + 1 : NULL;
	}
	free(raw);
	return count;
}

static struct lease_entry g_leases[MAX_LEASES];

static const struct lease_entry *get_cached_leases(int *n_out)
{
	struct stat st;
	if (stat("/tmp/dhcp.leases", &st) != 0) {
		g_n_leases = 0;
		g_leases_size = -1;
		*n_out = 0;
		return g_leases;
	}
	if (st.st_mtime == g_leases_mtime && st.st_size == g_leases_size) {
		*n_out = g_n_leases;
		return g_leases;
	}
	g_leases_mtime = st.st_mtime;
	g_leases_size = st.st_size;
	g_n_leases = read_leases(g_leases, MAX_LEASES);
	*n_out = g_n_leases;
	return g_leases;
}

static const struct lease_entry *find_lease(const struct lease_entry *leases, int n, const uint8_t mac[6])
{
	for (int i = 0; i < n; i++) {
		if (memcmp(leases[i].mac, mac, 6) == 0)
			return &leases[i];
	}
	return NULL;
}

static void add_client_ip(struct client_entry *c, int family, const void *addr, const char *str)
{
	size_t alen = (family == AF_INET) ? 4 : 16;
	for (int i = 0; i < c->n_ips; i++) {
		if (c->ips[i].family == family && memcmp(c->ips[i].addr, addr, alen) == 0)
			return;
	}
	if (c->n_ips >= MAX_IPS_PER_CLIENT)
		return;
	c->ips[c->n_ips].family = family;
	memcpy(c->ips[c->n_ips].addr, addr, alen);
	snprintf(c->ips[c->n_ips].str, sizeof(c->ips[c->n_ips].str), "%s", str);
	c->n_ips++;
}

static struct client_entry *find_or_add_client(struct client_entry *clients, int *count,
					       const uint8_t mac[6], const char *dev,
					       const struct lease_entry *leases, int n_leases)
{
	for (int i = 0; i < *count; i++) {
		if (memcmp(clients[i].mac, mac, 6) == 0)
			return &clients[i];
	}
	if (*count >= MAX_CLIENTS)
		return NULL;
	struct client_entry *c = &clients[(*count)++];
	memset(c, 0, sizeof(*c));
	memcpy(c->mac, mac, 6);
	snprintf(c->mac_str, sizeof(c->mac_str), "%02x:%02x:%02x:%02x:%02x:%02x",
		 mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
	snprintf(c->dev, sizeof(c->dev), "%s", dev);
	const struct lease_entry *le = find_lease(leases, n_leases, mac);
	if (le) {
		snprintf(c->hostname, sizeof(c->hostname), "%s", le->hostname);
		if (le->ip[0]) {
			snprintf(c->ip, sizeof(c->ip), "%s", le->ip);
			struct in_addr ina;
			if (inet_pton(AF_INET, le->ip, &ina) == 1)
				add_client_ip(c, AF_INET, &ina, le->ip);
		}
	}
	return c;
}

/* ---------------- Netlink helpers ---------------- */

static int open_netlink(int proto)
{
	int fd = socket(AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC, proto);
	if (fd < 0)
		return -1;
	int rcvbuf = 256 * 1024;
	setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &rcvbuf, sizeof(rcvbuf));
	struct timeval tv = { .tv_sec = 0, .tv_usec = 300000 };
	setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
	struct sockaddr_nl sa = { .nl_family = AF_NETLINK };
	if (bind(fd, (struct sockaddr *)&sa, sizeof(sa)) < 0) {
		close(fd);
		return -1;
	}
	return fd;
}

static int get_nl_route_fd(void)
{
	if (g_nl_route_fd < 0)
		g_nl_route_fd = open_netlink(NETLINK_ROUTE);
	return g_nl_route_fd;
}

static int get_nl_nf_fd(void)
{
	if (g_nl_nf_fd < 0)
		g_nl_nf_fd = open_netlink(NETLINK_NETFILTER);
	return g_nl_nf_fd;
}

/* 1. Bridge FDB via persistent NETLINK_ROUTE (RTM_GETNEIGH, AF_BRIDGE) */
static bool netlink_read_fdb(struct fdb_entry *out, int max_n, int *count_out)
{
	*count_out = 0;
	unsigned int br_idx = if_nametoindex("br-lan");
	int fd = get_nl_route_fd();
	if (fd < 0)
		return false;

	uint32_t seq = ++g_nl_seq;
	struct {
		struct nlmsghdr nlh;
		struct ndmsg ndm;
	} req;
	memset(&req, 0, sizeof(req));
	req.nlh.nlmsg_len = NLMSG_LENGTH(sizeof(struct ndmsg));
	req.nlh.nlmsg_type = RTM_GETNEIGH;
	req.nlh.nlmsg_flags = NLM_F_REQUEST | NLM_F_DUMP;
	req.nlh.nlmsg_seq = seq;
	req.ndm.ndm_family = AF_BRIDGE;

	struct sockaddr_nl dst = { .nl_family = AF_NETLINK };
	if (sendto(fd, &req, req.nlh.nlmsg_len, 0, (struct sockaddr *)&dst, sizeof(dst)) < 0) {
		close(fd);
		g_nl_route_fd = -1;
		return false;
	}

	bool ok = false;
	bool done = false;
	int count = 0;

	while (!done) {
		ssize_t len = recv(fd, g_nl_buf, NL_BUF_SIZE, 0);
		if (len <= 0) {
			close(fd);
			g_nl_route_fd = -1;
			break;
		}
		for (struct nlmsghdr *nh = (struct nlmsghdr *)g_nl_buf;
		     NLMSG_OK(nh, (unsigned int)len);
		     nh = NLMSG_NEXT(nh, len)) {
			if (nh->nlmsg_seq != seq)
				continue;
			if (nh->nlmsg_type == NLMSG_DONE) {
				done = true;
				ok = true;
				break;
			}
			if (nh->nlmsg_type == NLMSG_ERROR) {
				done = true;
				break;
			}
			if (nh->nlmsg_type != RTM_NEWNEIGH)
				continue;
			ok = true;
			struct ndmsg *ndm = NLMSG_DATA(nh);
			if ((ndm->ndm_state & NUD_PERMANENT) || (ndm->ndm_flags & NTF_SELF))
				continue;
			if (br_idx && (unsigned int)ndm->ndm_ifindex == br_idx)
				continue;

			const uint8_t *lladdr = NULL;
			int master_idx = 0;
			int attr_len = (int)(nh->nlmsg_len - NLMSG_LENGTH(sizeof(*ndm)));
			for (struct rtattr *rta = (struct rtattr *)((char *)ndm + NLMSG_ALIGN(sizeof(*ndm)));
			     RTA_OK(rta, attr_len);
			     rta = RTA_NEXT(rta, attr_len)) {
				if (rta->rta_type == NDA_LLADDR && RTA_PAYLOAD(rta) >= 6)
					lladdr = RTA_DATA(rta);
				else if (rta->rta_type == NDA_MASTER && RTA_PAYLOAD(rta) >= 4)
					master_idx = *(int *)RTA_DATA(rta);
			}
			if (!lladdr)
				continue;
			if (br_idx && master_idx && (unsigned int)master_idx != br_idx)
				continue;

			char iftmp[IFNAMSIZ];
			const char *ifname = cached_ifname((unsigned int)ndm->ndm_ifindex, iftmp);
			if (!ifname)
				continue;
			if (strcmp(ifname, "br-lan") == 0)
				continue;

			/* update or insert */
			bool updated = false;
			for (int i = 0; i < count; i++) {
				if (memcmp(out[i].mac, lladdr, 6) == 0) {
					snprintf(out[i].ifname, IFNAMSIZ, "%s", ifname);
					updated = true;
					break;
				}
			}
			if (!updated && count < max_n) {
				memcpy(out[count].mac, lladdr, 6);
				snprintf(out[count].ifname, IFNAMSIZ, "%s", ifname);
				count++;
			}
		}
	}

	*count_out = count;
	return ok;
}

/* 2. Neighbors via persistent NETLINK_ROUTE (RTM_GETNEIGH, AF_UNSPEC -> IPv4 + IPv6) */
static int netlink_read_neighbors(struct client_entry *clients, int max_clients,
				  const struct lease_entry *leases, int n_leases)
{
	int count = 0;
	int fd = get_nl_route_fd();
	if (fd < 0)
		return 0;

	uint32_t seq = ++g_nl_seq;
	struct {
		struct nlmsghdr nlh;
		struct ndmsg ndm;
	} req;
	memset(&req, 0, sizeof(req));
	req.nlh.nlmsg_len = NLMSG_LENGTH(sizeof(struct ndmsg));
	req.nlh.nlmsg_type = RTM_GETNEIGH;
	req.nlh.nlmsg_flags = NLM_F_REQUEST | NLM_F_DUMP;
	req.nlh.nlmsg_seq = seq;
	req.ndm.ndm_family = AF_UNSPEC;

	struct sockaddr_nl dst = { .nl_family = AF_NETLINK };
	if (sendto(fd, &req, req.nlh.nlmsg_len, 0, (struct sockaddr *)&dst, sizeof(dst)) < 0) {
		close(fd);
		g_nl_route_fd = -1;
		return 0;
	}

	bool done = false;
	while (!done) {
		ssize_t len = recv(fd, g_nl_buf, NL_BUF_SIZE, 0);
		if (len <= 0) {
			close(fd);
			g_nl_route_fd = -1;
			break;
		}
		for (struct nlmsghdr *nh = (struct nlmsghdr *)g_nl_buf;
		     NLMSG_OK(nh, (unsigned int)len);
		     nh = NLMSG_NEXT(nh, len)) {
			if (nh->nlmsg_seq != seq)
				continue;
			if (nh->nlmsg_type == NLMSG_DONE || nh->nlmsg_type == NLMSG_ERROR) {
				done = true;
				break;
			}
			if (nh->nlmsg_type != RTM_NEWNEIGH)
				continue;
			struct ndmsg *ndm = NLMSG_DATA(nh);
			if (ndm->ndm_family != AF_INET && ndm->ndm_family != AF_INET6)
				continue;
			if (ndm->ndm_state & (NUD_FAILED | NUD_INCOMPLETE | NUD_NOARP))
				continue;

			const uint8_t *lladdr = NULL;
			const void *ip_data = NULL;
			int attr_len = (int)(nh->nlmsg_len - NLMSG_LENGTH(sizeof(*ndm)));
			for (struct rtattr *rta = (struct rtattr *)((char *)ndm + NLMSG_ALIGN(sizeof(*ndm)));
			     RTA_OK(rta, attr_len);
			     rta = RTA_NEXT(rta, attr_len)) {
				if (rta->rta_type == NDA_LLADDR && RTA_PAYLOAD(rta) >= 6)
					lladdr = RTA_DATA(rta);
				else if (rta->rta_type == NDA_DST)
					ip_data = RTA_DATA(rta);
			}
			if (!lladdr || !ip_data)
				continue;

			/* skip fe80:: link-local IPv6 */
			if (ndm->ndm_family == AF_INET6) {
				const uint8_t *a6 = ip_data;
				if (a6[0] == 0xfe && (a6[1] & 0xc0) == 0x80)
					continue;
			}

			char ip_str[INET6_ADDRSTRLEN];
			if (!inet_ntop(ndm->ndm_family, ip_data, ip_str, sizeof(ip_str)))
				continue;

			char devtmp[IFNAMSIZ] = "";
			const char *dev = cached_ifname((unsigned int)ndm->ndm_ifindex, devtmp);
			if (!dev)
				continue;

			struct client_entry *c = find_or_add_client(clients, &count, lladdr, dev, leases, n_leases);
			if (!c)
				continue;

			bool is_active = (ndm->ndm_state & (NUD_REACHABLE | NUD_DELAY | NUD_PROBE)) != 0;
			if (is_active)
				c->active = true;

			add_client_ip(c, ndm->ndm_family, ip_data, ip_str);
			if (ndm->ndm_family == AF_INET) {
				if (!c->has_v4) {
					snprintf(c->ip, sizeof(c->ip), "%s", ip_str);
					c->has_v4 = true;
				}
			} else if (!c->ip[0]) {
				snprintf(c->ip, sizeof(c->ip), "%s", ip_str);
			}
		}
	}

	(void)max_clients;
	return count;
}

static uint32_t ip_hash_fn(int family, const uint8_t *addr)
{
	uint32_t h = 2166136261u ^ (uint32_t)family;
	size_t alen = (family == AF_INET) ? 4 : 16;
	for (size_t i = 0; i < alen; i++) {
		h ^= addr[i];
		h *= 16777619u;
	}
	return h & IP_HASH_MASK;
}

static void ip_hash_build(const struct client_entry *clients, int n_clients)
{
	for (int i = 0; i < IP_HASH_SIZE; i++)
		g_ip_hash[i].client_idx = -1;
	for (int i = 0; i < n_clients; i++) {
		for (int j = 0; j < clients[i].n_ips; j++) {
			size_t alen = (clients[i].ips[j].family == AF_INET) ? 4 : 16;
			uint32_t slot = ip_hash_fn(clients[i].ips[j].family, clients[i].ips[j].addr);
			for (int k = 0; k < IP_HASH_SIZE; k++) {
				uint32_t idx = (slot + (uint32_t)k) & IP_HASH_MASK;
				if (g_ip_hash[idx].client_idx < 0) {
					g_ip_hash[idx].family = clients[i].ips[j].family;
					memcpy(g_ip_hash[idx].addr, clients[i].ips[j].addr, alen);
					g_ip_hash[idx].client_idx = i;
					break;
				}
			}
		}
	}
}

static struct client_entry *find_client_by_ip(struct client_entry *clients, int n_clients,
					      int family, const void *addr)
{
	(void)n_clients;
	size_t alen = (family == AF_INET) ? 4 : 16;
	uint32_t slot = ip_hash_fn(family, addr);
	for (int k = 0; k < IP_HASH_SIZE; k++) {
		uint32_t idx = (slot + (uint32_t)k) & IP_HASH_MASK;
		if (g_ip_hash[idx].client_idx < 0)
			return NULL;
		if (g_ip_hash[idx].family == family &&
		    memcmp(g_ip_hash[idx].addr, addr, alen) == 0)
			return &clients[g_ip_hash[idx].client_idx];
	}
	return NULL;
}

/* 3. Conntrack via persistent NETLINK_NETFILTER (IPCTNL_MSG_CT_GET) */
static bool netlink_read_conntrack(struct client_entry *clients, int n_clients,
				   struct ct_stats *st)
{
	memset(st, 0, sizeof(*st));
	int fd = get_nl_nf_fd();
	if (fd < 0)
		return false;

	if (n_clients > 0)
		ip_hash_build(clients, n_clients);

	uint32_t seq = ++g_nl_seq;
	struct {
		struct nlmsghdr nlh;
		struct nfgenmsg nfg;
	} req;
	memset(&req, 0, sizeof(req));
	req.nlh.nlmsg_len = NLMSG_LENGTH(sizeof(struct nfgenmsg));
	req.nlh.nlmsg_type = (NFNL_SUBSYS_CTNETLINK << 8) | IPCTNL_MSG_CT_GET;
	req.nlh.nlmsg_flags = NLM_F_REQUEST | NLM_F_DUMP;
	req.nlh.nlmsg_seq = seq;
	req.nfg.nfgen_family = AF_UNSPEC;
	req.nfg.version = NFNETLINK_V0;
	req.nfg.res_id = 0;

	struct sockaddr_nl dst = { .nl_family = AF_NETLINK };
	if (sendto(fd, &req, req.nlh.nlmsg_len, 0, (struct sockaddr *)&dst, sizeof(dst)) < 0) {
		close(fd);
		g_nl_nf_fd = -1;
		return false;
	}

	bool ok = false;
	bool done = false;

	while (!done && st->total_flows < MAX_CT_ENTRIES) {
		ssize_t len = recv(fd, g_nl_buf, NL_BUF_SIZE, 0);
		if (len <= 0) {
			close(fd);
			g_nl_nf_fd = -1;
			break;
		}
		for (struct nlmsghdr *nh = (struct nlmsghdr *)g_nl_buf;
		     NLMSG_OK(nh, (unsigned int)len) && st->total_flows < MAX_CT_ENTRIES;
		     nh = NLMSG_NEXT(nh, len)) {
			if (nh->nlmsg_seq != seq)
				continue;
			if (nh->nlmsg_type == NLMSG_DONE) {
				done = true;
				ok = true;
				break;
			}
			if (nh->nlmsg_type == NLMSG_ERROR) {
				done = true;
				break;
			}
			if (nh->nlmsg_len < NLMSG_LENGTH(sizeof(struct nfgenmsg)))
				continue;

			ok = true;
			st->total_flows++;

			struct nfgenmsg *nfg = NLMSG_DATA(nh);
			uint32_t status = 0;
			uint8_t proto = 0;
			const void *src_ip = NULL, *dst_ip = NULL;
			int ip_family = 0;

			int rem = (int)(nh->nlmsg_len - NLMSG_LENGTH(sizeof(*nfg)));
			struct nlattr *nla = (struct nlattr *)((char *)nfg + NLMSG_ALIGN(sizeof(*nfg)));
			while (rem >= (int)sizeof(struct nlattr) && nla->nla_len >= sizeof(struct nlattr) && nla->nla_len <= rem) {
				int type = nla->nla_type & NLA_TYPE_MASK;
				int plen = (int)nla->nla_len - NLA_HDRLEN;
				void *pdata = (char *)nla + NLA_HDRLEN;

				if (type == CTA_STATUS && plen >= 4) {
					status = ntohl(*(uint32_t *)pdata);
				} else if (type == CTA_TUPLE_ORIG && n_clients > 0) {
					int trem = plen;
					struct nlattr *tattr = pdata;
					while (trem >= (int)sizeof(struct nlattr) && tattr->nla_len >= sizeof(struct nlattr) && tattr->nla_len <= trem) {
						int ttype = tattr->nla_type & NLA_TYPE_MASK;
						int tplen = (int)tattr->nla_len - NLA_HDRLEN;
						void *tpdata = (char *)tattr + NLA_HDRLEN;

						if (ttype == CTA_TUPLE_IP) {
							int irem = tplen;
							struct nlattr *iattr = tpdata;
							while (irem >= (int)sizeof(struct nlattr) && iattr->nla_len >= sizeof(struct nlattr) && iattr->nla_len <= irem) {
								int itype = iattr->nla_type & NLA_TYPE_MASK;
								int iplen = (int)iattr->nla_len - NLA_HDRLEN;
								void *ipdata = (char *)iattr + NLA_HDRLEN;
								if (itype == CTA_IP_V4_SRC && iplen == 4) {
									ip_family = AF_INET;
									src_ip = ipdata;
								} else if (itype == CTA_IP_V4_DST && iplen == 4) {
									ip_family = AF_INET;
									dst_ip = ipdata;
								} else if (itype == CTA_IP_V6_SRC && iplen == 16) {
									ip_family = AF_INET6;
									src_ip = ipdata;
								} else if (itype == CTA_IP_V6_DST && iplen == 16) {
									ip_family = AF_INET6;
									dst_ip = ipdata;
								}
								int istep = NLA_ALIGN(iattr->nla_len);
								if (istep <= 0) break;
								irem -= istep;
								iattr = (struct nlattr *)((char *)iattr + istep);
							}
						} else if (ttype == CTA_TUPLE_PROTO) {
							int prem = tplen;
							struct nlattr *pattr = tpdata;
							while (prem >= (int)sizeof(struct nlattr) && pattr->nla_len >= sizeof(struct nlattr) && pattr->nla_len <= prem) {
								int ptype = pattr->nla_type & NLA_TYPE_MASK;
								int pplen = (int)pattr->nla_len - NLA_HDRLEN;
								if (ptype == CTA_PROTO_NUM && pplen >= 1)
									proto = *(uint8_t *)((char *)pattr + NLA_HDRLEN);
								int pstep = NLA_ALIGN(pattr->nla_len);
								if (pstep <= 0) break;
								prem -= pstep;
								pattr = (struct nlattr *)((char *)pattr + pstep);
							}
						}

						int tstep = NLA_ALIGN(tattr->nla_len);
						if (tstep <= 0) break;
						trem -= tstep;
						tattr = (struct nlattr *)((char *)tattr + tstep);
					}
				} else if (type == CTA_TUPLE_ORIG) {
					/* still extract proto even if n_clients == 0 */
					int trem = plen;
					struct nlattr *tattr = pdata;
					while (trem >= (int)sizeof(struct nlattr) && tattr->nla_len >= sizeof(struct nlattr) && tattr->nla_len <= trem) {
						if ((tattr->nla_type & NLA_TYPE_MASK) == CTA_TUPLE_PROTO) {
							int prem = (int)tattr->nla_len - NLA_HDRLEN;
							struct nlattr *pattr = (struct nlattr *)((char *)tattr + NLA_HDRLEN);
							while (prem >= (int)sizeof(struct nlattr) && pattr->nla_len >= sizeof(struct nlattr) && pattr->nla_len <= prem) {
								if ((pattr->nla_type & NLA_TYPE_MASK) == CTA_PROTO_NUM && (int)pattr->nla_len - NLA_HDRLEN >= 1)
									proto = *(uint8_t *)((char *)pattr + NLA_HDRLEN);
								int pstep = NLA_ALIGN(pattr->nla_len);
								if (pstep <= 0) break;
								prem -= pstep;
								pattr = (struct nlattr *)((char *)pattr + pstep);
							}
						}
						int tstep = NLA_ALIGN(tattr->nla_len);
						if (tstep <= 0) break;
						trem -= tstep;
						tattr = (struct nlattr *)((char *)tattr + tstep);
					}
				}

				int step = NLA_ALIGN(nla->nla_len);
				if (step <= 0) break;
				rem -= step;
				nla = (struct nlattr *)((char *)nla + step);
			}

			bool is_hw = (status & IPS_HW_OFFLOAD) != 0;
			bool is_sw = !is_hw && ((status & IPS_OFFLOAD) != 0);
			if (is_hw) st->hw_flows++;
			else if (is_sw) st->sw_flows++;
			else st->cpu_flows++;

			if (proto == IPPROTO_TCP) st->tcp_flows++;
			else if (proto == IPPROTO_UDP) st->udp_flows++;

			if (ip_family && n_clients > 0) {
				struct client_entry *cl = NULL;
				if (src_ip)
					cl = find_client_by_ip(clients, n_clients, ip_family, src_ip);
				if (!cl && dst_ip)
					cl = find_client_by_ip(clients, n_clients, ip_family, dst_ip);
				if (cl) {
					if (is_hw) cl->hw_flows++;
					else if (is_sw) cl->sw_flows++;
					else cl->cpu_flows++;
				}
			}
		}
	}

	return ok;
}

/* ---------------- netifd ubus callback ---------------- */

static void netif_dump_cb(struct ubus_request *req, int type, struct blob_attr *msg)
{
	(void)type;
	struct wan_state *ws = req->priv;
	if (!msg || !ws)
		return;

	struct blob_attr *cur;
	int rem;
	blobmsg_for_each_attr(cur, msg, rem) {
		if (strcmp(blobmsg_name(cur), "interface") != 0 || blobmsg_type(cur) != BLOBMSG_TYPE_ARRAY)
			continue;
		struct blob_attr *it;
		int irem;
		blobmsg_for_each_attr(it, cur, irem) {
			if (blobmsg_type(it) != BLOBMSG_TYPE_TABLE)
				continue;
			const char *ifname = NULL, *proto = NULL, *l3dev = NULL, *dev = NULL;
			bool up = false;
			uint32_t uptime = 0;
			struct blob_attr *v4arr = NULL, *v6arr = NULL, *v6p = NULL, *v6pa = NULL;

			struct blob_attr *f;
			int frem;
			blobmsg_for_each_attr(f, it, frem) {
				const char *fn = blobmsg_name(f);
				if (strcmp(fn, "interface") == 0 && blobmsg_type(f) == BLOBMSG_TYPE_STRING)
					ifname = blobmsg_get_string(f);
				else if (strcmp(fn, "up") == 0 && blobmsg_type(f) == BLOBMSG_TYPE_BOOL)
					up = blobmsg_get_bool(f);
				else if (strcmp(fn, "proto") == 0 && blobmsg_type(f) == BLOBMSG_TYPE_STRING)
					proto = blobmsg_get_string(f);
				else if (strcmp(fn, "l3_device") == 0 && blobmsg_type(f) == BLOBMSG_TYPE_STRING)
					l3dev = blobmsg_get_string(f);
				else if (strcmp(fn, "device") == 0 && blobmsg_type(f) == BLOBMSG_TYPE_STRING)
					dev = blobmsg_get_string(f);
				else if (strcmp(fn, "uptime") == 0 && blobmsg_type(f) == BLOBMSG_TYPE_INT32)
					uptime = blobmsg_get_u32(f);
				else if (strcmp(fn, "ipv4-address") == 0 && blobmsg_type(f) == BLOBMSG_TYPE_ARRAY)
					v4arr = f;
				else if (strcmp(fn, "ipv6-address") == 0 && blobmsg_type(f) == BLOBMSG_TYPE_ARRAY)
					v6arr = f;
				else if (strcmp(fn, "ipv6-prefix") == 0 && blobmsg_type(f) == BLOBMSG_TYPE_ARRAY)
					v6p = f;
				else if (strcmp(fn, "ipv6-prefix-assignment") == 0 && blobmsg_type(f) == BLOBMSG_TYPE_ARRAY)
					v6pa = f;
			}

			if (!ifname)
				continue;
			if (strcmp(ifname, "lan") == 0 && up)
				ws->lan_up = true;

			if (strncmp(ifname, "wan", 3) == 0 || strncmp(ifname, "pppoe", 5) == 0) {
				size_t ilen = strlen(ifname);
				bool is_v6_only = (ilen > 0 && ifname[ilen - 1] == '6');
				if (up && !is_v6_only) {
					ws->up = true;
					snprintf(ws->proto, sizeof(ws->proto), "%s", proto ? proto : "");
					snprintf(ws->iface, sizeof(ws->iface), "%s", ifname);
					snprintf(ws->device, sizeof(ws->device), "%s", l3dev ? l3dev : (dev ? dev : "pon"));
					ws->uptime = uptime;
				}
				if (v4arr && !ws->ipv4[0]) {
					struct blob_attr *ae;
					int arem;
					blobmsg_for_each_attr(ae, v4arr, arem) {
						struct blob_attr *af;
						int afrem;
						blobmsg_for_each_attr(af, ae, afrem) {
							if (strcmp(blobmsg_name(af), "address") == 0 && blobmsg_type(af) == BLOBMSG_TYPE_STRING) {
								snprintf(ws->ipv4, sizeof(ws->ipv4), "%s", blobmsg_get_string(af));
								break;
							}
						}
						if (ws->ipv4[0]) break;
					}
				}
				if (v6arr) {
					struct blob_attr *ae;
					int arem;
					blobmsg_for_each_attr(ae, v6arr, arem) {
						struct blob_attr *af;
						int afrem;
						blobmsg_for_each_attr(af, ae, afrem) {
							if (strcmp(blobmsg_name(af), "address") == 0 && blobmsg_type(af) == BLOBMSG_TYPE_STRING) {
								const char *a = blobmsg_get_string(af);
								if (a && strncmp(a, "fe80:", 5) != 0) {
									ws->has_v6_global = true;
									if (!ws->ipv6[0])
										snprintf(ws->ipv6, sizeof(ws->ipv6), "%s", a);
								}
							}
						}
					}
				}
				if (v6p && blobmsg_len(v6p) > 0)
					ws->has_v6_global = true;
				if (v6pa && blobmsg_len(v6pa) > 0)
					ws->has_v6_global = true;
			}
		}
	}
}

static void fetch_wan_state(struct ubus_context *ctx, struct wan_state *ws)
{
	time_t now = time(NULL);
	if (g_wan_ts && (now - g_wan_ts) < 2) {
		*ws = g_wan_cache;
		return;
	}
	memset(ws, 0, sizeof(*ws));
	snprintf(ws->device, sizeof(ws->device), "pon");
	if (!g_netif_id) {
		if (ubus_lookup_id(ctx, "network.interface", &g_netif_id) != 0)
			g_netif_id = 0;
	}
	if (g_netif_id) {
		if (ubus_invoke(ctx, g_netif_id, "dump", NULL, netif_dump_cb, ws, 500) != 0) {
			g_netif_id = 0;
			if (ubus_lookup_id(ctx, "network.interface", &g_netif_id) == 0)
				ubus_invoke(ctx, g_netif_id, "dump", NULL, netif_dump_cb, ws, 500);
		}
	}
	g_wan_cache = *ws;
	g_wan_ts = now;
}

/* ---------------- topology store cache ---------------- */

static const char *load_store_json(void)
{
	if (g_store_json)
		return g_store_json;
	char *raw = read_file_buf(TOPO_FILE, 128 * 1024, NULL);
	if (raw && raw[0]) {
		json_object *obj = json_tokener_parse(raw);
		free(raw);
		if (obj && json_object_is_type(obj, json_type_object)) {
			const char *s = json_object_to_json_string_ext(obj, JSON_C_TO_STRING_PLAIN);
			g_store_json = strdup(s);
			json_object_put(obj);
			return g_store_json;
		}
		if (obj)
			json_object_put(obj);
	}
	free(raw);
	g_store_json = strdup("{\"revision\":0,\"nodes\":[],\"links\":{},\"positions\":{}}");
	return g_store_json;
}

static void add_store_blob(void)
{
	if (!g_store_blob_ok) {
		const char *s = load_store_json();
		blob_buf_init(&g_store_blob, 0);
		if (blobmsg_add_json_from_string(&g_store_blob, s)) {
			g_store_blob_ok = true;
		} else {
			void *tbl = blobmsg_open_table(&b, "store");
			blobmsg_add_u32(&b, "revision", 0);
			void *a = blobmsg_open_array(&b, "nodes");
			blobmsg_close_array(&b, a);
			void *l = blobmsg_open_table(&b, "links");
			blobmsg_close_table(&b, l);
			void *p = blobmsg_open_table(&b, "positions");
			blobmsg_close_table(&b, p);
			blobmsg_close_table(&b, tbl);
			return;
		}
	}
	void *tbl = blobmsg_open_table(&b, "store");
	struct blob_attr *cur;
	int rem;
	blobmsg_for_each_attr(cur, g_store_blob.head, rem)
		blobmsg_add_blob(&b, cur);
	blobmsg_close_table(&b, tbl);
}

/* ---------------- ubus method handlers ---------------- */

static int rpc_graphite_toolbar(struct ubus_context *ctx, struct ubus_object *obj,
				struct ubus_request_data *req, const char *method,
				struct blob_attr *msg)
{
	(void)obj; (void)method; (void)msg;
	blob_buf_init(&b, 0);
	blobmsg_add_u32(&b, "ts", (uint32_t)time(NULL));

	double temp_c = 0.0;
	if (get_thermal(&temp_c))
		blobmsg_add_double(&b, "temp_c", temp_c);
	else
		blobmsg_add_field(&b, BLOBMSG_TYPE_UNSPEC, "temp_c", NULL, 0);

	uint64_t cpu_total = 0, cpu_idle = 0;
	if (read_cpu_stat(&cpu_total, &cpu_idle)) {
		void *cs = blobmsg_open_table(&b, "cpu_stat");
		blobmsg_add_u64(&b, "total", cpu_total);
		blobmsg_add_u64(&b, "idle", cpu_idle);
		blobmsg_close_table(&b, cs);
	}

	blobmsg_add_u32(&b, "ram_pct", (uint32_t)read_ram_pct(NULL));

	struct netdev_stat devs[64];
	int ndev_n = read_netdevs(devs, 64);
	const struct netdev_stat *wn = find_netdev(devs, ndev_n, "pppoe-wan");
	if (!wn) wn = find_netdev(devs, ndev_n, "wan");
	if (!wn) wn = find_netdev(devs, ndev_n, "pon");
	void *wt = blobmsg_open_table(&b, "wan_netdev");
	blobmsg_add_u64(&b, "rx_bytes", wn ? wn->rx_bytes : 0);
	blobmsg_add_u64(&b, "rx_pkts", wn ? wn->rx_pkts : 0);
	blobmsg_add_u64(&b, "tx_bytes", wn ? wn->tx_bytes : 0);
	blobmsg_add_u64(&b, "tx_pkts", wn ? wn->tx_pkts : 0);
	blobmsg_close_table(&b, wt);

	ubus_send_reply(ctx, req, b.head);
	return 0;
}

static void attach_fdb_ports(struct client_entry *clients, int n_clients,
			     const struct fdb_entry *fdb, int n_fdb)
{
	for (int i = 0; i < n_clients; i++) {
		clients[i].port[0] = '\0';
		for (int j = 0; j < n_fdb; j++) {
			if (memcmp(clients[i].mac, fdb[j].mac, 6) == 0) {
				snprintf(clients[i].port, IFNAMSIZ, "%s", fdb[j].ifname);
				break;
			}
		}
	}
}

static int rpc_graphite_topology_data(struct ubus_context *ctx, struct ubus_object *obj,
				      struct ubus_request_data *req, const char *method,
				      struct blob_attr *msg)
{
	(void)obj; (void)method; (void)msg;
	struct netdev_stat devs[64];
	int ndev_n = read_netdevs(devs, 64);

	static struct fdb_entry fdb[MAX_FDB];
	static struct client_entry clients[MAX_CLIENTS];

	int n_leases = 0;
	const struct lease_entry *leases = get_cached_leases(&n_leases);
	int n_fdb = 0;
	bool fdb_ok = netlink_read_fdb(fdb, MAX_FDB, &n_fdb);
	int n_clients = netlink_read_neighbors(clients, MAX_CLIENTS, leases, n_leases);
	attach_fdb_ports(clients, n_clients, fdb, n_fdb);

	blob_buf_init(&b, 0);
	blobmsg_add_u32(&b, "ts", (uint32_t)time(NULL));
	blobmsg_add_u8(&b, "fdb_ok", fdb_ok);
	add_ports_blob(devs, ndev_n, true);

	void *carr = blobmsg_open_array(&b, "clients");
	for (int i = 0; i < n_clients; i++) {
		void *ct = blobmsg_open_table(&b, NULL);
		blobmsg_add_string(&b, "ip", clients[i].ip);
		blobmsg_add_string(&b, "mac", clients[i].mac_str);
		blobmsg_add_string(&b, "dev", clients[i].dev);
		blobmsg_add_string(&b, "hostname", clients[i].hostname);
		blobmsg_add_u8(&b, "active", clients[i].active);
		blobmsg_add_string(&b, "port", clients[i].port);
		blobmsg_close_table(&b, ct);
	}
	blobmsg_close_array(&b, carr);

	add_store_blob();
	ubus_send_reply(ctx, req, b.head);
	return 0;
}

enum {
	TOPO_SAVE_DATA,
	__TOPO_SAVE_MAX
};

static const struct blobmsg_policy topo_save_policy[__TOPO_SAVE_MAX] = {
	[TOPO_SAVE_DATA] = { .name = "data", .type = BLOBMSG_TYPE_STRING },
};

static int rpc_graphite_topology_save(struct ubus_context *ctx, struct ubus_object *obj,
				      struct ubus_request_data *req, const char *method,
				      struct blob_attr *msg)
{
	(void)obj; (void)method;
	struct blob_attr *tb[__TOPO_SAVE_MAX] = { 0 };
	blobmsg_parse(topo_save_policy, __TOPO_SAVE_MAX, tb, blob_data(msg), blob_len(msg));

	blob_buf_init(&b, 0);
	if (!tb[TOPO_SAVE_DATA]) {
		blobmsg_add_u8(&b, "ok", false);
		blobmsg_add_string(&b, "error", "missing_data");
		ubus_send_reply(ctx, req, b.head);
		return 0;
	}

	const char *data_str = blobmsg_get_string(tb[TOPO_SAVE_DATA]);
	json_object *payload = json_tokener_parse(data_str);
	if (!payload || !json_object_is_type(payload, json_type_object)) {
		if (payload) json_object_put(payload);
		blobmsg_add_u8(&b, "ok", false);
		blobmsg_add_string(&b, "error", "invalid_json");
		ubus_send_reply(ctx, req, b.head);
		return 0;
	}

	int cur_rev = 0;
	json_object *cur_obj = json_tokener_parse(load_store_json());
	if (cur_obj) {
		json_object *rev_j = NULL;
		if (json_object_object_get_ex(cur_obj, "revision", &rev_j))
			cur_rev = json_object_get_int(rev_j);
		json_object_put(cur_obj);
	}
	int next_rev = cur_rev + 1;

	json_object *saved = json_object_new_object();
	json_object_object_add(saved, "revision", json_object_new_int(next_rev));
	json_object_object_add(saved, "updated_at", json_object_new_int64((int64_t)time(NULL)));

	json_object *v = NULL;
	if (json_object_object_get_ex(payload, "nodes", &v) && json_object_is_type(v, json_type_array))
		json_object_object_add(saved, "nodes", json_object_get(v));
	else
		json_object_object_add(saved, "nodes", json_object_new_array());

	if (json_object_object_get_ex(payload, "links", &v) && json_object_is_type(v, json_type_object))
		json_object_object_add(saved, "links", json_object_get(v));
	else
		json_object_object_add(saved, "links", json_object_new_object());

	if (json_object_object_get_ex(payload, "positions", &v) && json_object_is_type(v, json_type_object))
		json_object_object_add(saved, "positions", json_object_get(v));
	else
		json_object_object_add(saved, "positions", json_object_new_object());

	json_object_put(payload);

	mkdir(TOPO_DIR, 0755);
	const char *out_str = json_object_to_json_string_ext(saved, JSON_C_TO_STRING_PRETTY);
	FILE *fp = fopen(TOPO_FILE, "w");
	if (fp) {
		fputs(out_str, fp);
		fputc('\n', fp);
		fclose(fp);
	}

	free(g_store_json);
	g_store_json = strdup(json_object_to_json_string_ext(saved, JSON_C_TO_STRING_PLAIN));
	g_store_blob_ok = false;
	json_object_put(saved);

	blobmsg_add_u8(&b, "ok", fp != NULL);
	blobmsg_add_u32(&b, "revision", (uint32_t)next_rev);
	ubus_send_reply(ctx, req, b.head);
	return 0;
}

static int rpc_graphite_overview(struct ubus_context *ctx, struct ubus_object *obj,
				 struct ubus_request_data *req, const char *method,
				 struct blob_attr *msg)
{
	(void)obj; (void)method; (void)msg;
	load_board_info();

	uint32_t uptime = 0;
	int ram_pct = read_ram_pct(&uptime);

	struct netdev_stat devs[64];
	int ndev_n = read_netdevs(devs, 64);

	long ct_count = 0, ct_max = 0;
	read_long_file("/proc/sys/net/netfilter/nf_conntrack_count", &ct_count);
	read_long_file("/proc/sys/net/netfilter/nf_conntrack_max", &ct_max);

	static struct fdb_entry fdb[MAX_FDB];
	static struct client_entry clients[MAX_CLIENTS];

	int n_leases = 0;
	const struct lease_entry *leases = get_cached_leases(&n_leases);
	int n_fdb = 0;
	bool fdb_ok = netlink_read_fdb(fdb, MAX_FDB, &n_fdb);
	int n_clients = netlink_read_neighbors(clients, MAX_CLIENTS, leases, n_leases);
	attach_fdb_ports(clients, n_clients, fdb, n_fdb);

	struct ct_stats ct;
	netlink_read_conntrack(clients, n_clients, &ct);

	bool fw_sw = false, fw_hw = false;
	read_fw_offload(&fw_sw, &fw_hw);

	struct wan_state ws;
	fetch_wan_state(ctx, &ws);

	blob_buf_init(&b, 0);
	blobmsg_add_u32(&b, "ts", (uint32_t)time(NULL));
	blobmsg_add_string(&b, "model", g_model);
	blobmsg_add_string(&b, "kernel", g_kernel);
	blobmsg_add_string(&b, "hostname", g_hostname);
	blobmsg_add_string(&b, "release", g_release);
	blobmsg_add_u32(&b, "uptime", uptime);

	double temp_c = 0.0;
	if (get_thermal(&temp_c))
		blobmsg_add_double(&b, "temp_c", temp_c);
	else
		blobmsg_add_field(&b, BLOBMSG_TYPE_UNSPEC, "temp_c", NULL, 0);

	uint64_t cpu_total = 0, cpu_idle = 0;
	if (read_cpu_stat(&cpu_total, &cpu_idle)) {
		void *cs = blobmsg_open_table(&b, "cpu_stat");
		blobmsg_add_u64(&b, "total", cpu_total);
		blobmsg_add_u64(&b, "idle", cpu_idle);
		blobmsg_close_table(&b, cs);
	}

	blobmsg_add_u32(&b, "ram_pct", (uint32_t)ram_pct);
	blobmsg_add_u32(&b, "conntrack", ct_count > 0 ? (uint32_t)ct_count : 0);
	blobmsg_add_u32(&b, "conntrack_max", ct_max > 0 ? (uint32_t)ct_max : 0);
	blobmsg_add_u8(&b, "lan_up", ws.lan_up);

	void *wt = blobmsg_open_table(&b, "wan");
	blobmsg_add_u8(&b, "up", ws.up);
	blobmsg_add_string(&b, "proto", ws.proto);
	blobmsg_add_string(&b, "iface", ws.iface);
	blobmsg_add_string(&b, "device", ws.device);
	blobmsg_add_string(&b, "ipv4", ws.ipv4);
	blobmsg_add_string(&b, "ipv6", ws.ipv6);
	blobmsg_add_u8(&b, "has_v6_global", ws.has_v6_global);
	blobmsg_add_u32(&b, "uptime", ws.uptime);
	blobmsg_close_table(&b, wt);

	const struct netdev_stat *wn = find_netdev(devs, ndev_n, ws.device);
	if (!wn) wn = find_netdev(devs, ndev_n, "pon");
	void *wnd = blobmsg_open_table(&b, "wan_netdev");
	blobmsg_add_u64(&b, "rx_bytes", wn ? wn->rx_bytes : 0);
	blobmsg_add_u64(&b, "rx_pkts", wn ? wn->rx_pkts : 0);
	blobmsg_add_u64(&b, "tx_bytes", wn ? wn->tx_bytes : 0);
	blobmsg_add_u64(&b, "tx_pkts", wn ? wn->tx_pkts : 0);
	blobmsg_close_table(&b, wnd);

	const struct netdev_stat *ln = find_netdev(devs, ndev_n, "br-lan");
	if (!ln) ln = find_netdev(devs, ndev_n, "lan1");
	void *lnd = blobmsg_open_table(&b, "lan_netdev");
	blobmsg_add_u64(&b, "rx_bytes", ln ? ln->rx_bytes : 0);
	blobmsg_add_u64(&b, "rx_pkts", ln ? ln->rx_pkts : 0);
	blobmsg_add_u64(&b, "tx_bytes", ln ? ln->tx_bytes : 0);
	blobmsg_add_u64(&b, "tx_pkts", ln ? ln->tx_pkts : 0);
	blobmsg_close_table(&b, lnd);

	uint32_t lane_sum = ct.hw_flows + ct.sw_flows + ct.cpu_flows;
	if (lane_sum == 0) lane_sum = 1;
	void *off = blobmsg_open_table(&b, "offload");
	blobmsg_add_string(&b, "engine", fw_hw ? "HW Flowtable" : "Software");
	blobmsg_add_u8(&b, "ppu_armed", false);
	blobmsg_add_u8(&b, "fw_sw", fw_sw);
	blobmsg_add_u8(&b, "fw_hw", fw_hw);
	blobmsg_add_u32(&b, "l2b_entries", 0);
	blobmsg_add_u32(&b, "active_bridges", 0);
	blobmsg_add_u32(&b, "hw_flows", ct.hw_flows);
	blobmsg_add_u32(&b, "sw_flows", ct.sw_flows);
	blobmsg_add_u32(&b, "cpu_flows", ct.cpu_flows);
	blobmsg_add_u32(&b, "effective_hw", ct.hw_flows);
	blobmsg_add_u32(&b, "tcp_flows", ct.tcp_flows);
	blobmsg_add_u32(&b, "udp_flows", ct.udp_flows);
	blobmsg_add_double(&b, "hw_pct", ((double)ct.hw_flows * 100.0) / (double)lane_sum);
	blobmsg_add_double(&b, "sw_pct", ((double)ct.sw_flows * 100.0) / (double)lane_sum);
	blobmsg_add_double(&b, "cpu_pct", ((double)ct.cpu_flows * 100.0) / (double)lane_sum);
	blobmsg_close_table(&b, off);

	add_ports_blob(devs, ndev_n, false);

	void *carr = blobmsg_open_array(&b, "clients");
	for (int i = 0; i < n_clients; i++) {
		void *tbl = blobmsg_open_table(&b, NULL);
		blobmsg_add_string(&b, "ip", clients[i].ip);
		blobmsg_add_string(&b, "mac", clients[i].mac_str);
		blobmsg_add_string(&b, "dev", clients[i].dev);
		blobmsg_add_string(&b, "hostname", clients[i].hostname);
		blobmsg_add_u8(&b, "active", clients[i].active);
		blobmsg_add_string(&b, "port", clients[i].port);
		blobmsg_add_u32(&b, "hw_flows", clients[i].hw_flows);
		blobmsg_add_u32(&b, "sw_flows", clients[i].sw_flows);
		blobmsg_add_u32(&b, "cpu_flows", clients[i].cpu_flows);
		blobmsg_add_u32(&b, "flows", clients[i].hw_flows + clients[i].sw_flows + clients[i].cpu_flows);
		blobmsg_close_table(&b, tbl);
	}
	blobmsg_close_array(&b, carr);

	blobmsg_add_u8(&b, "fdb_ok", fdb_ok);
	add_store_blob();

	ubus_send_reply(ctx, req, b.head);
	return 0;
}

static const struct ubus_method graphite_methods[] = {
	UBUS_METHOD_NOARG("toolbar",       rpc_graphite_toolbar),
	UBUS_METHOD_NOARG("overview",      rpc_graphite_overview),
	UBUS_METHOD_NOARG("topology_data", rpc_graphite_topology_data),
	UBUS_METHOD("topology_save",       rpc_graphite_topology_save, topo_save_policy),
};

static struct ubus_object_type graphite_obj_type =
	UBUS_OBJECT_TYPE("luci.zwrt-graphite", graphite_methods);

static struct ubus_object graphite_obj = {
	.name = "luci.zwrt-graphite",
	.type = &graphite_obj_type,
	.methods = graphite_methods,
	.n_methods = ARRAY_SIZE(graphite_methods),
};

static int rpc_graphite_init(const struct rpc_daemon_ops *o, struct ubus_context *ctx)
{
	(void)o;
	return ubus_add_object(ctx, &graphite_obj);
}

struct rpc_plugin rpc_plugin = {
	.init = rpc_graphite_init
};
