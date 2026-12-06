import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('../htdocs/luci-static/resources/zte-network-wizard/config-1_4_4-r1.js', import.meta.url), 'utf8');
const config = new Function('baseclass', '_', source)({ extend: object => object }, text => text);
const uciFixture = readFileSync(new URL('./fixtures/luci-uci-24.10.js', import.meta.url), 'utf8');
const uciProvenance = JSON.parse(readFileSync(new URL('./fixtures/luci-uci-24.10.json', import.meta.url), 'utf8'));
assert.equal(createHash('sha256').update(uciFixture).digest('hex'), uciProvenance.sha256);

function officialCursor(data) {
	const uci = new Function('baseclass', 'rpc', 'document', 'CustomEvent', uciFixture)(
		{ extend: object => object }, { declare: () => () => {} }, { dispatchEvent() {} }, class {});
	uci.__init__();
	const remote = structuredClone(data);
	let nextId = 0;
	for (const sections of Object.values(remote))
		Object.values(sections).forEach((section, index) => { section['.index'] = index; section['.anonymous'] = false; });
	uci.createSID = () => 'new' + nextId++;
	uci.state.values = structuredClone(remote);
	uci.callLoad = async conf => structuredClone(remote[conf]);
	uci.callAdd = async (conf, type, name, values) => {
		const sid = name || 'saved' + nextId++;
		remote[conf][sid] = Object.assign({ '.type': type, '.name': sid, '.index': Object.keys(remote[conf]).length, '.anonymous': !name }, structuredClone(values));
		return sid;
	};
	uci.callSet = async (conf, sid, values) => { Object.assign(remote[conf][sid], structuredClone(values)); };
	uci.callDelete = async (conf, sid, options) => {
		if (options) options.forEach(option => { delete remote[conf][sid][option]; });
		else delete remote[conf][sid];
	};
	uci.callOrder = async () => {};
	return { uci, remote };
}

class Cursor {
	constructor() {
		this.index = 0;
		this.data = { network: {}, dhcp: {}, firewall: {}, pon: {} };
		this.add('pon', 'pon', 'main');
		Object.assign(this.data.pon.main, { enabled: '1', device: 'pon', loid: 'keep-registration' });
		this.add('network', 'device', 'br');
		Object.assign(this.data.network.br, { name: 'br-lan', type: 'bridge', ports: [ 'lan1', 'lan2', 'lan3', 'lan4' ] });
		this.add('network', 'interface', 'lan');
		Object.assign(this.data.network.lan, { device: 'br-lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' });
	}
	add(conf, type, name = 'cfg' + this.index++) {
		this.data[conf][name] = { '.name': name, '.type': type };
		return name;
	}
	get(conf, name, key) { return key == null ? this.data[conf][name] : this.data[conf][name]?.[key]; }
	set(conf, name, key, value) { assert.ok(this.data[conf][name], 'missing section ' + name); this.data[conf][name][key] = structuredClone(value); }
	unset(conf, name, key) { if (this.data[conf][name]) delete this.data[conf][name][key]; }
	remove(conf, name) { delete this.data[conf][name]; }
	sections(conf, type) { return Object.values(this.data[conf]).filter(section => !type || section['.type'] === type); }
}

const hardware = config.profile({ board_name: 'star,sg350h' });
const devices = Object.fromEntries([ 'lan1', 'lan2', 'lan3', 'lan4', 'eth0' ].map(name => [ name, {} ]));
function options(extra = {}) {
	return Object.assign({ mode: 'router', proto: 'dhcp', wanPort: 'lan1', uplink: 'lan1', lanIP: '192.168.10.1', lanPrefix: '24', dhcp: true, dns: '', vlan: '', mtu: '', ipv6: true, gateway: '', username: '', password: '' }, extra);
}
function apply(uci, changes, board = hardware) {
	const plan = config.validate(uci, board, devices, options(changes));
	config.configure(uci, board, plan);
}
function zone(uci, name) { return uci.sections('firewall', 'zone').find(section => section.name === name); }

