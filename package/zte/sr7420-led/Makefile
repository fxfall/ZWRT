# SPDX-License-Identifier: GPL-2.0-only
#
# sr7420-led - scene/effect manager for the SR7420 RGB LED boards (PY32F030
# MCU on i2c0 0x38) plus the front-panel RED/WHITE status LEDs, and the
# sr7420-mlo hostapd-level MLO switch.
#
# This package deliberately does not depend on LuCI: the CLI, the procd
# service, the hotplug hook and the MLO switch work on a console/SSH-only
# image.
# luci-app-sr7420-led adds the web UI on top of the rpcd plugins installed
# here.

include $(TOPDIR)/rules.mk

PKG_NAME:=sr7420-led
PKG_RELEASE:=3
PKG_FILE_DEPENDS:=$(CURDIR)/files
PKG_LICENSE:=GPL-2.0-only

include $(INCLUDE_DIR)/package.mk

define Package/sr7420-led
  SECTION:=utils
  CATEGORY:=Utilities
  TITLE:=SR7420 RGB LED board, status LED and MLO control
  DEPENDS:=+uci +jsonfilter +wifi-scripts @TARGET_zte_zx279133 @(TARGET_zte_zx279133_DEVICE_zte_zxslc-sr7420||TARGET_DEVICE_zte_zx279133_DEVICE_zte_zxslc-sr7420)
  PKGARCH:=all
endef

define Package/sr7420-led/description
  Drive the three RGB LED boards of the ZTE ZXSLC SR7420 (BE7200 MAX).
  The boards are wired to a Puya PY32F030 MCU on i2c0 address 0x38 which
  understands 8-byte frames (mode, RGB, brightness, speed).  The kernel
  driver only exposes LedMode=0 (solid) through the LED class device, so
  this package writes the raw "frame" attribute to get the full set of
  MCU effects (breathe/blink/strobe/flow/colour gradient/...), keeps the
  scene configuration in /etc/config/sr7420-led and drives the scenes
  from boot, WAN hotplug and an optional night window.

  It also installs the hostapd-level MLO switch "sr7420-mlo", which
  toggles option mlo on the radio0/radio1 AP wifi-iface sections and
  applies the change with "wifi reload" (no reboot), plus the rpcd
  backends luci.sr7420-led and luci.sr7420-mlo used by
  luci-app-sr7420-led.
endef

define Package/sr7420-led/conffiles
/etc/config/sr7420-led
endef

define Build/Prepare
endef

define Build/Compile
endef

define Package/sr7420-led/install
	$(INSTALL_DIR) $(1)/etc/config $(1)/etc/init.d $(1)/etc/hotplug.d/iface
	$(INSTALL_DIR) $(1)/etc/uci-defaults $(1)/usr/sbin $(1)/usr/libexec/rpcd
	$(INSTALL_CONF) ./files/sr7420-led.config $(1)/etc/config/sr7420-led
	$(INSTALL_BIN) ./files/sr7420-led.init $(1)/etc/init.d/sr7420-led
	$(INSTALL_BIN) ./files/91-sr7420-led $(1)/etc/hotplug.d/iface/91-sr7420-led
	$(INSTALL_BIN) ./files/99-sr7420-led $(1)/etc/uci-defaults/99-sr7420-led
	$(INSTALL_BIN) ./files/sr7420-led $(1)/usr/sbin/sr7420-led
	$(INSTALL_BIN) ./files/sr7420-mlo $(1)/usr/sbin/sr7420-mlo
	$(INSTALL_BIN) ./files/luci.sr7420-led $(1)/usr/libexec/rpcd/luci.sr7420-led
	$(INSTALL_BIN) ./files/luci.sr7420-mlo $(1)/usr/libexec/rpcd/luci.sr7420-mlo
endef

define Package/sr7420-led/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || {
	/etc/init.d/sr7420-led enable 2>/dev/null
	/etc/init.d/rpcd reload 2>/dev/null
}
exit 0
endef

$(eval $(call BuildPackage,sr7420-led))
