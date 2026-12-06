import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Cursor } from './helpers.mjs';

const pageSource = readFileSync(new URL('../htdocs/luci-static/resources/view/zte-network-wizard/setup-1_4_4-r1.js', import.meta.url), 'utf8');
const configSource = readFileSync(new URL('../htdocs/luci-static/resources/zte-network-wizard/config-1_4_4-r1.js', import.meta.url), 'utf8');
const config = new Function('baseclass', '_', configSource)({ extend: object => object }, text => text);

class Element {
	constructor(tag) { this.tagName = tag; this.attributes = {}; this.children = []; this.listeners = {}; this.style = {}; this.classList = { add() {}, remove() {} }; }
	setAttribute(key, value) { this.attributes[key] = String(value); }
	hasAttribute(key) { return Object.hasOwn(this.attributes, key); }
	get value() {
		if (this.tagName === 'select') return (this.children.filter(child => child.selected).at(-1) || this.children[0])?.value || '';
		return this.currentValue ?? this.attributes.value ?? '';
	}
	set value(value) {
		if (this.tagName === 'select') this.children.forEach(child => {
			delete child.attributes.selected;
			if (child.value === value) child.setAttribute('selected', '');
		});
		else this.currentValue = value;
	}
	get selected() { return this.hasAttribute('selected'); }
	get checked() { return this.currentChecked ?? this.hasAttribute('checked'); }
	set checked(value) { this.currentChecked = value; }
	get disabled() { return this.hasAttribute('disabled'); }
	set disabled(value) { if (value) this.setAttribute('disabled', ''); else delete this.attributes.disabled; }
	click() { return this.disabled ? undefined : this.listeners.click?.({ currentTarget: this }); }
	replaceChildren(...children) { this.children = children; }
	focus() { this.focused = true; }
}

async function setup(writable = true, board = 'star,sg350h', previous = null, options = {}) {
	const elements = new Map(), uci = new Cursor();
	if (previous) uci.data = structuredClone(previous);
	if (options.pending) uci.pending = options.pending;
	const state = { modal: null, notifications: [], applies: [], initializations: 0, polls: [] };
	const events = new EventTarget();
	const document = { getElementById: id => elements.get(id), location: { protocol: 'https:', port: '8443', pathname: options.pathname || '/admin/zte-network-wizard', replace: url => state.redirects.push(url) },
		addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) };
	state.redirects = []; state.menuCalls = 0; state.skipCalls = 0; state.menuStatus = options.menuStatus || { complete: false, changed: false };
	state.skipResult = { code: 0, stdout: JSON.stringify({ complete: false, changed: true, skipped: true }) };
	state.applied = () => events.dispatchEvent(new Event('uci-applied'));
	const E = (tag, attributes = {}, children = []) => {
		const node = new Element(tag);
		for (const [ key, value ] of Object.entries(attributes)) {
			if (value == null) continue;
			if (typeof value === 'function') node.listeners[key] = value;
			else node.setAttribute(key, value);
		}
		if (node.attributes.id) elements.set(node.attributes.id, node);
		node.children = (Array.isArray(children) ? children : [ children ]).map(child => child instanceof Element ? child : String(child));
		return node;
	};
	const ui = {
		createHandlerFn: (context, handler) => (...args) => typeof handler === 'string' ? context[handler](...args) : handler.apply(context, args),
		showModal: (title, children) => { state.modal = E('div', {}, children); }, hideModal: () => { state.modal = null; },
		addNotification: (...args) => { state.notifications.push(args); },
		changes: { init: () => { state.initializations++; return Promise.resolve(); }, apply: protectedApply => { state.applies.push(protectedApply); } }
	};
	state.devices = Object.fromEntries([ 'lan1', 'lan2', 'lan3', 'lan4', 'eth0' ].map(name => [ name, {} ]));
	state.ponStatus = Object.hasOwn(options, 'ponStatus') ? options.ponStatus : { capable: true, present: true, tx: '1', running: true, page: true };
	const fs = { exec: (path, args) => {
		if (path === '/usr/libexec/zte-network-wizard-menu' && args?.[0] === 'skip') { state.skipCalls++; assert.deepEqual(args, [ 'skip' ]); return state.skipFails ? Promise.reject(new Error('unavailable')) : Promise.resolve(state.skipResult); }
		if (path === '/usr/libexec/zte-network-wizard-menu') { state.menuCalls++; return options.menuFails ? Promise.reject(new Error('unavailable')) : Promise.resolve({ code: 0, stdout: JSON.stringify(state.menuStatus) }); }
		return Promise.resolve({ code: 0, stdout: JSON.stringify(state.ponStatus) });
	} };
	const rpc = { declare: definition => () => definition.method === 'getBoardJSON' ? Promise.resolve({ board_name: board, model: { name: 'STAR SG350H' } }) : state.devicesError ? Promise.reject(new Error('unavailable')) : Promise.resolve(state.devices) };
	const poll = { add: (fn, interval) => state.polls.push({ fn, interval }), remove: fn => { state.polls = state.polls.filter(item => item.fn !== fn); } };
	const L = { hasViewPermission: () => typeof writable === 'function' ? writable() : writable, url: path => '/' + path, resource: path => '/luci-static/resources/' + path };
	const translate = text => ({ toString: () => text, format: (...args) => { let index = 0; return text.replace(/%s/g, () => args[index++]); } });
	const page = new Function('view', 'uci', 'rpc', 'ui', 'fs', 'poll', 'config', 'document', 'E', 'L', '_', pageSource)(
		{ extend: object => object }, uci, rpc, ui, fs, poll, config, document, E, L, translate);
	await page.load();
	const body = page.render(), footer = page.addFooter();
	return { page, uci, state, elements, body, footer, button: elements.get('zw-next') };
}
function buttons(node) { return typeof node === 'string' ? [] : [ ...(node.tagName === 'button' ? [ node ] : []), ...node.children.flatMap(buttons) ]; }
function text(node) { return typeof node === 'string' ? node : String(node.textContent || '') + node.children.map(text).join(' '); }

