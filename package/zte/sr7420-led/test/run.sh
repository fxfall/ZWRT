#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
#
# Host-side functional test for /usr/sbin/sr7420-led and the rpcd plugin.
#
# It fakes the LED sysfs tree, the i2c frame attribute and the "uci" and
# "jsonfilter" command line tools, then exercises the real scripts.  This runs
# on a development host (no target hardware needed):
#
#   ./test/run.sh
#
# The frame traces are checked byte for byte against the vendor protocol
# implemented in files/sr7420-led.

set -u

TESTDIR=$(cd "$(dirname "$0")" && pwd)
PKGDIR=$(dirname "$TESTDIR")
REPO=$(cd "$PKGDIR/../../.." && pwd)
FILES=$PKGDIR/files
LIVE=$FILES/sr7420-led
RPCD=$FILES/luci.sr7420-led
CONFIG=$FILES/sr7420-led.config
BASE_LEDBOARD=$REPO/target/linux/zte/base-files/etc/init.d/ledboard
BASE_HOTPLUG=$REPO/target/linux/zte/base-files/etc/hotplug.d/iface/90-ledboard
BASE_UCI_LEDBOARD=$REPO/target/linux/zte/base-files/etc/uci-defaults/99-ledboard

TMP=$(mktemp -d /tmp/sr7420-led-test.XXXXXX) || exit 1
trap 'rm -rf "$TMP"' EXIT INT TERM

BIN=$TMP/bin
mkdir -p "$BIN"

# ---------------------------------------------------------------------------
# fake uci / jsonfilter / logger
# ---------------------------------------------------------------------------

cat > "$BIN/uci" <<'UCIEOF'
#!/bin/sh
# Minimal fake of the OpenWrt uci CLI used by the sr7420-led test harness.
DB=$SR7420_TEST_UCI_DB
[ "$1" = "-q" ] && shift
cmd=$1
[ $# -gt 0 ] && shift

case "$cmd" in
get)
	[ $# -ge 1 ] || exit 1
	line=$(grep -m1 -F "$1=" "$DB" 2>/dev/null) || exit 1
	[ -n "$line" ] || exit 1
	printf '%s\n' "${line#*=}"
	;;
set)
	[ $# -ge 1 ] || exit 1
	key=${1%%=*}
	grep -v -F "$key=" "$DB" > "$DB.new" 2>/dev/null
	printf '%s\n' "$1" >> "$DB.new"
	sort -o "$DB" "$DB.new"
	rm -f "$DB.new"
	;;
commit)
	exit 0
	;;
show)
	[ $# -ge 1 ] || exit 1
	prefix=$1.
	while IFS= read -r line; do
		case "$line" in
		"$prefix"*)
			rest=${line#"$prefix"}
			case "$rest" in
			*.*) ;;
			*=scene) printf '%s\n' "$line" ;;
			esac
			;;
		esac
	done < "$DB"
	;;
*)
	exit 1
	;;
esac
UCIEOF

cat > "$BIN/jsonfilter" <<'PYEOF'
#!/usr/bin/env python3
import json, sys

data = None
expr = None
args = sys.argv[1:]
i = 0
while i < len(args):
    if args[i] == '-s':
        data = args[i + 1]
        i += 2
    elif args[i] == '-e':
        expr = args[i + 1]
        i += 2
    else:
        i += 1

if data is None or expr is None:
    sys.exit(1)

try:
    obj = json.loads(data)
except Exception:
    sys.exit(1)

path = expr
if path.startswith('@.'):
    path = path[2:]
elif path.startswith('@'):
    path = path[1:]

value = obj
for key in [part for part in path.split('.') if part]:
    if not isinstance(value, dict) or key not in value:
        sys.exit(1)
    value = value[key]

if isinstance(value, bool):
    print('true' if value else 'false')
elif isinstance(value, (dict, list)):
    print(json.dumps(value))
else:
    print(value)
PYEOF

cat > "$BIN/logger" <<'EOF'
#!/bin/sh
[ -n "${SR7420_TEST_LOG:-}" ] && printf '%s\n' "$*" >> "$SR7420_TEST_LOG"
exit 0
EOF

