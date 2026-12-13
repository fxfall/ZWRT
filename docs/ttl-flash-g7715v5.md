# ZTE ZXHN G7715V5 原厂直刷指南与最终实测

**[从原厂系统直接安装 R5-A 的 TTL 操作教程](g7715v5-r5a-migration.md)**

目标布局为 16 MiB 内核和 217 MiB 单 UBI。只需临时启动一次专用 RAM 维护系统，无需安装过渡固件。上游默认 profile 仍只生成 RAM 启动镜像。本页不提供定制固件。

> [!WARNING]
> 本机验证了原厂 U-Boot 引导 RAM、最终布局写入、自动引导与断电冷启动。原厂状态到最终版的完整流程尚未在未改机上从头复测。写入会覆盖两个原厂系统槽和业务区，无法靠切槽恢复。没有本机备份、可用 TTL 和匹配镜像请停止。

## 适用样机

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

<a id="r5a"></a>

## R5-A 实机结果与限制（2026-12-13）

保留起始 23 MiB 的六个分区边界，将 16 MiB 内核移到原厂 `kernel1` 起点 `0x01700000`，从 `0x02700000` 至 NAND 末尾连续分配 217 MiB 给 UBI。原厂 U-Boot 代码仍在，保存启动命令时改写了 `u-boot` 分区内的环境区。原厂两个系统槽均不可再用。

### 实际做了哪些验证

| 项目 | 本机结果 |
| :--- | :--- |
| 内核区 | 128 个物理擦除块，块号 46、102 已坏。迁移前 U-Boot 的 8 MiB 和 15 MiB 读取分别与 Linux 跳坏块数据一致 |
| 写入回读 | Linux 跳块回读内核 SHA-256 匹配。U-Boot 读取 15 MiB 后只校验 FIT 原长，CRC32 为 `3e6bd364`。冷启动后再次回读 FIT 和卷内 SquashFS，SHA-256 均匹配 |
| 根文件系统 | 1,736 个 PEB，1,720 好、16 坏、0 损坏。根卷 308 LEB，数据卷由 17 扩至 1,384 LEB。UBIFS 可写层总量 152.9 MiB，复核时可用 148.1 MiB |
| 自动引导 | 先手动引导验证，后保存环境并执行 reset。另由操作者实际断电 10 秒再上电，无需按键即可进入 R5-A，SSH、LuCI、双卷挂载恢复 |
| 无线 | ath12k 的 `woe_enable=N`。断电后 2.4 GHz 两台、5 GHz 一台客户端先后重新关联，观察期未复现连接触发重启。本次未单独复测无线编辑弹窗 |
| 定制 | 本地构建清单含 317 个软件包。保留猫饭主题修订、ACME、DDNS、Prism 和 EasyTier。未在 R5-A 验收业务转发、组网或证书签发 |

### 已知限制与排查

- **自检分类。** 本机原版 `zwrt-ppu-selftest --quick --json` 报 8 PASS、1 FAIL，失败项为 `2.zfp-wifi-woe-overlay`。脚本从符号链接 `/proc/device-tree` 开始执行 `find`，未找到 `zte,woe-ext-desc-32b`，分类为 `0-woe`。仅在内存中将查找起点改成 `/sys/firmware/devicetree/base` 后，分类为 `ath12k-qcn9224`，9 PASS、0 FAIL。设备脚本未改动。此对照不能证明 WOE 数据通路可用，仍保持关闭。
- **5 GHz 启动。** 曾出现 `Too many open files`，随后 AP 启用并接受关联。还要结合 DFS 等待时间和后续日志判断。未确定该告警的根因。
- **CPU 调频。** 本机没有 cpufreq policy，读取 A53 时钟为 1 GHz。板级 DTS 为 I²C1 释放复用引脚，删除了 CPU OPP 表与 PWM 调压器。LuCI 提示不支持动态调频与该配置相符。
- **尚未覆盖。** PON 注册及业务、外部 2.5G 吞吐、长期负载、同布局 sysupgrade、回退和其他批次均未完成验收。此次文档变更不开放上游刷写能力。

### 无线重启的处理

本机开启 WOE 时曾在客户端连接或打开无线编辑页后重启，串口捕获到 `ath12k_dp_tx_completion_handler` 路径的 kernel panic。最终镜像已内置 `ath12k woe_enable=0`。在启动后检查实际参数：

```sh
cat /sys/module/ath12k/parameters/woe_enable
```

本机输出 `N`。这是兼容性绕行，未证明 WOE 加速路径已修复。若输出不符，保留有线管理和串口日志，先核对固件及模块参数。不要在唯一管理链路为无线时重载驱动。

[历史实验记录与 WOE 排查细节](https://github.com/fxfall/ZWRT/blob/272deb42d7e4c98a90f74d7a5976c7e136acebef/docs/ttl-flash-g7715v5.md) 仅供追溯，其中的分区和写入命令不适用于本教程。
