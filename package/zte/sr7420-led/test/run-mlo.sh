#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
#
# Host-side functional test for /usr/sbin/sr7420-mlo and the rpcd plugin
# luci.sr7420-mlo.  It fakes uci, wifi and the sysfs net directory, then runs
# the real scripts.  No SR7420 hardware is needed:
#
#   ./test/run-mlo.sh
#
# Covered: status (human + JSON), on/off/toggle/set, --no-reload, missing
# radio sections, "wifi reload" failure, and the rpcd list/call protocol.

set -u

TESTDIR=$(cd "$(dirname "$0")" && pwd)
PKGDIR=$(dirname "$TESTDIR")
FILES=$PKGDIR/files
MLO=$FILES/sr7420-mlo
RPCD=$FILES/luci.sr7420-mlo

TMP=$(mktemp -d /tmp/sr7420-mlo-test.XXXXXX) || exit 1
trap 'rm -rf "$TMP"' EXIT INT TERM

BIN=$TMP/bin
mkdir -p "$BIN" "$TMP/net"
PATH=$BIN:$PATH
export PATH

DB=$TMP/wireless
COMMIT_LOG=$TMP/commits.log
WIFI_LOG=$TMP/wifi.log
: > "$COMMIT_LOG"
: > "$WIFI_LOG"

# ---------------------------------------------------------------------------
# fake uci / wifi / jsonfilter / logger
# ---------------------------------------------------------------------------

cat > "$BIN/uci" <<'UCIEOF'
#!/bin/sh
DB=$SR7420_TEST_UCI_DB
[ "$1" = "-q" ] && shift
cmd=$1
[ $# -gt 0 ] && shift

[ -f "$DB" ] || : > "$DB"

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
	printf '%s\n' "$*" >> "$SR7420_TEST_COMMIT_LOG"
	;;
show)
	grep -E '^wireless\.[A-Za-z0-9_]+=wifi-iface$' "$DB"
	;;
*)
	exit 1
	;;
esac
UCIEOF

cat > "$BIN/wifi" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "$SR7420_TEST_WIFI_LOG"
if [ "${FAKE_WIFI_RC:-0}" != 0 ]; then
	printf 'simulated reload failure\n' >&2
	exit "$FAKE_WIFI_RC"
fi
exit 0
EOF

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

path = expr[2:] if expr.startswith('@.') else expr[1:]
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
exit 0
EOF

chmod +x "$BIN/uci" "$BIN/wifi" "$BIN/jsonfilter" "$BIN/logger"

export SR7420_TEST_UCI_DB="$DB"
export SR7420_TEST_COMMIT_LOG="$COMMIT_LOG"
export SR7420_TEST_WIFI_LOG="$WIFI_LOG"
export SR7420_MLO="$MLO"
export SR7420_MLO_UCI="$BIN/uci"
export SR7420_MLO_WIFI="$BIN/wifi"
export SR7420_MLO_NET_DIR="$TMP/net"

# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------

PASS=0
FAIL=0

check() {
	local desc="$1" want="$2" got="$3"

	if [ "$want" = "$got" ]; then
		PASS=$((PASS + 1))
		printf 'ok   %s\n' "$desc"
	else
		FAIL=$((FAIL + 1))
		printf 'FAIL %s: want [%s] got [%s]\n' "$desc" "$want" "$got"
	fi
}

check_status() {
	local desc="$1" want="$2"
	shift 2

	"$MLO" "$@" >/dev/null 2>&1
	check "$desc" "$want" "$?"
}

db_get() {
	grep -m1 -F "wireless.$1=" "$DB" 2>/dev/null | sed 's/^[^=]*=//'
}

wifi_count() {
	wc -l < "$WIFI_LOG" | tr -d ' '
}

reset_uci() {
	cat > "$DB" <<'EOF'
wireless.default_radio0=wifi-iface
wireless.default_radio0.device=radio0
wireless.default_radio0.mode=ap
wireless.default_radio0.ssid=TestAP-2.4G
wireless.default_radio1=wifi-iface
wireless.default_radio1.device=radio1
wireless.default_radio1.mode=ap
wireless.default_radio1.ssid=TestAP-5G
EOF
	: > "$WIFI_LOG"
	: > "$COMMIT_LOG"
}

