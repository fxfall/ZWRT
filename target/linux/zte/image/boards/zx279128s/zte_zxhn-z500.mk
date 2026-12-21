# SPDX-License-Identifier: GPL-2.0-only
#
# ZTE ZXHN Z500 (China Telecom / ZTE 3-port GPON gateway, HW V11):
#  - ZX279128S (dual ARMv7 Cortex-A9), 128 MiB DDR3, 128 MiB SPI-NAND (C9A1)
#  - on-die PPE NPU + 3-port GE switch, all three ports use the integrated
#    GE PHYs (WAN @MDIO addr 0xa, LAN1 @0xb, LAN2 @0xd) — no external PHY,
#    no DSA tagging, no second MAC.
#  - MT7613BE (5 GHz) on PCIe0, MT7603E (2.4 GHz) on PCIe1, no physical USB.
# - boot flow: stock SPL/U-Boot chain-loads kernel2 (mtd8) + openwrt squashfs
#   (mtd9) + UBI rootfs_data (mtd10); kernel1 (mtd6) and the tail bootloader
#   slots are left untouched as recovery anchors.
# - RAM bring-up image is a legacy uImage carrying an appended DTB and a
#   built-in initramfs (CONFIG_ARM_APPENDED_DTB=y), loaded over U-Boot TFTP.
# - Persistent NAND install and sysupgrade are documented in
#   docs/ttl-flash-zxhn-z500.md.  The single sysupgrade file carries the full
#   mtd8 kernel2 payload, the mtd9 openwrt squashfs and the matching mtd13
#   vendor_header; platform_do_upgrade writes only those three MTD partitions
#   and leaves Bootloader/kernel1/slot_b/slot_c (and the rootfs_data overlay)
#   untouched.

# --- RAM bring-up loader ---------------------------------------------------
# zxboot keeps its ethernet DMA buffers at 0x41000000 (packet buffers) and
# 0x41800000 (free-buffer list) while it boots the kernel it just TFTP'd. A
# kernel unpacked at 0x40008000 lands on top of them; the first frame that
# arrives during early boot then makes the buffer manager interpret kernel
# bytes as buffer numbers, which wedges RX/TX.
#
# Empirically, stock U-Boot only bootm's the legacy uImage loaded at
# 0x44000000 when ih_load/ih_ep are 0x42800040 (0x42800000 + 64-byte uImage
# header); with 0x42800000 bootm enters the header instead of the payload.
RAMBOOT_ADDR := 0x42800040

define Build/uImage-ramboot-zx128
	$(if $(UIMAGE_TIME),SOURCE_DATE_EPOCH="$(UIMAGE_TIME)") \
	mkimage -A $(LINUX_KARCH) -O linux -T kernel -C none \
		-a $(RAMBOOT_ADDR) -e $(RAMBOOT_ADDR) \
		-n '$(call toupper,$(LINUX_KARCH)) $(VERSION_DIST) Linux-$(LINUX_VERSION)' \
		-d $@ $@.new
	mv $@.new $@
endef

define Device/zte_zxhn-z500
  DEVICE_VENDOR := ZTE
  DEVICE_MODEL := ZXHN Z500
  DEVICE_DTS := zx279128s-zte-zxhn-z500
  SUPPORTED_DEVICES := zte,zxhn-z500 zte,z500
  KERNEL_NAME := zImage
  KERNEL_LOADADDR := 0x40008000
  KERNEL_ENTRY := 0x40008000
  # Kernel used in the kernel2/openwrt persistent layout; the mkfw script
  # wraps this uImage in the 32-byte ZTE slot marker and builds kernel2.
  KERNEL = kernel-bin | append-dtb | uImage none
  # RAM boot image loaded through stock U-Boot TFTP + bootm.
  KERNEL_INITRAMFS = kernel-bin | append-dtb | uImage-ramboot-zx128
  KERNEL_INITRAMFS_SUFFIX := .uImage
  DEVICE_PACKAGES := \
	kmod-mt7603 \
	kmod-mt7615e \
	kmod-mt7615-firmware \
	wpad-basic-mbedtls \
	nand-utils
  IMAGES := sysupgrade.bin
  IMAGE/sysupgrade.bin := zx279128s-sysupgrade | append-metadata
endef
TARGET_DEVICES += zte_zxhn-z500
