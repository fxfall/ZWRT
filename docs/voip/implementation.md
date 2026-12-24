# F7015TV3（ZX279133 + Si32192）语音功能逆向分析与实现文档

> 本文是对 `/home/gavin/pon/ZWRT/docs/voip/task.md` 的落地细化，记录对原厂 F7015TV3（湖南电信原版固件）的**只读逆向分析结论**，以及后续在 ZWRT 上进行编码实现、调试与验收的完整方案。
>
> 分析阶段未修改光猫任何配置；所有信息来自 telnet 只读命令、`/proc`/`/sys` 读取、TFTP 拉取或内存只读（`devmem2`）分析。
>
> 后续编码阶段直接按本文的“实现清单”和“验收流程”执行；文中明确标注了尚未在硬件上最终确认的点（尤其是 TDM DMA 采样格式/帧长），实现时需要先做硬件验证。

---

## 零、结论摘要

1. **硬件通路已经确认**：
   - SLIC 是 **Si32192**（原厂板级信息字符串 `si32192`，`/proc/capability/slicinfo = 3`，TDM 驱动内部 `pcmtype = 3`）。
   - SLIC 控制走 **SPI0（SSP0，`0x14f05000`）**，在板级配置中对应 `spi0.0`（CS0），时钟约 961.5 kHz，SPI frame format 2，8 bit，Mode 0。
   - SLIC 复位脚是 **`SLIC_RST` = GPIO 26 = `gpio1.10`**（板级 GPIO 表 line 21 映射；低脉冲 1 ms 后拉高 10 ms）。
   - 语音 PCM/TDM 走 **TDM0（`0x14f07000`）**，中断为 GIC_SPI 47，使用 TDM 控制器内部 AXI/DMA，物理缓冲 0x1510 字节；时钟为 `tdm0_wclk ≈ 1.024 MHz`、`tdm0_pclk = 125 MHz`、`isi0_wclk ≈ 12.288 MHz`。
   - TDM/ISI 的管脚复用不是 pinctrl 节点完成，而是通过 `lsp1_crm` 寄存器（`0x14f00000`）偏移 `0x24` 的 `voip-mode-mux` 字段（bits 21:20）配置；原厂 `pcmtype=3` 时写入 `voip-mode-config[2] = 2`。
2. **原厂语音栈由三层闭源内核模块组成**：
   - `usrline.ko`：ProSLIC API 9.x + Si3219x 支持，负责 Si32192 初始化、摘挂机/振铃/DTMF/线压检测等，字符设备主设备号 211。
   - `dsp_dev.ko`：注册 TDM client（`tdm_register_client`），通过 TDM 驱动导出的 `read_buff/write_buff/set_pcm_mode` 收发 PCM，并在内核内完成 RTP/UDP/编解码/回声消除等，字符设备 220。
   - `voip_codec.ko` / `kudp.ko`：编解码库与内核 UDP 加速。
   - 内建内核代码中的 `zx_tdm`（`_two` 系列函数）就是 ZX279133 TDM 控制器驱动，已完整逆向出寄存器模型、时钟/复位顺序与 DMA 环形缓冲布局（见第六节）。
3. **ZWRT 现状缺口**：
   - 无 TDM 控制器驱动代码；
   - lsp1 时钟驱动只有到 SSP0 的时钟/复位定义，缺少 `lsp1_49m152` 父时钟、ZSI/ISI/TDM 时钟与复位；
   - `CONFIG_SPI_ZX279133_SSP` 在 `config-7.3` 中未开启；
   - F7015TV3 DTS 没有 `&ssp0` 子设备和 TDM 节点；
   - 没有 Si32192/ProSLIC 驱动、没有 fxs-core/Asterisk 语音用户态。
4. **推荐实现路线**：保持任务文档的路径 A：
   - 新增/移植 ZX279133 TDM 驱动（精简版，保留寄存器/DMA 初始化与环形缓冲）；
   - 移植 Si3219x ProSLIC API（优先取 MediaTek/IOPSYS 公开的 `si3218x/3219x` 源码；如获取不到，用从 `usrline.ko` 提取的配置/补丁表重建最小驱动）；
   - 新增 ZTE FXS provider，复用 airoha-voip 的 `fxs-core`（`/dev/fxs0` + `/dev/fxs0-pcm` + sysfs）和 `asterisk-chan-fxs`；
   - 复用 `luci-app-voip`、`voip-apply` 和 Asterisk PJSIP 配置生成逻辑，接入湖南电信 VLAN 43 IMS。

---

## 一、被分析的运行环境与原厂事实

### 1.1 光猫现状（只读采集）

| 项目 | 值 |
|---|---|
| 设备 | ZTE ZXHN F7015TV3（boardtype 显示 `F7015TV3`，硬件版本字符串 `V3.1`，vid=1） |
| 内核 | Linux 5.4.196 #6 SMP aarch64（Buildroot 2017.05 / gcc 5.3.1） |
| 内存/闪存 | 512 MiB DDR / 256 MiB SPI-NAND |
| 光模块 | GN28L97 |
| SLIC | `si32192`（board 信息字符串），`/proc/capability/slicinfo` = `slicinfo: 3` |
| POTS | `/proc/capability/boardinfo` 中 `pots : 1` |
| 管脚复位脚 | GPIO 26 = `gpio1.10`，板级 GPIO line 21 名称 `SLIC_RST` |
| 电话灯（可选） | 板级 GPIO line 5 名称 `LED_PHONE1`，GPIO 17 = `gpio1.1`（当前 ZWRT F7015TV3 DTS 未定义） |

原厂加载的语音相关模块（`/proc/modules`）：

```text
usrline     151552  4  (OE)
dsp_dev     192512  2  (OE)
voip_codec  466944  1 dsp_dev (OE)
kudp         77824  2 dsp_dev,voip_codec (OE)
bspdriver    86016 12  ... (OE)   # 导出 SPI/GPIO 辅助函数
```

内建内核中（不在 `/proc/modules`）：

```text
CONFIG_ZX_TDM=y
CONFIG_ZX_TWO_TDM is not set
CONFIG_VOICE_TDM_SPI_PROTECT=y
CONFIG_KERNEL_VOIP_SMP_AFFINITY=y (CPU1)
```

提取到的原厂关键文件（只读方式）：

| 文件 | 大小 | 用途 |
|---|---|---|
| `fdt`（`/sys/firmware/fdt`） | 40 KB | 完整设备树 |
| `/proc/config.gz` | 27 KB | 原厂内核配置 |
| `usrline.ko` | 219,448 | Si3219x/ProSLIC API + 板级胶水（**未 strip**，符号齐全） |
| `dsp_dev.ko` | 162,680 | TDM client、DSP/编解码调度 |
| `voip_codec.ko` | 263,560 | G711/G722/G729/T38/DTMF 等算法 |
| `kudp.ko` | 23,000 | 内核 UDP 收发 |
| `bspdriver.ko` | 134,128 | SPI 框架封装、GPIO 表、SLIC 检测 |
| 内建 `zx_tdm` 代码（`0xffffffc010405954` 起） | ~13 KB | 从 `/proc/kallsyms` + `/dev/mem`（`devmem2`）只读提取 |

### 1.2 原厂设备树中的语音相关节点

从 `dtc -I dtb -O dts` 反编译得到（简化）：

```dts
soc {
    lsp_crm@14f00000 {
        compatible = "zte,lsp1_crm", "zxic,lsp-clock", "syscon";
        reg = <0x0 0x14f00000 0x0 0x100>;
    };

    ssp@0x14f05000 {                       /* SSP0，实际用于 SLIC SPI */
        compatible = "zte,zx27913x-ssp";
        reg = <0x0 0x14f05000 0x0 0x1000>;
        interrupts = <GIC_SPI 45 IRQ_TYPE_LEVEL_HIGH>;   /* vendor: 0x2d */
        clocks = <&ssp0_clk 1>;            /* parent = lsp1_100m/25m mux */
        resets = <&ssp0_clk 0>;
        spi-num-chipselects = <2>;
        spi-max-frequency = <5000000>;
        status = "okay";

        silicon@0 {
            compatible = "rohm,dh2228fv";
            reg = <0>;
            spi-max-frequency = <500000>;  /* 0x7a120 */
        };
    };

    tdm@0x14f07000 {                       /* TDM0：语音唯一启用实例 */
        compatible = "zte,zx27913x-tdm";
        reg = <0x0 0x14f07000 0x0 0x1000>;
        interrupts = <GIC_SPI 47 IRQ_TYPE_LEVEL_HIGH>;   /* vendor: 0x2f */
        clocks = <&tdm0_clk 1>, <&zsi0_clk 1>, <&isi0_clk 1>;
        clock-names = "tdmclk", "zsiclk", "isiclk";
        resets = <&tdm0_clk 0>, <&tdm0_clk 1>;
        voip-mode-mux = <&lsp_crm 0x24 0x14 0x02>;  /* reg 0x24, lsb 20, width 2 */
        voip-mode-config = <0x00 0x01 0x02>;
        status = "okay";
    };

    tdm@0x14f08000 {
        compatible = "zte,zx27913x-tdm";
        status = "disabled";
    };

    /* 时钟节点（均在 lsp_crm 上按 regmap 偏移描述） */
    ssp0_clk  { regmap=<&lsp_crm 0x14>; mux bits[9:9]; div bits[11:6]; reset bit 4; outputs ssp0_pclk,wclk; }
    ssp1_clk  { regmap=<&lsp_crm 0x18>; ... }
    zsi0_clk  { regmap=<&lsp_crm 0x1c>; reset bit 4; outputs zsi0_pclk,wclk; }
    zsi1_clk  { regmap=<&lsp_crm 0x20>; reset bit 4; outputs zsi1_pclk,wclk; }
    isi0_clk  { regmap=<&lsp_crm 0x24>; parent lsp1_49m152; div bits[8:7]; reset bit 3; outputs isi0_pclk,wclk; }
    isi1_clk  { regmap=<&lsp_crm 0x28>; ... }
    tdm0_clk  { regmap=<&lsp_crm 0x2c>; parent lsp1_49m152; div bits[9:8]; reset bits {4,5}; outputs tdm0_pclk,wclk; }
    tdm1_clk  { regmap=<&lsp_crm 0x30>; ... }
};
```

> 说明：`dtc` 反编译里的 phandle 已展开为上表；`tdm` 节点实际没有 `pinctrl-*` 属性，`slic_mode_pinmux_init()` 在原厂内建代码中只是打印“tdm do not set pimux”，真正管脚切换在时钟驱动的 `voip-mode-mux` regmap 字段。

### 1.3 原厂运行时时钟/寄存器快照（用于比对）

通过 `/sys/kernel/debug/clk` 与 `devmem2` 只读采集：

