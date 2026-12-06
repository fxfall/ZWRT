export class Cursor {
	constructor() {
		this.index = 0;
		this.data = { network: {}, dhcp: {}, firewall: {}, pon: {} };
		this.add('pon', 'pon', 'main');
		Object.assign(this.data.pon.main, { enabled: '1', device: 'pon', loid: 'keep-registration' });
		this.add('network', 'device', 'br');
		Object.assign(this.data.network.br, { name: 'br-lan', type: 'bridge', ports: [ 'lan1', 'lan2', 'lan3', 'lan4' ] });
		this.add('network', 'interface', 'lan');
		Object.assign(this.data.network.lan, { device: 'br-lan', proto: 'static', ipaddr: '192.168.1.1', netmask: '255.255.255.0' });
		this.add('dhcp', 'dhcp', 'lan');
		this.data.dhcp.lan.ignore = '1';
		this.add('network', 'interface', 'wan6');
		this.data.network.wan6.disabled = '1';
		this.pending = {};
		this.saves = 0;
	}
	add(conf, type, name = 'cfg' + this.index++) { this.data[conf][name] = { '.name': name, '.type': type }; return name; }
	get(conf, name, key) { return key == null ? this.data[conf][name] : this.data[conf][name]?.[key]; }
	set(conf, name, key, value) { this.data[conf][name][key] = structuredClone(value); }
	unset(conf, name, key) { delete this.data[conf][name][key]; }
	remove(conf, name) { delete this.data[conf][name]; }
	sections(conf, type) { return Object.values(this.data[conf]).filter(section => !type || section['.type'] === type); }
	load() { return Promise.resolve(); }
	changes() { return Promise.resolve(this.pending); }
	save() { this.saves++; return Promise.resolve(); }
}
