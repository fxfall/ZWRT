include $(TOPDIR)/rules.mk

LUCI_TITLE:=ZTE ZX279133 NPU Offload Status
LUCI_DESCRIPTION:=Lightweight read-only LuCI status page and Overview widget for ZTE ZX279133 NPU flowtable offload, Wi-Fi WOE 0-CPU offload, HW BA Reorder, and TM drop counters
LUCI_DEPENDS:=@TARGET_zte_zx279133 +luci-base +rpcd-mod-ucode
PKG_VERSION:=1.0.0
PKG_RELEASE:=1
PKG_LICENSE:=GPL-2.0-only

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
