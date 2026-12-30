#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
# UCODE=/path/to/ucode sh tests/test_ft_runtime.sh
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
RPC="$HERE/../root/usr/share/rpcd/ucode/luci.zmesh"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir "$T/etc" "$T/save"
: > "$T/etc/wireless"
sed -e "s|^import { connect } from 'ubus';|const connect = () => global.__bus;|" \
    -e "s|^function call_ctl(args) {|&\n\treturn (args[0] == 'roam-status') ? global.__roam : { ok: false };|" \
    -e "s|\([^_a-z]\)cursor()|\1cursor('$T/etc', '$T/save')|g" \
    -e "s|'/var/run/zmesh/ft_runtime.json'|'$T/ft_runtime.json'|g" \
    "$RPC" > "$T/luci.zmesh"
unset ZMESH_UCI_CONFDIR ZMESH_DRY_RUN ZMESH_FT_RUNTIME_JSON
LD_LIBRARY_PATH="${UCODE_LIB:-}" "${UCODE:-ucode}" "$HERE/test_ft_runtime.uc" "$T/luci.zmesh" "$T"
