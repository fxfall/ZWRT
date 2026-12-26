# SPDX-License-Identifier: GPL-2.0-only
#
# ZTE ZXHN G100L (China Unicom non-Wi-Fi FTTR master gateway, vid=77):
#  - ZX279133 (dual Cortex-A53), 512 MiB DDR (EL3 patch=9ff70000),
#    0-WOE (no Wi-Fi PCIe endpoints; &pcie0/1, &msi0/1, &woe disabled).
#  - 256 MiB SPI-NAND (HYF2GQ4UTACAE, flashid 01,25,01,25, 128 KiB PEB,
#    2 KiB page, 128 B OOB): 16 MiB raw FIT kernel @ 0x01700000 + 216 MiB
#    shared dynamic UBI @ 0x02700000; first 23 MiB (u-boot/others/parameter
#    tags/wlan/usercfg/preplugin) and top 1 MiB bbt_reserved stay read-only.
#  - 1x 2.5G port (port 57) via ZX279201 companion switch (SSP0 spi-cpha +
#    10GBASE-R UNI57) + 3x 1G ports (ports 1..3) + FTTR downstream UX3326
#    mini-OLT (i2c-1 p0-8/p0-9, 0x60) + dual USB xHCI.
#  - Upstream GN28L97 BoB on SoC I2C0 (p0-6/p0-7), tx-pwrdown gpio2.2.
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
	zte-fttrd \
	luci-app-zte-fttr
  IMAGES :=
  SUPPORTED_DEVICES := zte,g100l-cu zte,zxhn-g100l-cu
endef
TARGET_DEVICES += zte_g100l-cu
