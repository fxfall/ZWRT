// SPDX-License-Identifier: GPL-2.0-only
// node tests/hybrid_vlan_test.js
'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const page = read('htdocs/luci-static/resources/view/zte-iptv/main.js');
let mode, rows, ports;
vm.runInNewContext('(function(){\n' + page + '\n})()', {
	view: { extend: o => o }, rpc: { declare: () => () => {} }, _: s => s,
	form: { Value: { extend(o) { if (o.getCurrentMode) ports = o; return o; } } },
	L: { toArray: v => v },
	uci: {
		get: () => mode,
		sections(pkg, type) {
			assert.equal(pkg, 'network');
			return rows.filter(s => s['.type'] === type);
		}
	}
});

// Keep the real entry points and checks. Stop ahead of the first bridge
// operation in each path and replace configuration and service access.
let ctl = read('root/usr/sbin/zte-iptv-ctl');
function stopBefore(fn, line) {
	const start = ctl.indexOf('\n' + fn + '() {');
	const end = ctl.indexOf('\n}\n\n', start);
	const cut = ctl.indexOf('\n\t' + line, start);
	assert(start > 0 && cut > start && end > cut);
	ctl = ctl.slice(0, cut) + '\n\treturn 0' + ctl.slice(end);
}
stopBefore('apply_config', 'br_sec="$(find_br_lan_section');
stopBefore('hybrid_runtime_apply', 'old_links="$(uci -q get zte_iptv.main._hybrid_links');
const entry = '\ncmd="${1:-status}"';
assert(ctl.includes(entry));
ctl = ctl.replaceAll('/etc/config/zte_iptv', './root/usr/sbin/zte-iptv-ctl')
	.replaceAll('/sys/class/net/br-lan/bridge', '.')
	.replace(entry, `
acquire_lock() { :; }
logger() { :; }
resolve_wan_dev() { echo pon; }
reload_companion_daemons() { :; }
find_br_lan_section() { echo brlan; }
get_full_lan_pool() { echo lan2; }
nft() { :; }
ip() { case "$*" in "link set dev br-lan type bridge vlan_filtering "*) echo filtering ;; esac; }
bridge() { case "$*" in "vlan del dev lan2 vid 99") echo ports ;; esac; }
hybrid_msd_live_iface_cleanup() { echo live; }
teardown_and_restore() { hybrid_cleanup_runtime; echo restored; }
uci() {
	case "$*" in
		"-q get zte_iptv.main") echo iptv ;;
		"-q get zte_iptv.main.enabled") echo 1 ;;
		"-q get zte_iptv.main.mode") echo "$MODE" ;;
		"-q get zte_iptv.main.vlan_id") echo 99 ;;
		"-q get zte_iptv.main._hybrid_links") echo pon.99 ;;
		"-q delete zte_iptv.main._hybrid_links") echo released ;;
		"-q show network") [ "$BROKEN" = 0 ] && printf '%s\\n' "$NETWORK" ;;
		"set zte_iptv.main.enabled=0") : ;;
		*) return 1 ;;
	esac
}
` + entry);

function invoke(cmd, broken = false) {
	const network = ['network.lan=interface'];
	for (const s of rows) {
		const id = 'network.' + s['.name'];
		network.push(id + '=' + s['.type'], id + ".device='" + s.device + "'");
		if (s.vlan) network.push(id + ".vlan='" + s.vlan + "'");
	}
	const r = spawnSync('/bin/sh', ['-s', '--', cmd], {
		input: ctl, encoding: 'utf8', cwd: root, timeout: 5000,
		env: { PATH: process.env.PATH, MODE: mode, NETWORK: network.join('\n'), BROKEN: broken ? '1' : '0' }
	});
	assert.ifError(r.error);
	const value = JSON.parse(r.stdout);
	assert.equal(r.status, value.ok ? 0 : 1, r.stderr);
	return value;
}

const vlan = (id, device = 'br-lan', type = 'bridge-vlan') =>
	({ '.name': id, '.type': type, device });
const validate = port => ports.validate('main', [port]);
mode = 'ipoe_bridge_hybrid';
for (const prefix of ['zmesh_bv_', 'zmesh_pvbv_', 'zmesh_vapbv_']) {
	rows = [{ ...vlan(prefix + '20'), vlan: '20' }];
	for (const p of ['lan2', 'fttr0'])
		assert.match(validate(p), new RegExp('ZMesh.*br-lan.*' + prefix + '20'));
	for (const cmd of ['apply', 'boot', 'hybrid-sync'])
		assert.match(invoke(cmd).error, new RegExp('ZMesh.*' + prefix + '20.*br-lan'));
	// The AC owns another VID. Remove the IPTV-only VLAN but leave filtering on.
	assert.deepEqual(invoke('disable').restored_ports, ['live', 'ports', 'released', 'restored']);
	// A stale A+B configuration on a now shared VID must still be removable.
	rows.push({ ...vlan(prefix + '99'), vlan: '99' });
	assert.deepEqual(invoke('disable').restored_ports, ['released', 'restored']);
}
for (mode of ['ipoe_wan_only', 'ipoe_route', 'ipoe_bridge']) {
	assert.equal(validate('lan2'), true);
	assert.equal(invoke('apply').ok, true);
	assert.equal(invoke('hybrid-sync').ok, true);
}
mode = 'ipoe_bridge_hybrid';
rows = [vlan('zmesh_bv_1', 'br-other'), vlan('zmesh_pvbv_1', 'br-lan.20'),
	vlan('zmesh_vapbv_20', 'br-lan', 'interface'), vlan('unrelated')];
assert.equal(validate('fttr0'), true);
assert.equal(invoke('apply').ok, true);
assert.equal(invoke('hybrid-sync').ok, true);
assert.deepEqual(invoke('disable').restored_ports, ['live', 'ports', 'filtering', 'released', 'restored']);
assert.deepEqual(invoke('disable', true).restored_ports, ['released', 'restored']);
assert.equal(invoke('apply', true).ok, false);
assert.equal(invoke('hybrid-sync', true).ok, false);
console.log('PASS A+B bridge ownership on save, apply, boot, hotplug and disable');
