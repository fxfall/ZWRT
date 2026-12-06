#!/usr/bin/env python3
import argparse
import hashlib
import importlib.util
import io
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tarfile
import tempfile


SOURCE = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('wizard_builder', SOURCE / 'build-packages.py')
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def expected_payload(source):
    files = {}
    for directory, prefix in [('htdocs', 'www'), ('root', '')]:
        base = source / directory
        for path in sorted(base.rglob('*')):
            require(not path.is_symlink(), f'Unexpected source symlink: {path}')
            if path.is_file():
                relative = path.relative_to(base).as_posix()
                name = (PurePosixPath(prefix) / relative).as_posix()
                files[name] = (path.read_bytes(), 0o755 if relative.startswith(
                    ('etc/init.d/', 'usr/libexec/', 'etc/uci-defaults/')) else 0o644)
    return files


def read_tar(data):
    files = {}
    members = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as archive:
        for member in archive:
            name = member.name.removeprefix('./').rstrip('/')
            require(not member.name.startswith('/') and '..' not in PurePosixPath(name).parts,
                    f'Unsafe archive path: {member.name}')
            require(member.isfile() or member.isdir(), f'Unexpected archive type: {member.name}')
            require(name not in members, f'Duplicate archive path: {member.name}')
            require((member.uid, member.gid) == (0, 0), f'Non-root archive owner: {member.name}')
            members[name] = member
            if member.isfile():
                files[name] = archive.extractfile(member).read()
    return files, members


def check_payload(files, modes, expected):
    require(set(files) == set(expected),
            f'Payload mismatch: missing={sorted(set(expected) - set(files))}; extra={sorted(set(files) - set(expected))}')
    for name, (content, mode) in expected.items():
        require(files[name] == content, f'Payload content mismatch: {name}')
        require(modes[name] == mode, f'Payload mode mismatch: {name}: {oct(modes[name])}')


def check_scripts(scripts):
    for name, content in scripts.items():
        require(content.startswith('#!/bin/sh\n'), f'Missing shell interpreter: {name}')
        result = subprocess.run(['sh', '-n'], input=content, text=True, capture_output=True)
        require(result.returncode == 0, f'Invalid shell hook {name}: {result.stderr}')


def verify_ipk(path, source):
    metadata = builder.package_metadata(source)
    outer, _ = read_tar(path.read_bytes())
    require(set(outer) == {'debian-binary', 'control.tar.gz', 'data.tar.gz'}, 'Invalid IPK container members')
    require(outer['debian-binary'] == b'2.0\n', 'Invalid IPK debian-binary')
    control, control_members = read_tar(outer['control.tar.gz'])
    require(set(control) == {'control', 'postinst', 'prerm', 'postrm'}, 'Unexpected IPK control files')
    fields = dict(line.split(': ', 1) for line in control['control'].decode().splitlines())
    for key, value in [('Package', metadata['name']), ('Version', metadata['version']),
                       ('Architecture', 'all'), ('License', metadata['license']),
                       ('Description', metadata['description']), ('Section', 'luci')]:
        require(fields.get(key) == value, f'IPK {key} mismatch')
    require(fields.get('Depends', '').split(', ') == metadata['dependencies'], 'IPK dependencies mismatch')
    require(int(fields['Installed-Size']) == len(gzip_data(outer['data.tar.gz'])), 'IPK Installed-Size mismatch')
    scripts = {kind: control[kind].decode() for kind in metadata['hooks']}
    require(scripts == metadata['hooks'], 'IPK hooks differ from Makefile')
    check_scripts(scripts)
    for kind in scripts:
        require(control_members[kind].mode == 0o755, f'IPK hook is not executable: {kind}')
    files, members = read_tar(outer['data.tar.gz'])
    check_payload(files, {name: member.mode for name, member in members.items()}, expected_payload(source))
    print(f'PASS IPK: {path.name}: metadata, dependencies, payload, root owners, permissions, hooks')
    return scripts


def gzip_data(data):
    import gzip
    return gzip.decompress(data)


def apk_scripts(dump):
    scripts = {}
    current = None
    active = False
    for line in dump.splitlines():
        if line == 'scripts:':
            active = True
            continue
        if not active:
            continue
        if line and not line.startswith(' '):
            break
        match = re.fullmatch(r'  ([a-z-]+): \|', line)
        if match:
            current = match[1]
            scripts[current] = ''
        elif current and line.startswith('    '):
            scripts[current] += line[4:] + '\n'
    return scripts


def apk_modes(dump):
    modes = {}
    directory = None
    file = None
    active = False
    for line in dump.splitlines():
        if line.startswith('paths:'):
            active = True
            continue
        if not active:
            continue
        if line and not line.startswith(' '):
            break
        match = re.fullmatch(r'  - name: (.+)', line)
        if match:
            directory = match[1]
            file = None
        match = re.fullmatch(r'      - name: (.+)', line)
        if match:
            require(directory is not None, 'APK file without parent directory')
            file = directory + '/' + match[1]
            require(file not in modes and '..' not in PurePosixPath(file).parts and not file.startswith('/'),
                    f'Unsafe or duplicate APK path: {file}')
        match = re.fullmatch(r'          mode: (0[0-7]+)', line)
        if match:
            require(file is not None, 'APK mode without file')
            modes[file] = int(match[1], 8)
    return modes


