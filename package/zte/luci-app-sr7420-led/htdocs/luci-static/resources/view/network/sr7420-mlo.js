'use strict';
'require view';
'require rpc';
'require ui';

/*
 * SR7420 MLO (Multi-Link Operation) hot switch.
 *
 * The page only calls /usr/libexec/rpcd/luci.sr7420-mlo, which in turn calls
 * /usr/sbin/sr7420-mlo.  Nothing here writes /etc/config/wireless directly:
 * the CLI is the single source of truth and performs "wifi reload" so the
 * change is applied without rebooting the device.
 */

var callStatus = rpc.declare({
	object: 'luci.sr7420-mlo',
	method: 'status',
	expect: { '': {} }
});

var callSet = rpc.declare({
	object: 'luci.sr7420-mlo',
	method: 'set',
	params: [ 'enable', 'reload' ],
	expect: { '': {} }
});

function asList(value) {
	if (!value)
		return [];

	return (value instanceof Array) ? value : [ value ];
}

return view.extend({
	load: function() {
		return callStatus().then(function(status) {
			return { status: status || {} };
		}).catch(function(err) {
			return {
				status: {},
				error: (err && err.message) ? err.message : String(err)
			};
		});
	},

	notifyError: function(err) {
		ui.addNotification(null, E('p', {},
			_('Operation failed: ') + ((err && err.message) ? err.message : String(err))), 'danger');
	},

	handleApply: function() {
		var input = document.getElementById('mlo-enable');
		var enable = input && input.checked ? 1 : 0;

		return callSet(enable, 1).then(function(res) {
			if (!res || res.ok !== 1)
				throw new Error((res && res.message) ? res.message : _('Failed to save MLO settings'));

			ui.addNotification(null, E('p', {},
				enable ? _('MLO enabled; reloading WiFi (about 3 seconds, clients will briefly reconnect)')
				       : _('MLO disabled; reloading WiFi (about 3 seconds, clients will briefly reconnect)')),
				'info');

			window.setTimeout(function() { location.reload(); }, 3500);
		}).catch(this.notifyError);
	},

	handleRefresh: function() {
		location.reload();
	},

	renderStatus: function(status) {
		var radios = asList(status.radios);
		var mld = asList(status.mld);
		var anyMlo = false;
		var i;

		for (i = 0; i < radios.length; i++)
			if (radios[i] && radios[i].mlo == 1)
				anyMlo = true;

		var state;

		if (status.configured != 1)
			state = _('No AP wifi-iface found for radio0/radio1 (is /etc/config/wireless generated?)');
		else if (status.enabled == 1)
			state = _('On (2.4G + 5G form an MLD; clients can use both links)');
		else if (anyMlo)
			state = _('Partially on (only some radios have mlo=1; re-apply once)');
		else
			state = _('Off (plain 2.4G / 5G dual-band APs)');

		var rows = [
			E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td', 'data-title': _('MLO state') }, state)
			]),
			E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td', 'data-title': _('MLD interfaces') },
					mld.length ? mld.join('、') : _('None (MLO off or reload not finished)'))
			]),
			E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td', 'data-title': 'wifi reload' },
					status.wifi_available == 1 ? _('Available (/sbin/wifi)')
					                           : _('Unavailable: wifi command not found; cannot apply without reboot'))
			])
		];

		for (i = 0; i < radios.length; i++) {
			var r = radios[i] || {};
			var selfText = !r.present ? _('Not configured')
				: (r.mlo == 1 ? _('On (mlo=1)') : _('Off (mlo=0)'));

			rows.push(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td', 'data-title': r.radio || 'radio' },
					(r.radio || '-') + '：' + selfText +
					(r.present && r.section ? '（wireless.' + r.section + '.mlo）' : ''))
			]));
		}

		var children = [
			E('h3', {}, _('Status')),
			E('table', { 'class': 'table' }, rows)
		];

		if (status.wifi_available != 1 || status.configured != 1)
			children.push(E('p', { 'class': 'alert-message warning' },
				status.configured != 1
					? _('No usable radio0/radio1 AP configuration found; create 2.4G/5G APs under Network → Wireless first.')
					: _('This image lacks the wifi command, so MLO changes cannot be reloaded live; check that wifi-scripts is installed.')));

		if (status.enabled == 1)
			children.push(E('p', {}, _('Clients should now see MLD APs named ap-mld0 / ap-mld1 and can connect over both 2.4G and 5G links.')));
		else if (status.configured == 1)
			children.push(E('p', {}, _('When MLO is off, the plain 2.4G and 5G APs return; driver-level MLO support remains available and can be re-enabled at any time.')));

		return E('div', { 'class': 'cbi-section' }, children);
	},

	render: function(data) {
		var status = data.status || {};

		var children = [
			E('h2', {}, _('SR7420 MLO switch')),
			E('div', { 'class': 'cbi-map-descr' },
				_('MLO (Multi-Link Operation) groups the 2.4 GHz and 5 GHz APs into one MLD; ') +
				_('Clients can use both links simultaneously. The switch writes to /etc/config/wireless ') +
				'wireless.default_radio0.mlo / wireless.default_radio1.mlo，' +
				_('and applies it live via wifi reload (no reboot required).'))
		];

		if (data.error)
			children.push(E('p', { 'class': 'alert-message warning' },
				_('Failed to read MLO state: ') + data.error +
				_(' (confirm sr7420-led and rpcd are installed and /usr/sbin/sr7420-mlo exists)')));

		children.push(this.renderStatus(status));

		children.push(E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Switch')),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Enable MLO')),
				E('div', { 'class': 'cbi-value-field' }, [
					E('input', {
						'id': 'mlo-enable',
						'type': 'checkbox',
						'checked': (status.enabled == 1) ? 'checked' : null
					}),
					_(' 2.4G + 5G dual-link (uncheck for plain dual-band AP)')
				])
			]),
			E('div', { 'class': 'cbi-page-actions' }, [
				E('button', {
					'class': 'btn cbi-button cbi-button-apply important',
					'click': ui.createHandlerFn(this, 'handleApply')
				}, _('Apply and reload')),
				' ',
				E('button', {
					'class': 'btn cbi-button',
					'click': ui.createHandlerFn(this, 'handleRefresh')
				}, _('Refresh'))
			])
		]));

		children.push(E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Notes')),
			E('ul', {}, [
				E('li', {}, _('Switching only affects the hostapd layer (whether MLD APs are created) and does not reboot the device; wifi reload usually takes about 3 seconds.')),
				E('li', {}, _('Clients briefly disconnect and reconnect during the switch; established MLO sessions drop once.')),
				E('li', {}, _('If MLO causes client compatibility issues, turn it off to return to plain dual-band without reflashing.')),
				E('li', {}, _('CLI equivalent: sr7420-mlo status / on / off / toggle; ') +
					_('After changing, use sr7420-mlo status json to check whether ap-mld* interfaces appeared.'))
			])
		]));

		return E('div', { 'class': 'cbi-map' }, children);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
