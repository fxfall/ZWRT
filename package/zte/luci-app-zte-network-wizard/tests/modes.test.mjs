import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Cursor } from './helpers.mjs';

const source = readFileSync(new URL('../htdocs/luci-static/resources/zte-network-wizard/config-1_4_4-r1.js', import.meta.url), 'utf8');
const config = new Function('baseclass', '_', source)({ extend: object => object }, text => text);
const devices = Object.fromEntries([ 'lan1', 'lan2', 'lan3', 'lan4', 'eth0' ].map(name => [ name, {} ]));
const plans = [
	{ id: 'optical', mode: 'lan', dhcp: false },
	{ id: 'dhcp', mode: 'router', proto: 'dhcp' },
	{ id: 'static', mode: 'router', proto: 'static', wanIP: '10.20.30.2', wanPrefix: '24', gateway: '10.20.30.1', dns: '1.1.1.1' },
	{ id: 'pppoe', mode: 'router', proto: 'pppoe', username: 'test-subscriber', password: 'test-credential' },
	{ id: 'ap', mode: 'relay', gateway: '192.168.50.254', dns: '192.168.50.254' }
];

function options(plan, board, ipv6) {
	return { proto: 'dhcp', wanPort: board.dedicatedWan || 'lan1', uplink: board.dedicatedWan || 'lan1',
		lanIP: '192.168.50.1', lanPrefix: '24', dhcp: true, dns: '', vlan: '', mtu: '',
		gateway: '', username: '', password: '', ipv6, ...plan };
}

test('DHCP pools stay inside every supported LAN prefix and exclude the management host', () => {
	const board = config.profile({ board_name: 'star,sg350h' });
	const text = number => [ 24, 16, 8, 0 ].map(shift => Math.floor(number / 2 ** shift) % 256).join('.');
	const start = config.ipv4('10.0.0.0');
	for (let bits = 8; bits <= 30; bits++) {
		const size = 2 ** (32 - bits);
		for (const offset of new Set([ 1, 2, 99, 100, 101, Math.floor(size / 2), size - 2 ].filter(value => value < size - 1))) {
			const uci = new Cursor();
			const o = { ...options(plans[1], board, false), lanIP: text(start + offset), lanPrefix: String(bits) };
			config.configure(uci, board, config.validate(uci, board, devices, o));
			const first = Number(uci.get('dhcp', 'lan', 'start'));
			const count = Number(uci.get('dhcp', 'lan', 'limit'));
			assert.ok(first > 0 && count > 0 && first + count - 1 < size - 1, `${o.lanIP}/${bits}`);
			assert.ok(offset < first || offset >= first + count, `${o.lanIP}/${bits}`);
			assert.equal(config.current(uci, board).mode, 'router');
		}
	}
});

test('every ONU WAN port supports each access protocol with optional VLAN tagging', () => {
	const board = config.profile({ board_name: 'star,sg350h' });
	for (const wanPort of board.ports) {
		for (const selected of plans.filter(plan => plan.mode === 'router')) {
			for (const vlan of [ '', '1', '4094' ]) {
				const uci = new Cursor();
				const o = { ...options(selected, board, true), wanPort, vlan };
				config.configure(uci, board, config.validate(uci, board, devices, o));
				assert.equal(config.current(uci, board).mode, 'router');
				assert.equal(uci.get('network', 'wan', 'device'), wanPort + (vlan ? '.' + vlan : ''));
				assert.equal(uci.get('network', 'br', 'ports').includes(wanPort), false);
			}
		}
	}
});

for (const boardName of [ 'star,sg350h', 'zte,zx279133-sr1010' ]) {
	for (const ipv6 of [ false, true ]) {
		test(`${boardName}: every supported mode transition remains internally consistent (IPv6 ${ipv6})`, () => {
			const board = config.profile({ board_name: boardName });
			for (const from of plans) {
				for (const to of plans) {
					const uci = new Cursor();
					uci.add('dhcp', 'host', 'reserved_host');
					Object.assign(uci.data.dhcp.reserved_host, { name: 'printer', mac: '02:00:00:00:00:01', ip: '192.168.50.20' });
					uci.add('firewall', 'rule', 'user_rule');
					Object.assign(uci.data.firewall.user_rule, { src: 'wan', proto: 'tcp', dest_port: '22', target: 'REJECT' });
					const reserved = structuredClone(uci.get('dhcp', 'reserved_host'));
					const rule = structuredClone(uci.get('firewall', 'user_rule'));
					const optical = structuredClone(uci.data.pon);
					for (const selected of [ from, to, to ]) {
						const plan = config.validate(uci, board, devices, options(selected, board, ipv6));
						config.configure(uci, board, plan);
						assert.equal(config.current(uci, board).mode, selected.mode, `${from.id} -> ${selected.id}`);
					}
					assert.deepEqual(uci.get('dhcp', 'reserved_host'), reserved);
					assert.deepEqual(uci.get('firewall', 'user_rule'), rule);
					assert.equal(uci.get('pon', 'main', 'loid'), optical.main.loid);
					if (!board.hasPon) assert.deepEqual(uci.data.pon, optical);
					assert.equal(uci.sections('firewall', 'zone').filter(section => section.name === 'lan').length, 1);
					assert.ok(uci.sections('firewall', 'forwarding').length <= 1);
					if (to.mode === 'router') {
						assert.equal(uci.get('network', 'wan', 'device'), board.dedicatedWan || 'lan1');
						assert.equal(uci.get('dhcp', 'lan', 'ignore'), '0');
					} else if (to.mode === 'relay') {
						for (const key of [ 'dhcpv4', 'dhcpv6', 'ra', 'ndp' ])
							assert.equal(uci.get('dhcp', 'lan', key), 'disabled');
					}
				}
			}
		});
	}
}
