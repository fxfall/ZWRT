# SPDX-License-Identifier: GPL-2.0-only
include $(TOPDIR)/rules.mk
include $(INCLUDE_DIR)/kernel.mk

PKG_NAME:=si32192
PKG_RELEASE:=1
PKG_LICENSE:=GPL-2.0-only

PKG_BUILD_DIR:=$(KERNEL_BUILD_DIR)/$(PKG_NAME)
PKG_BUILD_PARALLEL:=1

include $(INCLUDE_DIR)/package.mk

PKG_VERSION:=

define KernelPackage/si32192
  SUBMENU:=Voice over IP
  TITLE:=Skyworks Si32192 ProSLIC driver
  DEPENDS:=@TARGET_zte_zx279133 +kmod-slic-core +kmod-fxs-core
  FILES:=$(PKG_BUILD_DIR)/si32192.ko
  AUTOLOAD:=
endef

define KernelPackage/si32192/description
 Skyworks Si32192/ProSLIC SLIC driver for the ZTE F7015TV3 over ZX279133 SSP0.
endef

define KernelPackage/si32192/install
	$(INSTALL_DIR) $(1)/etc/modules.d
	echo si32192 > $(1)/etc/modules.d/si32192
endef

define Build/Prepare
	rm -rf $(PKG_BUILD_DIR)
	mkdir -p $(PKG_BUILD_DIR)
	$(CP) ./src/* $(PKG_BUILD_DIR)/
	$(CP) ./Kbuild $(PKG_BUILD_DIR)/
	$(CP) $(realpath ../../include)/*.h $(PKG_BUILD_DIR)/
endef

define Build/Compile
	+$(KERNEL_MAKE) $(PKG_JOBS) M="$(PKG_BUILD_DIR)" modules
endef

$(eval $(call KernelPackage,si32192))