test('both layout branches use release-versioned CSS and display a matching UI version', async () => {
	const makefile = readFileSync(new URL('../Makefile', import.meta.url), 'utf8');
	const version = makefile.match(/^PKG_VERSION:=(.+)$/m)[1] + '-r' + makefile.match(/^PKG_RELEASE:=(.+)$/m)[1];
	for (const board of [ 'star,sg350h', 'unknown,device' ]) {
		const { body } = await setup(true, board);
		const link = body.children.find(child => child.tagName === 'link');
		assert.equal(link.attributes.href, '/luci-static/resources/zte-network-wizard/setup.css?v=' + version);
		assert.match(text(body), new RegExp('界面版本 ' + version.replaceAll('.', '\\.')));
	}
	const moduleVersion = version.replaceAll('.', '_');
	const menu = JSON.parse(readFileSync(new URL('../root/usr/share/luci/menu.d/luci-app-zte-network-wizard.json', import.meta.url), 'utf8'));
	for (const entry of Object.values(menu)) assert.equal(entry.action.path, 'zte-network-wizard/setup-' + moduleVersion);
	assert.ok(pageSource.includes("'require zte-network-wizard.config-" + moduleVersion + " as config';"));
});

test('three steps never mutate or save before confirmation; writable apply remains clickable', async () => {
	const { button, page, state, uci, elements } = await setup();
	const before = structuredClone(uci.data);
	assert.equal(button.disabled, false);
	await button.click(); assert.equal(page.step, 1);
	await button.click(); assert.equal(page.step, 2);
	assert.equal(button.disabled, false);
	assert.deepEqual(uci.data, before); assert.equal(uci.saves, 0);
	const pending = button.click();
	await new Promise(resolve => setImmediate(resolve)); assert.ok(state.modal);
	await buttons(state.modal)[0].click(); await pending;
	assert.equal(state.modal, null); assert.equal(uci.saves, 0);
	assert.equal(elements.get('zw-title-2').focused, true);
});

test('readonly session can review but cannot apply even via direct method', async () => {
	const { button, page, state, uci } = await setup(false);
	const before = structuredClone(uci.data);
	await button.click(); await button.click();
	assert.equal(button.disabled, true); assert.equal(button.click(), undefined);
	await assert.rejects(page.handleSaveApply(), /无写入权限/);
	assert.equal(state.modal, null); assert.deepEqual(uci.data, before);
});

test('dropdowns and checkboxes use correct HTML boolean attribute semantics', async () => {
	const { elements, page } = await setup();
	for (const [ id, value ] of [ [ 'proto', 'dhcp' ], [ 'wan-port', 'lan1' ], [ 'uplink', 'lan1' ] ]) {
		const node = elements.get('zw-' + id);
		assert.equal(node.children.filter(child => child.selected).length, 1, id); assert.equal(node.value, value, id);
	}
	assert.equal(page.readOptions().mode, 'lan'); assert.equal(page.readOptions().dhcp, false); assert.equal(page.readOptions().ipv6, false);
});

test('scenario cards map protocols, enable router DHCP and keep credentials when navigating', async () => {
	const { elements, page } = await setup();
	await elements.get('zw-card-pppoe').click();
	assert.equal(page.readOptions().mode, 'router'); assert.equal(page.readOptions().proto, 'pppoe'); assert.equal(page.readOptions().dhcp, true);
	elements.get('zw-username').value = ' user '; elements.get('zw-password').value = ' secret ';
	page.setStep(1); page.setStep(0); page.choose('router');
	assert.equal(page.readOptions().proto, 'dhcp'); assert.equal(page.readOptions().password, ' secret ');
	page.choose('relay'); assert.equal(elements.get('zw-management-options').style.display, 'none');
	assert.equal(elements.get('zw-relay-options').style.display, '');
	assert.match(text(elements.get('zw-ports')), /连接上级/);
});

