# SPDX-License-Identifier: GPL-2.0-only
#
# ZTE ZXHN G100L (China Unicom FTTR Wi-Fi 6 master gateway, vid=77):
#  - Hardware-identical to ZTE ZXHN G7615V2 (verified via read-only stock
#    shell: boardtype=G7615V2, vid=77, ZX279133, 512 MiB DDR, patch=9ff70000).
#  - 256 MiB SPI-NAND (HeYangTek HYF2GQ4UTACAE, 128 KiB PEB, 2 KiB page,
#    128 B OOB): 16 MiB raw FIT kernel @ 0x01700000 + 216 MiB shared dynamic
#    UBI @ 0x02700000; factory/calibration partitions (first 23 MiB) and top
#    1 MiB BBT region stay read-only.
#  - 1x 2.5G port via ZX279201 companion switch (SSP0 spi-cpha + 10GBASE-R
#    UNI57) + 3x 1G ports + FTTR downstream UX3326 mini-OLT + dual USB xHCI.
#  - Upstream GN28L97 BoB on I2C0 (p0-6/p0-7), tx-pwrdown gpio2.2.
#  - MediaTek MT7916 DBDC Wi-Fi 6 (dual PCIe 14c3:790a + 14c3:7906, WOE).
#  - IMAGES is kept empty until cold boot, persistent flash, and rollback are
#    verified on real G100L hardware.

define Device/zte_g100l-cu
  $(Device/zte-xgpon-onu-nand-ubi)
  DEVICE_VENDOR := ZTE
  DEVICE_MODEL := ZXHN G100L
  DEVICE_VARIANT := China Unicom
  DEVICE_DTS := zx279133-zte-g100l-cu
  KERNEL_SIZE := 16384k
  DEVICE_PACKAGES += \
	kmod-zte-zx279201 \
	kmod-mt7915e \
	kmod-mt7916-firmware \
	wpad-openssl \
	zte-wlan-caldata \
	zte-fttrd \
	luci-app-zte-fttr \
	$(ZTE_WIFI_MESH_PACKAGES)
  IMAGES :=
  SUPPORTED_DEVICES := zte,g100l-cu zte,zxhn-g100l-cu
endef
TARGET_DEVICES += zte_g100l-cu
