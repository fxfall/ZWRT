# SPDX-License-Identifier: GPL-2.0-only
include $(TOPDIR)/rules.mk
include $(INCLUDE_DIR)/kernel.mk

PKG_NAME:=zx279133-fxs
PKG_RELEASE:=1
PKG_LICENSE:=GPL-2.0-only

PKG_BUILD_DIR:=$(KERNEL_BUILD_DIR)/$(PKG_NAME)
PKG_BUILD_PARALLEL:=1

include $(INCLUDE_DIR)/package.mk

PKG_VERSION:=

define KernelPackage/zx279133-fxs
  SUBMENU:=Voice over IP
  TITLE:=ZTE ZX279133 FXS line provider for fxs-core
  DEPENDS:=@TARGET_zte_zx279133 +kmod-fxs-core +kmod-slic-core +kmod-zx-tdm
  FILES:=$(PKG_BUILD_DIR)/zx279133-fxs.ko
  AUTOLOAD:=
endef

define KernelPackage/zx279133-fxs/description
 ZTE ZX279133 FXS line provider bridging fxs-core and the TDM PCM engine.
endef

define KernelPackage/zx279133-fxs/install
	$(INSTALL_DIR) $(1)/etc/modules.d
	echo zx279133-fxs > $(1)/etc/modules.d/zx279133-fxs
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

$(eval $(call KernelPackage,zx279133-fxs))
