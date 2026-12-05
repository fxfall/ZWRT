# SPDX-License-Identifier: GPL-2.0-only

DRIVERS="$DRIVERS zte_g7715v5"

set_g7715_radio_mac() {
	local section="$1" band existing offset mac path phy

	config_get existing "$section" macaddr_base
	[ -z "$existing" ] || return 0
	config_get path "$section" path
	if [ -z "$path" ]; then
		config_get phy "$section" phy
		[ -n "$phy" ] || return 0
		path="$(readlink -f "/sys/class/ieee80211/$phy/device")"
	fi
	case "$path" in
	*/0000:01:00.0) ;;
	*) return 0 ;;
	esac
	config_get band "$section" band
	case "$band" in
	2g) offset=16 ;;
	5g) offset=32 ;;
	*) return 0 ;;
	esac
	if [ -z "$wifi_factory_mac" ]; then
		wifi_factory_mac="$(/usr/sbin/zte-ponctl factory 2>/dev/null | sed -n 's/^mac=//p')"
		if [ "$wifi_factory_mac" = 00:00:00:00:00:00 ] ||
		   ! printf '%s\n' "$wifi_factory_mac" | grep -Eq '^[0-9a-fA-F][02468aAcCeE](:[0-9a-fA-F]{2}){5}$'; then
			wifi_factory_mac=unavailable
		fi
	fi
	[ "$wifi_factory_mac" != unavailable ] || return 0
	mac="$(macaddr_setbit_la "$(macaddr_add "$wifi_factory_mac" "$offset")")"
	if uci -q set "wireless.$section.macaddr_base=$mac"; then
		wifi_mac_changed=1
	fi
}

detect_zte_g7715v5() {
	local wifi_factory_mac="" wifi_mac_changed=0

	. /lib/functions/system.sh
	[ "$(board_name)" = 'zte,zx279133-g7715v5' ] || return 0
	[ -x /usr/sbin/zte-ponctl ] || return 0
	config_load wireless || return 0

	# Reserve separate locally administered ranges for both onboard radios.
	config_foreach set_g7715_radio_mac wifi-device
	[ "$wifi_mac_changed" = 0 ] || uci -q commit wireless
}