```text
tdm0_wclk      = 1,024,000 Hz     tdm0_pclk = 125,000,000 Hz
tdm0_clk_div   = 1,024,000 Hz
zsi0_wclk      = 25,000,000 Hz    zsi0_pclk = 125,000,000 Hz
isi0_wclk      = 12,288,000 Hz
ssp0_wclk      = 961,539 Hz       ssp0_pclk = 125,000,000 Hz
ssp0_clk_div   = 961,539 Hz
tdm0_wclk/clk_parent = tdm0_clk_div
tdm0_pclk/clk_parent = lsp1_pclk
```

SSP0 寄存器（`/sys/kernel/debug/zx_spi/registers`）：

```text
VERSION   0x01040000
COM_CTRL  0x00000000
FMT_CTRL  0x00000072    # bits[6:4]=7(8 bit), bits[1:0]=2(frame format 2), CPOL/CPHA=0
FIFO_CTRL 0x00000770
FIFO_SR   0x0000400a
INTR_EN   0x00000000
INTR_SR   0x00000000
TIMING    0x00000000
```

TDM0 MMIO 快照（`0x14f07000`，语音空闲但驱动已初始化）：

```text
0x00 TDM_VERSION     0x01000000
0x04 TIMING_CTRL     0x00200783
0x08 OFFSET          0x00010001
0x0c TX_FIFO_CTRL    0x0000001e
0x10 RX_FIFO_CTRL    0x0000001e
0x14 TX_FIFO_STATUS  0x00000008
0x18 RX_FIFO_STATUS  0x00000028
0x1c INT_EN          0x00001fc0
0x20 INT_STATUS      0x00000000
0x44 TS_MASK0        0x00000f0f
0x48..0x50 TS_MASK1..3 = 0
0x54 PROCESS_CTRL    0x00000007
0x58 TX_DMA_SADDR    0x97172fc0   # = dma_phys + 0xa80 + 2*0x2a0
0x5c TX_DMA_CNT      0x0000009f
0x60 TX_DMA_STA      0x00000009
0x64 RX_DMA_DADDR    0x971727e0   # = dma_phys + 3*0x2a0
0x68 RX_DMA_CNT      0x0000009f
0x6c RX_DMA_STA      0x00000009
0x70 DEBUG1          0x971734c0
0x74 DEBUG2          0x971720c0
```

---

## 二、SLIC 控制通路逆向结果（SPI0 + GPIO）

### 2.1 SPI 连接关系与配置

原厂 `bspdriver.ko` 通过 `bus_find_device(&spi_bus_type, ..., "spi%d.0")` 找到 `spi0.0`（即 `14f05000.ssp` 的 CS0，`silicon@0`），后续 `usrline.ko` 的所有寄存器访问都调用 `bspdriver` 导出的：

```c
int spi_readb(u8 chip_select, u8 *val);      /* 单字节 SPI 读 */
int spi_writeb(u8 chip_select, u8 val);      /* 单字节 SPI 写 */
int spi_chipid_get(u8 idx, u8 *a, u8 *b);
```

原厂 `zx_spi_prepare_message()` 从 `spi_device->mode`（偏移 `0x2f0`）读取：
- 低 16 位作为 SPI mode（CPOL/CPHA）；
- `mode >> 12` 作为 frame format。

`bspdriver.ko` 的 `spi_frf_set(cs, frf)`：
- `frf == 3` 时写入 `spi->mode = 0x2000`，即 frame format = `0x2000 >> 12 = 2`，CPOL/CPHA = 0；
- 否则写入 `spi->mode = 0x3`（SPI_MODE_3，frame format 0）。

原厂 SLIC 检测（`verify_slicinfo`，`slicinfo=3`）走 `spi_frf_set(cs=0, frf=3)`，所以 **SLIC 使用 SPI Mode 0 + ZTE SSP frame format 2**。这与 ZWRT 现有 `181-spi-zx279133-ssp.patch` 的 `zte,frame-format = <2>` 完全对应：该驱动在 `transfer_one()` 里构造

```c
config = ((8 - 1) << 4) | ssp->frame_format;   /* 0x70 | 2 = 0x72 */
if (spi->mode & SPI_CPHA) config |= BIT(3);
if (spi->mode & SPI_CPOL) config |= BIT(2);
writel(0x770, base + SSP_FIFO_CONTROL);
```

与原厂 LIVE 的 `FMT_CTRL=0x72`、`FIFO_CTRL=0x770` 完全一致。

- 设备速率：原厂 DT 子节点 `spi-max-frequency = <500000>`；`zx_spi_setup()` 调 `clk_set_rate(wclk, spi->max_speed_hz * 2)`，在 25 MHz 源下分频得到约 `961,539 Hz` 的 wclk，实际 SCLK 约 480.7 kHz。
- 每次传输长度均为 1 字节（`spi_writeb`/`spi_readb`），ZWRT SSP 驱动每次 `transfer_one` 独立拉低/释放 CS，满足原厂逐字节协议。
- 原厂 `bspdriver` 的 `spi_readb` 实际调用 `spi_read()`（rx_buf 有效、tx_buf=NULL，发送 0 时钟），`spi_writeb` 调 `spi_write()`。

### 2.2 SLIC SPI 寄存器访问协议（来自 `usrline.ko` 反汇编）

`usrline.ko` 的四个核心 wrapper（`ctrl_ReadRegisterWrapper` / `WriteRegisterWrapper` / `ReadRAMWrapper` / `WriteRAMWrapper`）建立 ProSLIC 控制接口：

#### 直接寄存器读写（8 bit）

函数签名（内部）：`ctrl_ReadRegister(chip_select, channel, reg, &val)` / `ctrl_WriteRegister(chip_select, channel, reg, val)`。

```c
/* 读寄存器 */
spi_writeb(cs, 0x60 | bank_bits[channel & 3]);   /* 0x60 = read 控制字节 */
udelay(2);
spi_writeb(cs, reg);
udelay(2);
spi_readb(cs, &val);                             /* 发送 0x00 采样 MISO */
udelay(2);

/* 写寄存器 */
spi_writeb(cs, 0x20 | bank_bits[channel & 3]);   /* 0x20 = write 控制字节 */
udelay(2);
spi_writeb(cs, reg);
udelay(2);
spi_writeb(cs, val);
udelay(2);
```

其中 `bank_bits[]` 来自 `usrline.ko` 的 `.data+0` 表：`{0x00, 0x10, 0x08, 0x18}`；单路 F7015TV3 使用 channel 0 / CS0，因此：
- 读：**0x60, reg, 读 1 字节**
- 写：**0x20, reg, val**

字节间延迟来自 `__const_udelay(0x218e)`；在该内核中 `0x10c7` 对应 1 µs（`udelay(n)` 展开为 `__const_udelay(n * 0x10c7)`），所以 `0x218e / 0x10c7 = 2 µs`。

#### RAM 间接访问（32 bit 数据 + 16 bit 地址）

`ctrl_WriteRAMWrapper(cs, channel, addr, data)`：

```text
reg5  = (addr >> 3) & 0xFFFFFFE0   (实际写入低 8 位)
reg6  = (data << 3) & 0xFF
reg7  = (data >> 5)  & 0xFF
reg8  = (data >> 13) & 0xFF
reg9  = (data >> 21) & 0xFF
reg10 = addr & 0xFF
然后轮询 reg4 bit0 清零（最多 201 次），超时则打印 RAM access 错误
```

`ctrl_ReadRAMWrapper(cs, channel, addr)`：

```text
reg5  = (addr >> 3) & 0xFFFFFFE0
reg10 = addr & 0xFF
轮询 reg4 bit0 == 0（最多 201 次）
读 reg6..reg9，组合得到：
data = (reg6 >> 3) | (reg7 << 5) | (reg8 << 13) | (reg9 << 21)
```

超时/失败对应 `usrline.ko` 中的字符串：

```text
"Proslic %d RAM not communicating. RAM access fail."
"SPI communications or PCLK/FS failure"
```

#### 芯片复位（GPIO）

`SlicHardReset()`（`usrline.ko`）：

```c
gpio_line_set(21, 0);   /* 板级 line 21 = SLIC_RST = gpio 26 = gpio1.10 */
msleep(1);
gpio_line_set(21, 1);
msleep(10);
```

`gpio_line_set` 通过 `current_board->gpio_table[21]` 查得物理 GPIO 26，再调用内核 `zte_gpio_set_value`；`SLIC_RST` 为低有效复位，故 ZWRT DTS 中可描述为：

```dts
reset-gpios = <&gpio1 10 GPIO_ACTIVE_LOW>;
```

驱动复位顺序：`assert`（拉低）→ 1 ms → `deassert`（拉高）→ 10 ms。

板级 GPIO 表（从只读内存 dump 解码，F7015TV3）：

| line | GPIO | Linux 编号 | 名称 |
|---:|---:|---|---|
| 0 | gpio4.2 | 66 | LED_2.5GPHY |
| 1 | gpio4.3 | 67 | LED_LAN2 |
| 2 | gpio4.4 | 68 | LED_LAN3 |
| 3 | gpio4.5 | 69 | LED_LAN4 |
| 4 | gpio1.2 | 18 | LED_WAN |
| 5 | gpio1.1 | 17 | LED_PHONE1 |
| 9 | gpio3.14 | 62 | LED_PON |
| 10 | gpio4.0 | 64 | LED_LOS |
| 17 | gpio0.4 | 4 | KEY_RESTORE |
| 21 | **gpio1.10** | **26** | **SLIC_RST** |
| 24 | gpio2.1 | 33 | RX_OP_SD |
| 25 | gpio2.2 | 34 | OP_TXPOWER_ON |
| 33 | gpio2.5 | 37 | LED_USB |

> 该表还给出了 POTS 指示灯：`LED_PHONE1 = gpio1.1 (17)`（低有效惯例，实施时可在 `luci-app-voip` 的 `phone-led` 中配置，不影响语音主功能）。

### 2.3 原厂 SLIC 端口配置（`make_port_map` / `InitSiliconBoard`）

`usrline.ko` 的 `.init_module` 创建 `/dev/usrline`（主设备号 211）、消息队列和扫描内核线程；真正初始化由 ioctl `usrline_ioctl_dev_init` 触发：

```text
usrline_ioctl_dev_init()
 ├─ InitSlicChip()
 │   ├─ make_port_map()
 │   │   └─ 对 i=0..3 调用 spi_chipid_get(i, &a, &b)
 │   │      命中 spi0.0 时生成端口项：
 │   │      {valid=1, chip_field_a=..., chip_field_b=..., chip_select=0, bus=0, ...}
 │   └─ InitSiliconBoard()
 │       ├─ SlicHardReset()  (GPIO1.10 低 1ms / 高 10ms)
 │       ├─ 对每个 port item：
 │       │   ├─ SiVoice_createControlInterfaces / createDevices / createChannels
 │       │   ├─ VerifyChipID()
 │       │   ├─ SetGeneralCfgByChipType()
 │       │   ├─ SiVoice_SWInitChan() / setSWDebugMode()
 │       │   └─ 绑定 Read/WriteRegister、Read/WriteRAM、Reset、Delay、
 │       │      GetTime、Semaphore 回调到 ProSLIC 控制接口
 │       ├─ SiVoice_Reset()
 │       └─ 对检测到的 SLIC 调用 ProSLIC_Init_MultiBOM()
 └─ 标记 initialized
```

