#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
# Feed the real compiler, store and local-plan writer to both UCI appliers.
# UCODE=/path/to/ucode [UCODE_LIB=/path/to/lib] sh tests/test_local_iot.sh
set -eu
cd "$(dirname "$0")/.."
S="$PWD/files"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
gc=-Wl,--gc-sections
[ "$(uname -s)" != Darwin ] || gc=-Wl,-dead_strip
cat > "$T/plan.c" <<'EOF'
#include "zmesh_reconcile.h"
#include "zmeshd_internal.h"
#include <assert.h>
#include <stdlib.h>
#include <string.h>
int main(int argc, char **argv)
{
	struct zmeshd_state *st = calloc(1, sizeof(*st));
	char path[192];
	struct zmesh_node_plan plan;
	assert(st && argc == 2);
	st->mgmt = zmesh_mgmt_create();
	assert(zmesh_mgmt_reload_file(st->mgmt, "desired.json") == ZMESH_OK);
	strcpy(st->run_dir, ".");
	st->bh_policy = !strcmp(argv[1], "wireless") ? ZMESH_BH_MODE_WIRELESS :
			!strcmp(argv[1], "auto") ? ZMESH_BH_MODE_AUTO : ZMESH_BH_MODE_WIRED;
	assert(zmesh_reconcile_write_local_plan(st, path, sizeof(path)));
	/* Policy-only reloads need a new local apply, also for unchanged SSIDs. */
	zmesh_reconcile_build_node_plan(st, NULL, 0xffffffffU, &plan);
	const uint32_t hash = plan.hashes[ZMESH_DOM_VAP_PLAN];
	assert(hash != 0);
	st->bh_policy = st->bh_policy ? ZMESH_BH_MODE_WIRED : ZMESH_BH_MODE_AUTO;
	zmesh_reconcile_build_node_plan(st, NULL, 0xffffffffU, &plan);
	assert(plan.hashes[ZMESH_DOM_VAP_PLAN] != hash);
	zmesh_mgmt_destroy(st->mgmt);
	free(st);
	return 0;
}
EOF
"${CC:-cc}" -std=gnu11 -ffunction-sections -fdata-sections "$gc" -Iinclude -Isrc/daemon \
	"$T/plan.c" src/common/zmesh_common.c src/common/zmesh_json.c src/common/zmesh_crypto.c \
	src/daemon/zmesh_mgmt_store.c src/daemon/zmesh_reconcile.c -o "$T/plan"
cd "$T"
export ZMESH_UCI_CONFDIR="$PWD" ZMESH_DRY_RUN=1 ZMESH_QOS_HOOK="$PWD/none"
export ZMESH_SCHED_JSON="$PWD/none" ZMESH_LOCAL_MAC=02:00:00:00:00:01 ZMESH_WIFI_WAIT_FILE="$PWD/wait"
export ZMESH_FT_RUNTIME_JSON="$PWD/none" ZMESH_CLUSTER_STATE_JSON="$PWD/none"
uc() {
	script="$1"; shift
	LD_LIBRARY_PATH="${UCODE_LIB:-}" "${UCODE:-ucode}" "$S/$script.uc" "$@"
}
sync_wifi() { uc sync-local-wifi --no-reload; }
apply() { uc apply-local-ac --plan local_effective_plan.json; }
compile() {
	uc zmesh-compile-cfg --out desired.json
	./plan "$policy"
}
config() {
	policy="$1"
	cat > zmesh <<EOF
config zmesh 'global'
	option enabled '1'
	option role 'controller'
	option onboard_state 'configured'
	option roam_11r '0'
	option ssid 'Main'
	option encryption 'psk2'
	option passphrase 'test-main-1234'
	option smart_connect '0'
	option ssid_5g 'Main_5G'
	option encryption_5g 'psk2'
	option passphrase_5g 'test-main-5g'
	option backhaul_policy '$policy'
	option iot_enabled '$2'
	option iot_ssid 'Main_IoT'
	option iot_key 'test-iot-1234'
EOF
}
ap() {
	printf "\nconfig wifi-iface '%s'\n\toption device '%s'\n\toption network 'lan'\n\toption mode 'ap'\n\toption ssid '%s'\n\toption encryption 'psk2'\n\toption key 'untouched-key'\n" "$1" "$2" "$3" >> wireless
}
opt() {
	awk -v sec="'$1'" -v key="$2" '
		$1 == "config" { here = ($3 == sec) }
		here && $1 == "option" && $2 == key { gsub(/\047/, "", $3); print $3 }
	' wireless
}
check() { [ "$2" = "$3" ] || { echo "FAIL $1: got '$2', expected '$3'"; exit 1; }; }
count() { check "$1" "$(grep -c "option ssid '$1'" wireless || true)" "$2"; }

