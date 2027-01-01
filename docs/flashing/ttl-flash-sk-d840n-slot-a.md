# Skyworth SK-D840N 新 U-Boot（svn370971）slot-A 刷机与桥接实测

- **适用设备**：Skyworth SK-D840N（中国移动、无 Wi-Fi 10G 光猫）
- **实测批次**：设备自带 U-Boot `2021.01-svn370971 (Mar 19 2026)` / `U-Boot 2.0.0 20260319172706`，`vid=5`，`ZX279133`（双核 A53），512 MiB RAM，Unim 256 MiB SPI-NAND
- **Target Profile**：`skyworth_sk-d840n-slot-a`
- **实测版本**：ZWRT `25.12-SNAPSHOT r0-6cee6f5`，Linux `7.3.10`，NNP 架构
- **光口制式**：XG-PON / 10G-EPON（非对称）；**不支持 GPON / 1G-EPON**。本次只实测了 XG-PON 注册到 O5，不能因为 SoC 驱动列出 GPON 就认为本机光口支持 GPON

> [!IMPORTANT]
> **先核对 U-Boot 和分区表。** SK-D840N 至少有旧、新两套布局：旧批次 U-Boot `2021.01-svn308776` 使用 `skyworth_sk-d840n`，写 `kernel1` 并合并 196 MiB 拼接 UBI；本页的 `2021.01-svn370971` 批次使用 `skyworth_sk-d840n-slot-a`，写 `kernel0` 并保留初始 `kernel1`。两者镜像、DTS 和写入槽位都不能混用。旧批次请看[旧版 D840N 教程](ttl-flash-sk-d840n.md)。

---

## 一、与旧布局的关键区别

| 项目 | 旧批次 `svn308776` | 本页新批次 `svn370971` |
| :--- | :--- | :--- |
| Target Profile | `skyworth_sk-d840n` | `skyworth_sk-d840n-slot-a` |
| 正式内核写入位置 | `kernel1`（`32 MiB @ 0x02200000`） | `kernel0`（`32 MiB @ 0x00200000`） |
| A/B 槽 | 旧版覆盖 B 槽，`kernel0` 并入 UBI | ZWRT 写 A 槽，初始 `kernel1`（B 槽）只读保留 |
| 共享 UBI | `196 MiB` 跨段拼接（`kernel0` + `phoneapp0..awifi`） | `160 MiB`（只取 `phoneapp0..plugin_data`） |
| `others` / `BootImageNum` | 保持原值 | 仍为 `0`，zxboot 继续选 A 槽；不需要改环境变量 |
| U-Boot `/proc/mtd`（启动后） | 旧 DTS 视图 | 10 个 MTD：`boot`、`kernel0`、`kernel1`、`others`、`parameter tags`、`usercfg`、`middleware`、`wlan`、`ubi`、`awifi` |

新 Profile 的 DTS `model` 为 `Skyworth SK-D840N (slot A)`，`compatible` 仍为 `skyworth,sk-d840n`。升级脚本根据 model 中的 `slot A` 选择 `kernel0`，并把镜像目录映射到 `skyworth_sk-d840n-slot-a`。

---

## 二、设备分区布局与只读保护

设备自带 U-Boot 的 `mtdparts` 有 **14 个真实分区**；若把 `whole` 也算作 MTD 节点，则一共 15 个。

| 设备分区 | 起始偏移 | 大小 | ZWRT 中的处理 |
| :--- | ---: | ---: | :--- |
| `boot` | `0x00000000` | 2 MiB | 只读保留（设备自带 U-Boot 与持久环境） |
| `kernel0` | `0x00200000` | 32 MiB | 可写 A 槽，sysupgrade 写入 ZWRT 的 vendor-format FIT |
| `kernel1` | `0x02200000` | 32 MiB | 只读保留；初始 B 槽镜像留在 flash |
| `others` | `0x04200000` | 6 MiB | 只读保留（`BootImageNum` / `ZXICVID`） |
| `parameter tags` | `0x04800000` | 4 MiB | 只读保留（MAC / SN / 出厂参数） |
| `usercfg` | `0x04c00000` | 8 MiB | 只读保留；本机核对含 BOSA 校准数据 |
| `middleware` | `0x05400000` | 4 MiB | 只读保留（设备自带中间件与备份） |
| `wlan` | `0x05800000` | 4 MiB | 只读保留；本机核对含 `UX3361` / `GN28L95` 校准数据 |
| `phoneapp0` | `0x05c00000` | 2 MiB | 与下列应用区合并为 `ubi`（不再单独暴露） |
| `phoneapp1` | `0x05e00000` | 2 MiB | 同上 |
| `osgi0` | `0x06000000` | 30 MiB | 同上 |
| `osgi1` | `0x07e00000` | 30 MiB | 同上 |
| `plugin_data` | `0x09c00000` | 96 MiB | 同上 |
| `awifi` | `0x0fc00000` | 4 MiB | 只读保留 |