原厂 F7015TV3 的当前板级结构（只读 dump `current_board`）：
- `current_board` 指针在 `0xffffffc010e15080`，结构体在 `0xffffffc010c97948`；
- 板名/型号字符串：`F7015TV3`、`V3.1`、`GN28L97`、`si32192`；
- `slicinfo = 3`；
- SPI 设备条目数（结构体 `+0x72`）= 1，chip id 字节均为 0（对应读 Si3219x 寄存器 0 检测芯片）；
- 端口映射结果：CS=0、bus=0、port 0、1 个 SLIC 通道。

`InitSiliconBoard()` 之后，原厂 `usrline` 扫描线程还调用 ProSLIC API 完成：

- 线路配置（DC feed、AC impedance、audio gain、ring、tone、FSK 等）的 preset 初始化；
- PCM 参数：`ProSLIC_PCMSetup()` / `ProSLIC_PCMTimeSlotSetup()` / `ProSLIC_PCMStart()` / `ProSLIC_PCMStop()`；
- 线路监视：`ProSLIC_LineMonitor()` / hook 状态检测 / `ProSLIC_RingStart/RingStop` / `ProSLIC_DTMFReadDigit()` / `ProSLIC_SendCID()`；
- 事件通过 `usrline_report()` 写入消息队列给 `/bin/voip` 守护进程；
- 用户态通过 `/dev/usrline` ioctl（`dev_init`、`timeslot_set`、`codec_config`、`ram_config`、`electric_cfg`、`time_cfg`、`loop_set`、`dial_*`、`signal_start` 等）下发具体语音参数。

> **对移植的启示**：我们不需要照抄 `usrline` 的 ioctl/消息队列接口，但需要复用它的两层核心：
> 1. 底层 SPI 回调协议与复位/时钟/管脚配置（本文第 2、3 节已完全逆向）；
> 2. Si3219x ProSLIC API 的初始化、挂机/摘机/振铃/PCM 设置顺序及配置表（可用公开 ProSLIC 源码或提取 `usrline.ko` 数据表实现）。

### 2.4 `usrline.ko` 内嵌的 ProSLIC 数据与符号（后续实现可直接提取/对照）

`usrline.ko` 未 strip，且 `ProSLIC API` 与 `Si3219x` 支持全部在其中（还带 MLT 线路测试 API）。关键符号与节内偏移（可用于后续生成 C 表或比对公开源码）：

| 符号 | 所在节 | 节内偏移 | 大小 |
|---|---|---:|---:|
| `Si3219x_PCM_Presets` | `.data` | 0x0200 | 20 |
| `Si3219x_Tone_Presets` | `.data` | 0x0218 | 36 |
| `Si3219x_PulseMeter_Presets` | `.data` | 0x0240 | 16 |
| `Si3219x_FSK_Presets` | `.data` | 0x0250 | 28 |
| `Si3219x_Impedance_Presets` | `.data` | 0x0270 | 512 |
| `Si3219x_DCfeed_Presets` | `.data` | 0x0470 | 864 |
| `Si3219x_Ring_Presets` | `.data` | 0x07d0 | 600 |
| `Si3219x_audioGain_Presets` | `.data` | 0x0a28 | 48 |
| `Si3219x_General_Configuration_MultiBOM` | `.data` | 0x0a58 | 160 |
| `Si3219x_General_Configuration` | `.data` | 0x0b00 | 160 |
| `si3219xPatchRevALCQC` | `.rodata` | 0x17a8 | 40 |
| `patchSupportData` | `.rodata` | 0x17d0 | 56 |
| `patchSupportAddr` | `.rodata` | 0x1808 | 28 |
| `patchEntries` | `.rodata` | 0x1828 | 32 |
| `patchData` | `.rodata` | 0x1848 | 644 |
| `ProSLICMLTAPIVersion` | `.data` | 0x0010 | 8 |
| `arrayOfProslicChans` | `.bss` | 0x02b8 | 32 |

ELF 文件节文件偏移：`.rodata` = `0x17110`，`.data` = `0x1c3a8`。后续可用 `llvm-objcopy --dump-section` 提取后再转成 C 数组。

公开参考源码（编码阶段优先获取）：
- MediaTek RDK-B / mtk-openwrt-feeds 的 `sound/soc/codecs/si3218x/`（含 `proslic.c`、`si3218x_intf.c`、`Si3219x_*`、patch 文件）；
- IOPSYS IOWRT / proSLIC API 9.1.0 / MLT 4.0.1 目录（`si3219x_intf.c`、`si3219x_registers.h`、`si3219x_patch_A_2017MAY25.c`、`si3219x_LCCB_constants.c`）。
- 分析阶段发现公开 Gitiles 需要登录或旧分支已移除，编码阶段需提前解决源码获取（或按下面兜底方案）。

兜底方案（若无公开源码）：
1. 用 `Si3219x_General_Configuration*`、`Si3219x_DCfeed_Presets`、`Si3219x_Ring_Presets`、`Si3219x_PCM_Presets`、`patchData/patchEntries/patchSupport*` 等表；
2. 按 `usrline.ko` 反汇编重建最小函数集：`ProSLIC_LoadPatch/VerifyPatch`、`Si3219x_Init_with_Options/MultiBOM`、`Si3219x_DCFeedSetupCfg`、`Si3219x_RingSetup`、`Si3219x_PCMSetup/PCMTimeSlotSetup`、`ProSLIC_LineMonitor/HookStatus`、`ProSLIC_RingStart/Stop`、`ProSLIC_DTMFReadDigit`、`ProSLIC_SetLinefeedStatus`、`ProSLIC_PCMStart/Stop`；
3. MLT（线路测试）、CID、FSK、脉冲计费可先裁剪，保留挂机/摘机/振铃/双音多频/PCM 主路径。

---

## 三、TDM/PCM 控制器逆向结果（内建 `zx_tdm`）

### 3.1 寄存器模型

基地址 `0x14f07000`（TDM0），寄存器定义（由 `dump_tdm_reg_two` 的打印顺序和 `zx_axi_tdm_setup` 写入反推）：

| 偏移 | 名称 | 说明/原厂空载值 |
|---:|---|---|
| 0x00 | `TDM_VERSION` | `0x01000000` |
| 0x04 | `TIMING_CTRL` | 时隙宽度/主从/时钟；空载 `0x00200783` |
| 0x08 | `OFFSET` | 偏移/相位配置；空载 `0x00010001` |
| 0x0c | `TX_FIFO_CTRL` | 空载 `0x1e` |
| 0x10 | `RX_FIFO_CTRL` | 空载 `0x1e` |
| 0x14 | `TX_FIFO_STATUS` | |
| 0x18 | `RX_FIFO_STATUS` | |
| 0x1c | `INT_EN` | 使能 bits 6..12 -> `0x1fc0` |
| 0x20 | `INT_STATUS` | 写 `0xffffffff` 清中断 |
| 0x28 | `F_COUNTER1` | 调试计数器 |
| 0x44 | `TS_MASK0` | `pcmtype==3` 时 `0x00000f0f`（否则 `0x000f000f`） |
| 0x48 | `TS_MASK1` | 0 |
| 0x4c | `TS_MASK2` | 0 |
| 0x50 | `TS_MASK3` | 0 |
| 0x54 | `PROCESS_CTRL` | 运行位 `0x7` |
| 0x58 | `TX_DMA_SADDR` | TX 缓冲物理地址 |
| 0x5c | `TX_DMA_CNT` | `0x9f` |
| 0x60 | `TX_DMA_STA` | bit0=启动/运行，bit3 等状态 |
| 0x64 | `RX_DMA_DADDR` | RX 缓冲物理地址 |
| 0x68 | `RX_DMA_CNT` | `0x9f` |
| 0x6c | `RX_DMA_STA` | bit0=启动/运行 |
| 0x70 | `DEBUG1` | 运行时指向 DMA 内部区域（只读观察） |
| 0x74 | `DEBUG2` | 同上 |

注：`TS_MASK0=0x0f0f` 对应 `pcmtype==3` 分支；进入 4 个时隙/8 bit G711 或 2 通道线性模式的 TDM 使能。具体位语义在下阶段用原厂寄存器写入实验/scope 验证。

### 3.2 初始化、时钟与复位顺序（`zx_tdm_init` / `_zx_tdm_pclk_setup` / `zx_axi_tdm_reset` / `zx_axi_tdm_setup`）

从内建代码反汇编整理出的核心流程：

```text
probe(platform_device *pdev):
  get clocks (names: "tdmclk", "zsiclk", "isiclk") via devm_clk_get
  get resets via devm_reset_control_array_get(dev, 0, 0)   /* 两个 reset */
  devm_kzalloc(tdm_dev, 0x1cf8)
  tdm_dev->irq      = of_irq_get(of_node, 0)
  tdm_dev->base     = of_iomap(of_node, 0)                  /* 0x14f07000 */
  tdm_dev->dma_buf  = dma_alloc_coherent(dev, 0x1510, &dma_phys, ...)
  memset(dma_buf, 0xd5, 0x1510)
  request_threaded_irq(irq, tdm_irq_handler, NULL, 0, "tdm", tdm_dev)

clock_setup:
  pcmtype = zte_get_slic_info()          /* 本板 = 3 */
  tdmclk rate = 0x0f9dcd (1,023,437 Hz)  /* ≈ 1.024 MHz = 8k * 128 */
  if pcmtype == 3:
      regmap lsp1_crm offset 0x24 bits [21:20] = voip-mode-config[2] = 2
      isiclk rate = 0x00bb65a2 (12,281,250 Hz ≈ 12.288 MHz)
      enable tdmclk + isiclk
  else (pcmtype == 4):
      set config[1]; disable/unprepare zsi; set zsi rate; ...
  else:
      set config[0]; enable isiclk (不同路径)

reset:
  reset_control_assert(all)
  udelay(50)
  reset_control_deassert(all)
  zx_axi_tdm_setup(tdm_dev)
```

`zx_axi_tdm_setup()` 关键写寄存器伪代码（与 live 值一致）：

