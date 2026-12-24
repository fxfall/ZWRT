#!/usr/bin/env bash
# Shared package guard for G7615AV5 Lite builds.
# Usage:
#   configs/check-g7615av5-lite.sh --config   .config
#   configs/check-g7615av5-lite.sh --manifest path/to/image.manifest
set -euo pipefail

MODE="${1:-}"
FILE="${2:-}"

if [ -z "$MODE" ] || [ -z "$FILE" ] || [ ! -f "$FILE" ]; then
  echo "Usage: $0 [--config <file> | --manifest <file>]" >&2
  exit 2
fi

REQUIRED_PKGS=(
  kmod-zte-direct-ge
  kmod-zte-npu-pon
  kmod-zte-zx279201
  kmod-zte-npu
  kmod-zte-fnoffload
  dnsmasq-full
  firewall4
  wpad-openssl
  kmod-mt7915e
  luci-base
  luci-app-zte-npu-status
  dropbear
  uhttpd
  adguardhome
  cpufreq
)

EXCLUDED_PKGS=(
  luci-app-zte-pon
  luci-i18n-zte-pon-zh-cn
  luci-app-zte-sqm
  luci-i18n-zte-sqm-zh-cn
  sqm-npu-policy
  npu-qos
  luci-app-zte-fttr
  luci-app-zte-mesh
  luci-theme-design
  wireguard-tools
  luci-proto-wireguard
  gre
  luci-proto-gre
  6in4
  6rd
  ds-lite
  xfrm
  luci-proto-xfrm
  kmod-macsec
  zte-fttrd
  zte-meshd
  kmod-nft-fullcone
  zram-swap
  kmod-zram
  luci-app-fwupdate
  fwupdate
)

case "$MODE" in
  --config)
    for pkg in "${REQUIRED_PKGS[@]}"; do
      grep -q "^CONFIG_PACKAGE_${pkg}=y$" "$FILE" || {
        echo "ERROR: required package '${pkg}' not enabled in $FILE" >&2
        exit 1
      }
    done
    for pkg in "${EXCLUDED_PKGS[@]}"; do
      if grep -q "^CONFIG_PACKAGE_${pkg}=y$" "$FILE"; then
        echo "ERROR: excluded package '${pkg}' enabled in $FILE" >&2
        exit 1
      fi
    done
    echo "OK: defconfig guard passed ($FILE)"
    ;;
  --manifest)
    for pkg in "${REQUIRED_PKGS[@]}"; do
      grep -q "^${pkg} " "$FILE" || {
        echo "ERROR: required package '${pkg}' missing from $FILE" >&2
        exit 1
      }
    done
    for pkg in "${EXCLUDED_PKGS[@]}"; do
      if grep -q "^${pkg} " "$FILE"; then
        echo "ERROR: excluded package '${pkg}' present in $FILE" >&2
        exit 1
      fi
    done
    echo "OK: manifest guard passed ($FILE)"
    ;;
  *)
    echo "ERROR: unknown mode '$MODE'" >&2
    exit 2
    ;;
esac