json_get() {
	python3 -c "import json,sys; d=json.load(sys.stdin); print($1)" 2>/dev/null
}

rpcd() {
	"$RPCD" "$@"
}

# ---------------------------------------------------------------------------
# 1. status on a freshly generated wireless config (no mlo option yet)
# ---------------------------------------------------------------------------

reset_uci

"$MLO" status json > "$TMP/status0.json" 2>/dev/null
if python3 -m json.tool "$TMP/status0.json" >/dev/null 2>&1; then
	check 'initial status JSON is valid' 0 0
else
	check 'initial status JSON is valid' 0 1
fi

check 'initial status enabled=0' 0 "$(json_get 'd["enabled"]' < "$TMP/status0.json")"
check 'initial status configured=1' 1 "$(json_get 'd["configured"]' < "$TMP/status0.json")"
check 'initial status has two radios' 2 "$(json_get 'len(d["radios"])' < "$TMP/status0.json")"
check 'initial status mld is empty' 0 "$(json_get 'len(d["mld"])' < "$TMP/status0.json")"
check 'initial status wifi_available=1' 1 "$(json_get 'd["wifi_available"]' < "$TMP/status0.json")"

"$MLO" status 2>/dev/null | grep -q '^MLO: off$'
check 'human status reports off' 0 $?

# ---------------------------------------------------------------------------
# 2. on: both radios get mlo=1 and wifi reload runs exactly once
# ---------------------------------------------------------------------------

"$MLO" on > "$TMP/on.out" 2>&1
check 'on exits 0' 0 $?
check 'on sets radio0 mlo=1' 1 "$(db_get default_radio0.mlo)"
check 'on sets radio1 mlo=1' 1 "$(db_get default_radio1.mlo)"
check 'on commits wireless once' 1 "$(grep -c '^wireless$' "$COMMIT_LOG")"
check 'on runs wifi reload once' 1 "$(wifi_count)"
check 'on output mentions enabled' 1 "$(grep -c 'MLO enabled' "$TMP/on.out")"

mkdir -p "$TMP/net/ap-mld0" "$TMP/net/ap-mld1"
"$MLO" status json > "$TMP/status1.json" 2>/dev/null
check 'status after on reports enabled=1' 1 "$(json_get 'd["enabled"]' < "$TMP/status1.json")"
check 'status after on lists ap-mld0' 1 \
	"$(json_get 'int("ap-mld0" in d["mld"])' < "$TMP/status1.json")"
check 'status after on lists ap-mld1' 1 \
	"$(json_get 'int("ap-mld1" in d["mld"])' < "$TMP/status1.json")"

# ---------------------------------------------------------------------------
# 3. off --no-reload: config is written, wifi reload is not called
# ---------------------------------------------------------------------------

"$MLO" off --no-reload > "$TMP/off.out" 2>&1
check 'off --no-reload exits 0' 0 $?
check 'off sets radio0 mlo=0' 0 "$(db_get default_radio0.mlo)"
check 'off sets radio1 mlo=0' 0 "$(db_get default_radio1.mlo)"
check 'off --no-reload skips wifi reload' 1 "$(wifi_count)"
check 'off output mentions skipped' 1 "$(grep -c 'skipped' "$TMP/off.out")"

# ---------------------------------------------------------------------------
# 4. set + reload
# ---------------------------------------------------------------------------

"$MLO" set 1 --no-reload >/dev/null 2>&1
check 'set 1 --no-reload exits 0' 0 $?
check 'set 1 writes mlo=1' 1 "$(db_get default_radio0.mlo)"
"$MLO" reload >/dev/null 2>&1
check 'reload exits 0' 0 $?
check 'reload runs wifi reload' 2 "$(wifi_count)"

"$MLO" toggle --no-reload >/dev/null 2>&1
check 'toggle from on writes off' 0 "$(db_get default_radio0.mlo)"