```c
base = dev->base; phys = dev->dma_phys;

write32(base + 0x54, 0);                  /* PROCESS_CTRL off */
write32(base + 0x04, 0);

/* TIMING_CTRL 配置 */
v = read32(base + 0x04);
v &= ~BIT(22); write32(base + 0x04, v);
v = read32(base + 0x04);
v |=  BIT(21); write32(base + 0x04, v);
v = read32(base + 0x04);
v &= ~BIT(20); write32(base + 0x04, v);
v = read32(base + 0x04);
v &= ~BIT(19); write32(base + 0x04, v);
v = read32(base + 0x04);
if (pcmtype == 3) v |= 0x780; else v |= 0xf80;
write32(base + 0x04, v);
v = read32(base + 0x04); write32(base + 0x04, v);
v = read32(base + 0x04); write32(base + 0x04, v);
v = read32(base + 0x04); v |= BIT(1); write32(base + 0x04, v);
v = read32(base + 0x04); v |= BIT(0); write32(base + 0x04, v);

/* OFFSET */
write32(base + 0x08, 0);
v = read32(base + 0x08); v |= BIT(16); write32(base + 0x08, v);
v = read32(base + 0x08); v |= BIT(0);  write32(base + 0x08, v);

/* TS masks */
write32(base + 0x44, 0x000f000f);
write32(base + 0x48, 0); write32(base + 0x4c, 0); write32(base + 0x50, 0);
if (pcmtype == 3) {
    write32(base + 0x44, 0x00000f0f);
    write32(base + 0x48, 0); write32(base + 0x4c, 0); write32(base + 0x50, 0);
}

/* FIFO */
write32(base + 0x0c, 1); write32(base + 0x10, 1);
write32(base + 0x0c, 0); write32(base + 0x10, 0);
v = read32(base + 0x0c); v |= 0x1e; write32(base + 0x0c, v);
v = read32(base + 0x10); v |= 0x1e; write32(base + 0x10, v);

/* DMA 计数 */
write32(base + 0x5c, 0x9f);
write32(base + 0x68, 0x9f);

/* 初始 DMA 地址/启动（之后再改为 slot 1） */
write32(base + 0x58, phys + 0xa80);
*(u32 *)(dma_buf + 0x1504) = 0;
v = read32(base + 0x60); v |= BIT(0); write32(base + 0x60, v);
write32(base + 0x64, phys + 0x000);
*(u32 *)(dma_buf + 0x1500) = 0;
v = read32(base + 0x6c); v |= BIT(0); write32(base + 0x6c, v);

/* 中断使能 */
write32(base + 0x1c, 0);
write32(base + 0x20, 0xffffffff);          /* clear status */
for (bit = 6; bit <= 12; bit++) {
    v = read32(base + 0x1c);
    v |= BIT(bit);
    write32(base + 0x1c, v);
}
write32(base + 0x54, 7);                   /* PROCESS_CTRL run */

/* 切换为 slot1 地址并重新启动 */
write32(base + 0x58, phys + 0xd20);        /* 0xa80 + 1*0x2a0 */
write32(base + 0x64, phys + 0x2a0);        /* 0 + 1*0x2a0 */
*(u32 *)(dma_buf + 0x1504) = 1;
v = read32(base + 0x60); v |= BIT(0); write32(base + 0x60, v);
*(u32 *)(dma_buf + 0x1500) = 1;
v = read32(base + 0x6c); v |= BIT(0); write32(base + 0x6c, v);
```

`zx_axi_tdm_enalbe()/disable()` 分别是 `PROCESS_CTRL |= 7` / `= 0`；`tdm_control_two(w0)`：`w0==1` 调 `zx_axi_tdm_reset`，否则直接写 `PROCESS_CTRL=0`。

### 3.3 DMA 缓冲布局

`dma_alloc_coherent(0x1510)` 得到的缓冲区按 **0x2a0 字节一个 slot** 划分：

```text
偏移 0x0000 + slot*0x2a0   RX slot 0..3   (4 * 0x2a0 = 0xa80)
偏移 0xa80  + slot*0x2a0   TX slot 0..3   (4 * 0x2a0 = 0xa80)
偏移 0x1500                u32  RX 当前/上一 slot 索引（tail）
偏移 0x1504                u32  TX 当前/上一 slot 索引（tail）
偏移 0x1508                u32  RX 上一 slot / 调试用索引
总大小 0x1510
```

- 每个 slot 0x2a0 字节 = **0x20 头部 + 0x280 数据**（2 个通道 × 0x140，或 4 个时隙 × 8 字节 × 80 帧；见下）。
- 8 字节帧块：`axi_rx_process()` 中按 `w7=0,2`（两个通道）以 8 字节步进读取 DMA slot 数据，说明每个 TDM 帧以 8 字节为周期组织（4 个 16-bit 时隙，或 4 个 8-bit 时隙打包进 16-bit 槽）。
- 单次 DMA 传输 `TX_DMA_CNT/RX_DMA_CNT = 0x9f = 159`（推测为 32-bit word 数 - 1：160 × 4 = 640 字节 = 0x280，对应 80 帧 × 8 字节 = 10 ms @ 8 kHz）。
- 原厂 `zx_axi_tdm_buf_init()` 还会把整个 0x1510 缓冲 `memset(0xd5)`；运行时只读观察到：
  - RX ring（0x000..0xa80）被硬件写成 0（静音）；
  - TX ring（0xa80..0x1500）保留 0xd5（无通话时 TX 未填充）；
  - tail 快照：`[0x1500]=3, [0x1504]=0, [0x1508]=2`；
  - `TX_DMA_SADDR = dma_phys + 0xfc0`（TX slot2），`RX_DMA_DADDR = dma_phys + 0x7e0`（RX slot3）。

### 3.4 中断与数据搬移逻辑

中断处理 `tdm_irq_handler(irq, tdm_dev)`：

1. 读 `INT_STATUS`（`base+0x20`），写回清除（原厂直接 `str w20, [base+0x20]`）。
2. 统计各种错误/完成计数（driver 内有 `last_err_status`、`rx_fifo_overrun`、`tx_fifo_underrun`、`rx_dma_overrun`、`tx_dma_underrun`、`rx_done`、`tx_done`、`rx_complete`、`tx_complete` 等计数器，均为调试用途，可不移植）。
3. 关键 DMA 重新装填：
   - **bit 9（观察到为 TX DMA 重装路径）**：
     - 取 `slot = ((u32*)dma_buf)[0x1504]`，递增并模 4；
     - 把 `dma_phys + 0xa80 + slot*0x2a0` 写入 `TX_DMA_SADDR (0x58)`；
     - 等 `TX_DMA_STA(0x60) bit0` 清零后置 bit0 启动；
     - 同时统计/时间戳。
   - **bit 10（观察到为 RX DMA 重装路径）**：
     - 更新 `((u32*)dma_buf)[0x1508] = slot-1`、`slot = [0x1500]`，递增模 4；
     - 把 `dma_phys + slot*0x2a0` 写入 `RX_DMA_DADDR(0x64)`；
     - 等 `RX_DMA_STA(0x6c) bit0` 清零后置 bit0 启动。
   - **bits 2/3/6/7/8**：FIFO/DMA 溢出/欠载错误计数。
   - **bits 11/12**：完成/时间戳计数；原厂 `0x19cc` 错误掩码命中时进入 `zx_axi_tdm_reset()` 重启路径（与 `bit 9/10` 完成重装需在实现阶段结合实测确认；原厂代码较绕，建议以实测 `INT_STATUS` 位为准）。
4. 中断后半部（tasklet）调用 `axi_rx_process` / `axi_tx_process` 在 DMA 槽与驱动内部环形缓冲之间搬运 PCM。

原厂 TDM client API（内建驱动向上导出，`dsp_dev.ko` 使用）：

```c
/* tdm_register_client(client_ops) 由驱动填入函数指针 */
ops->open       = zx_tdm_open;          /* 返回 0 */
ops->read_buff  = zx_read_buff;         /* (void **bufs, int cnt) 取 RX */
ops->write_buff = zx_write_buff;        /* (void **bufs, int cnt) 写 TX */
ops->close      = zx_tdm_close;         /* 返回 0 */
ops->set_pcm_mode = tdm_set_pcm_mode_two; /* (chan, mode) */
ops->selftest   = ...;                  /* 两处 selftest 指针 */
```

原厂内部环形缓冲布局（相对 `struct tdm_dev`）：

```text
+0x0030 : RX ring, 4 slots * 2 ch * 0x140 = 0xa00
+0x0a30 : TX ring, 4 slots * 2 ch * 0x140 = 0xa00
+0x1430 : RX read index (read_buff 使用 [0x1430]&3，并递增)
+0x1434 : RX ? index
+0x1438 : RX write index (axi_rx_process 使用 [0x1438]&3，并递增)
+0x143c : TX write index (write_buff 使用 [0x143c]&3，并递增)
+0x1440+slot*4 : 每 slot 就绪标志
+0x1460 / +0x1468 : 两个 selftest/测试缓冲指针 (指向 dev+0x1cb8 / dev+0x1cd8)
+0x1470 : TX staging 区 (2 × 0x150 记录，数据在记录 +0x0d)
+0x1710 : RX staging 区 (2 × 0x150 记录，数据在记录 +0x0d)
```

原厂 PCM 模式（`tdm_set_pcm_mode_two(chan, mode)`，存入 `tdm_dev->mode[chan]`：偏移 `+0x20 + chan*4`）：

| mode | 字符串 | 含义 |
|---:|---|---|
| 0 | `G711A_U` | G.711 A-law（原厂空载时两个通道都是 0） |
| 1 | `LINEAR` | 线性 16-bit |
| 2 | `WIDEBAND` | 宽带 |
| 其它 | `unknown defaut to G711A_U` | 默认按 0 处理 |

`axi_rx_process` 的拷贝规则（`dma_cpu + slot*0x2a0` -> `dev + 0x30 + slot*0x280 + ch*0x140`）：
- mode 0：每通道从 8 字节步距的 DMA 数据中取 80 字节（10 ms A-law）。
- mode 1：每通道从 8 字节步距中取 2 字节并交换字节序（`src[1] -> dst[0], src[0] -> dst[1]`），80 帧 → 160 字节 s16。
- mode 2：每帧取 4 字节做宽带扩展（具体映射待实测）。

> **重要未确认项**：原厂内部缓冲每条通道 0x140=320 字节，而上文线性路径单次中断只写 160 字节（80 samples/10 ms）；推测 0x140 是双缓冲/20 ms 窗口或原厂 dsp 每两次中断处理一次。实现 ZWRT 版时**不要照抄 0x140 缓冲区语义**，建议先用独立测试驱动/逻辑分析验证：MFRAME/TSMASK 配置、每 10 ms 实际字节数、字节序和通道偏移，再确定 fxs-core 的 160 字节/10 ms 帧映射。

`zx_read_buff` 语义（供理解原厂 dsp_dev）：
- 驱动根据 `dev->rx_read_idx & 3` 选 slot，把内部 2 通道各 0x140 拷贝到 staging 记录，返回指针数组给 `dsp_dev`，然后递增 RX 读索引；
- `zx_write_buff` 相反：把 staging 中的 TX 数据拷到 `dev + 0xa30 + tx_slot*0x280 + ch*0x140`，递增 TX 写索引。
- 我们实现 fxs-core/ZTE provider 时可直接在驱动内部维护 10 ms 帧环形队列，向上提供 `read()/write()` 或 `fxs_pcm_ops`，无需保留原厂 staging 双缓冲的复杂接口。