test('review refreshes after edits and never leaks password; validation rejects overlap', async () => {
	const { elements, page, button, uci } = await setup();
	page.choose('pppoe'); elements.get('zw-username').value = 'my-account'; elements.get('zw-password').value = 'do-not-display';
	await button.click(); await button.click();
	assert.match(text(elements.get('zw-review')), /my-account/); assert.doesNotMatch(text(elements.get('zw-review')), /do-not-display/);
	page.setStep(1); elements.get('zw-lan-ip').value = '192.168.10.1'; await button.click();
	assert.match(text(elements.get('zw-review')), /192.168.10.1/);
	page.setStep(1); elements.get('zw-proto').value = 'static'; elements.get('zw-wan-ip').value = '192.168.10.2';
	elements.get('zw-wan-gateway').value = '192.168.10.254'; elements.get('zw-static-dns').value = '1.1.1.1';
	await assert.rejects(page.next(), /重叠/); assert.equal(page.step, 1); assert.equal(uci.saves, 0);
});

test('AP management gateway must be same subnet and different host before review', async () => {
	const { elements, page, button } = await setup(); page.choose('relay'); await button.click();
	elements.get('zw-relay-gateway').value = '10.10.10.1'; await assert.rejects(page.next(), /同一网段/);
	elements.get('zw-relay-ip').value = '10.10.10.2'; await button.click(); assert.equal(page.step, 2);
	assert.match(text(elements.get('zw-review')), /不是单臂旁路由/);
});

test('router confirmation saves LAN1 WAN, DHCP and firewall then uses protected apply', async () => {
	const { button, page, state, uci } = await setup(); page.choose('router'); await button.click(); await button.click();
	const pending = button.click(); await new Promise(resolve => setImmediate(resolve));
	await buttons(state.modal)[1].click(); await pending;
	assert.equal(uci.saves, 1); assert.equal(uci.get('network', 'wan', 'device'), 'lan1');
	assert.equal(uci.get('network', 'wan', 'proto'), 'dhcp'); assert.equal(uci.get('dhcp', 'lan', 'ignore'), '0');
	assert.deepEqual(uci.get('network', 'br', 'ports'), [ 'lan2', 'lan3', 'lan4' ]);
	assert.equal(uci.sections('firewall', 'zone').find(zone => zone.name === 'wan').masq, '1');
	assert.equal(state.initializations, 1); assert.deepEqual(state.applies, [ true ]);
});

test('pending UCI changes prevent review and direct confirmation without mutation', async () => {
	const { button, page, state, uci } = await setup(); await button.click();
	uci.pending = { network: [ [ 'set', 'lan', 'ipaddr', '10.0.0.1' ] ] }; const before = structuredClone(uci.data);
	await assert.rejects(page.next(), /未应用/); await assert.rejects(page.handleSaveApply(), /未应用/);
	assert.equal(state.modal, null); assert.deepEqual(uci.data, before); assert.equal(uci.saves, 0);
});

test('changes arising while confirmation is open block save', async () => {
	const { page, state, uci } = await setup(); const before = structuredClone(uci.data);
	const pending = page.handleSaveApply(); await new Promise(resolve => setImmediate(resolve));
	uci.pending = { firewall: [ [ 'set', 'zone', 'input', 'ACCEPT' ] ] };
	await buttons(state.modal)[1].click(); await assert.rejects(pending, /待应用/);
	assert.equal(uci.saves, 0); assert.deepEqual(uci.data, before);
});

test('SR1010 diagram uses dedicated WAN without stealing LAN1', async () => {
	const { page, elements } = await setup(true, 'zte,zx279133-sr1010'); page.choose('router');
	assert.equal(page.readOptions().wanPort, 'eth0');
	assert.match(text(elements.get('zw-ports')), /WAN \/ eth0 上联网口/);
	assert.match(text(elements.get('zw-ports')), /LAN1 内网口/);
});


test('return visits show current mode and switching or cancelling never changes UCI', async () => {
	const first = await setup(); first.page.choose('router');
	const plan = config.validate(first.uci, first.page.hardware, first.page.devices, first.page.readOptions());
	config.configure(first.uci, first.page.hardware, plan);
	const { page, uci, body, elements } = await setup(true, 'star,sg350h', first.uci.data);
	assert.equal(page.current.mode, 'router'); assert.equal(page.editing, false);
	assert.equal(elements.get('zw-editor').attributes.style, 'display:none');
	assert.match(text(body), /网线上网/);
	const before = structuredClone(uci.data);
	await elements.get('zw-switch').click(); assert.equal(page.editing, true);
	page.choose('lan'); await elements.get('zw-cancel-switch').click();
	assert.equal(page.editing, false); assert.deepEqual(uci.data, before); assert.equal(uci.saves, 0);
	page.openWizard(); page.choose('pppoe'); elements.get('zw-password').value = 'abandoned-password';
	elements.get('zw-wan-ip').value = '203.0.113.10'; elements.get('zw-lan-ip').value = '10.22.33.1';
	page.closeWizard(); page.openWizard();
	assert.equal(elements.get('zw-password').value, ''); assert.equal(elements.get('zw-wan-ip').value, '');
	assert.equal(elements.get('zw-lan-ip').value, '192.168.50.1'); assert.equal(page.readOptions().mode, 'router');
	assert.equal(elements.get('zw-advanced').open, false); assert.deepEqual(uci.data, before);
});

test('optical mode offers exact PON parameter and status page links without applying', async () => {
	const { body, uci } = await setup();
	function links(node) { return typeof node === 'string' ? [] : [ ...(node.tagName === 'a' ? [ node ] : []), ...node.children.flatMap(links) ]; }
	assert.ok(links(body).some(link => link.attributes.href === '/admin/network/zte-pon/config'));
	assert.ok(links(body).some(link => link.attributes.href === '/admin/network/zte-pon/status'));
	assert.equal(uci.saves, 0);
});

