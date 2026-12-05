#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only

set -eu

if [ "$#" -ne 2 ] || [ ! -d "$1" ] || [ ! -d "$2" ]; then
	echo "Usage: $0 <extracted G7715V5 stock root> <OpenWrt files directory>" >&2
	exit 1
fi

stock=$1
overlay=$2
runtime=$overlay/usr/libexec/zte-miniolt
loader=$overlay/lib/ld-linux.so.3
loader_target=/usr/libexec/zte-miniolt/lib/ld-linux.so.3
libraries='ld-linux.so.3 libc.so.6 libctsgw.so libdl.so.2 libm.so.6 libpthread.so.0 librt.so.1'

if [ ! -s "$stock/bin/xpondrvARM32.bin" ]; then
	echo "Missing stock bin/xpondrvARM32.bin" >&2
	exit 1
fi
for lib in $libraries; do
	if [ ! -s "$stock/lib/$lib" ]; then
		echo "Missing stock lib/$lib" >&2
		exit 1
	fi
done
if [ -L "$loader" ]; then
	if [ "$(readlink "$loader")" != "$loader_target" ]; then
		echo "Existing ARM32 interpreter points outside the mini-OLT runtime" >&2
		exit 1
	fi
elif [ -e "$loader" ]; then
	echo "Existing ARM32 interpreter must be resolved before installing the overlay" >&2
	exit 1
fi

mkdir -p "$runtime/lib" "$overlay/lib"
install -m 0755 "$stock/bin/xpondrvARM32.bin" "$runtime/xpondrvARM32.bin"
for lib in $libraries; do
	install -m 0755 "$stock/lib/$lib" "$runtime/lib/$lib"
done
[ -L "$loader" ] || ln -s "$loader_target" "$loader"
