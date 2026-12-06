#!/usr/bin/env python3
import argparse
import gzip
import hashlib
import io
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile


NAME = 'luci-app-zte-network-wizard'


def make_value(text, name):
    match = re.search(r'^' + re.escape(name) + r':=(.+)$', text, re.MULTILINE)
    if not match:
        raise ValueError(f'Missing {name} in Makefile')
    return match[1].strip()


def package_metadata(source):
    text = (source / 'Makefile').read_text()
    name = make_value(text, 'PKG_NAME')
    version = make_value(text, 'PKG_VERSION') + '-r' + make_value(text, 'PKG_RELEASE')
    if name != NAME or make_value(text, 'LUCI_PKGARCH') != 'all':
        raise ValueError('This builder supports only the architecture-independent ZTE wizard')
    if not re.fullmatch(r'[0-9][a-zA-Z0-9.+_~-]*-r[0-9]+', version):
        raise ValueError(f'Unsupported version: {version}')
    for directory in ('src', 'luasrc', 'ucode', 'po'):
        if (source / directory).exists():
            raise ValueError(f'{directory}/ requires the regular SDK build')
    tokens = make_value(text, 'LUCI_DEPENDS').split()
    if any(not re.fullmatch(r'\+[a-z0-9+.-]+', item) for item in tokens):
        raise ValueError('Conditional dependencies require the regular SDK build')
    hooks = {}
    for kind in ('postinst', 'prerm', 'postrm'):
        match = re.search(r'^define Package/' + re.escape(name) + '/' + kind +
                          r'\n(.*?)^endef$', text, re.MULTILINE | re.DOTALL)
        if not match or re.search(r'\$(?!\$)', match[1].replace('$$', '')):
            raise ValueError(f'Missing or non-literal {kind} hook; use the SDK build')
        hooks[kind] = match[1].replace('$$', '$')
    return dict(name=name, version=version, dependencies=[item[1:] for item in tokens],
                description=make_value(text, 'LUCI_DESCRIPTION'),
                license=make_value(text, 'PKG_LICENSE'), hooks=hooks)


def write(path, content, mode=0o644):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content)
    path.chmod(mode)


def payload(source, destination, epoch):
    destination.mkdir(parents=True)
    for directory, prefix in [('htdocs', 'www'), ('root', '')]:
        base = source / directory
        if not base.is_dir():
            raise ValueError(f'Missing payload directory: {base}')
        for file in sorted(base.rglob('*')):
            if file.is_symlink():
                raise ValueError(f'Unexpected symlink: {file}')
            if file.is_file():
                relative = file.relative_to(base).as_posix()
                if any(character.isspace() for character in relative):
                    raise ValueError(f'Unsupported whitespace in payload path: {relative}')
                target = destination / prefix / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(file, target)
                target.chmod(0o755 if relative.startswith(('etc/init.d/', 'usr/libexec/', 'etc/uci-defaults/')) else 0o644)
    normalize_tree(destination, epoch)


def source_digest(source):
    digest = hashlib.sha256((source / 'Makefile').read_bytes())
    for directory in ('htdocs', 'root'):
        for path in sorted((source / directory).rglob('*')):
            if path.is_file():
                digest.update(path.relative_to(source).as_posix().encode() + b'\0')
                digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.digest()


def normalize_tree(root, epoch):
    for path in [root, *root.rglob('*')]:
        if path.is_dir():
            path.chmod(0o755)
        os.utime(path, (epoch, epoch))


def run(command, environment=None):
    return subprocess.run([str(value) for value in command], check=True, env=environment,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True).stdout


def executable(value):
    found = shutil.which(str(value))
    return Path(found).resolve() if found else None


def discover(source, explicit, variable, names, relative):
    if explicit or os.environ.get(variable):
        value = explicit or os.environ[variable]
        found = (Path(value).resolve() if variable == 'IPKG_BUILD' and Path(value).is_file()
                 else executable(value))
        if not found:
            raise ValueError(f'{variable} tool is not executable or readable: {value}')
        return found
    for root in (source, *source.parents):
        candidate = root / relative
        if candidate.is_file() and (variable == 'IPKG_BUILD' or os.access(candidate, os.X_OK)):
            return candidate.resolve()
        if variable == 'APK':
            candidate = root / 'staging_dir/host/bin/apk'
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return candidate.resolve()
    for name in names:
        found = executable(name)
        if found:
            return found
    return None


