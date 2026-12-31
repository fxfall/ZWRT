// SPDX-License-Identifier: GPL-2.0-only
// node tests/d13_status_test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../htdocs/luci-static/resources/view/zte-pon/status.js'), 'utf8');
const E = (tag, attrs, children) => [children].flat(Infinity).join('|');
const api = {
	flagOn: v => v === true || v === 1 || v === '1' || v === 'true',
	pill: (tone, text) => text,
	fmtNum: String,
	fmtBytes: bytes => bytes + 'B'
};
String.prototype.format = function(...args) {
	return this.replace(/%[sd]/g, () => args.shift());
};
const status = new Function('view', 'rpc', '_', 'E', 'api', source)(
	{ extend: o => o }, { declare: () => () => {} }, s => s, E, api);

// Registered and carrying traffic, but GET_L2BR only reports the primary bridge.
const service = { bridge: 'br-pon-47', pon_dev: 'pon.47', vid: 47, mode: 'tagged',
	lan_vid: 47, lan_ifnames: ['lan1.47'] };
const primary = { bridge: 'br-lan', pon_ifname: 'pon', gem_id: 0, usch_qid: 0,
	fdb_hw_active: 2, fdb_learned: 3, rx_mon_slot: -1, tx_mon_slot: -1 };
const report = { supported: true, ppu_armed: true, slots: [primary], fdb_hw_programmed: 2,
	fdb_cache_used: 3, pon_sta_rx_pkts: 987654, pon_sta_tx_pkts: 123456 };
function render(l2br, bridge = service) {
	status.bindContext = { managed_bridges: [bridge] };
	return status.buildL2BridgeCard({
		driver: { mode: 'xgpon', onu_state_num: 5 }, sysfs: { service_ready: '1' }, l2br
	});
}
const card = render(report);
assert.match(card, /br-pon-47\|pon\.47\|lan1\.47 \(Trunk\)\|VID 47 → 47\|No matching bridge slot\|-\|-\|Unbind/);
assert.match(card, /br-lan\|pon\|-\|-\|-\|2 \/ 3\|-\|External/);
assert.match(card, /PPU firmware loaded\|HW FDB: 2 \/ 3/);
assert.doesNotMatch(card, /Pending O5|987654|123456|0 \/ Q0|Zero-CPU/);
const untagged = render(report, { ...service, mode: 'untagged', lan_ifnames: ['lan1'] });
assert.match(untagged, /lan1 \(Untagged\)\|Untagged → 47\|No matching bridge slot/);
for (const missing of [null, {}, { ppu_armed: true }, { ...report, supported: false }]) {
	const unknown = render(missing);
	assert.match(unknown, /VID 47 → 47\|Unreported\|-\|-/);
	assert.doesNotMatch(unknown, /PPU firmware loaded|HW FDB:|No matching bridge slot/);
}
assert.match(render({ ...report, ppu_armed: false, slots: [] }), /Standby/);

const slot = { ...primary, bridge: service.bridge, pon_ifname: service.pon_dev };
const detail = overrides => render({ ...report, slots: [{ ...slot, ...overrides }] });
assert.match(detail({}), /VID 47 → 47\|-\|2 \/ 3\|-/);
const counters = { gem_id: 1080, usch_qid: 8, rx_mon_slot: 0, tx_mon_slot: 1,
	drsmt_rx_pkts: 50, drsmt_rx_bytes: 4000, ugem_tx_pkts: 75, ugem_tx_bytes: 6000 };
assert.match(detail(counters), /1080 \/ Q8\|2 \/ 3\|50 \(4000B\) \/ 75 \(6000B\)/);
assert.match(detail({ ...counters, tx_mon_slot: -1 }), /50 \(4000B\) \/ -\|/);
assert.match(detail({ ...counters, rx_mon_slot: null }), /\|- \/ 75 \(6000B\)/);
console.log('PASS D-13 bridge matching, unavailable reports, FDB and per-direction GEM counters');
