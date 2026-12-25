// SPDX-License-Identifier: GPL-2.0-only
// Called under zte-iptv-ctl's lock. Validate the entire plan before writing UCI.
'use strict';

import { cursor } from 'uci';
import { access, readfile } from 'fs';

const c = cursor();
const reserved = split(ARGV[0] || '', ' ');
const plan = { network: {}, firewall: {} };
const owned = { network: {}, firewall: {} };
const used = {};
const tags = {};
const bridged = {};
const tables = {};
const ports = {};
const networks = [];
const receivers = {};
const zone = 'msd_extra';

// Preserve a readable CLI error and pass the untranslated format to LuCI.
function fail(message, argument) {
	const result = { ok: false, error: message };
	if (argument != null) {
		result.msgid = message;
		result.argument = argument;
		result.error = sprintf(message, argument);
	}
	print(result);
	exit(1);
}

function some(items, check_item) {
	for (let item in items)
		if (check_item(item))
			return true;
	return false;
}

function list(v) {
	return type(v) == 'array' ? v : split(v || '', /\s+/);
}

function check(v, pattern, message) {
	if (type(v) != 'string' || !match(v, pattern))
		fail(message);
	return v;
}

for (let pkg in [ 'network', 'firewall', 'zte_msd' ])
	if (!c.load(pkg))
		fail('Unable to load %s.', pkg);

const pending = c.changes();
c.foreach('network', null, (s) => {
	let id = s['.name'];
	if (s.msd_owner == 'zte_msd' && match(id, /^msdx_[0-9]+(_dev)?$/)) {
		owned.network[id] = s;
		return;
	}
	if (s.ip4table)
		tables[s.ip4table] = true;
	if (s.table)
		tables[s.table] = true;
	if (s['.type'] == 'interface') {
		for (let dev in list(s.device || s.ifname))
			used[dev] = true;
	}
	if (s['.type'] == 'device') {
		if (s.type == '8021q')
			tags[s.ifname + '.' + int(s.vid)] = true;
		if (s.type)
			used[s.name] = true;
	}
	for (let port in list(s.ports))
		bridged[split(port, ':')[0]] = true;
});

c.foreach('firewall', null, (s) => {
	let id = s['.name'];
	// fw4 ignores the "type" metadata field on UCI zones and rules.
	if (s.type == 'zte_msd' && match(id, /^msdx_(zone|igmp|udp|dhcp)$/))
		owned.firewall[id] = s;
});

function add_line(s) {
	if (s.enabled != '1' || !s.access || s.access == 'existing')
		return;
	const port = check(s.port, /^[1-9][0-9]{3,4}$/, 'Invalid HTTP port.');
	if (+port < 1024 || +port > 65535 || ports[port])
		fail('Port %s is already in use or out of range.', port);
	ports[port] = true;

	const id = 'msdx_' + port;
	const parent = check(s.parent, /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,14}$/, 'Invalid parent interface.');
	const path = '/sys/class/net/' + parent;
	if (bridged[parent] || trim(readfile(path + '/type') || '') != '1' || access(path + '/master') ||
	    access(path + '/bridge') || access(path + '/wireless') ||
	    match(parent, /^(br-|wlan|ppp|tun|tap|wg|ifb)/))
		fail('Ethernet device %s is unavailable or part of a bridge.', parent);

	let dev = parent;
	if (s.access == 'vlan') {
		const vid = check(s.vid, /^[1-9][0-9]{0,3}$/, 'Invalid VLAN ID.');
		if (+vid > 4094 || index(reserved, vid) >= 0)
			fail('VLAN ID %s is out of range or reserved by the hardware.', vid);
		dev += '.' + vid;
		if (length(dev) > 15 || tags[dev] || (access('/sys/class/net/' + dev) &&
		    !some(values(owned.network), (d) => d.name == dev)))
			fail('VLAN %s is already in use or its device name is too long.', dev);
		const pcp = check(s.pcp ?? '0', /^[0-7]$/, 'Invalid VLAN priority.');
		plan.network[id + '_dev'] = {
			'.type': 'device', msd_owner: 'zte_msd', name: dev, type: '8021q',
			ifname: parent, vid, ipv6: '0', rpfilter: '0',
			egress_qos_mapping: map([0,1,2,3,4,5,6,7], (i) => i + ':' + pcp)
		};
	}
	else if (s.access != 'physical')
		fail('Unknown access mode for the additional network.');
	if (used[dev] || receivers[dev] || bridged[dev] || access('/sys/class/net/' + dev + '/master'))
		fail('Another interface or bridge already uses device %s.', dev);
	receivers[dev] = true;

	const proto = check(s.proto ?? 'dhcp', /^(dhcp|static|none)$/, 'Invalid address assignment protocol.');
	// Keep even DHCP classless routes outside the main routing table.
	const table = '' + (100000 + int(port));
	if (tables[table])
		fail('Routing table %s is already in use.', table);
	const net = {
		'.type': 'interface', msd_owner: 'zte_msd', device: dev, proto,
		defaultroute: '0', peerdns: '0', ipv6: '0', delegate: '0',
		ip4table: table
	};
	if (proto == 'static') {
		const parts = split(s.address || '', '/');
		if (length(parts) != 2 || length(iptoarr(parts[0])) != 4 ||
		    !match(parts[1], /^([1-9]|[12][0-9]|3[0-2])$/))
			fail('Enter an IPv4 address with a prefix length.');
		net.ipaddr = s.address;
	}
	plan.network[id] = net;
	push(networks, id);
}

