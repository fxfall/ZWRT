'use strict';
'require view';
'require dom';
'require poll';
'require rpc';

var callNpuStatus = rpc.declare({
	object: 'luci.zte-npu-status',
	method: 'status'
});

function fmtNum(n) {
	n = Number(n) || 0;
	return n.toLocaleString();
}

function fmtBytes(b) {
	b = Number(b) || 0;
	if (b >= 1099511627776) return (b / 1099511627776).toFixed(2) + ' TiB';
	if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GiB';
	if (b >= 1048576) return (b / 1048576).toFixed(2) + ' MiB';
	if (b >= 1024) return (b / 1024).toFixed(1) + ' KiB';
	return b + ' B';
}

function kvTable(rows) {
	var table = E('table', { 'class': 'table' });
	for (var i = 0; i < rows.length; i++) {
		table.appendChild(E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left', 'width': '33%' }, [ rows[i][0] ]),
			E('td', { 'class': 'td left' }, [ rows[i][1] ])
		]));
	}
	return table;
}

function buildContent(data) {
	data = L.isObject(data) ? data : {};
	var flows = data.flows || {};
	var tm = data.tm || {};
	var woe = data.woe || {};
	var reorder = data.reorder || {};
	var thermal = data.thermal || {};

	var sections = [];

	/* 1. NPU Hardware Flowtable & Forwarding */
	var flowRows = [
		[ _('Flowtable Offload'), data.fnoffload_loaded ? _('Active') : _('Inactive') ],
		[ _('Active HW Flows'), flows.available
			? '%d total (%d up / %d down)'.format(flows.total || 0, flows.up || 0, flows.down || 0)
			: _('Unavailable') ],
		[ _('Active Flow Counters'), flows.available
			? '%s packets / %s'.format(fmtNum(flows.stat_packets), fmtBytes(flows.stat_bytes))
			: _('Unavailable') ],
		[ _('NPU Forwarded Packets'), tm.available
			? 'In: %s · Out: %s'.format(fmtNum(tm.in_fwd), fmtNum(tm.out_fwd))
			: _('Unavailable') ],
		[ _('NPU TM Drops'), tm.available
			? 'In drop: %s · Out drop: %s · QMG enq drop: %s · BMU bp_fail: %s'.format(
				fmtNum(tm.in_drop), fmtNum(tm.out_drop), fmtNum(tm.qmg_enq_drop), fmtNum(tm.bp_fail)
			)
			: _('Unavailable') ]
	];
	sections.push(E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, [ _('NPU Hardware Forwarding') ]),
		kvTable(flowRows)
	]));

	/* 2. Wi-Fi WOE 0-CPU Offload */
	var woeTable = E('table', { 'class': 'table' }, [
		E('tr', { 'class': 'tr table-titles' }, [
			E('th', { 'class': 'th' }, [ _('Engine') ]),
			E('th', { 'class': 'th' }, [ _('Band') ]),
			E('th', { 'class': 'th' }, [ _('State') ]),
			E('th', { 'class': 'th' }, [ _('RX Slab Avail') ]),
			E('th', { 'class': 'th' }, [ _('RX Pop / Rec') ]),
			E('th', { 'class': 'th' }, [ _('TX / RX IRQs') ]),
			E('th', { 'class': 'th' }, [ _('Heals / Err') ])
		])
	]);
	if (woe.available && Array.isArray(woe.bands) && woe.bands.length) {
		for (var i = 0; i < woe.bands.length; i++) {
			var b = woe.bands[i];
			var errs = (b.bad_didx || 0) + (b.dup_free || 0) + (b.slab_empty || 0);
			woeTable.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td' }, [ b.name.toUpperCase() ]),
				E('td', { 'class': 'td' }, [ b.band ]),
				E('td', { 'class': 'td' }, [ b.enabled ? _('Active') : _('Disabled') ]),
				E('td', { 'class': 'td' }, [ '%d / %d'.format(b.slab_avail || 0, b.slab_slots || 0) ]),
				E('td', { 'class': 'td' }, [ '%s / %s'.format(fmtNum(b.slab_pop), fmtNum(b.slab_rec)) ]),
				E('td', { 'class': 'td' }, [ '%s / %s'.format(fmtNum(b.tx_irqs), fmtNum(b.rx_irqs)) ]),
				E('td', { 'class': 'td' }, [ '%d / %d'.format(b.heals || 0, errs) ])
			]));
		}
	} else {
		woeTable.appendChild(E('tr', { 'class': 'tr placeholder' }, [
			E('td', { 'class': 'td' }, [ _('WOE telemetry unavailable') ])
		]));
	}
	sections.push(E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, [ _('Wi-Fi WOE 0-CPU Offload') ]),
		woeTable
	]));

	/* 3. Hardware BA Reorder */
	var reoRows = [
		[ _('Active HW BA Sessions'), reorder.available
			? '%d / %d slots'.format(reorder.active_sessions || 0, reorder.total_slots || 0)
			: _('Unavailable') ],
		[ _('BAR Traps'), reorder.available ? fmtNum(reorder.bar_traps) : _('Unavailable') ],
		[ _('Stuck Reorder Flags (9/11)'), reorder.available ? fmtNum(reorder.stuck_flags) : _('Unavailable') ]
	];
	sections.push(E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, [ _('Hardware BA Reorder') ]),
		kvTable(reoRows)
	]));

	/* 4. SoC Thermal & CPUFreq */
	var thermRows = thermal.available ? [
		[ _('SoC Temperature'), ((thermal.temp_mc || 0) / 1000).toFixed(1) + ' °C' ],
		[ _('Thermal Trips'), (thermal.trip_passive_mc && thermal.trip_critical_mc)
			? 'Passive: %d °C · Critical: %d °C'.format(
				Math.round(thermal.trip_passive_mc / 1000),
				Math.round(thermal.trip_critical_mc / 1000)
			)
			: _('Not configured') ],
		[ _('Cooling Device'), thermal.cooling_type
			? '%s (state %d / %d)'.format(thermal.cooling_type, thermal.cooling_cur || 0, thermal.cooling_max || 0)
			: _('None') ],
		[ _('CPU Frequency'), thermal.cpu_freq_khz
			? '%d MHz (%s)'.format(Math.round(thermal.cpu_freq_khz / 1000), thermal.cpu_governor || 'unknown')
			: _('Unavailable') ]
	] : [
		[ _('SoC Thermal'), _('Unavailable') ]
	];
	sections.push(E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, [ _('SoC Thermal & CPUFreq') ]),
		kvTable(thermRows)
	]));

	return E('div', {}, sections);
}

return view.extend({
	load: function() {
		return L.resolveDefault(callNpuStatus(), {});
	},

	render: function(data) {
		var container = E('div', { 'id': 'zte-npu-status-root' }, [ buildContent(data) ]);

		poll.add(function() {
			return L.resolveDefault(callNpuStatus(), {}).then(function(fresh) {
				dom.content(container, buildContent(fresh));
			});
		}, 5);

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, [ _('NPU Offload Status') ]),
			E('div', { 'class': 'cbi-map-descr' }, [
				_('Read-only hardware forwarding, Wi-Fi WOE offload, BA reorder, and SoC thermal telemetry (auto-refreshes every 5s).')
			]),
			container
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