chmod +x "$BIN/uci" "$BIN/jsonfilter" "$BIN/logger"

# ---------------------------------------------------------------------------
# fake sysfs tree
# ---------------------------------------------------------------------------

LEDS=$TMP/sys/class/leds
I2C=$TMP/sys/bus/i2c/devices
STATE=$TMP/run
TRACE=$TMP/frames.trace
UCI_DB=$TMP/uci.db
: > "$TRACE"

mkdir -p "$LEDS/sr7420::rgb" "$LEDS/sr7420:red:status" "$LEDS/sr7420:white:status" "$I2C/0-0038" "$STATE"
echo 0 > "$LEDS/sr7420::rgb/brightness"
echo 255 > "$LEDS/sr7420::rgb/max_brightness"
echo 'none timer [heartbeat] default-on' > "$LEDS/sr7420::rgb/trigger"
echo 'red green blue' > "$LEDS/sr7420::rgb/multi_index"
echo '255 255 255' > "$LEDS/sr7420::rgb/multi_intensity"
for led in red white; do
	echo 0 > "$LEDS/sr7420:$led:status/brightness"
	echo 'none [timer] heartbeat default-on' > "$LEDS/sr7420:$led:status/trigger"
	echo 500 > "$LEDS/sr7420:$led:status/delay_on"
	echo 500 > "$LEDS/sr7420:$led:status/delay_off"
done
: > "$I2C/0-0038/frame"

# Convert the real package seed config into the fake uci database.
python3 - "$CONFIG" "$UCI_DB" <<'PYEOF'
import sys

src, dst = sys.argv[1], sys.argv[2]
prefix = 'sr7420-led'
section = None
lines = []

with open(src) as fh:
    for raw in fh:
        line = raw.rstrip('\n')
        stripped = line.strip()
        if not stripped or stripped.startswith('#'):
            continue
        parts = stripped.split()
        if parts[0] == 'config':
            section = parts[2].strip("'")
            lines.append('%s.%s=%s' % (prefix, section, parts[1]))
        elif parts[0] == 'option':
            key = parts[1]
            value = stripped.split(None, 2)[2].strip("'")
            lines.append('%s.%s.%s=%s' % (prefix, section, key, value))
        elif parts[0] == 'list':
            key = parts[1]
            value = stripped.split(None, 2)[2].strip("'")
            lines.append('%s.%s.%s=%s' % (prefix, section, key, value))

with open(dst, 'w') as fh:
    fh.write('\n'.join(sorted(lines)) + '\n')
PYEOF

env_common() {
	PATH="$BIN:$PATH" \
	SR7420_LED_ROOT="$LEDS" \
	SR7420_LED_FRAME_GLOB="$I2C/*-0038/frame" \
	SR7420_LED_STATE_DIR="$STATE" \
	SR7420_LED_TRACE="$TRACE" \
	SR7420_TEST_UCI_DB="$UCI_DB" \
	SR7420_TEST_LOG="$TMP/syslog" \
	SR7420_LED="$LIVE" \
	"$@"
}

led() { env_common sh "$LIVE" "$@"; }
rpcd() { env_common sh "$RPCD" "$@"; }

LEGACY=$TMP/legacy
mkdir -p "$LEGACY/rc.d" "$LEGACY/init.d"
cat > "$LEGACY/init.d/ledboard" <<'EOF'
#!/bin/sh
echo "$1" >> "$SR7420_LEGACY_INIT_LOG"
EOF
chmod +x "$LEGACY/init.d/ledboard"

legacy_env_common() {
	env_common env \
		SR7420_LED_LEGACY_RC_GLOB="$LEGACY/rc.d/S*ledboard" \
		SR7420_LED_LEGACY_INIT="$LEGACY/init.d/ledboard" \
		SR7420_LED_LEGACY_HOTPLUG="$LEGACY/hotplug" \
		SR7420_LEGACY_INIT_LOG="$TMP/legacy-init.log" \
		"$@"
}

ledlib() {
	legacy_env_common sh -c 'SR7420_LED_LIB=1 . "$0"; "$@"' "$LIVE" "$@"
}

