# 上海电信 A+B 双平面 IPTV 配置（`luci-app-zte-iptv`）

本文说明如何只用 `luci-app-zte-iptv` 插件完成上海电信 A/B 双平面机顶盒的单网线接入，不依赖手工修改 `/etc/config/dhcp`、`/etc/config/network`、`/etc/config/firewall`，也不需要旧的 `iptv-hybrid-setup` 自定义脚本。

> 适用：光猫/路由器由 ZWRT 驱动，机顶盒通过一根网线接到一个 LAN 口；A 面为未标记 VLAN 1 的主 LAN 网络，B 面为 802.1Q tagged VLAN 85 的专网。

## 1. 拓扑与数据流

| 平面 | 承载 | 地址/认证 | 在 LAN 口的封装 |
| :--- | :--- | :--- | :--- |
| **A 面（主 LAN）** | `br-lan` 的 VLAN 1 | 主 LAN DHCP（`192.168.1.x`），DHCP Option 125 由主 LAN dnsmasq 下发 | **未标记（untagged）** |
| **B 面（专网）** | 光口子接口 `pon.85`（单播）、`pon.51`（组播）→ `br-lan` 的 VLAN 85 域 | 运营商 B 面 DHCP（如 `30.150.x.x`） | **VLAN 85 tagged** |

- 选中的物理 LAN 口（上海电信预设为 `lan2`）**仍然留在 `br-lan`**，不抽到 `br-iptv`。
- `pon.85` 与 `pon.51` 都作为未标记 VLAN 85 加入 `br-lan`，因此组播 VLAN 51 的流量在 LAN 侧与单播一样以 **VLAN 85 tagged** 输出。
- `pon.51` 与 `pon.85` 之间用 nftables bridge 表 `zte_iptv_hybrid_iso` 隔离，避免组播/单播 VLAN 互窜。
- `br-lan` 运行时开启 `vlan_filtering=1`，关闭 `multicast_snooping` 与 `multicast_querier`；这些**只在运行时设置，不写入 UCI network**。

## 2. 上海电信预设值

插件页面「IPTV 专网 → 专网桥连 → 基础拓扑与 VLAN」提供「**一键填入上海电信 A+B 预设**」，等价值如下：

| 配置项 | UCI 键（`zte_iptv.main`） | 预设值 |
| :--- | :--- | :--- |
| 接入拓扑模式 | `mode` | `ipoe_bridge_hybrid`（A+B 混合口桥接） |
| 上游父接口 | `wan_dev` | `pon` |
| IPTV 业务 VLAN ID | `vlan_id` | `85` |
| 独立组播 VLAN ID | `mcast_vlan` | `51` |
| 绑定的物理 LAN 口 | `lan_ports` | `lan2` |
| 专网认证方式 | `auth_type` | `none` |
| 二层桥接 IGMP Snooping | `bridge_igmp_snooping` | `0`（混合口模式固定关闭网桥 Snooping） |
| A 面认证 DHCP Option 125 | `hybrid_opt125` | `125,00:00:00:00:0c:02:06:48:47:57:2d:43:54:0b:02:00:55` |

`hybrid_opt125` 支持填写完整的 `125,<hex>` 或只填十六进制载荷（冒号/空格/短横线均可），插件会规范化为 `125,aa:bb:...`；留空表示不注入 Option 125。

## 3. 配置步骤（LuCI 页面）

1. 打开 LuCI：**网络 → IPTV 专网**（`admin/network/zte-iptv`）。
2. 在「专网桥连」页的「专网接入拓扑模式」中选择 **A+B 混合口桥接**。
3. 点击「**一键填入上海电信 A+B 预设**」；或手工填写：
   - 上游父接口：`pon`（留空自动识别）
   - IPTV 业务 VLAN ID：`85`
   - 独立组播 VLAN ID：`51`
   - 绑定的物理 LAN 口：勾选接机顶盒的 `lan2`
   - 「专网拨号与认证」页：专网获取地址/拨号方式选 `IPoE 无认证纯 DHCP`（`none`）
4. 核对「A 面认证 DHCP Option 125」为上面的预设值。
5. 点击「**应用专网桥连**」保存并应用。

