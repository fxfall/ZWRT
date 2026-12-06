'use strict';
'require baseclass';

const ports = [ 'lan1', 'lan2', 'lan3', 'lan4' ];
const onuBoards = [
	'star,sg350h', 'zte,sg351-sg350-v1.1', 'cmdc,hx5-9salite',
	'zte,f7005mv3', 'zte,g7615', 'zte,g7615-cu', 'zte,g7615-ct',
	'zte,g7615av5', 'zte,zxhn-g7615av5', 'zte,g7615v2', 'zte,zxhn-g7615v2',
	'skyworth,sk-d849n-cu', 'skyworth,sk-d840n',
	'zte,f7615uv3b', 'zte,zxhn-f7615uv3b', 'zte,f7615uv3',
	'zte,f7015uv3b', 'zte,zxhn-f7015uv3b', 'zte,f7015uv3',
	'zte,f7015tv3', 'zte,zxhn-f7015tv3',
	'zte,g7715v5', 'zte,zxhn-g7715v5', 'zte,zx279133-g7715v5'
];

function list(value) {
	return Array.isArray(value) ? value.slice() : String(value || '').split(/\s+/).filter(Boolean);
}

function ipv4(value) {
	const parts = String(value || '').split('.');
	if (parts.length !== 4 || !parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && +part <= 255))
		return null;
	return parts.reduce((address, part) => address * 256 + Number(part), 0);
}

function subnet(address, prefix) {
	const size = Math.pow(2, 32 - prefix);
	const start = Math.floor(ipv4(address) / size) * size;
	return { start: start, end: start + size - 1, size: size };
}

function host(address, prefix) {
	const value = ipv4(address);
	if (value === null || value < 16777216 || value >= 3758096384 || Math.floor(value / 16777216) === 127)
		return false;
	const range = subnet(address, prefix);
	return value > range.start && value < range.end;
}

function prefix(section) {
	const address = list(section && section.ipaddr)[0] || '';
	if (address.includes('/'))
		return address.split('/')[1];
	const mask = ipv4(section && section.netmask);
	if (mask !== null) {
		const bits = mask.toString(2).padStart(32, '0');
		if (/^1*0*$/.test(bits))
			return String(bits.replace(/0/g, '').length);
	}
	return '24';
}

function put(uci, config, section, values) {
	Object.keys(values).forEach(key => {
		const value = values[key];
		if (value == null || value === '' || (Array.isArray(value) && !value.length))
			uci.unset(config, section, key);
		else
			uci.set(config, section, key, value);
	});
}

function ensure(uci, config, type, name) {
	if (!uci.get(config, name))
		uci.add(config, type, name);
	return name;
}

function bridge(uci) {
	return uci.sections('network', 'device').find(section => section.name === 'br-lan' && section.type === 'bridge');
}

function profile(board) {
	const id = board.board_name || (board.model && board.model.id);
	if ([ 'zte,zx279133-sr1010', 'zte,zx279133-sr1010-max' ].includes(id))
		return { ports: ports.slice(), dedicatedWan: 'eth0', hasPon: false };
	return onuBoards.includes(id) ? { ports: ports.slice(), hasPon: true } : null;
}

function usesDevice(device, names) {
	return names.some(name => device === name || device.startsWith(name + '.') || device.startsWith(name + ':'));
}

function defaultForward(section) {
	return section.src === 'lan' && section.dest === 'wan' &&
		Object.keys(section).every(key => key.startsWith('.') || [ 'src', 'dest' ].includes(key) ||
			(key === 'enabled' && section[key] === '1') || (key === 'family' && section[key] === 'any'));
}

function requiredRules(ipv6) {
	return [
		{ name: 'Allow-DHCP-Renew', src: 'wan', target: 'ACCEPT', family: 'ipv4', proto: 'udp', dest_port: '68' },
		{ name: 'Allow-DHCPv6', src: 'wan', target: 'ACCEPT', family: 'ipv6', proto: 'udp', dest_port: '546' },
		{ name: 'Allow-ICMPv6-Input', src: 'wan', target: 'ACCEPT', family: 'ipv6', proto: 'icmp', limit: '1000/sec', icmp_type: [ 'echo-request', 'echo-reply', 'destination-unreachable', 'packet-too-big', 'time-exceeded', 'bad-header', 'unknown-header-type', 'router-solicitation', 'router-advertisement', 'neighbour-solicitation', 'neighbour-advertisement' ] },
		{ name: 'Allow-ICMPv6-Forward', src: 'wan', target: 'ACCEPT', family: 'ipv6', dest: '*', proto: 'icmp', limit: '1000/sec', icmp_type: [ 'echo-request', 'echo-reply', 'destination-unreachable', 'packet-too-big', 'time-exceeded', 'bad-header', 'unknown-header-type' ] }
	].filter(rule => rule.family === 'ipv4' || ipv6);
}

