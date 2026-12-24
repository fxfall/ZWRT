'use strict';
'require baseclass';
'require rpc';

var callNpuStatus = rpc.declare({
	object: 'luci.zte-npu-status',
	method: 'status'
});

function fmtNum(n) {
	n = Number(n) || 0;
	if (n >= 1e9) return (n / 1e9).toFixed(2) + 'G';
	if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
	if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
	return String(n);
}

return baseclass.extend({
	title: _('NPU Offload'),

	load: function() {
		return L.resolveDefault(callNpuStatus(), {});
	},

	render: function(data) {
		if (!L.isObject(data) || (!data.flows && !data.woe))
			return null;

		var flows = data.flows || {};
		var tm = data.tm || {};
		var woe = data.woe || {};
		var reorder = data.reorder || {};

		var fwdText = flows.available
			? '%s · %d HW flows (%d↑ / %d↓) · %s pkts fwd'.format(
				data.fnoffload_loaded ? _('Active') : _('Standby'),
				flows.total || 0,
				flows.up || 0,
				flows.down || 0,
				fmtNum(tm.out_fwd || 0)
			)
			: _('Unavailable');

		var woeText = _('Unavailable');
		if (woe.available && Array.isArray(woe.bands) && woe.bands.length) {
			var allOn = true;
			var labels = [];
			var totalHeals = 0, totalErr = woe.tkpla_err || 0;
			for (var i = 0; i < woe.bands.length; i++) {
				var b = woe.bands[i];
				if (!b.enabled) allOn = false;
				labels.push('%s (%s)'.format(b.name.toUpperCase(), b.band.replace(' GHz', 'G')));
				totalHeals += (b.heals || 0);
				totalErr += (b.bad_didx || 0) + (b.dup_free || 0);
			}
			var stateStr = allOn ? _('Active') : _('Partial');
			woeText = '%s %s · %d err / %d heals'.format(labels.join(' & '), stateStr, totalErr, totalHeals);
			if (reorder.available)
				woeText += ' · %d BA'.format(reorder.active_sessions || 0);
		}

		var rows = [
			[ _('NPU Forwarding'), fwdText ],
			[ _('Wi-Fi WOE / BA'), woeText ]
		];

		var table = E('table', { 'class': 'table' });
		for (var r = 0; r < rows.length; r++) {
			table.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'width': '33%' }, [ rows[r][0] ]),
				E('td', { 'class': 'td left' }, [ rows[r][1] ])
			]));
		}

		return table;
	}
});