---

## 四、ZWRT 侧需要补齐的内核与设备树改动

### 4.1 设备树与板级 DTS（`target/linux/zte/files/arch/arm64/boot/dts/zte/`）

在 `zx279133.dtsi` 中增加（或放在 F7015TV3 DTS 里）：

```dts
/* 可选：把 lsp1_clk 设为 syscon，供 TDM 驱动 regmap 修改 voip-mode-mux */
lsp1_clk: clock-controller@14f00000 {
    compatible = "zte,zx279133-lsp1-clk", "syscon";
    ...
};

tdm0: tdm@14f07000 {
    compatible = "zte,zx27913x-tdm";
    reg = <0x0 0x14f07000 0x0 0x1000>;
    interrupts = <GIC_SPI 47 IRQ_TYPE_LEVEL_HIGH>;
    clocks = <&lsp1_clk ZX279133_LSP1_CLK_TDM0_WCLK>,
             <&lsp1_clk ZX279133_LSP1_CLK_ZSI0_WCLK>,
             <&lsp1_clk ZX279133_LSP1_CLK_ISI0_WCLK>;
    clock-names = "tdmclk", "zsiclk", "isiclk";
    resets = <&lsp1_clk ZX279133_LSP1_RESET_TDM0>,
             <&lsp1_clk ZX279133_LSP1_RESET_TDM0_WCLK>;
    voip-mode-mux = <&lsp1_clk 0x24 0x14 0x02>;
    voip-mode-config = <0 1 2>;
    status = "disabled";
};
```

在 `zx279133-zte-f7015tv3.dts` 中启用并加入 SLIC SPI 子节点：

```dts
&ssp0_pins {
    /* 原厂 ssp0-pins：p1-0..p1-4 */
    pins = "p1-0", "p1-1", "p1-2", "p1-3", "p1-4";
};

&ssp0 {
    status = "okay";
    zte,frame-format = <2>;         /* 原厂 FMT_CTRL=0x72 -> frame format 2 */

    si32192: slic@0 {
        compatible = "skyworks,si32192";   /* 驱动新增匹配 */
        reg = <0>;
        spi-max-frequency = <500000>;
        reset-gpios = <&gpio1 10 GPIO_ACTIVE_LOW>;  /* SLIC_RST */
        /* 预留：interrupt-gpios? 原厂无中断脚，靠轮询 */
    };
};

&tdm0 {
    status = "okay";
};

/* 可选：电话灯 LED_PHONE1 = gpio1.1，低有效 */
leds {
    led-phone {
        function = "phone";
        color = <LED_COLOR_ID_GREEN>;
        gpios = <&gpio1 1 GPIO_ACTIVE_LOW>;
    };
};
```

注意：
- F7015TV3 原厂 `ssp0` 引脚 p1-0..p1-4 与其它外设不冲突；`gpio1.10` 与其他 LED/PHY 引脚无冲突。
- 保持 `&mdio0`、`&pon_i2c` 等现有配置不变。
- TDM 节点基地址在原厂 `/proc/iomem` 中未登记，但物理地址在 DT 中确认；ZWRT 直接映射 `0x14f07000`。

### 4.2 时钟/复位驱动（`target/linux/zte/patches-7.3/100-clk-zx279133.patch`）

当前 ZWRT lsp1 clock 只实现到 `SSP0_WCLK=17` / `RESET_SSP0=4`，需要扩展：

新增时钟 ID（`include/dt-bindings/clock/zte,zx279133-lsp.h`）：

```c
#define ZX279133_LSP1_CLK_SSP1_PCLK   18
#define ZX279133_LSP1_CLK_SSP1_WCLK   19
#define ZX279133_LSP1_CLK_ZSI0_PCLK   20
#define ZX279133_LSP1_CLK_ZSI0_WCLK   21
#define ZX279133_LSP1_CLK_ZSI1_PCLK   22
#define ZX279133_LSP1_CLK_ZSI1_WCLK   23
#define ZX279133_LSP1_CLK_ISI0_PCLK   24
#define ZX279133_LSP1_CLK_ISI0_WCLK   25
#define ZX279133_LSP1_CLK_ISI1_PCLK   26
#define ZX279133_LSP1_CLK_ISI1_WCLK   27
#define ZX279133_LSP1_CLK_TDM0_PCLK   28
#define ZX279133_LSP1_CLK_TDM0_WCLK   29
#define ZX279133_LSP1_CLK_TDM1_PCLK   30
#define ZX279133_LSP1_CLK_TDM1_WCLK   31
```

新增复位 ID（`include/dt-bindings/reset/zte,zx279133-lsp.h`）：

```c
#define ZX279133_LSP1_RESET_SSP1   5
#define ZX279133_LSP1_RESET_ZSI0   6
#define ZX279133_LSP1_RESET_ZSI1   7
#define ZX279133_LSP1_RESET_ISI0   8
#define ZX279133_LSP1_RESET_ISI1   9
#define ZX279133_LSP1_RESET_TDM0   10   /* 对应 tdm0_clk reset bits 0/1 中的第一个 */
#define ZX279133_LSP1_RESET_TDM0_WCLK 11 /* 第二个 reset；具体位映射按 stock DT 调通 */
#define ZX279133_LSP1_RESET_TDM1   12
#define ZX279133_LSP1_RESET_TDM1_WCLK 13
```

寄存器布局（stock DT 描述，lsp_crm 基址 `0x14f00000`）：

| 外设 | 块偏移 | 时钟/复位描述 |
|---|---:|---|
| SSP0 | 0x14 | mux bit9, div bits[11:6], reset bit4（现有） |
| SSP1 | 0x18 | 同 SSP0 |
| ZSI0 | 0x1c | 无 div/mux（默认 25 MHz），reset bit4 |
| ZSI1 | 0x20 | 同上 |
| ISI0 | 0x24 | parent `lsp1_49m152`，div bits[8:7]，reset bit3 |
| ISI1 | 0x28 | 同上 |
| TDM0 | 0x2c | parent `lsp1_49m152`，div bits[9:8]，reset bits {4,5} |
| TDM1 | 0x30 | 同上 |

还需要补齐父时钟：
- PLL `pll_1376m` 的 factor 0x1c（28）输出 `clk49m152`（≈49.152 MHz）；
- topcrm `top_clk_gate2`（reg `0x10e10038`）bit 25 门控出 `lsp1_49m152`；
- 在 topcrm 驱动中增加该 gate 及 PLL 分频输出，并注册到 lsp1_clk 的 parent 列表。
- 目标分频值（原厂实测）：`tdm0_wclk` 1.024 MHz、`tdm0_pclk` 125 MHz、`zsi0_wclk` 25 MHz、`isi0_wclk` 12.288 MHz、`ssp0_wclk` ≈961.5 kHz。

同时把 `lsp1_clk` 节点加 `"syscon"`（与 stock 一致），或增加独立 `lsp1_crm` syscon 节点，供 TDM 驱动通过 regmap 写入 `0x24` 的 bits[21:20]。

### 4.3 内核配置（`target/linux/zte/zx279133/config-7.3`）

当前已有 `CONFIG_SPI=y`、`CONFIG_SPI_MASTER=y`、`CONFIG_REGMAP=y`、`CONFIG_GPIOLIB=y`、`CONFIG_COMMON_CLK=y`、`CONFIG_RESET_CONTROLLER=y`、`CONFIG_DMA_SHARED_BUFFER=y`。

需要新增/修改：

```text
CONFIG_SPI_ZX279133_SSP=y          # 当前是 "# ... is not set"
# 驱动本体建议用普通字符/平台驱动，不强制依赖 SND_SOC；
# 若后续改走 ALSA/chan_alsa 才需要 SND_SOC。
```

如果采用内核树内新驱动（推荐 patch 到 `drivers/misc/` 或 `sound/soc/zte/`），还需在 `Kconfig`/`Makefile` 增加：

```text
CONFIG_ZX279133_TDM=y
CONFIG_SI3219X_PROSLIC=y
CONFIG_ZX279133_FXS=y
```

或按 airoha-voip 方式做成外部 `kmod-*` 包（共源码，与 ZWRT 内核版本树一起编译）。

---

## 五、ZWRT 软件实现方案（后续编码阶段）

### 5.1 分层架构（目标）

```text
Asterisk (PJSIP + chan_fxs.so)
        │  /dev/fxs0 (ioctl/event) + /dev/fxs0-pcm (8k s16le, 160B/10ms)
        ▼
kmod-fxs-core  (airoha-voip 通用层，原样复用)
        ▲  fxs_register_line(&slic_ops, &pcm_ops)
zx279133-fxs provider (新增, 类似 an758x-fxs)
        ├── Si3219x SLIC 驱动 (新增；ProSLIC API + SPI0 + GPIO1.10)
        │       └── SPI0 SSP0 0x14f05000 (现有 ZX279133 SSP 驱动 + DT frame-format=2)
        └── ZX279133 TDM PCM 驱动 (新增)
                └── TDM0 0x14f07000 + AXI DMA 0x1510 buffer + IRQ 22/DT SPI 47
```

与 airoha-voip 的对应关系：

| airoha-voip（AN758x） | ZTE F7015TV3 需要实现 |
|---|---|
| `an758x-pcm` | `zx-tdm`：TDM0 寄存器/DMA/IRQ 与 4 slot 环 |
| `an758x-zsi/csi` | 无（SLIC 控制走标准 Linux SPI，不需要独立 ZSI/CSI transport） |
| `le9641 / pef32001` SLIC 驱动 | `si32192` 驱动（SPI0 + ProSLIC API） |
| `an758x-fxs` provider | `zx279133-fxs` provider（创建 `fxs0` line，绑定 SLIC ops + PCM ops） |
| `fxs-core` | 直接复用 airoha-voip 源码（`fxs_core.c/fxs_dummy.c`） |
| `asterisk-chan-fxs` | 直接复用/按需适配（`chan_fxs.c` 打开 `/dev/fxs0`、`/dev/fxs0-pcm`） |
| `luci-app-voip` + `voip-apply` | 复用，新增 ZTE 板级默认设备名/电话灯 GPIO |

### 5.2 新增内核驱动设计

#### 5.2.1 `zx-tdm`（TDM0 + DMA）

建议做“精简版”：