function checkRequiredRules(uci, ipv6, complete) {
	const metadata = [ 'comment', 'enabled' ];
	requiredRules(ipv6).forEach(expected => {
		const matches = uci.sections('firewall', 'rule').filter(section => section.name === expected.name);
		if (matches.length > 1 || (complete && !matches.length))
			throw new Error(_('必要防火墙规则缺失或重复，请先在高级设置中检查。'));
		if (!matches.length) return;
		const actual = matches[0];
		const standardScope = expected.name === 'Allow-DHCPv6' && actual.dest_ip === 'fe80::/10';
		const keys = Object.keys(actual).filter(key => !key.startsWith('.') && !metadata.includes(key) && !(standardScope && key === 'dest_ip'));
		const valid = (!actual.enabled || actual.enabled === '1') && keys.every(key => Object.keys(expected).includes(key)) &&
			Object.keys(expected).every(key => {
				const left = expected[key], right = actual[key];
				return Array.isArray(left) || key === 'proto' ? list(left).sort().join() === list(right).sort().join() : left === right;
			});
		if (!valid)
			throw new Error(_('必要防火墙规则与预期不符，请先在高级设置中检查：') + expected.name);
	});
}

function unrestrictedMasquerade(section) {
	return !list(section.masq_src).length && !list(section.masq_dest).length;
}