PASS=0
FAIL=0

check() {
	if [ "$2" = "$3" ]; then
		PASS=$((PASS + 1))
		printf 'PASS  %s\n' "$1"
	else
		FAIL=$((FAIL + 1))
		printf 'FAIL  %s\n        expected: %s\n        actual:   %s\n' "$1" "$2" "$3"
	fi
}

frame_bytes() { cat "$I2C/0-0038/frame"; }

json_ok() {
	python3 -c 'import json,sys; json.load(sys.stdin)' 2>/dev/null
}

# ---------------------------------------------------------------------------
# tests
# ---------------------------------------------------------------------------

echo '== scene / frame encoding =='
led scene startup
check 'STARTUP frame = flow white 100% slow' '04ffffff64050000' "$(frame_bytes)"

led preview 1 255 0 0 50 3
check 'preview breathe red, 50%, speed 3' '01ff000032030000' "$(frame_bytes)"

led color 0 255 0 30
check 'solid green, brightness 30' '0000ff001e050000' "$(frame_bytes)"

led frame 12abcdef64050000
check 'raw frame pass-through' '12abcdef64050000' "$(frame_bytes)"

led off
check 'vendor all-off frame' 'fe00000000040000' "$(frame_bytes)"

led scene offline
check 'OFFLINE scene = breathe red' '01ff000064050000' "$(frame_bytes)"

led scene nobreak
check 'NOBREAK scene = off' 'fe00000000040000' "$(frame_bytes)"

echo '== modes / brightness / speed keep the other fields =='
led scene startup >/dev/null 2>&1
led mode 3
check 'mode change keeps colour/brightness' '03ffffff64050000' "$(frame_bytes)"
led bright 20
check 'brightness change keeps mode/colour' '03ffffff14050000' "$(frame_bytes)"
led speed 1
check 'speed change keeps mode/colour/brightness' '03ffffff14010000' "$(frame_bytes)"

echo '== blink twice restores the scene =='
led scene startup >/dev/null 2>&1
: > "$TRACE"
led blink 2 20 20
check 'blink sends 2x (on,off) and restores' '5' "$(wc -l < "$TRACE" | tr -d ' ')"
check 'last traced frame is the restored scene' '04ffffff64050000' "$(tail -n 1 "$TRACE")"

echo '== status / config JSON =='
if led status json | json_ok; then
	check 'status JSON is valid' 0 0
else
	check 'status JSON is valid' 0 1
fi
check 'status reports the MCU online' '1' "$(led status json | python3 -c 'import json,sys; print(json.load(sys.stdin)["mcu"])')"
check 'status reports the applied scene' 'startup' "$(led status json | python3 -c 'import json,sys; print(json.load(sys.stdin)["scene"])')"

if led config | json_ok; then
	check 'config JSON is valid' 0 0
else
	check 'config JSON is valid' 0 1
fi
check 'config has 9 vendor scenes' '9' \
	"$(led config | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["scenes"]))')"
check 'config scene count includes the extra scene' '10' \
	"$(led set-scene testscene 2 10 20 30 40 2 1 >/dev/null 2>&1; led config | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["scenes"]))')"

echo '== configuration writes =='
led set-global night_start 22:30
check 'set-global night_start' '22:30' \
	"$(led config | python3 -c 'import json,sys; print(json.load(sys.stdin)["global"]["night_start"])')"
led set-global ready_delay 12
check 'set-global ready_delay' '12' \
	"$(led config | python3 -c 'import json,sys; print(json.load(sys.stdin)["global"]["ready_delay"])')"
led set-global boot_scene night
check 'set-global boot_scene' 'night' \
	"$(led config | python3 -c 'import json,sys; print(json.load(sys.stdin)["global"]["boot_scene"])')"

