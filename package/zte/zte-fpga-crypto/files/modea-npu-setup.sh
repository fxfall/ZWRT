#!/bin/sh
# SPDX-License-Identifier: MIT
# UCI-driven Mode A 4-VLAN FPGA Tunnel & ZX279132 NPU Flowtable Offload Manager

set -e
. /lib/functions.sh
. /lib/functions/network.sh

CMD="${1:-sync}"
FPGACTL="/usr/sbin/fpgactl"
RUN_DIR="/var/run/zte-fpga"
VIDS_FILE="$RUN_DIR/modea_vids.state"

detect_wan_iface() {
	local w=""
	network_flush_cache
	network_find_wan w || true
	if [ -n "$w" ]; then
		network_get_device w "$w" || true
	fi
	[ -n "$w" ] || w="$(ip -4 route show default 2>/dev/null | awk 'NR==1 {for(i=1;i<=NF;i++) if($i=="dev") {print $(i+1); exit}}')"
	if [ -z "$w" ]; then
		if [ -d /sys/class/net/eth0 ]; then w="eth0"; else w="lan1"; fi
	fi
	printf '%s' "$w"
}

detect_if_mac() {
	local d="$1"
	cat "/sys/class/net/$d/address" 2>/dev/null || printf '02:00:00:00:00:01'
}

teardown_modea() {
	local iface vid pid
	iface="$(uci -q get zte_fpga.main.iface 2>/dev/null || echo fpga0)"
	nft delete table inet fpga_modea 2>/dev/null || true
	for pid in 0 1 2 3; do
		[ -x "$FPGACTL" ] && "$FPGACTL" --iface "$iface" peer-del "$pid" >/dev/null 2>&1 || true
		ip rule del fwmark "$((100 + pid))" lookup "$((100 + pid))" 2>/dev/null || true
		ip rule del fwmark "$((110 + pid))" lookup "$((110 + pid))" 2>/dev/null || true
		ip route flush table "$((100 + pid))" 2>/dev/null || true
		ip route flush table "$((110 + pid))" 2>/dev/null || true
	done
	if [ -f "$VIDS_FILE" ]; then
		for vid in $(cat "$VIDS_FILE" 2>/dev/null || true); do
			ip link del "${iface}.${vid}" 2>/dev/null || true
		done
		rm -f "$VIDS_FILE"
	fi
}

ACTIVE_PEERS=0
FT_DEVS=""
NFT_PREROUTE=""
NFT_FWD=""
ALL_VIDS=""