function checkLayout(uci, hardware, devices, mode, uplink, ipv6) {
	const lan = uci.get('network', 'lan');
	const br = bridge(uci);
	if (!hardware || !lan || lan['.type'] !== 'interface' || !br || lan.device !== 'br-lan')
		throw new Error(_('设备或 br-lan 布局未识别，请先在网络接口页面检查。'));
	if (hardware.ports.some(port => !devices[port]) || (hardware.dedicatedWan && !devices[hardware.dedicatedWan]))
		throw new Error(_('物理网口尚未全部出现，拒绝更改端口角色。'));
	if (br.vlan_filtering === '1' || uci.sections('network', 'bridge-vlan').some(section => section.device === 'br-lan'))
		throw new Error(_('br-lan 已配置 VLAN 过滤，请使用高级网络设置，避免破坏 IPTV 或端口隔离。'));
	const allowed = hardware.ports.concat(hardware.dedicatedWan || []);
	if (!list(br.ports).length || list(br.ports).some(port => !allowed.includes(port)))
		throw new Error(_('LAN 桥含有 PON、VLAN 或其他自定义端口，请使用高级网络设置。'));
	[ [ 'network', 'wan', 'interface' ], [ 'network', 'wan6', 'interface' ], [ 'dhcp', 'lan', 'dhcp' ] ].forEach(item => {
		const section = uci.get(item[0], item[1]);
		if (section && section['.type'] !== item[2])
			throw new Error(_('基础配置节类型异常，请先在高级设置中检查。'));
	});
	const wan = uci.get('network', 'wan');
	const vlanName = uci.get('network', 'zte_wizard_wan_vlan', 'name');
	const managed = wan && list(wan.device || wan.ifname).every(dev => allowed.includes(dev) || dev === vlanName);
	const wan6 = uci.get('network', 'wan6');
	if ([ wan, wan6 ].some(section => section && (section.type || list(section.device || section.ifname).length > 1 ||
		section.device && section.ifname && section.device !== section.ifname)))
		throw new Error(_('现有 WAN 使用自定义网桥或多设备布局，拒绝覆盖。'));
	if (mode === 'router') {
		if (uci.sections('firewall', 'zone').some(section => section.name === 'wan' && !unrestrictedMasquerade(section)))
			throw new Error(_('WAN 区域含有受限的 NAT 地址范围，请先在高级设置中处理。'));
		checkRequiredRules(uci, !!ipv6);
	}
	const ethernetWan6 = !wan6 || list(wan6.device || wan6.ifname).every(dev => dev === '@wan' || allowed.includes(dev) || dev === vlanName);
	const optical = dev => usesDevice(dev, [ uci.get('pon', 'main', 'device') || 'pon' ]) || /^(pon|nas)/.test(dev);
	const opticalService = hardware.hasPon && uci.sections('network').some(section =>
		list(section.device).concat(list(section.ifname), list(section.ports)).some(optical));
	const preserveUplink = mode === 'lan' && ((!!wan && !managed) || !ethernetWan6 || opticalService);
	const interfaces = preserveUplink ? [ 'lan' ] : [ 'lan', 'wan', 'wan6' ];
	const protectedDevices = allowed.concat('br-lan', preserveUplink ? [] : [ 'pppoe-wan' ]);
	uci.sections('network').forEach(section => {
		const name = section['.name'];
		if (interfaces.includes(name) && [ 'ip4table', 'ip6table' ].some(key => section[key] && section[key] !== 'main' && section[key] !== '254'))
			throw new Error(_('基础接口使用自定义路由表，请使用高级网络设置。'));
		if ([ br['.name'], 'lan', 'wan', 'wan6', 'zte_wizard', 'zte_wizard_wan_vlan' ].includes(name))
			return;
		const used = list(section.ports).concat(list(section.device), list(section.ifname));
		if (section.name === 'br-lan' || used.some(dev => usesDevice(dev, protectedDevices) || interfaces.some(net => dev === '@' + net)) ||
			list(section.interface).concat(list(section.in), list(section.out)).some(net => interfaces.includes(net)))
			throw new Error(_('基础网口或接口已被其他接口、路由、策略或 VLAN 使用，请先在高级设置中处理。'));
	});
	const dhcp = uci.get('dhcp', 'lan');
	if (mode === 'router' && dhcp && list(dhcp.dhcp_option).concat(list(dhcp.dhcp_option_force)).some(option =>
		option.match(/^(?:3|6|121|249|option:(?:router|dns-server|classless-static-route|ms-classless-static-route)),/)))
		throw new Error(_('LAN DHCP 含有自定义网关、DNS 或路由选项，请先在高级设置中处理。'));
	if ((dhcp && dhcp.interface && dhcp.interface !== 'lan') || uci.sections('dhcp', 'dhcp').some(section => section['.name'] !== 'lan' && section.interface === 'lan'))
		throw new Error(_('LAN DHCP 配置存在重复或名称被其他接口占用，请先在高级设置中处理。'));
	uci.sections('firewall', 'zone').forEach(section => {
		if (list(section.device).some(dev => usesDevice(dev, protectedDevices)) ||
			list(section.network).some(net => interfaces.includes(net) && section.name !== (net === 'lan' ? 'lan' : 'wan')) ||
			(section.name === 'lan' && list(section.network).some(net => net !== 'lan')) ||
			(mode === 'router' && section.name === 'wan' && list(section.network).some(net => ![ 'wan', 'wan6' ].includes(net))) ||
			((section.name === 'lan' || (mode === 'router' && section.name === 'wan')) &&
				(section.enabled === '0' || (section.family && section.family !== 'any'))))
			throw new Error(_('基础网口被自定义防火墙区域占用，请先在高级设置中处理。'));
	});
	if (mode === 'router' && uci.sections('firewall', 'forwarding').some(section =>
		(section.src === 'lan' && section.dest === 'wan' && !defaultForward(section)) ||
		(section.src === 'wan' && section.dest === 'lan' && section.enabled !== '0')))
		throw new Error(_('存在自定义 LAN/WAN 防火墙转发策略，拒绝覆盖或放宽访问。'));
	if (mode === 'lan' && ((managed && !ethernetWan6) ||
		((opticalService || wan && !managed) && [ wan, wan6 ].some(section => section && list(section.device || section.ifname).some(dev => allowed.includes(dev) || dev === vlanName)))))
		throw new Error(_('存在混合 PON 与电口 WAN 布局，请用高级设置逐一处理，避免上行口与 LAN 重叠。'));
	if (mode !== 'lan' && !ethernetWan6)
		throw new Error(_('现有 WAN6 使用自定义设备或 PON 业务，拒绝覆盖。'));
	if (mode !== 'lan' && wan && !managed)
		throw new Error(_('现有 WAN 并非本向导管理的电口（可能是 PON 业务），拒绝覆盖。'));
	if (mode !== 'lan' && uci.sections('network', 'interface').some(section => section['.name'] !== 'wan' && section['.name'] !== 'wan6' && /^(pon|nas)/.test(section.device || '')))
		throw new Error(_('存在其他 PON 业务接口，请使用高级设置切换模式，避免影响运营商业务。'));
	if (mode !== 'lan' && opticalService)
		throw new Error(_('存在光口业务或光口网桥，请先在 PON 管理中解除业务绑定，再停用光口。'));
	const custom = uci.get('network', 'zte_wizard');
	if (custom && custom['.type'] !== 'zte_wizard')
		throw new Error(_('向导配置节名称被其他配置占用。'));
	const vlan = uci.get('network', 'zte_wizard_wan_vlan');
	if (vlan && (vlan['.type'] !== 'device' || vlan.type !== '8021q' || !allowed.includes(vlan.ifname) || vlan.name !== vlan.ifname + '.' + vlan.vid))
		throw new Error(_('向导 VLAN 配置节名称被其他配置占用。'));
	if (mode === 'relay' && !allowed.includes(uplink))
		throw new Error(_('有线中继上行口无效。'));
	return { bridge: br, ethernetWan: !!managed, preserveUplink: preserveUplink };
}

