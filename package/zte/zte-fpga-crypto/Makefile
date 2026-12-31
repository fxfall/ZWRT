# SPDX-License-Identifier: GPL-2.0-only
include $(TOPDIR)/rules.mk

PKG_NAME:=zte-fpga-crypto
PKG_VERSION:=1.0.0
PKG_RELEASE:=2
PKG_LICENSE:=MIT
PKG_LICENSE_FILES:=LICENSE

include $(INCLUDE_DIR)/package.mk

define Package/zte-fpga-crypto
  SECTION:=zte
  CATEGORY:=ZTE
  TITLE:=ZX279132 Artix-7 XC7A100T Dual-Mode AEAD Crypto Accelerator
  DEPENDS:=@TARGET_zte_zx279132 +kmod-zte-zx279132-fpga +kmod-nnp +ip-full +nftables-json
endef

define Package/zte-fpga-crypto/description
  Dual-mode hardware AEAD accelerator (AES-128-GCM, AES-256-GCM,
  ChaCha20-Poly1305) for ZX279132 boards with an Artix-7 XC7A100T FPGA
  connected over 2500BASE-X XMAC0 (fpga0): Mode A 4-VLAN NPU hardware
  tunnel offload and Mode B batched AEAD coprocessor for Mihomo/sing-box.
endef

define Package/zte-fpga-crypto/conffiles
/etc/config/zte_fpga
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
	$(CP) ./src/* $(PKG_BUILD_DIR)/
endef

define Build/Compile
	$(TARGET_CC) $(TARGET_CFLAGS) $(TARGET_CPPFLAGS) $(TARGET_LDFLAGS) \
		-std=gnu11 -Wall -Wextra -Werror -O2 \
		-o $(PKG_BUILD_DIR)/fpgactl $(PKG_BUILD_DIR)/fpgactl.c
	$(TARGET_CC) $(TARGET_CFLAGS) $(TARGET_CPPFLAGS) $(TARGET_LDFLAGS) \
		-std=gnu11 -Wall -Wextra -Werror -O2 \
		-o $(PKG_BUILD_DIR)/fpga-load $(PKG_BUILD_DIR)/fpga-load.c
endef

define Package/zte-fpga-crypto/install
	$(INSTALL_DIR) $(1)/lib/firmware/zte
	$(INSTALL_DATA) ./files/g7615_m4_dual.bin $(1)/lib/firmware/zte/g7615_m4_dual.bin
	$(INSTALL_DIR) $(1)/usr/sbin
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/fpgactl $(1)/usr/sbin/fpgactl
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/fpga-load $(1)/usr/sbin/fpga-load
	$(INSTALL_DIR) $(1)/usr/libexec/zte-fpga-crypto
	$(INSTALL_BIN) ./files/modea-npu-setup.sh $(1)/usr/libexec/zte-fpga-crypto/modea-npu-setup.sh
	$(INSTALL_DIR) $(1)/etc/config
	$(INSTALL_CONF) ./files/zte_fpga.config $(1)/etc/config/zte_fpga
	$(INSTALL_DIR) $(1)/etc/init.d
	$(INSTALL_BIN) ./files/zte-fpga-crypto.init $(1)/etc/init.d/zte-fpga-crypto
endef

$(eval $(call BuildPackage,zte-fpga-crypto))
