'use strict';
/*
 * Host harness for the slave web address in luci.zte_fttr.
 * Run by tests/test_fttr_web.sh (stub with fixture paths, fake bus_call and
 * the helpers exported in global.__t).
 *
 *   ucode tests/test_fttr_web.uc <stub luci.zte_fttr> <fixture dir> <writable config dir>
 */
import { cursor } from 'uci';
import { readfile } from 'fs';

const dir = ARGV[1];
const fttr = json(readfile(`${dir}/fttr_status.json`));
if (!ARGV[2])
	die('Run test_fttr_web.sh with a private copy of the UCI fixture');
global.__confdir = ARGV[2];
global.__fake_bus = function(obj, method) {
	return (obj == 'zte.fttr' && method == 'status') ? fttr : null;
};
global.system = function() { return 0; };

loadfile(ARGV[0])();
const t = global.__t;
let fails = 0;
function check(name, got, want) {
	if (got == want)
		print(`ok   ${name}\n`);
	else {
		print(`FAIL ${name}: got ${got} want ${want}\n`);
		fails++;
	}
}

check('la_add', t.mac_la_add('00:00:5e:00:53:10', 8), '02:00:5e:00:53:18');
check('la_add carry', t.mac_la_add('00:00:5e:ff:ff:fc', 8), '02:00:5e:00:00:04');

const uci = cursor(global.__confdir, global.__confdir + '/../saved');
uci.load('zte_fttr');
let mgmt = t.mgmt_config(uci);
let so = t.slaves_of(uci, mgmt, fttr.onus);
const s = {};
for (let x in so.slaves)
	s[x.sn] = x;

check('arp-only lan', s.TSTA00000001?.lan_address, '192.0.2.47');
check('arp-only web', s.TSTA00000001?.web?.ip, '192.0.2.47');
check('arp-only path', s.TSTA00000001?.web?.path, '/cgi-bin/luci/');
check('arp-only mgmt kept', s.TSTA00000001?.mgmt_state, 'provisioned');
check('duid lan', s.TSTA00000002?.lan_address, '192.0.2.66');
check('duid source', s.TSTA00000002?.web?.source, 'lan-duid');
check('duid mgmt address', s.TSTA00000002?.address, '198.51.100.20');
check('mgmt web', s.TSTA00000003?.web?.ip, '198.51.100.30');
check('mgmt source', s.TSTA00000003?.web?.source, 'mgmt');
check('stock web', s.TSTB00000004?.web?.ip, '192.0.2.34');
check('stock path', s.TSTB00000004?.web?.path, '/');
check('hostile web', s.TSTA00000005?.web?.ip, '');
check('no-fdb web', s.TSTA00000006?.web?.ip, '192.0.2.78');

/* LAN access to the management VLAN off: no management link */
mgmt = { ...mgmt, lan_access: false };
so = t.slaves_of(uci, mgmt, fttr.onus);
for (let x in so.slaves)
	if (x.sn == 'TSTA00000003')
		check('mgmt unreachable', x.web.ip, '');

/* get_dashboard: every live ONU row carries web */
fttr.onus[0].onu_tx_dbm = 2;
fttr.onus[1].onu_rx_dbm = 0;
fttr.onus[2].onu_rx_dbm = -40;
fttr.onus[3].onu_rx_dbm = ' ';
fttr.onus[4].onu_rx_dbm = false;
fttr.onus[5].onu_rx_dbm = '-19.5';
const d = t.methods.get_dashboard.call({ args: {} });
const o = {};
for (let x in d.onus)
	o[x.sn] = x;
