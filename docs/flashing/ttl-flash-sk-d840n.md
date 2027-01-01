# Skyworth SK-D840N（中国移动无 Wi-Fi 光猫）TTL 刷机教程

- **适用机型**：Skyworth SK-D840N（中国移动，`vid=5` / `TDY0A`，无 Wi-Fi）— **已实测（#41）**
- **Target Profile**：`skyworth_sk-d840n`
- **硬件规格**：`ZX279133`（双核 A53）、512 MiB DDR、256 MiB SPI-NAND（多批次兼容 `GD5F2GM7UExxG` / `Unim` / `Winbond`）、单模 10G 光口（1577 nm / 1270 nm，支持 XG-PON / 10G-EPON 非对称，**硬件不支持 GPON / 1G-EPON**）+ 1× 2.5G (`RTL8226`/`RTL8221B`) + 3× 1G + 双 USB
- **引导特点**：**`zxboot-ubi` 零环境变量修改方案**，原厂 `U-Boot 2021.01-svn308776` 自动跳过已格为 UBI 的 `kernel0` 并直启 `kernel1`（固定 `bootm 0x880001e0#conf@133`）

> [!IMPORTANT]
> **先确认 U-Boot 和分区批次。** 本文只适用于 U-Boot `2021.01-svn308776` 的旧 `kernel1` 布局（`skyworth_sk-d840n`，196 MiB 拼接 UBI）。若启动日志为 `U-Boot 2021.01-svn370971 (Mar 19 2026)`，或 `mtdparts` 含 `phoneapp0/phoneapp1/osgi0/osgi1/plugin_data/awifi`，请改用 **[新 U-Boot / slot-A 刷机教程](ttl-flash-sk-d840n-slot-a.md)** 和 `skyworth_sk-d840n-slot-a`（写 `kernel0`，160 MiB UBI，保留设备自带 `kernel1`）。两套布局的镜像和写入槽位不可混用。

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

## 五、桥接模式与 NNP 硬件加速

- **光口透明桥不走 NNP 二层卸载。** 当前 NNP 架构只对符合条件的有线 LAN 网桥启用硬件 FDB；`br-pon-*`（例如 `br-pon-510`）按设计使用 Linux 软件桥。桥接状态下 `/sys/kernel/debug/nnp/status` 的 `l2=0`、`/sys/kernel/debug/nnp/l2br` 只列出 `br-lan` 而没有 `br-pon-*`，属于预期现象，不是漏配，也没有受支持的 UCI 或模块参数可以直接为它开启 NNP L2 卸载。
- **纯桥接模式没有 NNP 转发加速。** 此时 ONU 不做 IP 路由或 PPPoE，PPPoE/NAT 由下游路由器完成；NNP 的三层 flowtable 卸载同样不参与 WAN 转发。
- 用户在新 U-Boot `svn370971` 批次上实测，ZWRT 以透明桥方式运行时线路测速最高约 **699 Mbps**；同线路 ZTE F7015TV3 出厂固件约 **1419 Mbps**。该对比为单次用户测试，设备和拨号角色也不同，不是受控的卸载收益测试；完整条件与说明见[新 U-Boot / slot-A 教程](ttl-flash-sk-d840n-slot-a.md)。
