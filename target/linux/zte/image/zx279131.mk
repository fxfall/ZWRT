# SPDX-License-Identifier: GPL-2.0-only
#
# ZTE ZXHN F4610U (ZX279131, 256 MiB SPI-NAND, 10G-EPON/GPON)
# Stock layout: bootrom/u-boot/kernel1 read-only, BootWeb in middleware,
# 0x03680000..0x10000000 merged into one 201.5 MiB UBI (kernel + rootfs).

define Build/fit-zx
	$(call Build/fit-its,$(1))
	sed -i -E 's/(load|entry) = <(0x[0-9a-fA-F]+)>;/\1 = <0x0 \2>;/g' $@.its
	$(call Build/fit-image,$(1))
endef

define Device/FitImageZX
  KERNEL_SUFFIX := -uImage.itb
  KERNEL = kernel-bin | gzip | fit-zx gzip $$(KDIR)/image-$$(DEVICE_DTS).dtb
  KERNEL_INITRAMFS = kernel-bin | gzip | fit-zx gzip $$(KDIR)/image-$$(DEVICE_DTS).dtb
  KERNEL_NAME := Image
endef

define Device/zte_f4610u
  $(call Device/FitImageZX)
  DEVICE_VENDOR := ZTE
  DEVICE_MODEL := ZXHN F4610U
  DEVICE_DTS := zx279131-zte-f4610u
  SOC := zx279131
  BLOCKSIZE := 128k
  PAGESIZE := 2048
  KERNEL_IN_UBI := 1
  IMAGES := sysupgrade.bin factory-ubi.bin
  IMAGE/sysupgrade.bin := sysupgrade-tar | append-metadata
  IMAGE/factory-ubi.bin := append-ubi
  DEVICE_PACKAGES += \
	kmod-gpio-button-hotplug \
	kmod-nft-bridge kmod-nf-conntrack-bridge \
	kmod-zx279131-xpon \
	dnsmasq-full ip-full i2c-tools mdio-tools \
	firewall4 nftables-json \
	luci-base luci-mod-admin-full luci-app-firewall \
	luci-theme-bootstrap luci-theme-design \
	luci-i18n-base-zh-cn luci-i18n-firewall-zh-cn \
	luci-proto-ppp luci-proto-ipv6 \
	ppp ppp-mod-pppoe odhcp6c odhcpd-ipv6only \
	dropbear uhttpd uhttpd-mod-ubus \
	mtd ubi-utils nand-utils \
	block-mount usbutils \
	kmod-usb3 kmod-usb-dwc3 kmod-usb-dwc2 kmod-usb-ledtrig-usbport \
	kmod-usb-storage kmod-usb-storage-uas \
	kmod-fs-ext4 kmod-fs-vfat kmod-fs-exfat ntfs-3g \
	kmod-mt7915e kmod-mt7916-firmware wpad-basic-mbedtls \
	luci-app-passwall luci-i18n-passwall-zh-cn \
	luci-app-zte-iptv zte-iptv-msd zte-iptv-omcproxy
  SUPPORTED_DEVICES += zte,f4610u zte,f7610u
endef
TARGET_DEVICES += zte_f4610u