function checkSubnets(uci, o, layout) {
	const planned = [ subnet(o.lanIP, +o.lanPrefix) ];
	if (o.mode === 'router' && o.proto === 'static')
		planned.push(subnet(o.wanIP, +o.wanPrefix));
	uci.sections('network').forEach(section => {
		if (section['.name'] === 'lan' || (!(o.mode === 'lan' && layout.preserveUplink) && [ 'wan', 'wan6' ].includes(section['.name'])) ||
			section.disabled === '1' || section.auto === '0')
			return;
		let ranges = [];
		if (section['.type'] === 'interface') {
			ranges = list(section.ipaddr).map(address => {
				const bits = prefix(Object.assign({}, section, { ipaddr: address }));
				return ipv4(address.split('/')[0]) !== null && /^([0-9]|[12]\d|3[0-2])$/.test(bits) ? subnet(address.split('/')[0], +bits) : null;
			}).filter(Boolean);
		} else if (section['.type'] === 'route') {
			const target = section.target || '';
			const bits = prefix({ ipaddr: target, netmask: section.netmask || (target === '0.0.0.0' ? '0.0.0.0' : '255.255.255.255') });
			if (ipv4(target.split('/')[0]) !== null && /^([1-9]|[12]\d|3[0-2])$/.test(bits))
				ranges.push(subnet(target.split('/')[0], +bits));
		}
		if (ranges.some(range => planned.some(other => range.start <= other.end && other.start <= range.end)))
			throw new Error(_('目标网段与其他接口或静态路由重叠，请先在高级设置中处理。'));
	});
}

function checkIPv6Devices(uci, hardware) {
	const names = hardware.ports.concat(hardware.dedicatedWan || [], 'br-lan', uci.get('network', 'zte_wizard_wan_vlan', 'name') || []);
	if (uci.sections('network', 'device').some(section => names.includes(section.name) &&
		(section.ipv6 === '0' || [ 'mtu', 'mtu6' ].some(key => section[key] && +section[key] < 1280))))
		throw new Error(_('网口已禁用 IPv6 或配置了低于 1280 的 MTU，请先在高级设置中处理。'));
}