无需手工改 `/etc/config/dhcp`、`/etc/config/network` 或 `/etc/config/firewall`；也不要在系统里保留旧的 `/usr/sbin/iptv-hybrid-setup`、`/etc/hotplug.d/iface/99-iptv-hybrid`、`/etc/iptv-hybrid-iso.nft` 或 `firewall.iptv_hybrid_iso`。

## 4. 插件自动完成的工作

应用（`zte-iptv-ctl apply`）或开机/重载（`zte-iptv-ctl boot` / hotplug）时，插件会：

- 保持 `br-lan` 的全部物理端口不变（`lan1`–`lan4`，不会抽口）。
- 运行时创建 `pon.<vlan_id>` 与 `pon.<mcast_vlan>` 802.1Q 子接口并挂到 `br-lan`，不写入 `network` UCI。
- 运行时把 `br-lan` 的 `vlan_filtering` 置 1：
  - 所有物理口保留 VLAN 1 PVID untagged（A 面与 LAN1 管理口）；
  - 仅 `lan_ports` 追加 `vlan_id` tagged；
  - `pon.<vlan_id>` 与 `pon.<mcast_vlan>` 以 `vlan_id` pvid untagged 加入，并移除 VLAN 1。
- 关闭 `/sys/class/net/br-lan/bridge/multicast_snooping` 与 `multicast_querier`。
- 将组播子接口 `pon.<mcast_vlan>` 标记为非学习（`bridge link set learning off flood off`、`unicast_flood=0`）：中兴 NPU 的 L2 桥接卸载只有在第二个 PON 口不学习时才接受同一 VLAN 的双 PON 口（`slot mode=pon ... pon=pon.85 mcast=pon.51`）；否则会以 `reject ... reason=multi_pon_ports` 退回 CPU 软桥，导致 VLAN 85 点播/回看与长时间直播不稳定。
- 加载 nftables bridge 表 `zte_iptv_hybrid_iso`（只丢弃 `pon.<mcast_vlan>` ↔ `pon.<vlan_id>` 的转发）。
- 自动把 `hybrid_opt125` 写入主 LAN 的 `dhcp.lan.dhcp_option_force`：
  - 保留原有其它 `dhcp_option_force` 条目，不重复添加；
  - 首次修改前把原始列表快照保存到 `zte_iptv.main._hybrid_prev_force`；
  - 重新加载 dnsmasq，使 `dhcp-option-force=lan,125,...` 生效。
- 禁用或切换模式时：
  - 删除 nft 表、`pon.<vlan_id>` / `pon.<mcast_vlan>` 子接口与所有 VLAN 配置；
  - 通过 network reload 把 `br-lan` 恢复为常规桥接并恢复 `multicast_snooping` 原值；
  - 按快照恢复 `dhcp.lan.dhcp_option_force` 并重载 dnsmasq；
  - 保留 `lan_ports` 与 `hybrid_opt125` 配置，方便再次启用。

> **重要**：插件不会把 `vlan_filtering=1` 或 `bridge-vlan` 写入 `/etc/config/network`；`network.@device[0].vlan_filtering` 始终为 `0`。如果手工持久化这些选项，有可能导致管理口失联。

### 开机与热插拔自愈

- `/etc/hotplug.d/iface/96-zte-iptv`：`lan` 接口 `ifup/ifupdate` 时调用 `zte-iptv-ctl hybrid-sync` 重建运行时状态。
- `/etc/hotplug.d/net/96-zte-iptv`：`pon.<vid>` 设备 `add/move` 时再次同步（ZWRT 自带的 `40-zte-mcast` 会在 PON VLAN 加入桥时把 `multicast_snooping` 打开，这里再把它关回去）。
- `/etc/init.d/zte-iptv`：`boot` / `start_service` 执行 `zte-iptv-ctl boot`，并延迟 5 秒再 `hybrid-sync` 一次，覆盖 `zte-mcast` 同为 `START=96` 的启动顺序。

## 5. 验证要点

### 5.1 配置面

~~~sh
# 运行期桥 VLAN：应看到 lan2 同时有 VLAN 1 untagged 与 VLAN 85 tagged；
# pon.85 / pon.51 为 85 PVID Egress Untagged；br-lan 保持 VLAN 1
bridge vlan show

