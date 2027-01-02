#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
#
# Host test for 802.11r FT-SAE beacon_prot=0 (non-QCA) and deterministic nasid
# alignment in sync-local-wifi.uc and apply-local-ac.uc.
#
#   UCODE=/path/to/ucode [UCODE_LIB=/path/to/lib] sh tests/test_sync_local_wifi_ft_sae.sh

set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
SYNC_SCRIPT="$HERE/../files/sync-local-wifi.uc"
AC_SCRIPT="$HERE/../files/apply-local-ac.uc"
UCODE="${UCODE:-ucode}"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fails=0
C="$T/c"
W="$C/wireless"

check() {
	if [ "$2" = "$3" ]; then
		echo "ok   $1: $2"
	else
		echo "FAIL $1: '$2', want '$3'"
		fails=$((fails + 1))
	fi
}

opt() {
	awk -v s="$1" -v o="$2" '
		$1 == "config" { gsub(/\047/, "", $3); cur = $3 }
		cur == s && ($1 == "option" || $1 == "list") && $2 == o {
			v = $0; sub(/^[ \t]*(option|list)[ \t]+[^ \t]+[ \t]+/, "", v); gsub(/\047/, "", v)
			r = r (f ? " " : "") v; f = 1
		}
		END { print f ? r : "<unset>" }' "$W"
}

run_sync() {
	ZMESH_UCI_CONFDIR="$C" ZMESH_DRY_RUN=1 ZMESH_SCHED_JSON="$T/sched.json" \
	ZMESH_LOCAL_MAC=02:00:00:00:00:01 ZMESH_WIFI_WAIT_FILE="$T/wait" \
	ZMESH_FT_RUNTIME_JSON="$T/none" ZMESH_CLUSTER_STATE_JSON="$T/none" \
		LD_LIBRARY_PATH="${UCODE_LIB:-}" "$UCODE" "$SYNC_SCRIPT" "$@" 2>"$T/err" ||
		{ echo "FAIL sync-local-wifi exit $?"; cat "$T/err"; fails=$((fails + 1)); }
}

run_ac() {
	ZMESH_UCI_CONFDIR="$C" ZMESH_DRY_RUN=1 ZMESH_LOCAL_MAC=02:00:00:00:00:01 \
	ZMESH_QOS_HOOK="$T/nohook" ZMESH_SCHED_JSON="$T/sched.json" \
		LD_LIBRARY_PATH="${UCODE_LIB:-}" "$UCODE" "$AC_SCRIPT" --plan "$1" 2>"$T/err" ||
		{ echo "FAIL apply-local-ac exit $?"; cat "$T/err"; fails=$((fails + 1)); }
}

reset_wireless() {
	cat > "$W" <<'EOF'
config wifi-device 'radio0'
	option band '2g'

config wifi-iface 'default_radio0'
	option device 'radio0'
	option network 'lan'
	option mode 'ap'
	option ssid 'User'
	option encryption 'psk2'
	option key 'userkey99'

config wifi-device 'radio1'
	option band '5g'
	option macaddr_base '02:00:00:00:00:11'

config wifi-iface 'default_radio1'
	option device 'radio1'
	option network 'lan'
	option mode 'ap'
	option ssid 'User-5G'
	option encryption 'sae'
	option key 'userkey99'
EOF
}

mkdir -p "$C"
cat > "$C/network" <<'EOF'
config device 'br_lan'
	option name 'br-lan'
	option type 'bridge'
	list ports 'lan1'
EOF
: > "$C/dhcp"
: > "$C/firewall"
: > "$T/sched.json"

# Case 1: split-band 2.4G psk2 + 5G sae with macaddr_base on radio1
reset_wireless
cat > "$C/zmesh" <<'EOF'
config zmesh 'global'
	option enabled '1'
	option role 'controller'
	option onboard_state 'configured'
	option smart_connect '0'
	option roam_11r '1'
	option mobility_domain '5a4d'
	option ssid 'Home'
	option encryption 'psk2'
	option passphrase 'pass-2g-1234'
	option ssid_5g 'Home-5G'
	option encryption_5g 'sae'
	option passphrase_5g 'pass-5g-1234'
EOF
run_sync
check "sync 5G sae beacon_prot" "$(opt default_radio1 beacon_prot)" "0"
check "sync 5G sae nasid from macaddr_base" "$(opt default_radio1 nasid)" "020000000011"
check "sync 5G sae ft_psk_generate_local" "$(opt default_radio1 ft_psk_generate_local)" "0"
check "sync 2G psk2 ft_psk_generate_local" "$(opt default_radio0 ft_psk_generate_local)" "1"
check "sync 2G psk2 beacon_prot unset" "$(opt default_radio0 beacon_prot)" "<unset>"
check "sync 2G psk2 nasid unset" "$(opt default_radio0 nasid)" "<unset>"

