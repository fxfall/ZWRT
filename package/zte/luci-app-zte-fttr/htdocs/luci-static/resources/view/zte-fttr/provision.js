'use strict';
'require view';
'require dom';
'require ui';
'require zte-fttr.api as api';

return view.extend({
	load: function() {
		api.ensureCss();
		return api.getDashboard();
	},

	reloadView: function(container) {
		var self = this;
		return api.getDashboard().then(function(d) {
			dom.content(container, self.renderBody(d, container));
		});
	},

	renderBody: function(data, container) {
		var self = this;
		var cfg = (data && data.config) || {};
		var onus = (data && data.onus) || [];
		var olt = (data && data.olt) || {};

		var enInput = E('input', { 'type': 'checkbox', 'checked': cfg.enabled === true ? 'checked' : null });
		var brInput = E('input', { 'type': 'checkbox', 'checked': cfg.auto_bridge !== false ? 'checked' : null });
		var hpInput = E('input', { 'type': 'checkbox', 'checked': cfg.hairpin !== false ? 'checked' : null });
		var upInput = E('input', { 'type': 'checkbox', 'checked': cfg.hw_upstream !== false ? 'checked' : null });
		var upPath = api.upstreamPath(data);
		var rgInput = E('input', { 'type': 'checkbox', 'checked': cfg.rogue_detect !== false ? 'checked' : null });
		var ofInput = E('input', { 'type': 'checkbox', 'checked': cfg.onu_optical_fix !== false ? 'checked' : null });
		var authSel = E('select', { 'class': 'zfttr-select' }, [
			E('option', { 'value': 'auto', 'selected': cfg.auth_mode !== 'whitelist' ? 'selected' : null }, '自动准入（即插即用自动测距上线）'),
			E('option', { 'value': 'whitelist', 'selected': cfg.auth_mode === 'whitelist' ? 'selected' : null }, '严格 SN 白名单准入')
		]);
		/* 0 = 原厂默认值，必须原样保留（不能用 || 兜底） */
		var mbpsVal = function(v) { return (v === null || v === undefined || v === '') ? '0' : String(v); };
		var mbpsOut = function(el) { var v = String(el.value).trim(); return v === '' ? 0 : Number(v); };
		var dbaMode = (cfg.dba_mode === 'hw' || cfg.dba_mode === 'static') ? cfg.dba_mode : 'auto';
		var dbaSel = E('select', { 'class': 'zfttr-select' }, [
			E('option', { 'value': 'auto', 'selected': dbaMode === 'auto' ? 'selected' : null }, '自动（默认：硬件 DBA；原生 1.244G 接收的机型用静态平分）'),
			E('option', { 'value': 'hw', 'selected': dbaMode === 'hw' ? 'selected' : null }, '硬件 DBA（原厂方式，按从光猫上报的需求分配）'),
			E('option', { 'value': 'static', 'selected': dbaMode === 'static' ? 'selected' : null }, '静态平分（每帧固定平分给各从光猫）')
		]);
		var gMbps = E('input', { 'class': 'zfttr-input', 'type': 'number', 'min': '0', 'max': '2488', 'value': mbpsVal(cfg.guaranteed_mbps), 'placeholder': '0 = 原厂默认' });
		var mMbps = E('input', { 'class': 'zfttr-input', 'type': 'number', 'min': '0', 'max': '2488', 'value': mbpsVal(cfg.max_mbps), 'placeholder': '0 = 原厂默认' });
		var dbaReasons = {
			'config': '配置为静态平分',
			'native_rx': '本机上行为原生 1.244G 接收，自动模式不用硬件 DBA',
			'start_guard': '前几次以硬件 DBA 启动都没有完成，保存一次配置后再试',
			'bwmap_not_ready': '带宽图引擎未就绪',
			'start_failed': '硬件 DBA 启动失败',
			'no_grants': '没有从光猫能发上行',
			'no_grants_provisional': '在线从光猫同时静默（暂定：约 1 分钟内没有从光猫回来就重新启用硬件 DBA）',
			'sn_window_stuck': '注册窗口发不出去',
			'table_write_timeout': 'T-CONT 表写入无应答',
			'engine_stalled': '带宽图引擎停止',
			'manual': '手动切换'
		};
		var dbaActive = olt.dba_mode_active === 'hw' ? '硬件 DBA' :
			olt.dba_mode_active === 'static' ? '静态平分' : '未运行';
		var dbaReason = (olt.dba_mode_active === 'static' && olt.dba_fallback_reason) ?
			(dbaReasons[olt.dba_fallback_reason] || olt.dba_fallback_reason) : '';
		var dbaStatus = E('span', { 'style': 'font-size:12.5px;color:var(--zfttr-muted);' }, [
			'当前生效：' + dbaActive + (dbaReason ? '（' + dbaReason + '）' : '') +
			((olt.dba_fallbacks > 0) ? '，运行中已回退 ' + olt.dba_fallbacks + ' 次' : '')
		]);
		var iptvVid = E('input', { 'class': 'zfttr-input', 'type': 'number', 'min': '0', 'max': '4094', 'value': String(cfg.iptv_vlan || 0) });

		/* LOID 认证 */
		var loidMode = cfg.loid_auth || 'legacy';
		var mkOpts = function(list, cur) {
			return list.map(function(o) {
				return E('option', { 'value': o[0], 'selected': cur === o[0] ? 'selected' : null }, o[1]);
			});
		};
		/* An unknown value in uci must not show, and be saved, as "off" */
		var laSel = E('select', { 'class': 'zfttr-select' }, mkOpts((loidMode === 'invalid' ?
			[ ['invalid', '（当前设置无效，请重新选择）'] ] : []).concat([
			['legacy', '关闭（只按 SN 准入，默认）'],
			['loid', '校验 LOID'],
			['loid_pw', '校验 LOID 和密码'],
			['accept_any', '不比对 LOID，读到即放行']
		]), loidMode));
		var lpSel = E('select', { 'class': 'zfttr-select' }, mkOpts([
			['ct_fttr', '电信 FTTR 预设（LOID subGateway，密码 0000000000）'],
			['custom', '自定义 LOID 与密码']
		], cfg.loid_profile || 'ct_fttr'));
		var lmSel = E('select', { 'class': 'zfttr-select' }, mkOpts([
			['auto', '自动（先 CTC ME 65530，再 ITU ONU-G）'],
			['ctc_65530', '只用 CTC ME 65530'],
			['itu_256', '只用 ITU ONU-G (ME 256)']
		], cfg.loid_me || 'auto'));
		var loidIn = E('input', { 'class': 'zfttr-input', 'maxlength': '24', 'value': cfg.loid || '', 'placeholder': '最长 24 个字符' });
		var lpwIn = E('input', { 'class': 'zfttr-input', 'type': 'password', 'maxlength': '12', 'autocomplete': 'new-password',
			'placeholder': cfg.loid_password_set ? '已设置，留空则保持不变' : '未设置，最长 12 个字符' });
		var lpwClr = E('input', { 'type': 'checkbox' });
		var ldInput = E('input', { 'type': 'checkbox', 'checked': cfg.loid_dup_check ? 'checked' : null });
		var lrIn = E('input', { 'class': 'zfttr-input', 'type': 'number', 'min': '5', 'max': '600', 'value': String(cfg.loid_retry_sec || 30) });

		var authText = function(o) {
			var why = { 1: '认证成功', 2: 'LOID 不符', 3: '密码错误', 4: 'LOID 重复' };
			var st = o.auth_state || 'open';
			var tail = o.loid ? (' · ' + o.loid) : '';
			if (!o.online)
				return api.pill('muted', '离线');
			if (st === 'open')
				return api.pill('muted', '未启用');
			if (st === 'ok')
				return api.pill('ok', '已通过' + tail);
			if (st === 'pending')
				return api.pill('warn', (olt.loid_invalid ? '设置无效，暂停放行' : '认证中') + tail);
			return api.pill('err', '已拒绝：' + (why[o.auth_status] || '无结果（未应答或不支持）') + tail +
				(o.auth_retry_s ? ('，' + o.auth_retry_s + ' 秒后重试') : ''));
		};

		var newSn = E('input', { 'class': 'zfttr-input', 'placeholder': '例如 ZTEG1A2B3C4D' });
		var newAlias = E('input', { 'class': 'zfttr-input', 'placeholder': '例如 主卧从光猫' });

		var wlRows = onus.map(function(o) {
			return E('tr', {}, [
				E('td', { 'style': 'font-family:var(--zfttr-mono);' }, [ o.sn || '' ]),
				E('td', {}, [ o.display_name || o.alias || '-' ]),
				E('td', {}, o.whitelisted ? api.pill('ok', '已授权') : api.pill('warn', '未授权')),
				E('td', {}, authText(o)),
				E('td', {}, [ (o.online && o.onu_id >= 0 && loidMode !== 'legacy') ? E('button', {
					'type': 'button',
					'class': 'zfttr-btn',
					'style': 'margin-right:6px;',
					'click': function(ev) {
						var btn = ev.currentTarget;
						if (btn) btn.disabled = true;
						api.oltAction({ cmd: 'reauth', onu_id: o.onu_id }).then(function(res) {
							if (btn) btn.disabled = false;
							if (res && res.ok === false)
								ui.addTimeLimitedNotification(null, E('p', {}, res.error || '重新认证失败'), 4500, 'danger');
							else
								ui.addTimeLimitedNotification(null, E('p', {}, '已重新发起 LOID 认证'), 3000, 'notice');
							self.reloadView(container);
						});
					}
				}, '重新认证') : '', E('button', {
					'type': 'button',
					'class': 'zfttr-btn zfttr-btn-danger',
					'click': function() {
						api.confirmModal('移除白名单记录', '确认移除从光猫 [' + (o.display_name || o.alias || o.sn) + '] 的登记与白名单记录？', '确认移除', function() {
							return api.deleteOnu({ sn: o.sn }).then(function(res) {
								if (!res || res.ok !== false) {
									ui.addTimeLimitedNotification(null, E('p', {}, '已移除白名单记录'), 3000, 'notice');
									self.reloadView(container);
								}
								return res;
							});
						});
					}
				}, '移除记录') ])
			]);
		});

		return E('div', { 'class': 'zfttr-root' }, [
			E('div', { 'class': 'zfttr-card' }, [
				E('div', { 'class': 'zfttr-head' }, [
					E('div', {}, [
						E('h3', { 'class': 'zfttr-title' }, 'FTTR 下行全局业务与上联 GPON 协同配置'),
						E('div', { 'class': 'zfttr-sub' }, '配置下行 OLT 准入策略、TDBA 动态带宽分配、从光猫间二层互访与单线复用 IPTV VLAN 下发')
					])
				]),
				E('div', { 'class': 'zfttr-form' }, [
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, '启用 FTTR 下行光口'), enInput ]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, '自动桥接 fttr0 至 br-lan'), brInput ]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, '允许不同从光猫间二层互访'), hpInput ]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, '从光猫上行硬件转发（NPU 直转，不经 CPU；默认开启）'), upInput ]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, '从光猫上行当前路径'), api.pill(upPath.tone, upPath.text) ]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, '流氓常发光光猫自动隔离'), rgInput ]),
					E('div', { 'class': 'zfttr-row' }, [
						E('label', {}, '自动纠正第三方光猫光功率'),
						E('label', { 'style': 'display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--zfttr-muted);' }, [
							ofInput,
							' 部分第三方光猫（YHTC）上报的收发光功率偏高 30 dB，检测到读数异常时自动纠正，并在光功率旁标注“已纠偏”'
						])
					]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, '从光猫准入认证模式'), authSel ]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, '透传 IPTV 组播 VLAN (0=关闭)'), iptvVid ]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, '上行带宽分配（DBA，修改后重启 FTTR 服务）'), E('div', {}, [ dbaSel, E('br'), dbaStatus ]) ]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, '每个从光猫保证上行带宽 (Mbps，仅硬件 DBA，0 = 原厂 1.6)'), gMbps ]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, '每个从光猫上行带宽上限 (Mbps，仅硬件 DBA，0 = 原厂 1230)'), mMbps ]),
					E('div', { 'class': 'zfttr-actions' }, [
						E('button', {
							'type': 'button',
							'class': 'zfttr-btn zfttr-btn-primary',
							'click': function(ev) {
								var btn = ev.currentTarget;
								if (btn) btn.disabled = true;
								api.setGlobal({
									enabled: enInput.checked,
									auto_bridge: brInput.checked,
									hairpin: hpInput.checked,
									hw_upstream: upInput.checked,
									rogue_detect: rgInput.checked,
									onu_optical_fix: ofInput.checked,
									auth_mode: authSel.value,
									dba_mode: dbaSel.value,
									guaranteed_mbps: mbpsOut(gMbps),
									max_mbps: mbpsOut(mMbps),
									iptv_vlan: Number(iptvVid.value)
								}).then(function(res) {
									if (btn) btn.disabled = false;
									if (res && res.ok === false)
										ui.addTimeLimitedNotification(null, E('p', {}, [res.error || '配置保存失败']), 4500, 'danger');
									else {
										ui.addTimeLimitedNotification(null, E('p', {}, [(res && res.restarted) ?
											'设置已更改，FTTR 服务正在重启，从光猫会重新注册' : 'FTTR 全局业务配置已保存']), 3000, 'notice');
										/* zte-fttrd reloads in the background; show the path it ends up with */
										window.setTimeout(function() { self.reloadView(container); }, 3000);
									}
								}).catch(function(err) {
									if (btn) btn.disabled = false;
									ui.addTimeLimitedNotification(null, E('p', {}, [(err && err.message) ? err.message : String(err)]), 4500, 'danger');
								});
							}
						}, '保存并应用')
					])
				])
			]),
			E('div', { 'class': 'zfttr-card' }, [
				E('div', { 'class': 'zfttr-head' }, [
					E('div', {}, [
						E('h3', { 'class': 'zfttr-title' }, 'LOID 认证'),
						E('div', { 'class': 'zfttr-sub' }, '通过 SN 准入后，再按从光猫上报的 LOID（逻辑标识）和密码决定是否放行业务。认证通过前，从光猫只保留 OMCI 管理通道，不转发任何数据。')
					])
				]),
				(olt.loid_invalid || cfg.loid_auth === 'invalid') ? E('div', {
					'style': 'border-left:4px solid #dc2626;background:rgba(220,38,38,0.08);padding:10px 14px;margin-bottom:12px;'
				}, 'LOID 认证设置无效：新接入的从光猫只保留管理通道，不会放行业务。请检查后重新保存下面的设置。') : '',
				E('div', { 'class': 'zfttr-form' }, [
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, '认证模式'), laSel ]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, 'LOID 预设'), lpSel ]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, 'LOID（自定义预设时使用）'), loidIn ]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, 'LOID 密码（自定义预设时使用）'), lpwIn ]),
					E('div', { 'class': 'zfttr-row' }, [
						E('label', {}, '清除已保存的密码'),
						E('label', { 'style': 'display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--zfttr-muted);' }, [ lpwClr, ' 保存时删除已保存的 LOID 密码' ])
					]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, '读取 LOID 的实体'), lmSel ]),
					E('div', { 'class': 'zfttr-row' }, [
						E('label', {}, '拒绝重复的 LOID'),
						E('label', { 'style': 'display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--zfttr-muted);' }, [ ldInput, ' 同一个 LOID 只放行一台从光猫（只在自定义预设加“校验 LOID”或“校验 LOID 和密码”时生效）' ])
					]),
					E('div', { 'class': 'zfttr-row' }, [ E('label', {}, '被拒绝后的重试间隔（秒，每次加倍，最长 600）'), lrIn ]),
					E('div', { 'class': 'zfttr-sub', 'style': 'margin:6px 0 10px;' }, '电信 FTTR 预设按 LOID subGateway、密码 0000000000 校验；ZWRT 从光猫只有在其本机设置 pon.main.fttr_slave=1 后才上报这组值（默认关闭，以免伪造的 OLT 换走运营商 LOID）。开启后，页面会显示每台从光猫上报的 LOID。保存后，已在线的从光猫会重新注册，并按新规则认证。'),
					E('div', { 'class': 'zfttr-actions' }, [
						E('button', {
							'type': 'button',
							'class': 'zfttr-btn zfttr-btn-primary',
							'click': function(ev) {
								var btn = ev.currentTarget;
								if (btn) btn.disabled = true;
								api.setLoid({
									loid_auth: laSel.value,
									loid_profile: lpSel.value,
									loid: loidIn.value,
									loid_password: lpwIn.value,
									clear_loid_password: lpwClr.checked,
									loid_me: lmSel.value,
									loid_dup_check: ldInput.checked,
									loid_retry_sec: Number(lrIn.value)
								}).then(function(res) {
									if (btn) btn.disabled = false;
									if (res && res.ok === false)
										ui.addTimeLimitedNotification(null, E('p', {}, res.error || 'LOID 认证设置保存失败'), 4500, 'danger');
									else {
										ui.addTimeLimitedNotification(null, E('p', {}, 'LOID 认证设置已生效'), 3000, 'notice');
										self.reloadView(container);
									}
								}).catch(function(err) {
									if (btn) btn.disabled = false;
									ui.addTimeLimitedNotification(null, E('p', {}, (err && err.message) ? err.message : String(err)), 4500, 'danger');
								});
							}
						}, '保存 LOID 设置')
					])
				])
			]),
			E('div', { 'class': 'zfttr-card' }, [
				E('div', { 'class': 'zfttr-head' }, [ E('h3', { 'class': 'zfttr-title' }, '预设从光猫白名单与房间别名') ]),
				E('div', { 'class': 'zfttr-actions', 'style': 'margin-bottom:12px;' }, [
					E('div', { 'style': 'flex:1;min-width:180px;' }, newSn),
					E('div', { 'style': 'flex:1;min-width:160px;' }, newAlias),
					E('button', {
						'type': 'button',
						'class': 'zfttr-btn zfttr-btn-primary',
						'click': function(ev) {
							var btn = ev.currentTarget;
							if (btn) btn.disabled = true;
							api.saveOnu({ sn: newSn.value, alias: newAlias.value, whitelisted: true }).then(function(res) {
								if (btn) btn.disabled = false;
								if (res && res.ok === false) {
									ui.addTimeLimitedNotification(null, E('p', {}, [res.error || '添加白名单失败']), 4500, 'danger');
								} else {
									newSn.value = '';
									newAlias.value = '';
									ui.addTimeLimitedNotification(null, E('p', {}, ['已添加白名单节点']), 3000, 'notice');
									self.reloadView(container);
								}
							}).catch(function(err) {
								if (btn) btn.disabled = false;
								ui.addTimeLimitedNotification(null, E('p', {}, [(err && err.message) ? err.message : String(err)]), 4500, 'danger');
							});
						}
					}, '添加白名单节点')
				]),
				E('div', { 'class': 'zfttr-table-wrap' }, [
					E('table', { 'class': 'zfttr-table' }, [
						E('thead', {}, E('tr', {}, [ E('th', {}, '序列号 (SN)'), E('th', {}, '房间别名'), E('th', {}, '白名单状态'), E('th', {}, 'LOID 认证'), E('th', {}, '操作') ])),
						E('tbody', {}, wlRows.length ? wlRows : [
							E('tr', {}, E('td', { 'colspan': 5, 'style': 'text-align:center;color:var(--zfttr-muted);padding:16px;' }, '暂无白名单登记记录'))
						])
					])
				])
			])
		]);
	},

	render: function(data) {
		var container = E('div');
		dom.content(container, this.renderBody(data, container));
		return container;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
