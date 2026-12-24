# 在 `fxfall/ZWRT` 基础上为中兴 F7015TV3 增加语音功能——技术实施文档

**目标平台**：ZTE ZXHN F7015TV3（ZX279133 SoC + Skyworks Si32192FM1 SLIC）  
**基础固件**：`fxfall/ZWRT`（ImmortalWrt 25.12-SNAPSHOT / Linux 7.3.9）  
**语音后端参考**：`cc201008/airoha-voip` + `pbs05/ponwrt` 的 Asterisk/FXS 集成方案  
**文档定位**：面向具备内核驱动开发能力的工程师或 AI 辅助开发工具（如 Claude），提供**可执行的移植路线、关键文件定位、代码适配点和调试方法**。


## 一、前置条件与现状确认

### 1.1 硬件与固件事实

| 项目 | 值 |
|---|---|
| SoC | ZX279133（双核 Cortex-A53 @ 1.0GHz） |
| SLIC 芯片 | Skyworks Si32192FM1 |
| 内核版本（ZWRT） | Linux 7.3.9 |
| 语音 VLAN（湖南电信） | VLAN 43，IPoE，802.1p 6 |
| IMS 服务器 | `hu.ctcims.cn:5060` |
| 外部代理 | `172.179.0.9:5060`（备用 `172.178.0.9`） |
| FXS 通道驱动参考 | `asterisk-chan-fxs`（来自 `airoha-voip`） |

### 1.2 原厂固件中已验证存在的内核符号

从 F7015TV3 原厂固件的 `/proc/kallsyms` 中，已经确认以下内核符号存在，说明 **TDM 控制器驱动、Si3219x ProSLIC 驱动、以及 DSP/编解码框架在内核中已经编译或加载**：

- TDM 侧：`zx_tdm_open`、`tdm_register_client`、`tdm_set_pcm_mode`、`zx_tdm_probe_two`、`zx_tdm_init_mode_sel`
- SLIC 侧（`[usrline]`）：`ProSLIC_LoadPatch`、`Si3219x_LineMonitor`、`ProSLIC_PCMStart`、`Si3219x_PCMSetup`、`ProSLIC_RingSetup`
- DSP/Codec：`[dsp_dev]` 的 `DSP_Proc_Tdm_Rx`/`Tx`，`[voip_codec]` 的 `SetPcmLaw`

**这意味着移植工作的核心不是“从零写驱动”，而是：把原厂已经存在的 TDM/SLIC 驱动逻辑，以可编译的形式适配到 ZWRT 的 Linux 7.3.9 内核树中，并接入 Asterisk 用户态语音栈。**

### 1.3 ZWRT 当前状态

ZWRT 仓库本身目前**不包含语音驱动或 Asterisk 语音栈**。`target/linux/zte/` 下的补丁主要覆盖 NPU、PON、交换芯片、IPTV、加密等方向。语音功能需要作为**新的内核补丁 + 新的用户态软件包**加入。


## 二、总体架构与数据通路

```text
电话机 (RJ11)
    │
    ▼
Si32192FM1 SLIC  ──► PCM/TDM 数据流
    │
    ▼
ZX279133 TDM 控制器 (0x14f07000 / 0x14f08000)
    │
    ▼
内核 TDM 驱动 (zx_tdm_* 符号，参考 zx-tdm.c)
    │   /dev/… 或 ALSA PCM 设备
    ▼
Asterisk 通道驱动 (asterisk-chan-fxs 或自定义 ALSA/DAHDI 通道)
    │
    ▼
Asterisk (PJSIP / RTP)
    │
    ▼
VLAN 43 (IPoE DHCP) → 策略路由 → hu.ctcims.cn / 172.179.0.9
```

移植分三层：

1. **内核 TDM 驱动层**：让 Linux 7.3.9 内核能控制 ZX279133 的 TDM 控制器，收发 PCM 帧。
2. **SLIC 芯片驱动层**：让 Si32192 的 ProSLIC API 在 ZX279133 上工作（摘挂机、振铃、馈电、PCM 通路）。
3. **用户态语音栈**：Asterisk + 通道驱动 + SIP/IMS 配置。


## 三、内核 TDM 驱动适配

### 3.1 参考源

Linux 主线历史上存在过 ZTE TDM 控制器驱动 `sound/soc/zte/zx-tdm.c`，作者 Baoyou Xie，提交于 2017 年。该驱动定义了 ZTE TDM 控制器的寄存器模型和 ASoC DAI 实现，是你适配 ZX279133 的**第一参考**。