# Case 2: roam_11r=0 restores beacon_prot and nasid cleanly
cat > "$C/zmesh" <<'EOF'
config zmesh 'global'
	option enabled '1'
	option role 'controller'
	option onboard_state 'configured'
	option smart_connect '0'
	option roam_11r '0'
	option ssid 'Home'
	option encryption 'psk2'
	option passphrase 'pass-2g-1234'
	option ssid_5g 'Home-5G'
	option encryption_5g 'sae'
	option passphrase_5g 'pass-5g-1234'
EOF
run_sync
check "sync 11r off restores beacon_prot" "$(opt default_radio1 beacon_prot)" "<unset>"
check "sync 11r off restores nasid" "$(opt default_radio1 nasid)" "<unset>"

# Case 3: pre-existing user beacon_prot/nasid restored on --restore
reset_wireless
cat >> "$W" <<'EOF'
	option beacon_prot '1'
	option nasid 'usernas01'
EOF
cat > "$C/zmesh" <<'EOF'
config zmesh 'global'
	option enabled '1'
	option role 'controller'
	option onboard_state 'configured'
	option smart_connect '0'
	option roam_11r '1'
	option mobility_domain '5a4d'
	option ssid 'Home'
	option encryption 'psk2'
	option passphrase 'pass-2g-1234'
	option ssid_5g 'Home-5G'
	option encryption_5g 'sae'
	option passphrase_5g 'pass-5g-1234'
EOF
run_sync
check "sync overrides user beacon_prot" "$(opt default_radio1 beacon_prot)" "0"
check "sync overrides user nasid" "$(opt default_radio1 nasid)" "020000000011"
run_sync --restore
check "restore puts back user beacon_prot" "$(opt default_radio1 beacon_prot)" "1"
check "restore puts back user nasid" "$(opt default_radio1 nasid)" "usernas01"

# Case 4: missing macaddr_base produces unique per-BSS nasid fallback
cat > "$W" <<'EOF'
config wifi-device 'radio0'
	option band '2g'

config wifi-iface 'default_radio0'
	option device 'radio0'
	option network 'lan'
	option mode 'ap'
	option ssid 'User'
	option encryption 'sae'
	option key 'userkey99'

config wifi-device 'radio1'
	option band '5g'

config wifi-iface 'default_radio1'
	option device 'radio1'
	option network 'lan'
	option mode 'ap'
	option ssid 'User-5G'
	option encryption 'sae'
	option key 'userkey99'
EOF
cat > "$C/zmesh" <<'EOF'
config zmesh 'global'
	option enabled '1'
	option role 'controller'
	option onboard_state 'configured'
	option smart_connect '1'
	option roam_11r '1'
	option mobility_domain '5a4d'
	option ssid 'Home'
	option encryption 'sae'
	option passphrase 'pass-sae-1234'
EOF
run_sync
check "sync fallback nasid radio0" "$(opt default_radio0 nasid)" "020000000001_default_radio0"
check "sync fallback nasid radio1" "$(opt default_radio1 nasid)" "020000000001_default_radio1"

# Case 5: apply-local-ac primary + secondary FT-SAE VAPs + FT-PSK VAP (flat=false)
reset_wireless
cat > "$T/plan_ft.json" <<'EOF'
{
  "bridge": "br-lan",
  "mgmt_vlan": 1,
  "flat": false,
  "vaps": [
    {
      "ssid": "Corp-2G",
      "passphrase": "pass-2g-1234",
      "akm_mask": 1,
      "band_mask": 1,
      "vlan_id": 0,
      "roam_11k": true,
      "roam_11v": true,
      "ft_11r": true,
      "derived_mdid": "5a4d"
    },
    {
      "ssid": "Corp-5G",
      "passphrase": "pass-5g-1234",
      "akm_mask": 2,
      "band_mask": 2,
      "vlan_id": 0,
      "roam_11k": true,
      "roam_11v": true,
      "ft_11r": true,
      "derived_mdid": "5a4d",
      "kh_key": "0123456789abcdef0123456789abcdef"
    },
    {
      "ssid": "Staff-5G",
      "passphrase": "staff-5g-1234",
      "akm_mask": 3,
      "band_mask": 2,
      "vlan_id": 0,
      "roam_11k": true,
      "roam_11v": true,
      "ft_11r": true,
      "derived_mdid": "6b7c",
      "kh_key": "fedcba9876543210fedcba9876543210"
    }
  ]
}
EOF
run_ac "$T/plan_ft.json"
check "ac 5G primary beacon_prot" "$(opt default_radio1 beacon_prot)" "0"
check "ac 5G primary nasid" "$(opt default_radio1 nasid)" "020000000011"
check "ac 5G secondary beacon_prot" "$(opt zmesh_ac_2_radio1 beacon_prot)" "0"
check "ac 5G secondary unique nasid" "$(opt zmesh_ac_2_radio1 nasid)" "020000000011_zmesh_ac_2_radio1"
check "ac 2G psk2 beacon_prot unset" "$(opt default_radio0 beacon_prot)" "<unset>"
check "ac 2G psk2 nasid unset" "$(opt default_radio0 nasid)" "<unset>"

