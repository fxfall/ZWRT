# SPDX-License-Identifier: GPL-2.0-only
#
# ZTE ZX279133/ZX279132 WOE-style Zero-sk_buff NNP + BTTL SEC IPsec XFRM
# Direct Hardware Acceleration Provider (`kmod-zte-nnp-ipsec` v1.0.0)

include $(TOPDIR)/rules.mk
include $(INCLUDE_DIR)/kernel.mk

PKG_NAME:=zte-nnp-ipsec
PKG_VERSION:=1.0.0
PKG_RELEASE:=1
PKG_LICENSE:=GPL-2.0-only

include $(INCLUDE_DIR)/package.mk

define KernelPackage/zte-nnp-ipsec
  SUBMENU:=Network Support
  TITLE:=ZTE ZX279133/132 Zero-skb NNP + BTTL SEC IPsec XFRM Direct Fastpath
  DEPENDS:=@TARGET_zte +kmod-nnp
  FILES:=$(PKG_BUILD_DIR)/zte-nnp-ipsec.ko
  AUTOLOAD:=$(call AutoLoad,35,zte-nnp-ipsec)
endef

define KernelPackage/zte-nnp-ipsec/description
  Modular WOE-style zero-sk_buff IPsec XFRM tunnel fastpath engine bridging
  `nnp.ko` pre-mapped IDM RX/TX buffers directly to ZX279133/ZX279132 BTTL SEC
  persistent-SA batch queues in a dedicated kernel thread (`0% sirq`).
endef

include $(INCLUDE_DIR)/kernel-defaults.mk

PKG_FILE_DEPENDS:=$(CURDIR)/src

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
	$(CP) ./src/* $(PKG_BUILD_DIR)/
endef

define Build/Compile
	$(KERNEL_MAKE) M="$(PKG_BUILD_DIR)" \
		ZTE_EXT_INC="$(STAGING_DIR)/usr/include/zte" \
		KBUILD_EXTRA_SYMBOLS="$(PKG_SYMVERS_DIR)/nnp.symvers" \
		modules
endef

$(eval $(call KernelPackage,zte-nnp-ipsec))