test('driver absence blocks optical mode changes before staging', async () => {
	const { page, uci, button } = await setup(); page.choose('router'); await button.click();
	page.pon = {}; await assert.rejects(page.next(), /驱动不可用/); assert.equal(uci.saves, 0);
});


test('IPTV blocks optical shutdown and mismatch is shown instead of a success claim', async () => {
	const { page, button, uci } = await setup(); page.choose('router'); await button.click();
	page.pon.iptv = true; await assert.rejects(page.next(), /IPTV/); assert.equal(uci.saves, 0);
	page.pon = { capable: true, present: true, tx: '1', running: true, target: '0' };
	assert.match(String(page.ponText()), /未达到/);
});

function links(node) { return typeof node === 'string' ? [] : [ ...(node.tagName === 'a' ? [ node ] : []), ...node.children.flatMap(links) ]; }
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
const tick = () => new Promise(resolve => setImmediate(resolve));

test('unmarked and stale custom configurations are explicitly drafts, not a current mode claim', async () => {
	const initial = await setup();
	assert.match(text(initial.body), /尚未识别/); assert.match(text(initial.body), /待选草稿/);
	initial.page.choose('router'); config.configure(initial.uci, initial.page.hardware, initial.page.validate());
	initial.uci.set('network', 'lan', 'auto', '0');
	const custom = await setup(true, 'star,sg350h', initial.uci.data);
	assert.equal(custom.page.current.mode, null); assert.equal(custom.page.editing, false);
	assert.match(text(custom.elements.get('zw-dashboard')), /自定义网络/);
	assert.equal(custom.uci.saves, 0);
});

test('pending state is visible without a wizard marker and blocks all staging', async () => {
	const { page, body, elements, uci } = await setup(true, 'star,sg350h', null, { pending: { pon: [ [ 'set', 'main', 'enabled', '0' ] ] } });
	const before = structuredClone(uci.data);
	assert.equal(elements.get('zw-pending').attributes.style, ''); assert.match(text(body), /可能尚未生效/);
	await page.next(); await assert.rejects(page.next(), /未应用/); await assert.rejects(page.handleSaveApply(), /未应用/);
	assert.deepEqual(uci.data, before); assert.equal(uci.saves, 0);
});

test('slow review locks navigation and scenario changes until validation finishes', async () => {
	const { page, elements, uci } = await setup(); page.choose('router'); await page.next();
	const gate = deferred(); uci.changes = () => gate.promise;
	const reviewing = page.next();
	assert.equal(elements.get('zw-back').disabled, true); assert.equal(elements.get('zw-card-relay').disabled, true);
	page.choose('relay'); assert.equal(page.readOptions().mode, 'router'); await page.next();
	gate.resolve({}); await reviewing;
	assert.equal(page.step, 2); assert.equal(elements.get('zw-back').disabled, false);
	assert.match(text(elements.get('zw-review')), /网线上网/); assert.equal(uci.saves, 0);
});

test('repeated apply and confirmation clicks stage once and lock after handing off to LuCI', async () => {
	const { page, state, elements, uci } = await setup();
	const pending = page.handleSaveApply(); await page.handleSaveApply(); await tick();
	const [ cancel, apply ] = buttons(state.modal), gate = deferred();
	uci.save = () => { uci.saves++; return gate.promise; };
	const saving = apply.click(); await tick();
	assert.equal(apply.disabled, true); assert.equal(cancel.disabled, true);
	await apply.click(); await cancel.click(); await page.handleSaveApply(); assert.equal(uci.saves, 1);
	gate.resolve(); await saving; await pending;
	assert.deepEqual(state.applies, [ true ]); assert.equal(elements.get('zw-next').disabled, true);
	page.choose('relay'); assert.equal(page.readOptions().mode, 'lan');
	await page.handleSaveApply(); assert.equal(uci.saves, 1); assert.match(String(elements.get('zw-apply-state').textContent), /受保护应用/);
});

test('save failure stops retries and does not claim a successful protected apply', async () => {
	const { page, state, elements, uci } = await setup();
	uci.save = () => { uci.saves++; return Promise.reject(new Error('save unavailable')); };
	const pending = page.handleSaveApply(), rejected = assert.rejects(pending, /save unavailable/); await tick();
	await buttons(state.modal)[1].click(); await rejected;
	assert.deepEqual(state.applies, []); assert.equal(elements.get('zw-next').disabled, true);
	assert.match(String(elements.get('zw-apply-state').textContent), /部分待应用/);
	await page.handleSaveApply(); assert.equal(uci.saves, 1);
});

test('permission, PON status and changed draft are rechecked at the final confirmation', async () => {
	for (const reason of [ 'permission', 'pon', 'draft' ]) {
		let writable = true; const { page, state, elements, uci } = await setup(() => writable);
		const before = structuredClone(uci.data), pending = page.handleSaveApply(); await tick();
		if (reason === 'permission') writable = false;
		if (reason === 'pon') state.ponStatus = {};
		if (reason === 'draft') elements.get('zw-lan-ip').value = '10.20.30.1';
		const rejected = assert.rejects(pending, /无写入权限|驱动不可用|草稿已改变/);
		await buttons(state.modal)[1].click(); await rejected;
		assert.equal(uci.saves, 0); assert.deepEqual(uci.data, before); assert.deepEqual(state.applies, []);
	}
});

