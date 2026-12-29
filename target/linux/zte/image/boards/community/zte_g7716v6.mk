# SPDX-License-Identifier: GPL-2.0-only
#
# ZTE ZXHN G7716V6 (ZX279133 + ZX279201 companion switch + QCN9224 Wi-Fi 7)
#
# Ported from the stock G7716V6 FDT (g7716v6.dtb).  Board facts, evidence
# markers and open items are documented at the top of
# target/linux/zte/files/arch/arm64/boot/dts/zte/zx279133-zte-g7716v6.dts.
#
# - ZX279133 (dual Cortex-A53), 1 GiB DDR @0x80000000, EL3 secmon carveout
#   at 0xbff70000 (OEM patch@bff70000, 0x90000) -> BOARD_DRAM_TOP 0xc0000000
#   on the U-Boot side.
# - 256 MiB SPI-NAND (2048 B page, 128 KiB eraseblock).  Stock layout is
#   14 MTD from the stock U-Boot mtdparts: whole flash 256M, then 23 MiB
#   factory/calibration partitions kept read-only (u-boot 3M / others 2M /
#   parameter tags 2M / wlan 2M / usercfg 8M / middle 6M), then kernel1
#   48 MiB @0x1700000 (rootfs1 alias) + kernel2 48 MiB @0x4700000 (UBI,
#   rootfs2 alias) + osgi1 36 MiB @0x7700000 + osgi2 36 MiB @0x9b00000 +
#   plugin_data 65 MiB @0xbf00000 = 233 MiB.
#   ZWRT reclaims 0x01700000..0x10000000 (kernel1 + kernel2 + osgi1 +
#   osgi2 + plugin_data) into 16 MiB bare-FIT kernel @0x01700000 + 217 MiB
#   shared dynamic UBI @0x02700000, identical to the final layout of
#   G7715V5 / G7615AV5 (so zwrt-uboot's fence/bootmeta and the generic
#   nand-ubi sysupgrade flow apply unchanged).
# - 2.5G LAN1: ZX279201 companion switch (SSP0, 10GBASE-R UNI57 with 0x0703
#   companion tagging) + ZX279051 2.5G PHY @ MDIO1 addr 1 (C45 fallback
#   auto-detect; RTL8226B/RTL8221B BOMs bind through the same compatible),
#   PHY reset gpio1.0 (global 16), ZX279201 reset gpio2.3.
# - 3x 1G: internal ZX279051 GE PHYs 0xb/0xc/0xd on MDIO0 -> SMAC1..3;
#   panel mapping lan4=0xb, lan3=0xc, lan2=0xd (same as G7715V5).
# - Upstream PON: GN28L97 BOSA @0x51 on the p0-6/p0-7 management bus
#   (OEM: hardware I2C0; ZWRT: inherited bit-banged &pon_i2c, alias i2c0,
#   &i2c0 left disabled), TX power-down gpio2.2, BoB/APD enable gpio2.4,
#   reset on ZX279201 GPIO6.
# - Wi-Fi 7: QCN9224 (pci17cb,1109) on PCIe0 gen3, 32B WOE descriptors,
#   power/reset GPIOs gpio3.6 / gpio1.8 / gpio2.5.
# - Dual xHCI USB (&usb2 + &usb3), 15 GPIO LEDs, 3 keys (reset/wps/led).
#
# VERIFIED ON HARDWARE (2026-12-29): zwrt-uboot 2026.10 installed into
# mtd0, initramfs.itb RAM-booted from the U-Boot Failsafe WebUI, then
# `sysupgrade -n/-v` persisted the squashfs image and cold-rebooted into
# ZWRT 25.12.  PON O5 + PPPoE WAN, 2.5G LAN1 + 3x 1G, Wi-Fi 7 QCN9224
# (2.4G/5G AP, 5G 160 MHz), downstream FTTR fttr0, dual USB, LEDs/keys and
# `zwrt-ppu-selftest --all` (9 PASS / 0 FAIL / 1 SKIP) all pass.
# Remaining follow-up items: UX3326 BoB register readback / DDM warnings on
# FTTR, and ath12k WOE offload now defaults off (see patch 320).
# `IMAGES :=` stays commented out because flash persistence is proven.

define Device/zte_g7716v6
  $(Device/zte-xgpon-onu-nand-ubi)
  DEVICE_VENDOR := ZTE
  DEVICE_MODEL := ZXHN G7716V6
  DEVICE_DTS := zx279133-zte-g7716v6
  DEVICE_DTS_CONFIG := config-1
  KERNEL_SIZE := 16384k
  DEVICE_PACKAGES += kmod-zte-zx279201 \
	kmod-ath12k ath12k-firmware-qcn9274 wpad-openssl \
	zte-fttrd luci-app-zte-fttr \
	$(ZTE_WIFI_MESH_PACKAGES)
  # Flash persistence validated on hardware, so sysupgrade.bin is built.
  # sysupgrade board_name whitelist: keep SoC-wide strings (zte,zx279133 /
  # zte,133) out so other ZX279133 boards can never flash this image.
  SUPPORTED_DEVICES := zte,g7716v6 zte,zxhn-g7716v6
endef
TARGET_DEVICES += zte_g7716v6
