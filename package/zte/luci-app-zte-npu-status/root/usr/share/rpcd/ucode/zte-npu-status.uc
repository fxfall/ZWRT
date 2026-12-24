'use strict';

import { readfile, access } from 'fs';

function read_str(path) {
	let s = readfile(path);
	return s ? trim(s) : null;
}

function parse_int(str) {
	if (str == null)
		return 0;
	let v = +str;
	return (v == v) ? int(v) : 0;
}

function kv_num(line, key) {
	let m = match(line, regexp(`\\b${key}=([0-9]+)`));
	return m ? parse_int(m[1]) : 0;
}

function parse_flows() {
	let raw = readfile('/sys/kernel/debug/zx279133-flows-19000000.ethernet');
	if (!raw)
		return { available: false };

	let total = 0, up = 0, down = 0, v4 = 0, v6 = 0;
	let stat_seen = {};
	let stat_pkts = 0, stat_bytes = 0;

	for (let line in split(raw, '\n')) {
		if (!length(line))
			continue;
		let parts = split(line, ' ');
		if (length(parts) < 4)
			continue;
		total++;
		if (parts[1] == 'up')
			up++;
		else if (parts[1] == 'down')
			down++;

		if (index(line, 'snat6 1') >= 0 || index(line, 'dnat6 1') >= 0)
			v6++;
		else
			v4++;

		let sm = match(line, /\bstat ([0-9]+) packets ([0-9]+) bytes ([0-9]+)/);
		if (sm && !stat_seen[sm[1]]) {
			stat_seen[sm[1]] = true;
			stat_pkts += parse_int(sm[2]);
			stat_bytes += parse_int(sm[3]);
		}
	}

	return {
		available: true,
		total: total,
		up: up,
		down: down,
		stat_packets: stat_pkts,
		stat_bytes: stat_bytes
	};
}

function parse_tm_drops() {
	let raw = readfile('/sys/kernel/debug/zx279133-tm-drops');
	if (!raw)
		return { available: false };

	let res = {
		available: true,
		in_fwd: 0,
		in_drop: 0,
		out_fwd: 0,
		out_drop: 0,
		qmg_enq_drop: 0,
		bp_fail: 0,
		queue_full_dn: 0,
		queue_full_up: 0,
		queue_full_woe: 0
	};

	for (let line in split(raw, '\n')) {
		if (index(line, 'red_total ') == 0) {
			res.in_fwd = kv_num(line, 'in_fwd');
			res.in_drop = kv_num(line, 'in_drop');
			res.out_fwd = kv_num(line, 'out_fwd');
			res.out_drop = kv_num(line, 'out_drop');
		} else if (index(line, 'red_bmu ') == 0) {
			res.bp_fail = kv_num(line, 'bp_fail');
		} else if (index(line, 'red_queue_full ') == 0) {
			res.queue_full_dn = kv_num(line, 'dn');
			res.queue_full_up = kv_num(line, 'up');
			res.queue_full_woe = kv_num(line, 'woe');
		} else if (index(line, 'qmg ') == 0) {
			res.qmg_enq_drop = kv_num(line, 'enq_drop');
		}
	}

	return res;
}

function parse_woe() {
	let raw = readfile('/sys/kernel/debug/zx279133_woe');
	if (!raw)
		return { available: false, bands: [] };

	let res = {
		available: true,
		tkpla_err: 0,
		bands: []
	};

	let cur = null;
	for (let line in split(raw, '\n')) {
		if (index(line, 'soc=') == 0) {
			res.tkpla_err = kv_num(line, 'tkpla_err');
		} else if (index(line, 'woe0:') == 0 || index(line, 'woe1:') == 0) {
			let name = substr(line, 0, 4);
			cur = {
				name: name,
				band: (name == 'woe0') ? '2.4 GHz' : '5 GHz',
				init: kv_num(line, 'init'),
				enabled: kv_num(line, 'en'),
				tx_irqs: kv_num(line, 'tx_irqs'),
				rx_irqs: kv_num(line, 'rx_irqs'),
				batches: kv_num(line, 'batches'),
				heals: kv_num(line, 'heals'),
				dup_free: kv_num(line, 'dup_free'),
				bad_didx: kv_num(line, 'bad_didx'),
				slab_slots: 0,
				slab_avail: 0,
				slab_pop: 0,
				slab_rec: 0,
				slab_empty: 0
			};
			push(res.bands, cur);
		} else if (cur && index(line, 'rx_slab:') >= 0) {
			cur.slab_slots = kv_num(line, 'slots');
			cur.slab_avail = kv_num(line, 'avail');
			cur.slab_pop = kv_num(line, 'pop');
			cur.slab_rec = kv_num(line, 'rec');
			cur.slab_empty = kv_num(line, 'empty');
		}
	}

	return res;
}

function parse_reorder() {
	let raw = readfile('/sys/kernel/debug/zx279133_reorder');
	if (!raw)
		return { available: false };

	let active = 0, total = 0, bar = 0, flag9 = 0, flag11 = 0;
	for (let line in split(raw, '\n')) {
		if (index(line, 'reo_traps:') == 0) {
			bar = kv_num(line, 'bar');
			let m9 = match(line, /\b9:([0-9]+)/);
			let m11 = match(line, /\b11:([0-9]+)/);
			flag9 = m9 ? parse_int(m9[1]) : 0;
			flag11 = m11 ? parse_int(m11[1]) : 0;
		} else if (index(line, 'reo_ba[') == 0) {
			total++;
			if (index(line, 'sw(v=1 ') >= 0)
				active++;
		}
	}

	return {
		available: true,
		active_sessions: active,
		total_slots: total,
		bar_traps: bar,
		stuck_flags: flag9 + flag11
	};
}

function parse_thermal() {
	let temp = read_str('/sys/class/thermal/thermal_zone0/temp');
	if (temp == null)
		return { available: false };

	let t0 = read_str('/sys/class/thermal/thermal_zone0/trip_point_0_temp');
	let t1 = read_str('/sys/class/thermal/thermal_zone0/trip_point_1_temp');
	let ctype = read_str('/sys/class/thermal/cooling_device0/type');
	let ccur = read_str('/sys/class/thermal/cooling_device0/cur_state');
	let cmax = read_str('/sys/class/thermal/cooling_device0/max_state');
	let freq = read_str('/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq');
	let gov = read_str('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor');

	return {
		available: true,
		temp_mc: parse_int(temp),
		trip_passive_mc: t0 ? parse_int(t0) : 0,
		trip_critical_mc: t1 ? parse_int(t1) : 0,
		cooling_type: ctype || '',
		cooling_cur: ccur ? parse_int(ccur) : 0,
		cooling_max: cmax ? parse_int(cmax) : 0,
		cpu_freq_khz: freq ? parse_int(freq) : 0,
		cpu_governor: gov || ''
	};
}

return {
	'luci.zte-npu-status': {
		status: {
			call: function() {
				return {
					fnoffload_loaded: access('/sys/module/zx279133_fnoffload') || access('/sys/kernel/debug/zte-fnoffload-19000000.ethernet'),
					flows: parse_flows(),
					tm: parse_tm_drops(),
					woe: parse_woe(),
					reorder: parse_reorder(),
					thermal: parse_thermal()
				};
			}
		}
	}
};
