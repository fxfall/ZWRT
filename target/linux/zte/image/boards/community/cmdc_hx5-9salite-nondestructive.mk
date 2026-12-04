# SPDX-License-Identifier: GPL-2.0-only
#
# CMDC HX5-9saLite, non-destructive layout variant.
#
# Same hardware as cmdc_hx5-9salite, but the flash map keeps the OEM dual-image
# scheme: ZWRT is installed into the two empty standby slots only
#   - kernel1 @ 0x02200000 (32 MiB, zxboot 0x99999999 container, FIT at +0x1e0)
#   - osgi1   @ 0x08d00000 (45 MiB, dynamic UBI: ubi0:rootfs + ubi0:rootfs_data)
# and the running OEM system (kernel0/osgi0), usercfg, wlan calibration,
# parameter tags and plugin_data stay read-only.  Slot selection goes through
# the OEM "others" BootImageNum, so the stock system is always a boot target.
#
# The compatible string is deliberately distinct from the destructive
# `cmdc,hx5-9salite` ubi-concat profile so the two images can never be
# cross-flashed (that would leave the kernel looking for a UBI at the wrong
# offset and the board would come up without a rootfs).

define Device/cmdc_hx5-9salite-nondestructive
  $(Device/zte-xgpon-onu-zxboot-ubi)
  DEVICE_VENDOR := CMDC
  DEVICE_MODEL := HX5-9saLite (non-destructive)
  DEVICE_DTS := zx279133-cmdc-hx5-9salite-nondestructive
  DEVICE_DTS_CONFIG := conf@00180491
  SUPPORTED_DEVICES := cmdc,hx5-9salite-nondestructive
endef
TARGET_DEVICES += cmdc_hx5-9salite-nondestructive
