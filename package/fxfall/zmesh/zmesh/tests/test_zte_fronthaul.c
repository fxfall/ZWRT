/* SPDX-License-Identifier: GPL-2.0-only */
/*
 * test_zte_fronthaul.c — zmeshd fronthaul table (zmeshd.json -> per-band BSS
 * lists, ACL) and the per-band multi-BSS WSC M2 built from it.
 */
#define ZMESHD_NO_MAIN 1
#include "../src/daemon/zmeshd_main.c"

#include <assert.h>

static void write_file_str(const char *path, const char *s)
{
	FILE *fp = fopen(path, "w");

	assert(fp != NULL);
	fputs(s, fp);
	fclose(fp);
}

static void test_config(const char *conf_path)
{
	struct zmeshd_state *st = zmeshd_state_alloc();
	struct zmesh_mod_host_api host;
	char *big;
	size_t off = 0U, cap = 64U * 1024U;
	unsigned int i;

	assert(st != NULL);
	write_file_str(conf_path,
		       "{\n"
		       "  \"ssid\": \"Home\",\n"
		       "  \"passphrase\": \"home-pass-24\",\n"
		       "  \"encryption\": \"psk2\",\n"
		       "  \"smart_connect\": false,\n"
		       "  \"ssid_5g\": \"Home-5G\",\n"
		       "  \"passphrase_5g\": \"home-pass-5g\",\n"
		       "  \"encryption_5g\": \"sae\",\n"
		       "  \"hidden\": 1,\n"
		       "  \"wifi5_compat\": 1,\n"
		       "  \"beacon_interval\": 300,\n"
		       "  \"guest_ssid\": \"Guest\",\n"
		       "  \"guest_key\": \"guestpass\",\n"
		       "  \"iot_ssid\": \"IoT\",\n"
		       "  \"iot_key\": \"short\",\n"
		       "  \"zte_acd\": 1,\n"
		       "  \"acl_mode\": \"deny\",\n"
		       "  \"acl_macs\": [\"02:00:00:00:00:01\", \"bogus\", \"02:00:00:00:00:02\"]\n"
		       "}\n");
	assert(load_json_config(st, conf_path));
	build_host_api(st, &host);
	assert(host.fronthaul == &st->fh);
	assert(host.is_controller);
	assert(st->fh.band[0].bss_count == 3U);
	assert(strcmp(st->fh.band[0].bss[0].ssid, "Home") == 0);
	assert(strcmp(st->fh.band[0].bss[0].passphrase, "home-pass-24") == 0);
	assert(st->fh.band[0].bss[0].akm_mask == ZMESH_AKM_PSK2);
	assert(st->fh.band[0].bss[0].hidden);
	assert(st->fh.band[0].bss[0].acl_policy == ZMESH_HOST_ACL_DENY);
	assert(strcmp(st->fh.band[0].bss[1].ssid, "Guest") == 0);
	assert(st->fh.band[0].bss[1].kind == ZMESH_HOST_BSS_GUEST);
	assert(st->fh.band[0].bss[1].akm_mask == ZMESH_AKM_PSK2);
	assert(!st->fh.band[0].bss[1].hidden);
	assert(st->fh.band[0].bss[1].acl_policy == ZMESH_HOST_ACL_OFF);
	assert(strcmp(st->fh.band[0].bss[2].ssid, "IoT") == 0);
	/* key under 8: the IoT AP is open, and the table holds no key for it */
	assert(st->fh.band[0].bss[2].akm_mask == ZMESH_AKM_OPEN);
	assert(st->fh.band[0].bss[2].passphrase[0] == '\0');
	assert(strcmp(st->fh.band[0].bss[1].passphrase, "guestpass") == 0);
	assert(st->fh.band[1].bss_count == 2U);
	assert(strcmp(st->fh.band[1].bss[0].ssid, "Home-5G") == 0);
	assert(strcmp(st->fh.band[1].bss[0].passphrase, "home-pass-5g") == 0);
	assert(st->fh.band[1].bss[0].akm_mask == ZMESH_AKM_SAE);
	assert(strcmp(st->fh.band[1].bss[1].ssid, "Guest") == 0);
	assert(st->fh.band[2].bss_count == 1U);
	assert(strcmp(st->fh.band[2].bss[0].ssid, "Home-5G") == 0);
	assert(st->fh.wifi5_compat && st->fh.beacon_int_ms == 300U);
	assert(st->fh.acl_cnt == 2U && st->fh.acl_cfg_cnt == 2U);

	/*
	 * Split band with the 5G/6G keys empty: sync-local-wifi.uc defaults
	 * (ssid + essid_suffix, ssid + "-6G", the 2.4G key and encryption)
	 */
	write_file_str(conf_path,
		       "{\n"
		       "  \"ssid\": \"Home\",\n"
		       "  \"passphrase\": \"home-pass-24\",\n"
		       "  \"encryption\": \"psk2\",\n"
		       "  \"smart_connect\": false,\n"
		       "  \"ssid_5g\": \"\",\n"
		       "  \"passphrase_5g\": \"\",\n"
		       "  \"encryption_5g\": \"\",\n"
		       "  \"essid_suffix\": \"_5\"\n"
		       "}\n");
	assert(load_json_config(st, conf_path));
	build_host_api(st, &host);
	assert(strcmp(st->fh.band[1].bss[0].ssid, "Home_5") == 0);
	assert(strcmp(st->fh.band[1].bss[0].passphrase, "home-pass-24") == 0);
	assert(st->fh.band[1].bss[0].akm_mask == ZMESH_AKM_PSK2);
	assert(strcmp(st->fh.band[2].bss[0].ssid, "Home-6G") == 0);

	/* Open split-band 5G and a too short guest key: open, and no key in the table */
	write_file_str(conf_path,
		       "{\n"
		       "  \"ssid\": \"Home\",\n"
		       "  \"passphrase\": \"home-pass-24\",\n"
		       "  \"encryption\": \"psk2\",\n"
		       "  \"smart_connect\": false,\n"
		       "  \"ssid_5g\": \"Home-5G\",\n"
		       "  \"passphrase_5g\": \"\",\n"
		       "  \"encryption_5g\": \"none\",\n"
		       "  \"guest_ssid\": \"Guest\",\n"
		       "  \"guest_key\": \"short\"\n"
		       "}\n");
	assert(load_json_config(st, conf_path));
	build_host_api(st, &host);
	assert(strcmp(st->fh.band[0].bss[0].passphrase, "home-pass-24") == 0);
	assert(st->fh.band[1].bss[0].akm_mask == ZMESH_AKM_OPEN);
	assert(st->fh.band[1].bss[0].passphrase[0] == '\0');
	assert(st->fh.band[1].bss[1].akm_mask == ZMESH_AKM_OPEN);
	assert(st->fh.band[1].bss[1].passphrase[0] == '\0');

	/* Reload with the keys gone (smart connect, no guest/iot/acl): cleared */
	write_file_str(conf_path,
		       "{\n"
		       "  \"ssid\": \"Home\",\n"
		       "  \"passphrase\": \"home-pass-24\",\n"
		       "  \"smart_connect\": true,\n"
		       "  \"ssid_5g\": \"Home-5G\",\n"
		       "  \"guest_ssid\": \"\",\n"
		       "  \"iot_ssid\": \"\",\n"
		       "  \"acl_mode\": \"allow\",\n"
		       "  \"acl_macs\": []\n"
		       "}\n");
	assert(load_json_config(st, conf_path));
	build_host_api(st, &host);
	assert(host.fronthaul == NULL);	/* no zte_acd key: modules get no table */
	assert(st->fh.band[0].bss_count == 1U && st->fh.band[1].bss_count == 1U);
	assert(strcmp(st->fh.band[1].bss[0].ssid, "Home") == 0);
	assert(!st->fh.band[0].bss[0].hidden);
	/* allow with an empty list would lock everyone out: policy stays off */
	assert(st->fh.band[0].bss[0].acl_policy == ZMESH_HOST_ACL_OFF);
	assert(st->fh.acl_cnt == 0U && st->fh.beacon_int_ms == 100U);

	/* 400 MACs (> 8 KiB file): 256 held, 400 counted; keys after the list still read */
	big = malloc(cap);
	assert(big);
	off += (size_t)snprintf(big + off, cap - off, "{\n  \"acl_mode\": \"allow\",\n  \"acl_macs\": [");
	for (i = 0U; i < 400U; ++i)
		off += (size_t)snprintf(big + off, cap - off, "%s\"02:00:00:00:%02x:%02x\"",
					i ? ", " : "", (i >> 8) & 0xFFU, i & 0xFFU);
	off += (size_t)snprintf(big + off, cap - off,
				"],\n  \"ssid\": \"AfterList\",\n  \"hidden\": 1\n}\n");
	assert(off > 8192U);
	write_file_str(conf_path, big);
	free(big);
	assert(load_json_config(st, conf_path));
	build_host_api(st, &host);
	assert(st->fh.acl_cnt == ZMESH_HOST_ACL_MAX && st->fh.acl_cfg_cnt == 400U);
	assert(strcmp(st->intent.ssid, "AfterList") == 0);
	assert(st->fh.band[0].bss[0].hidden);
	assert(st->fh.band[0].bss[0].acl_policy == ZMESH_HOST_ACL_ALLOW);

	/* peer_admitted: gate rules without side effects */
	{
		const uint8_t m[6] = { 0x02, 0x00, 0x00, 0x00, 0x77, 0x01 };

		assert(host.peer_admitted == host_peer_admitted);
		st->wps_gate = true;
		st->pair_until_ms = 0ULL;
		st->trusted_port_count = 0U;
		assert(!host.peer_admitted(st, m));
		assert(!enrolled_has(st, m));
		st->pair_until_ms = zmesh_mono_ms() + 60000ULL;
		assert(host.peer_admitted(st, m));
		assert(!enrolled_has(st, m));	/* no enrolment as a side effect */
		st->pair_until_ms = 0ULL;
		enrolled_add(st, m);
		assert(host.peer_admitted(st, m));
		enrolled_remove(st, m);
		st->wps_gate = false;
		assert(host.peer_admitted(st, m));
	}

	/* zte_acd key: off unless set, a reload clears it */
	load_fronthaul_config(st, "{ \"zte_acd\": 1 }");
	assert(st->fh_cfg.zte_acd);
	load_fronthaul_config(st, "{ \"zte_acd\": 0 }");
	assert(!st->fh_cfg.zte_acd);
	load_fronthaul_config(st, "{ \"zte_acd\": 1 }");
	load_fronthaul_config(st, "{ }");
	assert(!st->fh_cfg.zte_acd);

	zmeshd_state_free(st);
	printf("[PASS] zmeshd.json fronthaul: per-band, Guest/IoT, ACL count, reload clears\n");
}

int main(void)
{
	char root[128], conf_path[180];

	(void)snprintf(root, sizeof(root), "/tmp/zmesh-fh-%ld", (long)getpid());
	(void)mkdir(root, 0700);
	(void)snprintf(conf_path, sizeof(conf_path), "%s/zmeshd.json", root);
	assert(setenv("ZMESH_STATE_DIR", root, 1) == 0);
	test_config(conf_path);
	(void)unlink(conf_path);
	(void)snprintf(conf_path, sizeof(conf_path), "%s/enrolled", root);
	(void)unlink(conf_path);
	(void)rmdir(root);
	printf("ALL FRONTHAUL TESTS PASSED\n");
	return 0;
}
