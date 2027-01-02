#!/bin/sh
# SPDX-License-Identifier: MIT
set -eu

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
PRISM_CTL="$SCRIPT_DIR/../root/usr/libexec/prism/prism-ctl"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin" "$TMP/run" "$TMP/storage" "$TMP/uisrc"
printf '<!doctype html><title>MetaCubeXD</title>\n' > "$TMP/uisrc/index.html"

cat > "$TMP/bin/curl" <<'EOF'
#!/bin/sh
proxy=""
out=""
url=""
cto=""
stime=""
while [ "$#" -gt 0 ]; do
	case "$1" in
		--proxy) proxy="$2"; shift 2 ;;
		-o) out="$2"; shift 2 ;;
		--connect-timeout) cto="$2"; shift 2 ;;
		--speed-time) stime="$2"; shift 2 ;;
		--) url="$2"; shift 2 ;;
		--noproxy|-A|--max-time|--max-redirs|--speed-limit) shift 2 ;;
		*) last="$1"; shift ;;
	esac
done
[ -n "$url" ] || url="${last:-}"
printf '%s|cto=%s|st=%s|%s\n' "${proxy:-DIRECT}" "$cto" "$stime" "$url" >> "$MOCK_CURL_LOG"

if [ "${MOCK_DIRECT_OK:-0}" = "1" ] && [ -z "$proxy" ]; then
	printf 'direct-payload' > "$out"
	exit 0
fi
if [ -n "$proxy" ] && [ "${MOCK_PROXY_OK:-1}" = "1" ]; then
	printf 'proxied-payload' > "$out"
	exit 0
fi
exit 28
EOF
chmod +x "$TMP/bin/curl"

awk '
	/^resolve_local_mixed_proxy\(\)/,/^}/ { print }
	/^fetch_url\(\)/,/^}/ { print }
	/^with_ui_dl_lock\(\)/,/^cmd_download_ui\(\)/ { if ($0 ~ /^cmd_download_ui\(\)/) exit; print }
' "$PRISM_CTL" > "$TMP/helpers.sh"

run_subtest() {
	PATH="$TMP/bin:$PATH" \
	MOCK_CURL_LOG="$TMP/curl.log" \
	sh -eu -c "$1"
}

: > "$TMP/curl.log"
MOCK_DIRECT_OK=1 run_subtest '
	RUNTIME_DIR="'"$TMP/run"'"
	CFG_MIXED_PORT=7890
	prism_core_running() { return 0; }
	is_tcp_port_listening() { return 0; }
	. "'"$TMP/helpers.sh"'"
	fetch_url "https://github.com/MetaCubeX/metacubexd/releases/latest/download/compressed-dist.tgz" "'"$TMP/out1"'"
	[ "$(cat "'"$TMP/out1"'")" = "direct-payload" ]
	[ "$(wc -l < "'"$TMP/curl.log"'" | tr -d " ")" = "1" ]
'

: > "$TMP/curl.log"
MOCK_DIRECT_OK=0 MOCK_PROXY_OK=1 run_subtest '
	RUNTIME_DIR="'"$TMP/run"'"
	CFG_MIXED_PORT=7890
	prism_core_running() { return 0; }
	is_tcp_port_listening() { [ "$1" = "7890" ]; }
	. "'"$TMP/helpers.sh"'"
	fetch_url "https://github.com/MetaCubeX/metacubexd/releases/latest/download/compressed-dist.tgz" "'"$TMP/out2"'"
	[ "$(cat "'"$TMP/out2"'")" = "proxied-payload" ]
	grep -qx "DIRECT|cto=4|st=5|https://github.com/MetaCubeX/metacubexd/releases/latest/download/compressed-dist.tgz" "'"$TMP/curl.log"'"
	grep -qx "http://127.0.0.1:7890|cto=10|st=|https://github.com/MetaCubeX/metacubexd/releases/latest/download/compressed-dist.tgz" "'"$TMP/curl.log"'"
'

: > "$TMP/curl.log"
MOCK_DIRECT_OK=0 MOCK_PROXY_OK=1 run_subtest '
	RUNTIME_DIR="'"$TMP/run"'"
	CFG_MIXED_PORT=7890
	prism_core_running() { return 0; }
	is_tcp_port_listening() { return 0; }
	. "'"$TMP/helpers.sh"'"
	if fetch_url "http://127.0.0.1:9090/ui" "'"$TMP/out3"'"; then
		exit 1
	fi
	[ "$(wc -l < "'"$TMP/curl.log"'" | tr -d " ")" = "1" ]
'

: > "$TMP/curl.log"
MOCK_DIRECT_OK=0 MOCK_PROXY_OK=1 run_subtest '
	RUNTIME_DIR="'"$TMP/run"'"
	CFG_MIXED_PORT=7890
	prism_core_running() { return 1; }
	is_tcp_port_listening() { return 0; }
	. "'"$TMP/helpers.sh"'"
	if fetch_url "https://api.github.com/repos/v62p7w24s9-pixel/mihomo-zte/releases/latest" "'"$TMP/out4"'"; then
		exit 1
	fi
	[ "$(wc -l < "'"$TMP/curl.log"'" | tr -d " ")" = "1" ]
	grep -qx "DIRECT|cto=15|st=|https://api.github.com/repos/v62p7w24s9-pixel/mihomo-zte/releases/latest" "'"$TMP/curl.log"'"
'

run_subtest '
	RUNTIME_DIR="'"$TMP/run"'"
	CFG_STORAGE="'"$TMP/storage"'"
	UI_DL_LOCK_FILE="'"$TMP/uidl.lock"'"
	PRISM_UI_HEAL_DELAY_SEC=0
	load_uci_cfg() { :; }
	prism_core_running() { return 0; }
	download_ui_locked() {
		mkdir -p "$CFG_STORAGE/ui"
		echo healed >> "$CFG_STORAGE/heal.count"
		cp "'"$TMP/uisrc/index.html"'" "$CFG_STORAGE/ui/index.html"
	}
	. "'"$TMP/helpers.sh"'"
	schedule_missing_ui_self_heal
	wait
	[ -f "$CFG_STORAGE/ui/index.html" ]
	schedule_missing_ui_self_heal
	wait
	[ "$(wc -l < "$CFG_STORAGE/heal.count" | tr -d " ")" = "1" ]
'

echo "Prism fetch local-proxy fallback & UI self-heal: PASS"
