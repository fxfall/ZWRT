#!/usr/bin/env python3
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import time
import unittest

SOURCE = Path(__file__).resolve().parents[1]


class OpticalScripts(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='wizard-pon-')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        for path in ['dev', 'bin', 'usr/sbin', 'usr/libexec', 'usr/share/libubox', 'usr/share/luci/menu.d', 'usr/share/zte-network-wizard', 'etc/init.d', 'var/run', 'state', 'tmp/.uci', 'lib/x86_64-linux-gnu', 'lib64']:
            (self.root / path).mkdir(parents=True, exist_ok=True)
        self.write('dev/null', '')
        shutil.copy('/usr/bin/busybox', self.root / 'bin/busybox')
        for command in ['sh', 'mkdir', 'rmdir', 'rm', 'touch', 'cat', 'sed', 'cp', 'cmp', 'chmod', 'mv']:
            (self.root / 'bin' / command).symlink_to('busybox')
        for path in ['/lib/x86_64-linux-gnu/libc.so.6', '/lib/x86_64-linux-gnu/libresolv.so.2', '/lib64/ld-linux-x86-64.so.2']:
            shutil.copy(path, self.root / path.lstrip('/'))
        for name in ['zte-network-wizard-status', 'zte-network-wizard-pon', 'zte-network-wizard-menu']:
            shutil.copy(SOURCE / 'root/usr/libexec' / name, self.root / 'usr/libexec' / name)
            (self.root / 'usr/libexec' / name).chmod(0o755)
        for name in ['etc/init.d/zte-network-wizard', 'etc/uci-defaults/90-zte-network-wizard']:
            (self.root / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(SOURCE / 'root' / name, self.root / name)
        self.script('bin/uci', '''printf "%s\\n" "$*" >> /state/uci-calls
for key in "$@"; do :; done
case "$key" in
network.zte_wizard) cat /state/marker ;;
network.zte_wizard.mode) cat /state/mode ;;
pon.main) [ ! -f /state/no-config ] || exit 1; printf pon ;;
pon.main.enabled) cat /state/enabled ;;
network.zte_wizard.pon_managed) cat /state/managed ;;
esac
''')
        self.script('bin/pgrep', '[ "$(cat /state/running)" = 1 ]\n')
        self.script('bin/sleep', 'if [ -f /state/menu-wait ]; then touch /state/sleep-entered; /bin/busybox sleep 0.02; fi\n')
        self.script('bin/ubus', '''printf "%s\\n" "$*" >> /state/ubus-calls
[ "$*" = "-S -t 2 call uci rollback {}" ] || exit 2
[ ! -f /state/bus-fails ] || exit 4
[ ! -f /state/apply-active ] || exit 2
exit 5
''')
        for name in ['usr/share/zte-network-wizard/menu.json', 'usr/share/luci/menu.d/luci-app-zte-network-wizard.json']:
            shutil.copy(SOURCE / 'root' / name, self.root / name)
        self.script('bin/logger', 'printf "%s\\n" "$*" >> /state/log\n')
        self.script('usr/sbin/zte-ponctl', '''printf "ctl %s\\n" "$1" >> /state/calls
case "$1" in
stop) [ ! -f /state/stop-fails ] || exit 1; printf 0 > /state/tx ;;
status-json)
 [ ! -f /state/raw-status ] || { cat /state/raw-status; exit 0; }
 printf '{"identity":{"secret":"never-expose"},"driver":{"present":%s,"tx_enabled":"%s"}}' "$(cat /state/present)" "$(cat /state/tx)"
 [ ! -f /state/status-fails ] ;;
esac
''')
        self.script('etc/init.d/zte-pond', '''printf "pond %s\\n" "$1" >> /state/calls
case "$1" in
stop) [ ! -f /state/daemon-stop-fails ] || exit 1; printf 0 > /state/running ;;
reload)
 [ ! -f /state/start-fails ] || exit 1
 if [ -f /state/block-reload ]; then
  touch /state/reload-entered
  while [ -f /state/block-reload ]; do /bin/busybox sleep 0.01; done
 fi
 printf 1 > /state/running; printf 1 > /state/tx ;;
esac
''')
        self.write('usr/share/libubox/jshn.sh', '''json_load() { raw="$1"; scope="$raw"; case "$raw" in \\{*) return 0 ;; *) return 1 ;; esac; }
json_select() {
 [ "$1" != .. ] || { scope="$raw"; return 0; }
 local selected
 selected="$(printf '%s' "$raw" | sed -n "s/.*\\\"$1\\\":[ ]*{\\([^}]*\\)}.*/\\1/p")"
 [ -n "$selected" ] || return 1
 scope="$selected"
}
json_get_var() {
 local result
 result="$(printf '%s' "$scope" | sed -n "s/.*\\\"$2\\\":[ ]*\\\"*\\([^,}\\\"]*\\).*/\\1/p")"
 eval "$1=\\\"\\$result\\\""
}
json_init() { out=''; }
json_add_boolean() { local val=false; [ "$2" = 1 ] && val=true; out="$out\\\"$1\\\":$val,"; }
json_add_string() { out="$out\\\"$1\\\":\\\"$2\\\","; }
json_dump() { printf '{%s}\\n' "${out%,}"; }
''')
        for key, value in {'enabled': '1', 'managed': '1', 'tx': '1', 'running': '1', 'present': '1'}.items():
            self.write('state/' + key, value)
        self.write('usr/share/luci/menu.d/luci-app-zte-pon.json', '{}')

    def write(self, name, content):
        (self.root / name).write_text(content)

    def script(self, name, content):
        self.write(name, '#!/bin/sh\n' + content)
        (self.root / name).chmod(0o755)

    def command(self, name, *arguments):
        path = name if name.startswith('/') else '/usr/libexec/' + name
        return ['chroot', str(self.root), '/bin/sh', path, *arguments]

    def run_script(self, name, *arguments, env=None):
        return subprocess.run(self.command(name, *arguments), capture_output=True, text=True,
                              env={'PATH': '/bin:/usr/sbin', **(env or {})}, timeout=10)

    def start_script(self, name, *arguments):
        process = subprocess.Popen(self.command(name, *arguments), stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True,
                                   env={'PATH': '/bin:/usr/sbin'}, start_new_session=True)
        self.addCleanup(self.stop_process, process)
        return process

    def stop_process(self, process):
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
        process.communicate(timeout=5)

    def wait_for(self, path):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if (self.root / path).exists():
                return
            time.sleep(0.01)
        self.fail('Timed out waiting for ' + path)

    def status(self):
        result = self.run_script('zte-network-wizard-status')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('never-expose', result.stdout)
        self.assertNotIn('identity', result.stdout)
        return json.loads(result.stdout)

    def menu(self, *arguments):
        result = self.run_script('zte-network-wizard-menu', *arguments)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def menu_tree(self):
        return json.loads((self.root / 'usr/share/luci/menu.d/luci-app-zte-network-wizard.json').read_text())

    def configured(self):
        self.write('state/marker', 'zte_wizard')
        self.write('state/mode', 'router')

    def assert_menu(self, complete):
        menu = self.menu_tree()
        landing = menu['admin/zte-network-wizard']
        self.assertEqual('title' not in landing, complete)
        self.assertEqual(landing.get('firstchild_ineligible', False), complete)
        self.assertEqual(menu['admin/network/zte-network-wizard']['title'], '设备网络引导')
        self.assertEqual(landing['action'], menu['admin/network/zte-network-wizard']['action'])
        if not complete:
            self.assertEqual(landing['title'], '设备引导')

    def test_menu_first_visit_and_cancel_keep_landing_without_uci_writes(self):
        self.assertEqual(self.menu(), {'complete': False, 'changed': False})
        self.assert_menu(False)
        self.assertTrue(all(line.startswith('-q -P /dev/null get network.zte_wizard')
                            for line in (self.root / 'state/uci-calls').read_text().splitlines()))
        self.assertEqual((self.root / 'state/ubus-calls').read_text().splitlines(),
                         ['-S -t 2 call uci rollback {}'] * 2)
        self.assertFalse((self.root / 'state/calls').exists())

    def test_menu_old_config_upgrade_hides_once_and_invalidates_index_cache(self):
        self.configured()
        self.write('tmp/luci-indexcache.old.json', 'stale')
        self.assertEqual(self.menu(), {'complete': True, 'changed': True})
        self.assert_menu(True)
        self.assertFalse((self.root / 'tmp/luci-indexcache.old.json').exists())
        path = self.root / 'usr/share/luci/menu.d/luci-app-zte-network-wizard.json'
        inode = path.stat().st_ino
        self.assertEqual(self.menu(), {'complete': True, 'changed': False})
        self.assertEqual(path.stat().st_ino, inode)
        self.assertFalse((self.root / 'state/calls').exists())

    def test_menu_protected_apply_never_hides_until_rpcd_confirmation(self):
        self.configured()
        self.write('state/apply-active', '')
        self.assertEqual(self.menu(), {'pending': True})
        self.assert_menu(False)
        self.write('state/menu-wait', '')
        process = self.start_script('zte-network-wizard-menu', 'watch')
        self.wait_for('state/sleep-entered')
        self.assert_menu(False)
        (self.root / 'state/apply-active').unlink()
        stdout, stderr = process.communicate(timeout=5)
        self.assertEqual(process.returncode, 0, stderr)
        self.assertEqual(json.loads(stdout), {'complete': True, 'changed': True})
        self.assert_menu(True)
        self.assertFalse((self.root / 'var/run/zte-network-wizard-menu.watch').exists())

    def test_menu_rollback_rechecks_final_config_and_keeps_first_visit(self):
        self.configured()
        self.write('state/apply-active', '')
        self.write('state/menu-wait', '')
        process = self.start_script('zte-network-wizard-menu', 'watch')
        self.wait_for('state/sleep-entered')
        (self.root / 'state/marker').unlink()
        (self.root / 'state/apply-active').unlink()
        stdout, stderr = process.communicate(timeout=5)
        self.assertEqual(process.returncode, 0, stderr)
        self.assertEqual(json.loads(stdout), {'complete': False, 'changed': False})
        self.assert_menu(False)

    def test_menu_shell_unsaved_delta_is_not_completion(self):
        self.configured()
        self.write('tmp/.uci/network', "network.zte_wizard='zte_wizard'\n")
        self.assertEqual(self.menu(), {'pending': True})
        self.assert_menu(False)
        self.assertFalse((self.root / 'state/uci-calls').exists())

    def test_menu_stale_snapshots_and_unchecked_apply_do_not_block_forever(self):
        self.configured()
        for directory in ['snapshot-files', 'snapshot-delta']:
            path = self.root / 'var/run/rpcd' / directory
            path.mkdir(parents=True)
            (path / 'network').write_text('old contents')
        self.assertEqual(self.menu(), {'complete': True, 'changed': True})
        self.assert_menu(True)
        self.assertTrue((self.root / 'var/run/rpcd/snapshot-files/network').exists())

    def test_menu_unknown_bus_status_does_not_assume_confirmation(self):
        self.configured()
        self.write('state/bus-fails', '')
        self.assertEqual(self.menu(), {'pending': True})
        self.assert_menu(False)
        (self.root / 'bin/ubus').unlink()
        self.assertEqual(self.menu(), {'pending': True})
        self.assert_menu(False)

    def test_menu_marker_reset_restores_first_visit_and_custom_config_stays_completed(self):
        self.configured()
        self.assertTrue(self.menu()['complete'])
        self.write('state/custom-network', '')
        self.assertTrue(self.menu()['complete'])
        (self.root / 'state/marker').unlink()
        self.assertEqual(self.menu(), {'complete': False, 'changed': True})
        self.assert_menu(False)
        self.write('state/marker', 'wrong_type')
        self.assertFalse(self.menu()['complete'])
        self.configured()
        self.write('state/mode', 'unknown')
        self.assertFalse(self.menu()['complete'])

    def test_menu_skip_is_independent_private_and_idempotent(self):
        self.write('tmp/luci-indexcache.skip.json', 'stale')
        self.assertEqual(self.menu('skip'), {'complete': False, 'changed': True, 'skipped': True})
        self.assert_menu(True)
        preference = self.root / 'etc/zte-network-wizard/skipped'
        self.assertEqual(preference.read_text(), '1\n')
        self.assertEqual(preference.stat().st_mode & 0o777, 0o600)
        self.assertEqual(preference.parent.stat().st_mode & 0o777, 0o700)
        inode = preference.stat().st_ino
        self.assertEqual(self.menu('skip'), {'complete': False, 'changed': False, 'skipped': True})
        self.assertEqual(preference.stat().st_ino, inode)
        self.assertFalse((self.root / 'tmp/luci-indexcache.skip.json').exists())
        self.assertFalse((self.root / 'state/marker').exists())
        self.assertFalse((self.root / 'state/calls').exists())
        self.assertTrue(all(line.startswith('-q -P /dev/null get network.zte_wizard')
                            for line in (self.root / 'state/uci-calls').read_text().splitlines()))

    def test_menu_skip_waits_for_pending_changes_confirmation_and_available_bus(self):
        for flag in ['state/apply-active', 'tmp/.uci/network', 'state/bus-fails']:
            with self.subTest(flag=flag):
                self.write(flag, 'pending')
                self.assertEqual(self.menu('skip'), {'pending': True})
                self.assert_menu(False)
                self.assertFalse((self.root / 'etc/zte-network-wizard/skipped').exists())
                (self.root / flag).unlink()
        self.assertFalse((self.root / 'state/calls').exists())

    def test_menu_skip_survives_package_menu_replacement_and_boot_without_applying(self):
        self.menu('skip')
        self.assertFalse(self.menu()['complete'])
        shutil.copy(self.root / 'usr/share/zte-network-wizard/menu.json',
                    self.root / 'usr/share/luci/menu.d/luci-app-zte-network-wizard.json')
        self.assert_menu(False)
        self.script('state/start-test', '. /etc/init.d/zte-network-wizard\nstart_service\n')
        self.assertEqual(self.run_script('/state/start-test').returncode, 0)
        self.assert_menu(True)
        self.assertEqual(self.menu(), {'complete': False, 'changed': False, 'skipped': True})
        self.assertFalse((self.root / 'state/calls').exists())
        self.assertFalse((self.root / 'state/marker').exists())

    def test_menu_skip_is_not_completion_and_survives_network_marker_reset(self):
        self.menu('skip')
        self.configured()
        self.assertEqual(self.menu(), {'complete': True, 'changed': False, 'skipped': True})
        (self.root / 'state/marker').unlink()
        self.assertEqual(self.menu(), {'complete': False, 'changed': False, 'skipped': True})
        self.assert_menu(True)
        (self.root / 'etc/zte-network-wizard/skipped').unlink()
        self.assertEqual(self.menu(), {'complete': False, 'changed': True})
        self.assert_menu(False)

    def test_menu_skip_rejects_unknown_arguments_and_existing_sync_lock(self):
        for arguments in [('unknown',), ('skip', 'extra')]:
            self.assertEqual(self.run_script('zte-network-wizard-menu', *arguments).returncode, 2)
        lock = self.root / 'var/run/zte-network-wizard-menu.lock'
        lock.mkdir()
        self.assertEqual(self.run_script('zte-network-wizard-menu', 'skip').returncode, 1)
        self.assertTrue(lock.is_dir())
        self.assertFalse((self.root / 'etc/zte-network-wizard/skipped').exists())
        self.assert_menu(False)

    def test_menu_skip_write_failure_never_reports_success_or_hides_menu(self):
        self.write('etc/zte-network-wizard', 'not a directory')
        result = self.run_script('zte-network-wizard-menu', 'skip')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        self.assert_menu(False)
        self.assertFalse((self.root / 'var/run/zte-network-wizard-menu.lock').exists())
        self.assertFalse((self.root / 'state/calls').exists())

    def test_menu_skip_preference_is_in_sysupgrade_keep_list_not_default_payload(self):
        self.assertEqual((SOURCE / 'root/lib/upgrade/keep.d/zte-network-wizard').read_text(),
                         '/etc/zte-network-wizard/\n')
        self.assertFalse((SOURCE / 'root/etc/zte-network-wizard/skipped').exists())

    def test_menu_watchers_coalesce_and_release_their_own_lock(self):
        self.configured()
        self.write('state/apply-active', '')
        self.write('state/menu-wait', '')
        process = self.start_script('zte-network-wizard-menu', 'watch')
        self.wait_for('state/sleep-entered')
        duplicate = self.run_script('zte-network-wizard-menu', 'watch')
        self.assertEqual(duplicate.returncode, 0, duplicate.stderr)
        self.assertTrue((self.root / 'var/run/zte-network-wizard-menu.watch').exists())
        (self.root / 'state/apply-active').unlink()
        process.communicate(timeout=5)
        self.assertEqual(process.returncode, 0)
        self.assert_menu(True)
        self.assertFalse((self.root / 'var/run/zte-network-wizard-menu.watch').exists())

    def test_menu_boot_sync_uses_existing_marker_without_reapplying_network(self):
        self.configured()
        self.script('state/start-test', '. /etc/init.d/zte-network-wizard\nstart_service\n')
        self.assertEqual(self.run_script('/state/start-test').returncode, 0)
        self.assert_menu(True)
        self.assertFalse((self.root / 'state/calls').exists())
        self.assertTrue(all(' get network.zte_wizard' in line
                            for line in (self.root / 'state/uci-calls').read_text().splitlines()))

    def test_menu_event_returns_without_blocking_service_queue(self):
        self.configured()
        self.write('state/apply-active', '')
        self.write('state/menu-wait', '')
        process = self.start_script('zte-network-wizard-menu', 'event')
        stdout, stderr = process.communicate(timeout=1)
        self.assertEqual(process.returncode, 0, stderr)
        self.wait_for('state/sleep-entered')
        self.assert_menu(False)
        (self.root / 'state/apply-active').unlink()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and (self.root / 'var/run/zte-network-wizard-menu.watch').exists():
            time.sleep(0.01)
        self.assertFalse((self.root / 'var/run/zte-network-wizard-menu.watch').exists())
        self.assert_menu(True)

    def test_menu_watcher_timeout_is_bounded_and_does_not_hide(self):
        self.configured()
        self.write('state/apply-active', '')
        result = self.run_script('zte-network-wizard-menu', 'watch')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_menu(False)
        self.assertFalse((self.root / 'var/run/zte-network-wizard-menu.watch').exists())

    def test_shutdown_and_restore_on_config_rollback(self):
        self.write('state/enabled', '0')
        result = self.run_script('zte-network-wizard-pon')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.status()['tx'], '0')
        self.assertFalse(self.status()['running'])
        self.write('state/enabled', '1')
        self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 0)
        self.assertEqual(self.status()['tx'], '1')
        self.assertTrue(self.status()['running'])
        self.assertIn('pond reload', (self.root / 'state/calls').read_text())

    def test_failed_laser_stop_is_not_reported_as_success(self):
        self.write('state/enabled', '0')
        self.write('state/stop-fails', '')
        self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 1)
        status = self.status()
        self.assertTrue(status['failed'])
        self.assertEqual(status['tx'], '1')
        self.assertFalse(status['running'])
        (self.root / 'state/stop-fails').unlink()
        self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 0)
        self.assertFalse(self.status()['failed'])

    def test_driver_absence_never_confirms_optical_state(self):
        self.write('state/enabled', '0')
        self.write('state/present', '0')
        self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 1)
        self.assertFalse(self.status()['capable'])
        self.assertFalse(self.status()['present'])

    def test_failed_daemon_start_is_reported(self):
        self.write('state/start-fails', '')
        self.write('state/running', '0')
        self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 1)
        self.assertTrue(self.status()['failed'])

    def test_network_event_repairs_unchanged_target_and_ignores_unmanaged_devices(self):
        self.write('state/enabled', '0')
        self.assertEqual(self.run_script('zte-network-wizard-pon', 'managed').returncode, 0)
        self.assertEqual(self.status()['tx'], '0')
        self.write('state/managed', '0')
        self.write('state/enabled', '1')
        self.assertEqual(self.run_script('zte-network-wizard-pon', 'managed').returncode, 0)
        self.assertEqual(self.status()['tx'], '0')

    def test_missing_native_tools_are_readonly_and_unavailable(self):
        (self.root / 'usr/sbin/zte-ponctl').unlink()
        self.assertFalse(self.status()['capable'])
        self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 1)
        self.assertEqual((self.root / 'state/tx').read_text(), '1')
        self.assertTrue(self.status()['failed'])

    def test_failed_commands_are_not_hidden_by_already_matching_state(self):
        for enabled, flag in [('1', 'start-fails'), ('0', 'stop-fails'), ('0', 'daemon-stop-fails')]:
            with self.subTest(enabled=enabled, flag=flag):
                self.write('state/enabled', enabled)
                self.write('state/tx', enabled)
                self.write('state/running', enabled)
                self.write('state/' + flag, '')
                self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 1)
                self.assertTrue(self.status()['failed'])
                (self.root / ('state/' + flag)).unlink()

    def test_missing_pon_config_is_reported_for_managed_devices_only(self):
        self.write('state/no-config', '')
        self.assertEqual(self.run_script('zte-network-wizard-pon', 'managed').returncode, 1)
        self.assertTrue(self.status()['failed'])
        self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 1)
        self.write('state/managed', '0')
        (self.root / 'var/run/zte-network-wizard-pon.failed').unlink()
        self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 0)
        self.assertFalse(self.status()['failed'])
        self.assertFalse((self.root / 'state/calls').exists())

    def test_no_pon_device_ignores_network_events_without_native_tools(self):
        self.write('state/managed', '0')
        self.write('state/no-config', '')
        (self.root / 'usr/sbin/zte-ponctl').unlink()
        self.assertEqual(self.run_script('zte-network-wizard-pon', 'managed').returncode, 0)
        self.assertFalse((self.root / 'var/run/zte-network-wizard-pon.failed').exists())
        self.assertFalse((self.root / 'state/calls').exists())

    def test_default_enabled_target_remains_compatible_with_rollback(self):
        self.write('state/enabled', '')
        self.write('state/tx', '0')
        self.write('state/running', '0')
        self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 0)
        self.assertEqual(self.status()['tx'], '1')
        self.assertTrue(self.status()['running'])

    def test_status_is_readonly_and_exposes_only_the_public_schema(self):
        self.write('state/enabled', '0')
        status = self.status()
        self.assertEqual(set(status), {'capable', 'present', 'running', 'page', 'iptv', 'tx', 'target', 'failed',
                                       'onu_state', 'rx_los', 'service_ready', 'authentication', 'rx_power', 'tx_power', 'temperature'})
        self.assertEqual((self.root / 'state/calls').read_text().splitlines(), ['ctl status-json'])
        self.assertEqual((self.root / 'state/tx').read_text(), '1')
        self.assertEqual((self.root / 'state/running').read_text(), '1')
        calls = (self.root / 'state/uci-calls').read_text().splitlines()
        self.assertTrue(all(call.startswith('-q get ') for call in calls))

    def test_live_optical_status_uses_scoped_public_fields_only(self):
        self.write('state/raw-status', json.dumps({
            'identity': {'secret': 'never-expose', 'rx_power_dbm': 999},
            'driver': {'present': 1, 'tx_enabled': '1', 'onu_state': 'O5', 'rx_los': 0,
                       'service_ready': 1, 'loid_auth_status': 2},
            'pond': {'authentication_status': 1, 'loid_password': 'never-expose'},
            'optical': {'rx_power_dbm': -18.32, 'tx_power_dbm': 2.14, 'temp_c': 46.5},
        }, separators=(',', ':')))
        status = self.status()
        self.assertEqual(status['onu_state'], 'O5')
        self.assertEqual(status['authentication'], '1')
        self.assertEqual(status['rx_los'], '0')
        self.assertEqual(status['service_ready'], '1')
        self.assertEqual(status['rx_power'], '-18.32')
        self.assertEqual(status['tx_power'], '2.14')
        self.assertEqual(status['temperature'], '46.5')
        self.write('state/raw-status', '{"driver":{"present":1,"tx_enabled":"1","loid_auth_status":3},"pond":{"authentication_status":99}}')
        self.assertEqual(self.status()['authentication'], '3')
        self.write('state/raw-status', '{"driver":{"present":0,"tx_enabled":"1","onu_state":"O5"}}')
        for key in ['onu_state', 'rx_los', 'service_ready', 'authentication', 'rx_power', 'tx_power', 'temperature']:
            self.assertEqual(self.status()[key], '')

    def test_unknown_target_is_not_an_instruction_to_enable_optics(self):
        for enabled in ['true', '$(touch /state/injected)', '1; touch /state/injected']:
            with self.subTest(enabled=enabled):
                self.write('state/enabled', enabled)
                self.write('state/tx', '0')
                self.write('state/running', '0')
                self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 1)
                self.assertTrue(self.status()['failed'])
                self.assertEqual((self.root / 'state/tx').read_text(), '0')
                self.assertFalse((self.root / 'state/injected').exists())

    def test_failed_status_command_is_not_trusted_even_with_valid_stdout(self):
        self.write('state/status-fails', '')
        self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 1)
        status = self.status()
        self.assertFalse(status['capable'])
        self.assertEqual(status['tx'], 'unknown')
        self.assertTrue(status['failed'])

    def test_invalid_or_incomplete_driver_status_never_confirms_target(self):
        for payload in ['not json', '{}', '{"driver":{}}', '{"driver":{"present":1}}']:
            with self.subTest(payload=payload):
                self.write('state/raw-status', payload)
                self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 1)
                status = self.status()
                self.assertFalse(status['capable'])
                self.assertEqual(status['tx'], 'unknown')
                self.assertTrue(status['failed'])

    def test_process_probe_failure_cannot_confirm_stopped_state(self):
        self.script('bin/pgrep', 'exit 2\n')
        self.write('state/enabled', '0')
        self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 1)
        status = self.status()
        self.assertFalse(status['capable'])
        self.assertTrue(status['failed'])

    def test_readonly_process_probe_error_is_visible_without_a_prior_control_failure(self):
        self.script('bin/pgrep', 'exit 2\n')
        self.write('state/enabled', '0')
        self.write('state/tx', '0')
        status = self.status()
        self.assertFalse(status['capable'])
        self.assertTrue(status['failed'])

    def test_unknown_tx_and_malformed_presence_are_not_capable(self):
        for present, tx in [('1', 'unknown'), ('1', '2'), ('2', '1'), ('-1', '1')]:
            with self.subTest(present=present, tx=tx):
                self.write('state/present', present)
                self.write('state/tx', tx)
                status = self.status()
                self.assertFalse(status['capable'])
                self.assertEqual(status['present'], present == '1')

    def test_lock_timeout_is_visible_and_never_removes_another_lock(self):
        lock = self.root / 'var/run/zte-network-wizard-pon.lock'
        lock.mkdir()
        self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 1)
        self.assertTrue(lock.is_dir())
        self.assertTrue(self.status()['failed'])
        self.assertFalse((self.root / 'state/calls').read_text().startswith('pond'))

    def test_signal_exits_instead_of_unlocking_then_continuing(self):
        self.write('state/tx', '0')
        self.write('state/running', '0')
        self.script('bin/sleep', 'kill -TERM "$PPID"\n')
        self.script('etc/init.d/zte-pond', 'printf "pond %s\\n" "$1" >> /state/calls\nexit 0\n')
        process = self.start_script('zte-network-wizard-pon')
        stdout, stderr = process.communicate(timeout=5)
        self.assertNotEqual(process.returncode, 0, (stdout, stderr))
        calls = (self.root / 'state/calls').read_text().splitlines()
        self.assertLessEqual(calls.count('ctl status-json'), 1)
        self.assertFalse((self.root / 'var/run/zte-network-wizard-pon.lock').exists())
        self.assertTrue(self.status()['failed'])

    def test_network_guard_is_rechecked_after_acquiring_lock(self):
        lock = self.root / 'var/run/zte-network-wizard-pon.lock'
        lock.mkdir()
        self.script('bin/sleep', '''printf 0 > /state/managed
rmdir /var/run/zte-network-wizard-pon.lock
''')
        self.write('state/enabled', '0')
        self.assertEqual(self.run_script('zte-network-wizard-pon', 'managed').returncode, 0)
        self.assertEqual((self.root / 'state/tx').read_text(), '1')
        self.assertFalse((self.root / 'state/calls').exists())

    def test_concurrent_rollback_waits_for_apply_and_restores_latest_target(self):
        self.script('bin/sleep', '/bin/busybox sleep 0.01\n')
        self.write('state/tx', '0')
        self.write('state/running', '0')
        self.write('state/block-reload', '')
        first = self.start_script('zte-network-wizard-pon')
        self.wait_for('state/reload-entered')
        self.write('state/enabled', '0')
        second = self.start_script('zte-network-wizard-pon', 'managed')
        time.sleep(0.03)
        self.assertIsNone(second.poll())
        (self.root / 'state/block-reload').unlink()
        first.communicate(timeout=5)
        second.communicate(timeout=5)
        self.assertEqual(second.returncode, 0)
        self.assertEqual(self.status()['tx'], '0')
        self.assertFalse(self.status()['running'])
        self.assertFalse((self.root / 'var/run/zte-network-wizard-pon.lock').exists())

    def test_signal_does_not_release_lock_while_control_child_is_running(self):
        self.script('bin/sleep', '/bin/busybox sleep 0.01\n')
        self.write('state/block-reload', '')
        first = self.start_script('zte-network-wizard-pon')
        self.wait_for('state/reload-entered')
        first.send_signal(signal.SIGTERM)
        self.write('state/enabled', '0')
        second = self.start_script('zte-network-wizard-pon')
        time.sleep(0.03)
        self.assertIsNone(first.poll())
        self.assertIsNone(second.poll())
        self.assertNotIn('pond stop', (self.root / 'state/calls').read_text())
        (self.root / 'state/block-reload').unlink()
        first.communicate(timeout=5)
        second.communicate(timeout=5)
        self.assertNotEqual(first.returncode, 0)
        self.assertEqual(second.returncode, 0)
        self.assertEqual(self.status()['tx'], '0')
        self.assertFalse(self.status()['running'])

    def test_pon_event_restores_state_when_rollback_removes_network_marker(self):
        self.write('state/enabled', '0')
        self.assertEqual(self.run_script('zte-network-wizard-pon', 'managed').returncode, 0)
        self.write('state/managed', '0')
        self.write('state/enabled', '1')
        self.assertEqual(self.run_script('zte-network-wizard-pon').returncode, 0)
        self.assertEqual(self.status()['tx'], '1')
        self.assertTrue(self.status()['running'])

    def test_install_and_upgrade_only_register_service_and_propagate_failure(self):
        self.script('etc/init.d/zte-network-wizard', '''printf "wizard %s\\n" "$1" >> /state/install-calls
[ ! -f "/state/$1-fails" ]
''')
        for upgrade in ['', '1']:
            with self.subTest(upgrade=upgrade):
                result = self.run_script('/etc/uci-defaults/90-zte-network-wizard', env={'PKG_UPGRADE': upgrade})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((self.root / 'state/tx').read_text(), '1')
                self.assertFalse((self.root / 'state/uci-calls').exists())
                self.assertFalse((self.root / 'state/calls').exists())
        self.assertEqual((self.root / 'state/install-calls').read_text(), 'wizard enable\nwizard start\n' * 2)
        for action in ['enable', 'start']:
            with self.subTest(action=action):
                self.write('state/' + action + '-fails', '')
                self.assertNotEqual(self.run_script('/etc/uci-defaults/90-zte-network-wizard').returncode, 0)
                (self.root / ('state/' + action + '-fails')).unlink()

    def test_offline_install_has_no_side_effects(self):
        self.assertEqual(self.run_script('/etc/uci-defaults/90-zte-network-wizard', env={'IPKG_INSTROOT': '/image'}).returncode, 0)
        self.assertFalse((self.root / 'state/calls').exists())
        self.assertFalse((self.root / 'state/uci-calls').exists())

    def test_independent_service_handles_pon_rollback_after_daemon_stop(self):
        self.script('state/service-test', '''. /etc/init.d/zte-network-wizard
procd_add_reload_trigger() { printf "reload %s\\n" "$*" >> /state/triggers; }
procd_add_config_trigger() { printf "config %s\\n" "$*" >> /state/triggers; }
start_service
service_triggers
''')
        self.assertEqual(self.run_script('/state/service-test').returncode, 0)
        self.assertFalse((self.root / 'state/calls').exists())
        triggers = (self.root / 'state/triggers').read_text()
        self.assertIn('reload pon\n', triggers)
        self.assertIn('config config.change network /usr/libexec/zte-network-wizard-menu event\n', triggers)
        self.assertIn('config config.change network /usr/libexec/zte-network-wizard-pon managed\n', triggers)
        self.script('state/reload-test', '. /etc/init.d/zte-network-wizard\nreload_service\n')
        self.write('state/enabled', '0')
        self.assertEqual(self.run_script('/state/reload-test').returncode, 0)
        self.assertEqual((self.root / 'state/running').read_text(), '0')
        self.write('state/enabled', '1')
        self.assertEqual(self.run_script('/state/reload-test').returncode, 0)
        self.assertEqual((self.root / 'state/running').read_text(), '1')


