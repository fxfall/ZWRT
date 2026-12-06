'use strict';
'require view';
'require uci';
'require rpc';
'require fs';
'require ui';
'require poll';
'require zte-network-wizard.config-1_4_4-r1 as config';

const release = '1.4.4-r1';
const callBoard = rpc.declare({ object: 'luci-rpc', method: 'getBoardJSON', expect: { '': {} } });
const callDevices = rpc.declare({ object: 'luci-rpc', method: 'getNetworkDevices', expect: { '': {} } });
const callStatus = fs.exec.bind(fs, '/usr/libexec/zte-network-wizard-status');
const scenarios = [
	[ 'router', '01', _('网线上网'), _('接上级路由器或光猫，自动获取网络。'), _('一般选这个 · 不需要账号') ],
	[ 'pppoe', '02', _('宽带拨号'), _('上级光猫已经桥接，使用宽带账号上网。'), _('只需宽带账号和密码') ],
	[ 'relay', '03', _('扩展现有网络'), _('作为有线 AP，手机和电脑仍由上级路由器管理。'), _('同一个内网 · 不再套一层路由') ],
	[ 'lan', '04', _('光猫模式'), _('使用本机光口，四个网口全部用于内网。'), _('下一步继续设置光纤注册和业务') ]
];
function element(tag, attributes, children) { return E(tag, attributes, children == null ? [] : Array.isArray(children) ? children : [ children ]); }
function node(id) { return document.getElementById('zw-' + id); }
function value(id, trim) { return node(id) ? (trim === false ? node(id).value : node(id).value.trim()) : ''; }
function checked(id) { return !!(node(id) && node(id).checked); }
function show(id, visible) { if (node(id)) node(id).style.display = visible ? '' : 'none'; }
function field(id, label, widget, description) {
	if (description) widget.setAttribute('aria-describedby', 'zw-help-' + id);
	return element('div', { 'class': 'zw-field' }, [ element('label', { 'for': 'zw-' + id }, label), widget,
		description ? element('small', { id: 'zw-help-' + id }, description) : '' ]);
}
function input(id, label, content, description, type) {
	return field(id, label, element('input', { id: 'zw-' + id, type: type || 'text', value: content || '',
		autocomplete: type === 'password' ? 'new-password' : 'off', spellcheck: 'false' }), description);
}
function select(id, label, choices, selected, description) {
	return field(id, label, element('select', { id: 'zw-' + id }, choices.map(choice =>
		element('option', { value: choice[0], selected: selected === choice[0] ? true : null }, choice[1]))), description);
}
function checkbox(id, label, selected) {
	return element('div', { 'class': 'zw-field' }, [ element('label', { 'class': 'zw-check', 'for': 'zw-' + id }, [
		element('input', { id: 'zw-' + id, type: 'checkbox', checked: selected ? true : null }), label ]) ]);
}
function address(section) { return (config.list(section && section.ipaddr)[0] || '').split('/')[0]; }
function pending(changes) { return Object.keys(changes).some(name => changes[name] && changes[name].length); }
function scenario(mode, proto) { return mode === 'router' && proto === 'pppoe' ? 'pppoe' : mode; }
function name(mode, proto, hardware) {
	if (mode === 'lan' && hardware && !hardware.hasPon) return _('四口交换机');
	if (mode === 'router' && proto === 'static') return _('网线上网（固定 IP）');
	const item = scenarios.find(item => item[0] === scenario(mode, proto));
	return item ? item[2] : _('自定义网络（与向导方案不同）');
}
const draftFields = [ 'mode', 'proto', 'username', 'password', 'wan-ip', 'wan-prefix', 'wan-gateway', 'static-dns', 'relay-ip', 'wan-port', 'dns', 'ipv6', 'vlan', 'mtu', 'uplink', 'relay-gateway', 'relay-dns', 'lan-ip', 'dhcp', 'lan-prefix', 'pon-mode', 'pon-loid', 'pon-password', 'pon-registration' ];