function validate(uci, hardware, devices, options) {
	const o = Object.assign({}, options);
	if (![ 'lan', 'router', 'relay' ].includes(o.mode))
		throw new Error(_('工作模式无效。'));
	const layout = checkLayout(uci, hardware, devices, o.mode, o.uplink, o.ipv6);
	if (hardware.hasPon && (!uci.get('pon', 'main') || uci.get('pon', 'main', '.type') !== 'pon'))
		throw new Error(_('缺少可用的 PON 配置，请先安装或修复 zte-pon-tools。'));
	if (hardware.hasPon && o.mode === 'lan' && o.ponMode !== undefined) {
		if (o.ponMode && ![ 'xgpon', 'gpon', 'xgspon', 'epon', '10gepon_asym', '10gepon_sym' ].includes(o.ponMode))
			throw new Error(_('光口协议无效。'));
		if (typeof o.ponLoid !== 'string' || !/^[\x20-\x7e]{0,24}$/.test(o.ponLoid))
			throw new Error(_('LOID 最多 24 个可打印 ASCII 字符。'));
		if (typeof o.ponPassword !== 'string' || !/^[\x20-\x7e]{0,12}$/.test(o.ponPassword))
			throw new Error(_('LOID 密码最多 12 个可打印 ASCII 字符；留空保留。'));
		if (typeof o.ponRegistration !== 'string' || (o.ponRegistration &&
			(o.ponRegistration.startsWith('hex:') ? !/^hex:(?:[0-9a-fA-F]{2}){1,36}$/.test(o.ponRegistration) : !/^[\x20-\x7e]{1,36}$/.test(o.ponRegistration))))
			throw new Error(_('Registration ID 最多 36 个可打印 ASCII 字符，或 hex: 后跟 2–72 位偶数个十六进制字符；留空保留。'));
	}
	if (!/^(?:[89]|[12]\d|30)$/.test(String(o.lanPrefix)) || !host(o.lanIP, Number(o.lanPrefix)))
		throw new Error(_('LAN 地址必须为有效主机 IPv4 地址，前缀长度为 8–30。'));
	if (o.mode === 'router') {
		if (o.ipv6) checkIPv6Devices(uci, hardware);
		const candidates = hardware.dedicatedWan ? [ hardware.dedicatedWan ] : hardware.ports;
		if (!candidates.includes(o.wanPort) || ![ 'dhcp', 'static', 'pppoe' ].includes(o.proto))
			throw new Error(_('WAN 端口或接入方式无效。'));
		if (o.vlan && !/^(?:[1-9]\d{0,2}|[1-3]\d{3}|40[0-8]\d|409[0-4])$/.test(o.vlan))
			throw new Error(_('WAN VLAN ID 必须在 1–4094 之间。'));
		if (o.vlan && uci.sections('network', 'device').some(section => section['.name'] !== 'zte_wizard_wan_vlan' && section.name === o.wanPort + '.' + o.vlan))
			throw new Error(_('目标 WAN VLAN 已存在，请先在高级设置中处理。'));
		if (o.mtu && (!/^\d+$/.test(o.mtu) || +o.mtu < 576 || +o.mtu > (o.proto === 'pppoe' ? 1492 : 1500) || (o.ipv6 && +o.mtu < 1280)))
			throw new Error(_('MTU 无效：IPv4 最低 576，IPv6 最低 1280；PPPoE 最高 1492，其他模式最高 1500。'));
		if (o.proto === 'static') {
			if (!/^(?:[1-9]|[12]\d|30)$/.test(String(o.wanPrefix)) || !host(o.wanIP, +o.wanPrefix) || !host(o.gateway, +o.wanPrefix))
				throw new Error(_('静态 WAN 地址、网关或前缀无效（支持 1–30 位前缀）。'));
			const wan = subnet(o.wanIP, +o.wanPrefix), lan = subnet(o.lanIP, +o.lanPrefix);
			if (ipv4(o.gateway) === ipv4(o.wanIP) || ipv4(o.gateway) < wan.start || ipv4(o.gateway) > wan.end)
				throw new Error(_('WAN 网关必须是同网段的另一台主机。'));
			if (wan.start <= lan.end && lan.start <= wan.end)
				throw new Error(_('WAN 和 LAN 网段重叠，请修改其中一个网段。'));
		}
		if (o.proto === 'pppoe' && (!o.username || (!o.password && !uci.get('network', 'wan', 'password'))))
			throw new Error(_('请输入 PPPoE 用户名及密码。已有密码可以留空保留。'));
	}
	o.dns = o.mode === 'lan' ? [] : list(o.dns);
	if (o.dns.some(address => ipv4(address) === null || ipv4(address) < 16777216 || ipv4(address) >= 3758096384 || address.startsWith('127.')))
		throw new Error(_('DNS 仅接受有效 IPv4 地址，以空格分隔。'));
	if (o.mode === 'router' && o.proto === 'static' && !o.dns.length)
		throw new Error(_('静态 WAN 模式请填写 DNS 服务器。'));
	if (o.mode === 'relay' && o.gateway) {
		const lan = subnet(o.lanIP, +o.lanPrefix);
		if (!host(o.gateway, +o.lanPrefix) || ipv4(o.gateway) === ipv4(o.lanIP) || ipv4(o.gateway) < lan.start || ipv4(o.gateway) > lan.end)
			throw new Error(_('中继网关必须与管理地址在同一网段且地址不同。'));
	}
	checkSubnets(uci, o, layout);
	o.dhcp = o.mode !== 'relay' && !!o.dhcp;
	return { options: o, layout: layout };
}

function dhcpPool(address, bits) {
	const range = subnet(address, bits), offset = ipv4(address) - range.start;
	let start = 100;
	if (offset >= start || start >= range.size - 1)
		start = offset - 1 > range.size - 2 - offset ? 1 : offset + 1;
	const end = start < offset ? offset - 1 : range.size - 2;
	return { start: String(start), limit: String(Math.min(150, end - start + 1)) };
}

function zone(uci, name) {
	const zones = uci.sections('firewall', 'zone').filter(section => section.name === name);
	if (zones.length > 1)
		throw new Error(_('存在同名防火墙区域，请先合并重复区域。'));
	return zones.length ? zones[0]['.name'] : uci.add('firewall', 'zone');
}

