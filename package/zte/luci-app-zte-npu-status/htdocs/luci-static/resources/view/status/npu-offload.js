'use strict';
'require view';
'require dom';
'require poll';
'require rpc';

var callNpuStatus = rpc.declare({
	object: 'luci.zte-npu-status',
	method: 'status'
});

var POLL_INTERVAL = 3;
var MAX_SAMPLES = 60; /* 3 minutes @ 3s */
var SVG_NS = 'http://www.w3.org/2000/svg';

function fmtNum(n) {
	n = Number(n) || 0;
	return Math.round(n).toLocaleString();
}

function fmtRate(n, unit) {
	n = Number(n) || 0;
	if (unit === 'pps') {
		if (n >= 1e6) return (n / 1e6).toFixed(2) + ' Mpps';
		if (n >= 1e3) return (n / 1e3).toFixed(1) + ' kpps';
		return Math.round(n) + ' pps';
	}
	if (n >= 1000) return (n / 1000).toFixed(2) + ' Gbps';
	if (n >= 10) return n.toFixed(1) + ' Mbps';
	return n.toFixed(2) + ' Mbps';
}

function fmtBytes(b) {
	b = Number(b) || 0;
	if (b >= 1099511627776) return (b / 1099511627776).toFixed(2) + ' TiB';
	if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GiB';
	if (b >= 1048576) return (b / 1048576).toFixed(2) + ' MiB';
	if (b >= 1024) return (b / 1024).toFixed(1) + ' KiB';
	return b + ' B';
}

function niceCeil(val, minFloor) {
	var v = Math.max(Number(val) || 0, minFloor);
	var exp = Math.pow(10, Math.floor(Math.log(v) / Math.LN10));
	var frac = v / exp;
	var nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
	return nice * exp;
}

function svgEl(tag, attrs) {
	var el = document.createElementNS(SVG_NS, tag);
	if (attrs) {
		for (var k in attrs) {
			if (Object.prototype.hasOwnProperty.call(attrs, k))
				el.setAttribute(k, String(attrs[k]));
		}
	}
	return el;
}

