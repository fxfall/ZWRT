# SPDX-License-Identifier: GPL-2.0-only
include $(TOPDIR)/rules.mk

LUCI_TITLE:=ZTE Network Setup Wizard
LUCI_DESCRIPTION:=ONU LAN, routed WAN and wired AP setup with protected LuCI apply
LUCI_DEPENDS:=+luci-base +luci-mod-network +firewall4 +dnsmasq +odhcpd-ipv6only +odhcp6c +ppp +ppp-mod-pppoe +jshn
LUCI_PKGARCH:=all

PKG_NAME:=luci-app-zte-network-wizard
PKG_VERSION:=1.4.4
PKG_RELEASE:=1
PKG_LICENSE:=GPL-2.0-only

define Package/luci-app-zte-network-wizard/postinst
#!/bin/sh
[ "$${IPKG_NO_SCRIPT:-}" = 1 ] && exit 0
[ -n "$${IPKG_INSTROOT:-}" ] && exit 0
rm -f /tmp/luci-indexcache.*
rm -rf /tmp/luci-modulecache/
/etc/init.d/zte-network-wizard enable 2>/dev/null || true
/etc/init.d/zte-network-wizard start 2>/dev/null || true
rm -f /etc/uci-defaults/90-zte-network-wizard
/etc/init.d/rpcd reload 2>/dev/null || true
exit 0
endef

define Package/luci-app-zte-network-wizard/prerm
#!/bin/sh
[ -n "$${IPKG_INSTROOT:-}" ] && exit 0
[ "$${PKG_UPGRADE:-}" = 1 ] && exit 0
[ "$${1:-}" = upgrade ] && exit 0
/etc/init.d/zte-network-wizard stop 2>/dev/null || true
/etc/init.d/zte-network-wizard disable 2>/dev/null || true
exit 0
endef

define Package/luci-app-zte-network-wizard/postrm
#!/bin/sh
[ -n "$${IPKG_INSTROOT:-}" ] && exit 0
[ "$${PKG_UPGRADE:-}" = 1 ] && exit 0
[ "$${1:-}" = upgrade ] && exit 0
rm -f /tmp/luci-indexcache.*
rm -rf /tmp/luci-modulecache/
/etc/init.d/rpcd reload 2>/dev/null || true
exit 0
endef

define Build/Prepare/luci-app-zte-network-wizard
	find $(PKG_BUILD_DIR)/htdocs $(PKG_BUILD_DIR)/root -type d -exec chmod 0755 {} +
	find $(PKG_BUILD_DIR)/htdocs $(PKG_BUILD_DIR)/root -type f -exec chmod 0644 {} +
	find $(PKG_BUILD_DIR)/root/etc/init.d $(PKG_BUILD_DIR)/root/etc/uci-defaults $(PKG_BUILD_DIR)/root/usr/libexec -type f -exec chmod 0755 {} +
endef

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
