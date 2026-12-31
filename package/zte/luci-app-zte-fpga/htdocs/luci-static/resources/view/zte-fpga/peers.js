'use strict';
'require view';
'require uci';
'require form';

function validateHexKey(section_id, value) {
	if (!value) return true;
	var v = String(value).trim();
	var cipher = this.section.formvalue(section_id, 'cipher') || uci.get('zte_fpga', section_id, 'cipher') || 'chacha20';
	var need = (cipher === 'aes128') ? 32 : 64;
	return (new RegExp('^[0-9a-fA-F]{' + need + '}$')).test(v)
		? true : _('当前算法要求填写 ' + need + ' 位十六进制密钥（不含 0x 前缀）');
}

return view.extend({
	load: function() {
		return uci.load('zte_fpga');
	},

	render: function() {
		var m = new form.Map('zte_fpga', _('Mode A 极速硬件隧道节点 (NPU + FPGA 零 CPU)'),
			_('支持最多 4 个并发硬件隧道槽位（Peer 0..3，对应硬件密钥槽 500..507）。命中分流网段的报文由 ZX279132 NPU 硬件流表经 802.1Q 4-VLAN 环路直接送入 XC7A100T 完成 UDP 封装、AEAD 加解密与 RFC-6479 64 包防重放校验，全程零 CPU 参与。'));

		var s = m.section(form.GridSection, 'peer', _('硬件隧道槽位列表'));
		s.addremove = true;
		s.anonymous = false;
		s.nodescriptions = true;
		s.modaltitle = function(section_id) {
			return _('编辑硬件隧道节点: ') + section_id;
		};

		s.tab('basic', _('基本与端点'));
		s.tab('crypto', _('密钥与会话'));
		s.tab('vlan', _('4-VLAN 与高级'));

		var o;
		o = s.taboption('basic', form.Flag, 'enabled', _('启用'));
		o.rmempty = false;
		o.editable = true;
		o.default = '0';

		o = s.taboption('basic', form.Value, 'name', _('备注名称'));
		o.placeholder = 'WG-HK-01';

		o = s.taboption('basic', form.ListValue, 'peer_id', _('硬件槽位'));
		o.value('0', 'Peer 0 (Key 500/501)');
		o.value('1', 'Peer 1 (Key 502/503)');
		o.value('2', 'Peer 2 (Key 504/505)');
		o.value('3', 'Peer 3 (Key 506/507)');
		o.default = '0';

		o = s.taboption('basic', form.ListValue, 'proto', _('隧道协议'));
		o.value('wg', 'WireGuard Type-4 Data');
		o.value('ss2022', 'Shadowsocks-2022 UDP');
		o.default = 'wg';

		o = s.taboption('basic', form.ListValue, 'cipher', _('AEAD 算法'));
		o.value('chacha20', 'ChaCha20-Poly1305 (256-bit)');
		o.value('aes256', 'AES-256-GCM (256-bit)');
		o.value('aes128', 'AES-128-GCM (128-bit)');
		o.default = 'chacha20';

		o = s.taboption('basic', form.Value, 'src_ip', _('本机外层源 IPv4'));
		o.datatype = 'ip4addr';
		o.modalonly = true;

		o = s.taboption('basic', form.Value, 'src_port', _('本机 UDP 端口'));
		o.datatype = 'port';
		o.default = '51820';
		o.modalonly = true;

		o = s.taboption('basic', form.Value, 'dst_ip', _('远端服务器 IPv4'));
		o.datatype = 'ip4addr';

		o = s.taboption('basic', form.Value, 'dst_port', _('远端 UDP 端口'));
		o.datatype = 'port';
		o.default = '51820';

		o = s.taboption('basic', form.Value, 'allowed_ips', _('隧道分流目标网段 (空格分隔 CIDR)'));
		o.placeholder = '8.8.8.0/24 1.1.1.0/24';

		o = s.taboption('crypto', form.Value, 'enc_key', _('发送加密密钥 (Hex)'));
		o.password = true;
		o.modalonly = true;
		o.validate = validateHexKey;

		o = s.taboption('crypto', form.Value, 'dec_key', _('接收解密密钥 (Hex，留空同发送密钥)'));
		o.password = true;
		o.optional = true;
		o.modalonly = true;
		o.validate = validateHexKey;

		o = s.taboption('crypto', form.Value, 'tx_sid', _('发送 Receiver Index / Salt (Hex)'));
		o.default = '0x00000001';
		o.modalonly = true;

		o = s.taboption('crypto', form.Value, 'rx_sid', _('接收 Receiver Index / Salt (Hex)'));
		o.default = '0x00000001';
		o.modalonly = true;

		o = s.taboption('crypto', form.Value, 'nonce_pfx', _('32-bit Nonce 前缀 (SS-2022)'));
		o.default = '0x00000000';
		o.modalonly = true;

		o = s.taboption('crypto', form.Flag, 'replay_protection', _('启用 RFC-6479 64 包防重放窗口'));
		o.default = '1';
		o.modalonly = true;

		o = s.taboption('crypto', form.Flag, 'pad16', _('启用内层报文 16 字节对齐填充 (WireGuard 推荐)'));
		o.default = '1';
		o.modalonly = true;

		o = s.taboption('vlan', form.Value, 'enc_in_vid', _('出向明文 VLAN (CPU/NPU -> FPGA)'));
		o.datatype = 'range(2,4094)';
		o.default = '100';
		o.modalonly = true;

		o = s.taboption('vlan', form.Value, 'enc_out_vid', _('出向密文 VLAN (FPGA -> NPU/WAN)'));
		o.datatype = 'range(2,4094)';
		o.default = '102';
		o.modalonly = true;

		o = s.taboption('vlan', form.Value, 'dec_in_vid', _('入向密文 VLAN (WAN/NPU -> FPGA)'));
		o.datatype = 'range(2,4094)';
		o.default = '101';
		o.modalonly = true;

		o = s.taboption('vlan', form.Value, 'dec_out_vid', _('入向明文 VLAN (FPGA -> NPU/LAN)'));
		o.datatype = 'range(2,4094)';
		o.default = '103';
		o.modalonly = true;

		o = s.taboption('vlan', form.Value, 'wan_mac', _('外层下一跳 MAC (留空自动探测)'));
		o.datatype = 'macaddr';
		o.optional = true;
		o.modalonly = true;

		o = s.taboption('vlan', form.Value, 'lan_mac', _('内层回程目标 MAC (留空自动使用 br-lan)'));
		o.datatype = 'macaddr';
		o.optional = true;
		o.modalonly = true;

		return m.render();
	}
});
