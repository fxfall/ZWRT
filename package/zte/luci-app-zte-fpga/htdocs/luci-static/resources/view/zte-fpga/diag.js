'use strict';
'require view';
'require dom';
'require ui';
'require zte-fpga.api as api';

return view.extend({
	load: function() {
		return Promise.all([
			api.status().catch(function() { return {}; }),
			api.diag().catch(function() { return {}; }),
			api.logs(120).catch(function() { return {}; })
		]);
	},

	render: function(data) {
		var st = data[0] || {};
		var katWrap = E('div', { 'style': 'margin-bottom:12px;' });
		var diagPre = E('pre', { 'class': 'command-output', 'style': 'max-height:360px;overflow:auto;' }, [ (data[1] && data[1].diag) || _('暂无诊断信息') ]);
		var logPre = E('pre', { 'class': 'command-output', 'style': 'max-height:320px;overflow:auto;' }, [ (data[2] && data[2].logs) || _('暂无 FPGA 相关日志') ]);

		var renderKat = function(k) {
			if (!k) {
				dom.content(katWrap, [ api.badge('neutral', _('尚未执行硬件 KAT 自检')) ]);
				return;
			}
			dom.content(katWrap, [
				k.ok ? api.badge('success', '总结果 PASS (' + (k.elapsed_us || 0) + ' us)') : api.badge('danger', '总结果 FAIL'),
				k.aes128_ok ? api.badge('success', 'AES-128-GCM NIST OK') : api.badge('danger', 'AES-128-GCM FAIL'),
				k.aes256_ok ? api.badge('success', 'AES-256-GCM NIST OK') : api.badge('danger', 'AES-256-GCM FAIL'),
				k.chacha20_ok ? api.badge('success', 'ChaCha20-Poly1305 RFC8439 OK') : api.badge('danger', 'ChaCha20 FAIL'),
				k.tamper_reject_ok ? api.badge('success', '防篡改 Tag 负向校验 OK') : api.badge('danger', '防篡改校验 FAIL')
			]);
		};
		renderKat(st.last_kat);

		var btnKat = E('button', {
			'type': 'button',
			'class': 'btn cbi-button cbi-button-positive',
			'style': 'margin-right:8px;',
			'click': function() {
				btnKat.disabled = true;
				api.kat().then(function(res) {
					btnKat.disabled = false;
					renderKat(res);
				}).catch(function(err) {
					btnKat.disabled = false;
					ui.addNotification(null, E('p', {}, [ String(err) ]), 'danger');
				});
			}
		}, [ _('立即执行槽位 511 硬件 KAT 自检') ]);

		var btnRefresh = E('button', {
			'type': 'button',
			'class': 'btn cbi-button cbi-button-action',
			'click': function() {
				btnRefresh.disabled = true;
				Promise.all([ api.diag(), api.logs(120) ]).then(function(r) {
					btnRefresh.disabled = false;
					dom.content(diagPre, [ (r[0] && r[0].diag) || '' ]);
					dom.content(logPre, [ (r[1] && r[1].logs) || _('暂无 FPGA 相关日志') ]);
				}).catch(function() { btnRefresh.disabled = false; });
			}
		}, [ _('刷新寄存器与日志快照') ]);

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, [ _('FPGA 硬件自检与链路诊断') ]),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, [ _('非侵入式密码学已知答案自检 (Slot 511 Hardware KAT)') ]),
				katWrap,
				E('div', {}, [ btnKat, btnRefresh ])
			]),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, [ _('硬件寄存器、XMAC0 链路与 Mode A NPU 流表快照') ]),
				diagPre
			]),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, [ _('内核与守护进程运行日志') ]),
				logPre
			])
		]);
	}
});