"$MLO" toggle --no-reload >/dev/null 2>&1
check 'toggle from off writes on' 1 "$(db_get default_radio0.mlo)"

"$MLO" set off --no-reload >/dev/null 2>&1
check 'set off spelling accepted' 0 "$(db_get default_radio1.mlo)"

"$MLO" set bogus >/dev/null 2>&1
check 'invalid value returns 2' 2 $?

# ---------------------------------------------------------------------------
# 5. missing radio1 AP section: refuse before touching radio0
# ---------------------------------------------------------------------------

reset_uci
grep -v 'wireless.default_radio1' "$DB" > "$DB.new"
sort -o "$DB" "$DB.new"
rm -f "$DB.new"

"$MLO" on > "$TMP/noradio1.out" 2>&1
check 'missing radio1 returns 2' 2 $?
check 'missing radio1 leaves radio0 untouched' '' "$(db_get default_radio0.mlo)"
check 'missing radio1 does not reload wifi' 0 "$(wifi_count)"

# ---------------------------------------------------------------------------
# 6. wifi reload failure is reported (config stays committed)
# ---------------------------------------------------------------------------

reset_uci
FAKE_WIFI_RC=1 "$MLO" on > "$TMP/fail.out" 2>&1
check 'reload failure returns 1' 1 $?
check 'reload failure keeps committed mlo=1' 1 "$(db_get default_radio0.mlo)"
check 'reload failure mentions wifi reload' 1 "$(grep -c 'wifi reload failed' "$TMP/fail.out")"

# ---------------------------------------------------------------------------
# 7. rpcd plugin protocol
# ---------------------------------------------------------------------------

reset_uci

"$RPCD" list > "$TMP/rpcd-list.json" 2>/dev/null
if python3 -m json.tool "$TMP/rpcd-list.json" >/dev/null 2>&1; then
	check 'rpcd list JSON is valid' 0 0
else
	check 'rpcd list JSON is valid' 0 1
fi
check 'rpcd list has status' 1 \
	"$(python3 -c 'import json,sys; print(int("status" in json.load(open(sys.argv[1]))))' "$TMP/rpcd-list.json")"
check 'rpcd list has set' 1 \
	"$(python3 -c 'import json,sys; print(int("set" in json.load(open(sys.argv[1]))))' "$TMP/rpcd-list.json")"

printf '' | "$RPCD" call status > "$TMP/rpcd-status.json" 2>/dev/null
if python3 -m json.tool "$TMP/rpcd-status.json" >/dev/null 2>&1; then
	check 'rpcd call status JSON is valid' 0 0
else
	check 'rpcd call status JSON is valid' 0 1
fi

printf '{"enable":1,"reload":0}' | "$RPCD" call set | grep -q '"ok":1'
check 'rpcd set enable=1 reload=0 ok' 0 $?
check 'rpcd set reload=0 writes mlo=1' 1 "$(db_get default_radio0.mlo)"
check 'rpcd set reload=0 skips wifi reload' 0 "$(wifi_count)"

printf '{"enable":true,"reload":1}' | "$RPCD" call set | grep -q '"ok":1'
check 'rpcd set accepts boolean true' 0 $?
check 'rpcd set reload=1 runs wifi reload' 1 "$(wifi_count)"

printf '{"enable":false}' | "$RPCD" call set | grep -q '"ok":1'
check 'rpcd set accepts boolean false' 0 $?
check 'rpcd set false writes mlo=0' 0 "$(db_get default_radio0.mlo)"

printf '{}' | "$RPCD" call set | grep -q '"ok":0'
check 'rpcd set without enable reports error' 0 $?

printf '' | "$RPCD" call reload | grep -q '"ok":1'
check 'rpcd reload ok' 0 $?

printf '{}' | "$RPCD" call nosuchmethod | grep -q '"ok":0'
check 'rpcd unknown method reports error' 0 $?

# ---------------------------------------------------------------------------
# summary
# ---------------------------------------------------------------------------

echo
printf '== %d passed, %d failed ==\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
