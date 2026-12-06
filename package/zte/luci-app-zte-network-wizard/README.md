# ZWRT 网络向导：独立编包与更新

当前包版本为 **1.4.4-r1**。此插件仅含 LuCI 静态资源、ACL、菜单和 shell 辅助程序，包架构为 IPK `all` / APK `noarch`；修改这些文件后无需重编或刷写固件。目标系统仍须是具有相应 LuCI、网络和 ZTE PON 接口的兼容 ZWRT，`noarch` 不代表任意发行版均可使用。

## 1.4.4 的跳过首次引导

- 首次引导底部新增“跳过引导并隐藏入口”，与临时离开的“稍后设置”分开。确认后进入系统状态，隐藏顶层“设备引导”；“网络 → 设备网络引导”始终保留，之后仍可正常配置。
- 仅以原子写入的 `/etc/zte-network-wizard/skipped` 保存跳过偏好，目录权限 0700、文件权限 0600，不创建 `network.zte_wizard`，不写网络、防火墙或 PON，也不应用已有待保存修改。页面草稿放弃，跳过不等于配置成功。
- 重启和插件升级保留此偏好；`keep.d` 将该目录纳入带配置的系统升级/备份。恢复出厂或不保留配置刷机后重新显示首次引导；仅删除网络向导标记不会清除跳过偏好。
- 取消不保存；只读权限、网络正在受保护应用或 shell 有未提交的网络修改时不能保存跳过。保存失败留在原页面并允许重试，不会误称成功。不支持自动配置的设备也可跳过，无需先通过网络方案校验。
- 已跳过但未配置时，网络入口明确显示跳过提示和用途选择，不假称已有向导配置。原有受保护应用成功后的自动隐藏与回滚保护保持不变。

## 1.4.3 的首次引导入口修复

- 未配置且未跳过时，顶层“设备引导”仍作为默认管理首页；首次受保护应用确认成功后，服务端去掉该顶层菜单标题并禁止其参与默认首页选择，后续管理首页恢复系统状态。“网络 → 设备网络引导”始终保留，展示当前模式并支持再次切换；旧顶层书签仍可访问并转到网络入口。
- 安装、升级和启动时只读检查已提交的 `network.zte_wizard`，旧版已完成向导的设备无需再次应用网络。之后手动改成自定义网络也不重新强迫首次引导；未保存跳过偏好时，删除向导标记会恢复首次入口，恢复出厂则同时清除两类状态。
- 保存草稿、仅点击应用、取消、失败及保护窗口内均不提前隐藏。有限时长的网络事件观察器等待 rpcd 确认或回滚后再读最终配置，合并重复事件且不占用 procd 触发器队列；前端仅响应 LuCI 的 `uci-applied` 成功事件。只读会话不能执行菜单更新。
- rpcd 的空快照目录可能残留，因此不以目录存在与否判断保护窗口。辅助程序使用 `ubus call uci rollback '{}'` 探测：本仓库固定 rpcd 在没有 session 参数时只返回窗口状态，不执行回滚；不提供会话、不修改 rpcd 快照，不提交网络。未知返回值保守保留原菜单。
- 菜单内容原子更新并清除 LuCI 索引缓存，不修改主题、全局登录首页或密码提醒；安装不会切换网络和 PON。

## 1.4.2 的升级与布局修复

- 修复独立升级时新版脚本仍配旧 CSS 的缓存隐患：样式 URL 携带包版本；菜单使用版本化引导脚本，其配置模块也使用版本化文件名，不依赖固件的 LuCI 资源版本变化。后续发版需同步这些版本，页面测试检查与 Makefile 一致。
- 插件自己限制 1200px 内容宽度并居中，底部操作区与主体对齐；重置主题继承的标题内边距及字体，避免 Design 主题造成错位。页头显示界面版本，便于区分设备包版本与浏览器已加载的前端。
- 浏览器回归改用本地 HTTP 服务，验证真实浏览器旧 CSS / JS 缓存及固定 LuCI 模块加载器；同时覆盖仓库固定提交的 Design CSS、320–2315px 布局。设备响应仍为模拟，不代替真机状态、光口或业务验收。
- 不改变网络、防火墙、PON 写入规则或回滚流程；安装更新后重新打开引导页即可检查界面，无需再次应用网络模式。

## 1.4.1 的界面打磨

