ARCH:=aarch64
SUBTARGET:=zx279131
BOARDNAME:=ZX279131 based boards
CPU_TYPE:=cortex-a53
KERNELNAME:=Image dtbs
KERNEL_PATCHVER:=7.3

DEFAULT_PACKAGES += uboot-envtools

define Target/Description
	Build firmware images for ZTE ZX279131 (ZXHN F4610U / F7610U) ARM64 PON boards.
endef