# A borrowed AP's FT key-holder lists and ACL belong to the user on release.
# Start directly in AC mode, without an earlier simple sync saving the lists.
(
	mkdir borrowed
	cp plan borrowed/
	cd borrowed
	export ZMESH_UCI_CONFDIR="$PWD"
	values() {
		awk -v k="$1" '
			$1 == "config" { here = ($3 == "\047default_radio0\047") }
			here && ($1 == "option" || $1 == "list") && $2 == k {
				gsub(/\047/, "", $3); print $1, $3
			}
		'
	}
	for path in disabled agent fttr flat absent equal edit reapply; do
		printf "config wifi-device 'radio0'\n\toption band '2g'\n" > wireless
		ap default_radio0 radio0 User
		if [ "$path" != absent ]; then
			cat >> wireless <<'EOF'
	option ieee80211r '1'
	list r0kh 'original-0a'
	list r0kh 'original-0b'
	list r1kh 'original-1'
	option macfilter 'allow'
	list maclist '02:00:00:00:00:11'
	list maclist '02:00:00:00:00:12'
EOF
		fi
		acl=deny
		[ "$path" != equal ] || acl=allow
		config wired 0
		cat >> zmesh <<EOF
	option acl_mode '$acl'
	list acl_mac '02:00:00:00:00:11'
	list acl_mac '02:00:00:00:00:12'

config wlan_profile 'office'
	option ssid 'Office'
	option passphrase 'test-office-key'
	option encryption 'sae'
	option roam_11r '1'
	option bands '2g'
EOF
		[ "$path" = equal ] || sed -i "s/00:12'/00:13'/" zmesh
		expected_acl="option $acl"
		if [ "$path" = disabled ]; then
			sed -i '/option acl_mode /d; /list acl_mac /d' zmesh
			expected_acl=''
		fi
		cp wireless before
		compile; sync_wifi; apply; apply
		check "$path AC" "$(opt default_radio0 ssid)" Office
		check "$path ACL" "$(values macfilter < wireless)" "$expected_acl"
		case "$(values r0kh < wireless)" in 'list ff:'*) ;; *) echo "FAIL $path FT-SAE"; exit 1 ;; esac
		case "$path" in
		disabled)
			printf "\toption enabled '0'\n" >> zmesh
			compile; sync_wifi; apply ;;
		agent)
			sed -i "s/role 'controller'/role 'agent'/" zmesh
			sync_wifi ;;
		fttr)
			sed -i "/config zmesh 'global'/a\\
	option fttr_slave '1'" zmesh
			sync_wifi ;;
		flat)
			config wired 0; compile; sync_wifi; apply
			check "simple AP" "$(opt default_radio0 ssid)" Main
			uc sync-local-wifi --restore --no-reload ;;
		*)
			if [ "$path" = edit ] || [ "$path" = reapply ]; then
				# Delete one list, edit another and remove just one ACL entry.
				sed -i "/list r0kh /d; s/list r1kh .*/list r1kh 'edited'/; /list maclist .*00:1[23]'/d" wireless before
				[ "$path" != reapply ] || apply
			fi
			uc sync-local-wifi --restore --no-reload ;;
		esac
		for field in r0kh r1kh macfilter maclist; do
			[ "$(values "$field" < wireless)" = "$(values "$field" < before)" ] ||
				{ echo "FAIL $path: did not restore $field"; exit 1; }
			[ -z "$(values "zmesh_orig_$field" < wireless)$(values "zmesh_set_$field" < wireless)" ] ||
				{ echo "FAIL $path: stale marks on $field"; exit 1; }
		done
	done
)