`phoneapp0..plugin_data` 五个连续区合计 **160 MiB**，即 `0x05c00000..0x0fc00000`；flash 上只把这一段标成 `linux,ubi`。刷入 ZWRT 后，`/proc/mtd` 会把这些设备分区显示为一个 `ubi` 分区（仍为 160 MiB），而上面的只读分区名称和偏移保持不变。

**不要照搬会合并 `usercfg..plugin_data` 的 176 MiB 布局。** 该范围会覆盖 `usercfg`、`middleware`、`wlan` 等分区。本批次实机确认 `usercfg` 与 `wlan` 中存在 BOSA 光模块校准信息；这些数据一旦擦除，恢复光口校准会很困难。`awifi` 虽然在本机无 Wi-Fi，也一并保留，不作任何合并或写入。

---

## 三、编译

在已准备好依赖的编译环境中：

```bash
cat > .config <<'EOF'
CONFIG_TARGET_zte=y
CONFIG_TARGET_zte_zx279133=y
CONFIG_TARGET_zte_zx279133_DEVICE_skyworth_sk-d840n-slot-a=y
EOF

make defconfig
make download -j"$(nproc)"
make -j"$(nproc)"
```

产物位于 `bin/targets/zte/zx279133/`：

- `zwrt-zte-zx279133-skyworth_sk-d840n-slot-a-initramfs.itb`
- `zwrt-zte-zx279133-skyworth_sk-d840n-slot-a-squashfs-sysupgrade.bin`

编译依赖和通用说明见[刷机安全须知](README.md)与[编译指南](../build-and-packages/build-guide.md)。本页实测基于上游 `6cee6f5`（Linux `7.3.10`、NNP）；Profile 的图像配置使用 `conf@133` 和 `KERNEL_SIZE := 32256k`。

---

## 四、TTL 连接与 TFTP 内存启动

1. **TTL**：`3.3V` USB-TTL，只接 `TX`、`RX`、`GND`，**不要接 `VCC`**；参数 `115200 8N1`，流控关闭。
2. **网口**：网线接设备 LAN。本次 U-Boot 的 TFTP 是通过 **LAN2** 以 1000M 完成的（日志中打印 `mac 1 phy status changed: 1000M full-duplex` / `Using eth0 device`），不要假定只有 2.5G LAN1 可用于 TFTP；以 U-Boot 的 PHY link 日志为准。
3. **主机地址**：给电脑有线网卡配置一个与 U-Boot 同网段的静态地址，并放行 UDP 69。下面是本次实际使用的示例（可换成其他未占用的地址）：

```text
setenv ipaddr 192.168.1.200
setenv serverip 192.168.1.219
tftpboot 0x88000000 zwrt-zte-zx279133-skyworth_sk-d840n-slot-a-initramfs.itb
bootm 0x88000000#conf@133
```

这里不需要 `saveenv`；命令只改本次运行内存中的 U-Boot 变量。不要写 `mtdparts`，也不要改 `bootcmd`。

> [!TIP]
> 若使用串口脚本自动上电/发送命令，必须先等到本次冷启动出现完整的 `U-Boot 2021.01-svn370971` 启动日志和新的 `Hit any key to stop autoboot`，再接受 `=>` 提示符。串口缓冲区里上一次会话残留的 `=>` 会让脚本在真正上电前发命令，表现为 Flash/TFTP 流程“没有反应”。

进入 initramfs 后确认型号和布局：

```bash
cat /tmp/sysinfo/model        # 期望 Skyworth SK-D840N (slot A)
cat /proc/mtd
```

---

## 五、备份

在写入前，至少备份 `boot`、`kernel1`、`others`、`parameter tags`、`usercfg`、`middleware`、`wlan`、`awifi` 以及 A 槽初始 `kernel0`。下面是在 RAM 系统中只读导出 9 个非 UBI 分区的示例，设备端和主机端都应核对 SHA-256：

```bash
mkdir -p /tmp/skd840n-backup
for n in 0 1 2 3 4 5 6 7 9; do
  dd if=/dev/mtd$n of=/tmp/skd840n-backup/mtd$n.bin
done
sync
sha256sum /tmp/skd840n-backup/mtd*.bin
```

