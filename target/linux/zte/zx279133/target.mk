ARCH:=aarch64
SUBTARGET:=zx279133
BOARDNAME:=ZX279133 based boards
CPU_TYPE:=cortex-a53
KERNELNAME:=Image dtbs

# ZX279133 SoC-wide default hardware acceleration & diagnostics packages:
# 1. NPPT NPU L2/L3/VLAN/PPPoE/NAT44/NAT66/4in6 flowtable hardware offload
# 2. Cross-family tunnel fastpath (DS-Lite/MAP-E/IPIP6, 6in4/6rd, IPIP, GRE, WG, VXLAN)
# 3. Unified NPU Smart SQM v5 + 32 MiB se-ddr (enabled
#    across SR1010 and PON ONUs via routers.mk/pon-onus.mk; experimental_sqm=0 default)
# 4. BTTL SEC + TRNG hardware crypto (24 algs: AES-GCM/RFC4106/CCM/CBC/CTR/ECB,
#    SM4/SM3, 3DES/DES, SHA1/224/256/384/512, MD5) & XFRM/IPsec ESP GRO offload
# 5. Userspace OpenSSL /dev/crypto + kTLS engine & benchmark utilities
# 6. Cortex-A53 multicore RPS/XPS steering & CPUFreq scaling
include $(TOPDIR)/target/linux/zte/platform-packages.mk

DEFAULT_PACKAGES += $(ZTE_PLATFORM_PACKAGES)

define Target/Description
	Build squashfs firmware and initramfs FIT images for the ZTE ZX279133 SoC family
	with NPPT NPU flowtable offload and BTTL SEC/TRNG hardware crypto acceleration enabled.
endef
