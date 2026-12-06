#!/usr/bin/env python3
import importlib.util
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


SOURCE = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('wizard_package_verifier', SOURCE / 'tools/verify-packages.py')
verifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verifier)
builder = verifier.builder


class PackageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.apk = builder.discover(SOURCE, None, 'APK', ('apk3', 'apk'), Path('.tools/apk'))
        cls.ipkg = builder.discover(SOURCE, None, 'IPKG_BUILD', ('ipkg-build',), Path('scripts/ipkg-build'))
        if cls.ipkg is None:
            cls.ipkg = builder.executable(SOURCE / '.tools/ipkg-build')
        if cls.apk is None or cls.ipkg is None:
            raise RuntimeError('Real package tests require apk3 mkpkg and ipkg-build; run tools/fetch-build-tools.py --apk --ipkg-build or set APK/IPKG_BUILD')
        cls.temporary = tempfile.TemporaryDirectory(prefix='wizard-package-tests-')
        cls.addClassCleanup(cls.temporary.cleanup)
        cls.work = Path(cls.temporary.name)
        cls.source = cls.work / 'source'
        cls.source.mkdir()
        for name in ('Makefile', 'htdocs', 'root'):
            path = SOURCE / name
            if path.is_dir():
                shutil.copytree(path, cls.source / name)
            else:
                shutil.copyfile(path, cls.source / name)
        cls.first = cls.work / 'first'
        cls.second = cls.work / 'second'
        for output in (cls.first, cls.second):
            builder.run([sys.executable, SOURCE / 'build-packages.py', '--source', cls.source,
                         '--output', output, '--apk', cls.apk, '--ipkg-build', cls.ipkg,
                         '--epoch', '1796486400'])
        metadata = builder.package_metadata(cls.source)
        cls.ipk_path = cls.first / f'{metadata["name"]}_{metadata["version"]}_all.ipk'
        cls.apk_path = cls.first / f'{metadata["name"]}-{metadata["version"]}.apk'
        cls.ipk_scripts = verifier.verify_ipk(cls.ipk_path, cls.source)
        cls.apk_scripts = verifier.verify_apk(cls.apk_path, cls.source, cls.apk)

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    def test_real_packages_are_reproducible(self):
        for first in self.first.iterdir():
            self.assertEqual(first.read_bytes(), (self.second / first.name).read_bytes(), first.name)

    def test_read_only_release_verification(self):
        result = builder.run([sys.executable, SOURCE / 'tools/verify-packages.py', '--source', self.source,
                              '--directory', self.first, '--apk', self.apk])
        self.assertIn('PASS SHA256SUMS', result)

    def test_partial_build_preserves_unrelated_checksums(self):
        path = self.first / 'SHA256SUMS'
        before = path.read_text()
        builder.run([sys.executable, SOURCE / 'build-packages.py', '--source', self.source,
                     '--output', self.first, '--ipkg-build', self.ipkg, '--epoch', '1796486400'])
        self.assertEqual(before, path.read_text())

    def test_no_fake_apk_or_source_archive(self):
        with self.assertRaises(ValueError):
            verifier.verify_apk(self.ipk_path, self.source, self.apk)
        self.assertEqual(self.apk_path.read_bytes()[:3], b'ADB')

    def test_missing_tool_fails_before_release_output(self):
        output = self.work / 'missing-output'
        result = subprocess.run([sys.executable, SOURCE / 'build-packages.py', '--source', self.source,
                                 '--output', output, '--apk', str(self.work / 'missing-apk')], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('not executable', result.stderr)
        self.assertFalse(output.exists())

    def test_no_tools_default_is_not_silently_partial(self):
        with mock.patch.object(builder, 'discover', return_value=None), \
                mock.patch.object(builder, 'executable', return_value=None), \
                mock.patch.object(sys, 'argv', [str(SOURCE / 'build-packages.py'), '--source', str(self.source),
                                                '--output', str(self.work / 'no-tools')]):
            with self.assertRaisesRegex(ValueError, 'toolchain incomplete'):
                builder.main()
        self.assertFalse((self.work / 'no-tools').exists())

    def test_bad_checksum_manifest_does_not_replace_release(self):
        output = self.work / 'bad-manifest'
        output.mkdir()
        sentinel = output / self.ipk_path.name
        sentinel.write_bytes(b'previous release')
        (output / 'SHA256SUMS').write_text('invalid checksum data\n')
        result = subprocess.run([sys.executable, SOURCE / 'build-packages.py', '--source', self.source,
                                 '--output', output, '--ipkg-build', self.ipkg], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Invalid checksum entry', result.stderr)
        self.assertEqual(sentinel.read_bytes(), b'previous release')

    def test_source_change_is_rejected_before_publication(self):
        output = self.work / 'changed-source'
        original = builder.payload

        def changed_payload(source, destination, epoch):
            original(source, destination, epoch)
            with (source / 'Makefile').open('a') as handle:
                handle.write('\n')

        original_makefile = (self.source / 'Makefile').read_bytes()
        try:
            with mock.patch.object(builder, 'payload', side_effect=changed_payload), \
                    mock.patch.object(sys, 'argv', [str(SOURCE / 'build-packages.py'), '--source', str(self.source),
                                                    '--output', str(output), '--ipkg-build', str(self.ipkg)]):
                with self.assertRaisesRegex(ValueError, 'Source changed while staging'):
                    builder.main()
            self.assertFalse(any(output.iterdir()))
        finally:
            (self.source / 'Makefile').write_bytes(original_makefile)

    def test_makefile_remains_sdk_package(self):
        text = (self.source / 'Makefile').read_text()
        self.assertIn('include $(TOPDIR)/rules.mk', text)
        self.assertIn('include $(TOPDIR)/feeds/luci/luci.mk', text)
        self.assertEqual(builder.package_metadata(self.source)['version'], '1.4.4-r1')

    def test_sdk_prepare_hook_normalizes_only_build_copy(self):
        text = (self.source / 'Makefile').read_text()
        hook = re.search(r'define Build/Prepare/luci-app-zte-network-wizard\n(.*?)\nendef', text, re.DOTALL)[1]
        stage = self.work / 'sdk-stage'
        for name in ('htdocs', 'root'):
            shutil.copytree(self.source / name, stage / name)
        for path in stage.rglob('*'):
            path.chmod(0o700)
        makefile = self.work / 'prepare.mk'
        makefile.write_text(f'PKG_BUILD_DIR := {stage}\n\ndefine Prepare\n{hook}\nendef\n\nall:\n\t$(Prepare)\n')
        before = builder.source_digest(self.source)
        builder.run(['make', '-f', makefile])
        self.assertEqual(before, builder.source_digest(self.source))
        for directory in ('htdocs', 'root'):
            for path in (stage / directory).rglob('*'):
                relative = path.relative_to(stage / directory).as_posix()
                expected = 0o755 if path.is_dir() or relative.startswith(
                    ('etc/init.d/', 'etc/uci-defaults/', 'usr/libexec/')) else 0o644
                self.assertEqual(path.stat().st_mode & 0o7777, expected, str(path))

    def run_hook(self, content, arguments=(), environment=None):
        with tempfile.TemporaryDirectory(prefix='hook-', dir=self.work) as temporary:
            root = Path(temporary)
            log = root / 'calls'
            service = '#!/bin/sh\nprintf "%s %s\\n" "${0##*/}" "$*" >> "$HOOK_LOG"\n'
            for name in ('zte-network-wizard', 'rpcd'):
                builder.write(root / 'etc/init.d' / name, service, 0o755)
            builder.write(root / 'etc/uci-defaults/90-zte-network-wizard', 'fixture\n')
            builder.write(root / 'tmp/luci-indexcache.test', 'fixture\n')
            builder.write(root / 'tmp/luci-modulecache/test', 'fixture\n')
            isolated = re.sub(r'/(etc|tmp)/', lambda match: str(root / match[1]) + '/', content)
            builder.write(root / 'hook', isolated, 0o755)
            env = dict(os.environ, HOOK_LOG=str(log))
            for name in ('IPKG_INSTROOT', 'IPKG_NO_SCRIPT', 'PKG_UPGRADE'):
                env.pop(name, None)
            env.update(environment or {})
            result = subprocess.run(['sh', root / 'hook', *arguments], env=env, text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            return (log.read_text().splitlines() if log.exists() else [],
                    (root / 'tmp/luci-indexcache.test').exists(),
                    (root / 'tmp/luci-modulecache').exists(),
                    (root / 'etc/uci-defaults/90-zte-network-wizard').exists())

    def test_actual_packaged_install_upgrade_remove_hooks_are_isolated(self):
        for name, hook in {**self.ipk_scripts, **self.apk_scripts}.items():
            with self.subTest(hook=name):
                self.assertEqual(self.run_hook(hook, environment={'IPKG_INSTROOT': '/offline-image'}),
                                 ([], True, True, True))
                if name in ('postinst', 'post-install', 'post-upgrade'):
                    self.assertEqual(self.run_hook(hook), (['zte-network-wizard enable',
                                                          'zte-network-wizard start', 'rpcd reload'], False, False, False))
                    self.assertEqual(self.run_hook(hook, environment={'IPKG_NO_SCRIPT': '1'}), ([], True, True, True))
                else:
                    self.assertEqual(self.run_hook(hook, environment={'PKG_UPGRADE': '1'}), ([], True, True, True))
                    self.assertEqual(self.run_hook(hook, arguments=('upgrade',)), ([], True, True, True))
                    if name in ('prerm', 'pre-deinstall'):
                        self.assertEqual(self.run_hook(hook), (['zte-network-wizard stop',
                                                              'zte-network-wizard disable'], True, True, True))
                    else:
                        self.assertEqual(self.run_hook(hook), (['rpcd reload'], False, False, True))


if __name__ == '__main__':
    unittest.main(verbosity=2)