关键寄存器（以主线驱动为准，需在 ZX279133 上验证偏移）：

| 寄存器 | 偏移 | 用途 |
|---|---|---|
| `REG_TIMING_CTRL` | 0x04 | 时隙宽度、主从模式、时钟选择 |
| `REG_TX_FIFO_CTRL` | 0x0C | TX FIFO 复位 / DMA 使能 |
| `REG_RX_FIFO_CTRL` | 0x10 | RX FIFO 复位 / DMA 使能 |
| `REG_PROCESS_CTRL` | 0x54 | 全局 TX/RX 使能，`PROCESS_TDM_EN` 位 |
| `REG_TS_MASK0` | 0x44 | TDM 时隙掩码 |

主线驱动使用 `snd_dmaengine_dai_dma_data` 接入 DMA 引擎，并通过 `zx_tdm_hw_params` / `zx_tdm_trigger` 控制数据流。

### 3.2 ZX279133 设备树信息（已从原厂固件确认）

在 ZX279133 的设备树中，存在以下节点：

```text
/sys/firmware/devicetree/base/soc/tdm@0x14f07000
/sys/firmware/devicetree/base/soc/tdm@0x14f08000
```

每个节点下包含 `voip-mode-mux`、`voip-mode-config`、`clocks`、`clock-names`、`resets`、`interrupts`、`compatible`、`reg` 等属性。这些属性需要提取出来，写入 ZWRT 的 `target/linux/zte/` 设备树补丁中。

同时，时钟控制器中已存在 `tdm0_clk_div`、`tdm0_wclk`、`tdm0_pclk`、`tdm1_clk_div`、`tdm1_wclk`、`tdm1_pclk` 等时钟节点，说明 TDM 时钟在 ZX279133 上由 `lsp1_clk` 块提供。

### 3.3 具体适配步骤

**Step 1：在 ZWRT 内核树中定位并创建补丁文件**

进入 `target/linux/zte/patches-7.3/`（或对应的 patches 目录，以仓库实际结构为准）。新建补丁，例如 `1000-sound-soc-zte-add-zx279133-tdm.patch`。

**Step 2：将 `zx-tdm.c` 引入内核树**

在 `sound/soc/zte/` 下添加驱动文件，并在 `sound/soc/zte/Kconfig` 和 `Makefile` 中注册。将 `compatible` 字符串改为 ZX279133 设备树中实际使用的值（从 `tdm@0x14f07000/compatible` 读取）。

**Step 3：核对寄存器偏移**

将主线 `zx-tdm.c` 中的寄存器偏移与 ZX279133 实际硬件比对。原厂 `kallsyms` 中有 `tdm_reg_write_two` / `tdm_reg_read_two` / `dump_tdm_reg_two` 等符号，说明 ZX279133 的 TDM 控制器可能存在**双实例**（两个 TDM 控制器）和不同的寄存器布局。如果主线偏移不匹配，需要从原厂闭源模块的反汇编或设备树 `reg` 属性中确认实际基地址，再调整寄存器偏移。

**Step 4：DMA 与中断**

主线驱动使用 `dmaengine` 框架。ZX279133 的 DMA 控制器是否兼容 `snd_dmaengine_dai_dma_data`，需要在 ZWRT 的 DMA 驱动中确认。如果 ZX279133 使用自定义 DMA 接口，可能需要编写一个轻量的 DMA 胶水层，或者改为使用 `PIO` 模式先验证 PCM 数据流是否正常。

**Step 5：编译并验证**

在内核配置中启用：

```text
CONFIG_SND_SOC = y
CONFIG_SND_SOC_ZTE_TDM = y
```

编译后将 `.dtb` 中 TDM 节点 `status = "okay"`。启动后检查：

```bash
dmesg | grep -i tdm
ls /sys/devices/platform/soc/14f07000.tdm/
cat /proc/asound/cards
```

如果出现声卡（如 `zx-tdm`），说明 TDM 控制器已成功 probe。


## 四、Si32192 ProSLIC 驱动适配

### 4.1 参考源

MediaTek 的 RDK-B 仓库中包含完整的 **`si3218x/proslic.c`**，其代码通过 `#ifdef SI3219X` 等宏支持 Si3219x 系列，直接覆盖 Si32192。IOPSYS 的 IOWRT 项目也包含 `proslic_api_9.1.0` 和 `si3219x_mlt.h` 等头文件。

### 4.2 移植策略