function firewall(uci, router, ipv6, preserveWan) {
	const lan = zone(uci, 'lan');
	uci.sections('firewall', 'zone').forEach(section => {
		const networks = list(section.network).filter(net => net !== 'lan' && (preserveWan || (net !== 'wan' && net !== 'wan6')));
		put(uci, 'firewall', section['.name'], { network: networks });
	});
	put(uci, 'firewall', lan, {
		name: 'lan', network: list(uci.get('firewall', lan, 'network')).concat('lan'),
		input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT', masq: '0'
	});
	if (router) {
		const wan = zone(uci, 'wan');
		put(uci, 'firewall', wan, {
			name: 'wan', network: list(uci.get('firewall', wan, 'network')).concat(ipv6 ? [ 'wan', 'wan6' ] : [ 'wan' ]),
			input: 'REJECT', output: 'ACCEPT', forward: 'REJECT', masq: '1', mtu_fix: '1'
		});
	} else if (!preserveWan) {
		const wan = uci.sections('firewall', 'zone').find(section => section.name === 'wan');
		if (wan && !list(uci.get('firewall', wan['.name'], 'network')).length)
			put(uci, 'firewall', wan['.name'], { masq: '0', mtu_fix: '0' });
	}
	if (!preserveWan) {
		const forwards = uci.sections('firewall', 'forwarding').filter(defaultForward);
		if (router && !forwards.length) {
			const id = uci.add('firewall', 'forwarding');
			put(uci, 'firewall', id, { src: 'lan', dest: 'wan' });
		} else if (!router) {
			forwards.forEach(section => uci.remove('firewall', section['.name']));
		}
	}
	if (router) {
		requiredRules(ipv6).forEach(rule => {
			if (!uci.sections('firewall', 'rule').some(section => section.name === rule.name))
				put(uci, 'firewall', uci.add('firewall', 'rule'), rule);
		});
	}
}

