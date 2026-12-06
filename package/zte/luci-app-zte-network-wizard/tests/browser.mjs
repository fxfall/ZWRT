import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pageSource = readFileSync(resolve(base, 'htdocs/luci-static/resources/view/zte-network-wizard/setup-1_4_4-r1.js'), 'utf8');
const configSource = readFileSync(resolve(base, 'htdocs/luci-static/resources/zte-network-wizard/config-1_4_4-r1.js'), 'utf8');
const helperSource = readFileSync(resolve(base, 'tests/helpers.mjs'), 'utf8').replace('export class', 'class');
const css = readFileSync(resolve(base, 'htdocs/luci-static/resources/zte-network-wizard/setup.css'), 'utf8');
const luci = readFileSync(process.env.LUCI_JS, 'utf8');
const uiSource = readFileSync(process.env.LUCI_UI_JS, 'utf8');
const theme = process.env.THEME_CSS ? readFileSync(process.env.THEME_CSS, 'utf8') : '';
function method(source, name) {
	const match = source.match(new RegExp('\\n(\\t+)' + name + '\\('));
	assert.ok(match, name);
	const start = match.index, end = source.indexOf('\n' + match[1] + '},', start);
	assert.ok(end > start, name);
	return source.slice(start, end + match[1].length + 4).trim().replace(/,$/, '');
}
const domSource = [ 'elem', 'parse', 'append', 'attr', 'create' ].map(name => method(luci, name)).join(',\n');
const loaderSource = method(luci, 'require');
const handlerSource = method(uiSource, 'createHandlerFn');
const legacyCss = process.env.LEGACY_CSS ? readFileSync(process.env.LEGACY_CSS, 'utf8') : null;
const requests = new Map();
const server = createServer((request, response) => {
	const url = new URL(request.url, 'http://localhost');
	requests.set(request.url, (requests.get(request.url) || 0) + 1);
	if (url.pathname === '/uci-result') {
		response.writeHead(Number(url.searchParams.get('status')), { 'Content-Type': 'application/json' });
		return response.end('{"token":"fixture-token"}');
	}
	if (url.pathname.endsWith('setup.css') || url.pathname === '/theme.css') {
		response.writeHead(200, { 'Content-Type': 'text/css', 'Cache-Control': 'public, max-age=86400' });
		return response.end(url.pathname === '/theme.css' ? theme : legacyCss && !url.search ? legacyCss : css);
	}
	if (url.pathname === '/warm') {
		response.writeHead(200, { 'Content-Type': 'text/html' });
		return response.end('<!doctype html><link rel="stylesheet" href="/resources/zte-network-wizard/setup.css">');
	}
	if (url.pathname === '/warm-js') {
		response.writeHead(200, { 'Content-Type': 'text/html' });
		return response.end('<!doctype html><script src="/resources/view/zte-network-wizard/setup.js?v=firmware"></script><script src="/resources/zte-network-wizard/config.js?v=firmware"></script>');
	}
	if (url.pathname.startsWith('/resources/') && url.pathname.endsWith('.js')) {
		response.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=86400' });
		return response.end(url.pathname.endsWith('setup-1_4_4-r1.js') ? pageSource : url.pathname.endsWith('config-1_4_4-r1.js') ? configSource : 'window.legacyWizard = true;');
	}
	if (url.pathname !== '/') { response.writeHead(404); return response.end(); }
	response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
	const styles = theme ? '' : 'body{margin:0;background:#f1f4f5;font-family:Arial,"Noto Sans CJK SC",sans-serif}#view{margin:24px 20px}';
	const content = '<div id="notices"></div><div id="view"></div>';
	const body = theme ? '<div class="main"><div class="main-left" style="display:none"></div><div class="main-right"><div id="maincontent"><div class="container">' + content + '</div></div></div></div>' : content;
	response.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/theme.css"><style>' + styles + '.fixture-modal{position:fixed;inset:30px;background:white;padding:25px;overflow:auto;z-index:1000;border:2px solid #087c78;box-shadow:0 0 0 100vh #0007}#notices{color:#8e2c1e;background:#fff2ed;position:sticky;top:0;z-index:2}</style></head><body class="lang_zh logged-in node-admin-zte-network-wizard" data-page="admin-zte-network-wizard">' + body + '</body></html>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
let browser;
let count = 0;
try {
	browser = await chromium.launch({ headless: true, args: [ '--no-sandbox' ] });
	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	const errors = [];
	page.on('pageerror', error => errors.push(error.message));
	if (legacyCss) {
		await page.goto(origin + '/warm');
		await page.reload();
		assert.equal(requests.get('/resources/zte-network-wizard/setup.css'), 1, 'legacy stylesheet must really be served from browser cache');
	}
	async function load({ writable = true, board = 'star,sg350h', pon = false, previous = null, pending = {} } = {}) {
		await page.goto(origin + '/');
		await page.evaluate(async data => {
			String.prototype.format = function(...args) { let i = 0; return this.replace(/%s/g, () => args[i++]); };
			const dom = new Function('domParser', 'return ({' + data.domSource + '})')(new DOMParser());
			const E = dom.create.bind(dom), uci = new Function(data.helperSource + '; return new Cursor()')();
			if (data.previous) uci.data = data.previous;
			uci.pending = data.pending;
			if (data.pon) { uci.add('network', 'interface', 'wan'); Object.assign(uci.data.network.wan, { device: 'pon.41', proto: 'dhcp', password: 'preserve-pon' }); }
			const state = { applies: [], notifications: [], initializations: 0, polls: [] };
			const L = { hasViewPermission: () => data.writable, resource: path => '/resources/' + path, url: path => '#' + path,
				bind: (fn, ctx, ...args) => fn.bind(ctx, ...args) };
			const ui = {
				createHandlerFn: new Function('L', 'return ({' + data.handlerSource + '}).createHandlerFn')(L),
				showModal: (title, children) => { const el = E('div', { 'class': 'fixture-modal', role: 'dialog' }, children); document.body.append(el); },
				hideModal: () => document.querySelector('.fixture-modal')?.remove(),
				addNotification: (title, element) => { state.notifications.push(element.textContent); document.querySelector('#notices').replaceChildren(element); },
				changes: { init: async () => { state.initializations++; }, apply: rollback => state.applies.push(rollback) }
			};
			const devices = Object.fromEntries([ 'lan1', 'lan2', 'lan3', 'lan4', 'eth0' ].map((port, i) => [ port, { link: { carrier: i < 2, speed: 1000, duplex: 'full' } } ]));
			state.devices = devices;
			state.ponStatus = { capable: true, present: true, tx: uci.get('pon', 'main', 'enabled') === '0' ? '0' : '1', running: uci.get('pon', 'main', 'enabled') !== '0', target: uci.get('pon', 'main', 'enabled'), page: true,
				onu_state: 'O5', rx_los: '0', service_ready: '1', authentication: '1', rx_power: '-18.32', tx_power: '2.14', temperature: '46.50' };
			const rpc = { declare: definition => async () => definition.method === 'getBoardJSON' ? { board_name: data.board, model: { name: data.board.includes('sr1010') ? 'ZTE SR1010' : 'STAR SG350H' } } : state.devicesError ? Promise.reject(new Error('unavailable')) : state.devices };
			state.menuStatus = { complete: false, changed: false }; state.menuCalls = 0; state.skipCalls = 0;
			state.skipResult = { code: 0, stdout: JSON.stringify({ complete: false, changed: true, skipped: true }) };
			const fs = { exec: async (path, args) => {
				if (path === '/usr/libexec/zte-network-wizard-menu' && args?.[0] === 'skip') { state.skipCalls++; return state.skipResult; }
				if (path === '/usr/libexec/zte-network-wizard-menu') { state.menuCalls++; return { code: 0, stdout: JSON.stringify(state.menuStatus) }; }
				return { code: 0, stdout: JSON.stringify(state.ponStatus) };
			} };
			const poll = { add: (fn, interval) => state.polls.push({ fn, interval }), remove: fn => { state.polls = state.polls.filter(item => item.fn !== fn); } };
				const config = new Function('baseclass', '_', data.configSource)({ extend: object => object }, text => text);
			const view = new Function('view', 'uci', 'rpc', 'ui', 'fs', 'poll', 'config', 'document', 'E', 'L', '_', data.pageSource)(
				{ extend: object => object }, uci, rpc, ui, fs, poll, config, document, E, L, text => text);
			await view.load(); document.querySelector('#view').append(view.render(), view.addFooter());
			window.fixture = { view, uci, state };
		}, { pageSource, configSource, helperSource, domSource, handlerSource, writable, board, pon, previous, pending });
		await page.locator('.zw-header').waitFor();
		await page.waitForFunction(() => getComputedStyle(document.querySelector('.zw-card')).borderRadius === '12px');
		assert.equal(await page.locator('.zw-version').innerText(), '界面版本 1.4.4-r1');
		assert.equal(await page.locator('.zw-wizard link').getAttribute('href'), '/resources/zte-network-wizard/setup.css?v=1.4.4-r1');
		assert.equal(await page.evaluate(() => {
			const header = document.querySelector('.zw-header').getBoundingClientRect();
			const steps = document.querySelector('.zw-steps').getBoundingClientRect();
			const panel = document.querySelector('#zw-step-0').getBoundingClientRect();
			return window.fixture.view.current.configured || (header.bottom <= steps.top && steps.bottom <= panel.top);
		}), true, 'header, progress and content must not overlap');
	}
	async function next(step) {
		await page.locator('#zw-next').click();
		await page.waitForFunction(step => window.fixture.view.step === step && !document.querySelector('#zw-next').classList.contains('spinning'), step);
	}
	async function confirm() {
		await page.locator('#zw-next').click(); await page.getByRole('dialog').waitFor();
		await page.getByRole('button', { name: '确认并受保护应用', exact: true }).click();
		await page.waitForFunction(() => window.fixture.state.applies.length === 1);
		assert.deepEqual(await page.evaluate(() => window.fixture.state.applies), [ true ]);
	}
	async function screenshot(name) {
		if (!process.env.SCREENSHOT_DIR) return;
		mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true });
		await page.screenshot({ path: resolve(process.env.SCREENSHOT_DIR, name + '.png'), fullPage: true });
	}
	await load();
	assert.equal(await page.locator('#zw-next').isEnabled(), true);
	assert.equal(await page.locator('#zw-proto').inputValue(), 'dhcp');
	assert.equal(await page.locator('#zw-dhcp').isChecked(), false);
	await screenshot('wizard-desktop-scenarios');
	await page.locator('#zw-card-router').click(); await next(1);
	assert.equal(await page.locator('#zw-dhcp').isChecked(), true);
	assert.match(await page.locator('#zw-ports').innerText(), /LAN1\n上联网口/);
	assert.equal(await page.locator('#zw-lan-ip').isVisible(), false);
	assert.equal(await page.locator('#zw-auto-help').isVisible(), true);
	await screenshot('wizard-desktop-settings');
	await next(2); assert.equal(await page.evaluate(() => window.fixture.uci.saves), 0);
	await page.locator('#zw-next').click(); await page.getByRole('dialog').waitFor();
	await page.getByRole('button', { name: '取消', exact: true }).click();
	assert.equal(await page.evaluate(() => window.fixture.uci.saves), 0);
	await page.locator('#zw-back').click(); await page.locator('#zw-advanced summary').click(); await page.locator('#zw-lan-ip').fill('192.168.20.1'); await next(2);
	assert.match(await page.locator('#zw-review').innerText(), /192.168.20.1/);
	await confirm();
	assert.equal(await page.evaluate(() => window.fixture.uci.get('network', 'wan', 'device')), 'lan1');
	assert.deepEqual(await page.evaluate(() => window.fixture.uci.get('network', 'br', 'ports')), [ 'lan2', 'lan3', 'lan4' ]); count++;
	const saved = await page.evaluate(() => window.fixture.uci.data);
	await load({ previous: saved });
	assert.equal(await page.locator('#zw-dashboard').isVisible(), true); assert.equal(await page.locator('#zw-editor').isVisible(), false);
	await screenshot('wizard-desktop-current');
	await page.locator('#zw-switch').click(); await page.locator('#zw-card-pppoe').click(); await next(1);
	await page.locator('#zw-password').fill('abandoned-password');
	await page.locator('#zw-advanced summary').click(); await page.locator('#zw-lan-ip').fill('10.22.33.1');
	await page.locator('#zw-cancel-switch').click(); await page.locator('#zw-switch').click(); await next(1);
	assert.equal(await page.locator('#zw-password').inputValue(), '');
	assert.equal(await page.locator('#zw-lan-ip').inputValue(), '192.168.20.1');
	assert.equal(await page.locator('#zw-advanced').evaluate(element => element.open), false);
	await page.locator('#zw-cancel-switch').click();
	assert.deepEqual(await page.evaluate(() => window.fixture.uci.data), saved); count++;

	await load({ pending: { network: [ [ 'set', 'lan', 'ipaddr', '10.0.0.1' ] ] } });
	assert.equal(await page.locator('#zw-pending').isVisible(), true);
	await next(1); await page.locator('#zw-next').click();
	await page.waitForFunction(() => window.fixture.state.notifications.length > 0);
	assert.match(await page.locator('#notices').innerText(), /未应用/);
	assert.equal(await page.evaluate(() => window.fixture.uci.saves), 0); count++;

	await load(); await page.locator('#zw-card-pppoe').click(); await next(1);
	await page.locator('#zw-username').fill('test-account'); await page.locator('#zw-password').fill('private-pass');
	await next(2); assert.doesNotMatch(await page.locator('#zw-review').innerText(), /private-pass/); await confirm();
	assert.equal(await page.evaluate(() => window.fixture.uci.get('network', 'wan', 'password')), 'private-pass'); count++;

	await load(); await page.locator('#zw-card-router').click(); await next(1);
	await page.locator('#zw-proto').selectOption('static');
	await page.locator('#zw-wan-ip').fill('192.168.1.2'); await page.locator('#zw-wan-gateway').fill('192.168.1.254'); await page.locator('#zw-static-dns').fill('1.1.1.1');
		await page.locator('#zw-advanced summary').click(); await page.locator('#zw-lan-ip').fill('192.168.1.1');
	await page.locator('#zw-next').click(); await page.waitForFunction(() => window.fixture.state.notifications.length > 0);
	assert.match(await page.locator('#notices').innerText(), /重叠/); assert.equal(await page.evaluate(() => window.fixture.uci.saves), 0);
	await page.locator('#zw-lan-ip').fill('192.168.10.1'); await next(2); await confirm();
	assert.equal(await page.evaluate(() => window.fixture.uci.get('network', 'wan', 'ipaddr')), '192.168.1.2/24'); count++;

	await load(); await page.locator('#zw-card-relay').click(); await next(1);
	await page.locator('#zw-advanced summary').click(); await page.locator('#zw-relay-gateway').fill('10.10.10.1'); await page.locator('#zw-next').click();
	await page.waitForFunction(() => window.fixture.state.notifications.length > 0); assert.match(await page.locator('#notices').innerText(), /同一网段/);
	await page.locator('#zw-relay-ip').fill('10.10.10.2'); await page.locator('#zw-relay-dns').fill('10.10.10.1'); await next(2); await confirm();
	assert.equal(await page.evaluate(() => window.fixture.uci.get('dhcp', 'lan', 'ignore')), '1');
	assert.equal(await page.evaluate(() => window.fixture.uci.get('dhcp', 'lan', 'ra')), 'disabled'); count++;

	await load({ pon: true }); await next(1);
	assert.equal(await page.locator('#zw-pon-loid').inputValue(), 'keep-registration');
	assert.equal(await page.locator('#zw-pon-password').inputValue(), '');
	assert.equal(await page.locator('#zw-pon-registration').inputValue(), '');
	await page.locator('#zw-pon-mode').selectOption('gpon'); await page.locator('#zw-pon-loid').fill('sample-loid');
	await page.locator('#zw-pon-password').fill('sample-123'); await page.locator('#zw-pon-registration').fill('hex:01020304');
	assert.deepEqual(await page.evaluate(() => window.fixture.state.polls.map(item => item.interval)), [ 5 ]);
	await page.evaluate(async () => {
		const { state } = window.fixture;
		state.devices.lan1.link = { carrier: false, speed: 1000, duplex: 'full' };
		state.ponStatus.rx_power = '-21.5'; await state.polls[0].fn();
	});
	assert.match(await page.locator('#zw-ports .zw-port').first().innerText(), /未连接/);
	assert.doesNotMatch(await page.locator('#zw-ports .zw-port').first().innerText(), /1000/);
	assert.match(await page.locator('#zw-setup-pon').innerText(), /-21.50 dBm/);
	assert.equal(await page.locator('#zw-pon-password').inputValue(), 'sample-123');
	assert.equal(await page.locator('#zw-pon-loid').inputValue(), 'sample-loid');
	assert.equal(await page.evaluate(() => window.fixture.uci.saves), 0); count++;
	await screenshot('wizard-desktop-optical'); await next(2);
	assert.doesNotMatch(await page.locator('#zw-review').innerText(), /sample-123|hex:01020304/);
	await page.locator('#zw-next').click(); await page.getByRole('dialog').waitFor();
	assert.doesNotMatch(await page.getByRole('dialog').innerText(), /sample-123|hex:01020304/);
	await page.getByRole('button', { name: '确认并受保护应用', exact: true }).click();
	await page.waitForFunction(() => window.fixture.state.applies.length === 1);
	assert.deepEqual(await page.evaluate(() => window.fixture.state.applies), [ true ]);
	assert.equal(await page.locator('#zw-pon-password').inputValue(), '');
	assert.equal(await page.locator('#zw-pon-registration').inputValue(), '');
	assert.equal(await page.evaluate(() => window.fixture.uci.get('pon', 'main', 'mode')), 'gpon');
	assert.equal(await page.evaluate(() => window.fixture.uci.get('pon', 'main', 'loid')), 'sample-loid');
	assert.equal(await page.evaluate(() => window.fixture.uci.get('pon', 'main', 'loid_password')), 'sample-123');
	assert.equal(await page.evaluate(() => window.fixture.uci.get('pon', 'main', 'registration_id')), 'hex:01020304');
	assert.equal(await page.evaluate(() => window.fixture.uci.get('network', 'wan', 'password')), 'preserve-pon');
	assert.deepEqual(await page.evaluate(() => window.fixture.uci.get('network', 'br', 'ports')), [ 'lan1', 'lan2', 'lan3', 'lan4' ]); count++;
	const optical = await page.evaluate(() => window.fixture.uci.data);
	await load({ previous: optical }); await screenshot('wizard-desktop-optical-current');
	assert.equal(await page.evaluate(() => {
		const ports = document.querySelector('.zw-current-wiring').getBoundingClientRect();
		const pon = document.querySelector('.zw-dashboard-grid > .zw-live').getBoundingClientRect();
		const metrics = document.querySelectorAll('#zw-current-pon .zw-metric');
		return ports.right <= pon.left && Math.abs(ports.top - pon.top) < 1 && metrics[6].getBoundingClientRect().width > metrics[0].getBoundingClientRect().width * 1.8;
	}), true, 'desktop dashboard has aligned columns and a full-width final metric');
	assert.match(await page.locator('#zw-current-count').innerText(), /2 \/ 4 个网口已连接/); count++;
	await page.evaluate(() => {
		const { view } = window.fixture;
		window.restorePonRead = view.readPonStatus;
		view.readPonStatus = () => new Promise(resolve => { window.finishPonRead = resolve; });
	});
	await page.locator('#zw-current-refresh').click();
	assert.equal(await page.locator('#zw-current-refresh').isDisabled(), true);
	assert.match(await page.locator('#zw-current-time').innerText(), /正在读取/);
	await page.evaluate(() => {
		window.finishPonRead(window.fixture.state.ponStatus);
		window.fixture.view.readPonStatus = window.restorePonRead;
	});
	await page.waitForFunction(() => !document.querySelector('#zw-current-refresh').disabled);
	assert.match(await page.locator('#zw-current-time').innerText(), /最近检查 \d{2}:\d{2}:\d{2}/);
	assert.equal(await page.evaluate(() => window.fixture.uci.saves), 0); count++;
	assert.equal(await page.locator('#zw-dashboard a[href="#admin/network/zte-pon/config"]').isVisible(), false);
	await page.locator('#zw-dashboard .zw-pon-more summary').click();
	assert.equal(await page.locator('#zw-dashboard a[href="#admin/network/zte-pon/config"]').isVisible(), true);
	await page.locator('#zw-dashboard .zw-pon-more summary').click();
	await page.evaluate(async () => {
		const { state } = window.fixture;
		state.ponStatus.rx_los = '1'; state.ponStatus.authentication = '3'; await state.polls[0].fn();
	});
	assert.equal(await page.locator('#zw-current-pon .zw-metric-warning').count(), 2);
	assert.match(await page.locator('#zw-current-pon').innerText(), /丢失（LOS）/);
	await page.evaluate(async () => {
		const { state } = window.fixture;
		state.devicesError = true; state.ponStatus = {}; await state.polls[0].fn();
	});
	assert.equal(await page.locator('#zw-current-pon .zw-metric-warning').count(), 0);
	assert.match(await page.locator('#zw-current-count').innerText(), /0 \/ 4.*4 个未知/);
	assert.match(await page.locator('#zw-current-ports').innerText(), /链路未知/);
	assert.doesNotMatch(await page.locator('#zw-current-pon').innerText(), /O5|认证成功|-18.32/);
	assert.match(await page.locator('#zw-current-pon').innerText(), /未知/); count++;
	await page.locator('#zw-edit-pon').click();
	assert.equal(await page.locator('#zw-step-1').isVisible(), true);
	assert.equal(await page.locator('#zw-pon-loid').inputValue(), 'sample-loid');
	assert.equal(await page.locator('#zw-pon-password').inputValue(), '');
	await page.locator('#zw-pon-password').fill('abandoned'); await page.locator('#zw-pon-loid').fill('not-saved');
	await page.locator('#zw-cancel-switch').click(); await page.locator('#zw-edit-pon').click();
	assert.equal(await page.locator('#zw-pon-password').inputValue(), '');
	assert.equal(await page.locator('#zw-pon-loid').inputValue(), 'sample-loid');
	assert.deepEqual(await page.evaluate(() => window.fixture.uci.data), optical); count++;

	await load({ board: 'zte,zx279133-sr1010' }); await page.locator('#zw-card-router').click(); await next(1);
	assert.match(await page.locator('#zw-ports').innerText(), /WAN \/ eth0\n上联网口/);
	assert.match(await page.locator('#zw-ports').innerText(), /LAN1\n内网口/); await next(2); await confirm(); count++;

	await load({ writable: false }); await next(1); await page.locator('#zw-next').click();
	await page.waitForFunction(() => window.fixture.view.step === 2);
	await page.waitForFunction(() => !document.querySelector('#zw-next').classList.contains('spinning'));
	assert.equal(await page.locator('#zw-next').isDisabled(), true);
	assert.equal(await page.evaluate(() => window.fixture.uci.saves), 0);
	assert.equal(await page.locator('#zw-skip').isDisabled(), true); count++;

	await load();
	const beforeSkip = await page.evaluate(() => window.fixture.uci.data);
	await page.locator('#zw-skip').click(); await page.getByRole('dialog').waitFor();
	assert.match(await page.getByRole('dialog').innerText(), /不会修改网络、防火墙或 PON/);
	await page.getByRole('button', { name: '取消', exact: true }).click();
	assert.equal(await page.evaluate(() => window.fixture.state.skipCalls), 0);
	assert.equal(await page.locator('#zw-skip').isEnabled(), true);
	await page.locator('#zw-skip').click();
	await page.getByRole('button', { name: '确认跳过并隐藏', exact: true }).click();
	await page.waitForURL('**/#admin/status/overview');
	assert.equal(await page.evaluate(() => window.fixture.state.skipCalls), 1);
	assert.equal(await page.evaluate(() => window.fixture.uci.saves), 0);
	assert.deepEqual(await page.evaluate(() => window.fixture.state.applies), []);
	assert.deepEqual(await page.evaluate(() => window.fixture.uci.data), beforeSkip); count++;

	await load();
	await page.evaluate(() => { window.fixture.state.skipResult = { code: 0, stdout: '{"pending":true}' }; });
	await page.locator('#zw-skip').click();
	await page.getByRole('button', { name: '确认跳过并隐藏', exact: true }).click();
	await page.waitForFunction(() => window.fixture.state.notifications.length > 0);
	assert.match(await page.locator('#notices').innerText(), /网络正在应用/);
	assert.equal(await page.evaluate(() => location.hash), '');
	assert.equal(await page.locator('#zw-skip').isEnabled(), true);
	assert.equal(await page.evaluate(() => window.fixture.uci.saves), 0);
	await page.evaluate(() => { window.fixture.state.skipResult = { code: 0, stdout: '{"skipped":true}' }; });
	await page.locator('#zw-skip').click();
	await page.getByRole('button', { name: '确认跳过并隐藏', exact: true }).click();
	await page.waitForURL('**/#admin/status/overview');
	assert.equal(await page.evaluate(() => window.fixture.state.skipCalls), 2); count++;

	await page.setViewportSize({ width: 320, height: 740 }); await load();
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
	await page.locator('#zw-skip').click();
	assert.equal(await page.evaluate(() => {
		const modal = document.querySelector('[role=dialog]');
		return document.documentElement.scrollWidth <= innerWidth && modal.scrollWidth <= modal.clientWidth;
	}), true, 'skip controls and confirmation fit a 320px screen');
	await page.getByRole('button', { name: '取消', exact: true }).click(); count++;

	await page.setViewportSize({ width: 390, height: 844 }); await load(); await screenshot('wizard-mobile-scenarios');
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
	await page.locator('#zw-card-relay').click(); await next(1); await page.locator('#zw-relay-ip').fill('10.10.10.2'); await page.locator('#zw-advanced summary').click(); await page.locator('#zw-relay-gateway').fill('10.10.10.1');
	await page.locator('#zw-advanced summary').click();
	await screenshot('wizard-mobile-settings');
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
	await next(2); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true); count++;
	await load({ pon: true }); await next(1); await screenshot('wizard-mobile-optical');
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
	await load({ previous: optical }); await screenshot('wizard-mobile-optical-current');
	assert.equal(await page.evaluate(() => {
		const action = document.querySelector('#zw-switch').getBoundingClientRect();
		const ports = document.querySelector('.zw-current-wiring').getBoundingClientRect();
		const pon = document.querySelector('.zw-dashboard-grid > .zw-live').getBoundingClientRect();
		return action.bottom < innerHeight && action.bottom < ports.top && ports.bottom <= pon.top;
	}), true, 'mobile mode action is above status panels and visible without scrolling');
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true); count++;
	await page.setViewportSize({ width: 320, height: 740 }); await load({ pon: true }); await next(1);
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
	await load({ previous: optical });
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true); count++;
	for (const width of [ 768, 900, 1024 ]) {
		await page.setViewportSize({ width, height: 900 }); await load({ previous: optical });
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `dashboard at ${width}px`);
		await page.locator('#zw-edit-pon').click();
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `settings at ${width}px`);
	}
	count++;
	for (const width of [ 1920, 2315 ]) {
		await page.setViewportSize({ width, height: 1103 }); await load({ previous: optical });
		assert.equal(await page.evaluate(() => {
			const wizard = document.querySelector('#view > .zw-wizard').getBoundingClientRect();
			const parent = document.querySelector('#view').getBoundingClientRect();
			return wizard.width <= 1200 && Math.abs((wizard.left + wizard.right) - (parent.left + parent.right)) < 2 && getComputedStyle(document.querySelector('.zw-dashboard-grid')).display === 'grid' && getComputedStyle(document.querySelector('.zw-link i')).width === '8px' && getComputedStyle(document.querySelector('.zw-metric')).borderTopWidth === '1px';
		}), true, `centered, fully styled dashboard at ${width}px`);
		if (width === 2315) await screenshot('wizard-wide-optical-current');
		await page.locator('#zw-edit-pon').click();
		assert.equal(await page.evaluate(() => {
			const wizard = document.querySelector('#view > .zw-wizard').getBoundingClientRect();
			const footer = document.querySelector('#zw-actions').getBoundingClientRect();
			return Math.abs(wizard.left - footer.left) < 1 && Math.abs(wizard.right - footer.right) < 1;
		}), true, 'footer aligns with the wizard on a wide screen');
	}
	count++;
	if (legacyCss) {
		assert.equal(requests.get('/resources/zte-network-wizard/setup.css'), 1);
		assert.equal(requests.get('/resources/zte-network-wizard/setup.css?v=1.4.4-r1'), 1, 'versioned CSS bypasses old cache and is itself cacheable');
		await page.goto(origin + '/warm-js');
		await page.reload();
		assert.equal(requests.get('/resources/view/zte-network-wizard/setup.js?v=firmware'), 1);
		assert.equal(requests.get('/resources/zte-network-wizard/config.js?v=firmware'), 1);
		await page.goto(origin + '/');
		assert.equal(await page.evaluate(async data => {
			String.prototype.format = function(...args) { let i = 0; return this.replace(/%[sd]/g, () => args[i++]); };
			const Class = { isSubclass: value => !!value };
			const env = { base_url: '/resources', resource_version: 'firmware' };
			const classes = Object.fromEntries([ 'baseclass', 'view', 'uci', 'rpc', 'fs', 'ui', 'poll' ].map(name => [ name, { extend: object => { function Module() {} Object.assign(Module.prototype, object); return Module; }, declare: () => () => {}, exec() {} } ]));
			const Request = { get: async url => { const response = await fetch(url); const body = await response.text(); return { ok: response.ok, text: () => body, url }; } };
			const LuCI = function() {};
			LuCI.prototype = { raise: (...args) => { throw new Error(args.join(' ')); }, error: (...args) => { throw new Error(args.join(' ')); } };
			const loader = new Function('env', 'classes', 'Request', 'Class', 'LuCI', 'toCamelCase', 'return ({' + data.loaderSource + '}).require')(env, classes, Request, Class, LuCI, value => value);
			LuCI.prototype.require = loader;
			const L = LuCI.prototype;
			window._ = text => text;
			const view = await L.require('view.zte-network-wizard.setup-1_4_4-r1');
			return typeof view.render === 'function' && !window.legacyWizard;
		}, { loaderSource }), true, 'pinned LuCI loader bypasses cached legacy scripts with a versioned view and dependency');
		assert.equal(requests.get('/resources/view/zte-network-wizard/setup-1_4_4-r1.js?v=firmware'), 1);
		assert.equal(requests.get('/resources/zte-network-wizard/config-1_4_4-r1.js?v=firmware'), 1);
		count += 2;
	}
	for (const status of [ 200, 204, 500 ]) {
		await load();
		const before = await page.evaluate(() => fixture.state.menuCalls);
		const result = await page.evaluate(async data => {
			const state = fixture.state;
			state.menuStatus = { pending: true };
			const timers = new Set();
			const fakeWindow = { location: { href: location.href }, clearTimeout: id => clearTimeout(id),
				setTimeout: (fn, delay) => { const id = setTimeout(fn, delay); timers.add(id); return id; } };
			const L = { env: { apply_holdoff: 0, apply_timeout: 1, apply_display: 10, apply_rollback: 0.12 }, url: (...parts) => parts.join('/') };
			const request = { request: async path => {
				state.httpCalls ??= []; state.httpCalls.push(path);
				const confirm = path.endsWith('/confirm');
				const response = await fetch('/uci-result?status=' + (confirm ? data.status : 200));
				if (confirm && response.ok) state.menuStatus = { complete: true, changed: true };
				return { status: response.status, json: () => ({ token: 'fixture-token' }) };
			} };
			function UI() {}
			const changes = new Function('UI', 'L', 'request', 'window', 'E', '_', 'return ({' + data.source + '})')(UI, L, request, fakeWindow, () => document.createElement('p'), text => text);
			Object.assign(changes, { displayStatus() {}, setIndicator() {}, rollback() { state.rolledBack = true; }, checkConnectivityAffected: async () => false });
			const originalConfirm = changes.confirm;
			changes.confirm = function(checked, deadline) { state.deadline = deadline; state.started = Date.now(); return originalConfirm.call(this, checked, deadline); };
			UI.prototype.changes = changes;
			changes.apply(true);
			await new Promise(resolve => setTimeout(resolve, 1200));
			for (const id of timers) clearTimeout(id);
			await fixture.view.menuUpdate;
			return { calls: state.menuCalls, rollback: !!state.rolledBack, href: location.hash, http: state.httpCalls, deadline: state.deadline, started: state.started, now: Date.now() };
		}, { status, source: [ 'apply', 'confirm' ].map(name => method(uiSource, name)).join(',\n') });
		assert.equal(result.calls, before + (status === 500 ? 0 : 1), 'only successful confirm emits completion');
		assert.equal(result.rollback, status === 500, JSON.stringify({ status, result }));
		assert.equal(result.href, status === 500 ? '' : '#admin/network/zte-network-wizard');
		assert.ok(result.http.includes('admin/uci/apply_rollback'));
		assert.ok(result.http.includes('admin/uci/confirm'));
		count++;
	}
	await load();
	assert.equal(await page.evaluate(async source => {
		const before = fixture.state.menuCalls;
		function UI() {}
		const E = (tag, attrs, children) => ({ tag, ...attrs, children });
		const changes = new Function('UI', 'L', 'request', 'window', 'E', '_', 'return ({' + source + '})')(UI,
			{ env: {}, url: (...parts) => parts.join('/') }, { request: () => { throw new Error('cancel must not send apply'); } }, window, E, text => text);
		Object.assign(changes, { checkConnectivityAffected: async () => 'lan', displayStatus: (kind, elements) => {
			if (kind === 'warning') elements[2].children[0].click();
		} });
		UI.prototype.changes = changes;
		changes.apply(true);
		await new Promise(resolve => setTimeout(resolve, 20));
		return fixture.state.menuCalls === before;
	}, method(uiSource, 'apply')), true);
	count++;
	assert.deepEqual(errors, []);
	console.log(`Browser: ${count} scenarios passed using pinned LuCI DOM + event handler and ${theme ? 'Design' : 'fixture'} CSS; no page errors`);
} finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
