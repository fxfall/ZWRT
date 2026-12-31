'use strict';
'require view';
'require ui';
'require rpc';
'require poll';

var callOverview = rpc.declare({
	object: 'luci.zwrt-graphite',
	method: 'overview',
	expect: { '': {} }
});

var callPonStatus = rpc.declare({
	object: 'luci.zte-pon',
	method: 'status_json',
	expect: { '': {} }
});

var callL2brStatus = rpc.declare({
	object: 'luci.zte-pon',
	method: 'l2br_json',
	expect: { '': {} }
});

function parseStdoutJson(res) {
	if (!res || typeof res.stdout !== 'string' || !res.stdout) return null;
	try { return JSON.parse(res.stdout); } catch (e) { return null; }
}

function mergePonData(base, ponRaw, l2brRaw) {
	if (!base || !base.model) return base;
	var pon = parseStdoutJson(ponRaw);
	var l2br = parseStdoutJson(l2brRaw);
	var ps = {
		present: false, mode: 'unknown', state: 'N/A', state_num: 0,
		rx_los: '1', service_ready: false, flow_count: 0, chip: '',
		rx_power_dbm: null, tx_power_dbm: null, temp_c: null, bias_ma: null, vcc_v: null,
		ppu_armed: false, active_bridges: 0, fdb_hw: 0
	};
	if (pon) {
		var drv = pon.driver || {};
		var opt = pon.optical || {};
		ps.present = !!drv.present;
		ps.mode = drv.mode || 'unknown';
		ps.state = drv.onu_state || 'N/A';
		ps.state_num = parseInt(drv.onu_state_num || 0, 10) || 0;
		ps.rx_los = '' + (drv.rx_los != null ? drv.rx_los : '1');
		ps.service_ready = '' + (drv.service_ready != null ? drv.service_ready : '0') === '1';
		ps.flow_count = parseInt(drv.flow_count || 0, 10) || 0;
		ps.chip = opt.chip || '';
		ps.rx_power_dbm = opt.rx_power_dbm != null ? opt.rx_power_dbm : (opt.rx_dbm != null ? opt.rx_dbm : null);
		ps.tx_power_dbm = opt.tx_power_dbm != null ? opt.tx_power_dbm : (opt.tx_dbm != null ? opt.tx_dbm : null);
		ps.temp_c = opt.temp_c != null ? opt.temp_c : (opt.temperature != null ? opt.temperature : null);
		ps.bias_ma = opt.bias_ma != null ? opt.bias_ma : (opt.tx_bias_ma != null ? opt.tx_bias_ma : null);
		ps.vcc_v = opt.vcc_v != null ? opt.vcc_v : (opt.voltage_v != null ? opt.voltage_v : null);
	}
	if (l2br) {
		ps.ppu_armed = !!l2br.ppu_armed || parseInt(l2br.ppu_armed || 0, 10) === 1;
		ps.active_bridges = parseInt(l2br.active_count != null ? l2br.active_count : (l2br.active_bridges || 0), 10) || 0;
		ps.fdb_hw = parseInt(l2br.fdb_hw_programmed != null ? l2br.fdb_hw_programmed : (l2br.fdb_hw_used != null ? l2br.fdb_hw_used : (l2br.fdb_hw || 0)), 10) || 0;
	}
	base.pon = ps;
	var off = base.offload || {};
	off.ppu_armed = ps.ppu_armed;
	off.l2b_entries = ps.fdb_hw;
	off.active_bridges = ps.active_bridges;
	off.engine = ps.ppu_armed ? 'ZTE NPU' : (off.fw_hw ? 'HW Flowtable' : 'Software');
	off.effective_hw = (off.hw_flows || 0) + ps.fdb_hw;
	var sum = Math.max(1, off.effective_hw + (off.sw_flows || 0) + (off.cpu_flows || 0));
	off.hw_pct = (off.effective_hw * 100.0) / sum;
	off.sw_pct = ((off.sw_flows || 0) * 100.0) / sum;
	off.cpu_pct = ((off.cpu_flows || 0) * 100.0) / sum;
	base.offload = off;
	return base;
}

function fetchCombined() {
	return Promise.all([
		callOverview().catch(function() { return {}; }),
		callPonStatus().catch(function() { return null; }),
		callL2brStatus().catch(function() { return null; })
	]).then(function(arr) {
		return mergePonData(arr[0] || {}, arr[1], arr[2]);
	});
}

var callTopoSave = rpc.declare({
	object: 'luci.zwrt-graphite',
	method: 'topology_save',
	params: ['data'],
	expect: { '': {} }
});

function fmtRatePair(bps) {
	var kbps = (bps * 8) / 1000;
	if (kbps >= 1000)
		return { num: (kbps / 1000).toFixed(2), unit: 'Mbps' };
	return { num: Math.max(0, kbps).toFixed(0), unit: 'Kbps' };
}

function fmtRateStr(bps) {
	if (!bps || bps <= 0) return '0 bps';
	var kbps = (bps * 8) / 1000;
	if (kbps >= 1000) return (kbps / 1000).toFixed(2) + ' Mbps';
	if (kbps >= 1) return kbps.toFixed(1) + ' Kbps';
	return (bps * 8).toFixed(0) + ' bps';
}

function fmtSpeed(s) {
	if (!s || s <= 0) return '已连接';
	if (s >= 1000) return (s / 1000).toFixed(s % 1000 === 0 ? 0 : 1) + ' Gbps';
	return s + ' Mbps';
}

function fmtBytes(b) {
	if (!b || b <= 0) return '0 B';
	var units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
	var i = 0, v = b;
	while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
	return (i === 0 ? v.toFixed(0) : v.toFixed(1)) + ' ' + units[i];
}

function clone(obj) {
	return JSON.parse(JSON.stringify(obj || {}));
}

