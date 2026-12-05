#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-only
set -euo pipefail

usage() {
	printf 'Usage: %s LINUX-7.3.4.tar.xz NEW_OUTPUT_DIR\n' "$0"
	printf 'Run on Linux. Set CROSS_COMPILE for a cross toolchain and JOBS to limit parallel jobs.\n'
}

die() {
	printf 'build-kernel: %s\n' "$*" >&2
	exit 1
}

if [[ $# == 1 && $1 == --help ]]; then
	usage
	exit 0
fi
if [[ $# != 2 ]]; then
	usage >&2
	exit 2
fi

[[ $(uname -s) == Linux ]] || die 'run this script on Linux'
case ${ARCH:-arm64} in
	arm64) ;;
	*) die 'ARCH must be arm64' ;;
esac
[[ -n ${CROSS_COMPILE:-} || $(uname -m) == aarch64 ]] ||
	die 'set CROSS_COMPILE to an AArch64 toolchain prefix on non-ARM64 hosts'

for tool in make tar xz patch sha256sum realpath date gzip bc bison flex "${CROSS_COMPILE:-}gcc"; do
	command -v "$tool" >/dev/null || die "required tool is missing: $tool"
done

export LC_ALL=C TZ=UTC
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo=$(cd -- "$script_dir/../.." && pwd -P)
archive=$(realpath -e -- "$1")
output=$(realpath -m -- "$2")
version=7.3.4
patchver=7.3
sha256=b11b6df8295e8e991ff040b71aaa4994a8b55caa23b6b092907f195b5840fd1f
generic="$repo/target/linux/generic"
platform="$repo/target/linux/zte"

[[ -f $archive ]] || die "archive is not a regular file: $archive"
[[ ! -e $2 && ! -L $2 && ! -e $output ]] || die "output already exists: $2"
actual_sha256=$(sha256sum < "$archive")
[[ ${actual_sha256%% *} == "$sha256" ]] || die "unexpected SHA-256 for Linux $version"

jobs=${JOBS:-$(getconf _NPROCESSORS_ONLN)}
[[ $jobs =~ ^[1-9][0-9]*$ ]] || die 'JOBS must be a positive integer'
epoch=${SOURCE_DATE_EPOCH:-0}
[[ $epoch =~ ^[0-9]+$ ]] || die 'SOURCE_DATE_EPOCH must be a nonnegative integer'
build_timestamp=$(date -u -d "@$epoch" '+%Y-%m-%d %H:%M:%S UTC')

mkdir -p -- "$(dirname -- "$output")"
mkdir -- "$output"
source="$output/linux-$version"
build="$output/build"
printf 'Extracting Linux %s to %s\n' "$version" "$source"
tar -xJf "$archive" -C "$output" --no-same-owner

# Match Kernel/Patch/Default in include/quilt.mk and the directory selection
# rules in include/target.mk and include/kernel.mk.
for files in "$generic/files" "$generic/files-$patchver" "$platform/files" "$platform/files-$patchver"; do
	if [[ -d $files ]]; then
		cp -a -- "$files/." "$source/"
	fi
done

[[ ! -d $generic/patches && ! -d $generic/patches-$patchver ]] ||
	die 'move generic patches to the pending patch directory'

apply_kernel_patch() {
	local file=$1
	printf 'Applying %s\n' "${file#"$repo/"}"
	case $file in
		*.gz) gzip -dc -- "$file" ;;
		*.bz|*.bz2) bzip2 -dc -- "$file" ;;
		*.xz) xz -dc -- "$file" ;;
		*.zip) unzip -p "$file" ;;
		*.Z) uncompress -c "$file" ;;
		*) cat -- "$file" ;;
	esac | patch -d "$source" -p1 --batch --forward
}

for base in "$generic/backport" "$generic/pending" "$generic/hack" "$platform/patches"; do
	directory=$base
	if [[ -d $base-$patchver ]]; then
		directory=$base-$patchver
	fi
	[[ -d $directory ]] || continue
	if [[ -s $directory/series ]]; then
		while read -r name _; do
			apply_kernel_patch "$directory/$name"
		done < <(sed -e 's/#.*//' -e '/^[[:space:]]*$/d' "$directory/series")
	else
		for file in "$directory"/*; do
			[[ -f $file && ${file##*/} != series ]] || continue
			apply_kernel_patch "$file"
		done
	fi
done

# Use the same PPU image as target/linux/zte/Makefile.
install -D -m 644 -- "$repo/package/firmware/zte/flies/zx279133-npu.bin" \
	"$source/firmware/zte/zx279133/mcode_intel.bin"

mkdir -- "$build"
defconfig=g7715v5_diagnostics_defconfig
install -m 644 -- "$script_dir/kernel.config" "$source/arch/arm64/configs/$defconfig"
make_args=(-C "$source" "O=$build" ARCH=arm64 "CROSS_COMPILE=${CROSS_COMPILE:-}"
	"KBUILD_BUILD_TIMESTAMP=$build_timestamp" KBUILD_BUILD_USER=zwrt
	KBUILD_BUILD_HOST=g7715v5 KBUILD_BUILD_VERSION=1)
make "${make_args[@]}" "$defconfig"
make "${make_args[@]}" -j"$jobs" Image.gz zte/zx279133-g7715v5.dtb

printf 'Kernel build directory: %s\n' "$build"
printf 'Image: %s/arch/arm64/boot/Image.gz\n' "$build"
printf 'DTB: %s/arch/arm64/boot/dts/zte/zx279133-g7715v5.dtb\n' "$build"