echo '== validation =='
led preview 9 0 0 0 0 0 >/dev/null 2>"$TMP/err"; rc=$?
check 'undefined LedMode 9 rejected' '2' "$rc"
led preview 0 256 0 0 0 0 >/dev/null 2>&1; rc=$?
check 'red > 255 rejected' '2' "$rc"
led bright 101 >/dev/null 2>&1; rc=$?
check 'brightness > 100 rejected' '2' "$rc"
led speed 6 >/dev/null 2>&1; rc=$?
check 'speed 6 rejected' '2' "$rc"
led set-global night_start 25:00 >/dev/null 2>&1; rc=$?
check 'invalid HH:MM rejected' '2' "$rc"
led set-global boot_scene nosuchscene >/dev/null 2>&1; rc=$?
check 'unknown scene reference rejected' '2' "$rc"
led scene nosuchscene >/dev/null 2>&1; rc=$?
check 'unknown scene rejected' '2' "$rc"
led set-scene main 0 1 2 3 40 2 1 >/dev/null 2>&1; rc=$?
check 'reserved scene name main rejected' '2' "$rc"

echo '== GPIO status LEDs =='
led gpio red on
check 'red on -> brightness 1' '1' "$(cat "$LEDS/sr7420:red:status/brightness")"
led gpio red off
check 'red off -> brightness 0' '0' "$(cat "$LEDS/sr7420:red:status/brightness")"
led gpio red timer 300 700
check 'red timer trigger' 'timer' "$(cat "$LEDS/sr7420:red:status/trigger")"
check 'red timer delay_on' '300' "$(cat "$LEDS/sr7420:red:status/delay_on")"
check 'red timer delay_off' '700' "$(cat "$LEDS/sr7420:red:status/delay_off")"
led gpio red on
led gpio white blink 2 20 20
check 'white blink restores brightness' '0' "$(cat "$LEDS/sr7420:white:status/brightness")"

echo '== disabled scene / missing MCU / empty config =='
led set-scene disabled 0 255 0 0 100 5 0 >/dev/null 2>&1
led scene disabled
check 'scene with enable=0 sends the off frame' 'fe00000000040000' "$(frame_bytes)"

mv "$I2C/0-0038/frame" "$TMP/frame.saved"
led off >/dev/null 2>&1; rc=$?
check 'off without MCU exits non-zero' '1' "$rc"
check 'status reports mcu=0 without the frame node' '0' \
	"$(led status json | python3 -c 'import json,sys; print(json.load(sys.stdin)["mcu"])')"
mv "$TMP/frame.saved" "$I2C/0-0038/frame"

