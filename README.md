# zwrt-g7615av5

**ZTE ZXHN G7615AV5专用固件仓库**，基于上游 [fxfall/ZWRT](https://github.com/fxfall/ZWRT) 的 `next` 分支维护。

- 基础：ImmortalWrt 25.12-G7615AV5 / Linux 7.3.10（ZX279133 目标）
- 定位：**轻量级二级路由 / AP 固件**，面向日常路由 + Wi-Fi 6 AP 场景，尽量贴近官方 ImmortalWrt 风格
- 布局：兼容 ZTE-BootWeb 185 MiB 统一 UBI
- 界面：官方 `immortalwrt/luci`（`openwrt-25.12` 分支）+ 原生 Bootstrap 主题 + 官方 ImmortalWrt SSH Banner；内置极简只读 `Status → NPU Offload`（`luci-app-zte-npu-status`）与 `Status → Overview` 摘要卡片

---

## 1. 硬件规格

| 子系统 | 硬件 / 驱动 | 说明 |
| --- | --- | --- |
| **SoC / CPU** | ZTE ZX279133（双核 Cortex-A53） | 512 MiB DDR3；受保护 `cpufreq`（schedutil + 启动保护） |
| **Flash** | 256 MiB SPI-NAND（128 KiB PEB） | 原厂只读分区 + BootWeb 保留区 + 185 MiB 统一 UBI，详见[分区布局](#2-分区布局) |
| **2.5G 网口（`lan1`）** | ZTE ZX279051 / RTL8226B @ MDIO0 PHY1 | 经 ZX279201A XMAC3（`2500base-x`/`sgmii`）接 SoC `eth0`（10GBASE-R，UNI57）；`preferred-slave` 时钟角色 |
| **1G 网口（`lan2..lan4`）** | 内置 GE PHY `0xb/0xc/0xd` @ MDIO0 | 直连 SMAC1..3，由 `zx279133-ge` 管理 |
| **Wi-Fi 6（DBDC）** | MT7916（PCIe0 HIF2 `14c3:790a` + PCIe1 主控 `14c3:7906`） | `mt7915e` + 32 MiB WOE DDR（`0x93000000`）NPU Offload（Zero-CPU 卸载）；硬件 BA Reorder（M0–M6 加固、自动 BA、Per-STA 硬件 AQL、卡死自动回退软件重排）；校准由 `zte-wlan-caldata` 从 `/dev/mtd3(wlan)` 只读提取 |
| **NPU 硬件转发** | `zx279133-eth`（19000000.ethernet） | 4-way DDR 流表 + Cuckoo Hash + 硬件老化；与 WOE Wi-Fi 卸载、ZX279201 UNI56/57 卸载共存 |
| **硬件加解密** | BTTL SEC + TRNG（`zx279133-ipsec`） | 200 MHz，24 种算法 + `hw-aes-gcm-sg-zc`；PD1..PD3 被原厂 TrustZone 锁定，自动降级为 `1Q-Mux(PD0)` 复用模式（cached arena / 0-IRQ PD0-mux / PD0 队列满自动排队 backlog / NIC SG-GSO） |
| **PON / FTTR** | GN28L95 (XG-PON) + GN25L95 (GPON) / UX3326 (FTTR) | 纯二级路由场景默认关闭光发射（`npu-pon disable_tx=1`）；不安装 `zte-fttrd`、`zte-meshd` 及 PON/FTTR/Mesh LuCI 页面 |
| **温控 / LED** | `zx279133-pvt` / `leds-zx279133-sr` | 无风扇被动散热；板级 thermal trips：85°C CPU 降频、100°C critical 关机；16-bit 串行移位寄存器前面板 LED |
| **物理按键** | `gpio-keys` | `reset`（gpio1.9）、`wps`（gpio2.15）、`wlan`（gpio3.0）；长按 reset 5 秒全灯闪烁并恢复出厂 |

---

## 2. 分区布局

当前设备为 BootWeb 布局（256 MiB SPI-NAND）：

```text
0x00000000   3 MiB   u-boot            只读，引导
0x00300000   2 MiB   others            只读，原厂保留
0x00500000   2 MiB   parameter tags    只读，板卡参数 / MAC
0x00700000   2 MiB   wlan              只读，Wi-Fi 校准
0x00900000   8 MiB   usercfg           只读，原厂配置
0x01100000   6 MiB   middle            只读，BootWeb 恢复台 + ZXBW 状态
0x01700000  48 MiB   原厂 kernel1        BootWeb 启动链保留，不暴露给 Linux
0x04700000 185 MiB   ubi                统一动态 UBI
  ├─ ubi0:kernel        约 7.2 MiB      FIT 内核
  ├─ ubi0:rootfs        约 19.2 MiB     SquashFS 只读根
  └─ ubi0:rootfs_data   约 147.3 MiB    UBIFS overlay（可用约 120+ MiB）
```

说明：

- BootWeb 启动时会改写 FIT 内的 FDT，把 UBI 固定为 `0x04700000` 起 185 MiB；不要尝试把原厂 `kernel1` 并入 UBI 或修改分区表，既不能可靠生效也有变砖风险。
- 在线升级只写 `ubi0:kernel` + `ubi0:rootfs`，`rootfs_data` 自动使用剩余空间；无需手动重建分区。

---

## 3. 软件与构建

### 3.1 构建流水线与配置源

- 单一配置与守卫源：`configs/g7615av5.config` + `configs/check-g7615av5.sh`（GitHub Actions 与本机 Podman 构建共用）。
- 工作流：`.github/workflows/build-g7615av5.yml`（已移除上游无关工作流）。
- 自动集成 [vhu231/ZWRT-G7615AV5](https://github.com/vhu231/ZWRT-G7615AV5) 的 `apply_bootweb_support.sh --with-userland`（BootWeb 布局兼容、内置 `zte-boot`）。
- **版本与横幅**：固件显示为 `ImmortalWrt 25.12-G7615AV5 (YYYY.MM.DD-<sha>) / LuCI openwrt-25.12 branch ...`，SSH 登录横幅恢复为官方 ImmortalWrt 风格。
- **预装**：`luci-theme-bootstrap`、`cpufreq`、`adguardhome`、`kmod-tcp-bbr`、`bind-dig`、`curl`、`htop`、`iperf3`、`openssh-sftp-server`。
- **排除**：`luci-theme-design`、`luci-app-cpufreq`、`luci-i18n-cpufreq-zh-cn`、`ttyd`、`usteer`、`wireguard-tools`、`luci-proto-wireguard`、`gre`、`luci-proto-gre`、`6in4`、`6rd`、`ds-lite`、`xfrm`、`luci-proto-xfrm`、`kmod-macsec`、`zte-fttrd`、`zte-meshd`、`kmod-nft-fullcone`、`zram-swap`、`kmod-zram`、`luci-app-fwupdate`、`fwupdate`（注：隧道类内核模块因被 `kmod-zte-fnoffload` 硬件流表卸载强依赖而保留在内核中）。
- **G7615AV5 自定义 UI**：使用轻量只读的 `luci-app-zte-npu-status`（`Status → NPU Offload` 中的 `Wi-Fi WOE NPU Offload (Zero-CPU)` 与实时 SVG 吞吐图 + `Status → Overview` 摘要），直接读取内核 `debugfs` 展示 NPU 流表、WOE、BA Reorder 与温控；不安装 `luci-app-zte-sqm`、`sqm-npu-policy`、`npu-qos`、`luci-app-zte-pon`(+i18n)、`luci-app-zte-fttr`、`luci-app-zte-mesh`。
  - 底层 NPU 硬件转发（`kmod-zte-npu` / `kmod-zte-fnoffload`）与 `zte-pon-tools` 仍保留；其他板卡不受影响。
- **LuCI / 软件源**：`feeds.conf.default` 使用官方 `immortalwrt/luci`（`openwrt-25.12`，pin `3724a7e1`）与 `immortalwrt/packages`；默认 APK 镜像为 `downloads.immortalwrt.org`。
- **NTP**：`97-zte-ntp-defaults` 在旧配置缺失 `system.ntp.server` 时补入国内优先的 NTP 列表，避免时钟停留在构建时间导致 Shadowsocks AEAD-2022 握手失败；上游 `default-settings` 保证非默认 NTP 列表不会被覆盖。

### 3.2 安全基线

- 已回移 OpenWrt **25.12.7** 包级安全修复：
  - `dnsmasq` 补丁 028–036（DHCP/DHCPv6 OOB、DNSSEC validation、UDP upstream 等）
  - `odhcpd` 升级至 `2026-12-14`（`f2d9ebda`），保留本地 ZWRT 补丁 001–006 与默认配置
  - `hostapd` / `wpa_supplicant` 补丁 040–043（PMKSA/AKMP、SAE H2E、mesh AMPE、RADIUS Message-Authenticator）
  - `procd` hotplug 沙箱逃逸修复、`ustream-ssl` 001/002、`iwinfo` 升级至 `2026-12-16`（`fddb864`）
- `uhttpd` 固定为 `2026-11-05`（`93b05e0b`），已修复 `/ubus` `list` 堆损坏问题（GHSA-788h-w5m4-j5xv）。
- `openssl` 3.5.10 / `mbedtls` 3.6.8 / `zlib` 1.3.2 / `dropbear` 2026.95 / `libubox` / `ucode` / `musl` 已与 25.12.7 对齐。

### 3.3 关键驱动与卸载特性

- 内核：Linux 7.3.10 + ZX279133/ZX279201 平台补丁（NPU、WOE、IPsec、2.5G PHY、硬件桥、PPU）。
- MT7916 WOE：M0–M6 融合加固、WA 自动 BA、Per-STA 硬件 AQL、WOE L1/full SER 时序修复；ZX279133 WOE `CPU_DMAD` 中断合并（`THD=16`）与 `zx133_woe_tx_irq()` 热路径锁/MMIO 合并、TKPLA 普通优先级 tasklet；**WOE 重排卡死自动回退软件重排**（`zte_woe_desync_ms=5000`、`MIN_AIR_US=8000`、误报秒回切降级 `dev_dbg`，`zte_woe_reorder_heal=0` 可关闭）。
- 双核 IRQ 分核：`zx279132-cpufreq` 新增双核 ZX279133 静态中断亲和性分配（CPU0 承接 `ethernet` + `zx279133-idm-local` + `mt7915e-hif`，CPU1 承接 `mt7915e` + `zx-woe-tx/rx` + `zx279133-idm-wifi`），避免默认全挤在 CPU1。
- 网络卸载：4-way DDR hash 流表 + companion 端口 pacing；tunnel netdev 作为 software-only flowtable 成员；IPv6 路由 UDP checksum 0xffff 保真；纯硬件流表转发（不装 `sqm-npu-policy`/`npu-qos`）。
- 硬件加解密：BTTL SEC cached arena / 0-IRQ PD0-mux、PD0 队列满 `MAY_BACKLOG` 自动排队修复（上游 #533）、NIC SG/GSO。
- BootWeb 统一 UBI sysupgrade（上游 #403 版本，含 FIT magic / rootfs 类型 / 容量预算校验）。

---

## 4. 编译与升级

### 4.1 触发 GitHub Actions 云编译

```bash
gh workflow run build-g7615av5.yml \
  --repo oneshu/zwrt-g7615av5 \
  --ref next \
  -f publish_release=true
```

完成后自动发布 `zwrt-zte-zx279133-zte_g7615av5-squashfs-sysupgrade.bin` 到 GitHub Releases（约 20–30 分钟）。

### 4.2 路由器升级

- 首次从原厂进入本固件：按 ZTE-BootWeb / `vhu231/ZWRT-G7615AV5` 流程建立 185 MiB 统一 UBI 并刷入。
- 后续升级：LuCI（`System → Backup / Flash Firmware`）或 SSH `sysupgrade`，勾选保留配置即可。
- **不要**在 BootWeb 布局下使用 `sysupgrade -F` 强刷，也不要执行会重新格式化原厂分区的操作。
- 配置与 `/usr/local/bin/` 等持久化文件会保留；需要的手动软件可用 `apk add` 补装（如 `shadowsocks-rust`）。

---

## 5. 上游同步策略

同步上游 [fxfall/ZWRT](https://github.com/fxfall/ZWRT) `next` 时只挑选 G7615AV5 相关内容：

- 纳入：`zx279133` 公共驱动（NPU/WOE/BA Reorder/IPsec/PHY `zx279051`）、`zx279133-zte-g7615av5.dts`、`package/kernel/mt76/`、G7615AV5 实际使用的 `package/zte/*` 底层包、`target/linux/zte/image/` 平台文件。
- 安全与 LuCI：跟随官方 `immortalwrt/luci` / `immortalwrt/packages` 的 `openwrt-25.12` 分支；不重新引入 `fxfall/luci` 的自定义界面提交。
- 跳过：其他板卡（F7615 系列、G7615V2/A、G7715V5、HX5-FM1Pro、ZX279131/128 等）、已移除的 自定义 UI 包、`zmesh` 迁移、`luci-app-prism` / `lumen` / `iptv` 等未启用重型套件。
- 特别不合并：`PON 光模块默认开启 / 自动 GPON`（与二级路由关光发射定位相反）、G7615V2 专用 FTTR 接收配置等。

---

## 6. 关键文件索引

```text
configs/
  ├── g7615av5.config                                     # G7615AV5 单一配置源
  └── check-g7615av5.sh                                   # defconfig / manifest 共享包守卫
.github/workflows/build-g7615av5.yml                      # 固件构建与发布流水线
target/linux/zte/files/arch/arm64/boot/dts/zte/
  ├── zx279133-zte-g7615av5.dts                                # G7615AV5 板级设备树
  ├── zx279133-zte-g7615av5-thermal.dtsi                       # 85°C passive / 100°C critical 热保护
  ├── zx279133-xgpon-onu.dtsi                                  # ZX279133 XG-PON ONU 公共模板
  └── zx279133.dtsi                                            # SoC 基础定义
target/linux/zte/image/
  ├── Config.in                                                # 目标平台依赖选择
  ├── Makefile                                                 # 镜像打包公共规则
  └── boards/community/zte_g7615av5.mk                         # G7615AV5 镜像与默认包定义
target/linux/zte/patches-7.3/
  ├── 257-crypto-zx279133-ipsec.patch                          # BTTL SEC 硬件加解密
  ├── 258-crypto-zx279133-ipsec-ktls-opt.patch                 # PD0 复用优化与 SEC 队列满 backlog 排队
  ├── 260-net-phy-zx279051.patch                               # ZX279051 2.5G PHY 驱动（含千兆降速修复）
  ├── 428-net-zx279133-wifi-woe-offload.patch                  # WOE NPU Offload（Zero-CPU）、TX IRQ 合并、M0–M6 加固、硬件 BA Reorder / 软件重排回退
  ├── 431-net-zx279133-10gbaser-qmg32b-companion.patch         # ZX279201 10GBASE-R 伴生交换机通道
  ├── 737-net-zx279133-v3-zfp-debrand-phy-pon-tnl-mesh.patch   # ZFP4/PPU 硬化、PON 与 reorder 调试
  ├── 739-net-zx279133-fttr-uni56-datapath.patch               # FTTR UNI56 数据路径（内核侧）
  └── 741-net-zx279132-g7615-wan-lan-up-port.patch             # WAN/LAN 多端口、硬件桥与流表
package/kernel/mt76/                                           # MT7916 驱动与 200-zte-mt7915-woe-0cpu-offload.patch
package/zte/luci-app-zte-npu-status/                           # 极简只读 Status -> NPU Offload 与首页摘要
package/zte/zte-wlan-caldata/                                  # preinit / hotplug Wi-Fi 校准提取
target/linux/zte/zx279133/base-files/etc/init.d/
  └── zx279132-cpufreq                                         # 双核 ZX279133 / 四核 ZX279132 静态 IRQ 分核与 conntrack 自适应调优
target/linux/zte/zx279133/base-files/etc/uci-defaults/
  └── 97-zte-ntp-defaults                                      # NTP 服务器兜底
```

---

## 7. 已知正常的日志（排查排雷）

以下日志属于 G7615AV5 硬件特性或 ZWRT 预期机制，**并非故障**：

| 日志关键字 | 实际原因 |
| --- | --- |
| `mt7915e 0001:01:00.0: eeprom load fail, use default bin` | DTS 未写 `mediatek,eeprom-file`，驱动回退默认路径，而 `86_zte_wlan_caldata` 已将其软链到真实出厂校准文件 `/tmp/zte-wlan/mt7916_eeprom.bin` |
| `zx279133-ipsec ... dedicated PD1..PD3 unavailable; multiplexed ... onto shared PD0` | 原厂 SecBoot/TrustZone 锁定副队列，驱动自动复用 PD0（`1Q-Mux`） |
| `eth0 (uninitialized): fixed link full duplex 10000Mbps not recognised` | Linux `phylink` 解析 10G `fixed-link` 的常规日志噪音，随后正常以 `10Gbps/Full` 拉起 |
| `i2c i2c-1: Not I2C compliant: can't read SCL` | 辅助 GPON 光模块总线 `i2c-gpon-bob` 使用 `i2c-gpio,scl-output-only`（匹配原厂焊盘） |
| `hostapd: ACS: Survey for freq xxxx is missing noise floor` | 上游 `mt7915e` 在部分信道不上报底噪的常见现象，不影响 ACS 选道 |
| `mt7915-woe: wcid ... HW->SW reorder` / `SW->HW reorder` | WOE 硬件 BA 重排自愈保护机制：检测到窗口失步时临时切回 `mt76` 软件重排防断流，对齐后自动切回硬件重排 |

---

## 8. License

- 本仓库独立新增内容（文档、构建工作流、配置与脚本）采用 **MIT + NO CLAUDE License**（`MITNC-1.0`，`SPDX-License-Identifier: LicenseRef-MITNC-1.0`），完整条款见 [LICENSE](LICENSE)。
- 上游 OpenWrt / ImmortalWrt / ZWRT 及 Linux 内核原有组件遵循其原始许可证（见 [COPYING](COPYING) 与 `LICENSES/`）。
