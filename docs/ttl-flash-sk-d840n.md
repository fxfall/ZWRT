# Skyworth SK-D840N（中国移动无 Wi-Fi 光猫）TTL 刷机教程

- **适用机型**：Skyworth SK-D840N（中国移动，`vid=5` / `TDY0A`，无 Wi-Fi）— **已实测（#41）**
- **Target Profile**：`skyworth_sk-d840n`
- **硬件规格**：`ZX279133`（双核 A53）、512 MiB DDR、256 MiB SPI-NAND（多批次兼容 `GD5F2GM7UExxG` / `Unim` / `Winbond`）、10G XG-PON/GPON/10G-EPON + 1× 2.5G (`RTL8226`/`RTL8221B`) + 3× 1G + 双 USB
- **引导特点**：**`zxboot-ubi` 零环境变量修改方案**，原厂 `U-Boot 2021.01-svn308776` 自动跳过已格为 UBI 的 `kernel0` 并直启 `kernel1`（固定 `bootm 0x880001e0#conf@133`）

---

## 一、所需固件文件

| 用途 | 文件名 |
| :--- | :--- |
| **1. 内存引导包**（放进 TFTP 目录） | `immortalwrt-zte-zx279133-skyworth_sk-d840n-initramfs.itb` |
| **2. 正式持久化包**（在内存版中刷入） | `immortalwrt-zte-zx279133-skyworth_sk-d840n-squashfs-sysupgrade.bin` |

---

## 二、硬件连接与网络准备

1. **TTL 串口接线**：`3.3V` USB-TTL（严禁接 `VCC`），参数 **`115200 8N1`**，流控 `None`。
2. **电脑网络配置**：静态 IP `192.168.1.100/24`（网关 `192.168.1.1`），启动 TFTP 服务端并放行 UDP 69 端口。
3. **网口连接**：网线直连电脑与光猫 2.5G 网口（如该口在 U-Boot 下无响应，可依次切换其他 LAN 口）。

> [!NOTE]
> 本机型与 SG350H 同属免改环境变量的 `zxboot-ubi` 方案，但仓库暂未保存 SK-D840N 专属的实机 U-Boot 中断键位与默认 TFTP 网口实录；中断 U-Boot 时请依次尝试通电连按回车 / 空格 / `Ctrl+C`，并以 `printenv` 实际输出为准。

---

## 三、TTL + TFTP 刷机步骤

### 第 1 步：中断进入 U-Boot 并 TFTP 引导内存版

进入 U-Boot 命令行后执行（无需 `saveenv`）：

```text
setenv ipaddr 192.168.1.1
setenv serverip 192.168.1.100
tftpboot 0x88000000 immortalwrt-zte-zx279133-skyworth_sk-d840n-initramfs.itb
bootm 0x88000000#conf@133
```

### 第 2 步：备份原厂只读与校准分区

进入内存版 ImmortalWrt（`http://192.168.1.1`，`root` 无密码）后，请务必先备份全部 6 个原厂只读分区（见第四节）。

> [!TIP]
> **多批次 SPI-NAND 提示**：SK-D840N 存在 `GD5F2GM7UExxG`、`Unim`、`Winbond` 等多批次闪存颗粒差异，首次刷机前请留存完整只读分区或编程器备份。

### 第 3 步：刷入正式持久化固件

通过 LuCI（**系统 → 备份与升级**，取消勾选“保留配置”）或命令行执行：

```bash
sysupgrade -n /tmp/immortalwrt-zte-zx279133-skyworth_sk-d840n-squashfs-sysupgrade.bin
```

升级脚本将自动写入 `kernel1`（`32 MiB @ 0x02200000`）并建立 `196 MiB` 跨段拼接动态 UBI（`ubiconcat0` `32M @ 0x00200000` + `ubiconcat1` `164M @ 0x05c00000`）。重启后原厂 `zxboot` 会自动跳过 `kernel0` 并从 `kernel1`（`conf@133`）引导正式系统。

---

## 四、防变砖红线（严禁擦除的只读分区）

本机型将 6 个原厂及校准分区原位只读保护，**严禁擦除或覆盖**：

| 分区名 | 起始偏移 | 大小 | 说明 |
| :--- | :--- | :--- | :--- |
| `boot` | `0x00000000` | `2 MiB` | 原厂 U-Boot（RO） |
| `others` | `0x04200000` | `6 MiB` | 原厂扩展区（RO） |
| `parameter tags` | `0x04800000` | `4 MiB` | MAC / SN / 出厂参数与校准（RO） |
| `usercfg` | `0x04c00000` | `8 MiB` | 原厂配置与校准备份（RO） |
| `middleware` | `0x05400000` | `4 MiB` | 原厂中间件区（RO） |
| `wlan` | `0x05800000` | `4 MiB` | 原厂校准数据区（RO） |

---

## 五、`slot A` 布局（免改 U-Boot 环境变量、保留原厂回退）

除默认的 `skyworth_sk-d840n`（zxboot FIT 写 `kernel1`）外，本机型还提供
`skyworth_sk-d840n-slot-a`：把厂商格式 FIT（`0x99999999` 头）写进原厂 **A 槽
`kernel0`**（`32 MiB @ 0x00200000`），**原厂固件留在 `kernel1`（B 槽）不动**。
`others` 分区里的 `BootImageNum` 保持 `0x00000000`，zxboot 仍会选 A 槽，
因此**不需要改 `bootcmd`、也不需要改任何环境变量**；A 槽镜像校验失败时，
zxboot 会自行回退到 B 槽的原厂系统。

| 项目 | 默认布局 `skyworth_sk-d840n` | `slot A` 布局 `skyworth_sk-d840n-slot-a` |
| :--- | :--- | :--- |
| 内核写入位置 | `kernel1`（`0x02200000`，32 MiB） | `kernel0`（`0x00200000`，32 MiB） |
| 原厂固件 | 被覆盖 | 保留在 `kernel1` 作为回退 |
| 共享 UBI | `ubiconcat0` + `ubiconcat1`，196 MiB | `usercfg`..`plugin_data`，176 MiB |
| U-Boot 环境变量 | 不改 | 不改（`BootImageNum=0` 已指向 A 槽） |
| 可用 overlay | 约 190 MiB | 约 170 MiB |

代价是比默认布局少 32 MiB UBI（`kernel1` 必须留给原厂固件）。
分区红线与默认布局一致：`others`、`parameter tags`、`awifi` 仍然严禁擦写。

### 5.1 刷机步骤

内存版引导与默认布局相同（第三节），正式包换成：

```text
immortalwrt-zte-zx279133-skyworth_sk-d840n-slot-a-squashfs-sysupgrade.bin
```

在内存版里执行 `sysupgrade -n` 即可。升级脚本会读取
`/proc/device-tree/model`：型号含 `slot A` 时写 `kernel0`，其余 zxboot 机型
仍写 `kernel1`（见 `zte_kernel_slot_name()`）。

### 5.2 回到原厂系统

原厂固件一直留在 `kernel1`，两种方式切回：

1. 在 U-Boot 下把 `others` 里的 `BootImageNum` 改成 `0x00000001` 后重启；
2. 或直接擦掉 `kernel0`（A 槽），zxboot 校验失败后自动落到 B 槽。

> 切回前请确认 `others` / `parameter tags` 仍完好；这两个分区一旦损坏，
> zxboot 的槽位选择与出厂身份都会失效。