function progressbar(used, max, label) {
	var u = Math.max(0, Number(used) || 0);
	var m = Math.max(1, Number(max) || 1);
	var pc = Math.min(100, Math.round((u * 100) / m));
	return E('div', {
		'class': 'cbi-progressbar',
		'title': label || ('%d / %d (%d%%)'.format(u, m, pc))
	}, E('div', { 'style': 'width:%d%%'.format(pc) }));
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

function seriesStats(arr) {
	if (!arr.length)
		return { cur: 0, avg: 0, peak: 0 };
	var sum = 0, peak = 0;
	for (var i = 0; i < arr.length; i++) {
		var v = arr[i];
		sum += v;
		if (v > peak) peak = v;
	}
	return { cur: arr[arr.length - 1], avg: sum / arr.length, peak: peak };
}

function buildRealtimeSection(history) {
	var ppsArr = history.pps;
	var mbpsArr = history.mbps;
	var ppsStat = seriesStats(ppsArr);
	var mbpsStat = seriesStats(mbpsArr);

	var ppsMax = niceCeil(ppsStat.peak * 1.15, 100);
	var mbpsMax = niceCeil(mbpsStat.peak * 1.15, 1);

	var W = 600, H = 180;
	var svg = svgEl('svg', {
		'viewBox': '0 0 ' + W + ' ' + H,
		'preserveAspectRatio': 'none',
		'style': 'width:100%;height:180px;display:block;border:1px solid #ccc;background:rgba(128,128,128,0.04);'
	});

	/* Horizontal gridlines at 25%, 50%, 75% */
	for (var g = 1; g <= 3; g++) {
		var gy = (H * g) / 4;
		svg.appendChild(svgEl('line', {
			x1: 0, y1: gy, x2: W, y2: gy,
			stroke: 'rgba(128,128,128,0.28)',
			'stroke-width': 1,
			'stroke-dasharray': '3,3'
		}));
	}

	/* Vertical 1-minute markers */
	for (var v = 1; v <= 2; v++) {
		var vx = (W * v) / 3;
		svg.appendChild(svgEl('line', {
			x1: vx, y1: 0, x2: vx, y2: H,
			stroke: 'rgba(128,128,128,0.2)',
			'stroke-width': 1,
			'stroke-dasharray': '2,4'
		}));
	}

	function drawSeries(arr, maxVal, strokeColor, fillColor) {
		if (!arr.length) return;
		var pts = [];
		var n = MAX_SAMPLES;
		var offset = n - arr.length;
		for (var i = 0; i < arr.length; i++) {
			var x = ((offset + i) / (n - 1)) * W;
			var ratio = Math.min(1, Math.max(0, arr[i] / maxVal));
			var y = H - ratio * (H - 8) - 2;
			pts.push(x.toFixed(1) + ',' + y.toFixed(1));
		}
		if (pts.length === 1) {
			pts.unshift('0,' + pts[0].split(',')[1]);
		}
		var firstX = pts[0].split(',')[0];
		var lastX = pts[pts.length - 1].split(',')[0];
		svg.appendChild(svgEl('polygon', {
			points: firstX + ',' + H + ' ' + pts.join(' ') + ' ' + lastX + ',' + H,
			fill: fillColor
		}));
		svg.appendChild(svgEl('polyline', {
			points: pts.join(' '),
			fill: 'none',
			stroke: strokeColor,
			'stroke-width': 2,
			'vector-effect': 'non-scaling-stroke'
		}));
	}

	drawSeries(ppsArr, ppsMax, '#1e88e5', 'rgba(30,136,229,0.14)');
	drawSeries(mbpsArr, mbpsMax, '#43a047', 'rgba(67,160,71,0.14)');

	var headerBar = E('div', {
		'style': 'display:flex;justify-content:space-between;font-size:12px;opacity:0.75;margin-bottom:4px;'
	}, [
		E('span', {}, [ _('Left scale (pps): 0 – %s').format(fmtRate(ppsMax, 'pps')) ]),
		E('span', {}, [ _('Window: 3 min (%ds interval)').format(POLL_INTERVAL) ]),
		E('span', {}, [ _('Right scale (Mbps): 0 – %s').format(fmtRate(mbpsMax, 'mbps')) ])
	]);

	var swatch = function(color) {
		return E('span', {
			'style': 'display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:middle;background:' + color
		});
	};

	var legendTable = E('table', { 'class': 'table', 'style': 'margin-top:8px;' }, [
		E('tr', { 'class': 'tr table-titles' }, [
			E('th', { 'class': 'th' }, [ _('Metric') ]),
			E('th', { 'class': 'th' }, [ _('Current') ]),
			E('th', { 'class': 'th' }, [ _('Average') ]),
			E('th', { 'class': 'th' }, [ _('Peak') ])
		]),
		E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td' }, [ swatch('#1e88e5'), _('NPU Forwarded Rate') ]),
			E('td', { 'class': 'td' }, [ fmtRate(ppsStat.cur, 'pps') ]),
			E('td', { 'class': 'td' }, [ fmtRate(ppsStat.avg, 'pps') ]),
			E('td', { 'class': 'td' }, [ fmtRate(ppsStat.peak, 'pps') ])
		]),
		E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td' }, [ swatch('#43a047'), _('Active Flow Throughput') ]),
			E('td', { 'class': 'td' }, [ fmtRate(mbpsStat.cur, 'mbps') ]),
			E('td', { 'class': 'td' }, [ fmtRate(mbpsStat.avg, 'mbps') ]),
			E('td', { 'class': 'td' }, [ fmtRate(mbpsStat.peak, 'mbps') ])
		])
	]);

	return E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, [ _('Realtime NPU Throughput') ]),
		headerBar,
		svg,
		legendTable
	]);
}