**不要把 ProSLIC API 当成“传统字符设备驱动”来写。** ProSLIC API 是一套**函数库**，负责通过 SPI/PCM 带内信令控制 Si32192 的寄存器。你需要做的是：

1. 将 `proslic.c`、`si3218x_intf.c`、`si3218x_LCCB_constants.c`、patch 文件等纳入内核树（通常放在 `sound/soc/codecs/si3218x/`）。
2. 实现一个**平台粘合层**，把 ProSLIC API 的寄存器读写回调（`WriteReg` / `ReadReg`）映射到 ZX279133 上与 Si32192 实际相连的物理总线。
3. 将 ProSLIC API 的 PCM 启动/停止（`ProSLIC_PCMStart` / `ProSLIC_PCMStop`）与 TDM 驱动的 DAI 操作对齐。

原厂 `kallsyms` 显示 `ProSLIC_LoadPatch`、`Si3219x_PCMSetup`、`ProSLIC_PCMStart` 等符号存在，说明原厂固件正是以这种方式集成了 ProSLIC API。你不需要重新发明 SLIC 控制逻辑，只需要**把已有的 Proslic API 接到 ZX279133 的硬件接口上**。

### 4.3 关键接口确认

在 `proslic.c` 中，寄存器访问通常通过类似 `WriteReg(pProslic, channel, reg, value)` 的函数完成。你需要确认：

- Si32192 与 ZX279133 之间的控制总线是 **SPI** 还是 **PCM 带内信令**。原厂设备树中未直接暴露 SLIC 节点，但 TDM 节点的 `voip-mode-mux` / `voip-mode-config` 可能包含 SLIC 控制接口的复用配置。
- 如果原厂 TDM 驱动中已经包含了 `slic_mode_pinmux_init`、`InitSlicChip` 等符号，说明 **SLIC 初始化被整合在 TDM 驱动或一个 companion 驱动中**。参考 `kallsyms` 中的 `[usrline]` 符号命名，原厂很可能有一个名为 `usrline` 的内核模块或内置驱动，同时负责 TDM 和 SLIC。

**建议**：优先从原厂固件中提取 `usrline` 模块的二进制（如果它是 `.ko`），用 `strings` / `objdump` 分析其导出的函数和寄存器地址，作为 ProSLIC 粘合层的直接参考。


## 五、Asterisk 与通道驱动集成

### 5.1 参考 `airoha-voip` 的分层

`cc201008/airoha-voip` 的语音栈结构是：

```text
kernel/slic-core/      → SLIC 通用核心
kernel/fxs-core/       → FXS 线路核心，提供 /dev/fxs0 和 /dev/fxs0-pcm
net/asterisk-chan-fxs/ → Asterisk 通道驱动（chan_fxs.so）
luci/luci-app-voip/    → UCI 配置 + voip-apply 生成 pjsip.conf
```

其中 `asterisk-chan-fxs` 是连接 Asterisk 与 FXS 设备节点的关键。它的存在形式是**一个 Asterisk 通道模块**，通过读写 `/dev/fxs0`（控制）和 `/dev/fxs0-pcm`（PCM 音频流）来工作。

### 5.2 在 ZWRT 上的两种可行路径

**路径 A（推荐）：复用 `chan_fxs` 接口模型，在 ZX279133 上实现兼容的 `/dev/fxs0` + `/dev/fxs0-pcm`**

如果 ZX279133 的 TDM + SLIC 驱动能够向上暴露一对与 `fxs-core` 语义一致的设备节点，那么 `asterisk-chan-fxs` 有机会直接编译并工作。你需要：

- 在 ZWRT 内核树中实现一个 `fxs-core` 的 ZTE 平台后端（或直接使用 `fxs-core` 框架，为其添加 ZTE 平台支持）。
- 确保 `ctl_dev` 和 `pcm_dev` 的 ioctl / 读写语义与 `airoha-voip` 中的定义一致。

这条路径的优点是**上层 Asterisk/LuCI 配置逻辑可以大量复用**；缺点是 ZX279133 的 TDM 驱动需要向上适配 `fxs-core` 的抽象，而不是标准的 ALSA PCM。

**路径 B：使用 Asterisk 的 ALSA 通道（`chan_alsa`）**

如果 TDM 驱动以标准 ALSA PCM 设备（`/dev/snd/pcmC0D0p` 等）暴露音频流，可以直接使用 Asterisk 的 `chan_alsa` 模块，省去自定义 FXS 通道驱动。