check('unsampled RX', o.TSTA00000001.onu_rx_dbm === null, true);
check('independent TX', o.TSTA00000001.onu_tx_dbm, 2);
check('unsampled OLT', o.TSTA00000001.olt_rx_dbm === null, true);
check('measured zero RX', o.TSTA00000002.onu_rx_dbm === 0, true);
check('unsampled TX', o.TSTA00000002.onu_tx_dbm === null, true);
check('empty RX', o.TSTB00000004.onu_rx_dbm === null, true);
check('boolean RX', o.TSTA00000005.onu_rx_dbm === null, true);
check('legacy numeric RX', o.TSTA00000006.onu_rx_dbm, -19.5);
check('dash arp-only', o.TSTA00000001?.web?.ip, '192.0.2.47');
check('dash stock', o.TSTB00000004?.web?.ip, '192.0.2.34');
check('dash stock path', o.TSTB00000004?.web?.path, '/');
check('dash mgmt', o.TSTA00000003?.web?.ip, '198.51.100.30');

/* Why a slave is offline: only what zte-fttrd can report */
check('dash offline reason', o.TSTA00000007?.offline_reason, 'no_signal');
check('dash unknown reason', o.TSTA00000008?.offline_reason, '');
check('dash online reason', o.TSTA00000001?.offline_reason, '');

/* Upstream path: what zte-fttrd reports; a config without the option is on */
check('up config default', d.config.hw_upstream, true);
check('up active', d.olt.hw_upstream_active, false);
check('up error', d.olt.hw_upstream_error, 'held');

/* get_mgmt_leases still lists the management leases */
const ml = t.methods.get_mgmt_leases.call({ args: {} });
check('mgmt leases', join(',', map(ml.leases, (l) => l.ip)), '198.51.100.20,198.51.100.30');
check('mgmt slaves', length(ml.slaves), 8);

/* set_global: either start-only option restarts an enabled service.
 * Write only the private copy of the fixture supplied by the harness. */
function set_sym(opts) {
	const r = t.methods.set_global.call({ args: { payload: { enabled: true, ...opts } } });
	if (!r.ok)
		die('set_global failed');
	return r.restarted;
}

check('symmetric GPON defaults off', d.config.gpon_sym, false);
check('invalid GPON switch rejected',
      t.methods.set_global.call({ args: { payload: { enabled: true, gpon_sym: '0' } } }).ok, false);
check('invalid GPON switch leaves service unchanged', t.methods.get_dashboard.call({ args: {} }).config.gpon_sym, false);
/* Only the literal '1' enables the experimental receiver. */
for (let value in [ '0', '2', '-1', '01', '1x', ' 1', 'auto', [ '1' ] ]) {
	uci.set('zte_fttr', 'global', 'gpon_sym', value);
	uci.commit('zte_fttr');
	check('ignore GPON switch ' + sprintf('%J', value),
	      t.methods.get_dashboard.call({ args: {} }).config.gpon_sym, false);
	check('no restart when normalizing ' + sprintf('%J', value), set_sym({ gpon_sym: false }), false);
}
fttr.hw_ready = true;
fttr.gpon_sym = 'unsupported';
check('native receiver reports unsupported', t.methods.get_dashboard.call({ args: {} }).olt.gpon_sym, 'unsupported');
check('native receiver switch rejected',
      t.methods.set_global.call({ args: { payload: { enabled: true, gpon_sym: true } } }).ok, false);
check('native receiver saves other settings', set_sym({}), false);
check('native receiver still off', t.methods.get_dashboard.call({ args: {} }).config.gpon_sym, false);
fttr.gpon_sym = 'off';
check('enable symmetric GPON', set_sym({ gpon_sym: true }), true);
check('keep symmetric GPON on', set_sym({ gpon_sym: true }), false);
check('older client omits option', set_sym({}), false);
check('option still on', t.methods.get_dashboard.call({ args: {} }).config.gpon_sym, true);
check('disable symmetric GPON', set_sym({ gpon_sym: false }), true);
check('DBA change still restarts', set_sym({ dba_mode: 'hw' }), true);
check('service disabled', set_sym({ enabled: false, gpon_sym: true }), false);

print(fails ? `FAILED ${fails}\n` : 'ALL OK\n');
exit(fails ? 1 : 0);
