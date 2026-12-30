#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
# UCODE=/path/to/ucode sh target/linux/zte/tests/test_g100_combo_port.sh
# Requires a host ucode with the uci module. All inputs, config and deltas are local.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/../zx279133/base-files/etc/uci-defaults/06_g100-combo-port"
export UCODE="${UCODE:-ucode}"
G100_TMP="$(mktemp -d)"
export G100_TMP
trap 'rm -rf "$G100_TMP"' EXIT
cd "$G100_TMP"
mkdir config changes override net net/eth0 dt
printf 'eth0\0' >dt/label

sed -e 's|^\. /lib/functions\.sh$|board_name() { echo "$BOARD"; }|' \
    -e 's|^nppt=.*|nppt=dt|' -e 's|/sys/class/net|net|g' \
    -e 's|^ucode - |"$UCODE" - |' \
    -e 's|\.cursor()|.cursor(getenv("G100_TMP") + "/config", getenv("G100_TMP") + "/changes", getenv("G100_TMP") + "/override")|' \
    "$script" >port
grep -q 'cursor(getenv("G100_TMP")' port
if grep -qE 'cursor\(\)|/lib/functions.sh|/sys/class/net|/proc/device-tree' port; then
	echo "fixture paths did not match" >&2
	exit 1
fi

cat >network <<'EOF'

config device
	option name 'br-lan'
	option type 'bridge'
	list ports 'lan1'

config interface 'wan'
	option device 'lan5'
	option proto 'dhcp'
	option metric '19'

config interface 'wan6'
	option device 'lan5'
	option proto 'dhcpv6'

EOF
cat >system <<'EOF'

config led 'led_g100_sfp'
	option sysfs 'g100:sfp'
	option trigger 'netdev'
	option dev 'lan5'

EOF
export BOARD=zte,g100
test_port() {
	cp system config/system
	cp config/network expected-network
	cp system expected-system
	if [ "$2" = migrate ]; then
		sed "s/device 'lan5'/device 'eth0'/" config/network >expected-network
	fi
	if [ "$2" = migrate ] || [ "$2" = led ]; then
		sed "/'netdev'/,\$s/dev 'lan5'/dev 'eth0'/" system >expected-system
	fi
	for pass in 1 2; do
		sh port
		cmp expected-network config/network
		cmp expected-system config/system
	done
	echo "PASS $1"
}

cp network config/network
test_port kept migrate
test_port led-retry led
BOARD=zte,g100s-17n3
cp network config/network
test_port other-board skip
BOARD=zte,g100
printf 'lan5\0' >dt/label
test_port old-dt skip
printf 'eth0\0' >dt/label
mkdir net/lan5
test_port old-device skip
rmdir net/lan5
sed '/config interface/,$d' network >config/network
printf "\tlist ports 'eth0'\n" >>config/network
test_port fresh skip
for port in eth0 eth0.20 lan5:t; do
	sed "s/ports 'lan1'/ports '$port'/" network >config/network
	test_port "conflict-$port" skip
done
sed "/'wan6'/,\$s/'lan5'/'@wan'/" network >config/network
test_port custom skip
sed "s/'dhcp'/'pppoe'/" network >config/network
sed "s/'netdev'/'timer'/" system >system.tmp
mv system.tmp system
test_port keep-options migrate
