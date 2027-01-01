# SPDX-License-Identifier: GPL-2.0-only
#
# Skyworth SK-D840N, U-Boot 2021.01-svn370971 "slot A" layout.
#
# This batch has a 14-partition 256 MiB SPI-NAND layout (plus `whole`):
#   boot(2M), kernel0(32M), kernel1(32M), others(6M), parameter tags(4M),
#   usercfg(8M), middleware(4M), wlan(4M), phoneapp0(2M), phoneapp1(2M),
#   osgi0(30M), osgi1(30M), plugin_data(96M), awifi(4M).
#
# The vendor-format FIT kernel (0x99999999 header) goes into the OEM A slot,
# kernel0 @0x00200000 (32 MiB). `others` keeps BootImageNum=0, so stock zxboot
# boots it without any env change. The factory image in kernel1 @0x02200000
# (B slot) is left read-only as a fallback.
#
# DEVICE_DTS_CONFIG must be `conf@133`: this zxboot carries the literal
# configuration names #conf@131/#conf@132/#conf@133/#conf@133E and calls
# `bootm <addr>#conf@133`.
#
# The shared UBI is only phoneapp0..plugin_data (160 MiB @0x05c00000).
# usercfg/middleware/wlan and awifi remain read-only: usercfg and wlan contain
# per-unit optical calibration that must not be erased.
#
# The D840N optical front-end is XG-PON / 10G-EPON (asym) and does not support
# GPON. In bridge mode br-pon-* stays on the Linux software bridge and is not
# accelerated by the NNP L2 FDB. This image does not change that.
#
# See docs/flashing/ttl-flash-sk-d840n-slot-a.md.

define Device/skyworth_sk-d840n-slot-a
  $(Device/zte-xgpon-onu-zxboot-ubi)
  DEVICE_VENDOR := Skyworth
  DEVICE_MODEL := SK-D840N SlotA
  DEVICE_DTS := zx279133-skyworth-sk-d840n-slot-a
  DEVICE_DTS_CONFIG := conf@133
  KERNEL_SIZE := 32256k
  SUPPORTED_DEVICES += skyworth,sk-d840n
endef
TARGET_DEVICES += skyworth_sk-d840n-slot-a
