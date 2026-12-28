// SPDX-License-Identifier: MIT
// Run with Node.js. Exercise the service view without a browser or a router.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const view = fs.readFileSync(path.join(__dirname,
	'../htdocs/luci-static/resources/view/prism/service.js'), 'utf8');

const sweep = ['npu_offload', 'sec_offload', 'ppu_dport', 'dl_direct', 'sqm_tunnel_qos', 'ktls_tx'];
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(running = false) {
	const buttons = {}, fields = {}, calls = [];
	const state = { changes: {}, fault: '', active: false, calls };
	const values = { enabled: running ? '1' : '0', npu_offload: '1' };
	function E(tag, attrs, label) {
		if (tag === 'button') buttons[label] = attrs.click;
		return { style: {}, classList: { add() {}, remove() {} } };
	}
	async function rpcCall(name) {
		calls.push(name);
		if (name === state.fault) throw new Error('failed ' + name);
	}
	const uci = {
		get: (pkg, section, key) => values[key],
		set: (pkg, section, key, value) => { values[key] = value; },
		unset: (pkg, section, key) => { delete values[key]; },
		load: () => rpcCall('load'), unload() {}, save: () => rpcCall('save'),
		callApply: () => rpcCall('apply'), callConfirm: () => rpcCall('confirm'),
		callSet: async (p, s, options) => { await rpcCall('set'); state.staged = options; }
	};
	const rpc = { declare: spec => async () => {
		assert.equal(spec.reject, true);
		await rpcCall(spec.method);
		return state.changes;
	} };
	const ui = {
		hideModal: () => { state.active = false; },
		showModal: () => { state.active = true; },
		changes: { renderChangeIndicator: c => { state.indicator = c; } },
		addTimeLimitedNotification: () => { state.notified = true; }
	};
	const api = {
		parseKvLine: () => ({}), badge() {}, buildDashboardUrl() {},
		showBusyModal() {}, showResultModal: (title, ok) => { state.ok = ok; },
		status: async () => ({ running }),
		action: async action => { calls.push(action); return action === state.fault ? {} : { ok: true }; }
	};
	class Form {
		constructor(data) { this.json = typeof data === 'object'; if (this.json) state.hw = data.hw; }
		section() { this.children = []; return this; }
		tab() {}
		taboption(tab, type, key) { return this.option(type, key); }
		option(type, key) {
			const widget = { getValue: () => fields[key], setValue: v => { fields[key] = v; } };
			const opt = { option: key, depends() {}, value() {}, cfgvalue() {}, getUIElement: () => widget };
			this.children.push(opt);
			if (!this.json) fields[key] = values[key];
			return opt;
		}
		async save(cb) {
			await rpcCall('validate');
			if (cb) cb();
			if (!this.json) await uci.save();
		}
		async render() {}
	}
	const env = { api, rpc, uci, ui, E, _: s => s, view: { extend: x => x },
		form: { Map: Form, JSONMap: Form }, dom: { content() {} }, poll: { add() {} } };
	const service = new Function(...Object.keys(env), view)(...Object.values(env));
	await service.render({ running });
	state.click = async name => { buttons[name]({ preventDefault() {} }); await tick(); };
	return Object.assign(state, { fields, values });
}

async function main() {
	const change = { prism: [['set', 'config', 'npu_offload', '0']] };
	for (const running of [true, false]) {
		for (let bits = 0; bits < 64; bits++) {
			const t = await fixture(running);
			t.changes = change;
			await t.click('硬件加速与遥测');
			sweep.forEach((key, i) => { t.hw[key] = String(bits >> i & 1); });
			await t.click('保存并应用');
			assert.deepEqual(t.calls, ['validate', 'save', 'changes', 'apply', 'confirm']);
			assert.equal(t.notified, true);
			assert.equal(t.fields.npu_offload, t.hw.npu_offload);
			for (const key of sweep) assert.equal(t.values[key], t.hw[key]);
		}
	}
	for (const fault of ['validate', 'save', 'changes', 'apply', 'confirm']) {
		for (const modal of [true, false]) {
			const t = await fixture();
			t.changes = change;
			t.fault = fault;
			if (modal) await t.click('硬件加速与遥测');
			await t.click(modal ? '保存并应用' : '启动服务');
			assert(t.calls.includes(fault));
			assert(!t.calls.includes('restart'));
			if (modal) assert(t.active && !t.notified);
			else assert.equal(t.ok, false);
			if (fault === 'confirm') assert.deepEqual(t.indicator, change);
		}
	}
	for (const extra of [{ system: [['set', 'system', 'hostname', 'test']] },
		{ prism: [['set', 'config', 'mode', 'global']] }]) {
		const t = await fixture();
		t.changes = { ...change, ...extra };
		await t.click('硬件加速与遥测');
		await t.click('保存并应用');
		assert(!t.calls.includes('apply') && !t.notified);
	}
	const t = await fixture();
	await t.click('启动服务');
	assert(!t.calls.includes('apply') && t.calls.includes('restart'));
	t.calls.length = 0;
	t.changes = { prism: [['set', 'config', 'enabled', '1']] };
	await t.click('启动服务');
	assert(t.calls.includes('confirm') && !t.calls.includes('restart'));
	t.calls.length = 0;
	t.fault = 'validate';
	await t.click('停止服务');
	assert(t.ok && t.calls.includes('stop') && !t.calls.includes('validate'));
	assert.deepEqual(t.staged, { enabled: '0' });
	t.fault = 'stop';
	await t.click('停止服务');
	assert.equal(t.ok, false);
	console.log('Prism LuCI: 128 flag combinations, pending changes, RPC errors and controls passed');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
