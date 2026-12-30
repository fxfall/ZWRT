// SPDX-License-Identifier: GPL-2.0-only
// From luci-app-sfp run ucode tests/set_speed.uc
'use strict';

import { readfile } from 'fs';

// Run the RPC handler without touching a real interface or configuration.
let code = readfile(ARGV[0] || 'root/usr/share/rpcd/ucode/luci.sfp');
code = replace(code, "import { access, glob, popen, readfile } from 'fs';",
	"const glob = () => ['/sys/class/net/eth0'], access = () => true, popen = () => null, readfile = () => null;");
code = replace(code, "import { cursor } from 'uci';", "const cursor = () => global.sfpTestCursor();");
code = replace(code, 'system(', 'global.sfpTestApply(');
assert(index(code, 'import ') < 0 && index(code, 'system(') < 0);
let rpc = loadstring(code)()['luci.sfp'];

function run(fault, expectOk, applies, commits) {
	let writes = 0, applied = 0, committed = 0;
	global.sfpTestCursor = () => ({
		changes: () => {
			if (fault == 'read')
				return null;
			if (fault == 'pending' || (fault == 'during' && applied))
				return { sfp: [['set', 'globals', 'keep', 'pending']] };
			return {};
		},
		set: () => ++writes != fault,
		commit: (pkg) => {
			assert(pkg == 'sfp' && writes == 2 && applied == 1);
			committed++;
			return fault != 'commit';
		}
	});
	global.sfpTestApply = (cmd) => {
		assert(cmd[0] == '/usr/libexec/sfp-apply' && cmd[1] == 'eth0' && cmd[2] == '2500');
		applied++;
		return fault == 'driver' ? 1 : 0;
	};

	let result = rpc.set_speed.call({ args: { ifname: 'eth0', mode: '2500' } });
	assert(result.ok === expectOk && applied == applies && committed == commits);
	assert(!!result.applied == (fault == 'commit' || fault == 'during'));
	if (!expectOk)
		assert(length(result.error) > 0);
}

run(null, true, 1, 1);
for (let fault in ['read', 'pending', 1, 2])
	run(fault, false, 0, 0);
run('driver', false, 1, 0);
run('during', false, 1, 0);
run('commit', false, 1, 1);
print("SFP speed tests passed\n");