if (c.get('zte_msd', 'main', 'enabled') == '1') {
	ports[int(c.get('zte_msd', 'main', 'port') || '4022')] = true;
	c.foreach('zte_msd', 'extra', (s) => {
		if (s.enabled == '1' && (!s.access || s.access == 'existing'))
			ports[s.port] = true;
	});
	c.foreach('zte_msd', 'extra', add_line);
}

if (length(networks)) {
	c.foreach('firewall', 'zone', (s) => {
		if (owned.firewall[s['.name']])
			return;
		if (s.name == zone || some(list(s.network), (n) => index(networks, n) >= 0) ||
		    some(list(s.device), (dev) => receivers[dev]))
			fail('The firewall zone or interface is already in use.');
	});
	plan.firewall.msdx_zone = {
		'.type': 'zone', type: 'zte_msd', name: zone, network: networks,
		input: 'DROP', output: 'ACCEPT', forward: 'DROP'
	};
	for (let name, options in {
		igmp: { proto: 'igmp' },
		udp: { proto: 'udp', dest_ip: '224.0.0.0/4' },
		dhcp: { proto: 'udp', src_port: '67', dest_port: '68' }
	})
		plan.firewall['msdx_' + name] = {
			'.type': 'rule', type: 'zte_msd', name: 'MSD-' + name,
			src: zone, family: 'ipv4', target: 'ACCEPT', ...options
		};
}

function same(old, next) {
	if (!old)
		return false;
	for (let k in old)
		if (substr(k, 0, 1) != '.' && !exists(next, k))
			return false;
	for (let k, v in next)
		if (sprintf('%J', old[k]) != sprintf('%J', v))
			return false;
	return true;
}

let dirty = [];
for (let pkg, sections in plan) {
	let changed = false;
	for (let id, old in owned[pkg]) {
		if (sections[id] && same(old, sections[id]))
			continue;
		if (pkg == 'network' && old['.type'] == 'device' && (used[old.name] || bridged[old.name]))
			fail('Another network still uses %s.', old.name);
		if (!c.delete(pkg, id))
			fail('Unable to remove %s.', id);
		changed = true;
	}
	for (let id, section in sections) {
		if (same(owned[pkg][id], section))
			continue;
		if (c.get(pkg, id))
			fail('Configuration section %s already exists.', id);
		if (!c.set(pkg, id, section['.type']))
			fail('Unable to create %s.', id);
		for (let k, v in section)
			if (k != '.type' && !c.set(pkg, id, k, v))
				fail('Unable to configure %s.', id + '.' + k);
		changed = true;
	}
	if (changed)
		push(dirty, pkg);
}

for (let pkg in dirty)
	if (length(pending[pkg]))
		fail('Apply or revert pending changes to %s first.', pkg);
for (let pkg in dirty)
	if (!c.commit(pkg))
		fail('Unable to commit changes to %s.', pkg);
if (length(dirty))
	print('reload');
