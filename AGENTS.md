# AGENTS.md - ZWRT (ImmortalWrt for ZTE ZX279133/132)

## Project Overview
**ZWRT** is an ImmortalWrt v25.12.1 fork (Linux 7.3.7) for ZTE ZX279133/132 (ARM64 Cortex-A53) routers/ONUs. 12 device profiles supported. Standard OpenWrt/ImmortalWrt build system — no custom scripts or defconfigs needed.

## Build System
- **Root Makefile** drives everything via `include/toplevel.mk` → `rules.mk` → `target/Makefile` → `package/Makefile`
- **Feeds**: `feeds.conf.default` pins immortalwrt/packages, fxfall/luci, openwrt/routing, openwrt/telephony
- **Toolchain**: GCC 15.x (also 14.x/12.x patches), glibc, musl, mold linker
- **ccache**: Enabled via `CONFIG_CCACHE=y`, cache dir defaults to `TOPDIR/.ccache` (overridable via `CONFIG_CCACHE_DIR`)

## Key Commands
```bash
# 1. Install build deps (Debian/Ubuntu)
sudo apt update && sudo apt install -y ack antlr3 asciidoc autoconf automake autopoint binutils bison build-essential \
  bzip2 ccache clang cmake cpio curl device-tree-compiler ecj fastjar flex gawk gettext gcc-multilib \
  g++-multilib git gnutls-dev gperf haveged help2man intltool lib32gcc-s1 libc6-dev-i386 libelf-dev \
  libglib2.0-dev libgmp3-dev libltdl-dev libmpc-dev libmpfr-dev libncurses-dev libpython3-dev \
  libreadline-dev libssl-dev libtool libyaml-dev libz-dev lld llvm lrzsz mkisofs msmtp nano \
  ninja-build p7zip p7zip-full patch pkgconf python3 python3-pip python3-ply python3-docutils \
  python3-pyelftools qemu-utils re2c rsync scons squashfs-tools subversion swig texinfo uglifyjs \
  upx-ucl unzip vim wget xmlto xxd zlib1g-dev zstd

# 2. Update & install feeds
./scripts/feeds update -a
./scripts/feeds install -a

# 3a. Interactive config
make menuconfig
# Target System → ZTE SoCs
# Subtarget → ZX279133 based boards
# Target Profile → pick device (see table below)

# 3b. Or non-interactive single-device config
cat > .config <<'CFGEOF'
CONFIG_TARGET_zte=y
CONFIG_TARGET_zte_zx279133=y
CONFIG_TARGET_zte_zx279133_DEVICE_star_sg350h=y
CFGEOF
make defconfig

# 4. Download sources (optional but recommended for CI)
make download -j$(nproc)

# 5. Build
make -j$(nproc)

# 6. Output
ls bin/targets/zte/zx279133/
```

## Device Profiles (Target Profile values)
| Device | Profile | Notes |
|--------|---------|-------|
| SR1010 | `zte_zxslc-sr1010` | Dual-slot, 128 MiB SPI-NAND |
| SR1010 Max | `zte_zxslc-sr1010-max` | Single large UBI, 128 MiB |
| STAR SG350H | `star_sg350h` | 10G PON, parallel NAND |
| CMDC HX5-9saLite | `cmdc_hx5-9salite` | 10G PON, 256 MiB parallel NAND |
| ZTE F7005MV3 | `zte_f7005mv3` | 10G PON, 256 MiB SPI-NAND |
| ZTE G7615 | `zte_g7615` | **TEST** Wi-Fi, initramfs only |
| ZTE G7615AV5 | `zte_g7615av5` | **TEST** Wi-Fi, FTTR gateway |
| Skyworth SK-D849N CU | `skyworth_sk-d849n-cu` | **TEST** Wi-Fi |
| Skyworth SK-D840N | `skyworth_sk-d840n` | No Wi-Fi |
| ZTE F7615UV3b | `zte_f7615uv3b` | **TEST** Wi-Fi, FTTR |
| ZTE G7615V2 | `zte_g7615v2` | **TEST** Wi-Fi |
| ZTE F7015UV3b | `zte_f7015uv3b` | No Wi-Fi |
| ZTE G7715V5 | `zte_g7715v5` | **TEST** Wi-Fi 7, initramfs only |

## Build Artifacts
- `*squashfs-sysupgrade.bin` — sysupgrade image (most devices)
- `*initramfs.itb` — FIT ramdisk for TTF/ram boot (all devices)
- Located in `bin/targets/zte/zx279133/`

## ccache Notes
- Enabled by default when `CONFIG_CCACHE=y` (set in `.config` or via `make menuconfig` → `Advanced configuration options` → `Toolchain options` → `Use ccache`)
- Cache dir: `$(TOPDIR)/.ccache` (override: `CONFIG_CCACHE_DIR=/path`)
- In CI: cache `$(TOPDIR)/.ccache` between runs; set `CCACHE_DIR` explicitly
- Stats: `make world` prints `ccache -s` at end

## Common Pitfalls
- **No spaces in path**: `TOPDIR` must not contain spaces (checked in Makefile:13)
- **Locale**: Build forces `LC_ALL=C LANG=C TZ=UTC` — don't override
- **Feeds commit pins**: `feeds.conf.default` uses specific git commits; update with care
- **Wi-Fi devices**: Marked **TEST** — initramfs only for some; `sysupgrade.bin` may be missing
- **Dual-slot devices** (SR1010): Use `zte-fwslot` / `luci-app-zte-fwslot` for slot switching

## GitHub Actions Workflow
See `.github/workflows/build.yml` for reusable multi-device matrix build with ccache caching.

## References
- `README.md` — full device table, build guide, plugin list
- `docs/README.md` — TTL flash tutorials per device
- `target/linux/zte/zx279133/target.mk` — default packages per subtarget
- `target/linux/zte/image/` — device board definitions (`.mk` files)