- 当前模式、管理地址与“切换模式 / 编辑光纤设置”前置，不必滑过所有状态才能操作；桌面将电口与光口状态分栏，手机顺序排列。高级光纤业务与诊断默认折叠，仍可展开访问原 PON 页面。
- 显示物理连接数量、未知端口数量及最近检查时间，支持手动刷新；手动和定时刷新共用读取锁，受保护应用期间暂停。读取失败仍显示未知，“最近检查”不代表读取成功或联网成功。
- LOS、明确的注册失败以警示色和文字展示；有光信号、注册认证成功仅表示对应指标正常。O5、业务就绪、光功率和温度不推断为互联网可用，也不套用未经确认的功率阈值。
- 用途卡片增加选中标识，步骤显示已完成状态；保留键盘焦点和无障碍状态。未改网络 / 防火墙 / PON 写入规则与回滚流程。

## 1.4 系列的引导与状态

- 未完成且未跳过时，LuCI 管理首页默认进入设备引导，首次展示用途选择；受保护应用确认后隐藏顶层首次入口，默认首页恢复系统状态，从“网络 → 设备网络引导”查看当前模式或再次切换。保留旧顶层地址和“稍后设置”，不拦截深层书签，不用浏览器本地存储标记完成。
- 光猫模式直接同步原 `pon.main` 的光口协议和 LOID，支持填写运营商提供的 LOID 密码、Registration ID / PLOAM 密码。密码不回显、留空保留，不进入摘要；仅最终确认后与网络一起受保护应用。未知现存协议可原样保留。
- 直接同步原生 `zte-ponctl status-json` 的公开状态：光口状态、LOS、业务通道、注册认证、收发光功率、光模块温度。业务 VLAN、端口绑定等高级项目仍由原 PON 页面处理，不改 SN / MAC、校准或身份设置。
- 接线图和当前模式页每 5 秒只读刷新物理链路、协商速率及双工；失败 / 未上报显示未知，不保留旧的成功状态。插线、O5、注册成功和业务就绪不代表互联网可用。刷新不覆盖未提交的表单。
- 桌面分栏、手机单列设置和两列端口卡片；390px / 320px 宽度均有浏览器回归覆盖。页面测试使用固定 LuCI DOM / 事件实现与模拟设备响应，不代替真机登录、光口或业务测试。

## 快速编包（不需要完整 SDK）

在此 README 所在目录执行，主机构建过程不安装包、不运行设备服务、不修改网络：

```sh
# 仅首次需要；明确联网，下载到本目录 .tools，不全局安装
./tools/fetch-build-tools.py --apk --ipkg-build
./build-packages.py --check
SOURCE_DATE_EPOCH=1796486400 ./build-packages.py --output ./dist
./tools/verify-packages.py --directory ./dist
python3 tests/packages.test.py
```

输出：

- `dist/luci-app-zte-network-wizard_1.4.4-r1_all.ipk`
- `dist/luci-app-zte-network-wizard-1.4.4-r1.apk`
- `dist/SHA256SUMS`

两种格式共用一次负载快照；检测到编包期间源码变化会拒绝发布，待编辑完成后重跑。版本、依赖、描述、许可证和安装/卸载钩子取自 `Makefile`，不需要维护第二份版本或钩子。固定源码、工具和 `SOURCE_DATE_EPOCH` 可重复得到相同包；未指定时间时默认 `0`，建议发行构建显式固定该值。快速入口不做 JS/CSS 压缩。

### 依赖及工具来源

- Linux、Python 3.9+、标准 shell 工具；IPK 还需要 GNU tar、gzip、find、realpath、date、sed、grep、zcat、wc、sort。
- APK 必须使用支持 `mkpkg`、`verify`、`adbdump`、`extract` 的真实 apk-tools 3.x。绝不以 tar 改名伪造 APK。默认使用 `--compat 3.0.0_pre1`、deflate 压缩、不携带主机扩展属性。
- 引导脚本的静态 APK 工具只支持 **Linux x86_64**，来自 Alpine 官方 HTTPS CDN 的 `apk-tools-static-3.0.11-r0.apk`；IPK 工具来自 `lecheng2018/ZWRT` 固定提交 `9c7a70605bcd1f16a9343bc756752c75dc3555df` 的 `scripts/ipkg-build`。
- 下载 URL 和预置 SHA256 在 `tools/fetch-build-tools.py` 中固定，下载不匹配即失败；`.tools/tools-manifest.json` 记录下载及工具哈希。此 SHA256 校验固定下载内容，不替代发行包签名。工具版本升级应审查官方来源后同时更新 URL、SHA256 和测试，不能只接受新下载的哈希。
- `.tools/` 是可删除/重建的本地缓存，不进入固件或负载。引导脚本不会隐式执行下载的工具；随后由 `--check` 做真实小包能力测试。
- **普通用户可构建两种格式，无需 fakeroot 或提权**。mkpkg 使用专用临时 `--root` 身份目录，把当前构建 UID/GID 在包元数据中映射为 `root:root`；不 chown 源码、不修改主机账号、不访问主机账号文件。身份目录不进入包，能力探测会验证生成包中的所有者。IPK 则规范化归档 UID/GID 为 0。

