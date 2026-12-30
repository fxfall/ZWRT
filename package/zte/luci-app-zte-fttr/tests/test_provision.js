// SPDX-License-Identifier: GPL-2.0-only
// Run with node tests/test_provision.js. Exercise the real global save handler.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../htdocs/luci-static/resources/view/zte-fttr/provision.js'), 'utf8');
const E = (tag, attrs = {}, kids) => ({
	tag, attrs, kids: [kids].flat(), checked: !!attrs.checked, value: attrs.value
});
const nodes = n => n?.tag ? [n, ...n.kids.flatMap(nodes)] : [];
let sent;
const api = {
	upstreamPath: () => ({}), pill: () => '',
	setGlobal(p) { sent = p; return Promise.resolve({ ok: true }); }
};
const view = new Function('view', 'ui', 'api', 'E', 'window', src)(
	{ extend: v => v }, { addTimeLimitedNotification() {} }, api, E, { setTimeout() {} });

async function save(state, configured, change) {
	const page = view.renderBody({ config: { gpon_sym: configured }, olt: { gpon_sym: state } });
	const row = nodes(page).find(n => n.attrs.class === 'zfttr-row' &&
		String(n.kids[0].kids[0]).startsWith('对称 GPON'));
	assert(row);
	const input = nodes(row).find(n => n.tag === 'input');
	if (state === 'on' || state === 'off') {
		assert(input && !input.attrs.disabled);
		assert.strictEqual(input.checked, configured);
		if (change)
			input.checked = !configured;
	} else {
		assert(!input || input.attrs.disabled);
	}
	const btn = nodes(page).find(n => n.tag === 'button' && n.kids[0] === '保存并应用');
	const click = async () => {
		sent = null;
		btn.attrs.click({ currentTarget: btn });
		await Promise.resolve();
		assert(sent && 'enabled' in sent);
		return sent;
	};
	if (change) {
		assert.strictEqual((await click()).gpon_sym, !configured);
		/* Another save while the page waits for the daemon to restart. */
		assert(!('gpon_sym' in await click()));
		input.checked = configured;
		assert.strictEqual((await click()).gpon_sym, configured);
	} else {
		assert(!('gpon_sym' in await click()));
	}
}

(async () => {
	for (const configured of [false, true]) {
		for (const state of ['unsupported', null, undefined])
			await save(state, configured, false);
		for (const state of ['on', 'off']) {
			await save(state, configured, false);
			await save(state, configured, true);
		}
	}
	console.log('PASS symmetric GPON switch and save payload');
})().catch(e => { console.error(e); process.exitCode = 1; });
