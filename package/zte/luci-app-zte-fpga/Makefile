# SPDX-License-Identifier: MIT
include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-zte-fpga
PKG_VERSION:=1.0.0
PKG_RELEASE:=2
PKG_LICENSE:=MIT
PKG_BUILD_DIR:=$(BUILD_DIR)/$(PKG_NAME)-$(PKG_VERSION)

include $(INCLUDE_DIR)/package.mk

define Package/luci-app-zte-fpga
  SECTION:=luci
  CATEGORY:=LuCI
  SUBMENU:=3. Applications
  TITLE:=LuCI Support for ZX279132 Artix-7 FPGA Crypto Accelerator
  DEPENDS:=@TARGET_zte_zx279132 +luci-base +zte-fpga-crypto
  PKGARCH:=all
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
endef

define Build/Compile
endef

define Package/luci-app-zte-fpga/install
	$(INSTALL_DIR) $(1)/usr/share/luci/menu.d
	$(INSTALL_DATA) ./root/usr/share/luci/menu.d/luci-app-zte-fpga.json $(1)/usr/share/luci/menu.d/luci-app-zte-fpga.json
	$(INSTALL_DIR) $(1)/usr/share/rpcd/acl.d
	$(INSTALL_DATA) ./root/usr/share/rpcd/acl.d/luci-app-zte-fpga.json $(1)/usr/share/rpcd/acl.d/luci-app-zte-fpga.json
	$(INSTALL_DIR) $(1)/usr/libexec/rpcd
	$(INSTALL_BIN) ./root/usr/libexec/rpcd/luci.zte_fpga $(1)/usr/libexec/rpcd/luci.zte_fpga
	$(INSTALL_DIR) $(1)/www/luci-static/resources/zte-fpga
	$(INSTALL_DATA) ./htdocs/luci-static/resources/zte-fpga/api.js $(1)/www/luci-static/resources/zte-fpga/api.js
	$(INSTALL_DIR) $(1)/www/luci-static/resources/view/zte-fpga
	$(INSTALL_DATA) ./htdocs/luci-static/resources/view/zte-fpga/overview.js $(1)/www/luci-static/resources/view/zte-fpga/overview.js
	$(INSTALL_DATA) ./htdocs/luci-static/resources/view/zte-fpga/peers.js $(1)/www/luci-static/resources/view/zte-fpga/peers.js
	$(INSTALL_DATA) ./htdocs/luci-static/resources/view/zte-fpga/diag.js $(1)/www/luci-static/resources/view/zte-fpga/diag.js
endef

define Package/luci-app-zte-fpga/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] && exit 0
rm -rf /tmp/luci-indexcache* /tmp/luci-modulecache/* 2>/dev/null || true
/etc/init.d/rpcd reload >/dev/null 2>&1 || true
exit 0
endef

$(eval $(call BuildPackage,luci-app-zte-fpga))
