# zwrt-g7615av5

**ZTE ZXHN G7615AV5 (Lite)** 专用固件仓库，基于上游 [fxfall/ZWRT](https://github.com/fxfall/ZWRT)（`next` 分支，ImmortalWrt 25.12-SNAPSHOT / Linux 7.3）维护。

定位：**轻量级二级路由 / 旁路由固件**，兼容 ZTE-BootWeb 185 MiB 统一 UBI 布局，只保留与 G7615AV5 相关的驱动修复与精简软件包组合。

---

## 1. 硬件规格与关键实现

| 子系统 | 硬件 / 驱动 | 说明 |
| --- | --- | --- |
| **SoC / CPU** | ZTE ZX279133（双核 Cortex-A53） | 512 MiB DDR3；开启受保护 `cpufreq`（500–1000 MHz `schedutil` + 60s 启动保护） |
| **Flash** | 256 MiB SPI-NAND（128 KiB PEB） | 前 23 MiB 原厂分区（`u-boot`/`others`/`parameter tags`/`wlan`/`usercfg`/`middle`）只读；后部为 BootWeb 兼容 185 MiB 统一 UBI |
| **2.5G 网口（`lan1`）** | ZTE ZX279051 / RTL8226B @ MDIO0 PHY1 | 经 ZX279201A XMAC3（`2500base-x`/`sgmii`）→ SoC XMAC0 10GBASE-R 通道（`eth0`，`0x0703` 标签，UNI57）；`preferred-slave` 时钟角色 |
| **1G 网口（`lan2..lan4`）** | 内置 GE PHY `0xb/0xc/0xd` @ MDIO0 | 直连 SMAC1..3，由 `zx279133-ge` 管理 |
| **Wi-Fi 6（DBDC）** | MT7916（PCIe0 HIF2 `14c3:790a` + PCIe1 主控 `14c3:7906`） | `mt7915e` + 32 MiB WOE DDR（`0x93000000`）0-CPU 卸载 + 硬件 BA Reorder；`preinit` 阶段由 `zte-wlan-caldata` 从 `/dev/mtd3(wlan)` 只读提取 4 KiB 校准至 `/tmp/zte-wlan/mt7916_eeprom.bin` 并软链到 `/lib/firmware/mediatek/mt7916_eeprom.bin` |
| **NPU 硬件转发** | `zx279133-eth`（19000000.ethernet） | 4-way DDR 流表 + Cuckoo Hash + 硬件老化，与 WOE Wi-Fi 卸载、ZX279201 UNI56/57 卸载正交共存 |
| **硬件加解密** | BTTL SEC + TRNG（`zx279133-ipsec`） | 200 MHz，24 种算法 + `hw-aes-gcm-sg-zc`；因原厂 TrustZone 锁定 PD1..PD3，自动降级为 `1Q-Mux(PD0)` 复用模式 |
| **上行 PON / 下行 FTTR** | GN28L95 (XG-PON) + GN25L95 (GPON) / UX3326 (FTTR) | 纯路由场景默认 `npu-pon disable_tx=1` 关闭光发射；下行 `fttr0`（UNI56）+ `mini-olt` 由 `zte-fttrd` 管理 |
| **温控 / LED** | `zx279133-pvt` / `leds-zx279133-sr` | 无风扇被动散热（未配置 thermal trip points）；16-bit 串行移位寄存器前面板 LED |

---

## 2. 相对上游 `fxfall/ZWRT` 的定制与维护记录

### 本仓库独有改动
- **自动构建工作流**（`db4b5acc`、`199813a4`）：`.github/workflows/build-g7615av5-lite.yml`
  - 自动集成 [vhu231/ZWRT-G7615AV5](https://github.com/vhu231/ZWRT-G7615AV5) 的 `apply_bootweb_support.sh --with-userland`，生成 BootWeb 兼容 UBI 固件并发布 GitHub Release。
  - **预装包**：`luci-theme-bootstrap`、`cpufreq`、`adguardhome`、`kmod-tcp-bbr`、`bind-dig`、`zram-swap`、`kmod-zram`、`curl`、`htop`、`iperf3`、`openssh-sftp-server`、`luci-app-fwupdate`。
  - **显式排除**：`luci-theme-design`、`luci-app-cpufreq`、`luci-i18n-cpufreq-zh-cn`、`ttyd`、`usteer`。
- **默认 APK 软件源**（PR #2 / `2705b4bd`）：默认使用官方 `downloads.immortalwrt.org` 镜像。
- **NTP 服务器兜底默认**（PR #6）：新增 `target/linux/zte/zx279133/base-files/etc/uci-defaults/97-zte-ntp-defaults`。当备份恢复或 sysupgrade 保留的旧 `/etc/config/system` 中 `system.ntp.server` 为空时，自动补入 `ntp.ntsc.ac.cn`、`ntp.aliyun.com`、`time.apple.com`、`pool.ntp.org`、`time.cloudflare.com`。**原因**：`config_generate` 仅在 `/etc/config/system` 缺失时写入默认 NTP 列表，旧配置会跳过该逻辑导致无上游可对时，系统时钟停留在固件构建时间；**时间不同步会使 Shadowsocks（AEAD-2022）因时间戳超出服务端容差窗口而拒绝握手，表现为代理无法访问**。因此优先保留走国内直连 DNS 的节点（`.cn` 与 `aliyun.com`）用于开机自举对时。
- **ZX279051 纯千兆降速修复 + 受保护 cpufreq**（PR #1 / `1e02ff2a`）：
  - 修复 `lan1`（ZX279051 批次）对接纯千兆上级设备 10 秒后重协商降速至 100M 的问题（已同步回上游 `fxfall/ZWRT#376`）。
  - 为 `ethernet-phy@1` 添加 `timing-role = "preferred-slave"`。

### 已从上游选择性同步（仅 G7615AV5 相关）
- **PR #3**（基于上游 `fxfall/ZWRT` `next`）：
  - `0915a559`：`mt76` 升级至 `2026-09-01` 并更新 ZTE WOE / backports-6.18 补丁。
  - `37e81ef7`：`zx279133` 硬件 BA Reorder 窗口编码与双槽位分配对齐（`#371`）。
  - `84479b8e`：`target/linux/zte/image/Makefile` 中 `ZTE_ONU_HEADER_LAYOUT` 作用域隔离（`#363`）。

---

## 3. 关键文件索引

```text
.github/workflows/build-g7615av5-lite.yml                      # Lite 固件配置与 BootWeb 构建流水线
target/linux/zte/files/arch/arm64/boot/dts/zte/
  ├── zx279133-zte-g7615av5.dts                                # G7615AV5 板级设备树
  ├── zx279133-xgpon-onu.dtsi                                  # ZX279133 XG-PON ONU 公共模板
  └── zx279133.dtsi                                            # SoC 基础定义
target/linux/zte/image/
  ├── Makefile                                                 # 镜像打包公共规则
  └── boards/community/zte_g7615av5.mk                         # G7615AV5 镜像与默认包定义
target/linux/zte/patches-7.3/
  ├── 257-crypto-zx279133-ipsec.patch                          # BTTL SEC 硬件加解密与 1Q-Mux 自适应队列
  ├── 260-net-phy-zx279051.patch                               # ZX279051 2.5G PHY 驱动
  ├── 428-net-zx279133-wifi-woe-offload.patch                  # WOE 0-CPU Wi-Fi 卸载与硬件 BA Reorder
  └── 431-net-zx279133-10gbaser-qmg32b-companion.patch         # ZX279201 10GBASE-R 伴生交换机通道
package/kernel/mt76/                                           # MT7916 无线驱动与 200-zte-mt7915-woe-0cpu-offload.patch
package/zte/zte-wlan-caldata/                                  # preinit / hotplug Wi-Fi 校准提取脚本与源码
```

---

## 4. 已知正常的内核日志（排查排雷清单）

以下日志属于 G7615AV5 硬件特性或 ZWRT 预期机制，**并非故障**，日常审计日志时可直接忽略：

| 日志关键字 | 实际原因 |
| --- | --- |
| `mt7915e 0001:01:00.0: eeprom load fail, use default bin` | DTS 未写 `mediatek,eeprom-file`，驱动回退加载默认路径 `mediatek/mt7916_eeprom.bin`，而 `86_zte_wlan_caldata` 已将其软链到真实出厂校准文件 `/tmp/zte-wlan/mt7916_eeprom.bin`（可对比 `/sys/kernel/debug/ieee80211/phy0/mt76/eeprom` 验证） |
| `zx279133-ipsec ... dedicated PD1..PD3 unavailable; multiplexed ... onto shared PD0` | 原厂 SecBoot/TrustZone 锁定了副队列 PD1..PD3，驱动按 Tier 3 自动复用 PD0（`1Q-Mux`），24 种算法与 TRNG 均满速工作 |
| `eth0 (uninitialized): fixed link full duplex 10000Mbps not recognised` | Linux `phylink` 解析 10G `fixed-link` 时的常规日志噪音，随后即正常以 `fixed/10gbase-r` 拉起 `10Gbps/Full` |
| `thermal_sys: No trip points found for temperature-sensor@10e70000` | G7615AV5 无风扇，`soc-thermal` 仅用于温度读取，未定义温控 trip point |
| `i2c i2c-1: Not I2C compliant: can't read SCL` | 辅助 GPON 光模块总线 `i2c-gpon-bob` 在 DTS 中显式声明了 `i2c-gpio,scl-output-only`（匹配原厂焊盘设计） |
| `hostapd: ACS: Survey for freq xxxx is missing noise floor` | 上游 `mt7915e` 在部分扫描信道不上报底噪的常见现象，不影响 ACS 选道 |

---

## 5. 上游同步、编译与升级流程

### 5.1 从上游同步（只选 G7615AV5 相关提交）
同步 `fxfall/ZWRT` 的 `next` 分支时，**只 cherry-pick 涉及以下范围的提交**：
- `zx279133` 公共驱动（NPU/WOE/BA Reorder/IPsec/PHY `zx279051`）、`zx279133-zte-g7615av5.dts`
- `package/kernel/mt76/`（MT7916 与 WOE 卸载）
- `package/zte/zte-wlan-caldata/`、`target/linux/zte/image/Makefile`
- 跳过其他板子（F7615MV3、G7615A、HX5-FM1Pro、ZX279131 等）以及 Lite 未启用的重型套件（如 `zmesh`、`luci-app-prism`、`luci-app-lumen`、`luci-app-zte-iptv`、`zte-fttrd`，除非按需启用）。

### 5.2 触发 GitHub Actions 云编译
```bash
gh workflow run build-g7615av5-lite.yml \
  --repo oneshu/zwrt-g7615av5 \
  --ref next \
  -f publish_release=true
```
编译完成后会在 Releases 自动发布 `zwrt-zte-zx279133-zte_g7615av5-lite-squashfs-sysupgrade.bin`（含缓存约 30–35 分钟）。

### 5.3 路由器在线升级
- 在 LuCI（`系统 → 备份与升级` 或 `luci-app-fwupdate`）上传 `sysupgrade.bin`，勾选 **保留当前配置**。
- 配置文件与 `/usr/local/bin/` 等持久化文件会保留；升级后仅需用 `apk add` 补装未包含在 Lite 预装列表中的手动安装软件（如 `shadowsocks-rust`）。

---

## 6. License

- 本仓库独立新增内容（文档、构建工作流、配置与脚本）采用 **MIT + NO CLAUDE License (`MITNC-1.0`, `SPDX-License-Identifier: LicenseRef-MITNC-1.0`)**，完整条款见 [LICENSE](LICENSE)。
- 上游 OpenWrt / ImmortalWrt / ZWRT 及 Linux 内核原有组件仍遵循其原始许可证（见 [COPYING](COPYING) 与 `LICENSES/`）。