- 平台驱动匹配 `"zte,zx27913x-tdm"`；
- `probe`: 取 reg/irq/clocks/resets；`dma_alloc_coherent(sizeof=0x1510)`；解析 `voip-mode-mux`/`voip-mode-config`；注册 IRQ；初始化寄存器（按第 3.2 节）；注册字符设备或仅提供内核导出 API（给 `zx279133-fxs` 用）。
- 时钟：`tdmclk=1,023,437 Hz`、`isiclk=12,281,250 Hz`、`zsi=25 MHz`；regmap 设置 `lsp1_crm+0x24 bits[21:20]=2`；复位 assert→50us→deassert。
- DMA/IRQ：
  - 保留原厂 4 slot × 0x2a0 布局和 tail 索引逻辑；
  - 简化掉原厂海量统计/时间调试字段；保留可选 debugfs（/sys/kernel/debug/zx-tdm/regs）用于 bring-up；
  - IRQ 中按原厂逻辑重装 DMA 地址、维护 slot 索引、tasklet 搬运 RX/TX 帧；
  - 实现 TX/RX 环形帧队列（每帧 10 ms，目标 8 kHz 16-bit mono，具体字节序/映射在原厂 loopback 测试确认后固化）。
- 调试接口：提供 `/dev/zx-tdm-pcm` 或 debugfs `loopback`，便于在无 SLIC 时先验证 TDM 自身 TX→RX 回环；支持通过模块参数 `pcm_mode` 选择 G711/LINEAR（默认 LINEAR，避免原厂 `tdm_dev->mode=0` 的 A-law 转换干扰 fxs-core）。
- **先验证 PCM 数据格式**：在实现初期做“TDM 自环 + SLIC 端 loopback”实验，确认：
  - 每 10 ms 帧实际有效采样数（80 samples / 160 B）与通道时隙偏移；
  - 16-bit 字节序；
  - TS_MASK0/帧格式在 `pcmtype=3` 下的选择（原厂 `0xf0f` 已可复用）。

#### 5.2.2 Si32192 SLIC 驱动

- SPI 驱动匹配 `"skyworks,si32192"`（或通用 `"silabs,si3219x"`），挂在 SSP0 CS0；
- 通过 `reset-gpios` 做低 1ms/高 10ms 硬件复位；
- 底层 SPI byte 协议严格按第 2.2 节（读 0x60+reg、写 0x20+reg+val、RAM 间接 0x05..0x0A；字节间 2 µs）；
- 移植 ProSLIC API：
  - 控制回调：`ReadRegister/WriteRegister/ReadRAM/WriteRAM/Reset/Delay/GetTime/Semaphore`；
  - 初始化：`ProSLIC_Init`（或 `Si3219x_Init_with_Options` / `MultiBOM`）加载 `patchData`、通用配置、校准；
  - 线路控制 profile：DC feed / AC impedance / audio gain / ring / tone / PCM preset，使用原厂 `usrline.ko` 中提取的 `Si3219x_*_Presets` 或公开源码中的同版本表；
  - PCM 通路：`ProSLIC_PCMSetup(preset)` 配成**线性 16-bit 8 kHz**（若与原厂 TDM 时序/时隙寄存器不同，按实测调整）；`ProSLIC_PCMTimeSlotSetup(tx_slot, rx_slot)` 对齐 TDM slot（原厂 TDM0 使用 `TS_MASK0=0x0f0f`，需实测 Si32192 默认 slot 0 与 TDM 通道映射）；
  - `ProSLIC_PCMStart/Stop` 与 fxs-core PCM open/close 对齐；
  - 线路事件：
    - `set_ring(cadence)` → `ProSLIC_RingSetup/RingStart/RingStop`；
    - `set_active` → `ProSLIC_SetLinefeedStatus`（ACTIVE/ONHOOK 等）；
    - hook 检测 → 轮询 `ProSLIC_LineMonitor` / hook status（原厂无 SLIC 中断 GPIO，`usrline_scan` 线程以 jiffy 级周期轮询）；3 次消抖；
    - DTMF：Si3219x 支持硬件 DTMF 检测时用 `ProSLIC_DTMFReadDigit`；否则上报 `FXS_CAP_PCM_ONLY` 由 `chan_fxs` 软件检测（chan_fxs 已有该逻辑）。
  - 注意：原厂 `usrline.ko` 为 GPL 声明但包含 ProSLIC 专有代码；移植时确认来源与许可证（MediaTek/IOPSYS 文件头为 GPL-2.0），不要直接搬未授权二进制数据到仓库；必要时以“固件数据表”形式记录来源说明。

#### 5.2.3 `zx279133-fxs` provider

复用 airoha-voip `kernel/an758x-fxs/src/an758x_fxs.c` 的结构：

- 监听 `slic-core` notifier（或直接由 SLIC 驱动 probe 完成后注册）；
- 调用 `fxs_register_line()` 注册一条 line（名字 `line1`）：
  - `fxs_slic_ops`：caps = `FXS_CAP_RING | FXS_CAP_HOOK | FXS_CAP_GAIN`（DTMF 视硬件能力加 `FXS_CAP_DTMF_RX`），实现 init/exit/set_ring/set_active/get_hook/set_ring_cadence；
  - `fxs_pcm_ops`：open/close/read/write/poll/set_echo_cancel，读写 160B/10ms s16le 帧，连接 `zx-tdm` 的帧队列；
- fxs-core 会自动创建 `/dev/fxs0`、`/dev/fxs0-pcm`、`/sys/class/fxs/fxs0/*`；`voip-apply` 负责 chown/chmod 与启动 Asterisk。

### 5.3 软件包与用户态

- 从 airoha-voip（`cc201008/airoha-voip`，ponwrt 中已有源码包）引入以下（GPL-2.0）到 ZWRT：
  - `package/zte/voip/fxs-core`（kmod-fxs-core/fxs-dummy 可按需）
  - `package/zte/voip/asterisk-chan-fxs`
  - `package/zte/voip/luci-app-voip`（含 `voip-apply`、`phone-led`、`/etc/config/voip`）
  - 若新增本板 `zx279133-fxs` / `si32192` 驱动，可作为 `package/zte/voip/kmod-zx-tdm`、`kmod-si32192`、`kmod-zx-fxs`（参考 airoha-voip 的 Kbuild 方式），或直接进 `target/linux/zte/patches-7.3/`；推荐内核核心驱动做成 ZWRT 内核补丁（保证稳定性和版本绑定），fxs-core/chan-fxs/LuCI 做成软件包。
- Asterisk 依赖直接在 ZWRT 已有 `telephony` feed 中（`package/feeds/telephony/asterisk`、`asterisk-g72x` 等）；F7015TV3 的 `zte_f7015tv3.mk` / `target.mk` 中按需加入默认包或作为可选包，避免影响所有板型镜像体积。
- 语音参数落地：
  - `/etc/config/voip`（复用 airoha-voip 字段：lan/voip interface、vlan、auth_username、auth_password、phone_number、codec、ring cadence 等）；
  - `voip-apply` 生成 `/etc/asterisk/pjsip.conf/extensions.conf/fxs.conf`，等待 `/dev/fxs0` 出现并设权限；
  - 湖南电信参考：VLAN 43 IPoE DHCP、802.1p 6、IMS `hu.ctcims.cn:5060`、outbound proxy `172.179.0.9:5060`（备用 `172.178.0.9`）、编码 alaw/g722/ulaw/g729；`auth_username` 是否带 `@hu.ctcims.cn` 及 `from_user` 需以原厂 `VoIPSIPLine` 配置实测确认；
  - `luci-app-voip` 前端 + `phone-led`（可用 gpio1.1 电话灯，可选）；
  - **联调前必须先在原光猫 Web 关闭语音功能/断开语音注册**，避免 IMS 同号码双注册冲突。
- 交换机/网络侧：在 ZWRT 上创建 `pon0.43`/VLAN 43（与现有 PON 管理/上网 VLAN 共存），独立路由表 101 + ip rule，避免默认路由劫持；防火墙放行 SIP/RTP。

---

## 六、文件级实施清单（编码阶段执行）

### 6.1 内核/设备树（ZWRT 仓库）

1. `target/linux/zte/patches-7.3/100-clk-zx279133.patch`（修改）：
   - 增加 PLL `clk49m152` 与 topcrm `lsp1_49m152` gate；
   - 增加 SSP1/ZSI0-1/ISI0-1/TDM0-1 时钟与重置定义、regmap 读写与 set_rate 支持；
   - 更新 `include/dt-bindings/clock/zte,zx279133-lsp.h` 与 `include/dt-bindings/reset/zte,zx279133-lsp.h`。
2. `target/linux/zte/files/arch/arm64/boot/dts/zte/zx279133.dtsi`（修改）：
   - 增加 `tdm0: tdm@14f07000` 节点（默认 disabled），给 `lsp1_clk` 增加 `"syscon"`（或新增 lsp1_crm syscon）。
3. `target/linux/zte/files/arch/arm64/boot/dts/zte/zx279133-zte-f7015tv3.dts`（修改）：
   - `&ssp0` 启用、`zte,frame-format = <2>`，新增 `si32192@0` 子节点（reset-gpios `<&gpio1 10 GPIO_ACTIVE_LOW>`）；
   - `&tdm0` 启用；
   - 可选：`LED_PHONE1` gpio1.1 LED。
4. `target/linux/zte/zx279133/config-7.3`（修改）：
   - `CONFIG_SPI_ZX279133_SSP=y`；
   - 新 TDM/SLIC/FXS 驱动配置项（或外部 kmod 包依赖）。
5. 新内核补丁（建议编号 800+，与现有 700 系列网络补丁不冲突）：
   - `target/linux/zte/patches-7.3/800-misc-zx279133-tdm.patch`：
     - 新增 `drivers/misc/zx279133-tdm.c`（或 `sound/soc/zte/zx-tdm.c`）及 Kconfig/Makefile；实现第 3 节硬件初始化、IRQ、DMA 环、debugfs；
   - `target/linux/zte/patches-7.3/810-misc-si32192-proslic.patch`：
     - 新增 `sound/soc/codecs/si3219x/`（ProSLIC API + 配置/补丁表）和 `drivers/misc/si32192.c`（SPI child 驱动、GPIO 复位、fxs 后端）；
   - `target/linux/zte/patches-7.3/820-misc-zx279133-fxs.patch`：
     - 新增 `drivers/misc/zx279133-fxs.c`（注册 `fxs_head` line，桥接 si32192 与 tdm）；或与 810 合并。
6. `target/linux/zte/image/boards/community/zte_f7015tv3.mk` / `target.mk`（按需）：增加 voip 包选择（可做可选包，默认不塞进所有板型）。

### 6.2 用户态软件包

```text
package/zte/voip/fxs-core/Makefile (+ src from airoha-voip)
package/zte/voip/asterisk-chan-fxs/Makefile (+ src from airoha-voip)
package/zte/voip/luci-app-voip/... (适配 ZTE 板名/默认设备/phone-led GPIO)
（可选）package/zte/voip/zx-voip-defaults/files/etc/config/voip  # F7015TV3 默认值模板
```

### 6.3 关键实现参数速查

