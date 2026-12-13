# G7715V5 从 R4 迁移至 R5-A 的 TTL 操作教程

目标是在同一片 256 MiB SPI NAND 上得到 217 MiB 单 UBI。本机最终 `/overlay` 为 152.9 MiB，复核时可用 148.1 MiB。[完整实测记录与已知问题](ttl-flash-g7715v5.md#r5a)。

> [!CAUTION]
> 仅验证过一台中国移动版 G7715V5（ZX279133、512 MiB DDR、HeYangTek NAND、原厂 U-Boot 2021.01）。起点为已能正常引导的本地 R4。**原厂系统、R2、其他机型或不同 NAND 不可直接套用。**
>
> 本文不提供二进制固件。上游默认 profile 仍为 RAM-only。缺少相互匹配的 R5-A 维护镜像、内核、UBI 及可信校验清单时，在此停止。不能用普通 installer、R4 维护镜像、网页升级或强制 sysupgrade 代替。
>
> 写入内核会破坏原厂备用槽，格式化 UBI 会覆盖当前 R4。保存启动环境还会写入 mtd0。不要把整页命令一次粘贴执行。每条命令结束后等待提示符，失败、超时或结果不符立即停止。

## 1. 先在 R4 备份，准备独立救援

1. 准备稳定供电、隔离的有线网络、串口日志、已验证可启动的 R4 救援镜像和匹配的 R4 内核、UBI。确认能中断自动引导。串口为 115200 8N1，按实板确认电平和针脚，共地、交叉连接收发线，不接 VCC。
2. 在 R4 执行以下命令。将备份、分区表、已有原厂各区主数据、坏块图和本机环境备份复制到电脑，核对大小及 SHA-256 并检查归档可打开。另存需要保留的插件数据。备份可能含密钥，不得上传。没有可用的本机备份和救援路径就不要继续。

```sh
cat /proc/mtd
cat /proc/device-tree/zte,flash-layout
sysupgrade -b /tmp/r4-config.tar.gz
tar -czf /tmp/r4-upper.tar.gz -C /overlay upper
sha256sum /tmp/r4-config.tar.gz /tmp/r4-upper.tar.gz
```

在 R4 运行时还要为下一节保留读取基准。先确认 `mtd0=u-boot`、`mtd6=kernel1`（48 MiB），再在设备执行下列只读采集。将输出文件一并备份到电脑，核对两个样本分别为 8,388,608 和 15,728,640 字节。含原厂数据的样本禁止放进下载目录。

```sh
df -h /tmp
mtdinfo -M /dev/mtd6
nanddump --bb=dumpbad --omitoob -f /tmp/r4-uboot.bin /dev/mtd0
nanddump --bb=skipbad --omitoob -l 0x800000 -f /tmp/k1-8.bin /dev/mtd6
nanddump --bb=skipbad --omitoob -l 0xf00000 -f /tmp/k1-15.bin /dev/mtd6
wc -c /tmp/r4-uboot.bin /tmp/k1-8.bin /tmp/k1-15.bin
sha256sum /tmp/r4-uboot.bin /tmp/k1-8.bin /tmp/k1-15.bin
```

电脑端在备份目录计算 CRC32：

```sh
python3 -c 'import pathlib,zlib; [print(f, "%08x" % zlib.crc32(pathlib.Path(f).read_bytes())) for f in ("k1-8.bin","k1-15.bin")]'
```

### 准备本次镜像

将下表前三项按短文件名放入电脑的专用下载目录。只向直连设备提供文件，不共享备份目录。以下为基于 `2180cdb82c28ff2ef2654cc4e7cfa3886fae2000` 加本地改动的实测样本。其他构建必须重新计算长度和摘要，并重新确认分区兼容性。

| 文件角色 | 字节数 | SHA-256 |
| :--- | ---: | :--- |
| `r5a-ram.itb`，仅 NOAUTOATTACH | 43,625,956 | `f9fb861bf7fb8d489c04a7872a4e6d8a585835408edc5bd105ab5305912ad4b1` |
| `kernel.itb`，无 initrd 的 FIT | 7,535,148 | `c08ca58430b21400593b55b6ca297d00fb918912121babcdf6c5ed5aa2ddffa9` |
| `rootfs.ubi`，双卷镜像 | 40,632,320 | `c854f38b615543cda92384a3c739b3aaea2bcbd7ec4dcde873789be150a0565b` |
| 卷内 `root.squashfs`，回读基准 | 39,020,544 | `0777b5cc199c561070452e1ae665d643d6fa0ad4ca63dcfeac94dd546daf5709` |

## 2. 在 U-Boot 确认读取能力并启动 RAM

电脑网卡示例为 `192.168.1.100/24`，设备为 `192.168.1.1`。先启动只读 TFTP 服务。重启 R4，在自动引导倒计时按空格。以下命令在 `=>` 执行，先记录旧环境。

```text
bdinfo
printenv ipaddr serverip autostart bootcmd
mtd list
mtd bad kernel1
```

确认原厂 `kernel1` 从 `0x01700000` 开始，长 48 MiB。确认 RAM 下载区 `[0x88000000,0x8a99ade4)` 不与保留区冲突，地址匹配，下载不会自动启动。此时不要保存环境。

**先验证本机跳坏块语义。** 使用第 1 节的两份本机 CRC32。分别比对以下结果，不启动读出的原始数据。

```text
mtd read kernel1 0x88000000 0 0x800000
crc32 0x88000000 0x800000
mtd read kernel1 0x88000000 0 0xf00000
crc32 0x88000000 0xf00000
```

本机前 16 MiB 的坏块号为 46、102，实测 CRC32 分别为 `7187b462`、`87361ceb`。**这些值取决于原厂内容，其他设备要与自己的 Linux 结果比较。** 若读取失败、跳块不一致或 15 MiB 有效读取会跨出 16 MiB 窗口，停止。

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
- 分区共 8 个。mtd0～5 依次为 u-boot、others、parameter tags、wlan、usercfg、middle，合计 23 MiB，均只读。只允许下表两区可写。**旧 R4 中的 mtd7 是内核，新布局中的 mtd7 是 UBI。**
- 本机页大小 2048 B，擦除块 128 KiB。以分区起点加块内相对偏移对照旧物理坏块图。若内核区超过 7 个坏块、出现不可纠正错误、坏块位置异常或布局不符，停止。

| Linux 节点 | 名称 | 物理范围（不含末端） | 本机坏块 |
| :--- | :--- | :--- | :--- |
| `/dev/mtd6` | kernel | `0x01700000–0x02700000`，16 MiB | 2 / 128 |
| `/dev/mtd7` | ubi | `0x02700000–0x10000000`，217 MiB | 16 / 1736 |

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

**从这里开始破坏原厂 kernel1。** 仅在第 3 节全部通过时执行。在维护 shell 每次只执行一条，每步检查退出码，失败即停。

```sh
flash_erase /dev/mtd6 0 0
nandwrite -p /dev/mtd6 /tmp/kernel.itb
nanddump --bb=skipbad --omitoob -s 0 -l 0x72fa2c -f /tmp/kernel_read.bin /dev/mtd6
wc -c /tmp/kernel_read.bin
sha256sum /tmp/kernel_read.bin /tmp/kernel.itb
cat /sys/class/mtd/mtd6/ecc_failures
```

必须回读 7,535,148 字节，两份 SHA-256 一致，ECC 失败数为 0。普通线性读取会包含坏块，不能代替跳块回读。本机出现可纠正翻转，摘要一致。尚未写 mtd7 时旧 R4 的内核及根卷仍在。

## 6. 写 UBI 并验证根卷

**下一条命令会覆盖 R4。完成新启动目标验证前，旧自动引导已不可用。** 确认 UBI 仍未挂接。本机工具的 `-s` 需要子页大小参数，不能作为静默选项。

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

U-Boot 仍按原厂名称访问分区。此处必须是 `kernel1`，不能写成 Linux 的 `kernel` 或旧 `kernel2`。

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

分号连接的命令不会在读取失败时自动阻止 bootm。此为本机实测记录，没有验证失败自动回退。确认已备份环境、命令无误且接受失去旧引导目标后，才单独执行 `saveenv`。本机写入 mtd0 内的 `[0x280000,0x300000)`。确认写入 OK，再次 `printenv bootcmd`，随后执行 `reset`，本次不按键。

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

若已覆盖 R4，改回旧 bootcmd 无法恢复数据。需通过 TTL/TFTP 进入匹配的 R4 NOAUTOATTACH，重新核对 R4 分区后重建内核和根卷，再恢复匹配的引导目标及配置。此操作也不会还原原厂备用槽和业务分区。没有完整 OOB 备份和恢复演练，不能承诺恢复原厂。
