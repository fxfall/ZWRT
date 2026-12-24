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
		var thermal = data.thermal || {};

		var npuSummary = flows.available
			? '%s · %d HW flows (%d up / %d down) · %s pkts fwd'.format(
				data.fnoffload_loaded ? _('Active') : _('Standby'),
				flows.total || 0,
				flows.up || 0,
				flows.down || 0,
				fmtNum(tm.out_fwd || 0)
			)
			: _('Unavailable');

		var woeSummary = _('Unavailable');
		if (woe.available && Array.isArray(woe.bands) && woe.bands.length) {
			var parts = [];
			var totalHeals = 0, totalErr = woe.tkpla_err || 0;
			for (var i = 0; i < woe.bands.length; i++) {
				var b = woe.bands[i];
				parts.push('%s (%s): %s'.format(
					b.name.toUpperCase(),
					b.band,
					b.enabled ? _('Active') : _('Off')
				));
				totalHeals += (b.heals || 0);
				totalErr += (b.bad_didx || 0) + (b.dup_free || 0);
			}
			woeSummary = parts.join(' · ') + ' · %d err / %d heals'.format(totalErr, totalHeals);
		}

		var reoSummary = reorder.available
			? '%d / %d active BA sessions · %s BAR'.format(
				reorder.active_sessions || 0,
				reorder.total_slots || 0,
				fmtNum(reorder.bar_traps || 0)
			)
			: _('Unavailable');

		var rows = [
			[ _('Hardware Forwarding'), npuSummary ],
			[ _('Wi-Fi WOE Offload'), woeSummary ],
			[ _('HW BA Reorder'), reoSummary ]
		];

		if (thermal.available) {
			var tempC = ((thermal.temp_mc || 0) / 1000).toFixed(1) + ' °C';
			var freqM = thermal.cpu_freq_khz ? (Math.round(thermal.cpu_freq_khz / 1000) + ' MHz') : '';
			var cool = thermal.cooling_type
				? '%s (%d/%d)'.format(thermal.cooling_type, thermal.cooling_cur || 0, thermal.cooling_max || 0)
				: '';
			var tParts = [ tempC ];
			if (freqM) tParts.push(freqM);
			if (cool) tParts.push(cool);
			rows.push([ _('SoC Thermal / CPUFreq'), tParts.join(' · ') ]);
		}

		var table = E('table', { 'class': 'table' });
		for (var r = 0; r < rows.length; r++) {
			table.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'width': '33%' }, [ rows[r][0] ]),
				E('td', { 'class': 'td left' }, [ rows[r][1] ])
			]));
		}

		return E('div', {}, [
			table,
			E('div', { 'style': 'margin-top:6px;text-align:right;' }, [
				E('a', { 'class': 'btn cbi-button', 'href': L.url('admin', 'status', 'npu-offload') }, [
					_('Details') + ' »'
				])
			])
		]);
	}
});
