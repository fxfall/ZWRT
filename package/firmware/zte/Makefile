# SPDX-License-Identifier: GPL-2.0-only
#
# OpenWrt packaging recipe for ZWRT NNP Precompiled Runtime Firmware (NNP v3.4.0).
# Note: This Makefile is licensed under GPL-2.0-only; the packaged binary
# firmware files under files/nnp/ are licensed separately under
# LicenseRef-ZWRT-NNP-Firmware (see LICENSE.nnp-firmware).
# Ships the unified dual-chip (`zx279133` & `zx279132`) NNP runtime tree:
#   `/lib/firmware/nnp/<chip>/{nnp.bin,nnp-eth.bin,SHA256SUMS}`

include $(TOPDIR)/rules.mk

PKG_NAME:=nnp-firmware
PKG_VERSION:=3.4.0
PKG_RELEASE:=4
PKG_LICENSE:=LicenseRef-ZWRT-NNP-Firmware
PKG_LICENSE_FILES:=LICENSE.nnp-firmware

include $(INCLUDE_DIR)/package.mk

define Package/nnp-firmware
  SECTION:=firmware
  CATEGORY:=Firmware
  DEPENDS:=@TARGET_zte
  TITLE:=ZTE ZX279133/132 NNP Precompiled Runtime Firmware
endef

define Package/nnp-firmware/description
  Independently developed precompiled NNP runtime microcode binaries for
  kmod-nnp across ZX279133 and ZX279132
  (/lib/firmware/nnp/<chip>/{nnp.bin,nnp-eth.bin,SHA256SUMS}),
  loaded by the GPL-2.0-only kernel driver via request_firmware().
  Redistributed in binary form under LicenseRef-ZWRT-NNP-Firmware
  (see LICENSE.nnp-firmware).
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
	$(CP) ./LICENSE.nnp-firmware $(PKG_BUILD_DIR)/LICENSE.nnp-firmware
endef

define Build/Compile
endef

NNP_DIST_DIR:=$(CURDIR)/files/nnp
PKG_FILE_DEPENDS:=$(NNP_DIST_DIR)

define Package/nnp-firmware/install
	$(INSTALL_DIR) $(1)/lib/firmware/nnp/zx279133 $(1)/lib/firmware/nnp/zx279132
	$(INSTALL_DATA) $(PKG_BUILD_DIR)/LICENSE.nnp-firmware $(1)/lib/firmware/nnp/
	$(INSTALL_DATA) $(NNP_DIST_DIR)/SHA256SUMS $(1)/lib/firmware/nnp/
	$(INSTALL_DATA) $(NNP_DIST_DIR)/zx279133/nnp.bin $(1)/lib/firmware/nnp/zx279133/
	$(INSTALL_DATA) $(NNP_DIST_DIR)/zx279133/nnp-eth.bin $(1)/lib/firmware/nnp/zx279133/
	$(INSTALL_DATA) $(NNP_DIST_DIR)/zx279133/SHA256SUMS $(1)/lib/firmware/nnp/zx279133/
	$(INSTALL_DATA) $(NNP_DIST_DIR)/zx279132/nnp.bin $(1)/lib/firmware/nnp/zx279132/
	$(INSTALL_DATA) $(NNP_DIST_DIR)/zx279132/nnp-eth.bin $(1)/lib/firmware/nnp/zx279132/
	$(INSTALL_DATA) $(NNP_DIST_DIR)/zx279132/SHA256SUMS $(1)/lib/firmware/nnp/zx279132/
endef

$(eval $(call BuildPackage,nnp-firmware))
