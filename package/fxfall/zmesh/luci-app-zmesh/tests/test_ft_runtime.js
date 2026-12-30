// SPDX-License-Identifier: GPL-2.0-only
// Run: node tests/test_ft_runtime.js
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadModule, loadPo } = require('./load_luci');
const res = path.join(__dirname, '../htdocs/luci-static/resources');
const zh = loadPo();

global.E = function(tag, attr = {}, kids) {
	const selected = tag === 'select' && (kids.find(k => k.attr.selected) || kids[0]);
	return { tag, attr, kids, value: selected ? selected.attr.value : attr.value,
		checked: !!attr.checked, addEventListener() {}, setAttribute() {}, removeAttribute() {} };
};
const api = loadModule(path.join(res, 'zmesh/api.js'), {
	rpc: { declare: () => () => Promise.resolve({}) }, _: s => zh[s] || s
});
function view(name) {
	const src = fs.readFileSync(path.join(res, 'view/zmesh', name + '.js'), 'utf8');
	return new Function('view', 'dom', 'ui', 'api', 'L', '_', src)(
		{ extend: v => v }, { content() {} }, {}, api, { url: s => s }, s => zh[s] || s);
}
const advanced = view('advanced'), overview = view('overview');
for (const [state, label] of [
	[ {}, '状态未知' ],
	[ { effective_11r: null, ft_block_reason: 'unavailable' }, '状态未知' ],
	[ { effective_11r: null, ft_block_reason: 'mixed' }, '部分启用' ],
	[ { effective_11r: false, ft_block_reason: 'local_bss' }, '已关闭' ],
	[ { effective_11r: true, ft_block_reason: 'local_bss' }, '已开启' ]
]) {
	const dash = { enabled: true, role: 'agent', roam_engine: state };
	const page = advanced.render([ { enabled: true, roam_11r_mode: 'auto' }, dash ]);
	const card = overview.renderRoamingEngineCard(dash);
	for (const el of [ page, card ]) {
		const text = JSON.stringify(el);
		assert.ok(text.includes('实时 802.11r：' + label), label);
		assert.doesNotMatch(text, /MDID |同构白盒集群|异构避让/);
	}
	const findMode = n => Array.isArray(n) ? n.map(findMode).find(Boolean) :
		n && n.tag === 'select' && n.kids.some(k => k.attr.value === '1') &&
			n.kids.some(k => k.attr.value === 'auto') ? n : n && n.kids && findMode(n.kids);
	const mode = findMode(page);
	assert.equal(mode.value, 'auto', 'keep policy independent of runtime');
	assert.ok(mode.attr.disabled, 'agent policy stays read-only');
}
const controller = overview.renderRoamingEngineCard({
	roam_engine: { effective_11r: true, ft_block_reason: 'none', mdid: '5a4d' }
});
assert.match(JSON.stringify(controller), /MDID 5A4D/);
console.log('PASS: 802.11r status on advanced and overview, policy and MDID');