function configure(uci, hardware, plan) {
	const o = plan.options, layout = plan.layout;
	const preserveWan = o.mode === 'lan' && layout.preserveUplink;
	if (o.mode === 'router') {
		checkRequiredRules(uci, o.ipv6);
		if (uci.sections('firewall', 'zone').some(section => section.name === 'wan' && !unrestrictedMasquerade(section)))
			throw new Error(_('WAN 区域含有受限的 NAT 地址范围，请先在高级设置中处理。'));
	}
	[ 'lan', 'wan' ].forEach(name => {
		if (uci.sections('firewall', 'zone').filter(section => section.name === name).length > 1)
			throw new Error(_('存在重复防火墙区域，未保存任何修改。'));
	});
	let lanPorts = hardware.ports.slice();
	if (o.mode === 'router')
		lanPorts = lanPorts.filter(port => port !== o.wanPort);
	if (o.mode === 'relay' && hardware.dedicatedWan === o.uplink)
		lanPorts.push(o.uplink);
	put(uci, 'network', layout.bridge['.name'], { ports: lanPorts, stp: '1' });
	put(uci, 'network', 'lan', {
		proto: 'static', device: 'br-lan', ifname: null, auto: '1', disabled: null,
		ipaddr: o.lanIP + '/' + o.lanPrefix, netmask: null,
		gateway: o.mode === 'relay' ? o.gateway : null,
		dns: o.mode === 'relay' ? o.dns : null,
		ip6assign: preserveWan ? uci.get('network', 'lan', 'ip6assign') : (o.mode === 'router' && o.ipv6 ? '60' : null),
		ip6addr: preserveWan ? uci.get('network', 'lan', 'ip6addr') : null,
		ip6gw: preserveWan ? uci.get('network', 'lan', 'ip6gw') : null,
		ip6prefix: preserveWan ? uci.get('network', 'lan', 'ip6prefix') : null,
		ip6class: preserveWan ? uci.get('network', 'lan', 'ip6class') : null
	});
	const dhcp = ensure(uci, 'dhcp', 'dhcp', 'lan');
	const dhcpValues = Object.assign({
		interface: 'lan', ignore: o.dhcp ? '0' : '1', leasetime: '12h',
		dynamicdhcp: o.dhcp ? '1' : null, netmask: null,
		dhcpv4: o.dhcp && uci.get('dhcp', 'odhcpd', 'maindhcp') === '1' ? 'server' : 'disabled'
	}, dhcpPool(o.lanIP, +o.lanPrefix));
	if (!preserveWan)
		Object.assign(dhcpValues, {
			ra: o.mode === 'router' && o.ipv6 ? 'server' : 'disabled',
			dhcpv6: o.mode === 'router' && o.ipv6 ? 'server' : 'disabled', ndp: 'disabled',
			ra_management: null, ra_default: null, ra_slaac: o.mode === 'router' && o.ipv6 ? '1' : null,
			ra_flags: o.mode === 'router' && o.ipv6 ? [ 'managed-config', 'other-config' ] : null
		});
	put(uci, 'dhcp', dhcp, dhcpValues);
	if (o.mode === 'router') {
		const wan = ensure(uci, 'network', 'interface', 'wan');
		let dev = o.wanPort;
		if (o.vlan) {
			dev += '.' + o.vlan;
			put(uci, 'network', ensure(uci, 'network', 'device', 'zte_wizard_wan_vlan'), {
				name: dev, type: '8021q', ifname: o.wanPort, vid: o.vlan
			});
		} else if (uci.get('network', 'zte_wizard_wan_vlan')) {
			uci.remove('network', 'zte_wizard_wan_vlan');
		}
		put(uci, 'network', wan, {
			proto: o.proto, device: dev, ifname: null, type: null, auto: '1', disabled: null,
			ipaddr: o.proto === 'static' ? o.wanIP + '/' + o.wanPrefix : null,
			netmask: null, gateway: o.proto === 'static' ? o.gateway : null,
			username: o.proto === 'pppoe' ? o.username : null,
			password: o.proto === 'pppoe' ? (o.password || uci.get('network', 'wan', 'password')) : null,
			service: null, ac: null, keepalive: o.proto === 'pppoe' ? '6 10' : null,
			peerdns: o.dns.length ? '0' : '1', dns: o.dns, mtu: o.mtu || null,
			defaultroute: '1', delegate: o.ipv6 ? '1' : null, mtu6: null,
			ipv6: o.proto === 'pppoe' ? (o.ipv6 ? '1' : '0') : null,
			ip6addr: null, ip6gw: null, ip6prefix: null, ip6assign: null
		});
		if (o.ipv6) {
			put(uci, 'network', ensure(uci, 'network', 'interface', 'wan6'), {
				proto: 'dhcpv6', device: '@wan', ifname: null, auto: '1', disabled: null,
				reqaddress: 'try', reqprefix: 'auto', delegate: '1', defaultroute: '1', mtu: null, mtu6: null,
				peerdns: o.dns.length ? '0' : '1', dns: null, ip6addr: null, ip6gw: null, ip6prefix: null
			});
		}
	} else if (!preserveWan) {
		if (uci.get('network', 'wan'))
			put(uci, 'network', 'wan', { auto: '0', disabled: '1', device: null, ifname: null });
		if (uci.get('network', 'zte_wizard_wan_vlan'))
			uci.remove('network', 'zte_wizard_wan_vlan');
	}
	if ((!o.ipv6 || o.mode !== 'router') && !preserveWan && uci.get('network', 'wan6'))
		put(uci, 'network', 'wan6', { auto: '0', disabled: '1', device: null, ifname: null });
	firewall(uci, o.mode === 'router', o.ipv6, preserveWan);
	put(uci, 'network', ensure(uci, 'network', 'zte_wizard', 'zte_wizard'), {
		mode: o.mode, wan_port: o.mode === 'router' ? o.wanPort : null,
		relay_uplink: o.mode === 'relay' ? o.uplink : null, pon_managed: hardware.hasPon ? '1' : null
	});
	if (hardware.hasPon) {
		uci.set('pon', 'main', 'enabled', o.mode === 'lan' ? '1' : '0');
		if (o.mode === 'lan' && o.ponMode !== undefined) {
			if (o.ponMode) uci.set('pon', 'main', 'mode', o.ponMode);
			put(uci, 'pon', 'main', { loid: o.ponLoid || null });
			if (o.ponPassword) uci.set('pon', 'main', 'loid_password', o.ponPassword);
			if (o.ponRegistration) uci.set('pon', 'main', 'registration_id', o.ponRegistration);
		}
	}
	return lanPorts;
}