| 项目 | 值 |
|---|---|
| SLIC SPI | `ssp0` (`0x14f05000`), CS0, frame-format 2, mode 0, 8-bit, ≤500 kHz |
| SPI 寄存器访问 | 读：`0x60, reg, rd1`；写：`0x20, reg, val`；字节间 `udelay(2)` |
| SPI RAM 访问 | reg5=(addr>>3)&0xE0, reg10=addr&0xff, 数据经 reg6..9，轮询 reg4 bit0 |
| SLIC 复位 | `gpio1.10`（GPIO 26）低 1 ms → 高 10 ms |
| SLIC 芯片 | Si32192，ProSLIC API preset/表见 2.4 |
| TDM0 | `0x14f07000`, IRQ GIC_SPI 47；`tdm_dev->base` 在 probe 中 `of_iomap` |
| TDM 时钟 | tdmclk 1,023,437 Hz；isiclk 12,281,250 Hz；zsi 25 MHz；tdm_pclk 125 MHz |
| TDM pinmux | lsp1_crm `0x14f00000+0x24` bits[21:20] = 2 |
| TDM 寄存器 | 见 3.1；DMA 缓冲 0x1510，0x2a0/slot ×4 RX + ×4 TX，tail 0x1500/0x1504 |
| TDM 初始值 | `0x04=0x00200783`, `0x08=0x00010001`, `0x0c/0x10=0x1e`, `0x1c=0x1fc0`, `0x44=0xf0f`, `0x54=7`, `0x5c/0x68=0x9f` |
| fxs-core PCM | `/dev/fxs0-pcm`: 8000 Hz, s16le, mono, 160 B/10 ms |
| 电话灯（可选） | GPIO 17 = `gpio1.1` (LED_PHONE1) |

---

## 七、分阶段验证计划（编码后执行）

### 阶段 0：基础构建与 DT 生效

- 应用上述 DTS/时钟/配置改动后编译 F7015TV3 镜像；
- 启动后确认：
  ```bash
  cat /proc/device-tree/soc/tdm@14f07000/status         # okay
  cat /sys/kernel/debug/clk/tdm0_wclk/clk_rate         # ≈1024000
  cat /sys/kernel/debug/clk/isi0_wclk/clk_rate         # ≈12288000
  cat /sys/kernel/debug/clk/ssp0_wclk/clk_rate         # ≈961538
  ls /sys/bus/spi/devices                              # spi0.0 存在
  ```
- 若时钟值不对，优先修 lsp1_clk/topcrm 分频和 `lsp1_49m152` gate，再测后续。

### 阶段 1：SPI/SLIC 通路

- 在驱动中只做复位 + `si32192` SPI 读 ID（寄存器 0）验证：
  - 期望能读到芯片 ID（非 0xFF/0x00）；同时确认 FMT_CTRL=0x72、FIFO_CTRL=0x770；
  - 与 `usrline` 原厂 `verify_slicinfo` 的检测逻辑（读 reg0，按 `val & 0xfc` 落在 0xA0..0xC0 选择 Si3217x/3218x 分支）对照；
  - 若读失败：查 `ssp0` 引脚 p1-0..4、`zte,frame-format=<2>`、CS0、`spi-max-frequency`、字节间 2 µs 延迟。
- 加载 ProSLIC API 并执行初始化：
  - `dmesg` 应出现 patch load / chip identify 成功，无 “RAM not communicating / Patch verification failed”；
  - 确认 `ProSLIC_LoadPatch` 的 patch 数据长度/版本正确（对照 `si3219xPatchRevALCQC`）。

### 阶段 2：摘挂机、振铃、PCM 环回

- 通过临时 debug 接口触发：
  - `set_active` / hook 查询：摘挂机应能在轮询中稳定翻转（3 次消抖）；
  - `set_ring`：REG 状态应切到 ringing，能听到振铃（用原厂原机或实际话机验证）；
  - PCM 自环：TDM 内部 loopback 或 `ProSLIC` loopback，确认 `read/write` 回调中能看到 8 kHz/16-bit 有效样本；
  - 验证采样字节序/帧长/通道选择（重点确认 3.4 节未确认项），必要时调整 `TS_MASK0`/slot 映射。
- 生成 `/dev/fxs0`、`/dev/fxs0-pcm`，确认 `cat /sys/class/fxs/fxs0/state`、`hook` 状态随话机变化；用 `test_mode=echo`（通过 `voip`/调试工具）验证本地回声。

### 阶段 3：Asterisk 与用户态

- 安装 `kmod-fxs-core`、`asterisk-chan-fxs`、`asterisk`、`luci-app-voip`；
- `asterisk -rx 'module show like chan_fxs'` 应显示加载成功；
- 配置 SIP 测试账号先做本地回铃/互拨，再切 IMS；
- `voip-apply` 生成 pjsip.conf，确认权限 `asterisk:asterisk 0660` 的设备节点；
- 验证 `pjsip show aors` / `pjsip show registrations`。

### 阶段 4：湖南电信 IMS 联调

1. 先在原 F7015TV3 Web 管理停用语音（释放 IMS 注册），确认不会影响现有宽带/IPTV；
2. 在 ZWRT 上配置 VLAN 43（IPoE DHCP + 802.1p 6）、独立路由表 101；
3. 验证：
   ```bash
   ip addr show <voip-iface>
   nslookup hu.ctcims.cn
   nc -u -v 172.179.0.9 5060
   asterisk -rx 'pjsip show registrations'
   ```
4. 注册成功后测：摘机拨号 -> PSTN 呼出；外部呼入 -> 振铃可听、接听双向语音；挂机释放；DTMF 拨号；长通话稳定性/回声消除。
5. 根据实际 SIP 头格式微调 `auth_username`（是否带 `@hu.ctcims.cn`、号码 `+86`）、`from_user`、`outbound_proxy`。

---

## 八、风险、未确认项与注意事项

1. **TDM PCM 帧格式/长度未在硬件上最终实测**：原厂 `mode=0` 实际是 G711 A-law，且内部 0x140 缓冲与 10 ms 0x280 DMA 的数据排布存在双缓冲/多时隙可能。实现时必须先用"原厂寄存器配置 + 自环/示波器/逻辑分析/驱动日志"确认 8 kHz 16-bit 线性帧的字节序、偏移、每中断样本数，再接到 fxs-core。
2. **TDM 中断位定义存在歧义**：原厂 IRQ 处理中 bit9/bit10 与 `0x19cc` 错误路径混合，且错误掩码与完成位有重叠感；建议实现阶段在运行中的原厂固件上只读采集 `INT_STATUS`（不写配置，用 devmem2/调试）或参考真实触发频率确认后再固化逻辑。
3. **ProSLIC 源码获取与许可证**：公开 MediaTek/IOPSYS 仓库访问受限或已清理；task.md 提到的 `proslic.c` 在当前公开 GitHub 镜像中只有 SPI wrapper，没有完整 `si3219x` 源码。需要在编码阶段提前解决：优先从有权限的 MediaTek/IOPSYS 镜像获取完整 `proslic_api_9.1.0` + `si3219x_patch_A_2017MAY25.c`；否则按 `usrline.ko` 符号/反汇编与 2.4 数据表实现最小 ProSLIC 驱动（工作量大但可行）。同时核对 GPL/ProSLIC 专有部分的合规性。
4. **TDM 时钟驱动修改风险**：lsp1_clk/topcrm 改动会影响现有 SSP0/SD/网络外设；务必保持已有 SSP0 时钟路径不变，只新增独立 ID/gate，并用已有板卡/时钟树回归。
5. **SPI 与 SSP 驱动行为差异**：ZWRT `spi-zx279133-ssp.c` 单次最多 16 字节且每个 transfer 单独操作 CS；SLIC 访问全部是 1 字节，满足要求；但需确认 `clk_set_rate` 频率限制检查（effective <= requested）在 500 kHz 子节点下不会因分频偏差报错。
6. **现场 OTA/配置风险**：实现阶段调试时注意不要覆盖原厂 `parameter tags`、`u-boot`、`others` 等分区；本次分析未做任何写操作。原厂语音必须停用后再测 IMS。
7. **DTMF 与回声消除**：若 Si32192 硬件 DTMF 不可用，使用 chan_fxs 软件检测；回声消除可选 OSLEC（airoha-voip 已有 `oslec.h`）或 Asterisk 原生 app_echo；需实测啸叫/延迟。
8. **电话灯 GPIO**：`LED_PHONE1=gpio1.1` 的极性/初始电平需上板实测（原厂 GPIO 表中 f4=1/f8=1，按低有效 LED 惯例处理，若反相再改 `GPIO_ACTIVE_HIGH`）。

---

## 九、参考资料 / 命令备忘

- 原厂只读采集命令（本次使用）：
  - `/proc/kallsyms`, `/proc/modules`, `/proc/config.gz`, `/proc/capability/*`, `/sys/firmware/fdt`, `/sys/kernel/debug/clk/*`, `/sys/kernel/debug/zx_spi/registers`
  - `devmem2 <phys> w`（只读查看 TDM MMIO / 内核数据）；原厂内核文本虚拟地址与物理地址换算偏移 `virt - phys = 0xffffffbf90000000`（`_text ffffffc010080000 -> 0x80080000`）。
- 关键已分析文件（本地临时工作区，仅本次分析用）：
  - `/tmp/ontfiles/{usrline.ko,dsp_dev.ko,voip_codec.ko,kudp.ko,bspdriver.ko,fdt,config.gz,kallsyms}`
  - `/tmp/ontdump/{tdm.dis,ssp_stock.dis,tdm_dev.bin,tdm_dma.bin,mmio_tdm.bin,gpio_table.bin,names.bin}`
- 参考实现：
  - `pbs05/ponwrt` 中 `feeds/pon/voip` 与 `build_dir/.../airoha-voip-2026.12.18~776aa82/`（fxs-core、chan_fxs、luci-app-voip 接口与文档 `docs/architecture.md`）；
  - ZWRT 现有 `target/linux/zte/patches-7.3/100-clk-zx279133.patch`、`181-spi-zx279133-ssp.patch`、`target/linux/zte/files/arch/arm64/boot/dts/zte/zx279133.dtsi`、`zx279133-zte-f7015tv3.dts`；
  - MediaTek/IOPSYS ProSLIC API 参考路径（见 2.4；编码阶段需确认可访问的源码镜像）。

---

**下一步（后续任务）**：按第六节清单先完成内核/时钟/DTS/SSP 使能与 TDM 自环验证，再接 Si32192 初始化和 fxs-core；每阶段按第七节验收，通过后再进入 Asterisk/IMS 联调。

---

## 十、本次编码实现记录

> 记录时间：2026-12-24。本次已完成从时钟/设备树/TDM 驱动到 Si32192 ProSLIC、fxs-core 桥接及用户态软件包的代码落地；尚未上板实测，硬件验证项见本节最后。

### 10.1 通过原厂光猫补充确认的硬件事实

对光猫 Telnet（`192.168.1.1`，登录凭据不写入文档）保持只读操作，确认了以下与实现直接相关的信息：