# Case 6: apply-local-ac with ft_11r=false deletes beacon_prot and nasid
cat > "$T/plan_no_ft.json" <<'EOF'
{
  "bridge": "br-lan",
  "mgmt_vlan": 1,
  "flat": false,
  "vaps": [
    {
      "ssid": "Corp-5G",
      "passphrase": "pass-5g-1234",
      "akm_mask": 2,
      "band_mask": 2,
      "vlan_id": 0,
      "roam_11k": true,
      "roam_11v": true,
      "ft_11r": false
    }
  ]
}
EOF
run_ac "$T/plan_no_ft.json"
check "ac 11r off deletes beacon_prot" "$(opt default_radio1 beacon_prot)" "<unset>"
check "ac 11r off deletes nasid" "$(opt default_radio1 nasid)" "<unset>"

# Case 7: apply-local-ac borrowing and releasing primary AP restores user beacon_prot/nasid
reset_wireless
cat >> "$W" <<'EOF'
	option beacon_prot '1'
	option nasid 'usernas01'
EOF
run_ac "$T/plan_ft.json"
check "ac borrow sets beacon_prot" "$(opt default_radio1 beacon_prot)" "0"
check "ac borrow sets nasid" "$(opt default_radio1 nasid)" "020000000011"
cat > "$T/plan_empty.json" <<'EOF'
{
  "bridge": "br-lan",
  "mgmt_vlan": 1,
  "flat": false,
  "vaps": []
}
EOF
run_ac "$T/plan_empty.json"
check "ac release restores user beacon_prot" "$(opt default_radio1 beacon_prot)" "1"
check "ac release restores user nasid" "$(opt default_radio1 nasid)" "usernas01"

# Case 8: QCA qcawificfg80211 sets nasid + space-separated r0kh/r1kh without beacon_prot
cat > "$W" <<'EOF'
config wifi-device 'radio1'
	option type 'qcawificfg80211'
	option band '5g'
	option macaddr_base '02:00:00:00:00:22'

config wifi-iface 'default_radio1'
	option device 'radio1'
	option network 'lan'
	option mode 'ap'
	option ssid 'User-5G'
	option encryption 'sae'
	option key 'userkey99'
EOF
run_ac "$T/plan_ft.json"
check "ac qca skips beacon_prot" "$(opt default_radio1 beacon_prot)" "<unset>"
check "ac qca sets nasid" "$(opt default_radio1 nasid)" "020000000022"
check "ac qca r0kh space separated" "$(opt default_radio1 r0kh)" "ff:ff:ff:ff:ff:ff * 0123456789abcdef0123456789abcdef"

cat > "$C/zmesh" <<'EOF'
config zmesh 'global'
	option enabled '1'
	option role 'controller'
	option onboard_state 'configured'
	option smart_connect '0'
	option roam_11r '1'
	option mobility_domain '5a4d'
	option ssid 'Home'
	option encryption 'psk2'
	option passphrase 'pass-2g-1234'
	option ssid_5g 'Home-5G'
	option encryption_5g 'sae'
	option passphrase_5g 'pass-5g-1234'
EOF
cat > "$W" <<'EOF'
config wifi-device 'radio1'
	option type 'qcawificfg80211'
	option band '5g'
	option macaddr_base '02:00:00:00:00:22'

config wifi-iface 'default_radio1'
	option device 'radio1'
	option network 'lan'
	option mode 'ap'
	option ssid 'User-5G'
	option encryption 'sae'
	option key 'userkey99'
EOF
run_sync
check "sync qca skips beacon_prot" "$(opt default_radio1 beacon_prot)" "<unset>"
check "sync qca sets nasid" "$(opt default_radio1 nasid)" "020000000022"

if [ "$fails" -ne 0 ]; then
	echo "FAILED: $fails assertion(s)"
	exit 1
fi
echo "PASS: all FT-SAE beacon_prot/nasid checks passed"
