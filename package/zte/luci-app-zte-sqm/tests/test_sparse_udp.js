// SPDX-License-Identifier: GPL-2.0-only
// Run with node package/zte/luci-app-zte-sqm/tests/test_sparse_udp.js
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Run the actual option definition without booting LuCI or contacting a router.
const file = path.join(__dirname, '../htdocs/luci-static/resources/view/network/zte-sqm.js');
const source = fs.readFileSync(file, 'utf8');
const start = source.indexOf('var sparseSupported = ');
const end = source.indexOf("o = s.taboption('advanced', form.ListValue, 'trust_dscp'", start);
assert.ok(start >= 0 && end > start, 'Missing sparse UDP option block');
const setup = new vm.Script('var o;\n' + source.slice(start, end) + '\no;', { filename: file });

async function check(saved, expected) {
	const box = {}, help = {}, writes = [];
	const field = { querySelector: s => s === 'input[type="checkbox"]' ? box : help };
	const self = {
		lastStatus: {},
		isReadOnly() { return this.readonly; },
		mapWrap: { querySelector: s => s === '[data-name="sparse_udp"]' ? field : null }
	};
	const flag = {
		map: {},
		getUIElement: () => box,
		cfgvalue: () => initial,
		formvalue: () => box.checked ? '1' : '0',
		// Flag.parse calls UCI write/remove even for disabled widgets.
		parse() { writes.push(this.formvalue()); }
	};
	const s = { taboption(tab, type, key) { assert.equal(key, 'sparse_udp'); return flag; } };
	const uci = { get: () => saved };
	const option = setup.runInNewContext({ self, s, uci, form: { Flag: flag }, _: t => t });
	const initial = await option.load('wan');
	assert.equal(initial, expected);
	box.checked = initial === '1';
	assert.equal(box.disabled, true);
	const unavailable = help.textContent;

	// The initial status request failed. A later poll can unlock the existing form.
	self.lastStatus = { config: { sparse_udp_supported: true } };
	option.syncSupport();
	assert.equal(box.disabled, false);
	assert.notEqual(help.textContent, unavailable);
	await option.parse('wan');
	assert.deepEqual(writes, []);

	// Preserve an edit through a legacy response, missing support and both ACLs.
	box.checked = !box.checked;
	for (const [support, viewRO, mapRO] of [
		[false, false, false], [undefined, false, false],
		[true, true, false], [true, false, true]
	]) {
		self.lastStatus = { config: { sparse_udp_supported: support } };
		self.readonly = viewRO;
		flag.map.readonly = mapRO;
		await option.parse('wan'); // A save may precede the next UI refresh.
		option.syncSupport();
		assert.equal(box.disabled, true);
		assert.equal(box.checked, expected === '0');
		await option.parse('wan');
		assert.deepEqual(writes, []);
	}
	flag.map.readonly = false;
	option.syncSupport();
	assert.equal(box.disabled, false);
	await option.parse('wan');
	assert.deepEqual(writes, [expected === '1' ? '0' : '1']);
}

Promise.all([
	...[undefined, '0', 'off'].map(value => check(value, '0')),
	...['1', 'on', 'TRUE', 'yes', 'enabled'].map(value => check(value, '1'))
]).then(() => console.log('SQM sparse UDP LuCI checks passed'))
	.catch(err => { console.error(err); process.exitCode = 1; });