test('all image DTS board identifiers map to an explicit profile', t => {
	const root = new URL('../../../../target/linux/zte/files/arch/arm64/boot/dts/zte/', import.meta.url);
	const snapshot = JSON.parse(readFileSync(new URL('./fixtures/dts-compatible.json', import.meta.url), 'utf8'));
	assert.equal(Object.keys(snapshot).length, 14);
	if (existsSync(root)) {
		assert.deepEqual(readdirSync(root).filter(file => file.endsWith('.dts')).sort(), Object.keys(snapshot).sort());
		for (const [ file, compatible ] of Object.entries(snapshot)) {
			const match = readFileSync(new URL(file, root), 'utf8').match(/\n\tcompatible\s*=\s*([^;]+);/);
			assert.ok(match, file);
			assert.deepEqual(Array.from(match[1].matchAll(/"([^"]+)"/g), item => item[1]), compatible, file);
		}
		t.diagnostic('Verified snapshot against real target DTS files');
	} else {
		assert.equal(existsSync(new URL('../../../../target/', import.meta.url)), false, 'target tree exists but ZTE DTS directory is missing');
		t.diagnostic('Standalone source: using explicit DTS compatible snapshot');
	}
	for (const [ file, compatible ] of Object.entries(snapshot)) {
		const expected = file.includes('sr1010') ? { ports: hardware.ports, dedicatedWan: 'eth0', hasPon: false } : hardware;
		for (const board of compatible.filter(board => !/^zte,zx27913[23]$/.test(board)))
			assert.deepEqual(config.profile({ board_name: board }), expected, file + ': ' + board);
	}
	assert.equal(config.profile({ board_name: 'unknown,device' }), null);
});

test('DHCP router creates ports, NAT, forwarding, IPv6 and DHCP from bare ONU defaults', () => {
	const uci = new Cursor();
	apply(uci);
	assert.deepEqual(uci.get('network', 'br', 'ports'), [ 'lan2', 'lan3', 'lan4' ]);
	assert.equal(uci.get('network', 'wan', 'device'), 'lan1');
	assert.equal(uci.get('network', 'wan', 'proto'), 'dhcp');
	assert.equal(uci.get('network', 'wan6', 'device'), '@wan');
	assert.equal(uci.get('dhcp', 'lan', 'ignore'), '0');
	assert.equal(uci.get('dhcp', 'lan', 'ra'), 'server');
	assert.equal(zone(uci, 'wan').input, 'REJECT');
	assert.equal(zone(uci, 'wan').masq, '1');
	assert.deepEqual(zone(uci, 'wan').network, [ 'wan', 'wan6' ]);
	assert.equal(uci.sections('firewall', 'forwarding').length, 1);
	assert.equal(uci.sections('firewall', 'rule').length, 4);
});

test('static VLAN router config is complete; subnet overlap is rejected', () => {
	const uci = new Cursor();
	apply(uci, { proto: 'static', wanIP: '10.0.0.2', wanPrefix: '24', gateway: '10.0.0.1', dns: '1.1.1.1 8.8.8.8', vlan: '4094', mtu: '1500' });
	assert.equal(uci.get('network', 'wan', 'device'), 'lan1.4094');
	assert.equal(uci.get('network', 'wan', 'ipaddr'), '10.0.0.2/24');
	assert.equal(uci.get('network', 'wan', 'peerdns'), '0');
	assert.deepEqual(uci.get('network', 'wan', 'dns'), [ '1.1.1.1', '8.8.8.8' ]);
	assert.throws(() => apply(uci, { proto: 'static', wanIP: '192.168.10.2', wanPrefix: '24', gateway: '192.168.10.3', dns: '8.8.8.8' }), /重叠/);
});

test('PPPoE keeps whitespace in credentials, preserves password and clears stale static options', () => {
	const uci = new Cursor();
	apply(uci, { proto: 'static', wanIP: '10.0.0.2', wanPrefix: '24', gateway: '10.0.0.1', dns: '8.8.8.8', vlan: '100' });
	apply(uci, { proto: 'pppoe', username: ' user ', password: ' pass ', mtu: '1492' });
	assert.equal(uci.get('network', 'wan', 'username'), ' user ');
	assert.equal(uci.get('network', 'wan', 'password'), ' pass ');
	assert.equal(uci.get('network', 'wan', 'ipaddr'), undefined);
	assert.equal(uci.get('network', 'wan', 'gateway'), undefined);
	assert.equal(uci.get('network', 'zte_wizard_wan_vlan'), undefined);
	apply(uci, { proto: 'pppoe', username: ' user ', password: '' });
	assert.equal(uci.get('network', 'wan', 'password'), ' pass ');
	apply(uci, { ipv6: false });
	assert.equal(uci.get('network', 'wan', 'password'), undefined);
	assert.equal(uci.get('network', 'wan6', 'disabled'), '1');
});

test('router -> LAN -> relay -> router restores ports, disables DHCP/RA/NAT and avoids relayd', () => {
	const uci = new Cursor();
	apply(uci);
	apply(uci, { mode: 'lan', dhcp: false });
	assert.deepEqual(uci.get('network', 'br', 'ports'), hardware.ports);
	assert.equal(uci.get('network', 'wan', 'disabled'), '1');
	apply(uci, { mode: 'relay', gateway: '192.168.10.254', dns: '192.168.10.254' });
	assert.deepEqual(uci.get('network', 'br', 'ports'), hardware.ports);
	assert.equal(uci.get('dhcp', 'lan', 'ignore'), '1');
	assert.equal(uci.get('dhcp', 'lan', 'dhcpv4'), 'disabled');
	assert.equal(uci.get('dhcp', 'lan', 'ra'), 'disabled');
	assert.equal(zone(uci, 'wan').masq, '0');
	assert.equal(uci.get('network', 'lan', 'gateway'), '192.168.10.254');
	assert.equal(uci.sections('network', 'interface').some(section => section.proto === 'relay'), false);
	assert.equal(uci.sections('firewall', 'forwarding').length, 0);
	apply(uci, { wanPort: 'lan4' });
	assert.deepEqual(uci.get('network', 'br', 'ports'), [ 'lan1', 'lan2', 'lan3' ]);
	assert.equal(uci.get('network', 'lan', 'gateway'), undefined);
	assert.equal(zone(uci, 'wan').masq, '1');
});

test('SR1010 uses its dedicated WAN and can bridge it for wired AP mode', () => {
	const uci = new Cursor(), board = config.profile({ board_name: 'zte,zx279133-sr1010' });
	apply(uci, { wanPort: 'eth0' }, board);
	assert.deepEqual(uci.get('network', 'br', 'ports'), board.ports);
	assert.equal(uci.get('network', 'wan', 'device'), 'eth0');
	apply(uci, { mode: 'relay', uplink: 'eth0' }, board);
	assert.deepEqual(uci.get('network', 'br', 'ports'), board.ports.concat('eth0'));
	assert.throws(() => apply(uci, { wanPort: 'lan1' }, board), /WAN/);
});

test('LAN mode preserves PON WAN and WAN6; router/relay refuse to overwrite them', () => {
	for (const name of [ 'wan', 'wan6' ]) {
		const uci = new Cursor();
		uci.add('network', 'interface', name);
		Object.assign(uci.data.network[name], { device: 'pon.41', proto: 'dhcp', password: 'untouched' });
		uci.add('firewall', 'zone', 'zwan');
		Object.assign(uci.data.firewall.zwan, { name: 'wan', network: [ name ], masq: '1' });
		uci.data.network.lan.ip6assign = '60';
		uci.add('dhcp', 'dhcp', 'lan');
		Object.assign(uci.data.dhcp.lan, { ra: 'server', dhcpv6: 'server' });
		const original = structuredClone(uci.get('network', name));
		apply(uci, { mode: 'lan', dhcp: false });
		assert.equal(uci.get('network', 'lan', 'ip6assign'), '60');
		assert.equal(uci.get('dhcp', 'lan', 'ra'), 'server');
		assert.equal(uci.get('dhcp', 'lan', 'dhcpv6'), 'server');
		assert.deepEqual(uci.get('network', name), original);
		assert.deepEqual(zone(uci, 'wan').network, [ name ]);
		assert.equal(zone(uci, 'wan').masq, '1');
		assert.throws(() => apply(uci), /覆盖/);
		assert.throws(() => apply(uci, { mode: 'relay' }), /覆盖/);
	}
});

test('DHCP pool never includes management host or network/broadcast for /24 through /30', () => {
	for (let bits = 24; bits <= 30; bits++) {
		const size = 2 ** (32 - bits);
		for (const offset of [ 1, 2, Math.floor(size / 2), size - 2 ]) {
			const uci = new Cursor();
			apply(uci, { lanIP: '192.168.10.' + offset, lanPrefix: String(bits) });
			const start = +uci.get('dhcp', 'lan', 'start'), limit = +uci.get('dhcp', 'lan', 'limit');
			assert.ok(limit >= 1 && start >= 1 && start + limit - 1 < size - 1);
			assert.ok(offset < start || offset >= start + limit);
		}
	}
});

test('reject invalid addresses, protocols, VLAN, MTU and missing credentials without mutation', () => {
	const invalid = [ { mode: 'oops' }, { proto: 'oops' }, { wanPort: 'pon' }, { lanIP: '192.168.1.0' }, { lanIP: '127.0.0.1' }, { lanIP: '224.0.0.1' }, { lanPrefix: '31' }, { dns: '8.8.8.999' }, { dns: '127.0.0.1' }, { vlan: '4095' }, { vlan: '0' }, { mtu: '575' }, { mtu: '1501' }, { mtu: '1200', ipv6: true }, { proto: 'pppoe', username: 'user' }, { proto: 'pppoe', username: 'user', password: 'secret', mtu: '1500' }, { mode: 'relay', uplink: 'pon' }, { mode: 'relay', gateway: '10.0.0.1' } ];
	for (const extra of invalid) {
		const uci = new Cursor(), before = structuredClone(uci.data);
		assert.throws(() => apply(uci, extra), JSON.stringify(extra));
		assert.deepEqual(uci.data, before);
	}
});

test('reject VLAN-filtered, IPTV-dedicated, custom PON bridges, missing ports and duplicate zones', () => {
	const cases = [
		uci => { uci.data.network.br.vlan_filtering = '1'; },
		uci => { uci.add('network', 'bridge-vlan', 'vlan'); uci.data.network.vlan.device = 'br-lan'; },
		uci => { uci.data.network.br.ports.push('pon.41'); },
		uci => { uci.add('network', 'device', 'iptv'); Object.assign(uci.data.network.iptv, { name: 'br-iptv', type: 'bridge', ports: [ 'lan4' ] }); },
		uci => { uci.add('network', 'device', 'iptv'); Object.assign(uci.data.network.iptv, { name: 'br-iptv', type: 'bridge', ports: [ 'lan4:t' ] }); },
		uci => { uci.add('network', 'interface', 'wan'); uci.data.network.wan.device = 'lan1'; uci.add('network', 'interface', 'wan6'); uci.data.network.wan6.device = 'pon.41'; },
		uci => { uci.add('dhcp', 'host', 'lan'); },
		uci => { uci.add('network', 'device', 'vlan'); Object.assign(uci.data.network.vlan, { ifname: 'lan1', name: 'lan1.100' }); },
		uci => { for (const id of [ 'a', 'b' ]) { uci.add('firewall', 'zone', id); uci.data.firewall[id].name = 'wan'; } }
	];
	for (const setup of cases) {
		const uci = new Cursor(); setup(uci); const before = structuredClone(uci.data);
		assert.throws(() => apply(uci));
		assert.deepEqual(uci.data, before);
	}
	assert.throws(() => config.validate(new Cursor(), hardware, {}, options()), /网口/);
});

test('repeat apply does not duplicate zones, forwarding or rules; custom sections survive', () => {
	const uci = new Cursor();
	uci.add('dhcp', 'host', 'reservation');
	uci.data.dhcp.reservation.ip = '192.168.10.5';
	uci.add('firewall', 'zone', 'guest');
	Object.assign(uci.data.firewall.guest, { name: 'guest', network: [ 'guest' ] });
	for (let i = 0; i < 4; i++) apply(uci);
	assert.equal(uci.sections('firewall', 'zone').length, 3);
	assert.equal(uci.sections('firewall', 'rule').length, 4);
	assert.equal(uci.sections('firewall', 'forwarding').length, 1);
	assert.equal(uci.get('dhcp', 'reservation', 'ip'), '192.168.10.5');
	assert.deepEqual(uci.get('firewall', 'guest', 'network'), [ 'guest' ]);
});

test('CIDR and netmask prefix parsing', () => {
	assert.equal(config.prefix({ ipaddr: [ '192.168.1.1/26' ] }), '26');
	assert.equal(config.prefix({ ipaddr: '192.168.1.1', netmask: '255.255.255.128' }), '25');
	assert.equal(config.ipv4('01.2.3.4'), null);
});

test('page uses protected apply and ACL restricts executable status helper', () => {
	const view = readFileSync(new URL('../htdocs/luci-static/resources/view/zte-network-wizard/setup-1_4_4-r1.js', import.meta.url), 'utf8');
	assert.ok(view.includes('ui.changes.apply(true)'));
	assert.equal(view.includes('uci.apply('), false);
	assert.ok(view.includes('!L.hasViewPermission()'));
	const acl = JSON.parse(readFileSync(new URL('../root/usr/share/rpcd/acl.d/luci-app-zte-network-wizard.json', import.meta.url), 'utf8'));
	assert.deepEqual(acl['luci-app-zte-network-wizard'].write.uci, [ 'network', 'dhcp', 'firewall', 'pon' ]);
	const menu = JSON.parse(readFileSync(new URL('../root/usr/share/luci/menu.d/luci-app-zte-network-wizard.json', import.meta.url), 'utf8'));
	assert.equal(menu['admin/network/zte-network-wizard'].action.path, 'zte-network-wizard/setup-1_4_4-r1');
});


test('current mode checks live UCI rather than trusting stale marker', () => {
	const uci = new Cursor();
	assert.equal(config.current(uci, hardware).configured, false);
	for (const mode of [ 'router', 'relay', 'lan' ]) {
		apply(uci, { mode, dhcp: mode === 'router' });
		assert.equal(config.current(uci, hardware).mode, mode);
	}
	apply(uci);
	uci.data.pon.main.enabled = '1';
	assert.equal(config.current(uci, hardware).mode, null);
	uci.data.pon.main.enabled = '0';
	uci.data.network.br.ports.push('lan1');
	assert.equal(config.current(uci, hardware).mode, null);
});

test('optical enable follows mode and preserves authentication, without PON writes on SR1010', () => {
	const uci = new Cursor(), registration = uci.get('pon', 'main', 'loid');
	for (const mode of [ 'router', 'lan', 'relay', 'lan' ]) {
		apply(uci, { mode });
		assert.equal(uci.get('pon', 'main', 'enabled'), mode === 'lan' ? '1' : '0');
		assert.equal(uci.get('pon', 'main', 'loid'), registration);
	}
	const before = structuredClone(uci.data.pon);
	apply(uci, { wanPort: 'eth0' }, config.profile({ board_name: 'zte,zx279133-sr1010' }));
	assert.deepEqual(uci.data.pon, before);
});

test('custom optical devices and bridge-only PON services block optical shutdown', () => {
	const uci = new Cursor();
	uci.data.pon.main.device = 'optical0';
	uci.add('network', 'device', 'tv');
	Object.assign(uci.data.network.tv, { type: 'bridge', name: 'br-tv', ports: [ 'optical0.85' ] });
	const before = structuredClone(uci.data);
	assert.throws(() => apply(uci), /光口业务/);
	assert.deepEqual(uci.data, before);
});

function rejectsUnchanged(setup, changes = {}, expression = /自定义|占用|其他|DHCP|防火墙|路由/) {
	const uci = new Cursor();
	setup(uci);
	const before = structuredClone(uci.data);
	assert.throws(() => apply(uci, changes), expression);
	assert.deepEqual(uci.data, before);
}

test('logical aliases, routes and policy tables cannot silently reuse managed interfaces', () => {
	for (const device of [ 'br-lan', 'br-lan.10', '@lan', '@wan', '@wan6', 'pppoe-wan' ]) {
		rejectsUnchanged(uci => {
			uci.add('network', 'interface', 'custom');
			Object.assign(uci.data.network.custom, { proto: 'static', device });
		});
	}
	for (const type of [ 'route', 'route6' ]) {
		for (const name of [ 'lan', 'wan', 'wan6' ]) {
			rejectsUnchanged(uci => {
				uci.add('network', type, 'custom');
				Object.assign(uci.data.network.custom, { interface: name, target: type === 'route' ? '10.20.0.0/16' : '2001:db8::/64' });
			});
		}
	}
	for (const type of [ 'rule', 'rule6' ]) {
		rejectsUnchanged(uci => {
			uci.add('network', type, 'custom');
			Object.assign(uci.data.network.custom, { in: 'lan', lookup: '100' });
		});
	}
	for (const option of [ 'ip4table', 'ip6table' ])
		rejectsUnchanged(uci => { uci.data.network.lan[option] = '100'; });
});

test('custom DHCP gateway, DNS and routes require advanced settings rather than stale router leases', () => {
	for (const option of [ 'dhcp_option', 'dhcp_option_force' ]) {
		for (const value of [ '3,10.0.0.1', '6,10.0.0.53', '121,0.0.0.0/0,10.0.0.1', '249,0.0.0.0/0,10.0.0.1', 'option:router,10.0.0.1', 'option:dns-server,10.0.0.53' ]) {
			const setup = uci => {
				uci.add('dhcp', 'dhcp', 'lan');
				uci.data.dhcp.lan[option] = [ value ];
			};
			rejectsUnchanged(setup, {}, /DHCP/);
			const uci = new Cursor(); setup(uci);
			apply(uci, { mode: 'relay' });
			assert.equal(uci.get('dhcp', 'lan', 'ignore'), '1');
			assert.deepEqual(uci.get('dhcp', 'lan', option), [ value ]);
		}
	}
});

test('custom connected networks and specific routes cannot overlap planned LAN or static WAN', () => {
	const cases = [
		uci => { uci.add('network', 'interface', 'guest'); Object.assign(uci.data.network.guest, { device: 'br-guest', ipaddr: [ '10.1.0.1/24', '192.168.10.2/24' ] }); },
		uci => { uci.add('network', 'route', 'vpn'); Object.assign(uci.data.network.vpn, { interface: 'vpn', target: '192.168.10.0', netmask: '255.255.255.128' }); },
		uci => { uci.add('network', 'route', 'vpn'); Object.assign(uci.data.network.vpn, { interface: 'vpn', target: '192.168.0.0/16' }); }
	];
	for (const setup of cases) rejectsUnchanged(setup, {}, /重叠/);
	rejectsUnchanged(uci => {
		uci.add('network', 'interface', 'guest');
		Object.assign(uci.data.network.guest, { device: 'br-guest', ipaddr: '10.0.0.1', netmask: '255.255.255.0' });
	}, { proto: 'static', wanIP: '10.0.0.2', wanPrefix: '24', gateway: '10.0.0.254', dns: '1.1.1.1' }, /重叠/);
	const uci = new Cursor();
	uci.add('network', 'interface', 'guest');
	Object.assign(uci.data.network.guest, { device: 'br-guest', ipaddr: '10.20.0.1/24' });
	uci.add('network', 'route', 'vpn');
	Object.assign(uci.data.network.vpn, { interface: 'vpn', target: '10.30.0.0/16' });
	const guest = structuredClone(uci.get('network', 'guest')), route = structuredClone(uci.get('network', 'vpn'));
	apply(uci);
	assert.deepEqual(uci.get('network', 'guest'), guest);
	assert.deepEqual(uci.get('network', 'vpn'), route);
});

test('LAN mode preserves logical PON service aliases and routes', () => {
	const uci = new Cursor();
	uci.add('network', 'interface', 'wan');
	Object.assign(uci.data.network.wan, { device: 'pon.41', proto: 'dhcp' });
	uci.add('network', 'interface', 'operator');
	Object.assign(uci.data.network.operator, { device: '@wan', proto: 'static', ipaddr: '10.20.0.2/24' });
	uci.add('network', 'route', 'operator_route');
	Object.assign(uci.data.network.operator_route, { interface: 'wan', target: '10.30.0.0/16' });
	const before = structuredClone(uci.data.network);
	apply(uci, { mode: 'lan', dhcp: false });
	for (const name of [ 'wan', 'operator', 'operator_route' ])
		assert.deepEqual(uci.get('network', name), before[name]);
	assert.equal(config.current(uci, hardware).mode, 'lan');
});

test('duplicate LAN DHCP and a DHCP section owned by another interface are rejected before writes', () => {
	for (const mode of [ 'router', 'relay', 'lan' ]) {
		rejectsUnchanged(uci => {
			uci.add('dhcp', 'dhcp', 'extra_lan');
			Object.assign(uci.data.dhcp.extra_lan, { interface: 'lan', ignore: '0', ra: 'server', dhcpv6: 'server' });
		}, { mode });
		rejectsUnchanged(uci => {
			uci.add('dhcp', 'dhcp', 'lan');
			uci.data.dhcp.lan.interface = 'guest';
		}, { mode });
	}
});

test('router DHCP replaces stale pool masks and static-only behavior, with SLAAC enabled', () => {
	for (const maindhcp of [ '0', '1' ]) {
		const uci = new Cursor();
		uci.add('dhcp', 'odhcpd', 'odhcpd');
		uci.data.dhcp.odhcpd.maindhcp = maindhcp;
		uci.add('dhcp', 'dhcp', 'lan');
		Object.assign(uci.data.dhcp.lan, { dynamicdhcp: '0', netmask: '255.255.255.248', ra_slaac: '0', dhcp_option: [ '42,192.168.10.20' ] });
		apply(uci);
		assert.equal(uci.get('dhcp', 'lan', 'dynamicdhcp'), '1');
		assert.equal(uci.get('dhcp', 'lan', 'netmask'), undefined);
		assert.equal(uci.get('dhcp', 'lan', 'dhcpv4'), maindhcp === '1' ? 'server' : 'disabled');
		assert.equal(uci.get('dhcp', 'lan', 'ra_slaac'), '1');
		assert.deepEqual(uci.get('dhcp', 'lan', 'dhcp_option'), [ '42,192.168.10.20' ]);
		apply(uci, { mode: 'relay' });
		for (const option of [ 'dhcpv4', 'dhcpv6', 'ra', 'ndp' ])
			assert.equal(uci.get('dhcp', 'lan', option), 'disabled');
	}
});

test('reused WAN6 resets stale routing, DNS and static IPv6 options for DHCPv6', () => {
	const uci = new Cursor();
	uci.add('network', 'interface', 'wan6');
	Object.assign(uci.data.network.wan6, {
		device: 'lan1', proto: 'dhcpv6', delegate: '0', defaultroute: '0', peerdns: '0',
		ip6addr: '2001:db8::2/64', ip6gw: '2001:db8::1', ip6prefix: '2001:db8:1::/48', dns: [ '2001:db8::53' ]
	});
	apply(uci);
	assert.equal(uci.get('network', 'wan6', 'delegate'), '1');
	assert.equal(uci.get('network', 'wan6', 'defaultroute'), '1');
	assert.equal(uci.get('network', 'wan6', 'peerdns'), '1');
	for (const option of [ 'ip6addr', 'ip6gw', 'ip6prefix', 'dns' ])
		assert.equal(uci.get('network', 'wan6', option), undefined);
	apply(uci, { dns: '1.1.1.1' });
	assert.equal(uci.get('network', 'wan6', 'peerdns'), '0');
});

test('custom firewall device bindings and foreign WAN zone ownership are not silently reassigned', () => {
	for (const device of [ 'lan1', 'lan1.100', 'br-lan', 'pppoe-wan' ]) {
		rejectsUnchanged(uci => {
			uci.add('firewall', 'zone', 'custom');
			Object.assign(uci.data.firewall.custom, { name: 'trusted', device: [ device ], input: 'ACCEPT' });
		});
	}
	rejectsUnchanged(uci => {
		uci.add('firewall', 'zone', 'custom');
		Object.assign(uci.data.firewall.custom, { name: 'lan', network: [ 'lan', 'wan' ], input: 'ACCEPT' });
	});
});

test('custom forwarding policies are preserved, not replaced with unconditional LAN to WAN access', () => {
	for (const extra of [ { enabled: '0' }, { family: 'ipv6' }, { name: 'custom-policy' } ]) {
		const setup = uci => {
			uci.add('firewall', 'forwarding', 'policy');
			Object.assign(uci.data.firewall.policy, { src: 'lan', dest: 'wan' }, extra);
		};
		rejectsUnchanged(setup);
		const uci = new Cursor(); setup(uci);
		const policy = structuredClone(uci.get('firewall', 'policy'));
		apply(uci, { mode: 'relay' });
		assert.deepEqual(uci.get('firewall', 'policy'), policy);
	}
	rejectsUnchanged(uci => {
		uci.add('firewall', 'forwarding', 'inbound');
		Object.assign(uci.data.firewall.inbound, { src: 'wan', dest: 'lan' });
	});
});

test('current mode detects active AP address services, WAN6 and legacy WAN device changes', () => {
	for (const option of [ 'dhcpv4', 'dhcpv6', 'ndp' ]) {
		const uci = new Cursor(); apply(uci, { mode: 'relay' });
		uci.data.dhcp.lan[option] = 'server';
		assert.equal(config.current(uci, hardware).mode, null, option);
	}
	for (const name of [ 'wan', 'wan6' ]) {
		const uci = new Cursor(); apply(uci); apply(uci, { mode: 'relay' });
		Object.assign(uci.data.network[name], { device: undefined, ifname: 'lan1', disabled: '0', auto: '1' });
		assert.equal(config.current(uci, hardware).mode, null, name);
	}
});

test('current mode rejects stale routing, firewall and optical markers', () => {
	const cases = [
		uci => { uci.data.firewall[zone(uci, 'wan')['.name']].network = []; },
		uci => { uci.data.firewall[zone(uci, 'wan')['.name']].forward = 'ACCEPT'; },
		uci => { uci.sections('firewall', 'forwarding')[0].enabled = '0'; },
		uci => { uci.data.network.wan6.device = 'lan2'; },
		uci => { uci.data.network.wan6.delegate = '0'; },
		uci => { uci.data.dhcp.lan.dhcpv6 = 'disabled'; },
		uci => { uci.data.network.br.vlan_filtering = '1'; },
		uci => { uci.remove('pon', 'main'); },
		uci => { uci.data.network.zte_wizard['.type'] = 'interface'; },
		uci => { uci.add('network', 'interface', 'alias'); uci.data.network.alias.device = '@wan'; }
	];
	for (const change of cases) {
		const uci = new Cursor(); apply(uci); change(uci);
		assert.equal(config.current(uci, hardware).mode, null, String(change));
	}
});

test('LAN mode preserves custom-named optical services and rejects overlap with their subnet', () => {
	const uci = new Cursor();
	uci.data.pon.main.device = 'optical0';
	uci.add('network', 'interface', 'internet');
	Object.assign(uci.data.network.internet, { device: 'optical0.41', proto: 'static', ipaddr: '10.20.0.2/24' });
	Object.assign(uci.data.network.lan, { ip6assign: '64', ip6addr: '2001:db8:1::1/64', ip6class: [ 'internet' ] });
	uci.add('dhcp', 'dhcp', 'lan');
	Object.assign(uci.data.dhcp.lan, { interface: 'lan', ra: 'server', dhcpv6: 'server', ndp: 'relay' });
	uci.add('firewall', 'zone', 'optical');
	Object.assign(uci.data.firewall.optical, { name: 'wan', network: [ 'internet' ], masq: '1' });
	const internet = structuredClone(uci.get('network', 'internet'));
	const optical = structuredClone(uci.get('firewall', 'optical'));
	apply(uci, { mode: 'lan', dhcp: false });
	assert.deepEqual(uci.get('network', 'internet'), internet);
	assert.deepEqual(uci.get('firewall', 'optical'), optical);
	assert.equal(uci.get('network', 'lan', 'ip6assign'), '64');
	assert.equal(uci.get('network', 'lan', 'ip6addr'), '2001:db8:1::1/64');
	assert.deepEqual(uci.get('network', 'lan', 'ip6class'), [ 'internet' ]);
	assert.equal(uci.get('dhcp', 'lan', 'ra'), 'server');
	assert.equal(uci.get('dhcp', 'lan', 'dhcpv6'), 'server');
	assert.equal(uci.get('dhcp', 'lan', 'ndp'), 'relay');
	assert.equal(config.current(uci, hardware).mode, 'lan');
	const before = structuredClone(uci.data);
	assert.throws(() => apply(uci, { mode: 'lan', lanIP: '10.20.0.1' }), /重叠/);
	assert.deepEqual(uci.data, before);
	rejectsUnchanged(cursor => {
		cursor.add('network', 'interface', 'wan');
		Object.assign(cursor.data.network.wan, { device: 'pon.41', proto: 'static', ipaddr: '192.168.10.2/24' });
	}, { mode: 'lan' }, /重叠/);
});

test('custom bridge and multi-device WAN layouts are rejected without discarding topology', () => {
	for (const changes of [ { device: [ 'lan1', 'lan2' ] }, { ifname: 'lan1 lan2', type: 'bridge' }, { device: 'lan1', ifname: 'lan2' } ])
		rejectsUnchanged(uci => {
			uci.add('network', 'interface', 'wan');
			Object.assign(uci.data.network.wan, { proto: 'dhcp' }, changes);
		});
	rejectsUnchanged(uci => {
		uci.add('network', 'device', 'duplicate');
		Object.assign(uci.data.network.duplicate, { name: 'br-lan', type: 'bridge' });
	});
	rejectsUnchanged(uci => {
		uci.add('network', 'interface', 'wan');
		Object.assign(uci.data.network.wan, { device: 'lan1', proto: 'dhcp' });
		uci.add('network', 'interface', 'internet');
		Object.assign(uci.data.network.internet, { device: 'pon.41', proto: 'dhcp' });
	}, { mode: 'lan' }, /混合/);
});

test('firewall family restrictions and shared LAN/WAN zones block unsafe IPv6 or trust changes', () => {
	for (const name of [ 'lan', 'wan' ]) {
		for (const extra of [ { family: 'ipv4' }, { family: 'ipv6' }, { enabled: '0' }, { network: [ name, 'guest' ] } ])
			rejectsUnchanged(uci => {
				uci.add('firewall', 'zone', 'restricted');
				Object.assign(uci.data.firewall.restricted, { name, network: [ name ] }, extra);
			});
	}
});

test('router and AP clear stale static IPv6 state, but retain unrelated firewall rules', () => {
	for (const mode of [ 'router', 'relay' ]) {
		const uci = new Cursor();
		Object.assign(uci.data.network.lan, { ip6addr: '2001:db8::1/64', ip6gw: '2001:db8::ff', ip6prefix: '2001:db8:1::/48', ip6class: [ 'old_uplink' ] });
		uci.add('network', 'interface', 'wan');
		Object.assign(uci.data.network.wan, { device: 'lan1', proto: 'dhcp', ip6addr: '2001:db8:2::1/64', ip6gw: '2001:db8:2::ff', ip6prefix: '2001:db8:3::/48' });
		uci.add('firewall', 'rule', 'custom');
		Object.assign(uci.data.firewall.custom, { name: 'keep-policy', src: 'wan', proto: 'tcp', dest_port: '443', target: 'REJECT' });
		const rule = structuredClone(uci.get('firewall', 'custom'));
		apply(uci, { ipv6: false });
		if (mode === 'relay') apply(uci, { mode });
		for (const name of [ 'lan', 'wan' ]) {
			for (const option of [ 'ip6addr', 'ip6gw', 'ip6prefix' ])
				assert.equal(uci.get('network', name, option), undefined);
		}
		assert.equal(uci.get('network', 'lan', 'ip6class'), undefined);
		assert.deepEqual(uci.get('firewall', 'custom'), rule);
		assert.equal(config.current(uci, hardware).mode, mode);
	}
});

test('default VPN routes remain allowed while specific broad routes are checked for overlap', () => {
	for (const target of [ '0.0.0.0', '0.0.0.0/0' ]) {
		const uci = new Cursor();
		uci.add('network', 'route', 'vpn');
		Object.assign(uci.data.network.vpn, { interface: 'vpn', target, netmask: '0.0.0.0' });
		apply(uci);
		assert.equal(config.current(uci, hardware).mode, 'router');
	}
	assert.equal(config.prefix({ netmask: '0.0.0.0' }), '0');
	rejectsUnchanged(uci => {
		uci.add('network', 'route', 'vpn');
		Object.assign(uci.data.network.vpn, { interface: 'vpn', target: '0.0.0.0', netmask: '128.0.0.0' });
	}, { lanIP: '10.10.0.1' }, /重叠/);
});

test('official LuCI staged get, sections, unset and asynchronous save preserve mode transitions', async () => {
	const initial = new Cursor();
	initial.data.network.lan.ip6assign = '60';
	const { uci, remote } = officialCursor(initial.data);
	uci.unset('network', 'lan', 'ip6assign');
	assert.equal(uci.get('network', 'lan', 'ip6assign'), null);
	assert.equal(uci.sections('network', 'interface').find(section => section['.name'] === 'lan').ip6assign, '60');
	assert.equal(uci.get('network', 'missing'), null);
	assert.equal(uci.get('network', 'lan', 'missing'), undefined);
	for (const mode of [ 'router', 'relay', 'router', 'lan' ]) {
		apply(uci, { mode, dhcp: mode === 'router' });
		assert.equal(config.current(uci, hardware).mode, mode, 'staged ' + mode);
		const saving = uci.save();
		assert.ok(saving instanceof Promise);
		await saving;
		assert.equal(config.current(uci, hardware).mode, mode, 'saved ' + mode);
		assert.deepEqual(uci.state.creates, {});
		assert.deepEqual(uci.state.changes, {});
		assert.deepEqual(uci.state.deletes, {});
	}
	assert.equal(remote.network.wan.disabled, '1');
	assert.equal(remote.dhcp.lan.ra, 'disabled');
	assert.equal(remote.dhcp.lan.dhcpv6, 'disabled');
});

test('router restores WAN delegation and clears stale WAN6 link MTU overrides', () => {
	for (const proto of [ 'dhcp', 'pppoe' ]) {
		const uci = new Cursor();
		uci.add('network', 'interface', 'wan');
		Object.assign(uci.data.network.wan, { device: 'lan1', proto, delegate: '0' });
		uci.add('network', 'interface', 'wan6');
		Object.assign(uci.data.network.wan6, { device: '@wan', proto: 'dhcpv6', mtu: '576', mtu6: '1280' });
		apply(uci, { proto, username: 'user', password: 'pass', mtu: '1400' });
		assert.equal(uci.get('network', 'wan', 'delegate'), '1');
		assert.equal(uci.get('network', 'wan6', 'mtu'), undefined);
		assert.equal(uci.get('network', 'wan6', 'mtu6'), undefined);
		assert.equal(uci.get('network', 'wan', 'mtu'), '1400');
	}
});

test('router rejects physical port IPv6 and MTU overrides rather than rewriting device policy', () => {
	for (const values of [ { ipv6: '0' }, { mtu: '1200' }, { mtu6: '1200' } ])
		rejectsUnchanged(uci => {
			uci.add('network', 'device', 'port');
			Object.assign(uci.data.network.port, { name: 'lan1' }, values);
		}, {}, /IPv6|MTU/);
	const uci = new Cursor();
	uci.add('network', 'device', 'port');
	Object.assign(uci.data.network.port, { name: 'lan1', ipv6: '0', mtu: '1200' });
	const policy = structuredClone(uci.get('network', 'port'));
	apply(uci, { ipv6: false, mtu: '1200' });
	assert.deepEqual(uci.get('network', 'port'), policy);
});

test('current mode detects disabled delegation or a subsequently broken IPv6 link policy', () => {
	for (const change of [
		uci => { uci.data.network.wan.delegate = '0'; },
		uci => { uci.data.network.wan6.mtu = '576'; },
		uci => { uci.add('network', 'device', 'port'); Object.assign(uci.data.network.port, { name: 'lan1', ipv6: '0' }); }
	]) {
		const uci = new Cursor(); apply(uci); change(uci);
		assert.equal(config.current(uci, hardware).mode, null);
	}
});

test('IPv6 MTU boundary and ICMPv6 packet-too-big rules remain valid for DHCP, VLAN and PPPoE', () => {
	for (const proto of [ 'dhcp', 'static', 'pppoe' ]) {
		const uci = new Cursor();
		const extra = { proto, mtu: '1280', vlan: '100', username: 'user', password: 'pass' };
		if (proto === 'static') Object.assign(extra, { wanIP: '10.0.0.2', wanPrefix: '24', gateway: '10.0.0.1', dns: '1.1.1.1' });
		apply(uci, extra);
		assert.equal(uci.get('network', 'wan', 'device'), 'lan1.100');
		assert.equal(uci.get('network', 'wan6', 'device'), '@wan');
		for (const name of [ 'Allow-ICMPv6-Input', 'Allow-ICMPv6-Forward' ])
			assert.ok(uci.sections('firewall', 'rule').find(section => section.name === name).icmp_type.includes('packet-too-big'));
		const before = structuredClone(uci.data);
		assert.throws(() => apply(uci, { ...extra, mtu: '1279' }), /MTU/);
		assert.deepEqual(uci.data, before);
	}
});

test('required firewall rules reject disabled, narrowed, duplicate and wrong-target names before mutation', () => {
	const mutations = [
		(rule, uci) => { rule.enabled = '0'; },
		rule => { rule.src = 'lan'; },
		rule => { rule.target = 'DROP'; },
		rule => { rule.proto = 'tcp'; },
		rule => { rule.family = 'ipv4'; },
		rule => { rule.dest_port = '547'; },
		rule => { rule.src_ip = '2001:db8::1'; },
		rule => { rule.dest_ip = '2001:db8::2'; },
		rule => { rule.weekdays = 'Mon'; },
		(rule, uci) => {
			const sid = uci.add('firewall', 'rule');
			Object.assign(uci.data.firewall[sid], structuredClone(rule), { '.name': sid });
		}
	];
	for (const mutate of mutations) {
		const uci = new Cursor(); apply(uci);
		const rule = uci.sections('firewall', 'rule').find(section => section.name === 'Allow-DHCPv6');
		mutate(rule, uci); const before = structuredClone(uci.data);
		assert.throws(() => apply(uci), /必要防火墙规则/);
		assert.deepEqual(uci.data, before);
		assert.equal(config.current(uci, hardware).mode, null);
	}
	for (const name of [ 'Allow-DHCP-Renew', 'Allow-ICMPv6-Input', 'Allow-ICMPv6-Forward' ]) {
		const uci = new Cursor(); apply(uci);
		const rule = uci.sections('firewall', 'rule').find(section => section.name === name);
		if (rule.icmp_type) rule.icmp_type = rule.icmp_type.filter(type => type !== 'packet-too-big');
		else rule.dest_port = '67';
		const before = structuredClone(uci.data);
		assert.throws(() => apply(uci), /必要防火墙规则/); assert.deepEqual(uci.data, before);
		assert.equal(config.current(uci, hardware).mode, null);
	}
});

test('standard link-local DHCPv6 scope and reordered ICMP lists are preserved, not duplicated', () => {
	const uci = new Cursor(); apply(uci);
	for (const rule of uci.sections('firewall', 'rule')) {
		if (rule.name === 'Allow-DHCPv6') rule.dest_ip = 'fe80::/10';
		if (rule.icmp_type) rule.icmp_type.reverse();
		rule.proto = [ rule.proto ]; rule.enabled = '1'; rule.comment = 'retain';
	}
	const before = structuredClone(uci.data.firewall); apply(uci);
	assert.deepEqual(uci.data.firewall, before);
	assert.equal(config.current(uci, hardware).mode, 'router');
	const rule = uci.sections('firewall', 'rule').find(section => section.name === 'Allow-DHCPv6');
	uci.remove('firewall', rule['.name']); assert.equal(config.current(uci, hardware).mode, null);
	apply(uci); assert.equal(config.current(uci, hardware).mode, 'router');
});

test('WAN NAT source and destination scopes block router changes but survive AP and optical modes', () => {
	for (const key of [ 'masq_src', 'masq_dest' ]) {
		for (const value of [ '192.168.10.0/24', [ '!192.168.20.0/24' ] ]) {
			const uci = new Cursor(); apply(uci);
			const wan = zone(uci, 'wan'); wan[key] = value;
			const before = structuredClone(uci.data);
			assert.throws(() => apply(uci, { lanIP: '192.168.20.1' }), /NAT/);
			assert.deepEqual(uci.data, before); assert.equal(config.current(uci, hardware).mode, null);
			apply(uci, { mode: 'relay' }); assert.deepEqual(zone(uci, 'wan')[key], value);
			apply(uci, { mode: 'lan' }); assert.deepEqual(zone(uci, 'wan')[key], value);
		}
	}
});

test('official LuCI saves protocol and VLAN transitions with exact credential and address cleanup', async () => {
	for (const ipv6 of [ false, true ]) {
		const { uci, remote } = officialCursor(new Cursor().data);
		const scenarios = [
			{ proto: 'static', wanIP: '10.0.0.2', wanPrefix: '24', gateway: '10.0.0.1', dns: '1.1.1.1', vlan: '100' },
			{ proto: 'pppoe', username: ' user ', password: ' pass ', vlan: '200' },
			{ proto: 'pppoe', username: ' user ', password: '' },
			{ proto: 'dhcp' },
			{ mode: 'relay' },
			{ proto: 'static', wanIP: '10.0.0.2', wanPrefix: '24', gateway: '10.0.0.1', dns: '1.1.1.1' },
			{ mode: 'lan', dhcp: false }
		];
		for (const changes of scenarios) {
			apply(uci, { ...changes, ipv6 }); await uci.save();
			assert.equal(config.current(uci, hardware).mode, changes.mode || 'router');
			if (changes.mode) continue;
			assert.equal(remote.network.wan.device, changes.vlan ? 'lan1.' + changes.vlan : 'lan1');
			assert.equal(remote.network.wan.proto, changes.proto);
			assert.equal(remote.network.wan.password, changes.proto === 'pppoe' ? ' pass ' : undefined);
			assert.equal(remote.network.wan.username, changes.proto === 'pppoe' ? ' user ' : undefined);
			assert.equal(remote.network.wan.ipaddr, changes.proto === 'static' ? '10.0.0.2/24' : undefined);
			assert.equal(remote.network.wan.gateway, changes.proto === 'static' ? '10.0.0.1' : undefined);
			assert.equal(remote.network.zte_wizard_wan_vlan?.vid, changes.vlan);
		}
	}
});

test('PON registration validates bounded operator parameters without mutation and preserves empty passwords', () => {
	const optical = { mode: 'lan', ponMode: 'xgpon', ponLoid: 'operator-loid', ponPassword: '', ponRegistration: '' };
	const uci = new Cursor(); Object.assign(uci.data.pon.main, { loid_password: 'saved-secret', registration_id: 'saved-ploam' });
	for (const invalid of [ { ponMode: 'unknown' }, { ponLoid: 'x'.repeat(25) }, { ponLoid: '中文' }, { ponPassword: 'x'.repeat(13) },
		{ ponRegistration: 'hex:a' }, { ponRegistration: 'hex:gg' }, { ponRegistration: 'hex:' + 'ab'.repeat(37) }, { ponRegistration: 'x'.repeat(37) } ]) {
		const before = structuredClone(uci.data);
		assert.throws(() => config.validate(uci, hardware, devices, options({ ...optical, ...invalid })), /光口协议|LOID|Registration/);
		assert.deepEqual(uci.data, before);
	}
	apply(uci, optical); assert.equal(uci.get('pon', 'main', 'loid_password'), 'saved-secret'); assert.equal(uci.get('pon', 'main', 'registration_id'), 'saved-ploam');
	apply(uci, { ...optical, ponPassword: 'new-secret', ponRegistration: 'hex:' + 'ab'.repeat(36) });
	assert.equal(uci.get('pon', 'main', 'loid_password'), 'new-secret'); assert.equal(uci.get('pon', 'main', 'registration_id'), 'hex:' + 'ab'.repeat(36));
	const { uci: official, remote } = officialCursor(new Cursor().data);
	config.configure(official, hardware, config.validate(official, hardware, devices, options(optical)));
	return official.save().then(() => { assert.equal(remote.pon.main.loid, 'operator-loid'); assert.equal(remote.pon.main.mode, 'xgpon'); });
});

test('LAN safe on its actual subnet can fail fixed-address supported probing without any writes', () => {
	const uci = new Cursor();
	uci.data.network.lan.ipaddr = '192.168.10.1/24';
	uci.add('network', 'interface', 'wan');
	Object.assign(uci.data.network.wan, { device: 'pon.41', proto: 'static', ipaddr: '192.168.1.2/24' });
	const before = structuredClone(uci.data);
	assert.doesNotThrow(() => config.validate(uci, hardware, devices, options({ mode: 'lan' })));
	assert.throws(() => config.validate(uci, hardware, devices, options({ mode: 'lan', lanIP: '192.168.1.1' })), /重叠/);
	assert.deepEqual(uci.data, before);
});