return view.extend({
	handleSave: null,
	handleReset: null,
	load: function() {
		if (this.appliedListener) document.removeEventListener('uci-applied', this.appliedListener);
		this.appliedListener = () => { this.menuUpdate = this.syncMenu(); };
		document.addEventListener('uci-applied', this.appliedListener);
		return Promise.all([ uci.load([ 'network', 'dhcp', 'firewall' ]), callBoard(), callDevices().catch(() => ({})), this.readPonStatus(), this.syncMenu() ]).then(data => {
			this.board = data[1] || {};
			this.board.board_name = this.board.board_name || (this.board.model && this.board.model.id);
			this.hardware = config.profile(this.board);
			this.devices = data[2];
			this.pon = data[3];
			this.lastChecked = new Date();
			return this.hardware && this.hardware.hasPon ? uci.load('pon').catch(() => {}) : null;
		}).then(() => {
			this.current = config.current(uci, this.hardware);
			return uci.changes();
		}).then(changes => {
			this.hasPending = pending(changes);
			try {
				config.validate(uci, this.hardware, this.devices, { mode: 'lan', lanIP: address(uci.get('network', 'lan')) || '192.168.1.1', lanPrefix: config.prefix(uci.get('network', 'lan')), dns: '', dhcp: false });
				this.supported = true;
			} catch (error) { this.layoutError = error.message; this.supported = false; }
		});
	},
	syncMenu: function() {
		if (!L.hasViewPermission()) return Promise.resolve();
		return fs.exec('/usr/libexec/zte-network-wizard-menu', []).then(result => {
			if (result.code !== 0) return;
			const status = JSON.parse(result.stdout || '{}');
			this.skipped = status.skipped === true;
			const landing = /\/admin\/zte-network-wizard\/?$/.test(document.location.pathname);
			if (status.complete === true && (status.changed === true || landing))
				document.location.replace(L.url('admin/network/zte-network-wizard'));
			else if (this.skipped && (status.changed === true || landing))
				document.location.replace(L.url(landing ? 'admin/status/overview' : 'admin/network/zte-network-wizard'));
		}).catch(() => {});
	},
	readPonStatus: function() {
		return callStatus([]).then(result => {
			if (result.code !== 0) return {};
			const status = JSON.parse(result.stdout || '{}');
			return status && typeof status === 'object' && !Array.isArray(status) ? status : {};
		}).catch(() => ({}));
	},
	ponText: function() {
		if (!this.hardware || !this.hardware.hasPon) return _('此型号没有光口，无需控制 PON。');
		if (this.pon.failed || (this.pon.present && [ '0', '1' ].includes(this.pon.tx) &&
			(this.pon.tx !== (this.pon.target === '0' ? '0' : '1') || !!this.pon.running !== (this.pon.target !== '0'))))
			return _('光口未达到配置的目标状态，请检查 PON 诊断，不要视为切换成功。');
		if (!this.pon.present || ![ '0', '1' ].includes(this.pon.tx)) return _('无法确认激光状态，请检查光口驱动。');
		return _('激光：%s；zte-pond：%s').format(this.pon.tx === '1' ? _('已开启') : _('已关闭'), this.pon.running ? _('运行中') : _('已停止'));
	},
	ponLinks: function() {
		if (!this.hardware || !this.hardware.hasPon) return '';
		return element('div', { 'class': 'zw-pon-next' }, [
			element('p', {}, _('注册参数与原 PON 页面共用配置。业务 VLAN、端口绑定等高级设置仍在原页面处理；请仅填写运营商提供的参数。')),
			this.pon.page ? element('div', { 'class': 'zw-link-actions' }, [
				element('a', { href: L.url('admin/network/zte-pon/config'), target: '_blank', rel: 'noopener' }, _('打开光纤注册与 PON 配置')),
				element('a', { href: L.url('admin/network/zte-pon/status'), target: '_blank', rel: 'noopener' }, _('查看光功率与注册状态'))
			]) : element('p', {}, _('未检测到原 PON 管理页面；高级业务设置需要 luci-app-zte-pon。')),
			element('small', {}, _('请勿在两个页面同时修改。此处只有点击“确认并受保护应用”才会保存，打开链接不会应用草稿。'))
		]);
	},
	ponForm: function() {
		if (!this.hardware.hasPon) return '';
		const saved = uci.get('pon', 'main') || {};
		const mode = [ '10gepon', 'xepon' ].includes(saved.mode) ? '10gepon_asym' :
			[ 'xgpon', 'gpon', 'xgspon', 'epon', '10gepon_asym', '10gepon_sym' ].includes(saved.mode) ? saved.mode : '';
		return element('section', { 'class': 'zw-pon-form' }, [
			element('h4', {}, _('光纤接入设置')),
			element('p', { 'class': 'zw-muted' }, _('已同步现有 PON 配置。无需改动时保持原值；注册信息不等于宽带拨号账号。')),
			select('pon-mode', _('光口协议'), [ [ '', _('保留设备当前协议') ], [ 'xgpon', 'XG-PON' ], [ 'gpon', 'GPON' ], [ 'xgspon', 'XGS-PON' ],
				[ 'epon', 'EPON' ], [ '10gepon_asym', '10G-EPON（非对称）' ], [ '10gepon_sym', '10G-EPON（对称）' ] ], mode),
			input('pon-loid', 'LOID', saved.loid, _('仅填写运营商分配的 LOID，最多 24 个 ASCII 字符。')),
			input('pon-password', _('LOID 密码'), '', saved.loid_password ? _('已有密码；留空保留，不会回显。') : _('不需要时留空；最多 12 个 ASCII 字符。'), 'password'),
			input('pon-registration', _('Registration ID / PLOAM 密码'), '', saved.registration_id ? _('已有注册密码；留空保留，不会回显。') : _('普通文本最多 36 字符；十六进制使用 hex: 前缀。'), 'password'),
			element('details', { 'class': 'zw-advanced zw-pon-more' }, [ element('summary', {}, _('高级光纤业务与诊断')), this.ponLinks() ])
		]);
	},
	ponMetrics: function() {
		const s = this.pon || {}, unknown = _('未知');
		const flag = (v, yes, no) => v === '1' ? yes : v === '0' ? no : unknown;
		const number = (v, min, max, unit) => v !== '' && v != null && Number.isFinite(Number(v)) && Number(v) >= min && Number(v) <= max ? Number(v).toFixed(2) + ' ' + unit : unknown;
		const auth = [ _('初始化'), _('注册认证成功'), _('LOID 不存在'), _('注册密码不匹配'), _('LOID 重复') ];
		const rows = [ [ _('光口状态'), s.onu_state || unknown, 'neutral' ],
			[ _('接收光信号'), flag(s.rx_los, _('丢失（LOS）'), _('有光信号')), s.rx_los === '1' ? 'warning' : s.rx_los === '0' ? 'good' : 'neutral' ],
			[ _('业务通道'), flag(s.service_ready, _('已就绪（非互联网检测）'), _('尚未就绪')), 'neutral' ],
			[ _('注册认证'), /^[0-4]$/.test(s.authentication || '') ? auth[Number(s.authentication)] : _('未上报'), s.authentication === '1' ? 'good' : /^[2-4]$/.test(s.authentication || '') ? 'warning' : 'neutral' ],
			[ _('接收光功率'), number(s.rx_power, -60, 20, 'dBm'), 'neutral' ], [ _('发送光功率'), number(s.tx_power, -60, 20, 'dBm'), 'neutral' ],
			[ _('光模块温度'), number(s.temperature, -50, 150, '°C'), 'neutral' ] ];
		return rows.map(row => element('div', { 'class': 'zw-metric zw-metric-' + row[2] }, [ element('small', {}, row[0]), element('strong', {}, row[1]) ]));
	},
	portSummary: function() {
		if (!this.hardware) return _('端口信息不可用');
		const links = this.hardware.ports.concat(this.hardware.dedicatedWan || []).map(port => this.devices && this.devices[port] && this.devices[port].link);
		const connected = links.filter(link => link && link.carrier === true).length;
		const unknown = links.filter(link => !link || typeof link.carrier !== 'boolean').length;
		return _('%s / %s 个网口已连接').format(connected, links.length) + (unknown ? _(' · %s 个未知').format(unknown) : '');
	},
	liveTime: function() {
		const time = this.lastChecked ? [ this.lastChecked.getHours(), this.lastChecked.getMinutes(), this.lastChecked.getSeconds() ].map(n => String(n).padStart(2, '0')).join(':') : '—';
		return this.livePending ? _('正在读取设备状态…') : _('最近检查 %s · 每 5 秒刷新').format(time);
	},
	liveTools: function(id) {
		return element('div', { 'class': 'zw-live-tools' }, [ element('small', { id: 'zw-' + id + '-time' }, this.liveTime()),
			element('button', { id: 'zw-' + id + '-refresh', type: 'button', 'class': 'cbi-button zw-refresh', click: ui.createHandlerFn(this, this.pollStatus) }, _('刷新实时状态')) ]);
	},
	updateLiveTools: function() {
		[ 'current', 'setup' ].forEach(id => {
			if (node(id + '-time')) node(id + '-time').textContent = this.liveTime();
			if (node(id + '-refresh')) node(id + '-refresh').disabled = !!(this.livePending || this.applying || this.staged || this.leaving);
			if (node(id + '-count')) node(id + '-count').textContent = this.portSummary();
		});
	},
	livePon: function(id) {
		if (!this.hardware || !this.hardware.hasPon) return '';
		return element('section', { 'class': 'zw-live' }, [ element('h4', {}, _('光口实时状态')),
			element('p', { id: 'zw-' + id + '-text', 'class': 'zw-muted' }, this.ponText()),
			element('div', { id: 'zw-' + id, 'class': 'zw-metrics' }, this.ponMetrics()),
			element('small', {}, _('每 5 秒只读刷新；O5 / 注册成功、光信号和网线连接均不代表互联网可用。')) ]);
	},
	updateLive: function() {
		[ 'current-pon', 'setup-pon' ].forEach(id => {
			if (node(id)) node(id).replaceChildren(...this.ponMetrics());
			if (node(id + '-text')) node(id + '-text').textContent = this.ponText();
		});
		if (node('ports')) node('ports').replaceChildren(...this.portNodes(value('mode'), value('wan-port'), value('uplink')));
		if (node('current-ports')) {
			const marker = uci.get('network', 'zte_wizard') || {};
			node('current-ports').replaceChildren(...this.portNodes(this.hasPending ? null : this.current.mode, marker.wan_port, marker.relay_uplink));
		}
	},
	pollStatus: function() {
		if (this.livePending || this.applying || this.staged || this.leaving) return Promise.resolve();
		this.livePending = true; this.updateLiveTools();
		return Promise.all([ callDevices().catch(() => ({})), this.readPonStatus() ]).then(data => {
			this.devices = data[0] || {}; this.pon = data[1]; this.lastChecked = new Date(); this.updateLive();
		}).finally(() => { this.livePending = false; this.updateLiveTools(); });
	},
	render: function() {
		const board = this.board, model = (board.model && board.model.name) || board.board_name || _('未知设备');
		const header = element('div', { 'class': 'zw-header' }, [ element('div', {}, [ element('span', { 'class': 'zw-eyebrow' }, 'ZWRT · NETWORK SETUP'),
			element('h2', {}, _('设备网络引导')), element('p', {}, _('选好用途，接好网线，其余交给向导。')) ]),
			element('div', { 'class': 'zw-device' }, [ element('strong', {}, model), element('small', {}, board.board_name), element('small', { 'class': 'zw-version' }, _('界面版本 %s').format(release)) ]) ]);
		const dashboard = element('section', { id: 'zw-dashboard', 'class': 'zw-panel zw-dashboard', style: this.current.configured ? '' : 'display:none', 'aria-labelledby': 'zw-current-title' }, [
			element('div', { 'class': 'zw-overview' }, [ element('div', {}, [
				element('span', { 'class': 'zw-eyebrow' }, _('当前设备用途')),
				element('h3', { id: 'zw-current-title', tabindex: '-1' }, this.hasPending ? _('存在待应用修改，当前模式暂不确定') : name(this.current.mode, this.current.proto, this.hardware)),
				element('p', { 'class': 'zw-address' }, [ _('管理地址'), element('strong', {}, this.current.address || address(uci.get('network', 'lan')) || _('未知')) ]) ]),
				element('span', { 'class': 'zw-badge' }, _('配置概览 · 非联网检测')) ]),
			element('div', { 'class': 'zw-link-actions zw-primary-actions' }, [
				element('button', { id: 'zw-switch', type: 'button', 'class': 'cbi-button cbi-button-apply', disabled: this.supported ? null : true, click: () => this.openWizard() }, _('切换模式')),
				this.current.mode === 'lan' && this.hardware && this.hardware.hasPon ? element('button', { id: 'zw-edit-pon', type: 'button', 'class': 'cbi-button', disabled: this.supported ? null : true, click: () => { if (!this.locked()) { this.openWizard(); this.setStep(1); } } }, _('编辑光纤设置')) : '',
				element('a', { href: L.url('admin/system/flash'), target: '_blank', rel: 'noopener' }, _('备份配置（新窗口）')) ]),
			this.liveTools('current'),
			element('div', { 'class': 'zw-dashboard-grid' + (this.hardware && this.hardware.hasPon ? '' : ' zw-no-pon') }, [
				this.hardware ? element('section', { 'class': 'zw-current-wiring' }, [ element('div', { 'class': 'zw-section-heading' }, [
					element('h4', {}, _('当前网口与物理连接')), element('span', { id: 'zw-current-count', 'class': 'zw-count' }, this.portSummary()) ]),
					element('div', { id: 'zw-current-ports', 'class': 'zw-ports' }, this.portNodes(this.hasPending ? null : this.current.mode,
						uci.get('network', 'zte_wizard', 'wan_port'), uci.get('network', 'zte_wizard', 'relay_uplink'))),
					element('small', {}, _('端口用途来自配置，指示灯表示物理链路；已连接不等于可以上网。')) ]) : '',
				this.livePon('current-pon') ]),
			this.current.mode === 'lan' && !this.hasPending && this.hardware && this.hardware.hasPon ? element('details', { 'class': 'zw-advanced zw-pon-more' }, [
				element('summary', {}, _('高级光纤业务与诊断')), this.ponLinks() ]) : ''
		]);
		const pendingNotice = element('p', { id: 'zw-pending', 'class': 'zw-notice', role: 'status', style: this.hasPending ? '' : 'display:none' }, _('检测到待应用修改：这里读取的配置可能尚未生效。请先在 LuCI 的“未保存的配置”中应用或撤销，再刷新本页。向导不会替你处理或合并这些修改。'));
		const skippedNotice = this.skipped && !this.current.configured ? element('p', { 'class': 'zw-notice', role: 'status' }, _('已跳过首次引导，顶层入口保持隐藏。现有网络未被修改；你仍可在此选择用途并开始配置，跳过不代表已完成网络配置。')) : '';
		if (this.livePoll) poll.remove(this.livePoll);
		this.livePoll = () => this.pollStatus();
		poll.add(this.livePoll, 5);
		if (!this.supported) return element('div', { 'class': 'zw-wizard' }, [
			element('link', { rel: 'stylesheet', href: L.resource('zte-network-wizard/setup.css') + '?v=' + release }), header, pendingNotice, skippedNotice, dashboard,
			element('div', { 'class': 'zw-notice' }, [ element('p', {}, this.layoutError),
				element('a', { href: L.url('admin/network/network') }, _('打开高级网络设置')), this.ponLinks() ]) ]);
		const lan = uci.get('network', 'lan') || {}, wan = uci.get('network', 'wan') || {}, wizard = uci.get('network', 'zte_wizard') || {};
		const mode = this.current.mode || (this.hardware.dedicatedWan ? 'router' : 'lan');
		const proto = [ 'dhcp', 'static', 'pppoe' ].includes(wan.proto) ? wan.proto : 'dhcp';
		const wanPort = this.hardware.dedicatedWan || (this.hardware.ports.includes(wizard.wan_port) ? wizard.wan_port : this.hardware.ports[0]);
		const uplinks = this.hardware.ports.concat(this.hardware.dedicatedWan || []);
		const uplink = uplinks.includes(wizard.relay_uplink) ? wizard.relay_uplink : this.hardware.dedicatedWan || this.hardware.ports[0];
		const choices = names => names.map(port => [ port, port === this.hardware.dedicatedWan ? _('独立 WAN（%s）').format(port) : port.toUpperCase() ]);
		this.step = 0;
		this.oldAddress = address(lan);
		this.editing = !this.current.configured;
		return element('div', { 'class': 'zw-wizard', change: () => this.refresh(), input: () => this.refresh() }, [
			element('link', { rel: 'stylesheet', href: L.resource('zte-network-wizard/setup.css') + '?v=' + release }), header, pendingNotice, skippedNotice, dashboard,
			!L.hasViewPermission() ? element('p', { 'class': 'zw-notice' }, _('当前为只读会话：可以查看，不能应用。')) : '',
			element('div', { id: 'zw-editor', style: this.editing ? '' : 'display:none' }, [
				element('ol', { 'class': 'zw-steps' }, [ _('选择用途'), _('接线与设置'), _('确认应用') ].map((text, i) =>
					element('li', { id: 'zw-progress-' + i, 'aria-current': i === 0 ? 'step' : null }, [ element('span', {}, String(i + 1)), text ]))),
				element('input', { id: 'zw-mode', type: 'hidden', value: mode }),
				!this.current.mode ? element('p', { 'class': 'zw-notice' }, _('尚未识别为已确认的向导方案。下面只是待选草稿，不表示当前用途；查看、选择和取消都不会保存。已有自定义网络请先备份并核对高级设置。')) : '',
				element('p', { id: 'zw-error', 'class': 'zw-notice', role: 'alert', tabindex: '-1', style: 'display:none' }),
				element('p', { id: 'zw-apply-state', 'class': 'zw-notice', role: 'status', style: 'display:none' }),
				element('section', { id: 'zw-step-0', 'class': 'zw-panel' }, [
					element('h3', { id: 'zw-title-0', tabindex: '-1' }, _('这台设备用来做什么？')),
					element('div', { 'class': 'zw-scenarios' }, scenarios.map(item => element('button', { id: 'zw-card-' + item[0], type: 'button', 'class': 'zw-card',
						'aria-pressed': scenario(mode, proto) === item[0] ? 'true' : 'false', click: () => this.choose(item[0]) }, [
						element('span', { 'class': 'zw-card-top' }, [ element('span', { 'class': 'zw-card-number' }, item[1]), element('span', { 'class': 'zw-card-check', 'aria-hidden': 'true' }, '✓') ]), element('strong', {}, item[0] === 'lan' && !this.hardware.hasPon ? _('四口交换机') : item[2]),
						element('span', {}, item[0] === 'lan' && !this.hardware.hasPon ? _('四个 LAN 口接入同一个内网。') : item[3]),
						element('small', {}, item[0] === 'lan' && !this.hardware.hasPon ? _('此设备无光口') : item[4]) ]))),
					element('p', { id: 'zw-selection', 'class': 'zw-selection', role: 'status' }, _('已选择：%s').format(name(mode, proto, this.hardware)))
				]),
				element('section', { id: 'zw-step-1', 'class': 'zw-panel', style: 'display:none' }, [
					element('h3', { id: 'zw-title-1', tabindex: '-1' }, _('按图接线，就快好了')),
					element('div', { 'class': 'zw-columns' }, [ element('div', {}, [
						element('div', { id: 'zw-router-options', style: mode === 'router' ? '' : 'display:none' }, [
							select('proto', _('上网方式'), [ [ 'dhcp', _('自动上网（推荐）') ], [ 'pppoe', _('宽带账号拨号') ], [ 'static', _('运营商给了固定 IP') ] ], proto),
							element('p', { id: 'zw-auto-help', 'class': 'zw-success', style: proto === 'dhcp' ? '' : 'display:none' }, _('不用填写任何参数，接好网线后点击“检查配置”即可。')),
							element('div', { id: 'zw-pppoe-options', style: proto === 'pppoe' ? '' : 'display:none' }, [
								input('username', _('宽带账号'), wan.username), input('password', _('宽带密码'), '', wan.password ? _('已保存密码；不修改可以留空。') : '', 'password') ]),
							element('div', { id: 'zw-static-options', style: proto === 'static' ? '' : 'display:none' }, [
								input('wan-ip', _('运营商给的 IP 地址'), proto === 'static' ? address(wan) : ''),
								input('wan-prefix', _('子网前缀'), config.prefix(wan), _('一般是 24，等同 255.255.255.0。'), 'number'),
								input('wan-gateway', _('网关地址'), proto === 'static' ? wan.gateway : ''), input('static-dns', _('DNS 地址'), proto === 'static' ? config.list(wan.dns).join(' ') : '') ])
						]),
						element('div', { id: 'zw-relay-options', style: mode === 'relay' ? '' : 'display:none' }, [
							element('p', {}, _('只需选一个以后登录本设备的地址。上级路由器负责分配手机、电脑的网络地址。')),
							input('relay-ip', _('以后登录本设备的地址'), address(lan) || '192.168.1.2', _('例如上级路由器是 192.168.1.1，可用未占用且不在它地址池内的 192.168.1.2。不是单臂旁路由。')) ]),
						element('div', { id: 'zw-lan-options', style: mode === 'lan' ? '' : 'display:none' }, [
							element('p', { 'class': 'zw-success' }, this.hardware.hasPon ? _('四个网口都作内网，保留现有管理地址。光纤参数可在这里核对并一起应用。') : _('四个 LAN 口接入同一内网，独立 WAN 不使用；此型号没有光口。')), this.ponForm() ]),
						element('details', { id: 'zw-advanced', 'class': 'zw-advanced' }, [ element('summary', {}, _('高级设置（一般不用改）')),
							element('div', { id: 'zw-router-advanced', style: mode === 'router' ? '' : 'display:none' }, [
								select('wan-port', _('上联网口'), choices(this.hardware.dedicatedWan ? [ this.hardware.dedicatedWan ] : this.hardware.ports), wanPort),
								input('dns', _('自定义 DNS（可选）'), proto === 'static' ? '' : config.list(wan.dns).join(' ')), 
								checkbox('ipv6', _('同时启用 IPv6'), uci.get('network', 'wan6', 'disabled') !== '1' && wan.ipv6 !== '0'),
								input('vlan', _('上联网口 VLAN（可选）'), uci.get('network', 'zte_wizard_wan_vlan', 'vid'), _('没有明确要求请留空。'), 'number'),
								input('mtu', _('MTU（可选）'), wan.mtu, _('留空使用默认值。'), 'number') ]),
							element('div', { id: 'zw-relay-advanced', style: mode === 'relay' ? '' : 'display:none' }, [
								select('uplink', _('连接上级路由器的网口'), choices(this.hardware.ports.concat(this.hardware.dedicatedWan || [])), uplink),
								input('relay-gateway', _('上级路由器地址（可选）'), lan.gateway, _('供本设备联网使用，不影响桥接终端。')),
								input('relay-dns', _('本设备的 DNS（可选）'), config.list(lan.dns).join(' ')) ]),
							element('div', { id: 'zw-management-options', style: mode === 'relay' ? 'display:none' : '' }, [
								input('lan-ip', _('以后登录本设备的地址'), address(lan) || '192.168.1.1'),
								checkbox('dhcp', _('由本设备给内网终端分配地址'), uci.get('dhcp', 'lan', 'ignore') !== '1') ]),
							input('lan-prefix', _('管理网络的子网前缀'), config.prefix(lan), _('通常不用改，默认 24。'), 'number') ])
					]), element('aside', { 'class': 'zw-wiring' }, [ element('h4', {}, _('网线这样接')),
						this.liveTools('setup'), element('p', { id: 'zw-setup-count', 'class': 'zw-count' }, this.portSummary()),
						element('div', { id: 'zw-ports', 'class': 'zw-ports' }, this.portNodes(mode, wanPort, uplink)),
						element('p', { id: 'zw-cable' }, this.cableText(mode, proto, wanPort, uplink)),
						element('p', { id: 'zw-effect', 'class': 'zw-notice' }, this.effectText(mode)),
						element('p', { 'class': 'zw-muted' }, _('端口颜色是计划用途，小灯是实时物理链路；每 5 秒刷新，连接不等于已联网。建议电脑接 LAN2–LAN4 操作。')),
						element('div', { id: 'zw-optical-live', style: mode === 'lan' ? '' : 'display:none' }, this.livePon('setup-pon')) ]) ])
				]),
				element('section', { id: 'zw-step-2', 'class': 'zw-panel', style: 'display:none' }, [
					element('h3', { id: 'zw-title-2', tabindex: '-1' }, _('确认后开始切换')),
					element('div', { id: 'zw-review' }),
					element('p', { 'class': 'zw-notice' }, _('应用会短暂断网。重新连接并按提示确认；未能确认时，倒计时结束会恢复旧配置及光口开关。'))
				]),
				element('p', { 'class': 'zw-preserve' }, _('除本次主动修改的注册参数外，保留光猫认证、Wi-Fi 名称和密码及静态租约。已有复杂 PON / IPTV / VLAN 业务时会阻止危险切换。'))
			])
		]);
	},
	captureDraft: function() {
		return Object.fromEntries(draftFields.map(id => [ id, [ 'dhcp', 'ipv6' ].includes(id) ? checked(id) : value(id, false) ]));
	},
	resetDraft: function() {
		if (!this.initialDraft) return;
		draftFields.forEach(id => {
			if (!node(id)) return;
			if ([ 'dhcp', 'ipv6' ].includes(id)) node(id).checked = this.initialDraft[id];
			else node(id).value = this.initialDraft[id];
		});
		this.clearPasswords(); node('review').replaceChildren(); node('advanced').open = false;
		show('error', false); this.refresh();
	},
	clearPasswords: function() {
		[ 'password', 'pon-password', 'pon-registration' ].forEach(id => { if (node(id)) node(id).value = ''; });
	},
	locked: function() { return !!(this.busy || this.applying || this.staged || this.leaving); },
	setBusy: function(busy) {
		this.busy = busy;
		[ 'next', 'back', 'cancel-switch', 'switch', 'edit-pon', 'skip' ].concat(scenarios.map(item => 'card-' + item[0])).forEach(id => {
			if (node(id)) node(id).disabled = this.locked() || (id === 'skip' && !L.hasViewPermission()) || (id === 'next' && this.step === 2 && (!L.hasViewPermission() || this.hasPending));
		});
		draftFields.forEach(id => { if (node(id)) node(id).disabled = this.locked(); });
		if (node('editor')) node('editor').setAttribute('aria-busy', busy ? 'true' : 'false');
		this.updateLiveTools();
	},
	openWizard: function() {
		if (this.locked()) return;
		if (!this.initialDraft) this.initialDraft = this.captureDraft();
		this.resetDraft(); this.editing = true; show('dashboard', false); show('editor', true); show('actions', true); this.setStep(0);
	},
	closeWizard: function() {
		if (this.locked()) return;
		this.resetDraft(); this.editing = false; show('editor', false); show('actions', false); show('dashboard', true); node('switch').focus();
	},
	choose: function(selected) {
		if (this.locked() || !scenarios.some(item => item[0] === selected)) return;
		const previous = value('mode');
		node('mode').value = [ 'pppoe', 'router' ].includes(selected) ? 'router' : selected;
		if (value('mode') === 'router' && previous !== 'router') {
			node('dhcp').checked = true;
			if (value('lan-ip') === '192.168.1.1' && !this.current.configured) node('lan-ip').value = '192.168.50.1';
		}
		if (selected === 'pppoe') node('proto').value = 'pppoe';
		if (selected === 'router' && value('proto') === 'pppoe') node('proto').value = 'dhcp';
		this.refresh();
	},
	portNodes: function(mode, wanPort, uplink) {
		return this.hardware.ports.concat(this.hardware.dedicatedWan || []).map(port => {
			const wan = mode === 'router' && port === wanPort, up = mode === 'relay' && port === uplink;
			const unused = port === this.hardware.dedicatedWan && !wan && !up;
			const unknown = !mode, link = this.devices && this.devices[port] && this.devices[port].link;
			const carrier = link && typeof link.carrier === 'boolean' ? link.carrier : null;
			const speed = carrier === true && Number.isInteger(link.speed) && link.speed > 0 && link.speed <= 100000 ? link.speed + ' Mbps' : '';
			const duplex = speed && [ 'full', 'half' ].includes(link.duplex) ? (link.duplex === 'full' ? _('全双工') : _('半双工')) : '';
			return element('div', { 'class': 'zw-port ' + (unknown ? 'zw-port-off' : wan ? 'zw-port-wan' : up ? 'zw-port-up' : unused ? 'zw-port-off' : 'zw-port-lan') }, [
				element('strong', {}, port === this.hardware.dedicatedWan ? 'WAN / ' + port : port.toUpperCase()),
				element('span', {}, unknown ? _('用途需核对') : wan ? _('上联网口') : up ? _('连接上级') : unused ? _('不使用') : _('内网口')),
				element('span', { 'class': 'zw-link zw-link-' + (carrier === true ? 'up' : carrier === false ? 'down' : 'unknown') }, [
					element('i', { 'aria-hidden': 'true' }), carrier === true ? _('已连接') : carrier === false ? _('未连接') : _('链路未知') ]),
				element('small', { 'class': 'zw-speed' }, speed ? speed + (duplex ? ' · ' + duplex : '') : carrier === true ? _('速率未上报') : '—') ]);
		});
	},
	cableText: function(mode, proto, wanPort, uplink) {
		if (mode === 'router') return _('上级光猫或路由器的 LAN → %s；电脑 → 其余 LAN。').format(wanPort.toUpperCase());
		if (mode === 'relay') return _('上级路由器的 LAN → %s。只接一根上联网线，避免环路；本设备登录地址需与上级同网段且不重复。').format(uplink.toUpperCase());
		return this.hardware.hasPon ? _('光纤接 PON，电脑接任意 LAN。在此核对注册参数；运营商业务 VLAN 和端口绑定请到原 PON 页面处理。') : _('上级路由器的 LAN → 任意 LAN，只接一根上联网线以免环路；电脑接其余 LAN，独立 WAN 不使用。请关闭本机地址分配，避免与上级 DHCP 冲突。');
	},
	effectText: function(mode) {
		const optical = !this.hardware.hasPon ? '' : mode === 'lan' ? _('启动 zte-pond 并开启光口激光。') : _('停止 zte-pond 并关闭光口激光。');
		return optical + (mode === 'router' ? _('自动配置内网分配地址、上网转发和防火墙，外网不能随意访问内网。') : mode === 'relay' ? _('关闭本机分配地址和二次路由，保留防火墙。Wi-Fi 随 LAN 一起桥接；不是单臂旁路由。') : (this.hardware.hasPon ? _('四口全部回到内网；默认保留认证，只有本次主动填写的注册参数会更新，已有光口业务不变。') : _('四个 LAN 口在同一内网，不控制光口；独立 WAN 不使用。')));
	},
	refresh: function() {
		if (this.locked()) return;
		show('error', false);
		const mode = value('mode'), proto = value('proto'), active = scenario(mode, proto);
		[ 'router', 'relay', 'lan' ].forEach(item => show(item + '-options', mode === item));
		[ 'router', 'relay' ].forEach(item => show(item + '-advanced', mode === item));
		[ 'static', 'pppoe' ].forEach(item => show(item + '-options', proto === item));
		show('auto-help', proto === 'dhcp'); show('management-options', mode !== 'relay'); show('optical-live', mode === 'lan');
		scenarios.forEach(item => node('card-' + item[0]).setAttribute('aria-pressed', item[0] === active ? 'true' : 'false'));
		node('selection').textContent = _('已选择：%s').format(name(mode, proto, this.hardware));
		node('ports').replaceChildren(...this.portNodes(mode, value('wan-port'), value('uplink')));
		node('cable').textContent = this.cableText(mode, proto, value('wan-port'), value('uplink'));
		node('effect').textContent = this.effectText(mode);
	},
	setStep: function(step) {
		if (!Number.isInteger(step) || step < 0 || step > 2) return;
		this.step = step;
		[ 0, 1, 2 ].forEach(i => { show('step-' + i, i === step); node('progress-' + i).setAttribute('aria-current', i === step ? 'step' : 'false'); node('progress-' + i).setAttribute('data-complete', i < step ? 'true' : 'false'); });
		show('back', step > 0); show('error', false);
		node('next').textContent = step === 2 ? _('应用这套方案') : step === 1 ? _('检查配置') : _('下一步');
		this.setBusy(!!this.busy); node('title-' + step).focus();
	},
	checkPending: function() {
		return uci.changes().then(changes => {
			this.hasPending = pending(changes); show('pending', this.hasPending);
			if (this.hasPending) throw new Error(_('存在其他未应用的修改（待应用），请先在 LuCI 中应用或撤销，再刷新本页运行向导。'));
		});
	}, 
	validate: function() {
		if (this.hardware.hasPon && !this.pon.capable) throw new Error(_('光口控制或驱动不可用，无法安全切换；请先修复 zte-pon-tools 并刷新页面。'));
		if (this.hardware.hasPon && this.pon.iptv && value('mode') !== 'lan')
			throw new Error(_('检测到已启用的 IPTV 业务，请先在 PON / IPTV 管理中解除或关闭业务，避免停光口后电视断线。'));
		return config.validate(uci, this.hardware, this.devices, this.readOptions());
	},
	next: function() {
		if (this.locked()) return Promise.resolve();
		if (this.step === 2) return this.handleSaveApply();
		if (this.step === 0) { this.refresh(); this.setStep(1); return Promise.resolve(); }
		this.setBusy(true);
		return this.checkPending().then(() => {
			const plan = this.validate();
			node('review').replaceChildren(...this.summary(plan)); this.setStep(2);
		}).catch(error => { this.notifyError(error); throw error; }).finally(() => this.setBusy(false));
	},
	reconnectURL: function(ip) {
		const location = document.location;
		return (location && location.protocol === 'https:' ? 'https:' : 'http:') + '//' + ip +
			(location && location.port ? ':' + location.port : '') + L.url('admin/network/zte-network-wizard');
	},
	summary: function(plan) {
		const o = plan.options;
		const rows = [ [ _('用途'), name(o.mode, o.proto, this.hardware) ], [ _('以后登录地址'), o.lanIP + '/' + o.lanPrefix ],
			[ _('接线'), this.cableText(o.mode, o.proto, o.wanPort, o.uplink) ], [ _('自动完成'), this.effectText(o.mode) ],
			[ _('内网地址分配'), o.dhcp ? _('由本设备分配（DHCP 开启）') : _('本机 DHCP 关闭；终端需由上级分配或手动设置') ] ];
		if (o.mode === 'router' && o.proto === 'pppoe') rows.push([ _('宽带账号'), o.username ], [ _('宽带密码'), o.password ? _('使用本次输入（不显示）') : _('保留已保存密码（不显示）') ]);
		if (o.mode === 'router' && o.proto === 'static') rows.push([ _('固定 IP / 网关'), o.wanIP + '/' + o.wanPrefix + ' → ' + o.gateway ]);
		if (o.mode !== 'lan') rows.push([ _('DNS'), o.dns.length ? o.dns.join(' ') : o.mode === 'relay' ? _('不设置本机 DNS') : _('由上级自动提供') ]);
		if (o.mode === 'relay' && o.gateway) rows.push([ _('本机上级网关'), o.gateway ]);
		if (o.mode === 'lan' && this.hardware.hasPon) rows.push([ _('光口协议'), o.ponMode || _('保留当前协议') ],
			[ 'LOID', o.ponLoid || _('未设置') ], [ _('注册密码'), _('本次输入将更新，留空保留；不显示密码') ]);
		if (o.mode === 'router' && o.vlan) rows.push([ _('上联 VLAN'), o.vlan ]);
		return [ element('dl', { 'class': 'zw-summary' }, rows.flatMap(row => [ element('dt', {}, row[0]), element('dd', {}, row[1]) ])),
			element('p', { 'class': 'zw-notice' }, this.oldAddress === o.lanIP ? _('登录地址不变。端口切换后，电脑可能需要重新获取地址。') : _('登录地址将从 %s 变为 %s；应用后请连接新网段并在新地址确认。').format(this.oldAddress, o.lanIP)),
			element('p', { 'class': 'zw-notice' }, [ _('受保护应用时请保留 LuCI 的回滚保护，不要选择强制应用。断网后重新连接网线或 Wi-Fi，必要时将电脑改到新网段，然后打开：'), ' ',
				element('a', { href: this.reconnectURL(o.lanIP), target: '_blank', rel: 'noopener' }, this.reconnectURL(o.lanIP)),
				' ', _('请仅在应用后打开，并按 LuCI 提示完成确认；未确认前不要关闭原应用页面。') ]),
			o.mode === 'lan' ? this.ponLinks() : o.mode === 'relay' ? element('p', { 'class': 'zw-muted' }, _('请确认这个登录地址未被占用、不在上级地址池内。不填高级网关和 DNS 时，本设备本身可能无法联网，但不影响桥接终端。')) :
				element('p', { 'class': 'zw-muted' }, _('本机和上级路由器不能使用同一网段；如上级也是这个网段，请在高级设置更换本设备登录地址。自动获取或拨号尚未完成，向导不能提前断言无冲突。')) ];
	},
	readOptions: function() {
		const mode = value('mode'), proto = value('proto');
		const optical = mode === 'lan' && this.hardware.hasPon ? { ponMode: value('pon-mode'), ponLoid: value('pon-loid', false),
			ponPassword: value('pon-password', false), ponRegistration: value('pon-registration', false) } : {};
		return Object.assign({ mode: mode, proto: proto, wanPort: value('wan-port'), uplink: value('uplink'),
			lanIP: value(mode === 'relay' ? 'relay-ip' : 'lan-ip'), lanPrefix: value('lan-prefix'), dhcp: checked('dhcp'),
			wanIP: value('wan-ip'), wanPrefix: value('wan-prefix'), gateway: value(mode === 'relay' ? 'relay-gateway' : 'wan-gateway'),
			dns: value(mode === 'relay' ? 'relay-dns' : proto === 'static' ? 'static-dns' : 'dns'),
			username: value('username', false), password: value('password', false), vlan: value('vlan'), mtu: value('mtu'), ipv6: checked('ipv6') }, optical);
	},
	notifyError: function(error) {
		const message = error.message || String(error);
		if (node('error')) { node('error').textContent = message; show('error', true); node('error').focus(); }
		ui.addNotification(null, element('p', {}, message), 'error');
	},
	handleSaveApply: function() {
		if (!this.supported || !L.hasViewPermission()) return Promise.reject(new Error(_('此页面无写入权限或设备布局不受支持。')));
		if (this.locked()) return Promise.resolve();
		this.setBusy(true);
		return this.checkPending().then(() => this.readPonStatus()).then(status => {
			this.pon = status; return this.confirmPlan(this.validate());
		}).catch(error => { this.notifyError(error); throw error; }).finally(() => this.setBusy(false));
	},
	confirmPlan: function(plan) {
		return new Promise((resolve, reject) => {
			let submitted = false;
			const cancel = element('button', { type: 'button', 'class': 'btn cbi-button', click: () => {
				if (submitted) return;
				submitted = true; ui.hideModal(); node('title-2').focus(); resolve();
			} }, _('取消'));
			const apply = element('button', { type: 'button', 'class': 'btn cbi-button cbi-button-positive', click: () => {
				if (submitted) return Promise.resolve();
				submitted = true; apply.disabled = true; cancel.disabled = true;
				return Promise.resolve().then(() => {
					if (!L.hasViewPermission()) throw new Error(_('此页面无写入权限，未保存修改。'));
					return this.checkPending();
				}).then(() => this.readPonStatus()).then(status => {
					this.pon = status;
					const fresh = this.validate();
					if (JSON.stringify(fresh.options) !== JSON.stringify(plan.options)) throw new Error(_('草稿已改变，请重新检查配置。'));
					this.staged = true; config.configure(uci, this.hardware, fresh); return uci.save();
				}).then(() => ui.changes.init()).then(() => {
					this.applying = true; this.clearPasswords();
					node('apply-state').textContent = _('已保存并交给 LuCI 受保护应用。请按弹窗确认并在新地址重连；如取消、失败或回滚，请先在 LuCI 中处理待应用修改，再刷新本页。');
					show('apply-state', true); ui.hideModal(); ui.changes.apply(true); resolve();
				}).catch(error => {
					ui.hideModal();
					if (this.staged) {
						this.clearPasswords(); node('apply-state').textContent = _('保存或应用未完成，可能存在部分待应用修改。为避免重复写入，向导已停止；请先在 LuCI 中检查并应用或撤销，再刷新本页。');
						show('apply-state', true);
					}
					reject(error);
				});
			} }, _('确认并受保护应用'));
			ui.showModal(_('确认网络变更'), [ element('div', { 'class': 'zw-wizard' }, this.summary(plan)),
				element('p', {}, _('请保持电源和网线连接。无法重连时，等待受保护应用倒计时结束，旧配置将自动恢复。')),
				element('div', { 'class': 'right' }, [ cancel, ' ', apply ]) ]);
		});
	},
	skipControl: function() {
		if (this.current.configured || this.skipped) return '';
		return element('button', { id: 'zw-skip', type: 'button', 'class': 'cbi-button', disabled: L.hasViewPermission() ? null : true,
			click: () => this.skipWizard().catch(() => {}) }, _('跳过引导并隐藏入口'));
	},
	skipWizard: function() {
		if (!L.hasViewPermission()) return Promise.reject(new Error(_('此页面无写入权限，不能保存跳过偏好。')));
		if (this.locked()) return Promise.resolve();
		this.setBusy(true);
		return new Promise((resolve, reject) => {
			let submitted = false;
			const cancel = element('button', { type: 'button', 'class': 'btn cbi-button', click: () => {
				if (submitted) return;
				submitted = true; ui.hideModal(); if (node('skip')) node('skip').focus(); resolve();
			} }, _('取消'));
			const skip = element('button', { type: 'button', 'class': 'btn cbi-button cbi-button-positive', click: () => {
				if (submitted) return Promise.resolve();
				submitted = true; skip.disabled = true; cancel.disabled = true;
				return Promise.resolve().then(() => {
					if (!L.hasViewPermission()) throw new Error(_('此页面无写入权限，未保存跳过偏好。'));
					return fs.exec('/usr/libexec/zte-network-wizard-menu', [ 'skip' ]);
				}).then(result => {
					if (result.code !== 0) throw new Error(_('无法保存跳过偏好或更新菜单，请稍后重试。'));
					const status = JSON.parse(result.stdout || '{}');
					if (status.pending === true) throw new Error(_('网络正在应用或存在未提交修改，请等待确认或回滚完成后重试。'));
					if (status.skipped !== true) throw new Error(_('未能确认跳过偏好已保存，请刷新后重试。'));
					this.leaving = true; this.clearPasswords(); ui.hideModal();
					document.location.replace(L.url('admin/status/overview')); resolve();
				}).catch(error => { ui.hideModal(); reject(error); });
			} }, _('确认跳过并隐藏'));
			ui.showModal(_('跳过首次引导？'), [
				element('p', {}, _('仅记住不再显示首次引导，隐藏顶层“设备引导”，然后进入系统状态。不会修改网络、防火墙或 PON，也不会应用待保存的修改；当前页面未提交的草稿将放弃。')),
				element('p', {}, _('以后仍可从“网络 → 设备网络引导”进入配置。重启和插件升级后保持隐藏，恢复出厂后会重新显示。跳过不代表网络配置成功。')),
				element('div', { 'class': 'right' }, [ cancel, ' ', skip ]) ]);
		}).catch(error => { this.notifyError(error); throw error; }).finally(() => this.setBusy(false));
	},
	addFooter: function() {
		if (!this.supported) return element('div', { 'class': 'zw-wizard zw-actions' }, [ this.skipControl(),
			element('a', { href: L.url('admin/status/overview'), 'class': 'zw-skip' }, _('先查看系统状态')) ]);
		this.initialDraft = null;
		return element('div', { id: 'zw-actions', 'class': 'zw-wizard zw-actions', style: this.editing ? '' : 'display:none' }, [
			!this.current.configured ? element('a', { href: L.url('admin/status/overview'), 'class': 'zw-skip' }, _('稍后设置，先查看系统状态')) : '',
			this.skipControl(),
			element('a', { href: L.url('admin/network/network'), 'class': 'zw-skip' }, _('高级网络设置')),
			this.current.configured ? element('button', { id: 'zw-cancel-switch', type: 'button', 'class': 'cbi-button', click: () => this.closeWizard() }, _('取消切换')) : '',
			element('button', { id: 'zw-back', type: 'button', 'class': 'cbi-button', style: 'display:none', click: () => { if (!this.locked()) this.setStep(this.step - 1); } }, _('上一步')),
			element('button', { id: 'zw-next', type: 'button', 'class': 'cbi-button cbi-button-apply', click: event => {
				const button = event.currentTarget; button.disabled = true; button.classList.add('spinning');
				return Promise.resolve().then(() => this.next()).catch(() => {}).finally(() => {
					button.classList.remove('spinning'); this.setBusy(!!this.busy);
				});
			} }, _('下一步')) ]);
	}
});
