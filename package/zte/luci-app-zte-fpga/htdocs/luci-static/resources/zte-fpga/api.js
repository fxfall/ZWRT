'use strict';
'require baseclass';
'require rpc';
'require ui';

var callStatus = rpc.declare({
	object: 'luci.zte_fpga',
	method: 'status',
	expect: { '': {} }
});

var callKat = rpc.declare({
	object: 'luci.zte_fpga',
	method: 'kat',
	expect: { '': {} }
});

var callAction = rpc.declare({
	object: 'luci.zte_fpga',
	method: 'action',
	params: [ 'name' ],
	expect: { '': {} }
});

var callDiag = rpc.declare({
	object: 'luci.zte_fpga',
	method: 'diag',
	expect: { '': {} }
});

var callLogs = rpc.declare({
	object: 'luci.zte_fpga',
	method: 'logs',
	params: [ 'lines' ],
	expect: { '': {} }
});

function badge(kind, text) {
	var styles = {
		success: 'background:rgba(22,163,74,.14);color:#15803d;border:1px solid rgba(22,163,74,.32);',
		warning: 'background:rgba(217,119,6,.14);color:#b45309;border:1px solid rgba(217,119,6,.32);',
		danger:  'background:rgba(220,38,38,.14);color:#b91c1c;border:1px solid rgba(220,38,38,.32);',
		notice:  'background:rgba(37,99,235,.14);color:#1d4ed8;border:1px solid rgba(37,99,235,.32);',
		neutral: 'background:rgba(100,116,139,.14);color:#475569;border:1px solid rgba(100,116,139,.28);'
	};
	return E('span', {
		'style': 'display:inline-block;padding:2px 9px;border-radius:999px;font-size:12px;font-weight:600;margin-right:6px;' + (styles[kind] || styles.neutral)
	}, [ String(text == null ? '' : text) ]);
}

function fmtNum(v) {
	return Number(v || 0).toLocaleString();
}

function fmtBytes(b) {
	var n = Number(b || 0);
	if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GiB';
	if (n >= 1048576) return (n / 1048576).toFixed(2) + ' MiB';
	if (n >= 1024) return (n / 1024).toFixed(1) + ' KiB';
	return n + ' B';
}

return baseclass.extend({
	status: callStatus,
	kat: callKat,
	action: callAction,
	diag: callDiag,
	logs: callLogs,
	badge: badge,
	fmtNum: fmtNum,
	fmtBytes: fmtBytes
});