`mtd8` 是尚未使用的 `ubi` 分区，不计入上述校准备份。若需完整还原到初始系统，请另行保留整片 256 MiB 备份（编程器或设备自带的恢复工具），不要把这里的分区备份当作整机恢复包。

> [!WARNING]
> 如果你用了旧 DTB 的 RAM 镜像来备份，`/proc/mtd` 可能显示 `ubiconcat0` / `ubiconcat1` 之类的合成视图，而不是本页的 10 个 MTD。那只是旧 DTB 的分区映射，不代表设备真实分区；请以设备自带 U-Boot 的 `mtdparts` 或匹配本批次的 slot-A DTS 为准，不要据此执行合并、擦除或格式化。

---

## 六、写入正式固件

将 sysupgrade 包上传到 RAM 系统，核对哈希并先做一次写前校验：

```bash
sha256sum /tmp/zwrt-zte-zx279133-skyworth_sk-d840n-slot-a-squashfs-sysupgrade.bin
sysupgrade -T /tmp/zwrt-zte-zx279133-skyworth_sk-d840n-slot-a-squashfs-sysupgrade.bin
printf 'TEST_EXIT=%s\n' "$?"
```

只有 `sysupgrade -T` 返回 `0` 后才继续。**不要绕过失败的 `-T`**：如果升级脚本仍按旧 D840N 选择 `kernel1`，或把镜像目录识别成旧 Profile，继续写入可能覆盖初始 B 槽而不是 A 槽。该检查也要求运行的升级脚本包含 `slot-a` 支持；旧固件中的脚本没有这项支持。

确认无误后执行（`-n` 不保留配置，适合首次刷入）：

```bash
sysupgrade -n /tmp/zwrt-zte-zx279133-skyworth_sk-d840n-slot-a-squashfs-sysupgrade.bin
```

串口应看到升级脚本擦除并写入 `kernel0 (/dev/mtd1)`、随后建立 UBI。成功时会出现 `sysupgrade successful`，重启后从 A 槽启动，内核日志包含 `Machine model: Skyworth SK-D840N (slot A)`。本次刷写没有触碰 U-Boot 环境变量、`others`、`kernel1` 或其它只读分区。

---

## 七、刷后验证

```bash
uname -a
cat /etc/openwrt_release
cat /proc/mtd
zwrt-ppu-selftest --all --json
```

本次实测结果：

- 版本为 ZWRT `25.12-SNAPSHOT r0-6cee6f5`，Linux `7.3.10`；`/proc/mtd` 为 10 个 MTD，`ubi` 160 MiB。
- `zwrt-ppu-selftest --all`：**`PASS=9，FAIL=0，SKIP=1`**。跳过项 10 是因为当时没有已建立的三层流；桥接场景下域 6 的 `l2_fdb=0` 也是预期，见下一节。
- 刷后只读分区 `boot`、`kernel1`、`others`、`parameter tags`、`usercfg`、`middleware`、`wlan`、`awifi` 的 SHA-256 与刷前一致；只有 `kernel0` 和 `ubi` 发生变化。
- 热重启后仍从 `kernel0` 启动，overlay 持久化测试通过。
- 后续接入光纤并配置为透明桥后：PON `xgpon -> O5`，`auth=authenticated`，`service_ready=1`，OMCI `parse_errors=0`；`br-pon-510` 的 `pon.510` / `lan1.510` 均为 forwarding，两侧都有动态 FDB 表项，计数随主机公网访问增长。

本次记录没有对“强制切回 B 槽初始系统”做演练，也不建议通过写入只读 `others` 来尝试切换。保留 `kernel1` 的意义是避免日常升级覆盖初始镜像，以及保留初始回退条件；它不是一套已经在本页验证过的主动恢复步骤。

---

## 八、已知坑与注意事项

