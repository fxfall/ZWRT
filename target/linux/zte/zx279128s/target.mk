# SPDX-License-Identifier: GPL-2.0-only

# ZX279128S (Sanechips / ZTE Micro) — 32-bit ARMv7, dual Cortex-A9 + PPE NPU.
# This subtarget deliberately overrides ARCH: the zte target itself is ARCH-less
# and inherits aarch64 from zx279133/target.mk, exactly like mediatek/mt7623
# does against mediatek/mt7622.

ARCH:=arm
SUBTARGET:=zx279128s
BOARDNAME:=ZX279128S based boards
CPU_TYPE:=cortex-a9
CPU_SUBTYPE:=neon-vfpv3
# The board DTBs are compiled by OpenWrt's Image/BuildDTB against
# files/arch/arm/boot/dts/zte, so the kernel-side `dtbs` target is not needed
# here (the arm dts subdir wiring patch is intentionally not part of this
# subtarget).
KERNELNAME:=zImage

# Board-level package set:
#  - LED / button glue is generic (kmod-leds-gpio + kmod-gpio-button-hotplug);
#  - Wi-Fi is stock mac80211/mt76 (MT7603E on PCIe1, MT7613BE on PCIe0);
#  - no kmod-zte-npu* here: the ZFP/NPPT stack of patches-7.3/3xx-4xx is
#    ZX279133/ZX279132-only microcode and does not exist on ZX279128S.
DEFAULT_PACKAGES += \
	kmod-leds-gpio \
	kmod-gpio-button-hotplug

define Target/Description
	Build images for the ZTE / Sanechips ZX279128S SoC family
	(ARMv7 dual Cortex-A9 gateways with on-SoC PPE switch and GE PHYs).
endef