```text
tdm0_wclk       = 1024000 Hz    (parent tdm0_clk_div)
tdm0_pclk       = 125000000 Hz  (parent lsp1_pclk)
isi0_wclk       = 12288000 Hz   (parent isi0_clk_div)
isi0_clk_div    = 12288000 Hz   (parent lsp1_49m152)
zsi0_wclk       = 25000000 Hz   (parent lsp1_25m)
ssp0_wclk       = 961539 Hz     (parent ssp0_clk_div)
lsp1_49m152     = 49152000 Hz   (parent clk49m152)
```

关键寄存器只读采样：

```text
lsp1_clk + 0x14 (SSP0) = 0x3010C81B
lsp1_clk + 0x18 (SSP1) = 0x3010081B
lsp1_clk + 0x1c (ZSI0) = 0x00000017
lsp1_clk + 0x24 (ISI0) = 0x2000030B
lsp1_clk + 0x2c (TDM0) = 0x00002F3F
topcrm   + 0x38        = 0x33F1F77F  (bit25, lsp1_49m152 gate)
zx_spi/debug/registers: FMT_CTRL=0x72, FIFO_CTRL=0x770
```

结论与修正：

- `lsp1_49m152` 确实由 `topcrm + 0x38` bit25 门控、由 `pll-1376m / 28` 提供 49.152 MHz。
- TDM0 分频字段位于 `bits[13:8]`（`0x2F3F` 中为 47，one-based 得 /48 → 1.024 MHz）。
- ISI 分频字段为 `bits[9:8]`（`0x2000030B` 中为 3，one-based 得 /4 → 12.288 MHz）。
- `/kmodule/slc/usrline.ko` 存在（219,448 B）；同时从本地 F7015MV3 原厂全量 flash 的 JFFS2 中提取到未 strip 的 `usrline.ko`、`tdm.ko`、`dsp_dev.ko` 等模块，用于分析 ProSLIC/TDM 行为。

### 10.2 内核补丁与设备树

**新增 `target/linux/zte/patches-7.3/101-clk-zx279133-voip.patch`**

- 扩展 `include/dt-bindings/clock/zte,zx279133-lsp.h`：增加 SSP1/ZSI0-1/ISI0-1/TDM0-1 共 14 个时钟 ID（18..31）。
- 扩展 `include/dt-bindings/reset/zte,zx279133-lsp.h`：增加 SSP1、ZSI、ISI、TDM 复位 ID（5..13）。
- 扩展 `include/dt-bindings/clock/zte,zx279133-topcrm.h`：增加 `ZX279133_TOPCRM_CLK_LSP1_49M152 = 36`。
- 扩展 `drivers/clk/clk-zx279133.c`：
  - 新增 `clk49m152 = pll-1376m / 28` 与 `lsp1_49m152` gate（topcrm `0x38` bit25）。
  - lsp1 时钟控制器新增 SSP1、ZSI0/1、ISI0/1、TDM0/1 的 mux/divider/gate 注册。
  - 每个复位 ID 支持独立复位 bit（ZSI bit4、ISI bit3、TDM pclk/wclk 分别为 bit4/bit5）。
  - lsp1_clk 节点新增第五个父时钟 `wclk49m152`。

**DTS 与内核配置**

- `zx279133.dtsi`：
  - `lsp1_clk` 增加 `syscon` 兼容、`wclk49m152` 时钟输入。
  - 新增 `tdm0: tdm@14f07000` 节点（GIC_SPI 47，tdmclk/zsiclk/isiclk，两个 reset，`voip-mode-mux = <&lsp1_clk 0x24 0x14 0x02>`，`voip-mode-config = <0 1 2>`），默认 disabled。
- `zx279133-zte-f7015tv3.dts`：
  - 启用 `&ssp0`（`zte,frame-format = <2>`），新增 `si32192: slic@0`（`skyworks,si32192`，500 kHz，reset-gpios gpio1.10 低有效）。
  - 启用 `&tdm0`。
- `target/linux/zte/zx279133/config-7.3`：开启 `CONFIG_SPI_ZX279133_SSP=y`。
- `target/linux/zte/image/boards/community/zte_f7015tv3.mk`：默认加入 `kmod-fxs-core`、`kmod-zx-tdm`、`kmod-si32192`、`kmod-zx279133-fxs`。

### 10.3 新增内核模块（`package/zte/voip/kernel/`）

#### 10.3.1 `zx-tdm`

- 匹配 `zte,zx27913x-tdm`，映射 `0x14f07000`，请求 GIC_SPI 47。
- 取 `tdmclk`/`zsiclk`/`isiclk`，设置 `tdmclk=1024000`、`isiclk=12288000`，通过 syscon regmap 写入 `voip-mode-mux`（bits21:20=2）。
- 按原厂顺序执行复位与寄存器初始化：`TIMING_CTRL`、`OFFSET`、`TS_MASK0=0x0f0f`、FIFO 复位/使能、DMA 计数 0x9f、初始 slot0/slot1 启动、中断使能 bits6..12、`PROCESS_CTRL=7`。
- `dma_alloc_coherent(0x1510)`；布局按原厂实现：
  - RX slots `0x000 + slot*0x2a0`，TX slots `0xa80 + slot*0x2a0`；
  - tail 索引在 `0x1500/0x1504`，完成索引在 `0x1508`。
- IRQ 处理 bit9（TX DMA）与 bit10（RX DMA），按原厂 tail 递增/模4逻辑重装地址并启动；错误位暂只清状态。
- 结合反汇编确认：DMA slot 数据从 slot 起始偏移 0 开始（不是 0x20）；每 8 字节为一帧，共 80 帧（10 ms）；线性模式下通道 0 使用每帧字节 0..1（大端序），通道 1 使用字节 2..3。
- 向上导出 `zx_tdm_pcm_*` 接口，内部维护 160 B/帧的 TX/RX kfifo，支持非阻塞/阻塞读、帧写入和 poll；PCM 打开时预填 4 帧静音。

#### 10.3.2 `si32192`（ProSLIC 驱动）

- SPI 驱动匹配 `skyworks,si32192`，使用逐字节 SPI 事务并保持字节间 2 µs 延迟：
  - 读寄存器：`0x60 | bank`、`reg`、读 1 字节；
  - 写寄存器：`0x20 | bank`、`reg`、`val`；
  - RAM 间接访问严格按原厂 wrapper：reg5/reg10 地址，reg6..9 数据，轮询 reg4 bit0（最多 201 次）。
- 复位：`reset-gpios` 低脉冲 1 ms，拉高后等待 10 ms；读 reg0 校验 ProSLIC ID（`id & 0xfc` 在 0xA0..0xC0）。
- 初始化序列 `si32192_initdata.c` 由 `usrline.ko` 的 ProSLIC API 调用轨迹（Unicorn 仿真）生成，包含 patch 加载、General Configuration、DC feed/Ring/PCM/Zsynth/Tone/PulseMeter/AudioGain/中断/Linefeed 配置。
  - 脚本支持动态操作：`0x7e` 用户模式进入条件、`0x44`/`0x2c` 读改写、校准轮询（reg0x1d bit7 清零，超时 100/300×10 ms）、DC/DC converter 上电检查与电压爬升轮询、PCM timeslot（0x7f/0x7f）、初始 linefeed=1。
  - 脚本结束后保持线性 PCM 使能（reg0x0b bit4=1）。
- fxs-core SLIC 后端（`FXS_CAP_RING | FXS_CAP_HOOK`）：
  - 振铃：写 linefeed=4，停振铃恢复 linefeed=1；由 delayed work 按 cadence（默认 1000/4000 ms）切换。
  - 摘挂机：30 ms（摘机后 20 ms）轮询 reg0x22 bit1，3 次消抖后向 `/dev/fxs0` 推送 `FXS_EV_HOOK` 事件；振铃高电平期间跳过采样。
  - `set_active()` 恢复 linefeed=1。

#### 10.3.3 `zx279133-fxs`

- 复用 `slic-core` notifier + `fxs-core`，在 SLIC 设备出现且 TDM PCM 就绪时注册 `line1`：
  - `fxs_slic_ops` 来自 `si32192`；
  - `fxs_pcm_ops` 映射到 `zx_tdm_pcm_*`，生成 `/dev/fxs0` 与 `/dev/fxs0-pcm`。

### 10.4 用户态软件包

从 airoha-voip 引入并适配到 ZTE 包目录：

```text
package/zte/voip/include/                 fxs.h, slic.h, zx_tdm.h
package/zte/voip/kernel/fxs-core/         kmod-fxs-core, kmod-fxs-dummy
package/zte/voip/kernel/slic-core/        kmod-slic-core（DEPENDS 改为 @TARGET_zte_zx279133）
package/zte/voip/net/asterisk-chan-fxs/   asterisk-chan-fxs (chan_fxs.so)
package/zte/voip/luci/luci-app-voip/      LuCI 页面、voip-apply、phone-led、/etc/config/voip
```

### 10.5 已执行的编译验证

使用 ZWRT 现有 Linux 7.3.10 内核树与 aarch64-openwrt-linux-gcc 手工交叉编译通过：

```text
drivers/clk/clk-zx279133.o
drivers/spi/spi-zx279133-ssp.o
slic-core.ko / fxs-core.ko / fxs-dummy.ko
zx-tdm.ko
si32192.ko
zx279133-fxs.ko
arch/arm64/boot/dts/zte/zx279133-zte-f7015tv3.dtb
```

`101-clk-zx279133-voip.patch` 已通过 `patch -p1 --dry-run` 验证可在 100 补丁之后的树中干净应用。Asterisk / `chan_fxs.so` 需要选中 telephony feed 的 Asterisk 包后完整构建，本次环境未做完整镜像编译。

### 10.6 上板调试注意事项

1. **优先检查 ProSLIC 初始化日志**：patch 加载、reg0x1a..0x1d 校准轮询、DC/DC converter 电压检查是本实现中依赖原厂时序最多的部分；若失败先看 `dmesg | grep si32192`。
2. **TDM 实际 PCM 帧格式**：本实现按从 `tdm.ko` 反汇编得到的线性模式映射（slot 起始偏移 0、8 字节步长、通道 0 字节 0..1 大端），需用摘机/回声回环确认样本连续性和通道选择。
3. **TDM 中断位**：当前按 bit9=TX DMA、bit10=RX DMA 处理；若上板发现无音频，优先只读观察 `INT_STATUS` 实际触发位并核对 `tx_frames/rx_frames`。
4. **挂机/摘机检测**：`si32192` 以 reg0x22 bit1 轮询并推 `FXS_EV_HOOK`；若事件无响应，检查 SPI 读值及 `hook_streak` 日志。
5. **用户态联调**：镜像启动后确认 `/dev/fxs0`、`/dev/fxs0-pcm` 生成；选中 `luci-app-voip`、`asterisk` 等包后配置 VLAN 43 / IMS 参数，并先在原光猫侧停用语音注册。