也可完全离线沿用已有工具和旧参数：

```sh
./build-packages.py --output ./dist \
  --apk /path/to/ZWRT/staging_dir/host/bin/apk \
  --ipkg-build /path/to/ZWRT/scripts/ipkg-build
```

工具发现顺序：显式 `--apk` / `--ipkg-build`、`APK` / `IPKG_BUILD` 环境变量、本插件 `.tools/apk` / 父目录 SDK 的 `staging_dir/host/bin/apk`、父目录 `scripts/ipkg-build`、PATH；本地 `.tools/ipkg-build` 作为回退。显式指定的无效工具会报错，不偷偷替换。

不传工具参数时默认要求 **两种格式**。如只需一种格式或检查一种工具链：

```sh
./build-packages.py --format ipk --check
./build-packages.py --format ipk --output ./dist
./build-packages.py --format apk --output ./dist
# 明确允许只产出实际可用工具对应的格式（缺失格式会诊断，不会伪造）
./build-packages.py --format auto --output ./dist
# 延续旧流程：只提供一个工具参数时仅构建该格式
./build-packages.py --ipkg-build /path/to/scripts/ipkg-build --output ./dist
```

部分构建会保留 `SHA256SUMS` 中其他文件条目。建议每个版本使用单独目录，避免将旧版本误当作本次产物。

## 包校验与测试

```sh
(cd dist && sha256sum -c SHA256SUMS)
./tools/verify-packages.py --directory ./dist
# 单格式包可传 --format ipk 或 --format apk
python3 tests/packages.test.py
```

验证器只读包和源码，临时解包，不安装、不执行包钩子。它检查版本、包名、架构、依赖、许可证、Installed-Size、完整负载字节、root 所有者、包内权限、Makefile 钩子一致性以及 SHA256。APK 使用真实 `apk verify/adbdump/extract`；IPK 验证 ZWRT 的 gzip/tar 容器、`debian-binary`、控制区和数据区。

`tests/packages.test.py` 必须有两条真实工具链，否则明确失败；它在临时源码快照上构建两次，检查逐字节重复性。安装/升级/卸载钩子从实际包中读取，仅将 `/etc/`、`/tmp/` 路径重定向到临时目录，使用假的 init 服务记录调用，验证离线、升级保护、缓存刷新及服务 enable/start/stop/disable，不接触主机服务。

部分受限主机的 `apk extract` 可能将临时文件落为 0700；验证器以 ADB 内 ACL 为权限依据，以解包内容为字节依据，不把宿主挂载/权限行为误判为包内权限。

## 保留原始 SDK / make 单包编译

将整个插件目录放入匹配固件分支的 ZWRT SDK/源码树：

```sh
# 在完整、已准备好工具链和 feeds 的 SDK 根目录
./scripts/feeds update -a
./scripts/feeds install -a
make menuconfig
# 将 LuCI -> Applications -> luci-app-zte-network-wizard 选为 M
make package/zte/luci-app-zte-network-wizard/clean
make package/zte/luci-app-zte-network-wizard/compile V=s
```

产物位于 SDK 的 `bin/packages/`。包格式由该 SDK 的 `CONFIG_USE_APK` 配置决定，一次 SDK 构建不承诺同时产出两种格式；不需要执行整固件 `make`。`Makefile` 继续 include `rules.mk` 和 `feeds/luci/luci.mk`，增加的 prepare hook 仅规范化构建副本权限，不修改源码。

快速入口刻意只处理此插件的无条件依赖和 `htdocs/`、`root/`。新增原生代码、`luasrc/`、`ucode/`、翻译 `po/` 或条件依赖时会拒绝快速编包，须回到匹配 SDK，不应绕过检查。`make package/zte/luci-app-zte-network-wizard/compile` 已在 ZWRT 源码树（`9c7a70605b`，`CONFIG_USE_APK=y`）上验证通过，产物为 `noarch` APK。

## 网络变更的边界

光猫模式默认保留已有 PON 认证与业务，仅在最终确认时应用本次明确填写的注册参数；留空密码保持不变。路由/AP 切换会检查端口、接口、路由和防火墙占用。路由模式遇到受限的 WAN `masq_src` / `masq_dest`，或被禁用、重复、缩窄或改变目标的同名 DHCP/ICMPv6 必需规则时会拒绝写入，需先在高级设置中处理。标准 DHCPv6 的 `fe80::/10` 目的范围允许保留，不会为通过向导而放宽既有策略。向导不是对所有现存防火墙规则的完整审计。

## 回归测试

