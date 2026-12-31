'use strict';
'require view';
'require dom';
'require poll';
'require uci';
'require ui';
'require form';
'require zte-fpga.api as api';

return view.extend({
	load: function() {
		return Promise.all([
			uci.load('zte_fpga'),
			api.status().catch(function() { return {}; })
		]);
	},

	render: function(data) {
		var st = data[1] || {};
		var prevSample = null;
		var statusBox = E('div', { 'class': 'cbi-section' });
		var busy = false;

		var runAct = function(act, label) {
			if (busy) return;
			busy = true;
			ui.showModal(_('FPGA 控制'), [ E('p', { 'class': 'spinning' }, [ label ]) ]);
			var p = (act === 'kat') ? api.kat() : api.action(act);
			p.then(function(res) {
				busy = false;
				ui.hideModal();
				if (act === 'kat') {
					var ok = !!(res && res.ok);
					ui.addNotification(null, E('p', {}, [
						ok ? ('硬件 KAT 自检全部通过（耗时 ' + (res.elapsed_us || 0) + ' us：AES-128 / AES-256 / ChaCha20-Poly1305 + 篡改拦截）')
						   : ('硬件 KAT 自检未通过：' + ((res && res.error) || '请确认 FPGA 比特流已加载且 fpga0 链路就绪'))
					]), ok ? 'info' : 'warning');
				} else {
					ui.addNotification(null, E('p', {}, [
						(res && res.ok) ? ('操作已执行：' + act) : ('操作失败：' + ((res && res.error) || act))
					]), (res && res.ok) ? 'info' : 'warning');
				}
				return api.status();
			}).then(function(next) {
				if (next) renderPanel(next);
			}).catch(function(err) {
				busy = false;
				ui.hideModal();
				ui.addNotification(null, E('p', {}, [ String(err) ]), 'danger');
			});
		};

		var mkBtn = function(cls, text, fn) {
			return E('button', {
				'type': 'button',
				'class': 'btn cbi-button ' + cls,
				'style': 'margin-right:8px;margin-bottom:6px;',
				'click': fn
			}, [ text ]);
		};

		var renderPanel = function(cur) {
			var hw = (cur && cur.hw) || {};
			var kat = cur && cur.last_kat;
			var nowMs = Date.now();
			var rateText = '等待采样...';
			if (prevSample && nowMs > prevSample.t) {
				var dt = (nowMs - prevSample.t) / 1000.0;
				var dBytes = Math.max(0, Number(hw.net_rx_bytes || 0) - prevSample.rxb) +
				             Math.max(0, Number(hw.net_tx_bytes || 0) - prevSample.txb);
				var dOps = Math.max(0, Number(hw.mb_ops_done || 0) - prevSample.ops);
				rateText = ((dBytes * 8.0) / (dt * 1e6)).toFixed(2) + ' Mbps ｜ Mode B ' + Math.round(dOps / dt) + ' ops/s';
			}
			prevSample = { t: nowMs, rxb: Number(hw.net_rx_bytes || 0), txb: Number(hw.net_tx_bytes || 0), ops: Number(hw.mb_ops_done || 0) };

			var online = !!hw.mgmt_online;
			var tbl = E('table', { 'class': 'table' }, [
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left', 'width': '24%' }, [ E('strong', {}, [ _('FPGA 芯片与固件状态') ]) ]),
					E('td', { 'class': 'td left' }, [
						online ? api.badge('success', 'XC7A100T 协处理器在线') : api.badge('warning', '协处理器离线 (' + (hw.driver_mode || 'standby') + '/' + (hw.driver_state || 'absent') + ')'),
						api.badge('notice', '版本 ' + (hw.magic_ver || '0x00000000')),
						api.badge('neutral', '能力 ' + (hw.crypto_cap || '0x00000000') + ' · 512 密钥槽'),
						((parseInt(hw.crypto_cap || '0', 16) & 0xc0) === 0xc0) ? api.badge('notice', '16槽乱序重组 · 125MHz 6路/81-DSP') : '',
						cur.fttr_enabled ? api.badge('warning', 'FTTR 已开启（冲突互斥）') : api.badge('neutral', 'FTTR 已隔离')
					])
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, [ E('strong', {}, [ _('XMAC0 高速 SerDes 链路') ]) ]),
					E('td', { 'class': 'td left' }, [
						(Number(hw.carrier) === 1) ? api.badge('success', (hw.iface || 'fpga0') + ' · 2500BASE-X UP') : api.badge('danger', (hw.iface || 'fpga0') + ' · Link DOWN'),
						api.badge('neutral', 'MTU ' + (hw.mtu || 0)),
						E('span', {}, [ '实时吞吐: ' + rateText + ' ｜ 累计收/发: ' + api.fmtBytes(hw.net_rx_bytes) + ' / ' + api.fmtBytes(hw.net_tx_bytes) ])
					])
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, [ E('strong', {}, [ _('硬件密码学引擎计数') ]) ]),
					E('td', { 'class': 'td left' }, [
						kat ? (kat.ok ? api.badge('success', 'KAT 自检通过 (' + (kat.elapsed_us || 0) + ' us)') : api.badge('danger', 'KAT 自检异常')) : api.badge('neutral', 'KAT 未执行'),
						E('span', {}, [
							'AES-GCM 块: ' + api.fmtNum(hw.aes_blocks) +
							' ｜ ChaCha20 块: ' + api.fmtNum(hw.chacha_blocks) +
							' ｜ AEAD 鉴权拦截: ' + api.fmtNum(hw.auth_fail) +
							' ｜ MAC RX/TX 帧: ' + api.fmtNum(hw.rx_frames) + ' / ' + api.fmtNum(hw.tx_frames) +
							' (CRC 错: ' + api.fmtNum(hw.crc_err) + ')'
						])
					])
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, [ E('strong', {}, [ _('Mode B 代理批处理 (0x88B5)') ]) ]),
					E('td', { 'class': 'td left' }, [
						hw.mode_b_en ? api.badge('success', 'Mode B 已激活') : api.badge('neutral', 'Mode B 已关闭'),
						cur.prism_running ? api.badge('notice', 'Prism 代理运行中') : api.badge('neutral', 'Prism 未运行'),
						E('span', {}, [
							'批处理 RX/TX 帧: ' + api.fmtNum(hw.mb_rx_frames) + ' / ' + api.fmtNum(hw.mb_tx_frames) +
							' ｜ 已完成 AEAD 子任务: ' + api.fmtNum(hw.mb_ops_done) +
							' ｜ 队列丢包: ' + api.fmtNum(hw.mb_drops)
						])
					])
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, [ E('strong', {}, [ _('Mode A NPU 硬件隧道 (0x8100)') ]) ]),
					E('td', { 'class': 'td left' }, [
						hw.mode_a_en ? api.badge('success', 'Mode A 已激活') : api.badge('neutral', 'Mode A 已关闭'),
						cur.npu_flowtable_active ? api.badge('notice', 'NPU Flowtable 已挂载') : api.badge('neutral', 'NPU Flowtable 待命'),
						api.badge('neutral', 'QoS: ' + (hw.qos === 'modea' ? 'Mode A 严格优先' : '公平轮询 RR')),
						E('span', {}, [
							'Peer 掩码: 0x' + Number(hw.ma_peer_mask || 0).toString(16) +
							' ｜ 封装/解封包: ' + api.fmtNum(hw.ma_enc_pkts) + ' / ' + api.fmtNum(hw.ma_dec_pkts) +
							' ｜ 鉴权/重放/协议丢包: ' + api.fmtNum(hw.ma_auth_drops) + ' / ' + api.fmtNum(hw.ma_replay_drops) + ' / ' + api.fmtNum(hw.ma_proto_drops)
						])
					])
				])
			]);

			var bar = E('div', { 'style': 'margin-top:10px;' }, [
				mkBtn('cbi-button-apply', _('启动 / 重启加速器'), function() { runAct('restart', _('正在加载 FPGA 比特流并同步双模配置…')); }),
				mkBtn('cbi-button-reset', _('停止并待机'), function() { runAct('stop', _('正在关闭 FPGA 加速并切入低功耗待机…')); }),
				mkBtn('cbi-button-action', _('热重载比特流'), function() { runAct('reload_bitstream', _('正在通过 SSP1 25MHz 重新烧录 XC7A100T 比特流…')); }),
				mkBtn('cbi-button-positive', _('运行硬件 KAT 自检'), function() { runAct('kat', _('正在槽位 511 执行三算法硬件 KAT 自检…')); }),
				mkBtn('cbi-button-neutral', _('清零统计计数'), function() { runAct('clear_stats', _('正在清零 FPGA 硬件统计计数器…')); })
			]);

			dom.content(statusBox, [
				E('h3', {}, [ _('实时硬件工作状态') ]),
				tbl,
				bar
			]);
		};

		renderPanel(st);
		poll.add(function() {
			if (busy) return Promise.resolve();
			return api.status().then(function(next) {
				if (next) renderPanel(next);
			}).catch(function() {});
		}, 2);

		var m = new form.Map('zte_fpga', _('Artix-7 XC7A100T 双模密码加速引擎'),
			_('通过 ZX279132 内部 XMAC0 2500BASE-X 高速通道驱动板载 XC7A100T FPGA，同时提供 Mode A（NPU 零 CPU 极速隧道）与 Mode B（Mihomo / sing-box 微批处理 AEAD 协处理器）硬件加解密能力。'));

		var s = m.section(form.NamedSection, 'main', 'main', _('基本与双模仲裁设置'));
		s.addremove = false;
		var o;

		o = s.option(form.Flag, 'enabled', _('启用 FPGA 硬件加密加速'),
			_('开启后系统将通过 SSP1 25MHz 自动加载双模密码比特流并隔离冲突的 FTTR 从光猫驱动。'));
		o.rmempty = false;
		o.default = '1';

		o = s.option(form.Flag, 'mode_b', _('启用 Mode B (0x88B5 代理微批处理协处理器)'),
			_('供 Prism (Mihomo / sing-box) 卸载 ChaCha20-Poly1305 与 AES-128/256-GCM 数据面（槽位 0..499，单帧最高 32 并发子任务）。'));
		o.rmempty = false;
		o.default = '1';

		o = s.option(form.Flag, 'mode_a', _('启用 Mode A (0x8100 NPU 极速硬件隧道)'),
			_('配合 ZX279132 NPU 硬件流表实现 WireGuard Type-4 / Shadowsocks-2022 UDP 零 CPU 硬件加解密隧道（槽位 500..507）。'));
		o.rmempty = false;
		o.default = '1';

		o = s.option(form.ListValue, 'qos', _('双模引擎硬件仲裁优先级'));
		o.value('rr', _('公平轮询 (Round-Robin，兼顾代理与硬件隧道)'));
		o.value('modea', _('Mode A 严格优先 (优先保障 NPU 硬件隧道超低时延)'));
		o.default = 'rr';

		o = s.option(form.Flag, 'boot_kat', _('启动时执行三算法硬件 KAT 自检'),
			_('使用保留槽位 511 自动校验 AES-128-GCM、AES-256-GCM、ChaCha20-Poly1305 与防篡改鉴权逻辑。'));
		o.rmempty = false;
		o.default = '1';

		o = s.option(form.Flag, 'npu_flowtable', _('启用 Mode A NPU Flowtable 硬件卸载'));
		o.rmempty = false;
		o.default = '1';

		o = s.option(form.Value, 'iface', _('FPGA 内部数据面接口'));
		o.default = 'fpga0';
		o.datatype = 'netdevname';

		o = s.option(form.Value, 'mtu', _('数据面接口 MTU (支持 32 批处理帧需 >= 1966)'));
		o.default = '1966';
		o.datatype = 'range(1500,1970)';

		o = s.option(form.Value, 'lan_iface', _('Mode A 内网桥接接口'));
		o.default = 'br-lan';

		o = s.option(form.Value, 'wan_iface', _('Mode A 外网出站接口 (留空自动识别)'));
		o.optional = true;
		o.placeholder = _('自动探测 WAN');

		return m.render().then(function(mapEl) {
			return E('div', {}, [ statusBox, mapEl ]);
		});
	}
});
