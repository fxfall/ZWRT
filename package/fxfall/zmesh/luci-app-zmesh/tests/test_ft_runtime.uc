// SPDX-License-Identifier: GPL-2.0-only
'use strict';
import { writefile } from 'fs';

const dir = ARGV[1];
let radios = {}, bss = {}, fails = 0;
global.__roam = { ok: false };
global.__bus = {
	list: () => [],
	error: () => null,
	call: function(obj, method, args) {
		if (obj == 'network.wireless' && method == 'status')
			return radios;
		if (obj == 'hostapd' && method == 'bss_info')
			return bss[args.iface];
		if (method == 'get_status' && index(obj, 'hostapd.') == 0)
			return { status: bss[substr(obj, 8)]?.status || 'ENABLED' };
		return null;
	}
};
const methods = loadfile(ARGV[0])()['luci.zmesh'];

function config(policy, enabled, adopted, role) {
	writefile(dir + '/etc/zmesh', "config zmesh 'global'\n\toption role '" + (role || 'controller') + "'\n" +
		"\toption enabled '" + enabled + "'\n\toption fttr_slave '" + adopted + "'\n" +
		"\toption roam_11r '" + policy + "'\n");
}

function ap(n, section) {
	const vi = { ifname: 'phy' + n + '-ap0', section: section || 'default_radio' + n,
		config: { mode: 'ap', network: [ 'lan' ] } };
	radios['radio' + n] = { up: true, interfaces: [ vi ] };
	return vi;
}

function check(label, effective, reason, policy, stats) {
	const result = methods.get_roam_status.call({});
	const dashboard = methods.get_dashboard.call({}).roam_engine;
	const want = [ effective, reason, policy ];
	for (let row in [ result, dashboard ]) {
		const got = [ row.effective_11r, row.ft_block_reason, row.roam_11r_mode ];
		if (sprintf('%J', got) != sprintf('%J', want) || index(sprintf('%J', row), 'PRIVATE') >= 0 ||
		    (stats && (row.ft_transitions != 7 || row.mdid != null))) {
			warn(sprintf('FAIL %s: %J, expected %J\n', label, got, want));
			fails++;
		}
	}
}

config('auto', 0, 1);
check('adopted, no live data', null, 'unavailable', 'auto');
config('0', 0, 1);
check('disabled policy alone is not a sample', null, 'unavailable', '0');
config('1', 0, 1);
check('forced policy alone is not a sample', null, 'unavailable', '1');

const a = ap(0), b = ap(1);
const off = { wpa_key_mgmt: 'SAE WPA-PSK WPA-PSK-SHA256', ssid: 'PRIVATE' };
const on = { wpa_key_mgmt: 'SAE FT-SAE WPA-PSK FT-PSK' };
bss[a.ifname] = off;
bss[b.ifname] = off;
check('both disabled despite forced policy', false, 'local_bss', '1');
config('auto', 1, 1);
writefile(dir + '/ft_runtime.json', '{"effective_11r":true}');
global.__roam = { ok: true, result: { effective_11r: true, roam_11r_mode: '1' } };
check('adopted, ignore previous controller', false, 'local_bss', 'auto');
bss[b.ifname] = on;
check('partially enabled', null, 'mixed', 'auto');
bss[a.ifname] = { wpa_key_mgmt: 'FT-PSK WPA-PSK' };
check('enabled on both', true, 'local_bss', 'auto');
bss[b.ifname] = null;
check('missing one active AP', null, 'unavailable', 'auto');
bss[b.ifname] = { ...on, status: 'DFS' };
check('CAC pending', null, 'unavailable', 'auto');
radios.radio1.pending = true;
check('netifd reload pending', null, 'unavailable', 'auto');
delete radios.radio1;
config('0', 0, 1);
check('single band despite disabled policy', true, 'local_bss', '0');
a.config.network = 'lan';
bss[a.ifname] = { wpa_key_mgmt: 'SAE FT-SAE-EXT-KEY' };
check('single FT-SAE radio', true, 'local_bss', '0');
const extra = { ifname: 'phy0-ap1', section: 'other', config: { mode: 'ap', network: 'lan' } };
bss[extra.ifname] = off;
radios.radio0.interfaces = [ extra, a ];
check('prefer default over a second LAN AP', true, 'local_bss', '0');
extra.section = 'zmesh_ap_radio0';
radios.radio0.interfaces = [ a, extra ];
check('default takes precedence over legacy primary', true, 'local_bss', '0');
a.section = 'custom';
check('legacy primary precedes other LAN APs', false, 'local_bss', '0');
extra.config.disabled = '1';
check('skip disabled legacy primary', true, 'local_bss', '0');
extra.config.disabled = '0';
extra.config.isolate = true;
check('skip isolated legacy primary', true, 'local_bss', '0');
extra.config.isolate = false;
radios.radio0.interfaces = [ extra ];
check('legacy primary without another LAN AP', false, 'local_bss', '0');
for (let section in [ 'zmesh_ap_radio1', 'zmesh_ac_0_radio0', 'zmesh_iot_radio0', 'zmesh_bss_1_radio0' ]) {
	extra.section = section;
	check('ignore non-primary ' + section, null, 'unavailable', '0');
}
extra.section = 'other';
radios.radio0.interfaces = [ extra, a ];
check('otherwise first eligible AP', false, 'local_bss', '0');
extra.config.isolate = true;
check('ignore isolated AP', true, 'local_bss', '0');
for (let flag in [ true, '1', 1, 'true' ]) {
	a.config.disabled = flag;
	check('no eligible primary AP', null, 'unavailable', '0');
}
a.config.disabled = a.config.isolate = radios.radio0.disabled = '0';
check('string zero keeps AP enabled', true, 'local_bss', '0');
global.__roam = { ok: true, result: { effective_11r: false, ft_block_reason: 'none',
	roam_11r_mode: '1', mdid: '1234', ft_transitions: 7 } };
for (let role in [ 'agent', 'slave' ]) {
	config('auto', 1, 0, role);
	check('agent statistics without controller FT defaults', true, 'local_bss', 'auto', true);
}
config('0', 0, 1);
const guest = ap(2, 'zmesh_guest_radio0'), ac = ap(3, 'zmesh_ac_1_radio0');
bss[guest.ifname] = bss[ac.ifname] = off;
check('ignore guest and AC networks', true, 'local_bss', '0');
bss[a.ifname] = { wpa: '0' };
check('open AP', false, 'local_bss', '0');

config('auto', 1, 0);
global.__roam = { ok: true, result: { effective_11r: false, ft_block_reason: 'boot_grace_hetero', roam_11r_mode: 'auto' } };
check('controller live before file', false, 'boot_grace_hetero', 'auto');
global.__roam = { ok: false };
writefile(dir + '/ft_runtime.json', '{"effective_11r":false,"ft_block_reason":"hetero_proto:zte_oem"}');
check('controller runtime before policy', false, 'hetero_proto:zte_oem', 'auto');
writefile(dir + '/ft_runtime.json', '{"effective_11r":"0"}');
check('invalid controller snapshot', false, 'local_bss', 'auto');
radios = {};
check('no controller or local AP data', null, 'unavailable', 'auto');
if (fails)
	die('FT status regression\n');
print('PASS: FT runtime and policy (dashboard + roaming RPC)\n');
