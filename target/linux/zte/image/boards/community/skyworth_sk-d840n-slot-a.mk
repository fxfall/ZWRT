# SPDX-License-Identifier: GPL-2.0-only
#
# Skyworth SK-D840N, "slot A" layout (dual-boot friendly).
#
# The vendor-format FIT kernel (0x99999999 header, rootfs_size=0) goes into the
# OEM A slot, kernel0 @0x00200000 (32 MiB), and `others` keeps BootImageNum=0,
# so stock zxboot boots our kernel with no boot-slot flip at all. The OEM
# firmware in kernel1 @0x02200000 (B slot) is left untouched as a factory
# fallback and is reached by writing BootImageNum=0x00000001; when the A slot
# fails zxboot's own image check it switches to B by itself.
#
# DEVICE_DTS_CONFIG must be `conf@133`: the D840N U-Boot 2.0.0 zxboot only
# carries the literal configuration names #conf@131/#conf@132/#conf@133/
# #conf@133E (unlike the SG350H, whose zxboot formats #conf@%08x from the soft
# VID in `others`) and calls `bootm <addr>#conf@133`.
#
# The shared UBI is just usercfg..plugin_data (176 MiB @0x04c00000) because
# kernel1 must stay reserved for the factory image. See
# docs/ttl-flash-sk-d840n.md.

define Device/skyworth_sk-d840n-slot-a
  $(Device/zte-xgpon-onu-zxboot-ubi)
  DEVICE_VENDOR := Skyworth
  DEVICE_MODEL := SK-D840N SlotA
  DEVICE_DTS := zx279133-skyworth-d840n-slot-a
  DEVICE_DTS_CONFIG := conf@133
  KERNEL_SIZE := 32256k
  SUPPORTED_DEVICES += skyworth,sk-d840n
endef
TARGET_DEVICES += skyworth_sk-d840n-slot-a
