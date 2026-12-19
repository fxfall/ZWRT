# SPDX-License-Identifier: GPL-2.0-only
#
# CMDC HX5-FM1Pro (vid=155, Wi-Fi enabled for field debugging, Mesh removed):
#  - ZX279132 (4x Cortex-A53), 512 MiB DDR3, 256 MiB SkyHigh SPI-NAND
#  - Syzygy M6.17-OPEN dual-UBI layout (conf@132SG inherited from
#    Device/zte-zx279132-onu-syzygy)
#  - Includes Wi-Fi packages (MT7916AN/MT7976CN); omits Mesh packages; keeps
#    zte,hx5-fm1pro OUT of SUPPORTED_DEVICES to prevent accidental stock-UBI
#    sysupgrade.

define Device/cmdc_hx5-fm1pro
  $(Device/zte-zx279132-onu-syzygy)
  DEVICE_VENDOR := CMDC
  DEVICE_MODEL := HX5-FM1Pro
  DEVICE_DTS := zx279132-cmdc-hx5-fm1pro
  DEVICE_PACKAGES += \
	kmod-mt7915e \
	kmod-mt7916-firmware \
	wpad-openssl \
	zte-wlan-caldata
  SUPPORTED_DEVICES += cmdc,hx5-fm1pro zte,g7615
endef
TARGET_DEVICES += cmdc_hx5-fm1pro