function current(uci, hardware) {
	const marker = uci.get('network', 'zte_wizard'), lan = uci.get('network', 'lan') || {};
	if (!hardware || !marker) return { configured: false, mode: null };
	const mode = marker.mode, wan = uci.get('network', 'wan') || {}, wan6 = uci.get('network', 'wan6') || {}, br = bridge(uci);
	const expected = hardware.ports.filter(port => mode !== 'router' || port !== marker.wan_port);
	if (mode === 'relay' && hardware.dedicatedWan === marker.relay_uplink) expected.push(marker.relay_uplink);
	const zones = uci.sections('firewall', 'zone'), wanZone = zones.find(section => section.name === 'wan'), lanZone = zones.find(section => section.name === 'lan');
	const off = section => section.disabled === '1' || section.auto === '0' || !list(section.device || section.ifname).length;
	const vlanName = uci.get('network', 'zte_wizard_wan_vlan', 'name');
	const same = br && list(br.ports).slice().sort().join() === expected.sort().join();
	const dhcp = uci.get('dhcp', 'lan') || {};
	const noService = key => [ 'disabled', undefined ].includes(dhcp[key]);
	let matches = [ 'router', 'relay', 'lan' ].includes(mode) && same && lan.device === 'br-lan' && lan.proto === 'static' &&
		lan.disabled !== '1' && lan.auto !== '0' && !!lanZone && list(lanZone.network).includes('lan') &&
		lanZone.input === 'ACCEPT' && lanZone.forward === 'ACCEPT' && zones.filter(section => section.name === 'lan').length === 1 &&
		zones.filter(section => section.name === 'wan').length <= 1;
	let layout;
	try {
		const devices = Object.fromEntries(hardware.ports.concat(hardware.dedicatedWan || []).map(port => [ port, {} ]));
		layout = checkLayout(uci, hardware, devices, mode, marker.relay_uplink, !!lan.ip6assign);
		if (mode === 'router') checkRequiredRules(uci, !!lan.ip6assign, true);
		if (mode === 'router' && lan.ip6assign) {
			checkIPv6Devices(uci, hardware);
			if ([ wan, wan6 ].some(section => [ 'mtu', 'mtu6' ].some(key => section[key] && +section[key] < 1280)))
				matches = false;
		}
		const address = (list(lan.ipaddr)[0] || '').split('/')[0], bits = prefix(lan);
		if (!/^(?:[89]|[12]\d|30)$/.test(bits) || !host(address, +bits))
			matches = false;
		else
			checkSubnets(uci, { mode: mode, proto: wan.proto, lanIP: address, lanPrefix: bits,
				wanIP: (list(wan.ipaddr)[0] || '').split('/')[0], wanPrefix: prefix(wan) }, layout);
	} catch (error) { matches = false; }
	if (mode === 'router') {
		const ipv6 = !!lan.ip6assign;
		matches = matches && (hardware.dedicatedWan ? [ hardware.dedicatedWan ] : hardware.ports).includes(marker.wan_port) &&
			!off(wan) && [ 'dhcp', 'static', 'pppoe' ].includes(wan.proto) &&
			(wan.device === marker.wan_port || (vlanName && wan.device === vlanName && uci.get('network', 'zte_wizard_wan_vlan', 'ifname') === marker.wan_port)) &&
			!!wanZone && list(wanZone.network).includes('wan') && wanZone.masq === '1' && wanZone.input === 'REJECT' && wanZone.forward === 'REJECT' &&
			uci.sections('firewall', 'forwarding').some(defaultForward) &&
			(ipv6 ? !off(wan6) && wan6.proto === 'dhcpv6' && wan6.device === '@wan' && wan6.delegate !== '0' && wan.delegate !== '0' && wan6.defaultroute !== '0' &&
				list(wanZone.network).includes('wan6') && dhcp.ra === 'server' && dhcp.dhcpv6 === 'server' && dhcp.ra_slaac !== '0' && wan.ipv6 !== '0' :
				off(wan6) && noService('ra') && noService('dhcpv6'));
	}
	if (mode === 'relay') matches = matches && off(wan) && off(wan6) && dhcp.ignore === '1' &&
		[ 'dhcpv4', 'ra', 'dhcpv6', 'ndp' ].every(noService) && !lan.ip6assign && !lan.ip6addr && !lan.ip6gw && (!wanZone || wanZone.masq !== '1');
	if (mode === 'lan') matches = matches && (off(wan) || !hardware.ports.includes(wan.device || wan.ifname)) &&
		(layout && layout.preserveUplink || (off(wan) && off(wan6) && !lan.ip6assign && [ 'ra', 'dhcpv6', 'ndp' ].every(noService)));
	if (hardware.hasPon) matches = matches && uci.get('pon', 'main', '.type') === 'pon' &&
		(uci.get('pon', 'main', 'enabled') !== '0') === (mode === 'lan');
	return { configured: true, mode: matches ? mode : null, proto: wan.proto, address: (list(lan.ipaddr)[0] || '').split('/')[0] };
}

return baseclass.extend({ list: list, ipv4: ipv4, prefix: prefix, bridge: bridge, profile: profile, current: current, validate: validate, configure: configure });
