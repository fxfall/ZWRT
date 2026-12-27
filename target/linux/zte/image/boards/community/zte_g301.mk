# SPDX-License-Identifier: GPL-2.0-only
#
# ZTE ZXHN G301 (ZX279132 quad-core, vid=163, 1 GiB DDR patch=bef80000,
# 256 MiB SPI-NAND W25N02KVZEIR 2K page / 128K erase).
# Probe-only: all flash partitions read-only, initramfs.itb for RAM boot only.

define Device/zte_g301
  $(Device/zte-zx279132-onu-syzygy)
  BOARD_NAME := zte_g301
  DEVICE_MODEL := ZXHN G301
  DEVICE_DTS := zx279132-zte-g301
  DEVICE_PACKAGES += \
	kmod-mt7915e \
	kmod-mt7916-firmware \
	wpad-openssl \
	zte-wlan-caldata
  IMAGES :=
  SUPPORTED_DEVICES := zte,g301 zte,zxhn-g301
endef
TARGET_DEVICES += zte_g301
