#!/usr/bin/env python3
import argparse
import hashlib
import io
import json
from pathlib import Path
import platform
import sys
import tarfile
import urllib.request


APK_URL = 'https://dl-cdn.alpinelinux.org/alpine/edge/main/x86_64/apk-tools-static-3.0.11-r0.apk'
APK_SHA256 = '4ff4777bbf81fae583c3d1834241b4b959eb3d5afc2913e25a9758c0ecf75520'
IPKG_URL = 'https://raw.githubusercontent.com/lecheng2018/ZWRT/9c7a70605bcd1f16a9343bc756752c75dc3555df/scripts/ipkg-build'
IPKG_SHA256 = '5a85d59b6656074015bc20add788993143f7b51f371f977b5286af9ed5f22f5b'


def download(url, expected):
    print(f'Download official tool: {url}', flush=True)
    with urllib.request.urlopen(url, timeout=120) as response:
        data = response.read(16 * 1024 * 1024 + 1)
    if len(data) > 16 * 1024 * 1024:
        raise ValueError('Tool download exceeds 16 MiB')
    digest = hashlib.sha256(data).hexdigest()
    if digest != expected:
        raise ValueError(f'SHA256 mismatch: expected {expected}, got {digest}; refusing to execute')
    print(f'SHA256 verified: {digest}')
    return data


def main():
    parser = argparse.ArgumentParser(description='Explicit local-only tool bootstrap from pinned official HTTPS sources; no installation or sudo')
    parser.add_argument('--apk', action='store_true', help='Fetch Alpine static apk-tools 3.0.11 for Linux x86_64')
    parser.add_argument('--ipkg-build', action='store_true', help='Fetch pinned ZWRT scripts/ipkg-build')
    parser.add_argument('--directory', type=Path, default=Path(__file__).resolve().parents[1] / '.tools')
    args = parser.parse_args()
    if not (args.apk or args.ipkg_build):
        parser.error('Select --apk, --ipkg-build, or both; nothing is fetched implicitly')
    if args.apk and (platform.system() != 'Linux' or platform.machine() not in ('x86_64', 'amd64')):
        parser.error('Bundled static apk tool supports Linux x86_64 only; use --apk /path/to/SDK/staging_dir/host/bin/apk when building on other hosts')
    directory = args.directory.resolve()
    manifest_path = directory / 'tools-manifest.json'
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {}
    tools = []
    if args.apk:
        data = download(APK_URL, APK_SHA256)
        with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as archive:
            member = archive.getmember('sbin/apk.static')
            if not member.isfile() or not 0 < member.size <= 16 * 1024 * 1024:
                raise ValueError('Invalid sbin/apk.static in official tool archive')
            tools.append(('apk', archive.extractfile(member).read(), APK_URL, APK_SHA256))
    if args.ipkg_build:
        tools.append(('ipkg-build', download(IPKG_URL, IPKG_SHA256), IPKG_URL, IPKG_SHA256))
    directory.mkdir(parents=True, exist_ok=True)
    for name, data, url, archive_digest in tools:
        path = directory / name
        path.write_bytes(data)
        path.chmod(0o755)
        manifest[name] = dict(url=url, download_sha256=archive_digest,
                              tool_sha256=hashlib.sha256(data).hexdigest())
        print(f'Local tool: {path}')
    manifest_path.write_text(json.dumps(manifest, indent=2) + '\n')
    print('Tools are cached locally only. Next: ./build-packages.py --check')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, tarfile.TarError, KeyError) as error:
        print(f'ERROR: {error}', file=sys.stderr)
        sys.exit(1)
