'use strict';
'require view';
'require rpc';
'require ui';

/*
 * SR7420 LED board control.
 *
 * All work is done by /usr/sbin/sr7420-led through the rpcd object
 * luci.sr7420-led.  The page never writes sysfs directly.
 */

var callStatus = rpc.declare({
	object: 'luci.sr7420-led',
	method: 'status',
	expect: { '': {} }
});

var callConfig = rpc.declare({
	object: 'luci.sr7420-led',
	method: 'get_config',
	expect: { '': {} }
});

var callPreview = rpc.declare({
	object: 'luci.sr7420-led',
	method: 'preview',
	params: [ 'mode', 'red', 'green', 'blue', 'bright', 'speed' ],
	expect: { '': {} }
});

var callApply = rpc.declare({
	object: 'luci.sr7420-led',
	method: 'apply',
	params: [ 'event' ],
	expect: { '': {} }
});

var callOff = rpc.declare({
	object: 'luci.sr7420-led',
	method: 'off',
	expect: { '': {} }
});

var callBlink = rpc.declare({
	object: 'luci.sr7420-led',
	method: 'blink',
	params: [ 'count', 'on_ms', 'off_ms' ],
	expect: { '': {} }
});

var callSetScene = rpc.declare({
	object: 'luci.sr7420-led',
	method: 'set_scene',
	params: [ 'name', 'mode', 'red', 'green', 'blue', 'bright', 'speed', 'enable' ],
	expect: { '': {} }
});

var callSetGlobal = rpc.declare({
	object: 'luci.sr7420-led',
	method: 'set_global',
	params: [ 'key', 'value' ],
	expect: { '': {} }
});

var callSetGpio = rpc.declare({
	object: 'luci.sr7420-led',
	method: 'set_gpio',
	params: [ 'led', 'state', 'count', 'on_ms', 'off_ms' ],
	expect: { '': {} }
});

var callRestart = rpc.declare({
	object: 'luci.sr7420-led',
	method: 'restart',
	expect: { '': {} }
});

var callTakeover = rpc.declare({
	object: 'luci.sr7420-led',
	method: 'takeover',
	expect: { '': {} }
});

var MODES = [
	{ value: 0, label: _('Steady') },
	{ value: 1, label: _('Breathe') },
	{ value: 2, label: _('Blink (experimental)') },
	{ value: 3, label: _('Strobe') },
	{ value: 4, label: _('Flow') },
	{ value: 5, label: _('Color gradient (experimental)') },
	{ value: 6, label: _('Color breathe (experimental)') },
	{ value: 7, label: _('Color blink (experimental)') },
	{ value: 8, label: _('Color strobe (experimental)') },
	{ value: 254, label: _('All off') }
];

var SPEEDS = [
	{ value: 1, label: _('1 fastest') },
	{ value: 2, label: _('2 fast') },
	{ value: 3, label: _('3 medium') },
	{ value: 4, label: _('4 slower') },
	{ value: 5, label: _('5 slowest') }
];

var COLORS = [ '#ff0000', '#ff651b', '#ffff00', '#00f8f8', '#ff00ff', '#0525ff', '#ffffff' ];

var SCENE_NAMES = [ 'starting', 'startup', 'speedup', 'night', 'highload', 'attacked', 'mesh', 'offline', 'nobreak' ];

var SCENE_LABELS = {
	starting: _('Boot STARTING'),
	startup: _('Ready STARTUP'),
	speedup: _('Speedup SPEEDUP'),
	night: _('Night NIGHT'),
	highload: _('High load HIGHLOAD'),
	attacked: _('Attacked ATTACKED'),
	mesh: _('MESH'),
	offline: _('Offline OFFLINE'),
	nobreak: _('Do Not Disturb NOBREAK')
};

function toInt(value, fallback, min, max) {
	var n = parseInt(value, 10);

	if (isNaN(n))
		return fallback;

	return Math.min(max, Math.max(min, n));
}

function hexToRgb(hex) {
	var m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');

	if (!m)
		return null;

	return [ parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16) ];
}