以下命令只读取本目录源码并用模拟数据运行，不改动主机网络，也不连接设备：

```sh
node --test tests/config.test.mjs tests/modes.test.mjs tests/setup.test.mjs
```

- 三个 `node --test` 文件覆盖网络配置、模式切换和页面逻辑，需要 Node.js 18+。在 ZWRT 源码树内运行时，还会把 `target/linux/zte/files/arch/arm64/boot/dts/zte/*.dts` 的机型标识逐个与 `tests/fixtures/dts-compatible.json` 快照核对；上游新增机型 DTS 时该用例会失败，需要同步更新快照和配置模块的机型表。
- `tests/pon.test.py` 需要带 `/usr/bin/busybox` 的 x86_64 Linux；`tests/packages.test.py` 需要上文的 APK 与 IPK 工具链；`tests/browser.mjs` 需要 Playwright 以及真实 LuCI 的 `luci.js`、`ui.js`（环境变量 `LUCI_JS`、`LUCI_UI_JS`），并在本机启动 HTTP 服务验证浏览器缓存行为。
- 页面与配置测试使用固定的 LuCI DOM / 事件实现和模拟设备响应，不代替真机登录、光口或业务测试。

## 在目标设备手动更新（以下命令不会由构建脚本执行）

只选设备实际使用的包管理器，不混装 APK/IPK。先备份配置、记录当前版本并保存可回退的旧包；建议本地有线管理。这里只给操作说明，开发测试不进行设备安装。

```sh
# 设备上：保留备份到电脑，不要仅留在易失的 /tmp
sysupgrade -b /tmp/zwrt-before-wizard-1.4.4-r1.tar.gz
# 用可信通道传入新包与 SHA256SUMS，先核对来源，再检查 SHA256
cd /tmp/wizard-update
sha256sum -c SHA256SUMS
```

只传入一种格式时，使用发布方针对该包提供的校验行；不能把同时列出两种包但缺少其中一个文件的 `sha256sum -c` 失败忽略掉。

opkg 系统：

```sh
opkg list-installed | grep '^luci-app-zte-network-wizard '
opkg update
opkg install /tmp/wizard-update/luci-app-zte-network-wizard_1.4.4-r1_all.ipk
opkg status luci-app-zte-network-wizard
```

apk 系统（必须是支持 APKv3 的兼容 ZWRT）：

```sh
apk info -v luci-app-zte-network-wizard
apk update
# 本地快速包未签名：只有确认来源和 SHA256 后才对这一次 add 使用该选项
apk add --allow-untrusted /tmp/wizard-update/luci-app-zte-network-wizard-1.4.4-r1.apk
apk info -v luci-app-zte-network-wizard
```

不要通过 `--force-depends`、`--force-overwrite` 或切换不匹配的软件源解决依赖失败。此包依赖 `luci-base`、`luci-mod-network`、`firewall4`、`dnsmasq`、`odhcpd-ipv6only`、`odhcp6c`、`ppp`、`ppp-mod-pppoe`、`jshn`；应由同固件分支的软件源正常解析。正式分发应使用受信任的签名仓库/SDK 签名流程，不应永久关闭签名检查。

安装/升级钩子仅注册/启动向导触发器、刷新 LuCI 缓存和 rpcd，不主动提交网络或修改 PON 参数。更新后重新打开 LuCI 引导页，检查页头“界面版本 1.4.4-r1”和 rpcd 权限；已有旧标签页需要重新加载，必要时退出后重新登录以更新菜单。无需为了检查样式再次应用网络方案。卸载会停止并禁用触发器、刷新缓存，但**不会恢复此前由向导应用的网络/PON 配置**。从旧版本升级时，旧包的卸载钩子由旧包自身决定；新版本无法追溯修复旧钩子。

## 回退与卸载

保留 1.2.0-r1 或上一个经过验证、匹配系统的旧包及其 SHA256。回退只替换插件，不自动逆转已应用的配置：

```sh
# opkg：显式允许降低版本，仅针对保存的可信旧包
opkg install --force-downgrade /tmp/wizard-rollback/luci-app-zte-network-wizard_1.2.0-r1_all.ipk
# apk：本地指定旧包可显式降级；不要加 --latest
apk add --allow-untrusted /tmp/wizard-rollback/luci-app-zte-network-wizard-1.2.0-r1.apk
```

如果需要卸载，按包管理器选择 `opkg remove luci-app-zte-network-wizard` 或 `apk del luci-app-zte-network-wizard`，不要手工删除一部分包文件。网络错误应优先使用 LuCI 的受保护回滚流程或在本地恢复已备份的正确配置；恢复配置/固件是另一项有风险的设备操作，不是安装旧插件包的自动步骤。
