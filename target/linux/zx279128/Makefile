# SPDX-License-Identifier: GPL-2.0-only

include $(TOPDIR)/rules.mk

BOARD:=zx279128
BOARDNAME:=ZTE ZX279128
SUBTARGETS:=generic
FEATURES:=dt gpio ramdisk cpiogz squashfs nand pci pcie
KERNEL_PATCHVER:=7.3

DEVICE_TYPE:=basic

SCAN_DEPS = image/boards/*.mk

define Target/Description
	Build images for the ZTE / Sanechips ZX279128 SoC family
	(ARMv7 dual Cortex-A9 gateways with on-SoC PPE engine and GE PHYs).
endef

include $(INCLUDE_DIR)/target.mk

ifneq ($(DUMP),1)
  ifneq ($(call qstrip,$(CONFIG_EXTERNAL_KERNEL_TREE))$(call qstrip,$(CONFIG_KERNEL_GIT_CLONE_URI)),)
    $(error The zx279128 target uses its Linux 7.3 patch series. Clear CONFIG_EXTERNAL_KERNEL_TREE and CONFIG_KERNEL_GIT_CLONE_URI)
  endif
endif

# Z500's stock U-Boot hardcodes root=/dev/mtdblock8 rootfstype=jffs2.
# Build its legacy boot shim into a dedicated persistent image.
ZX279128_BOOT_INITRAMFS_DIR := $(KERNEL_BUILD_DIR)/zx279128-boot-initramfs

define Kernel/CompileImage/Z500
	rm -rf $(ZX279128_BOOT_INITRAMFS_DIR)
	mkdir -p $(ZX279128_BOOT_INITRAMFS_DIR)/dev \
		$(ZX279128_BOOT_INITRAMFS_DIR)/proc \
		$(ZX279128_BOOT_INITRAMFS_DIR)/sys \
		$(ZX279128_BOOT_INITRAMFS_DIR)/rom \
		$(ZX279128_BOOT_INITRAMFS_DIR)/ovl \
		$(ZX279128_BOOT_INITRAMFS_DIR)/newroot
	$(TARGET_CC) $(TARGET_CFLAGS) -Os -static -Wall -Wextra -Werror \
		-o $(ZX279128_BOOT_INITRAMFS_DIR)/init \
		$(CURDIR)/initramfs/init.c
	$(TARGET_CROSS)strip $(ZX279128_BOOT_INITRAMFS_DIR)/init
	+set -e; \
		trap 'cp $(LINUX_DIR)/.config.set $(LINUX_DIR)/.config' EXIT; \
		{ \
			grep -v INITRAMFS $(LINUX_DIR)/.config.set; \
			echo 'CONFIG_INITRAMFS_SOURCE="$(ZX279128_BOOT_INITRAMFS_DIR)"'; \
			echo 'CONFIG_INITRAMFS_ROOT_UID=0'; \
			echo 'CONFIG_INITRAMFS_ROOT_GID=0'; \
			echo 'CONFIG_INITRAMFS_COMPRESSION_GZIP=y'; \
			echo '# CONFIG_INITRAMFS_FORCE is not set'; \
			echo '# CONFIG_INITRAMFS_PRESERVE_MTIME is not set'; \
		} > $(LINUX_DIR)/.config; \
		$(KERNEL_MAKE) $(KERNEL_MAKEOPTS_IMAGE) zImage; \
		$(CP) $(LINUX_DIR)/arch/arm/boot/zImage $(KERNEL_BUILD_DIR)/zImage-z500
endef

# Start from the persistent config even after an install that produced a RAM image.
# Build the Z500 variant first so its temporary Kconfig never reaches the shared images.
define Kernel/CompileImage
	rm -f $(KERNEL_BUILD_DIR)/zImage-z500
	$(if $(CONFIG_TARGET_$(if $(CONFIG_TARGET_MULTI_PROFILE),DEVICE_)zx279128_generic_DEVICE_zte_zxhn-z500),$(call Kernel/CompileImage/Z500),cp $(LINUX_DIR)/.config.set $(LINUX_DIR)/.config)
	$(call Kernel/CompileImage/Default)
	$(call Kernel/CompileImage/Initramfs)
endef

$(eval $(call BuildTarget))