for r in 0:2g 1:5g; do
	printf "config wifi-device 'radio%s'\n\toption band '%s'\n\n" "${r%:*}" "${r#*:}" >> wireless
done
ap custom radio0 Other
ap default_radio0 radio0 User
ap default_radio1 radio1 User5
ap zmesh_ac_2_radio0 radio0 Main_IoT
for policy in wired auto wireless wired; do
	config "$policy" 1
	printf "\nconfig wlan_profile 'draft'\n\toption ssid '   '\n" >> zmesh
	compile
	for round in 1 2; do
		sync_wifi; apply
		count Main 1; count Main_5G 1; count Main_IoT 1
		check owner "$(opt zmesh_iot_radio0 ssid)" Main_IoT
		check custom "$(opt custom key)" untouched-key
		wds=1; [ "$policy" != wired ] || wds=''
		check "$policy" "$(opt default_radio0 wds)" "$wds"
		check "$policy" "$(opt default_radio1 wds)" "$wds"
		check "IoT WDS" "$(opt zmesh_iot_radio0 wds)" ''
	done
done
# A migrated or user-defined iot_net must keep its own VLAN and credentials.
for policy in wireless wired; do
	config "$policy" 1
	cat >> zmesh <<'EOF'

config wlan_profile 'corp'
	option ssid 'Office'
	option passphrase 'test-office-key'
	option bands '2g 5g'

config wlan_profile 'iot_net'
	option kind 'iot'
	option ssid 'Main_IoT'
	option passphrase 'different-key'
	option vlan_id '20'
	option bands '2g'
EOF
	compile; apply; sync_wifi
	count Office 2; count Main_IoT 1
	check vlan "$(opt zmesh_ac_1_radio0 network)" zmesh_vlan_20
	check key "$(opt zmesh_ac_1_radio0 key)" different-key
	check tagged "$(opt zmesh_ac_1_radio0 wds)" 0
	wds=1; [ "$policy" != wired ] || wds=0
	check "AC $policy" "$(opt default_radio0 wds)" "$wds"
	if [ "$policy" = wireless ]; then
		config wired 1; compile; sync_wifi; apply
		count Main 1; count Main_5G 1
		check "AC handoff" "$(opt default_radio0 wds)" ''
	fi
done
# A standalone, untagged IoT must not overwrite the user's primary AP.
config wireless 1
cat >> zmesh <<'EOF'

config wlan_profile 'iot_net'
	option kind 'iot'
	option ssid 'Main_IoT'
	option passphrase 'different-key'
	option bands '2g'
EOF
compile; apply; sync_wifi
count Main_IoT 1
check "untagged IoT" "$(opt zmesh_ac_0_radio0 ssid)" Main_IoT
check "untagged WDS" "$(opt zmesh_ac_0_radio0 wds)" 0
# A disabled AC profile still owns the SSID. No fallback to global.iot_enabled.
sed "s/^config wlan_profile .*/&\\
	option enabled '0'/" zmesh > disabled
mv disabled zmesh
compile; apply; sync_wifi
count Main_IoT 0
config wired 1; compile; sync_wifi; apply
count Main 1; count Main_5G 1; count Main_IoT 1
ap same_name radio0 Main_IoT
config wired 0; compile; sync_wifi; apply
count Main_IoT 1
check "custom SSID" "$(opt same_name key)" untouched-key
# Additional networks only get a LAN BSS when no VLAN was requested.
config wireless 1
cat >> zmesh <<'EOF'

config bss 'printer'
	option ssid 'Printer'
	option encryption 'psk2'
	option key 'printer-pw'
	option band '2g'