: > "$TMP/empty.db"
check 'config JSON valid without uci config' '0' \
	"$(env PATH="$BIN:$PATH" SR7420_LED_ROOT="$LEDS" SR7420_LED_FRAME_GLOB="$I2C/*-0038/frame" SR7420_LED_STATE_DIR="$STATE" SR7420_TEST_UCI_DB="$TMP/empty.db" SR7420_LED="$LIVE" sh "$LIVE" config | json_ok; echo $?)"

echo '== events =='
led scene startup >/dev/null 2>&1
led event offline
check 'event offline -> OFFLINE frame' '01ff000064050000' "$(frame_bytes)"
check 'event offline -> red LED on' '1' "$(cat "$LEDS/sr7420:red:status/brightness")"
led event ready
check 'event ready -> STARTUP frame' '04ffffff64050000' "$(frame_bytes)"
check 'event ready -> white LED on' '1' "$(cat "$LEDS/sr7420:white:status/brightness")"

echo '== rpcd plugin =='
if rpcd list | json_ok; then
	check 'rpcd list JSON is valid' 0 0
else
	check 'rpcd list JSON is valid' 0 1
fi
check 'rpcd list has status' '1' \
	"$(rpcd list | python3 -c 'import json,sys; print(int("status" in json.load(sys.stdin)))')"
if printf '' | rpcd call status | json_ok; then
	check 'rpcd call status JSON is valid' 0 0
else
	check 'rpcd call status JSON is valid' 0 1
fi
printf '{"mode":2,"red":1,"green":2,"blue":3,"bright":40,"speed":2}' |
	rpcd call preview | grep -q '"ok":1'
check 'rpcd preview ok' 0 $?

printf '{"name":"startup","mode":4,"red":0,"green":248,"blue":248,"bright":90,"speed":3,"enable":1}' |
	rpcd call set_scene | grep -q '"ok":1'
check 'rpcd set_scene ok' 0 $?
check 'rpcd set_scene updated uci' '4' "$(led config | python3 -c 'import json,sys; print([s for s in json.load(sys.stdin)["scenes"] if s["name"]=="startup"][0]["mode"])')"

printf '{"key":"enabled","value":"0"}' | rpcd call set_global | grep -q '"ok":1'
check 'rpcd set_global ok' 0 $?
printf '{"key":"enabled","value":"1"}' | rpcd call set_global >/dev/null

printf '{"led":"red","state":"on","count":2,"on_ms":20,"off_ms":20}' |
	rpcd call set_gpio | grep -q '"ok":1'
check 'rpcd set_gpio on ok' 0 $?

printf '{}' | rpcd call nosuchmethod | grep -q '"ok":0'
check 'rpcd unknown method reports an error' 0 $?

echo '== dump for the LuCI render check =='
led config > "$TMP/config.json" 2>/dev/null
led status json > "$TMP/status.json" 2>/dev/null
if [ -n "${SR7420_TEST_DUMP:-}" ]; then
	mkdir -p "$SR7420_TEST_DUMP"
	cp "$TMP/config.json" "$TMP/status.json" "$SR7420_TEST_DUMP/"
fi

echo '== legacy ownership / single-owner arbitration =='
: > "$TMP/legacy-init.log"
rm -f "$LEGACY/rc.d"/S*ledboard "$STATE/control"
touch "$LEGACY/rc.d/S99ledboard"
led set-global legacy auto >/dev/null 2>&1
check 'auto + legacy enabled -> passive' 'passive' "$(ledlib is_passive && echo passive || echo active)"
led set-global legacy ignore >/dev/null 2>&1
check 'ignore + legacy enabled -> passive (never dual-owner)' 'passive' "$(ledlib is_passive && echo passive || echo active)"
led set-global legacy takeover >/dev/null 2>&1
check 'takeover -> active' 'active' "$(ledlib is_passive && echo passive || echo active)"
led set-global legacy auto >/dev/null 2>&1
rm -f "$LEGACY/rc.d"/S*ledboard
check 'auto + legacy disabled -> active' 'active' "$(ledlib is_passive && echo passive || echo active)"
touch "$LEGACY/rc.d/S99ledboard"
ledlib legacy_disable >/dev/null 2>&1
check 'legacy_disable calls stop and disable' 'stop disable' "$(tr '\n' ' ' < "$TMP/legacy-init.log" | sed 's/ $//')"
rm -f "$LEGACY/rc.d"/S*ledboard

echo '== legacy hotplug 90-ledboard ownership guard =='
GHUB=$TMP/guard
mkdir -p "$GHUB/rc.d" "$GHUB/state"
: > "$GHUB/frame"
hotplug_run() {
	env_common env \
		SR7420_LED_FRAME_GLOB="$GHUB/frame" \
		SR7420_LED_STATE_DIR="$GHUB/state" \
		SR7420_LED_LEGACY_RC_GLOB="$GHUB/rc.d/S*ledboard" \
		ACTION="$1" INTERFACE="$2" \
		sh "$BASE_HOTPLUG"
}
led set-global legacy auto >/dev/null 2>&1
: > "$GHUB/frame"; rm -f "$GHUB/rc.d"/S* "$GHUB/state/control"
hotplug_run ifup wan
check '90-ledboard no-op when legacy service disabled' '' "$(cat "$GHUB/frame")"
touch "$GHUB/rc.d/S99ledboard"
hotplug_run ifup wan
check '90-ledboard writes while legacy owns' '04ffffff64050000' "$(cat "$GHUB/frame")"
: > "$GHUB/frame"; echo active > "$GHUB/state/control"
hotplug_run ifup wan
check '90-ledboard stays out when sr7420-led is active' '' "$(cat "$GHUB/frame")"
rm -f "$GHUB/state/control"; led set-global legacy takeover >/dev/null 2>&1
hotplug_run ifup wan
check '90-ledboard stays out in takeover mode' '' "$(cat "$GHUB/frame")"
led set-global legacy auto >/dev/null 2>&1

echo '== legacy init /etc/init.d/ledboard ownership guard =='
init_run() {
	env_common env \
		SR7420_LED_FRAME_GLOB="$GHUB/frame" \
		SR7420_LED_STATE_DIR="$GHUB/state" \
		SR7420_LED_LEGACY_RC_GLOB="$GHUB/rc.d/S*ledboard" \
		SR7420_LEDBOARD_PIDFILE="$GHUB/ledboard.pid" \
		sh -c '. "$0"; "$@"' "$BASE_LEDBOARD" "$@"
}
: > "$GHUB/frame"; echo active > "$GHUB/state/control"; touch "$GHUB/rc.d/S99ledboard"
init_run start
check 'ledboard start skipped while sr7420-led is active' '' "$(cat "$GHUB/frame")"
rm -f "$GHUB/state/control"; led set-global legacy takeover >/dev/null 2>&1
init_run start
check 'ledboard start skipped in takeover mode' '' "$(cat "$GHUB/frame")"
led set-global legacy auto >/dev/null 2>&1
: > "$GHUB/frame"
init_run stop
check 'ledboard stop sends off frame while legacy owns' 'fe00000000040000' "$(cat "$GHUB/frame")"
: > "$GHUB/frame"; echo active > "$GHUB/state/control"
init_run stop
check 'ledboard stop does not clobber active sr7420-led' '' "$(cat "$GHUB/frame")"
rm -f "$GHUB/state/control"

echo '== uci-defaults 99-ledboard guard =='
UCI_LED=$TMP/uci-led
mkdir -p "$UCI_LED/init.d" "$UCI_LED/sys"
cat > "$UCI_LED/init.d/ledboard" <<'EOF'
#!/bin/sh
echo "$1" >> "$SR7420_LEGACY_INIT_LOG"
EOF
chmod +x "$UCI_LED/init.d/ledboard"
printf '#!/bin/sh\nexit 0\n' > "$UCI_LED/sr7420-led"
chmod +x "$UCI_LED/sr7420-led"
: > "$UCI_LED/sys/frame"
run_99_ledboard() {
	env_common env \
		SR7420_LED_LEGACY_INIT="$UCI_LED/init.d/ledboard" \
		SR7420_LED_BIN="$UCI_LED/sr7420-led" \
		SR7420_LED_FRAME_GLOB="$UCI_LED/sys/frame" \
		SR7420_LEGACY_INIT_LOG="$TMP/uci-led.log" \
		sh "$BASE_UCI_LEDBOARD"
}
: > "$TMP/uci-led.log"; led set-global legacy takeover >/dev/null 2>&1; run_99_ledboard
check '99-ledboard disables legacy in takeover mode' 'disable' "$(cat "$TMP/uci-led.log")"
: > "$TMP/uci-led.log"; led set-global legacy auto >/dev/null 2>&1; run_99_ledboard
check '99-ledboard disables legacy in auto mode when MCU frame exists' 'disable' "$(cat "$TMP/uci-led.log")"
: > "$TMP/uci-led.log"; rm -f "$UCI_LED/sys/frame"; run_99_ledboard
check '99-ledboard keeps legacy enabled in auto mode without MCU node' 'enable' "$(cat "$TMP/uci-led.log")"
: > "$UCI_LED/sys/frame"; : > "$TMP/uci-led.log"; led set-global legacy ignore >/dev/null 2>&1; run_99_ledboard
check '99-ledboard keeps legacy enabled in ignore mode' 'enable' "$(cat "$TMP/uci-led.log")"
led set-global legacy auto >/dev/null 2>&1

echo '== daemon boot/ready retry and single-instance lock =='
FASTBIN=$TMP/fastbin
mkdir -p "$FASTBIN"
printf '#!/bin/sh\nexit 0\n' > "$FASTBIN/sleep"
printf '#!/bin/sh\nexit 0\n' > "$FASTBIN/usleep"
chmod +x "$FASTBIN/sleep" "$FASTBIN/usleep"
DTEST=$TMP/daemon-state
cat > "$TMP/daemon-case.sh" <<'EOF'
#!/bin/sh
SR7420_LED_LIB=1
. "$SR7420_LED_BIN"
boot_fails=2
ready_fails=1
frame_write_once() {
	hex="$1"
	printf '%s\n' "$hex" >> "$ATTEMPT_LOG"
	case "$hex" in
	00ff000064050000)
		if [ "$boot_fails" -gt 0 ]; then
			boot_fails=$((boot_fails - 1))
			return 1
		fi
		;;
	04ffffff64050000)
		if [ "$ready_fails" -gt 0 ]; then
			ready_fails=$((ready_fails - 1))
			return 1
		fi
		;;
	esac
	printf '%s\n' "$hex" >> "$OK_LOG"
	return 0
}
daemon
EOF
daemon_test_env() {
	env_common env \
		PATH="$FASTBIN:$BIN:$PATH" \
		SR7420_LED_STATE_DIR="$DTEST" \
		SR7420_LED_LEGACY_RC_GLOB="$TMP/no-such-ledboard/S*ledboard" \
		SR7420_LED_LEGACY_INIT="$TMP/no-such-ledboard/ledboard" \
		SR7420_LED_LEGACY_HOTPLUG="$TMP/no-such-hotplug" \
		SR7420_LED_TEST_ITERS=1 \
		SR7420_LED_BIN="$LIVE" \
		ATTEMPT_LOG="$TMP/daemon-attempts" \
		OK_LOG="$TMP/daemon-ok" \
		"$@"
}
# Restore the two scenes the earlier tests edited so the expected frames are
# the vendor defaults (starting = solid red, startup = flow white).
led set-scene starting 0 255 0 0 100 5 1 >/dev/null 2>&1
led set-scene startup 4 255 255 255 100 5 1 >/dev/null 2>&1
led set-global boot_scene starting >/dev/null 2>&1
led set-global ready_scene startup >/dev/null 2>&1
led set-global ready_delay 0 >/dev/null 2>&1
led set-global legacy auto >/dev/null 2>&1
rm -rf "$DTEST"; mkdir -p "$DTEST"
: > "$TMP/daemon-attempts"; : > "$TMP/daemon-ok"; : > "$TMP/syslog"
daemon_test_env sh "$TMP/daemon-case.sh" >/dev/null 2>&1
check 'daemon retries the boot frame until the MCU accepts' '3' "$(grep -c '^00ff000064050000$' "$TMP/daemon-attempts")"
check 'daemon retries the ready frame until the MCU accepts' '2' "$(grep -c '^04ffffff64050000$' "$TMP/daemon-attempts")"
check 'daemon applies boot then ready' '00ff000064050000 04ffffff64050000' "$(tr '\n' ' ' < "$TMP/daemon-ok" | sed 's/ $//')"
check 'daemon logs boot retry progress' '1' "$(grep -c 'LED MCU not ready for boot' "$TMP/syslog")"
check 'daemon logs boot recovery' '1' "$(grep -c 'boot scene applied after 2 retry' "$TMP/syslog")"
check 'daemon logs ready recovery' '1' "$(grep -c 'ready scene applied after 1 retry' "$TMP/syslog")"
check 'daemon leaves state scene = startup' 'startup' "$(cat "$DTEST/scene" 2>/dev/null)"
check 'daemon releases its instance lock on exit' '0' "$([ -e "$DTEST/daemon.lock" ] && echo 1 || echo 0)"
check 'daemon releases control on exit' 'inactive' "$(cat "$DTEST/control" 2>/dev/null)"

rm -rf "$DTEST"; mkdir -p "$DTEST/daemon.lock"
printf '%s\n' "$$" > "$DTEST/daemon.lock/pid"
: > "$TMP/daemon-attempts"
daemon_test_env sh "$TMP/daemon-case.sh" >/dev/null 2>&1
check 'second daemon does not write while lock is held' '0' "$(wc -l < "$TMP/daemon-attempts" | tr -d ' ')"
check 'second daemon logs the ownership conflict' '1' "$(grep -c 'another sr7420-led daemon' "$TMP/syslog")"
rm -rf "$DTEST"
led set-global ready_delay 8 >/dev/null 2>&1
led set-global legacy auto >/dev/null 2>&1

echo
printf '== %d passed, %d failed ==\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
