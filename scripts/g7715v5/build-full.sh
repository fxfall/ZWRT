#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
# Build the configured G7715V5 RAM image with its local mini-OLT runtime.

set -eu

if [ "$#" -lt 1 ] || [ ! -d "$1" ]; then
	echo "Usage: $0 <extracted G7715V5 stock root> [make arguments...]" >&2
	exit 1
fi

stock=$(cd "$1" && pwd -P)
shift
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
repo=$(CDPATH= cd -- "$script_dir/../.." && pwd -P)
cd "$repo"

if [ ! -f .config ]; then
	echo 'Select the G7715V5 device in make menuconfig before building.' >&2
	exit 1
fi
make defconfig
if ! grep -qx 'CONFIG_ZTE_G7715V5_RAM_IMAGE=y' .config; then
	echo 'Select the G7715V5 RAM image before building.' >&2
	exit 1
fi

mkdir -p files
"$script_dir/prepare-miniolt-overlay.sh" "$stock" "$repo/files"

# The preparation script checks every required source file before copying.
# Verify the packaged interpreter target as an overlay path on the build host.
runtime=files/usr/libexec/zte-miniolt
for name in xpondrvARM32.bin lib/ld-linux.so.3 lib/libc.so.6 lib/libctsgw.so \
	lib/libdl.so.2 lib/libm.so.6 lib/libpthread.so.0 lib/librt.so.1; do
	if [ ! -s "$runtime/$name" ] || [ ! -x "$runtime/$name" ]; then
		echo "Incomplete mini-OLT runtime: $runtime/$name" >&2
		exit 1
	fi
done
[ "$(readlink files/lib/ld-linux.so.3)" = /usr/libexec/zte-miniolt/lib/ld-linux.so.3 ]

exec make "$@"
