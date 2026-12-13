# 中兴 G7715V5 原厂系统直刷 R5-A（TTL，217 MiB 单 UBI）

**操作路线**　原厂机备份 → 打断 U-Boot → TFTP 临时启动 NOAUTOATTACH → 写入最终内核和根卷 → 手动验证 → 保存启动命令 → 断电复测。无需先安装其他版本。本文中的 RAM 镜像只在内存中运行，不写入 NAND。

> [!CAUTION]
> 适用于已核对的中国移动版 G7715V5，原厂软件 V3.0.6P2N4、U-Boot 2021.01、ZX279133、512 MiB DDR、256 MiB HeYangTek SPI NAND。仅有一台样机的分步验证和[最终实测](ttl-flash-g7715v5.md#r5a)，尚未用另一台原厂机完整复跑这条直刷路线。
>
> 两个原厂系统槽以及 osgi1、osgi2、plugin_data 都将被覆盖。最后保存环境还会写入引导分区。不要整页复制执行。任何检查不符、命令失败或超时，立即停止，不得强制升级。

## 1. 在原厂状态准备备份和镜像

### 1.1 工具与本机备份

准备稳定电源、USB 转 TTL、直连网线、能提供 TFTP 与 HTTP 服务的电脑。核对实板串口电平和针脚，TX/RX 交叉、共地、不接 VCC。样机为 3.3 V 逻辑、115200 8N1、无流控。开启串口日志，确认能中断自动启动。

先通过本机已有的原厂管理或维护通道导出配置并备份 NAND。若可使用原厂 shell，以 `cat /proc/mtd` 核对下表。没有授权的分区读取通道、未完成离机备份或无法独立引导救援镜像时，到此停止。

| 原厂 Linux 节点（本机） | 分区 | 大小（MiB） | 操作 |
| --- | --- | --- | --- |
| mtd0 | whole flash | 256 | 整片别名，禁止写入 |
| mtd1～6 | u-boot、others、parameter tags、wlan、usercfg、middle | 3、2、2、2、8、6 | 逐一备份，含启动环境、身份及校准 |
| mtd7、8 | kernel1、kernel2 | 各 48 | 逐一备份 |
| mtd9～11 | osgi1、osgi2、plugin_data | 44、44、49 | 逐一备份 |
| mtd12、13 | rootfs1、rootfs2 | 与系统槽重叠 | 不重复计入容量 |

按名称、偏移和尺寸核对，不能仅按编号。用原厂支持的只读导出方式逐个保存 11 个物理分区的主数据，核对设备端与电脑端的长度和 SHA-256，总长应为 268,435,456 字节。另存坏块位置和原环境。保留坏块对应的位置，不可将跳坏块的紧凑文件当作线性分区备份。主数据不含完整 OOB，未验证编程器恢复。备份和日志可能包含身份、密钥及校准信息，不放入网络下载目录。

例如，若已有授权的原厂 SSH shell、设备提供 `dd` 和 `sha256sum`，可在电脑端按下例逐区导出。此例只演示本机原厂表中的 `u-boot`，不假设原厂默认开放 SSH。没有 SSH 时使用可用的原厂维护导出通道，不要将二进制数据直接复制成终端文本。

```sh
umask 077
mkdir -p stock-backup
cd stock-backup
# 将 STOCK_HOST 设为已验证的原厂 SSH 目标。确认设备节点后再执行。
ssh "$STOCK_HOST" 'dd if=/dev/mtd1 bs=131072' > u-boot.main.bin
wc -c u-boot.main.bin
shasum -a 256 u-boot.main.bin
ssh "$STOCK_HOST" 'sha256sum /dev/mtd1'
```

此例长度应为 3,145,728 字节。两个摘要需一致。其余 10 区按表逐个核对节点和输出文件名。命令失败或读数不完整时不要继续。完成后退出备份目录，单独新建下载目录。

### 1.2 只准备最终版的三个文件

上游默认构建只提供 RAM 镜像。此文档 PR 不提供二进制文件和持久化构建补丁。需另行取得同一可信构建的三个文件与校验清单。普通 installer 可能自动挂接 UBI，sysupgrade 包不能从原厂网页直接安装。缺少下列文件请停止。

将下表前三项按短文件名放入电脑的专用下载目录。只向直连设备提供文件，不共享备份目录。以下为基于 `2180cdb82c28ff2ef2654cc4e7cfa3886fae2000` 加本地改动的实测样本。其他构建必须重新计算长度和摘要，并重新确认分区兼容性。

| 文件角色 | 字节数 | SHA-256 |
| :--- | ---: | :--- |
| `r5a-ram.itb`，仅 NOAUTOATTACH | 43,625,956 | `f9fb861bf7fb8d489c04a7872a4e6d8a585835408edc5bd105ab5305912ad4b1` |
| `kernel.itb`，无 initrd 的 FIT | 7,535,148 | `c08ca58430b21400593b55b6ca297d00fb918912121babcdf6c5ed5aa2ddffa9` |
| `rootfs.ubi`，双卷镜像 | 40,632,320 | `c854f38b615543cda92384a3c739b3aaea2bcbd7ec4dcde873789be150a0565b` |
| 卷内 `root.squashfs`，回读基准 | 39,020,544 | `0777b5cc199c561070452e1ae665d643d6fa0ad4ca63dcfeac94dd546daf5709` |

## 2. 在 U-Boot 确认读取能力并启动 RAM

电脑网卡示例为 `192.168.1.100/24`，设备为 `192.168.1.1`。先启动只读 TFTP 服务。原厂机上电，在自动引导倒计时按空格。以下命令在 `=>` 执行，先记录旧环境。

```text
version
bdinfo
printenv ipaddr serverip autostart bootcmd
mtd list
mtd bad kernel1
```

确认原厂 `kernel1` 从 `0x01700000` 开始，长 48 MiB。确认 RAM 下载区 `[0x88000000,0x8a99ade4)` 不与保留区冲突，地址匹配，下载不会自动启动。此时不要保存环境。

如原厂网络参数不同，仅在当前 U-Boot 会话临时设置 `setenv ipaddr 192.168.1.1`、`setenv serverip 192.168.1.100` 和 `setenv autostart no`。请记录原值，禁止在此执行 saveenv。后续临时启动之前需要重启，临时参数会丢失。

**读取这台机器的原厂数据作为基准。** 每次确认读取成功、页数分别为 4096 和 7680，再记录对应 CRC32。这两次都不要执行 bootm。第 3 节将使用维护系统的 Linux 读取结果交叉检查。

```text
mtd read kernel1 0x88000000 0 0x800000
crc32 0x88000000 0x800000
mtd read kernel1 0x88000000 0 0xf00000
crc32 0x88000000 0xf00000
```

本机前 16 MiB 的坏块号为 46、102。其他机器的原厂内容和坏块图不同，不应套用本机 CRC。若 15 MiB 有效读取会越过 16 MiB 内核区，停止。确认读取成功后，下面的 TFTP 下载会覆盖刚才的 RAM 缓冲区。

```text
tftpboot 0x88000000 r5a-ram.itb
crc32 0x88000000 0x299ade4
```

仅本构建应收到 43,625,956 字节、CRC32 为 `9d334e51`。一致后单独执行 `bootm 0x88000000`。等待 `G7715-RAM-NOAUTOATTACH#`。

## 3. 在维护 shell 复核新布局

```sh
cat /proc/cmdline /proc/mtd /proc/mounts
cat /proc/device-tree/zte,flash-layout
ls /sys/class/ubi
for d in /sys/class/mtd/mtd[0-9]*; do
    echo "$d $(cat "$d/name" "$d/offset" "$d/size" "$d/flags" "$d/bad_blocks" "$d/ecc_failures")"
done
mtdinfo -M /dev/mtd6
mtdinfo -M /dev/mtd7
```

- 标记须为 `g7715v5-kernel1-16m-ubi217-v4`。启动参数含 `rdinit=/g7715-migrate-init`，无 `ubi.mtd`。根位于 RAM，`/tmp` 为 tmpfs，UBI 类下仅有 `version`，无闪存挂载。
- 分区共 8 个。mtd0～5 依次为 u-boot、others、parameter tags、wlan、usercfg、middle，合计 23 MiB，均只读。只允许下表两区可写。**原厂 mtd6 是 middle、mtd7 是 kernel1。只有此维护环境中的 mtd6 和 mtd7 才对应下表。**
- 本机页大小 2048 B，擦除块 128 KiB。以分区起点加块内相对偏移对照旧物理坏块图。若内核区超过 7 个坏块、出现不可纠正错误、坏块位置异常或布局不符，停止。

| Linux 节点 | 名称 | 物理范围（不含末端） | 本机坏块 |
| :--- | :--- | :--- | :--- |
| `/dev/mtd6` | kernel | `0x01700000–0x02700000`，16 MiB | 2 / 128 |
| `/dev/mtd7` | ubi | `0x02700000–0x10000000`，217 MiB | 16 / 1736 |

### 对照原厂数据的跳坏块读取结果

在上述 RAM shell 中读取尚未擦写的内核区。确认 `/tmp` 空间充足，逐条执行。示例使用 gzip 尾部的 CRC32，在本机小端 ARM64 上按 32 位十六进制显示。先确认工具可用。

```sh
df -h /tmp
command -v gzip
command -v hexdump
nanddump --bb=skipbad --omitoob -l 0x800000 -f /tmp/k1-8.bin /dev/mtd6
nanddump --bb=skipbad --omitoob -l 0xf00000 -f /tmp/k1-15.bin /dev/mtd6
wc -c /tmp/k1-8.bin /tmp/k1-15.bin
gzip -c /tmp/k1-8.bin | tail -c 8 | hexdump -n 4 -e '1/4 "%08x"'
echo
gzip -c /tmp/k1-15.bin | tail -c 8 | hexdump -n 4 -e '1/4 "%08x"'
echo
cat /sys/class/mtd/mtd6/ecc_failures
```

长度分别为 8,388,608 和 15,728,640 字节，两个 CRC32 必须分别匹配第 2 节在本机记录的值。若工具不可用，可在隔离环境将样本导出到电脑计算标准 CRC32。缺少任一对照、读取出现不可纠正错误或结果不符，停止。此处只检查原始读取，尚未证明新内核能够启动。

## 4. 用有线网络传输至 RAM

电脑在仅含镜像的目录运行 `python3 -m http.server 8771 --bind 192.168.1.100`。以下在 TTL 维护 shell 执行。只有 `lo` 时先加载模块，使用直连千兆口。本机使用 lan3，其他接线先确认接口。

```sh
modprobe npu
modprobe zx279133-ge
ip link show
ip link set lan3 up
cat /sys/class/net/lan3/carrier
```

等到 carrier 为 1 再执行。不要在电脑终端执行以下下载命令。

```sh
ip addr add 192.168.1.1/24 dev lan3
ping -c 3 192.168.1.100
df -h /tmp
wget -O /tmp/kernel.itb http://192.168.1.100:8771/kernel.itb
wget -O /tmp/rootfs.ubi http://192.168.1.100:8771/rootfs.ubi
wc -c /tmp/kernel.itb /tmp/rootfs.ubi
sha256sum /tmp/kernel.itb /tmp/rootfs.ubi
```

逐项核对第 1 节，关闭电脑端临时文件服务。至此可以停止，尚未下发擦写命令。

## 5. 写内核并按逻辑顺序回读

**从这里开始破坏原厂 kernel1。** 仅在第 1～4 节全部通过时执行。在维护 shell 每次只执行一条，紧接着用 `echo $?` 确认返回 0，失败即停。

```sh
flash_erase /dev/mtd6 0 0
nandwrite -p /dev/mtd6 /tmp/kernel.itb
nanddump --bb=skipbad --omitoob -s 0 -l 0x72fa2c -f /tmp/kernel_read.bin /dev/mtd6
wc -c /tmp/kernel_read.bin
sha256sum /tmp/kernel_read.bin /tmp/kernel.itb
cat /sys/class/mtd/mtd6/ecc_failures
```

必须回读 7,535,148 字节，两份 SHA-256 一致，ECC 失败数为 0。普通线性读取会包含坏块，不能代替跳块回读。本机出现可纠正翻转，摘要一致。此时原厂 kernel1 已受破坏，不能假定另一槽一定可启动。

## 6. 写 UBI 并验证根卷

**下一条命令会覆盖 kernel1 尾部、整个 kernel2 和其余三个原厂业务分区。原厂自动引导将失去有效系统槽。** 确认 UBI 仍未挂接。本机工具的 `-s` 需要子页大小参数，不能作为静默选项。

```sh
ubiformat /dev/mtd7 -f /tmp/rootfs.ubi -y
```

立即检查 `echo $?` 为 0，并确认格式化完成。失败时不要继续 attach，旧卷也可能被识别。成功后逐条执行：

```sh
ubiattach /dev/ubi_ctrl -m 7 -d 0
ubinfo -a
head -c 39020544 /dev/ubi0_0 | sha256sum
cat /sys/class/mtd/mtd7/ecc_failures
```

确认 ubi0 对应 mtd7、卷 0 为 rootfs、卷 1 为 rootfs_data，状态均为 OK。回读应匹配第 1 节 **SquashFS** 摘要，不能和 UBI 容器摘要比较。本机实际迁移时先只读挂载检查，完整根卷摘要在冷启动后复核。推荐在此处提前核验。确认无挂载及 ubiblock 占用后执行：

```sh
ubidetach /dev/ubi_ctrl -m 7
sync
reboot -f
```

在 TTL 倒计时按空格，停在 `=>`。若任何验证失败，保留维护环境，不要重启或保存环境。

## 7. 先临时引导，再决定是否保存

U-Boot 仍按原厂名称访问分区。此处必须是 `kernel1`，不能写成 Linux 的 `kernel` 或 `kernel2`。

```text
mtd read kernel1 0x88000000 0x0 0xf00000
crc32 0x88000000 0x72fa2c
```

读取窗口是 15 MiB，CRC32 只覆盖实际 FIT 长度。该构建应为 `3e6bd364`。读取有误或摘要不符不要执行 bootm。匹配后执行 `bootm 0x88000000`，在 Linux 做第 8 节检查。**临时启动失败不得保存环境。**

临时启动确认无误后，正常重启，再次打断自动引导。以下为本机验证过的命令，先检查旧值并在 RAM 设置新值。

```text
printenv bootcmd
setenv bootcmd 'mtd read kernel1 0x88000000 0x0 0xf00000; bootm 0x88000000'
printenv bootcmd
```

分号连接的命令不会在读取失败时自动阻止 bootm。此为本机实测记录，没有验证失败自动回退。确认已备份环境、命令无误且接受失去旧引导目标后，才单独执行 `saveenv`。本机写入 `u-boot` 分区内的环境区，绝对地址为 `[0x280000,0x300000)`。确认写入 OK，再次 `printenv bootcmd`，随后执行 `reset`，本次不按键。

## 8. 验收与回退边界

临时启动、自动重启、正常关机断电再上电后分别核对：

```sh
cat /proc/device-tree/zte,flash-layout
cat /proc/cmdline /proc/mtd
cat /proc/mounts | grep -E ' /rom | /overlay | / '
ubinfo -a
df -h /overlay
cat /sys/module/ath12k/parameters/woe_enable
iw dev
logread | grep -E 'AP-ENABLED|DFS-CAC|panic|watchdog|oom'
```

应看到 R5-A 标记、SquashFS 只读根、UBIFS 可写层、WOE 参数 N。等待 DFS 完成后分别连接双频、访问 LuCI 并打开两频段的编辑窗口。观察有无异常重启。首次进入系统后设置管理密码，按需恢复配置，不要直接覆盖旧布局的系统文件。

若写入后不能启动，保留串口输出，打断自动引导并用第 2 节的专用维护 FIT 重新进入 RAM。只读复查分区、ECC、内核摘要与引导目标。不要反复格式化，不要尝试用旧 bootcmd 恢复已经覆盖的槽。恢复原厂需要这台设备自己的分区备份、坏块图和环境，并需单独制定恢复方案。未演练原厂恢复。