config bss 'equipment'
	option ssid 'Equipment'
	option encryption 'psk2'
	option key 'equipment-pw'
	option band '2g'
	option vlan_id '20'
EOF
compile; sync_wifi; apply
count Printer 1; count Equipment 1
check "printer owner" "$(opt zmesh_bss_1_radio0 ssid)" Printer
check "tagged extra" "$(grep -c "option network 'zmesh_vlan_20'" wireless)" 1
check "wireless multi-AP" "$(opt default_radio0 multi_ap)" 3

# Migrate a guest profile. A guest must never be attached to LAN.
config wired 1
cat >> zmesh <<'EOF'
	option guest_enabled '1'
	option guest_ssid 'Visitors'
	option guest_key 'visitor-pw'
EOF
cat > network <<'EOF'
config interface 'lan'
	option device 'br-lan'
	option proto 'static'
	option ipaddr '192.168.1.1'
	option netmask '255.255.255.0'

config interface 'wan'
	option device 'eth1'
	option proto 'dhcp'
EOF
cat > firewall <<'EOF'
config zone
	option name 'lan'
	list network 'lan'

config zone
	option name 'wan'
	list network 'wan'
	option masq '1'

config forwarding
	option src 'lan'
	option dest 'wan'
EOF
compile; sync_wifi; apply
count Visitors 2
check guest "$(opt zmesh_guest_radio0 network)" zmesh_guest
cat >> zmesh <<'EOF'

config wlan_profile 'office'
	option ssid 'Office'
	option passphrase 'office-pw'
	option bands '2g 5g'

config wlan_profile 'guest_net'
	option kind 'guest'
	option ssid 'Visitors'
	option passphrase 'updated-pw'
	option bands '2g 5g'
	option vlan_id '0'
EOF
compile; apply; sync_wifi
count Visitors 2
check "guest network" "$(opt zmesh_ac_1_radio0 network)" zmesh_guest
check "guest key" "$(opt zmesh_ac_1_radio0 key)" updated-pw
check "guest isolated" "$(opt zmesh_ac_1_radio0 isolate)" 1
check "guest WDS" "$(opt zmesh_ac_1_radio0 wds)" 0
check "AC multi-AP" "$(opt default_radio0 multi_ap)" ''
check "AC WPS" "$(opt default_radio0 wps_pushbutton)" ''
export ZMESH_SCHED_JSON="$PWD/sched"
echo '{"guest":true}' > sched
sync_wifi; apply
check schedule "$(opt zmesh_ac_1_radio0 disabled)" 1
echo '{"guest":false}' > sched
sync_wifi
check schedule "$(opt zmesh_ac_1_radio0 disabled)" 0
sed -i "s/option proto 'dhcp'/option proto 'none'/" network
sync_wifi; apply
count Visitors 0
sed -i "s/option vlan_id '0'/option vlan_id '20'/" zmesh
compile; sync_wifi; apply
count Visitors 2
check "guest VLAN" "$(opt zmesh_ac_1_radio0 network)" zmesh_vlan_20
sed -i "s/^config wlan_profile .*/&\\
	option enabled '0'/" zmesh
compile; sync_wifi; apply
count Visitors 0; count Office 0
check "original SSID" "$(opt default_radio0 ssid)" User
check "original key" "$(opt default_radio0 key)" untouched-key
# Older configurations use zmesh_ap_<radio> alongside manually added APs.
sed -i "s/'default_radio/'zmesh_ap_radio/g" wireless
config wireless 1; compile; sync_wifi; apply
check "legacy primary" "$(opt zmesh_ap_radio0 ssid)" Main
check "legacy WDS" "$(opt zmesh_ap_radio0 wds)" 1
check "legacy secondary" "$(opt custom ssid)" Other
uc sync-local-wifi --restore --no-reload
check "legacy restored" "$(opt zmesh_ap_radio0 ssid)" User
check "legacy WDS restored" "$(opt zmesh_ap_radio0 wds)" ''
echo "test_local_iot: OK"