但这条路径**无法直接获得摘挂机检测、振铃控制、DTMF 带内检测等 FXS 特定功能**，除非额外通过一个用户态守护进程监听 SLIC 中断并通过 Asterisk 的 `AMI` 或 `AudioSocket` 来控制呼叫状态。实现复杂度并不比路径 A 低，且 Asterisk 侧的呼叫控制逻辑需要完全重写。

**建议：优先路径 A**，因为 `airoha-voip` 已经提供了成熟的 FXS 抽象和 Asterisk 集成，ZX279133 只需要补齐底层驱动到 `/dev/fxs0` 的映射。

### 5.3 Asterisk 软件包

在 ZWRT 的 `package/` 目录下加入 Asterisk 相关包。可以直接参考 `airoha-voip` 的 feed 结构，将 `asterisk`、`asterisk-chan-fxs`、`asterisk-codec-alaw`、`asterisk-codec-g722`、`asterisk-res-rtp-asterisk` 等包引入 ZWRT 的构建系统。ZWRT 基于 ImmortalWrt，软件包框架与 PonWrt 同源，迁移成本较低。


## 六、网络与 IMS 配置（湖南电信）

### 6.1 语音 VLAN 接口

在 ZWRT 的 UCI 网络配置中，为语音创建独立接口：

```uci
config interface 'voip'
    option proto 'dhcp'
    option device 'pon0.43'
    option mtu '1492'
```

VLAN 43 的 IPoE DHCP 接口需要配置 802.1p 优先级 6。如果 ZWRT 的 PON 驱动支持 VLAN 子接口，可以直接使用 `pon0.43`；否则需要在 `network` 配置中通过 `config device` 定义 VLAN。

### 6.2 策略路由

语音接口不应成为默认路由，且需要确保 IMS 流量（`hu.ctcims.cn`、`172.179.0.0/24` 等）走语音接口。使用独立的路由表（例如 `ip4table '101'`，与 `airoha-voip` 的默认值一致），并通过 `ip rule` 将语音源地址绑定到该表。

### 6.3 Asterisk PJSIP 配置

核心字段（对应湖南电信截图）：

```ini
[ims-endpoint]
type=endpoint
transport=transport-udp
context=from-ims
disallow=all
allow=g722
allow=alaw
allow=ulaw
allow=g729
outbound_proxy=sip:172.179.0.9:5060
aors=ims-aor

[ims-aor]
type=aor
contact=sip:hu.ctcims.cn:5060
outbound_proxy=sip:172.179.0.9:5060
auth=ims-auth

[ims-auth]
type=auth
auth_type=digest
username=+86<你的号码>@hu.ctcims.cn
password=<明文SIP密码>
realm=hu.ctcims.cn
```

`auth_username` 是否带 `@hu.ctcims.cn` 后缀、`from_user` 的格式，需要根据原厂 `VoIPSIPLine` 表中 `AuthUserName` / `DigestUserName` 的实际值来确定。PonWrt 的 `voip-apply` 脚本会从 UCI 的 `auth_username` / `auth_password` / `phone_number` 生成这些字段，建议复用该脚本的逻辑，而不是手工维护 `pjsip.conf`。

### 6.4 原光猫侧操作

在 PonWrt/ZWRT 上启用语音注册之前，**必须在原 F7015TV3 的 Web 管理界面中停用语音功能**（或断开原光猫的语音 VLAN），因为电信 IMS 通常只允许一个终端同时注册同一号码。


## 七、调试与验证清单

### 7.1 内核层

```bash
# TDM 驱动 probe 状态
dmesg | grep -iE 'tdm|slic|proslic|si3219|zx_tdm'
ls /sys/bus/platform/devices/14f07000.tdm/
cat /sys/bus/platform/devices/14f07000.tdm/modalias

# 声卡/PCM 设备
cat /proc/asound/cards
cat /proc/asound/pcm

# 时钟状态
cat /sys/kernel/debug/clk/tdm0_wclk/clk_rate
cat /sys/kernel/debug/clk/tdm0_pclk/clk_rate
```

### 7.2 设备节点与通道

```bash
ls -l /dev/fxs* /dev/snd/* 2>/dev/null
# 如果使用 fxs-core 抽象：
cat /proc/fxs0 2>/dev/null
```

### 7.3 Asterisk

```bash
asterisk -rx 'module show like chan_fxs'
asterisk -rx 'pjsip show registrations'
asterisk -rx 'pjsip show endpoints'
asterisk -rx 'pjsip show aors'

# 日志
logread -f | grep -iE 'asterisk|pjsip|fxs|voip'
```