return view.extend({
	load: function() {
		return fetchCombined();
	},

	render: function(initial) {
		initial = initial || {};
		var initTopo = initial.ports ? {
			ts: initial.ts,
			fdb_ok: initial.fdb_ok,
			ports: (initial.ports || []).filter(function(p) { return /^lan\d+$/.test(p.name); }),
			clients: initial.clients || [],
			store: initial.store || { revision: 0, nodes: [], links: {}, positions: {} }
		} : {};

		/* ================= Overview State ================= */
		var viewMode = 'clients';
		var selectedKey = null;
		var prev = null;
		var lastData = initial;

		var ponLine = E('div', { class: 'zg-chain-line' });
		var wanLine = E('div', { class: 'zg-chain-line' });
		var badgeLink = E('span', { class: 'zg-pill ok' }, '● 本地链路就绪');
		var ponSub = E('span', { class: 'pg-muted' }, '检测中...');
		var devName = E('strong', {}, 'ZWRT Device');
		var devSub = E('span', { class: 'pg-muted' }, '—');
		var netSub = E('span', { class: 'pg-muted' }, '双栈地址与路由状态');

		var chipPon = E('span', { class: 'zg-chip' }, 'PON · —');
		var chipPpp = E('span', { class: 'zg-chip' }, 'WAN · —');
		var chipV4 = E('span', { class: 'zg-chip' }, 'IPv4 · —');
		var chipV6 = E('span', { class: 'zg-chip' }, 'IPv6 · —');
		var chipLan = E('span', { class: 'zg-chip' }, 'LAN · —');

		var wanRateDown = E('div', { class: 'zg-flow-val ok' }, '↓ 0 Kbps');
		var wanRateUp = E('div', { class: 'zg-flow-sub' }, '↑ 0 Kbps');
		var lanRate = E('div', { class: 'zg-flow-val info' }, '0 Kbps');
		var wanDevTag = E('span', { class: 'pg-muted', style: 'font-size:11px;' }, 'pon');
		var lanCountTag = E('span', { class: 'pg-muted', style: 'font-size:11px;' }, '0/0 口在线');
		var lanPortsSub = E('div', { class: 'zg-flow-sub' }, '桥接 / 局域网流量');

		var npuTitleEl = E('div', { class: 'zg-box-title' }, '⚡ ZTE NPU');
		var npuState = E('div', { class: 'zg-flow-val ok' }, '0 条硬件加速流');
		var npuBar = E('i', { class: 'ok', style: 'width:0%;' });
		var npuSub = E('div', { class: 'zg-flow-sub' }, '等待活跃流');

		var swState = E('div', { class: 'zg-flow-val info' }, '0 条软件卸载流');
		var swBar = E('i', { class: 'info', style: 'width:0%;' });
		var swSub = E('div', { class: 'zg-flow-sub' }, '内核 Flowtable 状态检测中');

		var cpuState = E('div', { class: 'zg-flow-val warn' }, '0 条常规 / 首包流');
		var cpuBar = E('i', { class: 'warn', style: 'width:0%;' });
		var cpuSub = E('div', { class: 'zg-flow-sub' }, 'TCP 0 · UDP 0');

		var npuPctEl = E('span', { class: 'zg-pct ok' }, '0.0%');
		var swPctEl = E('span', { class: 'zg-pct info' }, '0.0%');
		var cpuPctEl = E('span', { class: 'zg-pct warn' }, '0.0%');
		var boxWan = E('div', { class: 'zg-box' }, [ E('div', { class: 'zg-box-head' }, [ E('div', { class: 'zg-box-title' }, '外网 / 上游'), wanDevTag ]), wanRateDown, wanRateUp ]);
		var boxLan = E('div', { class: 'zg-box' }, [ E('div', { class: 'zg-box-head' }, [ E('div', { class: 'zg-box-title' }, '局域网交换'), lanCountTag ]), lanRate, lanPortsSub ]);
		var boxNpu = E('div', { class: 'zg-box accent-ok' }, [ E('div', { class: 'zg-box-head' }, [ npuTitleEl, npuPctEl ]), npuState, E('div', { class: 'zg-lane-bar' }, [ npuBar ]), npuSub ]);
		var boxSw = E('div', { class: 'zg-box accent-info' }, [ E('div', { class: 'zg-box-head' }, [ E('div', { class: 'zg-box-title' }, '软件流表快车道'), swPctEl ]), swState, E('div', { class: 'zg-lane-bar' }, [ swBar ]), swSub ]);
		var boxCpu = E('div', { class: 'zg-box accent-warn' }, [ E('div', { class: 'zg-box-head' }, [ E('div', { class: 'zg-box-title' }, 'CPU 慢车道'), cpuPctEl ]), cpuState, E('div', { class: 'zg-lane-bar' }, [ cpuBar ]), cpuSub ]);

		var flowWrap = E('div', { class: 'zg-flow-wrap' });
		var flowSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		flowSvg.setAttribute('class', 'zg-flow-svg');
		flowWrap.appendChild(flowSvg);

		var rightNodes = [];
		var rightList = E('div', { class: 'zg-right-list' });
		var btnClients = E('button', { type: 'button', class: 'zg-seg active', click: function() {
			viewMode = 'clients';
			selectedKey = null;
			btnClients.classList.add('active');
			btnPorts.classList.remove('active');
			renderRight(lastData);
		} }, '终端视图');
		var btnPorts = E('button', { type: 'button', class: 'zg-seg', click: function() {
			viewMode = 'ports';
			selectedKey = null;
			btnPorts.classList.add('active');
			btnClients.classList.remove('active');
			renderRight(lastData);
		} }, '芯片端口');

		/* ================= DDM Elements ================= */
		var ddmRx = E('strong', {}, '—');
		var ddmTx = E('strong', {}, '—');
		var ddmTemp = E('strong', {}, '—');
		var ddmBias = E('strong', {}, '—');
		var ddmVcc = E('strong', {}, '—');
		var ddmChip = E('span', { class: 'pg-muted' }, '—');

		/* ================= Topology State ================= */
		var savedStore = clone((initTopo && initTopo.store) || { revision: 0, nodes: [], links: {}, positions: {} });
		var draft = clone(savedStore);
		var dirty = false;
		var topoSelectedId = null;
		var zoom = 1.0;
		var prevPorts = null;
		var portRates = {};
		var lastTopo = initTopo;
		var searchTerm = '';
		var isDragging = false;
		var lastTableSig = '';

		var saveStateEl = E('span', { class: 'zt-save-state' }, '已保存');
		var saveBtn = E('button', { type: 'button', class: 'btn', disabled: true }, '保存拓扑');
		var undoBtn = E('button', { type: 'button', class: 'btn', disabled: true }, '撤销未保存修改');
		var zoomValEl = E('span', { class: 'zt-zoom-val' }, '100%');
		var stageWrap = E('div', { class: 'zt-stage-wrap' });
		var canvas = E('div', { class: 'zt-canvas' });
		var wiresSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		wiresSvg.setAttribute('class', 'zt-wires');
		canvas.appendChild(wiresSvg);
		stageWrap.appendChild(canvas);
		var tbody = E('tbody', {});
		var chipCount = E('span', { class: 'zg-chip' }, '● 在线设备 0');
		var chipFdb = E('span', { class: 'zg-chip' }, '● 端口学习表');
		var searchInput = E('input', { type: 'search', class: 'zt-search', placeholder: '名称 / MAC / IP' });

		function drawFlowWires() {
			if (!flowWrap.offsetWidth || !flowWrap.offsetHeight) return;
			var wr = flowWrap.getBoundingClientRect();
			if (wr.width < 640 || wr.height < 60) {
				flowSvg.textContent = '';
				return;
			}
			var vb = '0 0 ' + Math.round(wr.width) + ' ' + Math.round(wr.height);
			if (flowSvg.getAttribute('viewBox') !== vb)
				flowSvg.setAttribute('viewBox', vb);

			var existing = {};
			Array.prototype.forEach.call(flowSvg.querySelectorAll('path[data-key]'), function(p) {
				existing[p.getAttribute('data-key')] = p;
			});
			var seen = {};

			function pt(el, side) {
				if (!el) return null;
				var r = el.getBoundingClientRect();
				if (!r.width || !r.height) return null;
				return {
					x: (side === 'right' ? r.right : r.left) - wr.left,
					y: (r.top + r.height / 2) - wr.top
				};
			}

			function wire(key, a, b, cls, active, hl, dim) {
				if (!a || !b) return;
				seen[key] = true;
				var dx = Math.max(24, (b.x - a.x) * 0.48);
				var d = 'M ' + a.x.toFixed(1) + ' ' + a.y.toFixed(1) + ' C ' + (a.x + dx).toFixed(1) + ' ' + a.y.toFixed(1) + ', ' + (b.x - dx).toFixed(1) + ' ' + b.y.toFixed(1) + ', ' + b.x.toFixed(1) + ' ' + b.y.toFixed(1);
				var fullCls = 'zg-flow-wire ' + cls + (hl ? ' hl' : (dim ? ' dim' : (active ? ' active' : '')));
				var p = existing[key];
				if (!p) {
					p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
					p.setAttribute('data-key', key);
					flowSvg.appendChild(p);
				}
				if (p.getAttribute('d') !== d) p.setAttribute('d', d);
				if (p.getAttribute('class') !== fullCls) p.setAttribute('class', fullCls);
			}

			var off = lastData.offload || {};
			var hasSel = !!selectedKey;
			var selNode = rightNodes.find(function(x) { return x.key === selectedKey; });
			var selLanes = selNode ? (selNode.lanes || [selNode.lane]) : [];

			var hwOn = (off.effective_hw || 0) > 0;
			var swOn = (off.sw_flows || 0) > 0;
			var cpuOn = (off.cpu_flows || 0) > 0;

			wire('wan->npu', pt(boxWan, 'right'), pt(boxNpu, 'left'), hwOn ? 'npu' : 'idle', hwOn, hasSel && selLanes.indexOf('npu') >= 0, hasSel && selLanes.indexOf('npu') < 0);
			wire('wan->sw',  pt(boxWan, 'right'), pt(boxSw, 'left'),  swOn ? 'lan' : 'idle', swOn, hasSel && selLanes.indexOf('sw') >= 0,  hasSel && selLanes.indexOf('sw') < 0);
			wire('wan->cpu', pt(boxWan, 'right'), pt(boxCpu, 'left'), cpuOn ? 'cpu' : 'idle', cpuOn, hasSel && selLanes.indexOf('cpu') >= 0, hasSel && selLanes.indexOf('cpu') < 0);
			wire('lan->npu', pt(boxLan, 'right'), pt(boxNpu, 'left'), hwOn ? 'npu' : 'idle', hwOn, hasSel && selLanes.indexOf('npu') >= 0, hasSel && selLanes.indexOf('npu') < 0);
			wire('lan->sw',  pt(boxLan, 'right'), pt(boxSw, 'left'),  swOn ? 'lan' : 'idle', swOn, hasSel && selLanes.indexOf('sw') >= 0,  hasSel && selLanes.indexOf('sw') < 0);
			wire('lan->cpu', pt(boxLan, 'right'), pt(boxCpu, 'left'), cpuOn ? 'cpu' : 'idle', cpuOn, hasSel && selLanes.indexOf('cpu') >= 0, hasSel && selLanes.indexOf('cpu') < 0);

			boxNpu.classList.toggle('dim', hasSel && selLanes.indexOf('npu') < 0);
			boxSw.classList.toggle('dim', hasSel && selLanes.indexOf('sw') < 0);
			boxCpu.classList.toggle('dim', hasSel && selLanes.indexOf('cpu') < 0);

			rightNodes.forEach(function(rn) {
				var isSel = selectedKey === rn.key;
				var rlanes = rn.lanes || [rn.lane];
				rlanes.forEach(function(ln) {
					var cls = ln === 'npu' ? 'npu' : (ln === 'sw' ? 'lan' : (rn.active ? 'cpu' : 'idle'));
					var fromEl = ln === 'npu' ? boxNpu : (ln === 'sw' ? boxSw : boxCpu);
					wire(ln + '->' + rn.key, pt(fromEl, 'right'), pt(rn.el, 'left'), cls, rn.active, isSel, hasSel && !isSel);
				});
			});

			Object.keys(existing).forEach(function(k) {
				if (!seen[k]) existing[k].remove();
			});
		}

		function renderRight(d) {
			rightList.textContent = '';
			rightNodes = [];
			if (viewMode === 'ports') {
				// Only show online ports
				var ports = (d.ports || []).filter(function(p) { return !!p.up; });
				if (!ports.length) {
					rightList.appendChild(E('div', { class: 'pg-muted', style: 'padding:12px;' }, '暂无在线端口'));
					requestAnimationFrame(drawFlowWires);
					return;
				}
				ports.forEach(function(p) {
					var key = 'port:' + p.name;
					var el = E('div', {
						class: 'zg-node-item' + (selectedKey === key ? ' active' : (selectedKey ? ' dim' : '')),
						click: function() {
							selectedKey = (selectedKey === key) ? null : key;
							renderRight(lastData);
						}
					}, [
						E('div', {}, [
							E('div', { class: 'zg-node-name' }, p.name.toUpperCase()),
							E('div', { class: 'zg-node-sub' }, (p.speed ? p.speed + 'M · ' : '') + '已连接')
						]),
						E('div', { class: 'zg-node-right' }, [
							E('div', { class: 'ok' }, 'UP'),
							E('div', { class: 'zg-node-sub' }, '↓ ' + fmtBytes(p.rx_bytes))
						])
					]);
					rightList.appendChild(el);
					var pLane = lastData.offload && lastData.offload.ppu_armed ? 'npu' : 'cpu';
					rightNodes.push({ key: key, el: el, active: true, lane: pLane, lanes: [pLane] });
				});
			} else {
				// Only show online clients
				var clients = (d.clients || []).filter(function(c) { return !!c.active; });
				if (!clients.length) {
					rightList.appendChild(E('div', { class: 'pg-muted', style: 'padding:12px;' }, '暂无在线终端'));
					requestAnimationFrame(drawFlowWires);
					return;
				}
				clients.slice(0, 6).forEach(function(c) {
					var key = 'cli:' + c.mac;
					var lanes = [];
					if ((c.hw_flows || 0) > 0) lanes.push('npu');
					if ((c.sw_flows || 0) > 0) lanes.push('sw');
					if ((c.cpu_flows || 0) > 0) lanes.push('cpu');
					if (!lanes.length) lanes.push('cpu');
					var lane = lanes[0];
					var tags = [];
					if ((c.hw_flows || 0) > 0) tags.push(E('span', { class: 'zg-tag ok' }, 'HW ' + c.hw_flows));
					if ((c.sw_flows || 0) > 0) tags.push(E('span', { class: 'zg-tag info' }, 'SW ' + c.sw_flows));
					if ((c.cpu_flows || 0) > 0) tags.push(E('span', { class: 'zg-tag warn' }, 'CPU ' + c.cpu_flows));
					if (!tags.length) tags.push(E('span', { class: 'pg-muted', style: 'font-size:11px;' }, '活跃'));
					var el = E('div', {
						class: 'zg-node-item' + (selectedKey === key ? ' active' : (selectedKey ? ' dim' : '')),
						click: function() {
							selectedKey = (selectedKey === key) ? null : key;
							renderRight(lastData);
						}
					}, [
						E('div', {}, [
							E('div', { class: 'zg-node-name' }, c.hostname || c.ip),
							E('div', { class: 'zg-node-sub' }, c.ip + ' · ' + c.mac)
						]),
						E('div', { class: 'zg-node-right' }, [
							E('div', { class: 'zg-tag-row' }, tags)
						])
					]);
					rightList.appendChild(el);
					rightNodes.push({ key: key, el: el, active: true, lane: lane, lanes: lanes });
				});
			}
			requestAnimationFrame(drawFlowWires);
		}

		function setChip(el, label, val, cls) {
			el.className = 'zg-chip ' + (cls || '');
			el.textContent = label + ' · ' + val;
		}

		function applyOverview(d) {
			if (!d || !d.model) return;
			lastData = d;
			var pon = d.pon || {};
			var wan = d.wan || {};

			devName.textContent = d.model;
			devSub.textContent = (wan.proto ? wan.proto.toUpperCase() : '未拨号') + ' · ' + (d.hostname || 'ZWRT');

			var ponNoFiber = !pon.present || ('' + (pon.rx_los ?? '1') === '1');
			var ponO5 = !ponNoFiber && (pon.state_num >= 5 || pon.service_ready);
			var ponCls = ponNoFiber ? 'bad' : (ponO5 ? 'ok' : 'warn');
			var ponLabel = ponNoFiber ? '未插光纤' : (pon.state || (ponO5 ? 'O5 已注册' : '注册中'));
			ponSub.textContent = (pon.mode || 'PON').toUpperCase() + ' · ' + ponLabel;
			ponSub.className = ponCls;
			ponLine.className = 'zg-chain-line ' + ponCls;
			wanLine.className = 'zg-chain-line ' + (wan.up ? 'ok' : (d.lan_up ? 'warn' : 'bad'));
			setChip(chipPon, 'PON', ponLabel, ponCls);
			setChip(chipPpp, (wan.proto || 'WAN').toUpperCase(), wan.up ? '已连接' : '未连接', wan.up ? 'ok' : 'warn');
			setChip(chipV4, 'IPv4', wan.ipv4 ? wan.ipv4 : '未配置', wan.ipv4 ? 'ok' : '');
			setChip(chipV6, 'IPv6', wan.has_v6_global ? '公网地址 · 有路由' : '未获取', wan.has_v6_global ? 'ok' : '');
			setChip(chipLan, 'LAN', d.lan_up ? '已启用' : '断开', d.lan_up ? 'ok' : 'warn');

			badgeLink.className = 'zg-pill ' + (ponO5 || wan.up ? 'ok' : 'warn');
			badgeLink.textContent = wan.up ? '● 互联网已连接' : (d.lan_up ? '● 本地链路就绪' : '● 链路待机');

			ddmChip.textContent = pon.chip ? ('芯片 ' + pon.chip) : '光模块';
			ddmRx.textContent = (pon.rx_power_dbm != null) ? (Number(pon.rx_power_dbm).toFixed(2) + ' dBm') : '—';
			ddmTx.textContent = (pon.tx_power_dbm != null) ? (Number(pon.tx_power_dbm).toFixed(2) + ' dBm') : '—';
			ddmTemp.textContent = (pon.temp_c != null) ? (Number(pon.temp_c).toFixed(1) + ' °C') : '—';
			ddmBias.textContent = (pon.bias_ma != null) ? (Number(pon.bias_ma).toFixed(2) + ' mA') : '—';
			ddmVcc.textContent = (pon.vcc_v != null) ? (Number(pon.vcc_v).toFixed(3) + ' V') : '—';

			var off = d.offload || {};
			npuTitleEl.textContent = '⚡ ' + (off.engine || 'ZTE NPU');
			npuState.textContent = (off.effective_hw || 0) + ' 条硬件加速流';
			var hwPct = Number(off.hw_pct || 0);
			var swPct = Number(off.sw_pct || 0);
			var cpuPct = Number(off.cpu_pct || 0);
			npuPctEl.textContent = hwPct.toFixed(1) + '%';
			swPctEl.textContent = swPct.toFixed(1) + '%';
			cpuPctEl.textContent = cpuPct.toFixed(1) + '%';
			npuBar.style.width = Math.min(100, (off.effective_hw || 0) > 0 ? Math.max(4, hwPct) : 0).toFixed(1) + '%';
			swBar.style.width = Math.min(100, (off.sw_flows || 0) > 0 ? Math.max(4, swPct) : 0).toFixed(1) + '%';
			cpuBar.style.width = Math.min(100, (off.cpu_flows || 0) > 0 ? Math.max(4, cpuPct) : 0).toFixed(1) + '%';
			npuSub.textContent = 'L2B ' + (off.l2b_entries || 0) + ' · HW_OFFLOAD ' + (off.hw_flows || 0) + (off.ppu_armed ? ' · PPU 已武装' : '');
			swState.textContent = (off.sw_flows || 0) + ' 条软件卸载流';
			swSub.textContent = off.fw_sw ? '内核 Flowtable 软件卸载已启用' : '未启用软件流表卸载';
			cpuState.textContent = (off.cpu_flows || 0) + ' 条常规 / 首包流';
			cpuSub.textContent = 'TCP ' + (off.tcp_flows || 0) + ' · UDP ' + (off.udp_flows || 0) + ' · RAM ' + (d.ram_pct || 0) + '%';

			var wnd = d.wan_netdev || {};
			var lnd = d.lan_netdev || {};
			wanDevTag.textContent = wan.device || 'pon';
			var lanPorts = (d.ports || []).filter(function(p) { return /^lan\d+$/i.test(p.name); });
			var lanUpList = lanPorts.filter(function(p) { return p.up; });
			lanCountTag.textContent = lanUpList.length + ' 口在线';
			lanPortsSub.textContent = lanUpList.length
				? lanUpList.map(function(p) {
					var sp = p.speed >= 1000 ? ((p.speed / 1000) + 'G') : (p.speed ? (p.speed + 'M') : '');
					return p.name + (sp ? (' ' + sp) : '');
				}).join(' · ')
				: '无在线 LAN 口';

			var now = Date.now();
			if (prev && now > prev.ts) {
				var dt = (now - prev.ts) / 1000;
				var drx = Math.max(0, (wnd.rx_bytes || 0) - prev.wrx) / dt;
				var dtx = Math.max(0, (wnd.tx_bytes || 0) - prev.wtx) / dt;
				var lrx = Math.max(0, (lnd.rx_bytes || 0) - prev.lrx) / dt;
				var pDl = fmtRatePair(drx);
				var pUl = fmtRatePair(dtx);
				var pLan = fmtRatePair(lrx);
				wanRateDown.textContent = '↓ ' + pDl.num + ' ' + pDl.unit;
				wanRateUp.textContent = '↑ ' + pUl.num + ' ' + pUl.unit;
				lanRate.textContent = pLan.num + ' ' + pLan.unit;
			}
			prev = { ts: now, wrx: wnd.rx_bytes || 0, wtx: wnd.tx_bytes || 0, lrx: lnd.rx_bytes || 0 };
			try { window.dispatchEvent(new CustomEvent('zwrt-overview-data', { detail: d })); } catch (e) {}
			renderRight(d);
		}

		/* ================= Topology Helpers (Online Only) ================= */
		function setDirty(v) {
			dirty = !!v;
			saveStateEl.textContent = dirty ? '有未保存修改' : '已保存';
			saveStateEl.className = 'zt-save-state' + (dirty ? ' dirty' : '');
			saveBtn.disabled = !dirty;
			undoBtn.disabled = !dirty;
		}

		function setZoom(z) {
			zoom = Math.max(0.5, Math.min(1.6, z));
			canvas.style.transform = 'scale(' + zoom.toFixed(2) + ')';
			zoomValEl.textContent = Math.round(zoom * 100) + '%';
		}

		function computeTreeLayout(nodes, byId) {
			var childrenMap = {};
			nodes.forEach(function(n) {
				var p = (n.parent && byId[n.parent]) ? n.parent : '__root__';
				if (!childrenMap[p]) childrenMap[p] = [];
				childrenMap[p].push(n);
			});

			var colX = [26, 320, 620, 880];
			var ROW_GAP = 18;
			var GROUP_GAP = 28;
			var TOP_PAD = 26;
			var layout = {};
			var visitedH = {};
			var visitedP = {};

			function nodeH(n) { return n.kind === 'port' ? 72 : 86; }

			function subtreeH(n) {
				if (!n || visitedH[n.id]) return 72;
				visitedH[n.id] = true;
				var ch = childrenMap[n.id] || [];
				if (!ch.length) return nodeH(n);
				var sum = 0;
				ch.forEach(function(c, i) {
					if (i > 0) sum += ROW_GAP;
					sum += subtreeH(c);
				});
				return Math.max(nodeH(n), sum);
			}

			function placeTree(n, depth, topY) {
				if (!n || visitedP[n.id]) return;
				visitedP[n.id] = true;
				var h = subtreeHForPlace(n);
				var ch = childrenMap[n.id] || [];
				var nh = nodeH(n);
				var col = Math.min(depth, 3);
				if (!ch.length) {
					layout[n.id] = { x: colX[col], y: Math.round(topY + (h - nh) / 2), h: nh };
					return;
				}
				var chSum = 0;
				ch.forEach(function(c, i) {
					if (i > 0) chSum += ROW_GAP;
					chSum += subtreeHForPlace(c);
				});
				var cy = topY + (h - chSum) / 2;
				var firstCenter = null, lastCenter = null;
				ch.forEach(function(c) {
					var chH = subtreeHForPlace(c);
					placeTree(c, depth + 1, cy);
					if (layout[c.id]) {
						var ctr = layout[c.id].y + layout[c.id].h / 2;
						if (firstCenter === null) firstCenter = ctr;
						lastCenter = ctr;
					}
					cy += chH + ROW_GAP;
				});
				var centerY = (firstCenter !== null && lastCenter !== null)
					? (firstCenter + lastCenter) / 2
					: (topY + h / 2);
				layout[n.id] = { x: colX[col], y: Math.round(centerY - nh / 2), h: nh };
			}

			var memoH = {};
			function subtreeHForPlace(n) {
				if (memoH[n.id] != null) return memoH[n.id];
				visitedH = {};
				var r = subtreeH(n);
				memoH[n.id] = r;
				return r;
			}

			var cursorY = TOP_PAD;
			nodes.forEach(function(n) {
				if (n.kind === 'port') {
					var ph = subtreeHForPlace(n);
					placeTree(n, 0, cursorY);
					cursorY += ph + GROUP_GAP;
				}
			});
			// Unmounted orphan nodes placed cleanly below port groups
			nodes.forEach(function(n) {
				if (n.kind !== 'port' && !layout[n.id]) {
					var oh = subtreeHForPlace(n);
					placeTree(n, 1, cursorY);
					cursorY += oh + GROUP_GAP;
				}
			});
			return layout;
		}

		function buildAllNodes(d) {
			// Only include ONLINE ports and ONLINE clients
			var ports = (d.ports || []).filter(function(p) { return !!p.up; });
			var clients = (d.clients || []).filter(function(c) { return !!c.active; });
			var nodes = [];
			var byId = {};

			ports.forEach(function(p, idx) {
				var id = 'port:' + p.name;
				var n = {
					id: id,
					kind: 'port',
					label: p.name.toUpperCase(),
					sub: fmtSpeed(p.speed),
					up: true,
					speed: p.speed || 0,
					parent: null,
					manual: false,
					defaultX: 26,
					defaultY: 26 + idx * 96
				};
				nodes.push(n); byId[id] = n;
			});

			(draft.nodes || []).forEach(function(mn, idx) {
				var parent = (draft.links && draft.links[mn.id]) || mn.parent || (ports[0] ? ('port:' + ports[0].name) : '');
				var n = {
					id: mn.id,
					kind: mn.kind || 'switch',
					label: mn.label || '未命名设备',
					sub: mn.model || (mn.kind === 'ap' ? '无线 AP' : (mn.kind === 'switch' ? '交换机' : '手动设备')),
					up: true,
					parent: parent,
					manual: true,
					model: mn.model || '',
					defaultX: 320,
					defaultY: 26 + idx * 104
				};
				nodes.push(n); byId[n.id] = n;
			});

			clients.forEach(function(c, idx) {
				var id = 'mac:' + c.mac;
				var autoParent = (c.port && byId['port:' + c.port]) ? ('port:' + c.port) : null;
				var manualParent = draft.links ? draft.links[id] : null;
				var parent = (manualParent && byId[manualParent]) ? manualParent : autoParent;
				var n = {
					id: id,
					kind: 'client',
					label: c.hostname || c.ip,
					sub: c.ip + ' · ' + c.mac,
					up: true,
					mac: c.mac,
					ip: c.ip,
					port: c.port || '',
					parent: parent,
					manual: !!(manualParent && byId[manualParent]),
					defaultX: manualParent && manualParent.indexOf('port:') !== 0 ? 620 : 320,
					defaultY: 26 + (idx + (draft.nodes || []).length) * 104
				};
				nodes.push(n); byId[id] = n;
			});

			// Apply recursive centered tree layout defaults
			var auto = computeTreeLayout(nodes, byId);
			nodes.forEach(function(n) {
				if (auto[n.id]) {
					n.defaultX = auto[n.id].x;
					n.defaultY = auto[n.id].y;
				}
			});

			return { nodes: nodes, byId: byId };
		}

		function wouldCreateCycle(parentId, childId, byId) {
			if (!parentId || parentId === childId) return true;
			var cur = parentId;
			var seen = {};
			while (cur && !seen[cur]) {
				if (cur === childId) return true;
				seen[cur] = true;
				var node = byId[cur];
				cur = node ? node.parent : null;
			}
			return false;
		}

		function autoLayout() {
			var info = buildAllNodes(lastTopo);
			var auto = computeTreeLayout(info.nodes, info.byId);
			draft.positions = {};
			info.nodes.forEach(function(n) {
				if (n.kind !== 'port' && auto[n.id])
					draft.positions[n.id] = { x: auto[n.id].x, y: auto[n.id].y };
			});
			setDirty(true);
			renderGraph();
		}

		function openNodeModal(existing) {
			var isEdit = !!existing;
			var info = buildAllNodes(lastTopo);
			var nameIn = E('input', { type: 'text', value: isEdit ? existing.label : '', placeholder: '例如：Switch / TP-LINK AP', style: 'width:100%;' });
			var modelIn = E('input', { type: 'text', value: isEdit ? (existing.model || '') : '', placeholder: '例如：SKS3200-4E2X', style: 'width:100%;' });
			var kindSel = E('select', { style: 'width:100%;' }, [
				E('option', { value: 'switch', selected: isEdit && existing.kind === 'switch' }, '交换机 (Switch)'),
				E('option', { value: 'ap', selected: isEdit && existing.kind === 'ap' }, '无线 AP'),
				E('option', { value: 'client', selected: isEdit && existing.kind === 'client' }, '其他设备')
			]);
			var parentSel = E('select', { style: 'width:100%;' }, [ E('option', { value: '' }, '未挂载') ]);
			info.nodes.forEach(function(n) {
				if (isEdit && (n.id === existing.id || wouldCreateCycle(n.id, existing.id, info.byId))) return;
				if (n.kind === 'client' && !n.manual) return;
				parentSel.appendChild(E('option', {
					value: n.id,
					selected: isEdit && existing.parent === n.id
				}, n.label + (n.kind === 'port' ? ' (在线口)' : '')));
			});

			var actions = [
				E('button', { class: 'btn', click: ui.hideModal }, '取消'),
				E('button', { class: 'btn cbi-button-action', click: function() {
					var label = (nameIn.value || '').trim();
					if (!label) return;
					if (!draft.nodes) draft.nodes = [];
					if (!draft.links) draft.links = {};
					if (isEdit && existing.id.indexOf('manual:') === 0) {
						draft.nodes.forEach(function(item) {
							if (item.id === existing.id) {
								item.label = label;
								item.model = (modelIn.value || '').trim();
								item.kind = kindSel.value;
								item.parent = parentSel.value;
							}
						});
						if (parentSel.value) draft.links[existing.id] = parentSel.value;
						else delete draft.links[existing.id];
					} else if (!isEdit) {
						var newId = 'manual:' + Date.now();
						draft.nodes.push({
							id: newId,
							label: label,
							model: (modelIn.value || '').trim(),
							kind: kindSel.value,
							parent: parentSel.value
						});
						if (parentSel.value) draft.links[newId] = parentSel.value;
						if (!draft.positions) draft.positions = {};
						draft.positions[newId] = { x: 320, y: 40 + draft.nodes.length * 92 };
					} else if (isEdit) {
						if (parentSel.value) draft.links[existing.id] = parentSel.value;
						else delete draft.links[existing.id];
					}
					setDirty(true);
					ui.hideModal();
					renderGraph();
				} }, '确定')
			];

			if (isEdit && existing.id.indexOf('manual:') === 0) {
				actions.unshift(E('button', { class: 'btn cbi-button-negative', click: function() {
					draft.nodes = (draft.nodes || []).filter(function(item) { return item.id !== existing.id; });
					(draft.nodes || []).forEach(function(item) {
						if (item.parent === existing.id) item.parent = '';
					});
					delete draft.links[existing.id];
					delete draft.positions[existing.id];
					Object.keys(draft.links || {}).forEach(function(k) {
						if (draft.links[k] === existing.id) delete draft.links[k];
					});
					setDirty(true);
					ui.hideModal();
					renderGraph();
				} }, '删除'));
			}

			ui.showModal(isEdit ? ('编辑节点: ' + existing.label) : '添加拓扑设备', [
				E('div', { style: 'display:flex;flex-direction:column;gap:10px;' }, [
					E('label', {}, [ '名称', nameIn ]),
					E('label', {}, [ '型号 / 备注', modelIn ]),
					E('label', {}, [ '类型', kindSel ]),
					E('label', {}, [ '上游挂载', parentSel ])
				]),
				E('div', { class: 'right', style: 'margin-top:14px;display:flex;gap:8px;justify-content:flex-end;' }, actions)
			]);
		}

		function renderWires(nodes, nodeEls) {
			var PAD_Y = 26;
			var maxW = Math.max(stageWrap.clientWidth || 720, 720), maxH = 0, minY = Infinity;
			var posMap = {};
			nodes.forEach(function(n) {
				var el = nodeEls[n.id];
				var p = (draft.positions && draft.positions[n.id]) || { x: n.defaultX, y: n.defaultY };
				var w = (el && el.offsetWidth) ? el.offsetWidth : (n.kind === 'port' ? 200 : 210);
				var h = (el && el.offsetHeight) ? el.offsetHeight : (n.kind === 'port' ? 72 : 86);
				var x = (el && el.style.left) ? parseFloat(el.style.left) : p.x;
				var y = (el && el.style.top) ? parseFloat(el.style.top) : p.y;
				posMap[n.id] = { x: x, y: y, w: w, h: h };
				if (y < minY) minY = y;
				maxW = Math.max(maxW, x + w + 26);
				maxH = Math.max(maxH, y + h);
			});
			var botPad = isFinite(minY) ? Math.max(PAD_Y, Math.round(minY)) : PAD_Y;
			maxH = nodes.length ? (maxH + botPad) : 100;
			var mw = Math.round(maxW), mh = Math.round(maxH);
			canvas.style.width = mw + 'px';
			canvas.style.height = mh + 'px';
			wiresSvg.style.width = mw + 'px';
			wiresSvg.style.height = mh + 'px';
			var vb = '0 0 ' + mw + ' ' + mh;
			if (wiresSvg.getAttribute('viewBox') !== vb) {
				wiresSvg.setAttribute('width', mw);
				wiresSvg.setAttribute('height', mh);
				wiresSvg.setAttribute('viewBox', vb);
			}

			var existing = {};
			Array.prototype.forEach.call(wiresSvg.querySelectorAll('path[data-key]'), function(p) {
				existing[p.getAttribute('data-key')] = p;
			});
			var seen = {};

			nodes.forEach(function(n) {
				if (!n.parent || !posMap[n.parent] || !posMap[n.id]) return;
				var key = n.parent + '->' + n.id;
				seen[key] = true;
				var p = posMap[n.parent];
				var c = posMap[n.id];
				var x1 = p.x + p.w;
				var y1 = p.y + p.h / 2;
				var x2 = c.x;
				var y2 = c.y + c.h / 2;
				var dx = Math.max(40, Math.abs(x2 - x1) * 0.5);
				var d = 'M ' + x1.toFixed(1) + ' ' + y1.toFixed(1) + ' C ' + (x1 + dx).toFixed(1) + ' ' + y1.toFixed(1) + ', ' + (x2 - dx).toFixed(1) + ' ' + y2.toFixed(1) + ', ' + x2.toFixed(1) + ' ' + y2.toFixed(1);
				var fullCls = 'zt-wire' + (n.manual ? ' manual' : '') + ' active';
				var path = existing[key];
				if (!path) {
					path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
					path.setAttribute('data-key', key);
					path.setAttribute('fill', 'none');
					path.setAttribute('stroke-dasharray', '6 5');
					wiresSvg.appendChild(path);
				}
				if (path.getAttribute('d') !== d) path.setAttribute('d', d);
				if (path.getAttribute('class') !== fullCls) path.setAttribute('class', fullCls);
			});

			Object.keys(existing).forEach(function(k) {
				if (!seen[k]) existing[k].remove();
			});
		}

		function renderGraph() {
			var info = buildAllNodes(lastTopo);
			var childCount = {};
			info.nodes.forEach(function(n) {
				if (n.parent) childCount[n.parent] = (childCount[n.parent] || 0) + 1;
			});

			Array.prototype.slice.call(canvas.querySelectorAll('.zt-node')).forEach(function(el) { el.remove(); });
			var nodeEls = {};

			info.nodes.forEach(function(n) {
				var pos = (draft.positions && draft.positions[n.id]) || { x: n.defaultX, y: n.defaultY };
				var statsEl;
				if (n.kind === 'port') {
					var pr = portRates[n.label.toLowerCase()] || { rx: 0, tx: 0 };
					statsEl = E('div', { class: 'zt-node-stats' }, [
						E('span', { class: pr.rx > 0 ? 'ok' : 'pg-muted' }, '↓ ' + fmtRateStr(pr.rx)),
						E('span', { class: 'pg-muted' }, '↑ ' + fmtRateStr(pr.tx)),
						E('span', { class: 'zt-dot up' })
					]);
				} else {
					var cc = childCount[n.id] || 0;
					statsEl = E('div', { class: 'zt-node-stats' }, [
						E('span', { class: 'pg-muted' }, cc ? (cc + ' 台下游设备') : (n.port ? n.port.toUpperCase() : '在线')),
						E('span', { class: 'zt-dot up' })
					]);
				}

				var el = E('div', {
					class: 'zt-node' + (n.kind === 'port' ? ' port' : '') + (topoSelectedId === n.id ? ' selected' : ''),
					style: 'left:' + pos.x + 'px;top:' + pos.y + 'px;'
				}, [
					E('div', { class: 'zt-node-top' }, [
						E('div', { class: 'zt-node-title' }, n.label),
						E('div', { class: 'zt-node-badge' }, n.kind === 'port' ? n.sub : (n.kind === 'switch' ? 'Switch' : (n.kind === 'ap' ? 'AP' : '')))
					]),
					n.kind === 'port' ? '' : E('div', { class: 'zt-node-sub' }, n.sub),
					statsEl
				]);

				if (n.kind !== 'port') {
					el.addEventListener('dblclick', function() { openNodeModal(n); });
					el.addEventListener('pointerdown', function(ev) {
						if (ev.button !== 0) return;
						topoSelectedId = n.id;
						var startX = ev.clientX, startY = ev.clientY;
						var origX = pos.x, origY = pos.y;
						var moved = false;
						isDragging = true;
						el.classList.add('dragging');
						el.setPointerCapture(ev.pointerId);

						var dropTarget = null;
						function clearDrop() {
							if (dropTarget) {
								nodeEls[dropTarget].classList.remove('drop-target');
								dropTarget = null;
							}
						}

						function onMove(me) {
							var dx = (me.clientX - startX) / zoom;
							var dy = (me.clientY - startY) / zoom;
							if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
							var nx = Math.max(8, Math.round(origX + dx));
							var ny = Math.max(8, Math.round(origY + dy));
							el.style.left = nx + 'px';
							el.style.top = ny + 'px';
							if (!draft.positions) draft.positions = {};
							draft.positions[n.id] = { x: nx, y: ny };
							renderWires(info.nodes, nodeEls);

							clearDrop();
							var r = el.getBoundingClientRect();
							var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
							Object.keys(nodeEls).forEach(function(tid) {
								if (tid === n.id) return;
								var tr = nodeEls[tid].getBoundingClientRect();
								if (cx >= tr.left && cx <= tr.right && cy >= tr.top && cy <= tr.bottom) {
									dropTarget = tid;
									nodeEls[tid].classList.add('drop-target');
								}
							});
						}

						function onUp() {
							isDragging = false;
							el.classList.remove('dragging');
							try { el.releasePointerCapture(ev.pointerId); } catch (e) {}
							el.removeEventListener('pointermove', onMove);
							el.removeEventListener('pointerup', onUp);
							el.removeEventListener('pointercancel', onUp);
							if (dropTarget && !wouldCreateCycle(dropTarget, n.id, info.byId)) {
								if (!draft.links) draft.links = {};
								draft.links[n.id] = dropTarget;
								clearDrop();
								setDirty(true);
								renderGraph();
							} else {
								clearDrop();
								if (moved) setDirty(true);
							}
						}

						el.addEventListener('pointermove', onMove);
						el.addEventListener('pointerup', onUp);
						el.addEventListener('pointercancel', onUp);
					});
				}

				nodeEls[n.id] = el;
				canvas.appendChild(el);
			});

			// Fine-tune default vertical centers using real rendered heights (0px drift)
			info.nodes.forEach(function(n) {
				if (n.kind === 'port' && (!draft.positions || !draft.positions[n.id])) {
					var pEl = nodeEls[n.id];
					var ch = info.nodes.filter(function(c) { return c.parent === n.id; });
					if (pEl && ch.length) {
						var minC = Infinity, maxC = -Infinity;
						ch.forEach(function(c) {
							var cEl = nodeEls[c.id];
							if (!cEl) return;
							var cy = (parseFloat(cEl.style.top) || 0) + (cEl.offsetHeight || 86) / 2;
							if (cy < minC) minC = cy;
							if (cy > maxC) maxC = cy;
						});
						if (isFinite(minC) && isFinite(maxC)) {
							var ph = pEl.offsetHeight || 72;
							pEl.style.top = Math.max(8, Math.round((minC + maxC) / 2 - ph / 2)) + 'px';
						}
					}
				}
			});

			renderWires(info.nodes, nodeEls);
			requestAnimationFrame(function() { renderWires(info.nodes, nodeEls); });
		}

		function renderTable(d) {
			var clients = (d.clients || []).filter(function(c) { return !!c.active; });
			var q = (searchTerm || '').trim().toLowerCase();
			var sig = (d.fdb_ok ? '1' : '0') + '|' + q + '|' + clients.map(function(c) {
				return (c.hostname || '') + ':' + c.ip + ':' + c.mac + ':' + (c.port || c.dev || '');
			}).join(',');
			if (sig === lastTableSig) return;
			lastTableSig = sig;
			tbody.textContent = '';
			chipCount.textContent = '● 在线设备 ' + clients.length;
			chipCount.className = 'zg-chip ' + (clients.length ? 'ok' : '');
			chipFdb.textContent = d.fdb_ok ? '● 端口学习表已读取' : '● 端口学习表不可用';
			chipFdb.className = 'zg-chip ' + (d.fdb_ok ? 'ok' : 'warn');

			var shown = 0;
			clients.forEach(function(c) {
				var hay = ((c.hostname || '') + ' ' + c.ip + ' ' + c.mac + ' ' + (c.port || '')).toLowerCase();
				if (q && hay.indexOf(q) === -1) return;
				shown++;
				tbody.appendChild(E('tr', {}, [
					E('td', {}, E('strong', {}, c.hostname || '未知设备')),
					E('td', {}, c.ip),
					E('td', { style: 'font-family:monospace;' }, c.mac),
					E('td', {}, c.port ? c.port.toUpperCase() : c.dev),
					E('td', { class: 'ok' }, '在线')
				]));
			});
			if (!shown) {
				tbody.appendChild(E('tr', {}, [ E('td', { colspan: 5, class: 'pg-muted', style: 'text-align:center;' }, '无匹配在线设备') ]));
			}
		}

		function applyTopo(d) {
			if (!d || !d.ports) return;
			lastTopo = d;
			var now = Date.now();
			if (prevPorts && now > prevPorts.ts) {
				var dt = (now - prevPorts.ts) / 1000;
				(d.ports || []).forEach(function(p) {
					var op = prevPorts.map[p.name];
					if (op) {
						portRates[p.name] = {
							rx: Math.max(0, (p.rx_bytes || 0) - op.rx) / dt,
							tx: Math.max(0, (p.tx_bytes || 0) - op.tx) / dt
						};
					}
				});
			}
			var pm = {};
			(d.ports || []).forEach(function(p) { pm[p.name] = { rx: p.rx_bytes || 0, tx: p.tx_bytes || 0 }; });
			prevPorts = { ts: now, map: pm };

			if (!dirty && d.store) {
				savedStore = clone(d.store);
				draft = clone(d.store);
			}
			if (!isDragging)
				renderGraph();
			renderTable(d);
		}

		function applyCombined(d) {
			if (!d || !d.model) return;
			applyOverview(d);
			applyTopo({
				ts: d.ts,
				fdb_ok: d.fdb_ok,
				ports: (d.ports || []).filter(function(p) { return /^lan\d+$/.test(p.name); }),
				clients: d.clients || [],
				store: d.store
			});
		}

		saveBtn.addEventListener('click', function() {
			saveBtn.disabled = true;
			callTopoSave(JSON.stringify(draft)).then(function(res) {
				if (res && res.ok) {
					savedStore = clone(draft);
					setDirty(false);
					ui.addNotification(null, E('p', '拓扑布局已保存'), 'info');
				} else {
					ui.addNotification(null, E('p', '保存失败'), 'danger');
					saveBtn.disabled = false;
				}
			}).catch(function(err) {
				ui.addNotification(null, E('p', '保存失败: ' + err.message), 'danger');
				saveBtn.disabled = false;
			});
		});

		undoBtn.addEventListener('click', function() {
			draft = clone(savedStore);
			setDirty(false);
			renderGraph();
		});

		searchInput.addEventListener('input', function() {
			searchTerm = searchInput.value;
			renderTable(lastTopo);
		});

		/* ================= Page Layout: 连接状态 -> 实时转发通路 -> 在线终端 -> 光模块 DDM 参数 ================= */
		var root = E('div', { class: 'zg-overview' }, [
			E('div', { class: 'zg-head' }, [
				E('div', {}, [
					E('h2', {}, '运行概览'),
					E('div', { class: 'pg-muted' }, '光猫、实时转发通路、在线终端拓扑与光模块状态')
				]),
				E('div', { class: 'zg-head-actions' }, [
					E('button', { type: 'button', class: 'btn', click: function() {
						fetchCombined().then(applyCombined);
					} }, '↻ 刷新'),
					badgeLink
				])
			]),

			/* 1. 连接状态 */
			E('section', { class: 'zg-card' }, [
				E('div', { class: 'zg-card-title' }, '连接状态'),
				E('div', { class: 'zg-chain' }, [
					E('div', { class: 'zg-chain-node' }, [ E('strong', {}, '光纤接入'), ponSub ]),
					ponLine,
					E('div', { class: 'zg-chain-node' }, [ devName, devSub ]),
					wanLine,
					E('div', { class: 'zg-chain-node' }, [ E('strong', {}, '互联网 / 局域网'), netSub ])
				]),
				E('div', { class: 'zg-chips' }, [ chipPon, chipPpp, chipV4, chipV6, chipLan ])
			]),

			/* 2. 光模块 DDM 参数 */
			E('section', { class: 'zg-card' }, [
				E('div', { class: 'zg-card-head' }, [
					E('div', { class: 'zg-card-title', style: 'margin:0;' }, '光模块 DDM 参数'),
					ddmChip
				]),
				E('div', { class: 'zg-ddm-grid' }, [
					E('div', { class: 'zg-ddm-item' }, [ E('span', { class: 'pg-muted' }, '接收光功率 RX'), ddmRx ]),
					E('div', { class: 'zg-ddm-item' }, [ E('span', { class: 'pg-muted' }, '发送光功率 TX'), ddmTx ]),
					E('div', { class: 'zg-ddm-item' }, [ E('span', { class: 'pg-muted' }, '模块温度'), ddmTemp ]),
					E('div', { class: 'zg-ddm-item' }, [ E('span', { class: 'pg-muted' }, '偏置电流'), ddmBias ]),
					E('div', { class: 'zg-ddm-item' }, [ E('span', { class: 'pg-muted' }, '供电电压'), ddmVcc ])
				])
			]),

			/* 3. 实时转发通路 */
			E('section', { class: 'zg-card' }, [
				E('div', { class: 'zg-card-head' }, [
					E('div', {}, [
						E('div', { class: 'zg-card-title', style: 'margin:0;' }, '实时转发通路'),
						E('div', { class: 'pg-muted', style: 'font-size:12px;' }, 'ZX279133 实时流量与硬件卸载统计（仅显示在线设备/端口），点击右侧节点高亮路径。')
					]),
					E('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' }, [
						E('span', { class: 'zg-pill ok', style: 'padding:3px 10px;' }, '● 实时采样'),
						E('div', { class: 'zg-segs' }, [ btnClients, btnPorts ])
					])
				]),
				E('div', { class: 'zg-legend' }, [
					E('span', {}, [ E('i', { class: 'npu' }), '硬件快车道 (HW_OFFLOAD / L2B)' ]),
					E('span', {}, [ E('i', { class: 'lan' }), '软件流表 (OFFLOAD)' ]),
					E('span', {}, [ E('i', { class: 'cpu' }), 'CPU 慢车道' ]),
					E('span', {}, [ E('i', { class: 'idle' }), '待机' ])
				]),
				(function() {
					flowWrap.appendChild(E('div', { class: 'zg-flow-grid' }, [
						E('div', { class: 'zg-flow-col' }, [ boxWan, boxLan ]),
						E('div', { class: 'zg-flow-col' }, [ boxNpu, boxSw, boxCpu ]),
						E('div', { class: 'zg-flow-col' }, [ rightList ])
					]));
					return flowWrap;
				})()
			]),

			/* 3. 在线终端（可编辑网络拓扑 + 在线列表，仅显示在线端口与在线设备） */
			E('section', { class: 'zg-card' }, [
				E('div', { class: 'zg-card-head' }, [
					E('div', {}, [
						E('div', { class: 'zg-card-title', style: 'margin:0;' }, '在线终端'),
						E('div', { class: 'pg-muted', style: 'font-size:12px;' }, '仅显示在线端口与在线终端；拖动卡片调整位置，拖到上游卡片更改挂载，双击编辑或删除。')
					]),
					searchInput
				]),
				E('div', { class: 'zt-toolbar' }, [
					E('div', { class: 'zt-btn-group' }, [
						E('button', { type: 'button', class: 'btn', click: function() { openNodeModal(null); } }, '+ 添加设备'),
						E('button', { type: 'button', class: 'btn', click: autoLayout }, '整理拓扑'),
						saveBtn,
						undoBtn,
						saveStateEl
					]),
					E('div', { class: 'zt-btn-group' }, [
						E('button', { type: 'button', class: 'btn', click: function() { setZoom(zoom - 0.1); } }, '-'),
						zoomValEl,
						E('button', { type: 'button', class: 'btn', click: function() { setZoom(zoom + 0.1); } }, '+'),
						E('button', { type: 'button', class: 'btn', click: function() { setZoom(1.0); stageWrap.scrollLeft = 0; stageWrap.scrollTop = 0; } }, '适应画布')
					])
				]),
				stageWrap,
				E('div', { class: 'zt-status-chips' }, [ chipCount, chipFdb ]),
				E('div', { class: 'zt-table-wrap' }, [
					E('table', { class: 'zt-table' }, [
						E('thead', {}, [ E('tr', {}, [ E('th', {}, '设备名称'), E('th', {}, 'IP 地址'), E('th', {}, 'MAC 地址'), E('th', {}, '接入端口'), E('th', {}, '状态') ]) ]),
						tbody
					])
				])
			])
		]);

		applyOverview(initial);
		applyTopo(initTopo);
		window.addEventListener('resize', drawFlowWires);
		poll.add(function() {
			return fetchCombined().then(applyCombined).catch(function() {});
		}, 3);

		return root;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