function rgbToHex(r, g, b) {
	function part(v) {
		var s = Math.max(0, Math.min(255, parseInt(v, 10) || 0)).toString(16);
		return (s.length < 2) ? '0' + s : s;
	}

	return '#' + part(r) + part(g) + part(b);
}

function modeLabel(value) {
	var i;

	for (i = 0; i < MODES.length; i++)
		if (MODES[i].value == value)
			return MODES[i].label;

	return String(value);
}

function selectOptions(list, current) {
	return list.map(function(item) {
		var attrs = { 'value': String(item.value) };

		if (String(item.value) === String(current))
			attrs.selected = 'selected';

		return E('option', attrs, item.label);
	});
}

function sceneNameOptions(names, labels, current) {
	return names.map(function(name) {
		var attrs = { 'value': name };

		if (name === current)
			attrs.selected = 'selected';

		return E('option', attrs, labels[name] || name);
	});
}

return view.extend({
	load: function() {
		return Promise.all([ callStatus(), callConfig() ]).then(function(res) {
			return {
				status: res[0] || {},
				config: res[1] || {}
			};
		}).catch(function(err) {
			return {
				status: {},
				config: {},
				error: (err && err.message) ? err.message : String(err)
			};
		});
	},

	notifyResult: function(res, okText) {
		if (res && res.ok === 1)
			ui.addNotification(null, E('p', {}, okText), 'info');
		else
			ui.addNotification(null, E('p', {},
				(res && res.message) ? res.message : _('Operation failed')), 'danger');
	},

	notifyError: function(err) {
		ui.addNotification(null, E('p', {},
			_('Operation failed: ') + ((err && err.message) ? err.message : String(err))), 'danger');
	},

	runCall: function(promise, okText) {
		var self = this;

		return promise.then(function(res) {
			self.notifyResult(res, okText);
			return res;
		}).catch(function(err) {
			self.notifyError(err);
			return null;
		});
	},

	readQuick: function() {
		var rgb = hexToRgb(document.getElementById('qc-color').value) || [ 255, 255, 255 ];

		return {
			mode: toInt(document.getElementById('qc-mode').value, 0, 0, 254),
			rgb: rgb,
			bright: toInt(document.getElementById('qc-bright').value, 100, 0, 100),
			speed: toInt(document.getElementById('qc-speed').value, 5, 1, 5)
		};
	},

	handleQuickPreview: function() {
		var q = this.readQuick();

		return this.runCall(callPreview(q.mode, q.rgb[0], q.rgb[1], q.rgb[2], q.bright, q.speed),
			_('Preview applied: ') + modeLabel(q.mode) + ' ' + rgbToHex(q.rgb[0], q.rgb[1], q.rgb[2]));
	},

	handleQuickColor: function(hex) {
		document.getElementById('qc-color').value = hex;
		return this.handleQuickPreview();
	},

	handleQuickOff: function() {
		return this.runCall(callOff(), _('LED board off'));
	},

	handleQuickBlink: function() {
		return this.runCall(callBlink(2, 200, 250), _('blinked twice'));
	},

	handlePreviewScene: function(name) {
		var mode = toInt(document.getElementById('sc-' + name + '-mode').value, 0, 0, 254);
		var rgb = hexToRgb(document.getElementById('sc-' + name + '-color').value) || [ 255, 255, 255 ];
		var bright = toInt(document.getElementById('sc-' + name + '-bright').value, 100, 0, 100);
		var speed = toInt(document.getElementById('sc-' + name + '-speed').value, 5, 1, 5);

		return this.runCall(callPreview(mode, rgb[0], rgb[1], rgb[2], bright, speed),
			_('Previewed scene ') + (SCENE_LABELS[name] || name));
	},

	handleApplyScene: function() {
		return this.runCall(callApply('ready'), _('Ready scene applied'));
	},

	handleSaveScenes: function() {
		var self = this;
		var chain = Promise.resolve();

		this.sceneNames.forEach(function(name) {
			chain = chain.then(function() {
				var mode = toInt(document.getElementById('sc-' + name + '-mode').value, 0, 0, 254);
				var rgb = hexToRgb(document.getElementById('sc-' + name + '-color').value) || [ 255, 255, 255 ];
				var bright = toInt(document.getElementById('sc-' + name + '-bright').value, 100, 0, 100);
				var speed = toInt(document.getElementById('sc-' + name + '-speed').value, 5, 1, 5);
				var enable = document.getElementById('sc-' + name + '-enable').checked ? 1 : 0;

				return callSetScene(name, mode, rgb[0], rgb[1], rgb[2], bright, speed, enable)
					.then(function(res) {
						if (!res || res.ok !== 1)
							throw new Error((res && res.message) ? res.message : (_('Save scene ') + name + _(' failed')));
					});
			});
		});

		return chain.then(function() {
			ui.addNotification(null, E('p', {}, _('Scene saved (written to /etc/config/sr7420-led)')), 'info');
		}).catch(function(err) {
			self.notifyError(err);
		});
	},

	handleSaveGlobal: function() {
		var self = this;
		var pairs = [
			[ 'boot_scene', document.getElementById('g-boot').value ],
			[ 'ready_scene', document.getElementById('g-ready').value ],
			[ 'offline_scene', document.getElementById('g-offline').value ],
			[ 'night_scene', document.getElementById('g-night-scene').value ],
			[ 'night_enable', document.getElementById('g-night-enable').checked ? 1 : 0 ],
			[ 'night_start', document.getElementById('g-night-start').value ],
			[ 'night_end', document.getElementById('g-night-end').value ],
			[ 'ready_delay', toInt(document.getElementById('g-ready-delay').value, 8, 0, 600) ],
			[ 'gpio_boot', document.getElementById('g-gpio-boot').value ],
			[ 'gpio_ready', document.getElementById('g-gpio-ready').value ],
			[ 'gpio_offline', document.getElementById('g-gpio-offline').value ],
			[ 'enabled', document.getElementById('g-enabled').checked ? 1 : 0 ]
		];
		var chain = Promise.resolve();

		pairs.forEach(function(pair) {
			chain = chain.then(function() {
				return callSetGlobal(pair[0], pair[1]).then(function(res) {
					if (!res || res.ok !== 1)
						throw new Error((res && res.message) ? res.message : (_('Save ') + pair[0] + _(' failed')));
				});
			});
		});

		return chain.then(function() {
			return callRestart();
		}).then(function(res) {
			self.notifyResult(res, _('Settings saved; LED service restarted'));
		}).catch(function(err) {
			self.notifyError(err);
		});
	},

	handleGpio: function(led, state) {
		if (state === 'blink')
			return this.runCall(callSetGpio(led, 'blink', 2, 200, 250), (led === 'red' ? _('Red') : _('White')) + _('blinked twice'));

		return this.runCall(callSetGpio(led, state, 0, 0, 0),
			(led === 'red' ? _('Red') : _('White')) + (state === 'on' ? _('on') : _('off')));
	},

	handleTakeover: function() {
		var self = this;

		return this.runCall(callTakeover(), _('LED control taken over; legacy ledboard script disabled'))
			.then(function() {
				window.setTimeout(function() { location.reload(); }, 1500);
			});
	},

	renderStatus: function(status, config) {
		var global = config.global || {};
		var scenes = config.scenes || [];
		var scene = status.scene || '-';
		var label = SCENE_LABELS[scene] || scene;
		var i;

		for (i = 0; i < scenes.length; i++)
			if (scenes[i].name === scene && scenes[i].label)
				label = scenes[i].label + ' (' + scene + ')';

		var rows = [
			E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td', 'data-title': _('LED board (MCU)') },
					status.mcu ? E('span', { 'class': 'ifacebadge' }, _('Online ') + (status.frame || '')) : E('span', { 'class': 'ifacebadge' }, _('MCU not found')))
			]),
			E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td', 'data-title': _('Current scene') },
					E('span', {}, label + ' · ' + modeLabel(status.mode) + ' · ' +
						rgbToHex(status.red, status.green, status.blue) + _(' · brightness ') + status.bright + _('% · speed ') + status.speed))
			]),
			E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td', 'data-title': _('Control mode') },
					status.control === 'active' ? _('sr7420-led is driving the LEDs') :
					(status.control === 'passive' ? _('Legacy ledboard script is still driving (tool in passive mode)') : _('Not running')))
			])
		];

		var children = [
			E('h3', {}, _('Status')),
			E('table', { 'class': 'table' }, rows)
		];

		if (status.control === 'passive') {
			children.push(E('div', { 'class': 'cbi-section' }, [
				E('p', { 'class': 'alert-message warning' },
					_('Legacy /etc/init.d/ledboard is still running; both components will overwrite each other.')),
				E('button', {
					'class': 'btn cbi-button cbi-button-action',
					'click': ui.createHandlerFn(this, 'handleTakeover')
				}, _('Take over LEDs (disable legacy script)'))
			]));
		}

		var self = this;

		[ 'red', 'white' ].forEach(function(led) {
			var dev = (status.gpio && status.gpio[led]) || {};
			var name = (led === 'red') ? _('Red RED') : _('White WHITE');

			children.push(E('table', { 'class': 'table' }, [
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td', 'data-title': name },
						name + (dev.present ? '（brightness=' + dev.brightness + ', trigger=' + dev.trigger + '）' : _(' (not found)'))),
					E('td', { 'class': 'td' }, [
						E('button', {
							'class': 'btn cbi-button',
							'click': ui.createHandlerFn(self, 'handleGpio', led, 'on')
						}, _('Turn on')),
						' ',
						E('button', {
							'class': 'btn cbi-button',
							'click': ui.createHandlerFn(self, 'handleGpio', led, 'off')
						}, _('Turn off')),
						' ',
						E('button', {
							'class': 'btn cbi-button',
							'click': ui.createHandlerFn(self, 'handleGpio', led, 'blink')
						}, _('Blink twice'))
					])
				])
			]));
		});

		return E('div', { 'class': 'cbi-section' }, children);
	},

	renderQuick: function(status) {
		var mode = toInt(status.mode, 0, 0, 254);
		var color = rgbToHex(status.red, status.green, status.blue);

		return E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Quick controls (MCU effects)')),
			E('div', { 'class': 'cbi-map-descr' },
				_('Color + brightness + speed + nine MCU modes. Preview applies immediately without writing config; click "Save scene" after adjusting.')),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Mode')),
				E('div', { 'class': 'cbi-value-field' },
					E('select', { 'id': 'qc-mode' }, selectOptions(MODES, mode)))
			]),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Color')),
				E('div', { 'class': 'cbi-value-field' },
					[E('input', { 'id': 'qc-color', 'type': 'color', 'value': color }), ' '].concat(COLORS.map(function(hex) {
						return E('button', {
							'class': 'btn cbi-button',
							'style': 'background:' + hex + ';width:1.8em;height:1.8em;margin-right:2px',
							'title': hex,
							'click': ui.createHandlerFn(this, 'handleQuickColor', hex)
						}, '');
					}, this)))
			]),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Brightness (%)')),
				E('div', { 'class': 'cbi-value-field' },
					E('input', { 'id': 'qc-bright', 'type': 'number', 'min': 0, 'max': 100, 'value': toInt(status.bright, 100, 0, 100) }))
			]),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Speed')),
				E('div', { 'class': 'cbi-value-field' },
					E('select', { 'id': 'qc-speed' }, selectOptions(SPEEDS, toInt(status.speed, 5, 1, 5))))
			]),
			E('div', { 'class': 'cbi-page-actions' }, [
				E('button', {
					'class': 'btn cbi-button cbi-button-action important',
					'click': ui.createHandlerFn(this, 'handleQuickPreview')
				}, _('Apply preview')),
				' ',
				E('button', {
					'class': 'btn cbi-button',
					'click': ui.createHandlerFn(this, 'handleQuickBlink')
				}, _('Blink twice')),
				' ',
				E('button', {
					'class': 'btn cbi-button cbi-button-negative',
					'click': ui.createHandlerFn(this, 'handleQuickOff')
				}, _('Turn LED board off'))
			])
		]);
	},

	renderScenes: function(config) {
		var scenes = (config.scenes || []).slice();
		var byName = {};
		var names = [];
		var self = this;

		scenes.forEach(function(sc) {
			byName[sc.name] = sc;
			names.push(sc.name);
		});

		SCENE_NAMES.forEach(function(name) {
			if (names.indexOf(name) < 0)
				names.push(name);
		});

		this.sceneNames = names;

		var header = E('tr', { 'class': 'tr table-titles' }, [
			E('th', { 'class': 'th' }, _('Scene')),
			E('th', { 'class': 'th' }, _('Mode')),
			E('th', { 'class': 'th' }, _('Color')),
			E('th', { 'class': 'th' }, _('Brightness')),
			E('th', { 'class': 'th' }, _('Speed')),
			E('th', { 'class': 'th' }, _('Enabled')),
			E('th', { 'class': 'th' }, _('Action'))
		]);

		var rows = names.map(function(name) {
			var sc = byName[name] || {
				mode: 0, red: 255, green: 255, blue: 255, bright: 100, speed: 5, enable: 1
			};

			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td', 'data-title': _('Scene') },
					E('strong', {}, SCENE_LABELS[name] || name),
					E('br'),
					E('small', {}, sc.label || '')),
				E('td', { 'class': 'td', 'data-title': _('Mode') },
					E('select', { 'id': 'sc-' + name + '-mode' }, selectOptions(MODES, sc.mode))),
				E('td', { 'class': 'td', 'data-title': _('Color') },
					E('input', { 'id': 'sc-' + name + '-color', 'type': 'color', 'value': rgbToHex(sc.red, sc.green, sc.blue) })),
				E('td', { 'class': 'td', 'data-title': _('Brightness') },
					E('input', { 'id': 'sc-' + name + '-bright', 'type': 'number', 'min': 0, 'max': 100, 'value': sc.bright })),
				E('td', { 'class': 'td', 'data-title': _('Speed') },
					E('select', { 'id': 'sc-' + name + '-speed' }, selectOptions(SPEEDS, sc.speed))),
				E('td', { 'class': 'td', 'data-title': _('Enabled') },
					E('input', { 'id': 'sc-' + name + '-enable', 'type': 'checkbox', 'checked': (sc.enable == 1) ? 'checked' : null })),
				E('td', { 'class': 'td', 'data-title': _('Action') },
					E('button', {
						'class': 'btn cbi-button',
						'click': ui.createHandlerFn(this, 'handlePreviewScene', name)
					}, _('Preview')))
			]);
		}, this);

		return E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Nine scenes (matching vendor STARTING…NOBREAK events)')),
			E('div', { 'class': 'cbi-map-descr' },
				_('Vendor behaviour for modes 2/3/5/6/7/8 has not been individually verified on this board and is marked "experimental"; 0/1/4 are confirmed by vendor firmware logs.')),
			E('table', { 'class': 'table' }, [ header ].concat(rows)),
			E('div', { 'class': 'cbi-page-actions' }, [
				E('button', {
					'class': 'btn cbi-button cbi-button-save',
					'click': ui.createHandlerFn(this, 'handleSaveScenes')
				}, _('Save scene')),
				' ',
				E('button', {
					'class': 'btn cbi-button',
					'click': ui.createHandlerFn(this, 'handleApplyScene')
				}, _('Apply ready scene'))
			])
		]);
	},

	renderEvents: function(config) {
		var global = config.global || {};
		var scenes = config.scenes || [];
		var labels = {};
		var names = [];

		scenes.forEach(function(sc) {
			names.push(sc.name);
			labels[sc.name] = sc.label || (SCENE_LABELS[sc.name] || sc.name);
		});
		SCENE_NAMES.forEach(function(name) {
			if (names.indexOf(name) < 0) {
				names.push(name);
				labels[name] = SCENE_LABELS[name] || name;
			}
		});

		function sceneSelect(id, current) {
			return E('select', { 'id': id }, sceneNameOptions(names, labels, current));
		}

		var presets = [
			{ value: 'white', label: _('White on, red off') },
			{ value: 'red', label: _('Red on, white off') },
			{ value: 'both', label: _('Both on') },
			{ value: 'off', label: _('Both off') },
			{ value: 'keep', label: _('Keep unchanged') }
		];

		function presetSelect(id, current) {
			return E('select', { 'id': id }, selectOptions(presets, current));
		}

		return E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Event mapping and status LEDs')),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Master switch')),
				E('div', { 'class': 'cbi-value-field' },
					E('input', { 'id': 'g-enabled', 'type': 'checkbox', 'checked': (global.enabled == 1) ? 'checked' : null }),
					_(' Enable LED service'))
			]),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Boot scene')),
				E('div', { 'class': 'cbi-value-field' }, sceneSelect('g-boot', global.boot_scene || 'starting'))
			]),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Ready / WAN up')),
				E('div', { 'class': 'cbi-value-field' }, sceneSelect('g-ready', global.ready_scene || 'startup'))
			]),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('WAN down')),
				E('div', { 'class': 'cbi-value-field' }, sceneSelect('g-offline', global.offline_scene || 'offline'))
			]),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Boot-to-ready delay (seconds)')),
				E('div', { 'class': 'cbi-value-field' },
					E('input', { 'id': 'g-ready-delay', 'type': 'number', 'min': 0, 'max': 600, 'value': global.ready_delay || 8 }))
			]),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Night mode')),
				E('div', { 'class': 'cbi-value-field' }, [
					E('input', { 'id': 'g-night-enable', 'type': 'checkbox', 'checked': (global.night_enable == 1) ? 'checked' : null }),
					_(' Enable '),
					E('input', { 'id': 'g-night-start', 'type': 'time', 'value': global.night_start || '23:00' }),
					_(' to '),
					E('input', { 'id': 'g-night-end', 'type': 'time', 'value': global.night_end || '07:00' }),
					_(' Scene '),
					sceneSelect('g-night-scene', global.night_scene || 'night')
				])
			]),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Status LED at boot')),
				E('div', { 'class': 'cbi-value-field' }, presetSelect('g-gpio-boot', global.gpio_boot || 'red'))
			]),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Status LED when ready')),
				E('div', { 'class': 'cbi-value-field' }, presetSelect('g-gpio-ready', global.gpio_ready || 'white'))
			]),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Status LED when offline')),
				E('div', { 'class': 'cbi-value-field' }, presetSelect('g-gpio-offline', global.gpio_offline || 'red'))
			]),
			E('div', { 'class': 'cbi-page-actions' }, [
				E('button', {
					'class': 'btn cbi-button cbi-button-save',
					'click': ui.createHandlerFn(this, 'handleSaveGlobal')
				}, _('Save and apply'))
			])
		]);
	},

	render: function(data) {
		var status = data.status || {};
		var config = data.config || {};

		var children = [
			E('h2', {}, _('SR7420 LED board and status LEDs')),
			E('div', { 'class': 'cbi-map-descr' },
				_('The three RGB LED boards are driven by a PY32F030 MCU (i2c0 0x38) using an 8-byte frame [mode][R][G][B][brightness][speed][00][00]; ') +
				_('The kernel LED class only supports steady-on, so effects use the raw MCU frame channel. The red/white status LEDs are ordinary gpio-leds (active low).'))
		];

		if (data.error)
			children.push(E('div', { 'class': 'cbi-section' }, [
				E('p', { 'class': 'alert-message warning' },
					_('Failed to read LED status: ') + data.error + _(' (confirm sr7420-led and rpcd are installed and running)'))
			]));

		children.push(this.renderStatus(status, config));
		children.push(this.renderQuick(status));
		children.push(this.renderScenes(config));
		children.push(this.renderEvents(config));
		children.push(E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Notes')),
			E('ul', {}, [
				E('li', {}, _('Brightness is a 0-100 byte in the MCU frame (not the same scale as the kernel LED class 0-255 channels).')),
				E('li', {}, _('Speed 1 is fastest and 5 slowest; applies to animated modes (breathe/blink/strobe/flow/etc.).')),
				E('li', {}, _('The "Do Not Disturb" scene is off by default; night mode switches scenes on schedule and is skipped while the clock is unsynchronised early in boot.')),
				E('li', {}, _('The red/white status LEDs are managed by "config led" in /etc/config/system and /etc/init.d/led; the buttons on this page only override them immediately.')),
				E('li', {}, _('CLI equivalent: sr7420-led {status|scene|preview|color|blink|gpio|set-scene|set-global}.'))
			])
		]));

		return E('div', { 'class': 'cbi-map' }, children);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