### 7.4 网络连通性

```bash
# 语音接口 IP
ip addr show voip

# DNS 解析
nslookup hu.ctcims.cn

# 到 IMS 的连通性（SIP 5060）
nc -u -v 172.179.0.9 5060
```

### 7.5 分阶段验收

| 阶段 | 验收标准 |
|---|---|
| TDM 驱动 probe | `dmesg` 出现 TDM 声卡注册，`/proc/asound/cards` 有条目 |
| SLIC 初始化 | `dmesg` 出现 Si3219x patch 加载/初始化成功 |
| FXS 摘挂机 | `/dev/fxs0` 可读，摘机/挂机状态变化可被检测 |
| 本地回声 | `test_mode=echo` 时，摘机说话能听到回声 |
| SIP 注册 | `pjsip show registrations` 显示 `Registered` |
| 呼出/呼入 | 摘机拨号可接通 PSTN，来电振铃可接听 |


## 八、风险与注意事项

1. **寄存器偏移不确定性**：主线 `zx-tdm.c` 的寄存器偏移可能与 ZX279133 实际硬件不一致。必须以 ZX279133 设备树 `reg` 属性 + 原厂 `kallsyms` 符号 + 必要时的二进制反汇编交叉验证为准。
2. **SLIC 控制总线未明确**：Si32192 与 ZX279133 之间的控制接口（SPI 或 PCM 带内）在原厂设备树中未直接暴露。`voip-mode-mux` / `voip-mode-config` 属性是首要线索；如果无法确认，需要从原厂 `usrline` 模块的二进制中提取寄存器访问模式。
3. **DMA 兼容性**：如果 ZX279133 的 DMA 控制器不兼容 Linux 主线 `dmaengine` 框架，TDM 驱动的 DMA 部分需要重写，或先降级到 PIO 模式验证功能。
4. **IMS 注册的 SIP 头格式敏感**：电信 IMS 对 `From`、`Contact`、`P-Asserted-Identity` 等头的格式有要求。`auth_username` 带不带 `@hu.ctcims.cn`、号码是否带 `+86`，都需要以原厂 `VoIPSIPLine` 表的实际值为准，逐一试错。
5. **原厂语音驱动闭源**：ZX279133 的 TDM/SLIC 驱动没有公开源码，上述参考源（主线 `zx-tdm.c`、MediaTek `proslic.c`）是**功能等价但非原厂代码**。移植的实质是“用开源实现替代闭源实现”，需要充分的硬件验证。
6. **法规与网络合规**：语音功能涉及运营商 IMS 注册。确保在合法授权范围内操作，不要克隆他人设备身份或干扰运营商网络。


## 九、参考资源清单

| 资源 | 用途 |
|---|---|
| `fxfall/ZWRT` — `target/linux/zte/` | 内核补丁、设备树、配置的存放位置 |
| `torvalds/linux` — `sound/soc/zte/zx-tdm.c`（历史版本） | TDM 控制器驱动蓝图，寄存器模型参考 |
| MediaTek RDK-B — `si3218x/src/proslic.c` | ProSLIC API 完整实现，支持 Si3219x |
| `cc201008/airoha-voip` | `asterisk-chan-fxs`、`fxs-core`、`luci-app-voip` 的参考实现 |
| `pbs05/ponwrt` | ImmortalWrt 上 Asterisk/FXS 集成的构建与配置参考 |
| F7015TV3 原厂 `/proc/kallsyms` | 确认内核中已存在的 TDM/SLIC 符号，定位缺失的用户态环节 |
| 湖南电信语音参数（VLAN 43、`hu.ctcims.cn`、`172.179.0.9`） | PJSIP/IMS 配置的直接依据 |


**总结**：在 ZWRT 上为 F7015TV3 增加语音功能的核心路径是——**用 Linux 主线 `zx-tdm.c` 的框架适配 ZX279133 的 TDM 控制器，用 MediaTek `proslic.c` 的 API 驱动 Si32192，再通过 `asterisk-chan-fxs`（或语义兼容的 `/dev/fxs0` 抽象）接入 Asterisk，最后配置 VLAN 43 + IMS 参数**。内核符号已证实原厂固件中 TDM 和 SLIC 逻辑存在，因此移植的可行性建立在“把已有的硬件控制逻辑用开源方式重新表达”之上，而非从零逆向整颗芯片。