# 链路归属：pon.85、pon.51 均为 br-lan 的成员，lan1-lan4 仍全部在 br-lan
bridge link show

cat /sys/class/net/br-lan/bridge/vlan_filtering     # 1
cat /sys/class/net/br-lan/bridge/multicast_snooping # 0
cat /sys/class/net/br-lan/bridge/multicast_querier  # 0

nft list table bridge zte_iptv_hybrid_iso

# NPU L2 桥接卸载：应看到 br-lan 的 VLAN 85 PON 槽位（而不是 reject multi_pon_ports）
cat /sys/kernel/debug/zx279133-l2br
# slot[0] mode=pon l3=0 br=br-lan pon=pon.85 mcast=pon.51 ports=lan2:t(85) vf=1 br_vid=85 uni=85 wire=85 mc_vid=51

# Option 125 已由插件写入主 LAN
uci show dhcp.lan | grep dhcp_option_force
grep -n '125,' /var/etc/dnsmasq.conf.* | head

# 确认没有把 vlan_filtering=1 写进 UCI
uci show network.@device[0] | grep -E 'vlan_filtering|ports'
# vlan_filtering='0'；ports 仍为 'lan1' 'lan2' 'lan3' 'lan4'

/usr/sbin/zte-iptv-ctl status
ubus call luci.zte-iptv status
~~~

`status` 中应看到 `active: true`、`mode: "ipoe_bridge_hybrid"`，以及 `hybrid` 下 `vlan_filtering: 1`、`links_present` 含 `pon.85`/`pon.51`、`nft_isolated: true`、`opt125_active: true`、`br_lan_snooping: 0`、`br_lan_querier: 0`。

### 5.2 业务面

- **A 面**：`/tmp/dhcp.leases` 中机顶盒 MAC 获得 `192.168.1.x` 地址（例如 `192.168.1.210`）；dnsmasq 生成的配置包含 `dhcp-option-force=lan,125,00:00:...`。
- **B 面**：机顶盒在 VLAN 85 上获得 `30.150.x.x` 地址；在 `lan2` 上抓包应能看到两行 `vlan 85` 标记：
  - 组播：`233.18.x.x` 的 UDP 流（来自 `pon.51`，VLAN 85 tagged 输出）；
  - 单播：发往 `30.150.x.x` 的 TCP/UDP（来自 `pon.85`）。
- `bridge fdb show` 中同一机顶盒 MAC 应同时出现在 `vlan 1` 与 `vlan 85` 的 `lan2` 上。
- 管理口：`lan1` 仍在 `br-lan` 的 VLAN 1 untagged，SSH/LuCI 与主 LAN DHCP 不受影响。

## 6. 常见故障排查

