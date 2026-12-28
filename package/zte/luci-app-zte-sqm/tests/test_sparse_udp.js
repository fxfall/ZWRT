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
const auditFile = path.join(__dirname, '../htdocs/luci-static/resources/zte-sqm/audit.js');
const audit = new vm.Script('(function() {\n' + fs.readFileSync(auditFile, 'utf8') +
	'\n})().methods', { filename: auditFile });

async function check(saved, expected) {
	const box = { setValue(v) { this.checked = v === '1'; } }, help = {}, writes = [];
	const field = { querySelector: s => s === 'input[type="checkbox"]' ? box : help };
	const self = {
		lastStatus: {},
		isReadOnly() { return this.readonly; },
		mapWrap: { querySelector: s => s === '[data-name="sparse_udp"]' ? field : null }
	};
	const flag = {
		map: {},
		getUIElement: () => box,
		cfgvalue(sid, value) {
			if (value != null) cached = value;
			return cached;
		},
		formvalue: () => box.checked ? '1' : '0',
		// Flag.parse calls UCI write/remove even for disabled widgets.
		parse() { writes.push(this.formvalue()); }
	};
	const s = { taboption(tab, type, key) { assert.equal(key, 'sparse_udp'); return flag; } };
	const uci = { get: () => saved };
	const option = setup.runInNewContext({ self, s, uci, form: { Flag: flag }, _: t => t });
	let cached = await option.load('wan');
	assert.equal(cached, expected);
	box.setValue(cached);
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

	// Rollback replaces both the draft and the comparison value, even for old snapshots.
	const calls = [];
	let confirm;
	const methods = audit.runInNewContext({
		uci, baseclass: { extend: obj => obj }, _: t => t,
		ui: { showModal() {}, hideModal() {}, addTimeLimitedNotification() {}, addNotification() { calls.push('warn'); } },
		fs: { async exec(path, args) { calls.push(args[0]); return { code: 0 }; } },
		E(tag, attrs) {
			if (tag === 'button' && attrs.class.includes('cbi-button-action')) confirm = attrs.click;
			return { style: {} };
		}
	});
	uci.unload = config => calls.push(config);
	self.withSession = args => args;
	self.fetchPanelData = () => calls.push('status');
	self.wanSection = { map: { async render() {
		if (saved === null) throw new Error('UCI reload failed');
		box.setValue(option.cfgvalue('wan', await option.load('wan')));
		calls.push('render');
	} } };
	writes.length = 0;
	for (const [value, enabled] of [['on', true], [undefined, false], ['1', true], ['0', false]]) {
		saved = value;
		box.checked = !enabled;
		methods.confirmRollback.call(self, { id: 1, snapshot: true });
		await confirm();
		assert.deepEqual(calls.splice(0), ['history-rollback', 'sqm-npu', 'render', 'status']);
		assert.equal(box.checked, enabled);
		assert.equal(cached, enabled ? '1' : '0');
		await option.parse('wan');
		assert.deepEqual(writes, []);
	}
	saved = null; // A failed reload must not clear a draft.
	box.checked = true;
	methods.confirmRollback.call(self, { id: 2, snapshot: true });
	await confirm();
	assert.deepEqual(calls, ['history-rollback', 'sqm-npu', 'warn', 'status']);
	assert.equal(box.checked, true);
}

Promise.all([
	...[undefined, '0', 'off'].map(value => check(value, '0')),
	...['1', 'on', 'TRUE', 'yes', 'enabled'].map(value => check(value, '1'))
]).then(() => console.log('SQM sparse UDP LuCI checks passed'))
	.catch(err => { console.error(err); process.exitCode = 1; });