class AccessPolicy(unittest.TestCase):
    def test_acl_only_grants_wizard_configs_and_scoped_executables(self):
        acl = json.loads((SOURCE / 'root/usr/share/rpcd/acl.d/luci-app-zte-network-wizard.json').read_text())
        rule = acl['luci-app-zte-network-wizard']
        for operation in ['read', 'write']:
            self.assertEqual(set(rule[operation]['uci']), {'network', 'dhcp', 'firewall', 'pon'})
        self.assertEqual(rule['read']['file'], {
            '/usr/libexec/luci-peeraddr': ['exec'],
            '/usr/libexec/zte-network-wizard-status': ['exec'],
        })
        self.assertEqual(rule['write']['file'], {'/usr/libexec/zte-network-wizard-menu': ['exec']})
        self.assertEqual(rule['write']['ubus']['file'], ['exec'])
        self.assertEqual(set(rule['write']['ubus']), {'uci', 'file'})
        self.assertEqual(set(rule['write']['ubus']['uci']), {'add', 'apply', 'confirm', 'delete', 'set'})
        self.assertNotIn('commit', rule['write']['ubus']['uci'])

    def test_menu_requires_wizard_acl(self):
        menu = json.loads((SOURCE / 'root/usr/share/luci/menu.d/luci-app-zte-network-wizard.json').read_text())
        self.assertEqual(menu['admin/network/zte-network-wizard']['depends']['acl'], ['luci-app-zte-network-wizard'])
        landing = menu['admin/zte-network-wizard']
        self.assertEqual(landing['depends']['acl'], ['luci-app-zte-network-wizard'])
        self.assertLess(landing['order'], 10)
        self.assertEqual(landing['action'], menu['admin/network/zte-network-wizard']['action'])


if __name__ == '__main__':
    unittest.main()
