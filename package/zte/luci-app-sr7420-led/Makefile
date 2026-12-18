# SPDX-License-Identifier: GPL-2.0-only
#
# luci-app-sr7420-led - LuCI front end for sr7420-led and sr7420-mlo.
#
# Installed through the v4.0 LuCI feed (fxfall/luci, LuCI 25.12): htdocs/ and
# root/ are copied by feeds/luci/luci.mk, and the menu.d/rpcd acl entries are
# installed from root/usr/share.

include $(TOPDIR)/rules.mk

LUCI_TITLE:=SR7420 LED board, status LED and MLO control
LUCI_DESCRIPTION:=LuCI pages for the ZTE ZXSLC SR7420 (BE7200 MAX): System -> SR7420 LED manages the RGB LED boards, the RED/WHITE front-panel status LEDs, the MCU modes and vendor scenes; Network -> SR7420 MLO hot-switches hostapd-level MLO (2.4G + 5G MLD) without rebooting. All work is done by /usr/sbin/sr7420-led and /usr/sbin/sr7420-mlo through the rpcd objects luci.sr7420-led and luci.sr7420-mlo.
LUCI_DEPENDS:=@TARGET_zte_zx279133 @(TARGET_zte_zx279133_DEVICE_zte_zxslc-sr7420||TARGET_DEVICE_zte_zx279133_DEVICE_zte_zxslc-sr7420) +luci-base +sr7420-led
LUCI_PKGARCH:=all

PKG_NAME:=luci-app-sr7420-led
PKG_VERSION:=1.1.0
PKG_RELEASE:=4
PKG_PO_VERSION:=1.1.0-r4
PKG_FILE_DEPENDS:=$(CURDIR)/htdocs $(CURDIR)/root
PKG_LICENSE:=GPL-2.0-only

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