1. **旧、新 D840N 不可互刷。** 旧 Profile 写 `kernel1` 并把 `kernel0` 纳入 UBI；新 Profile 写 `kernel0` 并保留 `kernel1`。镜像名中的 Profile 和当前 model 必须匹配。
2. **不要把 `usercfg`/`wlan` 并入 UBI。** 需保留的不只是 `parameter tags`；一旦采集到光模块校准数据的 `usercfg`、`wlan` 被合并擦除，恢复成本很高。本 Profile 只合并 `phoneapp0..plugin_data`。
3. **不要省掉 `sysupgrade -T`。** 旧升级脚本可能按 `kernel1` 处理本机镜像。先让 `-T` 正确识别 Profile 和槽位，再执行 `-n`。
4. **串口提示符要用本轮冷启动的。** 残留 `=>` 会造成假成功/自动命令丢失；先看本次 U-Boot 完整 banner。
5. **TFTP 不通先查链路和防火墙。** 本次从 LAN2 成功；`T T T` 通常表示 UDP 69 被挡、IP 不同网段或网线不在当前 U-Boot 使用的端口。
6. **不要关闭 watchdog 掩盖旧基线的复位问题。** 本次尝试过早期 PR #78 的旧基线（Linux 7.3.7），其 RAM 镜像约 60 秒后出现无 panic 自动复位，未将其写入 flash；改用当前 NNP 主线（Linux 7.3.10）后稳定。当时没有继续定位根因，但不应通过关闭看门狗、禁用只读保护或强行写旧包来绕过。
7. **不要以 `nnp` 自检域 6 的数值判断桥接是否正常。** 该域只检查 debugfs 可读性并打印 `l2_fdb`，本机桥接路径的 `l2_fdb=0` 并不表示故障，详见下节。
8. **旧分支或旧 CI 的 D840N 预编译包不能用于新批次 sysupgrade。** 它们通常仍按旧的 `kernel1` 槽和拼接 UBI 打包；在 RAM 中能启动只代表内核能运行，不代表该包的升级布局适合本机。请使用本页 Profile 从当前上游源码编译。

---

## 九、桥接模式、NNP 卸载与线路测速

### 9.1 透明桥为什么没有 NNP 加速

本机最终使用的拓扑是：

```text
XG-PON O5 ── pon.510 (VLAN 510) ── br-pon-510 ── lan1.510 (VLAN 510) ── 下游路由器
                                      │
                                      └─ 无 IP、无 DHCP、无 NAT、无 pppd
lan1.100 (VLAN 100) ── 192.168.100.1/24（仅管理）
```

现场只读检查（2027-01-01）：

- `/sys/kernel/debug/nnp/status`：`l2=0`。
- `/sys/kernel/debug/nnp/l2br`：`l2_fdb_installed=0`，只登记了 `br-lan`，没有 `br-pon-510`。
- `nnp_owns_wired_lan_netdev_ex()` 只承认主/从有线 LAN 物理口、GE 口，以及这些物理口上的 802.1Q 子接口；`pon`/`pon.510` 不在其中。
- NNP 的 secondary bridge 注册要求至少 2 个它管理的直接口，或至少 2 个同 VID 子接口。`br-pon-510` 中只有 `lan1.510` 满足，`pon.510` 被排除，因此桥本身不会进入 NNP L2 表。
- 运行参数中没有 L2 桥启用开关；`hw_flow_offload=1` 只对应三层 flowtable 卸载，不能把 PON 桥成员加入 L2 FDB。

因此，在纯透明桥模式下，ONU 既不运行 PPPoE 也不路由 IP，WAN 流量只经过 Linux 软件桥；**NNP 的 L2 与 L3 加速都不参与这条 WAN 转发路径**。这是当前 NNP 驱动/架构的限制，不是本机配置错误，也不建议为了让 `l2_fdb_installed` 变成非 0 而修改桥成员、VLAN 或加载非标准补丁。若需要 NNP 三层卸载，需改为由 ONU 自己拨号/路由；若要在保持透明桥的同时使用 NNP L2，需要上游先实现 PON 成员的 L2 卸载支持。

### 9.2 线路测速

用户在桥接配置下记录的线路测速最高值：

| 设备与软件 | 当前工作方式 | 线路测速最高值 |
| :--- | :--- | ---: |
| Skyworth SK-D840N + ZWRT `r0-6cee6f5` | 透明桥（`br-pon-510`），PPPoE/NAT 不在 ONU 上 | **约 699 Mbps** |
| ZTE ZXHN F7015TV3 + 出厂固件 | 对比设备 | **约 1419 Mbps** |

这是同一线路环境下的用户单点记录，未保存完整的测速服务器、并发流量、多次统计或 A/B 复测条件。两台设备的硬件、软件和默认拨号/路由角色也不同，因此不能把数值差距单独归因于 NNP；但它与“桥接路径没有 NNP 硬件加速”的架构事实一致，至少说明本机在当前透明桥模式下没有达到对比时的线路速度。

---

## 十、参考资料

- 旧批次 D840N 兼容教程：[ttl-flash-sk-d840n.md](ttl-flash-sk-d840n.md)
- 上游 NNP 光口透明桥说明：[ttl-flash-f7005tv3.md](ttl-flash-f7005tv3.md)（当前 NNP 架构下 `br-pon-*` 走标准 Linux 软桥）
- 通用安全须知与分区方案：[docs/flashing/README.md](README.md)