def check_apk(apk, options, environment, temporary):
    version = run([apk, '--version'], environment).strip()
    root = temporary / 'probe-root'
    write(root / 'probe', 'mkpkg capability check\n')
    normalize_tree(root, 0)
    path = temporary / 'probe.apk'
    run([apk, *options, 'mkpkg', '--compat', '3.0.0_pre1', '--compression', 'deflate:9',
         '--no-xattrs', '--info', 'name:wizard-build-probe', '--info', 'version:1-r1',
         '--info', 'arch:noarch', '--files', root, '--output', path], environment)
    if path.read_bytes()[:3] != b'ADB':
        raise ValueError('mkpkg did not produce an ADB APKv3 package')
    run([apk, '--allow-untrusted', 'verify', path], environment)
    dump = run([apk, '--allow-untrusted', 'adbdump', path], environment)
    if 'name: wizard-build-probe' not in dump or 'name: probe' not in dump:
        raise ValueError('apk mkpkg/adbdump capability check failed')
    if any(owner != 'root' for owner in re.findall(r'^\s+(?:user|group): (.+)$', dump, re.MULTILINE)):
        raise ValueError('apk mkpkg root identity mapping failed')
    extracted = temporary / 'probe-extracted'
    extracted.mkdir()
    run([apk, '--allow-untrusted', 'extract', '--destination', extracted, path], environment)
    if (extracted / 'probe').read_text() != 'mkpkg capability check\n':
        raise ValueError('apk extract capability check failed')
    return version


def normalize_tar(data, epoch, nested=False):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as original, \
            tarfile.open(fileobj=buffer, mode='w', format=tarfile.GNU_FORMAT) as normalized:
        for member in original:
            member.uid = member.gid = 0
            member.uname = member.gname = 'root'
            member.mtime = epoch
            content = original.extractfile(member) if member.isfile() else None
            if nested and member.name.lstrip('./') in ('data.tar.gz', 'control.tar.gz'):
                inner = normalize_tar(content.read(), epoch)
                member.size = len(inner)
                member.mode = 0o644
                content = io.BytesIO(inner)
            elif nested:
                member.mode = 0o644
            normalized.addfile(member, content)
    return gzip.compress(buffer.getvalue(), mtime=0)


def build_ipk(staged, work, tool, metadata, epoch, environment):
    root = work / 'ipk-root'
    shutil.copytree(staged, root)
    control = (f'Package: {metadata["name"]}\nVersion: {metadata["version"]}\nArchitecture: all\n'
               f'Depends: {", ".join(metadata["dependencies"])}\nSection: luci\n'
               f'License: {metadata["license"]}\nInstalled-Size: 0\n'
               f'Description: {metadata["description"]}\n')
    write(root / 'CONTROL/control', control)
    for kind, hook in metadata['hooks'].items():
        write(root / 'CONTROL' / kind, hook, 0o755)
    normalize_tree(root, epoch)
    print(run(['sh', tool, root, work], environment).strip())
    path = work / f'{metadata["name"]}_{metadata["version"]}_all.ipk'
    path.write_bytes(normalize_tar(path.read_bytes(), epoch, nested=True))
    return path


def build_apk(staged, work, tool, options, metadata, epoch, environment):
    root = work / 'apk-root'
    shutil.copytree(staged, root)
    file_list = root / 'lib/apk/packages' / (metadata['name'] + '.list')
    write(file_list, ''.join('/' + file.relative_to(root).as_posix() + '\n'
                            for file in sorted(root.rglob('*')) if file.is_file()))
    scripts = []
    for kind, original in [('post-install', 'postinst'), ('post-upgrade', 'postinst'),
                           ('pre-deinstall', 'prerm'), ('post-deinstall', 'postrm')]:
        hook = metadata['hooks'][original]
        if kind == 'post-upgrade':
            hook = hook.replace('#!/bin/sh\n', '#!/bin/sh\nexport PKG_UPGRADE=1\n', 1)
        script = work / 'hooks' / kind
        write(script, hook, 0o755)
        scripts.extend(['--script', kind + ':' + str(script)])
    normalize_tree(root, epoch)
    path = work / f'{metadata["name"]}-{metadata["version"]}.apk'
    run([tool, *options, 'mkpkg', '--compat', '3.0.0_pre1', '--compression', 'deflate:9', '--no-xattrs',
         '--info', 'name:' + metadata['name'], '--info', 'version:' + metadata['version'],
         '--info', 'arch:noarch', '--info', 'description:' + metadata['description'],
         '--info', 'license:' + metadata['license'], '--info', 'origin:package/zte/' + metadata['name'],
         '--info', 'url:https://github.com/lecheng2018/ZWRT',
         '--info', 'depends:' + ' '.join(metadata['dependencies']), *scripts,
         '--files', root, '--output', path], environment)
    if path.read_bytes()[:3] != b'ADB':
        raise ValueError('Refusing to publish a non-ADB .apk file')
    print(run([tool, '--allow-untrusted', 'verify', path], environment).strip())
    return path


