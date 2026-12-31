'use strict';
'require baseclass';
'require ui';
'require rpc';
'require poll';
'require graphite.icons as icons';

var callToolbarStats = rpc.declare({
	object: 'luci.zwrt-graphite',
	method: 'toolbar',
	expect: { '': {} }
});

function fmtToolbarRate(bps) {
	var kbps = (bps * 8) / 1000;
	if (kbps >= 1000) return (kbps / 1000).toFixed(2) + ' Mb/s';
	return Math.max(0, kbps).toFixed(0) + ' Kb/s';
}

function annotatePaths(node, base) {
	var children = ui.menu.getChildren(node);
	for (var i = 0; i < children.length; i++) {
		var c = children[i];
		c._path = base.concat([c.name]);
		annotatePaths(c, c._path);
	}
}

return baseclass.extend({
	__init__: function() {
		ui.menu.load().then(L.bind(this.render, this));
	},

	buildSearchModal: function(menu) {
		var entries = [];
		annotatePaths(menu, ['admin']);
		var adminChildren = ui.menu.getChildren(menu);
		for (var i = 0; i < adminChildren.length; i++) {
			var g = adminChildren[i];
			var gl = g.title ? _(g.title) : g.name;
			var sub = ui.menu.getChildren(g);
			for (var j = 0; j < sub.length; j++) {
				var s = sub[j];
				entries.push({
					title: s.title ? _(s.title) : s.name,
					trail: gl,
					url: L.url.apply(L, s._path)
				});
				var sub2 = ui.menu.getChildren(s);
				for (var k = 0; k < sub2.length; k++) {
					var s2 = sub2[k];
					entries.push({
						title: s2.title ? _(s2.title) : s2.name,
						trail: gl + ' / ' + (s.title ? _(s.title) : s.name),
						url: L.url.apply(L, s2._path)
					});
				}
			}
		}

		var input = E('input', {
			type: 'search',
			placeholder: '搜索菜单功能（如 PON、SQM、IPTV、MWAN3、防火墙...）',
			style: 'width:100%;margin-bottom:10px;'
		});
		var list = E('div', { style: 'max-height:360px;overflow:auto;display:flex;flex-direction:column;gap:4px;' });

		function renderList(q) {
			var term = (q || '').trim().toLowerCase();
			list.textContent = '';
			var count = 0;
			for (var i = 0; i < entries.length; i++) {
				var e = entries[i];
				if (term && (e.title + ' ' + e.trail).toLowerCase().indexOf(term) === -1)
					continue;
				list.appendChild(E('a', {
					href: e.url,
					class: 'zg-search-item'
				}, [
					E('strong', {}, e.title),
					E('span', { class: 'pg-muted', style: 'font-size:12px;' }, e.trail)
				]));
				if (++count >= 40) break;
			}
			if (!count)
				list.appendChild(E('div', { class: 'pg-muted', style: 'padding:12px;text-align:center;' }, '未找到匹配菜单'));
		}

		input.addEventListener('input', function() { renderList(input.value); });
		renderList('');

		ui.showModal('查找功能', [
			input,
			list,
			E('div', { class: 'right', style: 'margin-top:12px;' }, [
				E('button', { class: 'btn', click: ui.hideModal }, _('Close'))
			])
		]);
		setTimeout(function() { input.focus(); }, 50);
	},

	render: function(tree) {
		var nav = document.getElementById('pg-navigation');
		var sidebar = document.getElementById('pg-sidebar');
		var drawer = document.getElementById('pg-drawer');
		var globalActions = document.getElementById('pg-global-actions');
		var bottom = document.getElementById('pg-sidebar-bottom');
		var crumb = document.getElementById('pg-crumb');
		var tabmenu = document.getElementById('tabmenu');

		var adminNode = tree.children && tree.children.admin ? tree.children.admin : tree;
		var activePath = (L.env.requestpath || []).slice();
		if (activePath[0] === 'admin') activePath.shift();

		var shell = document.querySelector('.pg-shell');
		var isNarrow = function() { return window.innerWidth <= 900; };
		try {
			if (shell && !isNarrow() && localStorage.getItem('graphite.compact') === '1')
				shell.classList.add('pg-compact');
		} catch (e) {}

		if (drawer && sidebar && shell) {
			drawer.addEventListener('click', function() {
				if (isNarrow()) {
					shell.classList.toggle('pg-open');
				} else {
					delete shell.dataset.tempExpand;
					var compact = shell.classList.toggle('pg-compact');
					try { localStorage.setItem('graphite.compact', compact ? '1' : '0'); } catch (e) {}
				}
			});
			shell.addEventListener('click', function(ev) {
				if (sidebar.contains(ev.target) || drawer.contains(ev.target))
					return;
				if (isNarrow() && shell.classList.contains('pg-open')) {
					shell.classList.remove('pg-open');
				} else if (!isNarrow() && shell.dataset.tempExpand === '1') {
					delete shell.dataset.tempExpand;
					shell.classList.add('pg-compact');
				}
			});
			document.addEventListener('keydown', function(ev) {
				if (ev.key !== 'Escape') return;
				if (shell.classList.contains('pg-open'))
					shell.classList.remove('pg-open');
				else if (!isNarrow() && shell.dataset.tempExpand === '1') {
					delete shell.dataset.tempExpand;
					shell.classList.add('pg-compact');
				}
			});
		}

		// Toolbar actions: Search + Dark/Light segmented switch (moon / sun)
		if (globalActions) {
			globalActions.textContent = '';

			var makeSvg = function(paths) {
				var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
				svg.setAttribute('viewBox', '0 0 24 24');
				svg.setAttribute('width', '15');
				svg.setAttribute('height', '15');
				svg.setAttribute('fill', 'none');
				svg.setAttribute('stroke', 'currentColor');
				svg.setAttribute('stroke-width', '1.9');
				svg.setAttribute('stroke-linecap', 'round');
				svg.setAttribute('stroke-linejoin', 'round');
				svg.innerHTML = paths;
				return svg;
			};

			var searchBtn = E('button', {
				type: 'button',
				class: 'zg-search-btn',
				title: '查找功能',
				'aria-label': '查找功能',
				click: L.bind(function() { this.buildSearchModal(adminNode); }, this)
			}, [
				makeSvg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
				E('span', { class: 'zg-search-label' }, '查找功能')
			]);

			var darkBtn = E('button', {
				type: 'button',
				class: 'zg-theme-btn',
				title: '深色模式',
				'aria-label': '深色模式'
			}, [ makeSvg('<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>') ]);

			var lightBtn = E('button', {
				type: 'button',
				class: 'zg-theme-btn',
				title: '浅色模式',
				'aria-label': '浅色模式'
			}, [ makeSvg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/>') ]);

			function syncThemeBtns() {
				var isDark = document.documentElement.dataset.darkmode !== 'false';
				darkBtn.classList.toggle('active', isDark);
				lightBtn.classList.toggle('active', !isDark);
				darkBtn.setAttribute('aria-pressed', isDark ? 'true' : 'false');
				lightBtn.setAttribute('aria-pressed', isDark ? 'false' : 'true');
			}

			function applyTheme(mode) {
				var isDark = mode !== 'light';
				document.documentElement.dataset.darkmode = isDark ? 'true' : 'false';
				document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
				try { localStorage.setItem('graphite.theme', isDark ? 'dark' : 'light'); } catch (e) {}
				syncThemeBtns();
			}

			darkBtn.addEventListener('click', function() { applyTheme('dark'); });
			lightBtn.addEventListener('click', function() { applyTheme('light'); });
			syncThemeBtns();

			var themeSwitch = E('div', { class: 'zg-theme-switch', role: 'group', 'aria-label': '主题切换' }, [
				darkBtn,
				lightBtn
			]);

			var dlChip = E('span', { class: 'zg-tb-stat ok', title: '下载速率' }, '↓ 0 Kb/s');
			var ulChip = E('span', { class: 'zg-tb-stat info', title: '上传速率' }, '↑ 0 Kb/s');
			var cpuUseVal = E('span', {}, '—%');
			var tmpVal = E('span', {}, '—°C');
			var ramVal = E('span', {}, '—%');
			var cpuUseChip = E('span', { class: 'zg-tb-stat cpu', title: 'CPU 占用率' }, [
				makeSvg('<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3m6-3v3M9 20v3m6-3v3M20 9h3m-3 6h3M1 9h3m-3 6h3"/>'),
				E('span', { class: 'zg-tb-label' }, 'CPU '), cpuUseVal
			]);
			var tmpChip = E('span', { class: 'zg-tb-stat temp', title: 'CPU 温度' }, [
				makeSvg('<path d="M14 14.76V3.5a2.5 2.5 0 0 0-5 0v11.26a4.5 4.5 0 1 0 5 0z"/>'),
				E('span', { class: 'zg-tb-label' }, '温度 '), tmpVal
			]);
			var ramChip = E('span', { class: 'zg-tb-stat ram', title: 'RAM 内存占用' }, [
				makeSvg('<path d="M6 19v-3m4 3v-3m4 3v-3m4 3v-3M3 7h18v9H3z"/>'),
				E('span', { class: 'zg-tb-label' }, 'RAM '), ramVal
			]);
			var tbStats = E('div', { class: 'zg-tb-stats' }, [ dlChip, ulChip, cpuUseChip, tmpChip, ramChip ]);
			var prevTb = null;

			function updateToolbarStats(d) {
				if (!d) return;
				if (d.temp_c != null) {
					var tc = Number(d.temp_c);
					tmpVal.textContent = tc.toFixed(0) + '°C';
					tmpChip.className = 'zg-tb-stat ' + (tc >= 65 ? 'bad' : 'temp');
				}
				if (d.ram_pct != null) {
					var rp = Number(d.ram_pct);
					ramVal.textContent = rp + '%';
					ramChip.className = 'zg-tb-stat ' + (rp >= 85 ? 'bad' : 'ram');
				}
				var cs = d.cpu_stat || null;
				if (prevTb && prevTb.cs && cs) {
					var dtCpu = (cs.total || 0) - (prevTb.cs.total || 0);
					var diCpu = (cs.idle || 0) - (prevTb.cs.idle || 0);
					if (dtCpu > 0) {
						var pct = Math.max(0, Math.min(100, Math.round(((dtCpu - diCpu) * 100) / dtCpu)));
						cpuUseVal.textContent = pct + '%';
						cpuUseChip.className = 'zg-tb-stat ' + (pct >= 80 ? 'bad' : 'cpu');
					}
				}
				var wnd = d.wan_netdev || {};
				var now = Date.now();
				if (prevTb && now > prevTb.ts) {
					var dt = (now - prevTb.ts) / 1000;
					var drx = Math.max(0, (wnd.rx_bytes || 0) - prevTb.rx) / dt;
					var dtx = Math.max(0, (wnd.tx_bytes || 0) - prevTb.tx) / dt;
					dlChip.textContent = '↓ ' + fmtToolbarRate(drx);
					ulChip.textContent = '↑ ' + fmtToolbarRate(dtx);
				}
				prevTb = { ts: now, rx: wnd.rx_bytes || 0, tx: wnd.tx_bytes || 0, cs: cs };
			}

			var lastExtTs = 0;
			window.addEventListener('zwrt-overview-data', function(ev) {
				lastExtTs = Date.now();
				updateToolbarStats(ev.detail);
			});
			callToolbarStats().then(updateToolbarStats).catch(function() {});
			poll.add(function() {
				if (Date.now() - lastExtTs < 5000)
					return Promise.resolve();
				return callToolbarStats().then(updateToolbarStats).catch(function() {});
			}, 3);

			var toolbar = globalActions.parentNode;
			if (toolbar)
				toolbar.insertBefore(tbStats, globalActions);
			else
				globalActions.appendChild(tbStats);
			globalActions.appendChild(searchBtn);
			globalActions.appendChild(themeSwitch);
		}

		// Sidebar navigation groups
		if (nav) {
			nav.textContent = '';
			var groups = ui.menu.getChildren(adminNode);
			var ul = E('ul', { class: 'pg-nav-list' });

			groups.forEach(function(g) {
				if (g.name === 'logout' || g.name === 'translations')
					return;
				var children = ui.menu.getChildren(g);
				var isActiveGroup = activePath[0] === g.name;
				var groupTitle = g.title ? _(g.title) : g.name;
				var iconName = ({ status: 'home', system: 'settings', network: 'network', services: 'box', vpn: 'shield', nas: 'nas', statistics: 'activity', modem: 'signal' })[g.name] || 'devices';
				var li = E('li', { class: 'pg-nav-group' + (isActiveGroup ? ' open active' : '') });

				var btn = E('button', {
					type: 'button',
					class: 'pg-nav-head',
					title: groupTitle,
					'aria-label': groupTitle,
					click: function() {
						var willOpen = !li.classList.contains('open');
						Array.prototype.forEach.call(ul.querySelectorAll('.pg-nav-group.open'), function(other) {
							if (other !== li) other.classList.remove('open');
						});
						if (shell && shell.classList.contains('pg-compact') && !isNarrow()) {
							shell.dataset.tempExpand = '1';
							shell.classList.remove('pg-compact');
							li.classList.add('open');
							return;
						}
						if (!children.length) {
							location.href = L.url('admin', g.name);
							return;
						}
						li.classList.toggle('open', willOpen);
					}
				}, [
					E('span', { class: 'pg-nav-icon' }, icons.node ? icons.node(iconName) : null),
					E('span', { class: 'pg-nav-label' }, groupTitle),
					children.length ? E('span', { class: 'pg-nav-caret' }, '›') : ''
				]);
				li.appendChild(btn);

				if (children.length) {
					var subUl = E('ul', { class: 'pg-nav-sub' });
					children.forEach(function(c) {
						var active = isActiveGroup && activePath[1] === c.name;
						if (active && crumb)
							crumb.textContent = groupTitle + ' / ' + (c.title ? _(c.title) : c.name);
						subUl.appendChild(E('li', {}, [
							E('a', {
								href: L.url('admin', g.name, c.name),
								class: active ? 'active' : ''
							}, c.title ? _(c.title) : c.name)
						]));
					});
					li.appendChild(subUl);
				}
				ul.appendChild(li);
			});

			nav.appendChild(ul);
		}

		// Render third-level tabs in #tabmenu if present
		if (tabmenu && activePath.length >= 2) {
			var gNode = adminNode.children && adminNode.children[activePath[0]];
			var sNode = gNode && gNode.children && gNode.children[activePath[1]];
			var tabs = sNode ? ui.menu.getChildren(sNode) : [];
			if (tabs.length > 1) {
				tabmenu.style.display = '';
				tabmenu.textContent = '';
				var tul = E('ul', { class: 'tabs' });
				tabs.forEach(function(t) {
					var isCur = activePath[2] === t.name;
					tul.appendChild(E('li', { class: isCur ? 'active' : '' }, [
						E('a', { href: L.url('admin', activePath[0], activePath[1], t.name) }, t.title ? _(t.title) : t.name)
					]));
				});
				tabmenu.appendChild(tul);
			}
		}

		// Sidebar bottom: logout button with icon
		if (bottom) {
			bottom.textContent = '';
			bottom.style.display = '';
			bottom.appendChild(E('a', {
				href: L.url('admin/logout'),
				class: 'zg-sb-logout-btn',
				title: '退出登录',
				'aria-label': '退出登录'
			}, [
				E('span', { class: 'pg-nav-icon' }, icons.node ? icons.node('logout') : null),
				E('span', { class: 'pg-nav-label' }, '退出登录')
			]));
		}
	}
});