setup_one_peer() {
	local cfg="$1"
	local en pid proto cipher ekey dkey sip sport dip dport wmac lmac
	local v_ei v_eo v_di v_do tsid rsid npfx rpl pad16 aips eslot dslot cidr

	config_get_bool en "$cfg" enabled 0
	config_get pid "$cfg" peer_id ""
	case "$pid" in 0|1|2|3) ;; *) return 0 ;; esac
	eslot=$((500 + pid * 2))
	dslot=$((501 + pid * 2))

	if [ "$en" -ne 1 ]; then
		"$FPGACTL" --iface "$MAIN_IFACE" --dst-mac "$MAIN_MAC" peer-del "$pid" >/dev/null 2>&1 || true
		"$FPGACTL" --iface "$MAIN_IFACE" --dst-mac "$MAIN_MAC" key-del "$eslot" >/dev/null 2>&1 || true
		"$FPGACTL" --iface "$MAIN_IFACE" --dst-mac "$MAIN_MAC" key-del "$dslot" >/dev/null 2>&1 || true
		return 0
	fi

	config_get proto "$cfg" proto "wg"
	config_get cipher "$cfg" cipher "chacha20"
	config_get ekey "$cfg" enc_key ""
	config_get dkey "$cfg" dec_key "$ekey"
	config_get sip "$cfg" src_ip ""
	config_get sport "$cfg" src_port "51820"
	config_get dip "$cfg" dst_ip ""
	config_get dport "$cfg" dst_port "51820"
	[ -n "$ekey" ] && [ -n "$sip" ] && [ -n "$dip" ] || return 0
	[ -n "$dkey" ] || dkey="$ekey"

	config_get wmac "$cfg" wan_mac ""
	config_get lmac "$cfg" lan_mac ""
	[ -n "$wmac" ] || wmac="$(detect_if_mac "$MAIN_IFACE")"
	[ -n "$lmac" ] || lmac="$(detect_if_mac "$MAIN_IFACE")"

	config_get v_ei "$cfg" enc_in_vid "$((100 + pid * 10))"
	config_get v_eo "$cfg" enc_out_vid "$((102 + pid * 10))"
	config_get v_di "$cfg" dec_in_vid "$((101 + pid * 10))"
	config_get v_do "$cfg" dec_out_vid "$((103 + pid * 10))"
	config_get tsid "$cfg" tx_sid "0x00000001"
	config_get rsid "$cfg" rx_sid "0x00000001"
	config_get npfx "$cfg" nonce_pfx "0x00000000"
	config_get_bool rpl "$cfg" replay_protection 1
	config_get_bool pad16 "$cfg" pad16 1
	config_get aips "$cfg" allowed_ips ""

	"$FPGACTL" --iface "$MAIN_IFACE" --dst-mac "$MAIN_MAC" key-set "$eslot" "$cipher" "$ekey" || return 0
	"$FPGACTL" --iface "$MAIN_IFACE" --dst-mac "$MAIN_MAC" key-set "$dslot" "$cipher" "$dkey" || return 0
	"$FPGACTL" --iface "$MAIN_IFACE" --dst-mac "$MAIN_MAC" peer-set "$pid" "$proto" \
		--ekey "$eslot" --dkey "$dslot" --src "${sip}:${sport}" --dst "${dip}:${dport}" \
		--wan-mac "$wmac" --lan-mac "$lmac" --vids "${v_ei},${v_eo},${v_di},${v_do}" \
		--tsid "$tsid" --rsid "$rsid" --npfx "$npfx" --replay "$rpl" --pad16 "$pad16" || return 0

	for vid in "$v_ei" "$v_eo" "$v_di" "$v_do"; do
		ip link show "${MAIN_IFACE}.${vid}" >/dev/null 2>&1 || \
			ip link add link "$MAIN_IFACE" name "${MAIN_IFACE}.${vid}" type vlan id "$vid"
		ip link set "${MAIN_IFACE}.${vid}" up
		sysctl -qw "net.ipv4.conf.${MAIN_IFACE}.${vid}.rp_filter=0" || true
		ALL_VIDS="$ALL_VIDS $vid"
		FT_DEVS="${FT_DEVS}, ${MAIN_IFACE}.${vid}"
	done
	ip link set "${MAIN_IFACE}.${v_ei}" mtu 1420 || true
	ip link set "${MAIN_IFACE}.${v_do}" mtu 1420 || true

	ip route replace default dev "${MAIN_IFACE}.${v_ei}" table "$((100 + pid))"
	ip rule add fwmark "$((100 + pid))" lookup "$((100 + pid))" priority "$((100 + pid))" 2>/dev/null || true
	ip route replace default dev "${MAIN_IFACE}.${v_di}" table "$((110 + pid))"
	ip rule add fwmark "$((110 + pid))" lookup "$((110 + pid))" priority "$((110 + pid))" 2>/dev/null || true

	for cidr in $aips; do
		NFT_PREROUTE="${NFT_PREROUTE}
		iifname \"${LAN_IFACE}\" ip daddr ${cidr} meta mark set $((100 + pid))"
	done
	NFT_PREROUTE="${NFT_PREROUTE}
		iifname \"${WAN_IFACE}\" ip saddr ${dip} udp sport ${dport} meta mark set $((110 + pid))"
	NFT_FWD="${NFT_FWD}
		iifname \"${MAIN_IFACE}.${v_eo}\" oifname \"${WAN_IFACE}\" accept
		iifname \"${MAIN_IFACE}.${v_do}\" oifname \"${LAN_IFACE}\" accept"
	ACTIVE_PEERS=$((ACTIVE_PEERS + 1))
}

mkdir -p "$RUN_DIR"
case "$CMD" in
	down)
		teardown_modea
		;;
	sync|up)
		teardown_modea
		config_load zte_fpga
		config_get MAIN_IFACE main iface "fpga0"
		config_get MAIN_MAC main fpga_mac "02:a7:e5:00:00:01"
		config_get LAN_IFACE main lan_iface "br-lan"
		config_get WAN_IFACE main wan_iface ""
		config_get_bool NPU_FT main npu_flowtable 1
		[ -n "$WAN_IFACE" ] || WAN_IFACE="$(detect_wan_iface)"
		FT_DEVS="${LAN_IFACE}"
		[ -d "/sys/class/net/$WAN_IFACE" ] && [ "$WAN_IFACE" != "$LAN_IFACE" ] && FT_DEVS="${FT_DEVS}, ${WAN_IFACE}"
		config_foreach setup_one_peer peer
		[ -n "$ALL_VIDS" ] && printf '%s\n' "$ALL_VIDS" > "$VIDS_FILE"
		if [ "$ACTIVE_PEERS" -gt 0 ] && [ "$NPU_FT" -eq 1 ] && [ -d "/sys/class/net/$LAN_IFACE" ]; then
			sysctl -qw net.ipv4.ip_forward=1 || true
			nft -f - <<EOF
table inet fpga_modea {
	flowtable ft_npu {
		hook ingress priority -10;
		devices = { ${FT_DEVS} };
		flags offload;
	}
	chain prerouting {
		type filter hook prerouting priority -150; policy accept;${NFT_PREROUTE}
	}
	chain forward {
		type filter hook forward priority -5; policy accept;
		ct state established,related flow add @ft_npu${NFT_FWD}
	}
}
EOF
			if nft list chain inet fw4 forward >/dev/null 2>&1; then
				nft list chain inet fw4 forward | grep -q "${MAIN_IFACE}.\*" || {
					nft insert rule inet fw4 forward iifname "${MAIN_IFACE}.*" accept 2>/dev/null || true
					nft insert rule inet fw4 forward oifname "${MAIN_IFACE}.*" accept 2>/dev/null || true
				}
			fi
		fi
		;;
esac