| 现象 | 常见原因与处理 |
| :--- | :--- |
| **A 平面认证 DHCP 不成功**、机顶盒拿不到 `192.168.1.x` | ① 当前不是 `ipoe_bridge_hybrid`，而是旧的 `ipoe_bridge`（会把 LAN 口抽到 `br-iptv`，A 面必断）；② `dhcp.lan.dhcp_option_force` 缺少 Option 125 或 dnsmasq 未重载；③ `lan2` 已不在 `br-lan`。检查 `bridge link show`、`uci show zte_iptv` 与 `uci show dhcp.lan`，重新应用即可。 |
| **B 面没有地址 / 没有 VLAN 85 流量** | 检查 `bridge vlan show` 是否同时存在 `lan2 ... 85` 与 `pon.85 / pon.51 ... 85`；检查 `/sys/class/net/br-lan/bridge/vlan_filtering` 是否为 1；可执行 `zte-iptv-ctl apply` 或 `zte-iptv-ctl hybrid-sync` 重建运行时状态（不会写 UCI）。 |
| **组播正常但电视卡顿/丢包/重复** | 检查 `multicast_snooping=0`、`multicast_querier=0`；ZWRT 的 `40-zte-mcast` 在 PON VLAN 加入桥时会重开 snooping，插件的 net hotplug 与 init 延迟同步会关回去，可查 `logread` 是否在运行后又被打开。 |
| **无法点播/回看，或直播一段时间后停止** | 先看 `cat /sys/kernel/debug/zx279133-l2br`：若出现 `reject ... dev=br-lan ... br_vid=85 ... reason=multi_pon_ports`，说明组播子接口未被标记为非学习，VLAN 85 四元组退回了 CPU 软桥（该问题已在 ZTE F7005TV3 上定位并修复）。确认 `bridge link show dev pon.51` 为 `learning off flood off` 后重新 `zte-iptv-ctl apply`（或 `hybrid-sync`）；正常时应看到 `slot mode=pon ... pon=pon.85 mcast=pon.51 ... br_vid=85`，修复后机顶盒点播、回看与连续直播实测正常。 |
| **开启后管理口（LAN1）失联** | 确认没有手工把 `vlan_filtering=1` 或 `bridge-vlan` 写入 UCI network。插件只在运行时配置 VLAN；`br-lan` 自身与 `lan1` 始终保留 VLAN 1 PVID untagged。 |
| **切换模式/停用后残留** | 执行 `zte-iptv-ctl disable`（或页面「停用专网并归还端口」）会清理 {nft 表, pon.* 子接口, bridge VLAN} 并恢复 `dhcp.lan.dhcp_option_force` 快照；之后查看 `nft list tables` 应不再有 `zte_iptv_hybrid_iso`。 |
| **不要与旧 ipoe_bridge 纯 B 面模式混用** | `ipoe_bridge` 会把所选 LAN 口抽到 `br-iptv`，只适合纯 B 面透传；A+B 双平面必须使用 `ipoe_bridge_hybrid`，所选口保留在 `br-lan`。 |
| **不要保留旧的 `iptv-hybrid-setup` / `99-iptv-hybrid` / `iptv-hybrid-iso.nft`** | 旧脚本会与插件争抢同一个 LAN 口和 VLAN 配置；迁移到插件前请先停用并备份旧脚本、删除 `firewall.iptv_hybrid_iso` include 与旧 nft 表。 |

## 7. 真机实测记录

在 **ZTE F7005TV3（HW V3.1，ZWRT r0-d8a3519，上海电信 EPON + 上海电信 A+B 双平面机顶盒）** 上按本文配置，并在移除旧自定义脚本后仅由 `luci-app-zte-iptv` 插件（`mode=ipoe_bridge_hybrid`）应用验证：

- 使用 `ipoe_bridge_hybrid` 预设（`pon` / VLAN 85 / 组播 VLAN 51 / `lan2` / `auth_type=none` / Option 125 预设）可一次应用成功，全部物理口保留在 `br-lan`；
- A 面机顶盒获得 `192.168.1.x` 租约（dnsmasq 租约文件可见），`dhcp.lan.dhcp_option_force` 与 dnsmasq 生成配置均含 `125,...`，Option 125 生效；
- `lan2` 上抓到 VLAN 85 tagged 的组播（`233.18.x.x`）与单播（`30.150.x.x`）流量，`pon.51` 计数持续增长；
- **NPU L2 桥接卸载**：`/sys/kernel/debug/zx279133-l2br` 显示 `slot mode=pon l3=0 br=br-lan pon=pon.85 mcast=pon.51 ports=lan2:t(85) vf=1 br_vid=85 ...`（`active_count=2 / pon_active_count=1`）；修复前该槽位为 `reject ... br_vid=85 ... reason=multi_pon_ports`；
- IGMP：OLT 查询后机顶盒的 IGMPv2 report 在 `lan2`（VLAN 85 tagged）、`pon.85`、`pon.51` 均可见；
- **用户真机确认（2026-12-26）：修复 NPU L2 卸载后，机顶盒点播、回看与连续直播正常**；
- 禁用后 `pon.*`、`nft` 表、VLAN 85 与 Option 125 均按预期清理/回滚；重新应用可恢复；
- `ubus call network reload` 后状态保持；模拟 `pon.51` 设备 hotplug 与 init 启动顺序后 `multicast_snooping` 会自动回到 0。

> 注意：不同 OLT/地区的业务 VLAN、组播 VLAN 与 Option 125 可能不同，请以当地抓包或运营商参数为准；不要在公开 Issue/PR 中张贴 LOID、PPPoE 账号密码、SN、MAC 或设备备份。