def verify_apk(path, source, apk):
    metadata = builder.package_metadata(source)
    require(path.read_bytes()[:3] == b'ADB', 'Not an ADB APKv3 package; tar archives are not APKs')
    builder.run([apk, '--allow-untrusted', 'verify', path])
    dump = builder.run([apk, '--allow-untrusted', 'adbdump', path])
    for key, value in [('name', metadata['name']), ('version', metadata['version']), ('arch', 'noarch'),
                       ('license', metadata['license']), ('description', metadata['description'])]:
        require(f'  {key}: {value}\n' in dump, f'APK {key} mismatch')
    dependencies = re.search(r'^  depends:.*\n((?:    - .*\n)+)', dump, re.MULTILINE)
    require(dependencies is not None, 'APK dependencies missing')
    require(sorted(re.findall(r'^    - (.+)$', dependencies[1], re.MULTILINE)) == sorted(metadata['dependencies']),
            'APK dependencies mismatch')
    require(all(owner == 'root' for owner in re.findall(r'^\s+(?:user|group): (.+)$', dump, re.MULTILINE)),
            'APK has non-root ownership')
    scripts = apk_scripts(dump)
    expected_scripts = dict(zip(('post-install', 'post-upgrade', 'pre-deinstall', 'post-deinstall'),
                                (metadata['hooks']['postinst'], metadata['hooks']['postinst'].replace(
                                    '#!/bin/sh\n', '#!/bin/sh\nexport PKG_UPGRADE=1\n', 1),
                                 metadata['hooks']['prerm'], metadata['hooks']['postrm'])))
    require(scripts == expected_scripts, 'APK hooks differ from Makefile')
    check_scripts(scripts)
    expected = expected_payload(source)
    list_path = 'lib/apk/packages/' + metadata['name'] + '.list'
    expected[list_path] = (''.join('/' + name + '\n' for name in sorted(expected)).encode(), 0o644)
    with tempfile.TemporaryDirectory(prefix='wizard-verify-') as temporary:
        root = Path(temporary)
        builder.run([apk, '--allow-untrusted', 'extract', '--destination', root, path.resolve()])
        files = {}
        modes = apk_modes(dump)
        for file in root.rglob('*'):
            require(not file.is_symlink(), f'Unexpected APK symlink: {file}')
            if file.is_file():
                name = file.relative_to(root).as_posix()
                files[name] = file.read_bytes()
        require(set(modes) == set(expected), 'APK ACL paths mismatch')
        check_payload(files, modes, expected)
    require(f'  installed-size: {sum(len(content) for content, _ in expected.values())}\n' in dump,
            'APK installed-size mismatch')
    print(f'PASS APK: {path.name}: native verify/extract, metadata, dependencies, payload, root owners, permissions, hooks')
    return scripts


def main():
    parser = argparse.ArgumentParser(description='Read-only release validation; extracts only to a temporary directory, never installs or executes package hooks')
    parser.add_argument('--source', type=Path, default=SOURCE)
    parser.add_argument('--directory', type=Path, default=SOURCE / 'dist')
    parser.add_argument('--format', choices=('both', 'ipk', 'apk'), default='both')
    parser.add_argument('--apk', help='Host apk-tools 3.x executable; defaults to local cache/SDK/PATH')
    args = parser.parse_args()
    source = args.source.resolve()
    directory = args.directory.resolve()
    metadata = builder.package_metadata(source)
    paths = []
    if args.format in ('both', 'ipk'):
        path = directory / f'{metadata["name"]}_{metadata["version"]}_all.ipk'
        verify_ipk(path, source)
        paths.append(path)
    if args.format in ('both', 'apk'):
        apk = builder.discover(source, args.apk, 'APK', ('apk3', 'apk'), Path('.tools/apk'))
        require(apk is not None, 'APK verification requires real apk-tools 3.x')
        path = directory / f'{metadata["name"]}-{metadata["version"]}.apk'
        verify_apk(path, source, apk)
        paths.append(path)
    sums = (directory / 'SHA256SUMS').read_text().splitlines()
    for path in paths:
        require(f'{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}' in sums,
                f'SHA256SUMS does not match {path.name}')
    print('PASS SHA256SUMS (integrity only; these local packages are unsigned)')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError, tarfile.TarError) as error:
        print(f'ERROR: {error}', file=sys.stderr)
        if isinstance(error, subprocess.CalledProcessError) and error.stdout:
            print(error.stdout, file=sys.stderr)
        sys.exit(1)