def main():
    parser = argparse.ArgumentParser(description='Build the noarch ZTE wizard without rebuilding firmware; never installs packages')
    parser.add_argument('--source', type=Path, default=Path(__file__).resolve().parent)
    parser.add_argument('--output', type=Path, help='Output directory (default: SOURCE/dist)')
    parser.add_argument('--format', choices=('both', 'ipk', 'apk', 'auto'), help='Default: both, or formats selected by explicit tool arguments')
    parser.add_argument('--check', action='store_true', help='Check metadata and host tools without building a release')
    parser.add_argument('--apk', help='Host apk-tools 3.x executable with mkpkg support (or APK environment variable)')
    parser.add_argument('--ipkg-build', help='ZWRT scripts/ipkg-build (or IPKG_BUILD environment variable)')
    parser.add_argument('--epoch', type=int, default=os.environ.get('SOURCE_DATE_EPOCH', '0'))
    args = parser.parse_args()
    if args.epoch < 0:
        parser.error('--epoch must not be negative')
    source = args.source.resolve()
    output = (args.output or source / 'dist').resolve()
    initial_digest = source_digest(source)
    metadata = package_metadata(source)
    apk = discover(source, args.apk, 'APK', ('apk3', 'apk'), Path('.tools/apk'))
    ipkg = discover(source, args.ipkg_build, 'IPKG_BUILD', ('ipkg-build',), Path('scripts/ipkg-build'))
    if not ipkg and (source / '.tools/ipkg-build').is_file():
        ipkg = (source / '.tools/ipkg-build').resolve()
    selected = args.format or ('both' if not (args.apk or args.ipkg_build) else
                               'both' if args.apk and args.ipkg_build else 'apk' if args.apk else 'ipk')
    formats = ['ipk', 'apk'] if selected in ('both', 'auto') else [selected]
    environment = dict(os.environ, SOURCE_DATE_EPOCH=str(args.epoch), LC_ALL='C', TZ='UTC')
    missing = []
    if not ipkg:
        missing.append('ipk: set --ipkg-build /SDK/scripts/ipkg-build or run tools/fetch-build-tools.py --ipkg-build')
    if not apk:
        missing.append('apk: set --apk /SDK/staging_dir/host/bin/apk (3.x mkpkg) or run tools/fetch-build-tools.py --apk')
    for message in missing:
        kind = message.split(':', 1)[0]
        if kind in formats:
            print('MISSING ' + message, file=sys.stderr)
    if selected == 'auto':
        formats = [kind for kind in formats if {'ipk': ipkg, 'apk': apk}[kind]]
    if not formats or any(not {'ipk': ipkg, 'apk': apk}[kind] for kind in formats):
        raise ValueError('Requested toolchain incomplete; no release was built. --format auto explicitly permits partial output.')
    for command in (('sh', 'tar', 'gzip', 'find', 'realpath', 'date', 'sed', 'grep', 'zcat', 'wc', 'sort') if 'ipk' in formats else ('sh',)):
        if not executable(command):
            raise ValueError(f'Missing host command: {command}')
    if 'ipk' in formats and 'GNU tar' not in run(['tar', '--version'], environment):
        raise ValueError('ZWRT ipkg-build requires GNU tar')
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.wizard-package-', dir=output) as temporary:
        work = Path(temporary)
        options = []
        if 'apk' in formats:
            identity = work / 'apk-identity'
            write(identity / 'etc/passwd', f'root:x:{os.getuid()}:{os.getgid()}:root:/:/bin/false\n')
            write(identity / 'etc/group', f'root:x:{os.getgid()}:\n')
            options = ['--root', str(identity)]
            print(f'APK tool: {apk} ({check_apk(apk, options, environment, work)})')
        if 'ipk' in formats:
            print(f'IPK tool: {ipkg} (version {run(["sh", ipkg, "-v"], environment).strip()})')
        print(f'{metadata["name"]} {metadata["version"]}; formats={",".join(formats)}; SOURCE_DATE_EPOCH={args.epoch}')
        if args.check:
            return
        before = source_digest(source)
        if before != initial_digest:
            raise ValueError('Source changed during tool checks; retry after edits finish. No release was published.')
        staged = work / 'payload'
        payload(source, staged, args.epoch)
        if source_digest(source) != before:
            raise ValueError('Source changed while staging; retry after edits finish. No release was published.')
        built = []
        if 'ipk' in formats:
            built.append(build_ipk(staged, work, ipkg, metadata, args.epoch, environment))
        if 'apk' in formats:
            built.append(build_apk(staged, work, apk, options, metadata, args.epoch, environment))
        if source_digest(source) != before:
            raise ValueError('Source changed while packaging; retry after edits finish. No release was published.')
        checksum_path = output / 'SHA256SUMS'
        existing = {}
        if checksum_path.is_file():
            for line in checksum_path.read_text().splitlines():
                match = re.fullmatch(r'([0-9a-f]{64})  (.+)', line)
                if not match:
                    raise ValueError(f'Invalid checksum entry in {checksum_path}: {line}')
                existing[match[2]] = line + '\n'
        sums = []
        for path in built:
            path.chmod(0o644)
            target = output / path.name
            os.replace(path, target)
            digest = hashlib.sha256(target.read_bytes()).hexdigest()
            sums.append(f'{digest}  {target.name}\n')
            print(f'{digest}  {target.name}  ({target.stat().st_size} bytes)')
        for line in sums:
            existing[line.rstrip('\n').split('  ', 1)[1]] = line
        write(work / 'SHA256SUMS', ''.join(existing[name] for name in sorted(existing)))
        os.replace(work / 'SHA256SUMS', checksum_path)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError, tarfile.TarError) as error:
        print(f'ERROR: {error}', file=sys.stderr)
        if isinstance(error, subprocess.CalledProcessError) and error.stdout:
            print(error.stdout, file=sys.stderr)
        sys.exit(1)
