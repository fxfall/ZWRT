// SPDX-License-Identifier: GPL-2.0-only
// Run with node tests/optical_ui_test.js. Render the actual optical budget table.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = name => fs.readFileSync(path.join(__dirname, '../htdocs/luci-static/resources', name), 'utf8');
const E = (tag, attrs, kids) => ({ tag, kids });
const view = { extend: obj => obj };
const api = new Function('baseclass', 'rpc', 'ui', 'E', read('zte-fttr/api.js'))(
	view, { declare: () => () => {} }, {}, E);
const page = new Function('view', 'dom', 'poll', 'api', 'E', read('view/zte-fttr/optical.js'))(
	view, {}, {}, api, E);

function budget(onu, tx = 2) {
	const root = page.renderContent({ supported: true, config: { enabled: true }, olt: { tx_dbm: tx },
		onus: [ { sn: 'TEST00000001', online: true, distance_m: 25, ...onu } ] });
	const text = v => Array.isArray(v) ? v.map(text).join('|') :
		(v && typeof v === 'object') ? text(v.kids) : String(v ?? '');
	return text(root);
}

for (const value of [null, undefined, '', ' ', false, 'bad', NaN, Infinity]) {
	const row = budget({ onu_rx_dbm: value, onu_tx_dbm: 2 });
	assert.ok(row.includes('暂无读数'));
	assert.ok(!row.includes('过载') && !row.includes('2.00 dB|'));
}
assert.ok(!budget({ onu_rx_dbm: -18 }, null).includes('18.00 dB|'));
assert.ok(budget({ onu_rx_dbm: '-18' }).includes('20.00 dB|'));
const zero = budget({ onu_rx_dbm: 0 });
assert.ok(zero.includes('0.00 dBm') && zero.includes('2.00 dB|'));
const devices = new Function('baseclass', 'api', read('zte-fttr/floorplan.js')
	.replace('return baseclass.extend({', 'return baseclass.extend({deviceList, '))(view, api).deviceList;
const floor = o => devices({ onus: [ { sn: 'TEST00000001', online: true, ...o } ] })[1].sub;
assert.ok(floor({ olt_rx_dbm: 0 }).includes('暂无读数'));
assert.ok(floor({ onu_rx_dbm: 0 }).includes('0.00 dBm'));
assert.ok(floor({ onu_rx_dbm: -40 }).includes('无光'));
const stroke = new Function('baseclass', 'rpc', 'ui', 'E', read('zte-fttr/api.js')
	.replace('return baseclass.extend({', 'return baseclass.extend({opticalStroke, '))(
	view, { declare: () => () => {} }, {}, E).opticalStroke;
assert.equal(stroke(0, true, false), 'var(--zfttr-err)');
assert.equal(stroke(null, true, false), 'var(--zfttr-accent)');
console.log('optical_ui_test: all passed');
