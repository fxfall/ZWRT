# SPDX-License-Identifier: GPL-2.0-only
include $(TOPDIR)/rules.mk
include $(INCLUDE_DIR)/kernel.mk

PKG_NAME:=zx-tdm
PKG_RELEASE:=1
PKG_LICENSE:=GPL-2.0-only

PKG_BUILD_DIR:=$(KERNEL_BUILD_DIR)/$(PKG_NAME)
PKG_BUILD_PARALLEL:=1

include $(INCLUDE_DIR)/package.mk

PKG_VERSION:=

define KernelPackage/zx-tdm
  SUBMENU:=Voice over IP
  TITLE:=ZTE ZX279133 TDM/PCM controller
  DEPENDS:=@TARGET_zte_zx279133
  FILES:=$(PKG_BUILD_DIR)/zx-tdm.ko
  AUTOLOAD:=
endef

define KernelPackage/zx-tdm/description
 ZTE ZX279133 TDM0 controller driver used by the F7015TV3 POTS SLIC.
endef

define KernelPackage/zx-tdm/install
	$(INSTALL_DIR) $(1)/etc/modules.d
	echo zx-tdm > $(1)/etc/modules.d/zx-tdm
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

$(eval $(call KernelPackage,zx-tdm))
