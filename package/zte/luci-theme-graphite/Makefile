# SPDX-License-Identifier: Apache-2.0
include $(TOPDIR)/rules.mk

PKG_NAME:=luci-theme-graphite
PKG_VERSION:=1.0.0
PKG_RELEASE:=2
PKG_LICENSE:=Apache-2.0

include $(INCLUDE_DIR)/package.mk

define Package/luci-theme-graphite
  SECTION:=luci
  CATEGORY:=LuCI
  SUBMENU:=4. Themes
  TITLE:=ZWRT Graphite Theme (native C Netlink rpcd plugin)
  DEPENDS:=+luci-base +rpcd +libubox +libubus +libblobmsg-json +libjson-c
endef

define Package/luci-theme-graphite/description
  Dark/Light Graphite LuCI theme with collapsible sidebar, menu search,
  real-time WAN/RAM/CPU/connection telemetry, editable network topology,
  and a native C rpcd plugin using raw AF_NETLINK sockets for neighbors,
  bridge FDB, and conntrack offload accounting.
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
	$(CP) ./src/* $(PKG_BUILD_DIR)/
endef

define Build/Compile
	$(TARGET_CC) $(TARGET_CFLAGS) $(TARGET_CPPFLAGS) -Wall -Wextra -O2 -fPIC -shared \
		-o $(PKG_BUILD_DIR)/zwrt_graphite.so \
		$(PKG_BUILD_DIR)/zwrt-graphite.c \
		$(TARGET_LDFLAGS) -lubox -lubus -lblobmsg_json -ljson-c
endef

define Package/luci-theme-graphite/install
	$(CP) ./root/. $(1)/
	$(INSTALL_DIR) $(1)/usr/lib/rpcd
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/zwrt_graphite.so $(1)/usr/lib/rpcd/zwrt_graphite.so
	chmod 0755 $(1)/etc/uci-defaults/30_luci-theme-graphite
endef

define Package/luci-theme-graphite/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || {
	(. /etc/uci-defaults/30_luci-theme-graphite) && rm -f /etc/uci-defaults/30_luci-theme-graphite
	/etc/init.d/rpcd restart >/dev/null 2>&1 || true
}
exit 0
endef

$(eval $(call BuildPackage,luci-theme-graphite))