function buildContent(data, history) {
	data = L.isObject(data) ? data : {};
	var flows = data.flows || {};
	var tm = data.tm || {};
	var woe = data.woe || {};
	var reorder = data.reorder || {};
	var thermal = data.thermal || {};

	var sections = [];

	/* 0. Realtime SVG Graph */
	sections.push(buildRealtimeSection(history));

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

	/* 2. Wi-Fi WOE NPU Offload (Zero-CPU) */
	var woeTable = E('table', { 'class': 'table' }, [
		E('tr', { 'class': 'tr table-titles' }, [
			E('th', { 'class': 'th' }, [ _('Engine') ]),
			E('th', { 'class': 'th' }, [ _('Band') ]),
			E('th', { 'class': 'th' }, [ _('State') ]),
			E('th', { 'class': 'th', 'style': 'min-width:160px;' }, [ _('RX Slab Used') ]),
			E('th', { 'class': 'th' }, [ _('RX Pop / Rec') ]),
			E('th', { 'class': 'th' }, [ _('TX / RX IRQs') ]),
			E('th', { 'class': 'th' }, [ _('Heals / Err') ])
		])
	]);
	if (woe.available && Array.isArray(woe.bands) && woe.bands.length) {
		for (var i = 0; i < woe.bands.length; i++) {
			var b = woe.bands[i];
			var errs = (b.bad_didx || 0) + (b.dup_free || 0) + (b.slab_empty || 0);
			var slots = b.slab_slots || 0;
			var avail = b.slab_avail || 0;
			var used = Math.max(0, slots - avail);
			var pct = slots ? Math.round((used * 100) / slots) : 0;
			woeTable.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td' }, [ b.name.toUpperCase() ]),
				E('td', { 'class': 'td' }, [ b.band ]),
				E('td', { 'class': 'td' }, [ b.enabled ? _('Active') : _('Disabled') ]),
				E('td', { 'class': 'td' }, [
					slots ? progressbar(used, slots, '%d%% used (%d / %d avail)'.format(pct, avail, slots)) : '-'
				]),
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
		E('h3', {}, [ _('Wi-Fi WOE NPU Offload (Zero-CPU)') ]),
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
		var history = {
			prevTs: Date.now(),
			prevFwd: (data && data.tm && data.tm.available) ? (data.tm.out_fwd || 0) : null,
			prevBytes: (data && data.flows && data.flows.available) ? (data.flows.stat_bytes || 0) : null,
			pps: [ 0 ],
			mbps: [ 0 ]
		};

		var container = E('div', { 'id': 'zte-npu-status-root' }, [ buildContent(data, history) ]);

		poll.add(function() {
			return L.resolveDefault(callNpuStatus(), {}).then(function(fresh) {
				var now = Date.now();
				var dt = Math.max(0.5, (now - history.prevTs) / 1000);
				var curFwd = (fresh && fresh.tm && fresh.tm.available) ? (fresh.tm.out_fwd || 0) : null;
				var curBytes = (fresh && fresh.flows && fresh.flows.available) ? (fresh.flows.stat_bytes || 0) : null;

				var pps = 0, mbps = 0;
				if (curFwd != null && history.prevFwd != null && curFwd >= history.prevFwd)
					pps = (curFwd - history.prevFwd) / dt;
				if (curBytes != null && history.prevBytes != null && curBytes >= history.prevBytes)
					mbps = ((curBytes - history.prevBytes) * 8) / (dt * 1e6);

				history.prevTs = now;
				history.prevFwd = curFwd;
				history.prevBytes = curBytes;
				history.pps.push(pps);
				history.mbps.push(mbps);
				if (history.pps.length > MAX_SAMPLES) history.pps.shift();
				if (history.mbps.length > MAX_SAMPLES) history.mbps.shift();

				dom.content(container, buildContent(fresh, history));
			});
		}, POLL_INTERVAL);

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, [ _('NPU Offload Status') ]),
			E('div', { 'class': 'cbi-map-descr' }, [
				_('Read-only hardware forwarding, Wi-Fi WOE offload, BA reorder, and SoC thermal telemetry (3s realtime polling).')
			]),
			container
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
