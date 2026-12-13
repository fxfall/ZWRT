# ZTE ZXHN G7715V5 实体机持久化实现记录与已知问题

同一台中国移动版 G7715V5 先后完成三种布局的持久化验证，均由原厂 U-Boot 直接引导自制 FIT。

| 本地构建 | NAND 布局 | 可写层总量 / 可用 | 已完成的启动验证 |
| :--- | :--- | :--- | :--- |
| R2（2026-12-12） | 仅拆分原 `kernel2`，UBI 32 MiB | 7.5 / 约 7 MiB | 断电冷启动后测试标记保留 |
| [R4（2026-12-13）](#r4-ubi169) | UBI 扩至 169 MiB，覆盖原厂三个业务分区 | 110.0 / 约 105.2 MiB | 写入回读通过，软件重启后自动引导并挂载 UBIFS |
| [R5-A（2026-12-13）](#r5a) | 回收原厂 `kernel1`，单 UBI 217 MiB | 152.9 / 148.1 MiB | 临时启动、保存环境后自动引导、断电 10 秒再上电 |

> [!WARNING]
> **R5-A 已覆盖原厂两个系统槽。不要在 R5-A 上重放 R2 或 R4 的写入命令。**
>
> **存储持久化已完成；无线在关闭 WOE 后已有实测兼容绕行，但尚不能作为全功能稳定固件使用。**
> R2 开启 WOE 时，无线客户端连接、打开无线编辑页均被报告可触发重启。TTL 已捕获 `ath12k_dp_tx_completion_handler` 路径的 kernel panic。2026-12-13 关闭 WOE 后，双频连接与编辑页通过测试，并通过一次正常软件重启回归；加速路径根因仍未修复，不能把 AP 已启用或 WOE 显示 `ready` 当作无线可用。详见[存在的问题](#五存在的问题与尚未验证的功能)。

**首次持久化见第二至四节，R2 → R4 见第六节，R4 → R5-A 见[独立迁移教程](g7715v5-r5a-migration.md)。** 三种布局均基于本地改动。本文只记录实测过程，不包含 DTS、内核配置、镜像构建或升级脚本改动。测试基线的上游 `zte_g7715v5` 仅支持 RAM 启动，不能用普通 sysupgrade 或强制升级跨布局迁移。

## 一、设备与测试基线

| 项目 | 本次测试值 |
| :--- | :--- |
| 机型 | 中国移动版 ZTE ZXHN G7715V5，`vid=115` |
| SoC / RAM | ZX279133，双核 Cortex-A53，512 MiB DDR，`[0x80000000,0xa0000000)` |
| NAND | HeYangTek SPI NAND，256 MiB；擦除块 `0x20000`、页 `0x800`、OOB 256 B |
| 原厂软件 | `V3.0.6P2N4` |
| 原厂 U-Boot | `2021.01 (Oct 30 2024 - 16:40:38 +0800)`，厂商版本 `V3.0.6P1N1` |
| 原厂启动链 | `133s` 安全封装，TTL 显示 `CBC decrypt OK` / `verify OK` |
| 自制固件基线 | `2180cdb82c28ff2ef2654cc4e7cfa3886fae2000`，ZWRT `r0-2180cdb`，Linux `7.3.8` |
| 有线拓扑 | ZX279201 伴随桥连接外部 2.5G 口，另有 3×1G 直连口 |
| 无线 | QCN9224 系列，`ath12k` 识别为 `qcn9274 hw2.0` |

以下分区、坏块、版本与成功记录只针对这一台设备及上述构建。其他批次/运营商需重新核对，不能套用 MTD 编号、坏块位置或镜像长度。

## 二、从 RAM 启动到自动引导

### 2.1 先取得原厂信息与备份

通过原厂系统只读采集分区、槽头、环境与版本信息，保存全部 11 个真实物理分区的主数据备份，逐份核对长度、设备端与电脑端 SHA-256。`whole flash`、`rootfs1/2` 等重叠别名不重复计作额外物理空间。

这些是经驱动 ECC 处理的 MTD 主数据，不含完整 OOB，不等于可直接用于编程器的裸片恢复镜像。身份、光/无线校准、SN、MAC、LOID 和密码相关内容仅本地保存，不附在公开 PR 中。

### 2.2 原厂 U-Boot 可打断，裸 FIT 可以 RAM 引导

TTL 使用已核实的 TX/RX/GND，3.3V 逻辑、115200 8N1、无流控，不接 VCC。本机 `bootdelay=1`，上电时连续回车可停在 `=>`。倒计时末尾显示 `0` 并不代表没有打断窗口。

先记录 `version`、`bdinfo`、`printenv`、`help bootm`、`help mtd` 和 `mtd list`。电脑以 `192.168.1.100` 为测试地址提供 TFTP，FIT 下载至 `0x88000000`，使用 `config-1`：

```text
tftpboot 0x88000000 <本次只读RAM镜像文件名>
bootm 0x88000000#config-1
```

上述是已执行过程的命令形态，不是无需核对即可照抄的刷机脚本。先核对电脑端摘要、下载字节数、RAM 内 CRC 与内存范围，再进行启动；初次 RAM 验证没有保存环境或改写分区。

本次只读 RAM 样本为 `zwrt-zte-zx279133-zte_g7715v5-initramfs.itb`：

- 长度 `20950212` B，即 `0x013facc4`；整文件 CRC32 `04bbc556`。
- SHA-256：`5933c435839099e856887f3f1e840ce4c0d8b1a2607945e9c785c5738b2387e1`。
- FIT 默认配置为 `config-1`；原厂使用的 `conf@133` / `conf@133wifi` 不是这份镜像的配置名。

实机完成 FIT hash 校验、内核解压、initrd/DTB 搬移和 `Starting kernel ...`，进入 Linux 与管理界面。**这一步证实本机原厂 `bootm` 接受无厂商外层签名的自制 FIT。**

内核 load/entry 为 `0x80200000`；本次样本按 ARM64 `image_size` 需预留至 `0x81360000`，FIT 源区为 `[0x88000000,0x893facc4)`。仍需现场核对活动 U-Boot、栈、堆、控制 FDT 与 LMB；本机曾读到 `relocaddr=0x9f687000`。RAM 装载宜使用 `initrd_high=0x8f800000` 限制搬移上限，并以实际输出为准，不能把上限当固定落点或 CMA 分配成功的保证。

### 2.3 将 initramfs 写入 kernel2：先实现半持久化

原 `kernel2` 为 `[0x04700000,0x07700000)`，48 MiB。Linux OOB 只读定位与 U-Boot `mtd bad kernel2` 均记录三个坏块：

| 相对 kernel2 偏移 | 绝对地址 |
| :--- | :--- |
| `0x01e40000` | `0x06540000` |
| `0x024e0000` | `0x06be0000` |
| `0x02b00000` | `0x07200000` |

当次镜像位于首坏块前，按擦除块核对目标范围后，通过 U-Boot `mtd erase/write` 写入该槽开头；回读数据的 CRC32 与电脑端一致，再通过 `mtd read` + `bootm` 成功进入 initramfs。

回读曾放到 `0x89000000`，与约20 MiB的 `0x88000000` 源缓冲重叠，导致比较失效；之后以回读缓冲的独立 CRC 确认写入。**回读缓冲必须按完整长度排除重叠，不能只比较两个起始地址不同。** `mtd write` 当次按页取整到 `0x013fb000`，不应将页对齐与擦除块对齐混为一谈。

### 2.4 绕开 zxboot 选槽，完成自动引导

写入裸 FIT 后，本机原厂 `zxboot` 在 kernel2 找不到厂商 `version header`，判其无效并回退 kernel1。因此，“镜像已经写入 kernel2”并不等于它会被原厂自动选中。

先临时设置并运行直接引导命令，成功后才保存环境，再完成不按键的断电冷启动复核。本机固化的 `bootcmd` 为：

```text
mtd read kernel2 0x88000000 0x0 0x13facc4; bootm 0x88000000
```

FIT 仅有 `config-1`，本机也实测了不带配置后缀时的自动选择。原厂 SPL/U-Boot/EL3 代码与 kernel1 没有替换。

此时实现的是**initramfs 半持久化自动引导**：开机不再依赖 TFTP，但根仍在 RAM，配置、装包与 SSH 密钥不能因此跨重启保存。

本机 `saveenv` 实际擦除 `[0x280000,0x300000)` 四个128 KiB块，环境主数据在 `0x280000`，位于 `u-boot` 分区内。保存环境本身就是闪存写入，不能说“保留原厂引导代码”就等于完全不写该分区。原厂 `zxboot` 启动日志也出现自动保存环境，不能承诺其启动过程绝无写入。

## 三、R2 真持久化适配与编译

### 3.1 外部 bootargs 路线为什么没有采用

测试基线内核为：

```text
CONFIG_CMDLINE="earlycon console=ttyAMA0,115200n8 rootfstype=squashfs ro rootwait"
CONFIG_CMDLINE_FORCE=y
# CONFIG_MTD_CMDLINE_PARTS is not set
```

在 U-Boot 设置测试标记后启动，标记未进入 `/proc/cmdline`，与 `CMDLINE_FORCE=y` 一致。仅给 FIT 配置节点增加 `bootargs`、修改环境 `root=` 或 U-Boot `mtdparts`，不能解决这份内核的根挂载与 Linux 分区问题。只生成裸 FIT + SquashFS 的普通 sysupgrade tar 也不等于完成了持久化适配。

### 3.2 只使用原 kernel2 的 48 MiB

本地 R2 将原 kernel2 拆为以下两个分区，全部边界按 `0x20000` 对齐：

| 分区 | 物理起点 | 大小 | 属性 |
| :--- | :--- | :--- | :--- |
| `kernel1` | `0x01700000` | 48 MiB | 保留迁移前内容，只读 |
| `kernel` | `0x04700000` | 16 MiB | 可写，存放无 initrd 的裸 FIT |
| `ubi` | `0x05700000` | 32 MiB | 可写，存放 UBI 根与 overlay |

其余 `u-boot`、`others`、`parameter tags`、`wlan`、`usercfg`、`middle`、`osgi1`、`osgi2`、`plugin_data` 的偏移、大小和只读属性均保留，总分区数由11变为12。只有 `kernel` / `ubi` 允许写入，不导出可写整片 master。

R2 的 32 MiB UBI 范围内有三个已知坏块；16 MiB kernel 区当次无坏块。UBI 按坏 PEB 管理空间，不采用把裸 SquashFS/JFFS2 强行放在未按擦除块对齐偏移上的方案，也不回收原厂插件分区来扩大容量。

### 3.3 四处适配必须一致

| 本地修改文件 | 已完成的改动 |
| :--- | :--- |
| `target/linux/zte/files/arch/arm64/boot/dts/zte/zx279133-zte-g7715v5.dts` | 增加 `g7715v5-kernel2-16m-ubi32-v1` 布局标记，仅拆分原 kernel2 为可写 kernel/ubi |
| `target/linux/zte/image/boards/community/zte_g7715v5.mk` | 使用 NAND/UBI 打包基类；kernel 上限16 MiB；专用 tar 板名 `zte_g7715v5_k2ubi16_v1` |
| `target/linux/zte/zx279133/config-7.3` | 编入明确的 UBI 根参数，保留 `CMDLINE_FORCE=y` |
| `target/linux/zte/base-files/lib/upgrade/platform.sh` | 在通用 kernel1 分支之前增加 G7715V5 路径，核对布局标记、偏移、容量、擦除块与写保护，再调用标准 NAND helper |

持久化内核命令行为：

```text
earlycon console=ttyAMA0,115200n8 ubi.mtd=ubi ubi.block=0,rootfs root=/dev/ubiblock0_0 rootfstype=squashfs ro rootwait
```

保留 FORCE 是为防止原环境中旧的 `root=/dev/mtdblock12` 覆盖新根参数；这份配置不能直接应用到其他 ZX279133 机型。升级路径必须先识别本布局，否则保留的只读 `kernel1` 标签会使原通用分支拒绝或选错路径。新包使用专用目录/CONTROL 板名，拒绝旧 RAM-only 实验包，不解除 kernel1 写保护。

### 3.4 编译与离线验证

在已有 Linux 构建容器中应用上述本地改动，保留测试基线与选包，执行 `make defconfig`、`make -j6 V=s`，编译成功。无线仍使用该基线的 `ath12k`、QCN9274固件、`wpad` 与只读校准读取脚本，没有把 AP 启用当作驱动验收完成。

产物角色分开：

- **installer initramfs FIT**：首次迁移进入新可写布局的 RAM 系统。
- **持久化 kernel FIT**：kernel + DTB，无 initrd，最终由原厂 U-Boot 直接引导。
- **root.squashfs**：只读根基底。
- **rootfs.ubi**：卷0 `rootfs`（SquashFS）与卷1 `rootfs_data`（UBIFS overlay，autoresize）。
- **sysupgrade tar + metadata**：为后续匹配布局的升级提供内核与根载荷，不是原厂网页升级包。

离线检查覆盖 FIT CRC32/SHA1、DT 12分区/仅两分区可写、根参数、tar 板名与载荷一致性、UBI EC/VID/卷表 CRC，以及恢复的 UBI rootfs 与 SquashFS 字节一致性。升级保护的7项本地模拟测试通过。**这些检查不代替后续实机 sysupgrade 与回退测试。**

## 四、实体机首次安装与持久化验证结果

### 4.1 先运行匹配新布局的 installer

原 RAM-only 系统没有可写 kernel/ubi，不能直接用 `sysupgrade -F` 跳过布局迁移。先经 TTL/TFTP 启动本地 R2 installer，再核对实际 `/proc/mtd`、DT 布局标记、MTD offset/size/flags 与工具。原厂 `ft_board_setup` 可能 fixup DT，必须核对运行态，不能只看离线 DTB。

installer 的 RAM 根不意味着只读：它暴露可写分区，固定根参数还会触发 UBI attach。不能把这种安装镜像与原先11分区全部只读的诊断镜像混用，也不能承诺启动安装器绝无闪存副作用。

### 4.2 在 installer 内完成 kernel 与 UBI 写入

本机确认 Linux `mtd7=kernel`、`mtd8=ubi` 后，将已核对大小和 SHA-256 的两份载荷放入 RAM。以下为**本机已执行的历史命令摘要**，不是其他设备可直接照抄的编号：

```text
flash_erase /dev/mtd7 0 0
nandwrite -p /dev/mtd7 /tmp/kernel.itb
ubiformat /dev/mtd8 -f /tmp/rootfs.ubi
sync
```

`nandwrite -p` 补齐的是 NAND 页，不是擦除块。UBI 采用了解最小 I/O、VID/EC 头与坏 PEB 的 `ubiformat`，没有用 `dd` 或把 kernel+UBI 当作普通连续文件直接覆盖整个 kernel2。不同 NAND 工具的选项、ECC 和跳坏块语义不能互换。

| 本次实际写入的载荷 | 字节数 | SHA-256 |
| :--- | ---: | :--- |
| kernel FIT | `7535472` | `aea16025e5709b5e0484edb7051156cd2b8e3957610429da960bb51399088b37` |
| rootfs UBI | `17039360` | `caa8ebb5b84bdbc548899011a32b21c757c2c45430c8a52eb99277aa712cf2a9` |

UBI 几何为 PEB=131072 B、最小I/O=2048 B、VID偏移2048 B、数据偏移4096 B、LEB=126976 B。本机的3个坏PEB由 UBI/NAND 工具管理。上述文件长度和摘要只识别这一次构建，本页不托管二进制或校准资料。

### 4.3 沿用已保存的直接引导环境

首次 R2 安装没有再次修改 bootcmd 或 saveenv。原命令从 kernel2 起点读约20 MiB，新持久化 FIT 位于同一起点、只有约7.19 MiB，读取长度足够；`bootm` 按 FIT 头解释载荷，多读的 UBI 字节不属于 FIT。

这解释了为什么原厂 U-Boot 仍称目标为 `kernel2`，而新 Linux 将同一区间拆成 `kernel` / `ubi`；两份分区视图不是自动同步的。未来若调整引导长度，应重新核对，不把旧 initramfs 字节数当作所有新 FIT 的固定长度。

### 4.4 已完成的实机持久化闭环

完成首次写入后，正常重启进入持久化 OpenWrt，再创建测试标记并进行断电冷启动；本机操作记录确认标记仍保留。刷后独立只读检查也确认新根参数、12分区、UBI卷与实际挂载：

```text
/dev/root /rom squashfs ro,...
/dev/ubi0_1 /overlay ubifs rw,...
overlayfs:/overlay / overlay rw,...
```

因此，**已经实现独立 NAND 启动和配置持久化，不再是仅把 initramfs 放进 NAND 的半持久化。** SSH 主机密钥等文件已存放在 overlay 上。该结论来自已执行过程及刷后结果，不是仅凭编译成功或存在 sysupgrade 文件得出。

本机 UBI 报告253个好PEB、3个坏PEB、0个损坏PEB；MTD不可纠正ECC错误计数为0。`rootfs_data` 分配84个LEB，扣除UBIFS开销后 `df` 显示 overlay 总量约7.5 MiB、可用约7 MiB。32 MiB UBI 不能全部当作可装软件容量。

## 五、存在的问题与尚未验证的功能

### 5.1 WOE 开启时无线收发导致 kernel panic

无线客户端连接、打开无线编辑页均被报告可触发重启。TTL 多次捕获：

```text
pc : ath12k_dp_tx_completion_handler+0x450/0xebc [ath12k]
Call trace:
 ath12k_dp_tx_completion_handler
 ath12k_dp_service_srng
 ath12k_pci_hif_resume
 __napi_poll
 net_rx_action
 ...
Kernel panic - not syncing: Oops: Fatal exception in interrupt
Rebooting in 3 seconds..
```

这是内核崩溃后的整机重启，不是正常无线 reload。设备上的 `ath12k`、`mac80211`、`cfg80211`、`compat` 模块均与本次包内文件摘要一致；构建模块与包内剥离模块的 `.text` 也一致。反汇编对应 TX 完成内联路径中访问 `skb_cb->vif` / link 的非法指针，**尚未确定元数据损坏来源**。

需要继续排查 TX 完成队列归属、skb 控制区/生命周期、WOE 与普通发送路径交界。不能据这段栈就认定 WOE 是唯一根因，也不能把关闭加速当作根因修复，或通过简单判空掩盖异常。`memory type 10 not supported`、`failed to parse tlv -22`、debugfs重复等可见警告也不能替代该 panic 的具体定位。

双频 AP 曾分别以2.4GHz/20MHz和5GHz/160MHz启用，WOE也有 `ready` 状态，但客户端接入会重启，故当时无线功能验收不通过；后续关闭 WOE 的实测结果见下一节。后续必须验证接入、双向流量、断连重连与长期稳定，不能只检查AP存在；不要通过关闭panic/看门狗掩盖异常或反复制造相同崩溃。

### 5.2 关闭 WOE 的兼容绕行及重启验证（2026-12-13）

本机 PCI ID 为 `17cb:1109`，驱动自报 `qcn9274 hw2.0`；[Linux Wireless 官方文档](https://wireless.docs.kernel.org/en/latest/en/users/drivers/ath12k.html)列出该硬件的 ath12k 支持。当前故障不能简单解释为缺少芯片驱动支持。继续使用原 R2 内核与原有配套模块、固件和校准数据，没有换用其他平台的二进制模块。

WOE 是本平台的无线数据通路硬件加速。关闭它后仍由 ath12k 提供无线功能，相关数据走普通处理路径；可能增加 CPU 占用、降低高负载吞吐，不会因此关闭无线加密或 Wi-Fi 协议能力，也没有关闭有线 NPU 或全局流量卸载。

#### 先做当前启动内的对照

在有线 SSH 管理可用、允许短时断无线的维护窗口执行。`woe_enable` 是加载时只读参数，不能通过修改 sysfs 或仅 `wifi reload` 改变。先确认当前镜像提供该参数并备份配置；本机使用以下命令成功卸载、加载同一份模块：

```sh
cat /sys/module/ath12k/parameters/woe_enable
cat /proc/sys/kernel/random/boot_id
wifi down
sleep 3
/sbin/rmmod ath12k &&
    /sbin/insmod /lib/modules/$(uname -r)/ath12k.ko woe_enable=0 &&
    wifi up
cat /sys/module/ath12k/parameters/woe_enable
```

本机参数由 `Y` 变为 `N`，boot ID 未变化，双频 AP 重新建立。若卸载/加载失败，应停止并保留日志，不强制卸载或继续套用后续结果。这里只在已有模块支持该参数的本地 R2 构建验证，不保证其他版本具有同样接口。

用户分别连接 `ZWRT-2G`、`ZWRT-5G` 并打开无线编辑页，确认不再重启；独立采集观察到两频先后有已认证客户端和双向数据。由此确认禁用 WOE 是本机经过初步实测的兼容绕行，而非仅凭 AP 启动推测。

#### 保存参数，再验证正常重启

原 `/etc/modules.d/ath12k` 只有一行 `ath12k`。先将原文件备份到电脑，再将其改为：

```text
ath12k woe_enable=0
```

仅在核对原文件确实为上述单行形式后，本机使用以下写法保存；若已有其他参数或内容，不应整文件覆盖：

```sh
printf 'ath12k woe_enable=0\n' > /etc/modules.d/ath12k
sync
reboot
```

这是 overlay 上的持久配置写入，不是刷固件或改写裸 MTD/分区。设备恢复后检查：

```sh
cat /etc/modules.d/ath12k
cat /sys/module/ath12k/parameters/woe_enable
cat /proc/sys/kernel/random/boot_id
uptime
iw dev
```

本机实际验证结果：

| 检查项 | 结果 |
| :--- | :--- |
| 正常软件重启 | boot ID 变化，确认进入新一次启动 |
| 模块加载配置 | 保持 `ath12k woe_enable=0` |
| 启动后运行参数 | `N`，无需手动重新加载 |
| 双频 AP | 2.4 GHz 信道1/20 MHz、5 GHz 信道36/160 MHz恢复 |
| 客户端及编辑页 | 用户复测双频连接、访问管理地址和无线编辑页均正常，无再次重启；采集也观察到认证及双向数据 |

**关闭 WOE 的持久配置已通过一次正常软件重启回归。** 本轮不是断电冷启动、长时间压力或满速吞吐验收，也不能证明 WOE 本体或其与其他模块交互中的具体哪一处是根因。未通过重新开启 WOE 反复制造 panic；原加速路径仍待独立修复。

若后续升级重建模块加载文件，需再次核对该参数。未来修复加速路径后，可在维护窗口恢复备份中的原文件，并重新加载模块或重启；仅恢复文件不会改变当前运行参数。恢复 WOE 可能重现原崩溃，不作为当前使用建议。

### 5.3 R2 其他功能的检查边界

| 项目 | 已观察结果 | 尚未完成 |
| :--- | :--- | :--- |
| LAN2 | 1000 Mbps Full，自协商及SSH管理链路可用 | 全负载/长期吞吐 |
| LAN1 | 伴随芯片内部固定10 Gbps链路为up | 外部2.5G口实际协商与吞吐；内部速率不能替代外部实测 |
| LAN3/4 | 设备接口存在，检查时无carrier | 逐口插线及收发 |
| PON | 状态和DDM可读，检查时LOS=1、XGPON O1 | OLT注册、认证与业务收发；无光状态不能直接判驱动损坏 |
| WAN / Internet | 检查时未建立WAN或默认路由 | IPv4/IPv6互联网、NAT及加速流量 |
| 内存/温度 | 采样时可用内存约104 MiB、CMA总96 MiB，SoC约55°C，无OOM | 长时间无线/网络负载下的内存与稳定性 |
| sysupgrade | 本地布局检查和离线保护测试已通过 | 再次升级、保留配置升级及相应回退 |

### 5.4 R2 回退与上游合入状态

原厂 kernel1、身份和校准分区仍保留，但首次R2写入已替换kernel2中的旧initramfs。将bootcmd设成旧字符串并不能恢复已被替换的内容；回到半持久化需要重新装载/恢复原RAM镜像，返回原厂则依赖可用TTL、原厂槽及可恢复环境。没有含OOB的完整裸片恢复能力，不能承诺“断电即可100%无损回原厂”。

**实体机持久化过程已完成；关闭 WOE 后的双频连接、编辑页和一次正常重启回归已通过，尚未完成无线长稳、完整功能与后续升级/回退验收。** 本文只记录本地验证结果，持久化适配代码和无线驱动修复需分别审查。

原厂备份、源码构建配置、固件、完整日志和身份/校准数据均本地保存；公开记录仅包含必要的脱敏结果。后续代码适配与驱动修复遵守[新机型与 PR 规范](new-device-and-pr-guide.md)。

<a id="r4-ubi169"></a>

## 六、从 R2 迁移至 R4，扩容至 169 MiB UBI（2026-12-13）

> [!WARNING]
> 本机直接由 R2 迁移至 R4。格式化新 UBI 会同时清除 R2 根文件系统、可写层及原厂 `osgi1`、`osgi2`、`plugin_data`。即使尚未写入新内核，原 R2 也已无法正常引导。保留 `kernel1` 不保证能恢复原厂业务。迁移前应备份配置和所有受影响区域，核验备份可读性，确保 TTL 可打断引导且匹配的 RAM 镜像能独立启动。

### 6.1 扩容边界与版本隔离

R2 的可写层只有约 7.5 MiB。R4 保持内核起点、大小及 UBI 起点不变，将原 UBI 后面三个连续分区并入同一片 UBI。容量为 `32 + 44 + 44 + 49 = 169 MiB`。删除旧分区节点，避免同一区域出现重叠的 MTD 设备。

| 本机 R4 分区 | 物理范围（左闭右开） | 大小 | 权限 |
| :--- | :--- | ---: | :--- |
| mtd0～5，含引导、参数、无线校准及用户配置 | `[0x00000000, 0x01700000)` | 合计 23 MiB | 各分区独立保留，只读 |
| mtd6 `kernel1` | `[0x01700000, 0x04700000)` | 48 MiB | 只读 |
| mtd7 `kernel` | `[0x04700000, 0x05700000)` | 16 MiB | 可写 |
| mtd8 `ubi` | `[0x05700000, 0x10000000)` | 169 MiB | 可写 |

本地 R4 沿用第一节源码基线，DT 布局标记为 `g7715v5-kernel2-tail-16m-ubi169-v3`，升级镜像板名为 `zte_g7715v5_k2tail_ubi169_v3`，兼容版本为 `3.0`。升级保护已离线验证拒绝旧布局。R2 与 R4 的 `mtd8` 编号相同、长度不同，必须核对实际偏移和长度。

### 6.2 通过 TTL 启动专用 RAM 维护环境

以下为本机操作记录。先备份 R2 配置、可写层及分区，保留此前的原厂备份。串口使用 115200 8N1，打断自动引导后用 `bdinfo` 和 `printenv` 确认内存范围、网络及原启动命令。电脑通过 TFTP 提供 R4 **NOAUTOATTACH** 镜像，临时文件名为 `r4-ram.itb`。

1. 在 U-Boot 执行 `tftpboot 0x88000000 r4-ram.itb`。本机收到 43,627,616 字节，执行 `crc32 0x88000000 0x299b460` 得到 `cae5298e`。校验一致后才执行 `bootm 0x88000000`。未执行 `saveenv`。
2. TTL 显示 `G7715-RAM-NOAUTOATTACH#`。专用入口跳过 preinit、procd 和自动加载模块。普通 installer 带自动 attach 参数，不能代替该维护镜像。
3. 在维护 shell 中逐项检查运行态，先不 attach UBI。

```sh
cat /proc/cmdline /proc/mounts /proc/mtd
cat /proc/device-tree/zte,flash-layout
ls /sys/class/ubi/
for d in /sys/class/mtd/mtd[0-9]*; do
    echo "$d $(cat "$d/name" "$d/offset" "$d/size" "$d/flags" "$d/bad_blocks" "$d/ecc_failures")"
done
```

本机 `rdinit=/g7715-migrate-init`，无 `ubi.mtd`，根为 RAM rootfs，`/tmp` 为 tmpfs，UBI 类下只有 `version`。共 9 个分区，mtd0～6 的 flags 为 `0x0`，仅 mtd7、mtd8 为 `0x400`。两者坏块数分别为 0 和 15，后者与旧四区的 `3 + 5 + 4 + 3` 一致。**若已出现 ubiN、闪存挂载、分区不符、不可纠正 ECC 错误或坏块异常，停止迁移。**

### 6.3 传输与写入前核验

维护环境初始仅有 `lo`。本机依次执行 `modprobe spi-zx279133-ssp`、`modprobe zx279201`、`modprobe npu vlan_offload=1`、`modprobe zx279133-ge`。启用直连千兆口后，通过 `carrier=1` 和 `1000Mbps/Full` 确认实际接线为 `lan3`。在 RAM 中临时配置地址，经有线 HTTP 下载内核和 UBI 镜像到设备的 `/tmp`。TTL 负责控制，文件走网线。

本次构建的校验值如下。重新编译后应使用对应产物清单，不应照搬长度或摘要。

| 对象 | 字节数 | SHA-256 |
| :--- | ---: | :--- |
| NOAUTOATTACH FIT | 43,627,616 | `31e1006b14cdfaa936965995148c53713f92520feb543090df0d624aa4a67f85` |
| `kernel.itb` | 7,535,232 | `8db5f8bf4eea629f62efa74d6e1b000199846137e22b57257e19310a60d4fbab` |
| `rootfs.ubi` | 40,632,320 | `b1d7ebe6d9d1396ceb4e7680695d3154f01e68a677260f3a76a158542901f90c` |
| 卷内 SquashFS | 39,020,544 | `6f3392d8f6d810882b1bf890f6c0407d816945988d938bc8622095fd16212f2f` |

设备端 `sha256sum /tmp/kernel.itb /tmp/rootfs.ubi` 与电脑端逐项一致。另用 `sha256sum /dev/mtd[0-6] > /tmp/protected.sha` 记录迁移前基线，在电脑端保留串口记录。摘要只用于比对，不能代替备份。

### 6.4 分阶段写入与回读

**以下为本机破坏性操作摘要，不能整段照抄。** 每阶段均检查返回值和回读结果，任何异常都应留在 RAM 环境排查，不能继续擦写或重启。

1. **先写 mtd8。** 使用 `ubiformat /dev/mtd8 -s 2048 -O 2048 -f /tmp/rootfs.ubi -y -q`，返回 0 后执行 `ubiattach /dev/ubi_ctrl -m 8 -d 0` 和 `ubinfo -a`。确认 `ubi0` 对应 mtd8，卷 0 为 `rootfs`，卷 1 为 `rootfs_data`，状态均为 OK。
2. **回读根文件系统。** 执行 `head -c 39020544 /dev/ubi0_0 | sha256sum`，结果与上表 SquashFS 一致。UBI 包含擦除计数、卷表和对齐填充，不能用整份 `rootfs.ubi` 的摘要比对逻辑卷。校验后执行 `ubidetach /dev/ubi_ctrl -m 8`。
3. **再写 mtd7。** 本机内核区无坏块。依次执行 `flash_erase -q /dev/mtd7 0 0`、`nandwrite -q -p /dev/mtd7 /tmp/kernel.itb`。按未补齐的原始长度执行 `head -c 7535232 /dev/mtd7 | sha256sum`，与 FIT 摘要一致。
4. **重启前复核。** `sha256sum -c /tmp/protected.sha` 七项均为 OK，所有 MTD 的 ECC 失败计数均为 0。随后执行 `sync` 和 `reboot -f`。沿用第 4.3 节的原厂 U-Boot 直接引导配置，未改启动环境。以后内核变大时仍需核对固定读取长度。

### 6.5 重启及实机验收

串口确认自动引导至 `R4-UBI169-WOE-OFF-20261213`，根设备为 `/dev/ubiblock0_0`，`/dev/ubi0_1` 挂载至 `/overlay`。重启后再次读取 mtd0～6，七份 SHA-256 均与迁移前一致。此次未导入 R2 配置。

| 检查项 | 实测结果 |
| :--- | :--- |
| NAND / UBI | 1,352 个 PEB 中有 1,337 个好块、15 个坏块、0 个损坏块。保留 25 个 PEB 用于坏块处理 |
| 卷分配 | 每个 LEB 为 124 KiB。`rootfs` 占 308 LEB，`rootfs_data` 从 17 自动扩至 1,000 LEB，约 121.1 MiB |
| 用户可写空间 | 扣除 UBIFS 开销及预留空间后，`df -h /overlay` 显示总量 110.0 MiB、可用约 105.2 MiB。卷已分配完毕时 `ubinfo` 剩余 0 LEB 属正常现象 |
| 有线与管理 | LAN3 千兆全双工，猫饭主题登录页和 LuCI 管理界面可访问 |
| 双频无线 | `woe_enable=N`。2.4 GHz 信道 1、20 MHz，5 GHz 信道 36、160 MHz。5 GHz 约 60 秒 DFS 检测通过。两频段均观察到已认证客户端和收发计数 |
| 无线编辑 | 分别打开并关闭两个 SSID 的编辑窗口，未保存设置。检查前后启动 ID 相同，未复现第 5.1 节的重启 |
| 可选插件 | Prism 识别 Mihomo 1.10.0，默认配置检查通过，临时实例版本 API 正常。EasyTier 2.6.4 核心及 CLI 本地 RPC 查询成功。ACME、DDNS 页面可加载 |

Prism 和 EasyTier 检查结束后仍为禁用状态。未验证实际代理转发、跨节点组网、证书签发或 DNS 更新。无线初始化仍有 ath12k 警告，关闭 WOE 只验证了兼容绕行。本次 R4 未做断电冷启动、长时间负载、再次 sysupgrade 或回退验证。原厂业务区已被覆盖，仅恢复旧启动命令无法回退。

<a id="r5a"></a>

## 七、R5-A 实机结果与限制（2026-12-13）

本机从 R4 迁移到 R5-A。保留起始 23 MiB 的六个分区边界，将 16 MiB 内核移到原厂 `kernel1` 起点 `0x01700000`，从 `0x02700000` 至 NAND 末尾连续分配 217 MiB 给 UBI。原厂 U-Boot 代码仍在，保存启动命令时改写了 `u-boot` 分区内的环境区。原厂备用槽及 R4 的旧内核、根卷均不再保留。

### 7.1 实际做了哪些验证

| 项目 | 本机结果 |
| :--- | :--- |
| 内核区 | 128 个物理擦除块，块号 46、102 已坏。迁移前 U-Boot 的 8 MiB 和 15 MiB 读取分别与 Linux 跳坏块数据一致 |
| 写入回读 | Linux 跳块回读内核 SHA-256 匹配。U-Boot 读取 15 MiB 后只校验 FIT 原长，CRC32 为 `3e6bd364`。冷启动后再次回读 FIT 和卷内 SquashFS，SHA-256 均匹配 |
| 根文件系统 | 1,736 个 PEB，1,720 好、16 坏、0 损坏。根卷 308 LEB，数据卷由 17 扩至 1,384 LEB。UBIFS 可写层总量 152.9 MiB，复核时可用 148.1 MiB，比 R4 多约 42.9 MiB 可用空间 |
| 自动引导 | 先手动引导验证，后保存环境并执行 reset。另由操作者实际断电 10 秒再上电，无需按键即可进入 R5-A，SSH、LuCI、双卷挂载恢复 |
| 无线 | ath12k 的 `woe_enable=N`。断电后 2.4 GHz 两台、5 GHz 一台客户端先后重新关联，观察期未复现连接触发重启。编辑弹窗回归见 R4 记录 |
| 定制 | R4 和 R5-A 构建清单包含相同的 317 个包及版本。保留猫饭主题修订、ACME、DDNS、Prism 和 EasyTier。未在 R5-A 验收业务转发、组网或证书签发 |

### 7.2 容易误判的现象

- **自检分类。** 本机原版 `zwrt-ppu-selftest --quick --json` 报 8 PASS、1 FAIL，失败项为 `2.zfp-wifi-woe-overlay`。脚本从符号链接 `/proc/device-tree` 开始执行 `find`，未找到 `zte,woe-ext-desc-32b`，分类为 `0-woe`。仅在内存中将查找起点改成 `/sys/firmware/devicetree/base` 后，分类为 `ath12k-qcn9224`，9 PASS、0 FAIL。设备脚本未改动。此对照不能证明 WOE 数据通路可用，仍保持关闭。
- **5 GHz 启动。** 曾出现 `Too many open files`，随后 AP 启用并接受关联。还要结合 DFS 等待时间和后续日志判断。未确定该告警的根因。
- **CPU 调频。** 本机没有 cpufreq policy，读取 A53 时钟为 1 GHz。板级 DTS 为 I²C1 释放复用引脚，删除了 CPU OPP 表与 PWM 调压器。LuCI 提示不支持动态调频与该配置相符。
- **尚未覆盖。** PON 注册及业务、外部 2.5G 吞吐、长期负载、同布局 sysupgrade、回退和其他批次均未完成验收。此次文档变更不开放上游刷写能力。