test('static DNS is not carried to DHCP and never appears in the summary for another protocol', async () => {
	const previous = new Cursor(); previous.add('network', 'interface', 'wan');
	Object.assign(previous.data.network.wan, { device: 'lan1', proto: 'static', ipaddr: '203.0.113.10/24', gateway: '203.0.113.1', dns: [ '203.0.113.53' ] });
	const { page, elements, body } = await setup(true, 'star,sg350h', previous.data);
	assert.equal(elements.get('zw-static-dns').value, '203.0.113.53'); assert.equal(elements.get('zw-dns').value, '');
	page.choose('router'); elements.get('zw-proto').value = 'dhcp';
	await page.next(); await page.next();
	assert.doesNotMatch(text(elements.get('zw-review')), /203\.0\.113/);
	assert.ok(links(body).filter(link => link.attributes.target === '_blank').every(link => link.attributes.rel === 'noopener'));
});

test('no-PON devices use switch copy for settings, review and current state without optical actions', async () => {
	const { page, elements, body, uci } = await setup(true, 'zte,zx279133-sr1010'); page.choose('lan');
	await page.next(); await page.next();
	assert.match(text(elements.get('zw-review')), /四口交换机/);
	assert.doesNotMatch(text(elements.get('zw-cable')) + text(elements.get('zw-review')), /光纤接 PON|光纤注册|运营商认证|zte-pond/);
	assert.equal(links(body).some(link => /zte-pon\//.test(link.attributes.href)), false);
	const beforePon = structuredClone(uci.data.pon); config.configure(uci, page.hardware, page.validate());
	assert.deepEqual(uci.data.pon, beforePon);
	const current = await setup(true, 'zte,zx279133-sr1010', uci.data);
	assert.match(text(current.elements.get('zw-dashboard')), /四口交换机/);
	assert.doesNotMatch(text(current.elements.get('zw-dashboard')), /刷新光口/);
});

test('reconnection link preserves scheme and explicit web port without credentials or automatic requests', async () => {
	const { page, elements } = await setup(); page.choose('router'); await page.next(); await page.next();
	const reconnect = links(elements.get('zw-review')).find(link => link.attributes.href.startsWith('https://'));
	assert.equal(reconnect.attributes.href, 'https://192.168.50.1:8443/admin/network/zte-network-wizard');
	assert.equal(reconnect.attributes.target, '_blank'); assert.equal(reconnect.attributes.rel, 'noopener');
	assert.match(text(elements.get('zw-review')), /不要选择强制应用/);
	assert.equal(elements.get('zw-relay-ip').attributes['aria-describedby'], 'zw-help-relay-ip');
});

test('PON form and review stage registration only on protected confirmation', async () => {
	const { page, uci, state, elements } = await setup();
	assert.equal(elements.get('zw-pon-loid').value, 'keep-registration');
	assert.equal(elements.get('zw-pon-password').value, '');
	const before = structuredClone(uci.data);
	elements.get('zw-pon-mode').value = 'gpon'; elements.get('zw-pon-loid').value = 'operator-loid';
	elements.get('zw-pon-password').value = 'private-loid'; elements.get('zw-pon-registration').value = 'private-ploam';
	await page.next(); await page.next();
	assert.deepEqual(uci.data, before); assert.equal(uci.saves, 0);
	assert.match(text(elements.get('zw-review')), /operator-loid/);
	assert.doesNotMatch(text(elements.get('zw-review')), /private-loid|private-ploam/);
	const applying = page.handleSaveApply(); await tick();
	assert.doesNotMatch(text(state.modal), /private-loid|private-ploam/);
	await buttons(state.modal)[1].click(); await applying;
	assert.equal(uci.get('pon', 'main', 'mode'), 'gpon');
	assert.equal(uci.get('pon', 'main', 'loid_password'), 'private-loid');
	assert.equal(uci.get('pon', 'main', 'registration_id'), 'private-ploam');
	assert.deepEqual(state.applies, [ true ]);
	assert.equal(elements.get('zw-pon-password').value, ''); assert.equal(elements.get('zw-pon-registration').value, '');
});

test('live polling changes carrier without overwriting drafts or suppressing errors', async () => {
	const { page, state, elements, uci } = await setup();
	assert.equal(state.polls.length, 1); assert.equal(state.polls[0].interval, 5);
	page.choose('lan'); elements.get('zw-pon-loid').value = 'unfinished'; elements.get('zw-pon-password').value = 'draft-pass';
	elements.get('zw-error').style.display = ''; elements.get('zw-error').textContent = 'keep validation message';
	const before = structuredClone(uci.data);
	state.devices.lan1 = { up: true, link: { carrier: true, speed: 2500, duplex: 'full' } };
	state.devices.lan2 = { up: true, link: { carrier: false, speed: 1000, duplex: 'full' } };
	state.devices.lan3 = { up: true }; state.devices.lan4 = { link: { carrier: true, speed: 4294967295, duplex: 'full' } };
	state.ponStatus = { capable: true, present: true, tx: '1', running: true, onu_state: 'O5', rx_los: '0', authentication: '1', service_ready: '1', rx_power: '-18.32', temperature: '46.5' };
	await state.polls[0].fn();
	const ports = elements.get('zw-ports').children;
	assert.match(text(ports[0]), /已连接.*2500 Mbps.*全双工/);
	assert.match(text(ports[1]), /未连接/); assert.doesNotMatch(text(ports[1]), /1000/);
	assert.match(text(ports[2]), /链路未知/); assert.match(text(ports[3]), /速率未上报/);
	assert.match(text(elements.get('zw-setup-pon')), /O5.*有光信号.*非互联网检测.*注册认证成功.*-18.32/);
	assert.equal(elements.get('zw-pon-loid').value, 'unfinished'); assert.equal(elements.get('zw-pon-password').value, 'draft-pass');
	assert.equal(elements.get('zw-error').textContent, 'keep validation message'); assert.equal(elements.get('zw-error').style.display, '');
	state.devicesError = true; state.ponStatus = {}; await state.polls[0].fn();
	assert.doesNotMatch(text(elements.get('zw-ports')), /已连接|2500/);
	assert.match(text(elements.get('zw-ports')), /链路未知/); assert.doesNotMatch(text(elements.get('zw-setup-pon')), /O5|-18.32/);
	assert.deepEqual(uci.data, before); assert.equal(uci.saves, 0);
});

test('current optical dashboard supports editing, cancellation and busy locks', async () => {
	const first = await setup(); config.configure(first.uci, first.page.hardware, first.page.validate());
	first.uci.set('pon', 'main', 'mode', 'vendor-custom'); first.uci.set('pon', 'main', 'loid_password', 'saved-secret');
	const { page, elements, uci, state } = await setup(true, 'star,sg350h', first.uci.data);
	assert.equal(page.editing, false); assert.ok(elements.has('zw-current-pon'));
	assert.equal(elements.get('zw-pon-mode').value, ''); assert.equal(elements.get('zw-pon-password').value, '');
	const before = structuredClone(uci.data);
	await elements.get('zw-edit-pon').click(); assert.equal(page.step, 1);
	elements.get('zw-pon-password').value = 'abandoned'; elements.get('zw-pon-registration').value = 'abandoned';
	page.closeWizard(); assert.equal(elements.get('zw-pon-password').value, ''); assert.equal(elements.get('zw-pon-registration').value, '');
	page.setBusy(true); assert.equal(elements.get('zw-edit-pon').disabled, true); await elements.get('zw-edit-pon').listeners.click();
	assert.equal(page.editing, false); page.setBusy(false);
	state.devices.lan1 = { link: { carrier: true, speed: 1000, duplex: 'full' } }; await page.pollStatus();
	assert.match(text(elements.get('zw-current-ports')), /内网口.*已连接/); assert.deepEqual(uci.data, before);
	page.openWizard(); config.configure(uci, page.hardware, page.validate()); assert.equal(uci.get('pon', 'main', 'mode'), 'vendor-custom');
});

test('malformed PON output cannot crash rendering and remains unsafe to apply', async () => {
	for (const ponStatus of [ null, [], 'unexpected' ]) {
		const { page, uci } = await setup(true, 'star,sg350h', null, { ponStatus });
		assert.match(String(page.ponText()), /无法确认/); await page.next(); await assert.rejects(page.next(), /驱动不可用/); assert.equal(uci.saves, 0);
	}
});


test('port counters distinguish physical carrier from interface up and discard stale success', async () => {
	const { page, state, elements, uci } = await setup();
	assert.equal(page.portSummary(), '0 / 4 个网口已连接 · 4 个未知');
	state.devices.lan1 = { link: { carrier: true } }; state.devices.lan2 = { link: { carrier: false } };
	state.devices.lan3 = { up: true }; state.devices.lan4 = { link: { carrier: 'true' } };
	await page.pollStatus();
	assert.equal(page.portSummary(), '1 / 4 个网口已连接 · 2 个未知');
	assert.equal(elements.get('zw-current-count').textContent, page.portSummary());
	assert.equal(elements.get('zw-setup-count').textContent, page.portSummary());
	state.devicesError = true; await page.pollStatus();
	assert.equal(page.portSummary(), '0 / 4 个网口已连接 · 4 个未知'); assert.equal(uci.saves, 0);
	const dedicated = await setup(true, 'zte,zx279133-sr1010');
	assert.equal(dedicated.page.portSummary(), '0 / 5 个网口已连接 · 5 个未知');
});

test('PON tones flag explicit LOS and registration failures without inferring Internet or power health', async () => {
	const { page } = await setup();
	page.pon = { onu_state: 'O5', rx_los: '1', authentication: '3', service_ready: '1', rx_power: '-28', temperature: '80' };
	let metrics = page.ponMetrics();
	assert.deepEqual(metrics.map(row => row.attributes.class), [ 'neutral', 'warning', 'neutral', 'warning', 'neutral', 'neutral', 'neutral' ].map(tone => 'zw-metric zw-metric-' + tone));
	assert.match(text(metrics[1]), /LOS/); assert.match(text(metrics[3]), /注册密码不匹配/); assert.match(text(metrics[2]), /非互联网检测/);
	page.pon = { rx_los: '0', authentication: '1' }; metrics = page.ponMetrics();
	assert.equal(metrics[1].attributes.class, 'zw-metric zw-metric-good'); assert.equal(metrics[3].attributes.class, 'zw-metric zw-metric-good');
	page.pon = {}; assert.ok(page.ponMetrics().every(row => row.attributes.class === 'zw-metric zw-metric-neutral'));
});

test('manual refresh and polling share a single read, show busy state and stop after staging', async () => {
	const { page, elements, uci } = await setup(), gate = deferred();
	let reads = 0; page.readPonStatus = () => { reads++; return gate.promise; };
	elements.get('zw-pon-loid').value = 'unfinished'; const before = structuredClone(uci.data);
	const refreshing = elements.get('zw-setup-refresh').click();
	assert.equal(elements.get('zw-setup-refresh').disabled, true); assert.equal(elements.get('zw-current-refresh').disabled, true);
	assert.match(String(elements.get('zw-setup-time').textContent), /正在读取/);
	await page.pollStatus(); assert.equal(reads, 1);
	gate.resolve({ capable: true, present: true }); await refreshing;
	assert.equal(elements.get('zw-setup-refresh').disabled, false); assert.match(elements.get('zw-current-time').textContent, /最近检查 \d{2}:\d{2}:\d{2}/);
	assert.equal(elements.get('zw-pon-loid').value, 'unfinished'); assert.deepEqual(uci.data, before); assert.equal(uci.saves, 0);
	page.staged = true; page.setBusy(false); await page.pollStatus();
	assert.equal(elements.get('zw-current-refresh').disabled, true); assert.equal(reads, 1);
});

test('step completion and selected cards retain explicit accessibility state', async () => {
	const { page, elements } = await setup();
	assert.equal(elements.get('zw-selection').attributes.role, 'status');
	page.choose('relay'); assert.equal(elements.get('zw-card-relay').attributes['aria-pressed'], 'true');
	assert.equal(elements.get('zw-card-router').attributes['aria-pressed'], 'false');
	page.setStep(2);
	for (let i = 0; i < 3; i++) assert.equal(elements.get('zw-progress-' + i).attributes['data-complete'], i < 2 ? 'true' : 'false');
	assert.equal(elements.get('zw-progress-2').attributes['aria-current'], 'step');
	page.setStep(0); assert.equal(elements.get('zw-progress-1').attributes['data-complete'], 'false');
});

test('menu sync redirects old landing only after committed completion and keeps the network route stable', async () => {
	const completed = { complete: true, changed: false };
	const landing = await setup(true, 'star,sg350h', null, { menuStatus: completed });
	assert.deepEqual(landing.state.redirects, [ '/admin/network/zte-network-wizard' ]);
	assert.equal(landing.uci.saves, 0);
	const network = await setup(true, 'star,sg350h', null, { menuStatus: completed, pathname: '/admin/network/zte-network-wizard' });
	assert.deepEqual(network.state.redirects, []);
	const staleTheme = await setup(true, 'star,sg350h', null, { menuStatus: { complete: true, changed: true }, pathname: '/admin/network/zte-network-wizard' });
	assert.deepEqual(staleTheme.state.redirects, [ '/admin/network/zte-network-wizard' ]);
});

test('staging and cancellation never sync completion; only applied event rechecks server state', async () => {
	const { page, state, button } = await setup();
	page.choose('router'); await button.click(); await button.click();
	const pending = button.click(); await new Promise(resolve => setImmediate(resolve));
	await buttons(state.modal)[1].click(); await pending;
	assert.equal(state.menuCalls, 1); assert.deepEqual(state.redirects, []);
	state.menuStatus = { pending: true }; state.applied(); await page.menuUpdate;
	assert.deepEqual(state.redirects, []);
	state.menuStatus = { complete: true, changed: true }; state.applied(); await page.menuUpdate;
	assert.equal(state.menuCalls, 3);
	assert.deepEqual(state.redirects, [ '/admin/network/zte-network-wizard' ]);
});

test('skip requires confirmation and cancellation never saves preferences or network', async () => {
	const { page, state, uci, elements } = await setup();
	const before = structuredClone(uci.data);
	assert.equal(elements.get('zw-skip').disabled, false);
	const pending = page.skipWizard();
	assert.ok(state.modal); assert.equal(state.skipCalls, 0); assert.equal(elements.get('zw-next').disabled, true);
	assert.match(text(state.modal), /不会修改网络、防火墙或 PON/);
	assert.match(text(state.modal), /网络 → 设备网络引导/);
	await page.skipWizard(); assert.equal(state.skipCalls, 0);
	await buttons(state.modal)[0].click(); await pending;
	assert.equal(state.skipCalls, 0); assert.deepEqual(state.redirects, []);
	assert.deepEqual(uci.data, before); assert.equal(uci.saves, 0); assert.deepEqual(state.applies, []);
	assert.equal(elements.get('zw-next').disabled, false); assert.equal(elements.get('zw-skip').focused, true);
});

test('confirmed skip only calls the fixed helper once, discards credentials and navigates to status', async () => {
	const { page, state, uci, elements } = await setup();
	const before = structuredClone(uci.data);
	elements.get('zw-password').value = 'abandoned-secret';
	elements.get('zw-pon-password').value = 'abandoned-optical-secret';
	uci.pending = { firewall: [ [ 'set', 'zone', 'input', 'DROP' ] ] };
	const pending = page.skipWizard(), confirm = buttons(state.modal)[1];
	await Promise.all([ confirm.click(), confirm.click() ]); await pending;
	assert.equal(state.skipCalls, 1); assert.deepEqual(state.redirects, [ '/admin/status/overview' ]);
	assert.deepEqual(uci.data, before); assert.equal(uci.saves, 0); assert.deepEqual(state.applies, []);
	assert.equal(elements.get('zw-password').value, ''); assert.equal(elements.get('zw-pon-password').value, '');
	assert.equal(elements.get('zw-next').disabled, true); assert.equal(page.leaving, true);
});

test('readonly, revoked permission and staged apply cannot save skip preference', async () => {
	const readonly = await setup(false);
	assert.equal(readonly.elements.get('zw-skip').disabled, true);
	await assert.rejects(readonly.page.skipWizard(), /无写入权限/);
	assert.equal(readonly.state.skipCalls, 0);
	let writable = true;
	const revoked = await setup(() => writable), pending = revoked.page.skipWizard();
	writable = false;
	await buttons(revoked.state.modal)[1].click(); await assert.rejects(pending, /无写入权限/);
	assert.equal(revoked.state.skipCalls, 0); assert.deepEqual(revoked.state.redirects, []);
	const staged = await setup(); staged.page.staged = true; staged.page.setBusy(false);
	assert.equal(staged.elements.get('zw-skip').disabled, true);
	await staged.page.skipWizard(); assert.equal(staged.state.modal, null); assert.equal(staged.state.skipCalls, 0);
});

test('skip pending, command failure and malformed responses keep the page and show a retryable error', async () => {
	for (const result of [ { code: 1, stdout: '' }, { code: 0, stdout: '{"pending":true}' },
		{ code: 0, stdout: '{}' }, { code: 0, stdout: 'invalid' }, null ]) {
		const { page, state, elements, uci } = await setup();
		state.skipFails = result === null; state.skipResult = result;
		const pending = page.skipWizard(); await buttons(state.modal)[1].click();
		await assert.rejects(pending);
		assert.deepEqual(state.redirects, []); assert.equal(uci.saves, 0); assert.deepEqual(state.applies, []);
		assert.equal(elements.get('zw-skip').disabled, false); assert.equal(state.notifications.length, 1);
		assert.equal(page.leaving, undefined);
	}
});

test('skipped old landing goes to status while network entry remains configurable without a redirect loop', async () => {
	const menuStatus = { complete: false, changed: false, skipped: true };
	const landing = await setup(true, 'star,sg350h', null, { menuStatus });
	assert.deepEqual(landing.state.redirects, [ '/admin/status/overview' ]);
	const network = await setup(true, 'star,sg350h', null, { menuStatus, pathname: '/admin/network/zte-network-wizard' });
	assert.deepEqual(network.state.redirects, []); assert.equal(network.page.current.configured, false);
	assert.equal(network.elements.has('zw-skip'), false); assert.match(text(network.body), /跳过不代表已完成网络配置/);
	network.page.choose('router'); await network.button.click(); await network.button.click();
	const pending = network.button.click(); await new Promise(resolve => setImmediate(resolve));
	await buttons(network.state.modal)[1].click(); await pending;
	assert.deepEqual(network.state.applies, [ true ]);
	network.state.menuStatus = { complete: true, changed: false, skipped: true };
	network.state.applied(); await network.page.menuUpdate;
	assert.deepEqual(network.state.redirects, []);
	const stale = await setup(true, 'star,sg350h', null, { menuStatus: { ...menuStatus, changed: true }, pathname: '/admin/network/zte-network-wizard' });
	assert.deepEqual(stale.state.redirects, [ '/admin/network/zte-network-wizard' ]);
});

test('unsupported layout still offers skip without validation or network mutation', async () => {
	const { page, state, elements, uci } = await setup(true, 'unknown,device');
	assert.equal(page.supported, false); assert.ok(elements.get('zw-skip'));
	const before = structuredClone(uci.data), pending = page.skipWizard();
	await buttons(state.modal)[1].click(); await pending;
	assert.equal(state.skipCalls, 1); assert.deepEqual(uci.data, before); assert.equal(uci.saves, 0);
	assert.deepEqual(state.redirects, [ '/admin/status/overview' ]);
});

test('readonly and unavailable menu sync never write or block viewing', async () => {
	const readonly = await setup(false);
	assert.equal(readonly.state.menuCalls, 0);
	readonly.state.applied(); await readonly.page.menuUpdate;
	assert.equal(readonly.state.menuCalls, 0);
	const unavailable = await setup(true, 'star,sg350h', null, { menuFails: true });
	assert.deepEqual(unavailable.state.redirects, []);
	assert.equal(unavailable.uci.saves, 0);
});
