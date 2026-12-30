# SPDX-License-Identifier: GPL-2.0-only
#
# ZTE G100L-17N5 (ZX279133, vid=3, 1 GiB DDR, 256 MiB SPI-NAND HYF2GQ4UTACAE):
#  - 1x 2.5G port (port 57) via ZX279201 companion switch (SSP0 spi-cpha +
#    10GBASE-R UNI57, ZTE ZX279051 PHY at MDIO0 addr 0x1) + 3x 1G ports
#    (ports 1..3) + FTTR downstream UX3326S mini-OLT (i2c-1 p0-8/p0-9, 0x60)
#    + dual USB xHCI.
#  - Upstream GN28L95 BoB on hardware I2C0 (p0-6/p0-7), tx-pwrdown gpio2.2.
#  - MediaTek MT7993-BE3600-7976C Wi-Fi 7 (PCIe 14c3:7993 on pcie0 x2 +
#    64 MiB WOE, /wlan/caldata header 0x7993) via kmod-mt7996e.
#  - IMAGES is kept empty until U-Boot env, cold boot, persistent flash, and
#    rollback are verified on real G100L-17N5 hardware.

define Device/zte_g100l-17n5
  $(Device/zte-xgpon-onu-nand-ubi)
  DEVICE_VENDOR := ZTE
  DEVICE_MODEL := G100L-17N5
  DEVICE_DTS := zx279133-zte-g100l-17n5
  KERNEL_SIZE := 15360k
  DEVICE_PACKAGES += \
	kmod-zte-zx279201 \
	kmod-mt7996e \
	kmod-mt7990-firmware \
	zte-wlan-caldata \
	wpad-openssl \
	iw \
	iwinfo \
	zte-fttrd \
	luci-app-zte-fttr \
	$(ZTE_WIFI_MESH_PACKAGES)
  IMAGES :=
  SUPPORTED_DEVICES := zte,g100l-17n5
endef
TARGET_DEVICES += zte_g100l-17n5
