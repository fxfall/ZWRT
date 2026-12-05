#!/usr/bin/env python3
"""Build a reproducible G7715V5 RAM FIT from an existing ARM64 object tree.

The firmware overlay contains the files below /lib/firmware.
The output directory must be new.
"""

import argparse
import gzip
import hashlib
import io
import os
from pathlib import Path
import re
import shlex
import shutil
import struct
import subprocess
import sys
import tempfile


KERNEL_LOAD = 0x80200000
RESERVED_START = 0x9D700000

INIT_SCRIPT = """#!/bin/sh
PATH=/bin
HOME=/root
TERM=vt100
PS1='g7715:/ # '
export PATH HOME TERM PS1
umask 022

mkdir -p /proc /sys /dev /tmp /root
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev

printf '\\n=== G7715V5 bring-up initramfs ===\\n'
cat /etc-release
printf '\\n--- kernel release ---\\n'
uname -a
printf '\\n--- /proc/cpuinfo ---\\n'
cat /proc/cpuinfo
printf '\\n--- /proc/meminfo ---\\n'
cat /proc/meminfo
printf '\\n--- /proc/cmdline ---\\n'
cat /proc/cmdline
printf '\\n--- /proc/mtd ---\\n'
cat /proc/mtd 2>/dev/null || printf '/proc/mtd is unavailable\\n'
printf '\\n--- dmesg (first 40 lines) ---\\n'
dmesg | head -n 40
printf '\\nUART console: /dev/ttyAMA0 at 115200 8N1\\n'

if [ ! -c /dev/ttyAMA0 ]; then
    mknod /dev/ttyAMA0 c 204 64
fi
chmod 600 /dev/ttyAMA0
exec ash -l < /dev/ttyAMA0 > /dev/ttyAMA0 2>&1
"""


def run(command, **kwargs):
    return subprocess.run(command, check=True, **kwargs)


def docker_command(image, *arguments):
    return ["docker", "run", "--rm", "--platform", "linux/arm64", *arguments, image]


def compressed(data, epoch):
    output = io.BytesIO()
    with gzip.GzipFile(fileobj=output, filename="", mode="wb", mtime=epoch) as stream:
        stream.write(data)
    return output.getvalue()


def validate_static_arm64(path):
    data = path.read_bytes()
    if len(data) < 64 or data[:6] != b"\x7fELF\x02\x01":
        raise ValueError(f"{path}: must be a little-endian ELF64 executable")
    if struct.unpack_from("<H", data, 16)[0] not in (2, 3):
        raise ValueError(f"{path}: ELF must be an executable or static PIE")
    if struct.unpack_from("<H", data, 18)[0] != 183:
        raise ValueError(f"{path}: must be an AArch64 executable")
    offset = struct.unpack_from("<Q", data, 32)[0]
    entry_size, count = struct.unpack_from("<HH", data, 54)
    if not count or entry_size < 56 or offset + entry_size * count > len(data):
        raise ValueError(f"{path}: invalid ELF program header table")
    executable = False
    for index in range(count):
        kind, flags, start, _, _, size, _, _ = struct.unpack_from(
            "<IIQQQQQQ", data, offset + entry_size * index)
        if size and start + size > len(data):
            raise ValueError(f"{path}: ELF segment exceeds file size")
        if kind == 3:
            raise ValueError(f"{path}: requires a dynamic interpreter")
        if kind == 2:
            if size % 16:
                raise ValueError(f"{path}: invalid ELF dynamic table")
            for position in range(start, start + size, 16):
                tag = struct.unpack_from("<q", data, position)[0]
                if tag == 0:
                    break
                if tag == 1:
                    raise ValueError(f"{path}: requires a dynamic shared library")
        executable |= kind == 1 and bool(flags & 1)
    if not executable:
        raise ValueError(f"{path}: ELF has no executable load segment")


def make_rootfs(root, firmware, busybox, image, extra_binaries):
    for directory in ("bin", "dev", "etc", "proc", "sys", "tmp", "root", "lib/firmware"):
        (root / directory).mkdir(parents=True, exist_ok=True)
    target = root / "bin/busybox"
    if busybox:
        shutil.copyfile(busybox, target)
    else:
        with target.open("wb") as stream:
            run(docker_command(image) + ["cat", "/bin/busybox"], stdout=stream)
    target.chmod(0o755)
    validate_static_arm64(target)
    mounted = docker_command(image, "-v", f"{root}:/rootfs:ro")
    applets = run(mounted + ["/rootfs/bin/busybox", "--list"],
                  capture_output=True, text=True).stdout.splitlines()
    if not {"ash", "mount", "mknod"}.issubset(applets):
        raise ValueError("BusyBox lacks ash, mount or mknod")
    reserved_names = set(applets) | {"busybox", "sh"}
    for source in extra_binaries:
        if source.name in reserved_names:
            raise ValueError(f"extra binary conflicts with BusyBox or applet: /bin/{source.name}")
    for applet in sorted(set(applets) | {"sh"}):
        if applet != "busybox":
            (root / "bin" / applet).symlink_to("busybox")
    for source in extra_binaries:
        destination = root / "bin" / source.name
        shutil.copyfile(source, destination)
        destination.chmod(0o755)
    (root / "init").write_text(INIT_SCRIPT)
    (root / "init").chmod(0o755)
    (root / "etc-release").write_text("G7715V5 bring-up initramfs\n")
    for source in sorted(firmware.rglob("*")):
        relative = source.relative_to(firmware)
        destination = root / "lib/firmware" / relative
        if source.is_symlink():
            link = os.readlink(source)
            resolved = (source.parent / link).resolve()
            if not resolved.is_relative_to(firmware) or not resolved.is_file():
                raise ValueError(f"firmware symlink escapes overlay or is dangling: {source}")
            destination.parent.mkdir(parents=True, exist_ok=True)
            # Materialize aliases so each archived firmware entry is self-contained.
            shutil.copyfile(source, destination)
        elif source.is_dir():
            destination.mkdir(parents=True, exist_ok=True)
        elif source.is_file():
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, destination)
        else:
            raise ValueError(f"unsupported firmware overlay entry: {source}")
    run(mounted + ["/rootfs/bin/busybox", "ash", "-n", "/rootfs/init"])


def newc_archive(root, epoch):
    output = bytearray()
    paths = [root, *sorted(root.rglob("*"), key=lambda path: path.relative_to(root).as_posix())]
    for inode, path in enumerate(paths, 1):
        name = "." if path == root else "./" + path.relative_to(root).as_posix()
        if path.is_symlink():
            mode, payload, links = 0o120777, os.fsencode(os.readlink(path)), 1
        elif path.is_dir():
            mode, payload, links = 0o40755, b"", 2
        else:
            permission = 0o755 if path == root / "init" or path.parent == root / "bin" else 0o644
            mode, payload, links = 0o100000 | permission, path.read_bytes(), 1
        append_cpio(output, name, inode, mode, links, epoch, payload)
    append_cpio(output, "TRAILER!!!", 0, 0, 1, epoch, b"")
    output.extend(b"\0" * (-len(output) % 512))
    return bytes(output)


def append_cpio(output, name, inode, mode, links, epoch, payload):
    name_bytes = os.fsencode(name) + b"\0"
    fields = (inode, mode, 0, 0, links, epoch, len(payload), 0, 0, 0, 0, len(name_bytes), 0)
    output.extend(b"070701" + "".join(f"{value:08x}" for value in fields).encode("ascii"))
    output.extend(name_bytes)
    output.extend(b"\0" * (-len(output) % 4))
    output.extend(payload)
    output.extend(b"\0" * (-len(output) % 4))


def read_fdt(data):
    if len(data) < 40:
        raise ValueError("truncated FDT header")
    magic, total, structure, strings, _, version, compatible, _, string_size, structure_size = (
        struct.unpack_from(">10I", data))
    if magic != 0xD00DFEED or total > len(data) or version < 17 or compatible > 17:
        raise ValueError("invalid FDT header")
    if structure + structure_size > total or strings + string_size > total:
        raise ValueError("FDT blocks exceed its declared size")
    names = data[strings:strings + string_size]
    position, limit, stack, nodes = structure, structure + structure_size, [], {}
    while position + 4 <= limit:
        token = struct.unpack_from(">I", data, position)[0]
        position += 4
        if token == 1:
            end = data.index(b"\0", position, limit)
            stack.append(data[position:end].decode("ascii"))
            nodes["/".join(stack)] = {}
            position = (end + 4) & ~3
        elif token == 2:
            stack.pop()
        elif token == 3:
            size, name_offset = struct.unpack_from(">II", data, position)
            position += 8
            if name_offset >= len(names) or position + size > limit:
                raise ValueError("FDT property exceeds its block")
            end = names.index(b"\0", name_offset)
            name = names[name_offset:end].decode("ascii")
            nodes["/".join(stack)][name] = data[position:position + size]
            position = (position + size + 3) & ~3
        elif token == 9:
            return nodes
        elif token != 4:
            raise ValueError(f"invalid FDT token {token}")
    raise ValueError("FDT has no end token")


def check_range(label, start, size, next_start):
    end = start + size
    if size <= 0 or end > RESERVED_START or end > next_start:
        raise ValueError(f"{label} range {start:#010x}..{end:#010x} exceeds {min(next_start, RESERVED_START):#010x}")
    return end


def write_its(output, fdt_load, ramdisk_load, kernel_load):
    images = []
    for name, filename, kind, compression, load in (
        ("kernel", "Image.gz", "kernel", "gzip", kernel_load),
        ("fdt", "zx279133-g7715v5.dtb", "flat_dt", "none", fdt_load),
        ("ramdisk", "initramfs.cpio.gz", "ramdisk", "gzip", ramdisk_load),
    ):
        entry = f"entry = <{kernel_load:#x}>;" if name == "kernel" else ""
        os_property = 'os = "linux";' if name != "fdt" else ""
        images.append(f"""        {name} {{
            description = "G7715V5 {name}";
            data = /incbin/("{filename}");
            type = "{kind}";
            arch = "arm64";
            {os_property}
            compression = "{compression}";
            load = <{load:#x}>;
            {entry}
            hash-1 {{ algo = "sha256"; }};
        }};""")
    (output / "g7715v5-bringup.its").write_text("""/dts-v1/;
/ {
    description = "G7715V5 RAM bring-up kernel, DTB and firmware initramfs";
    #address-cells = <1>;
    images {
""" + "\n".join(images) + """
    };
    configurations {
        default = "conf";
        conf {
            description = "G7715V5 bring-up configuration";
            kernel = "kernel";
            fdt = "fdt";
            ramdisk = "ramdisk";
        };
    };
};
""")


def build(args):
    kernel_build = args.kernel_build_dir.resolve()
    firmware = args.firmware_overlay.resolve()
    output = args.output_dir.absolute()
    image_path = kernel_build / "arch/arm64/boot/Image"
    dtb_path = kernel_build / "arch/arm64/boot/dts/zte/zx279133-g7715v5.dtb"
    raw_image, dtb = image_path.read_bytes(), dtb_path.read_bytes()
    if len(raw_image) < 64 or raw_image[56:60] != b"ARM\x64":
        raise ValueError(f"invalid raw ARM64 Image: {image_path}")
    kernel_load = args.kernel_load
    text_offset = struct.unpack_from("<Q", raw_image, 8)[0]
    kernel_base = kernel_load - text_offset
    if not 0x80000000 <= kernel_base <= kernel_load < RESERVED_START or kernel_base & 0x1fffff:
        raise ValueError("kernel load minus Image text_offset must be 2 MiB aligned inside board RAM")
    image_size = max(len(raw_image), struct.unpack_from("<Q", raw_image, 16)[0])
    read_fdt(dtb)
    if not firmware.is_dir():
        raise ValueError(f"firmware overlay directory does not exist: {firmware}")
    binary_names = set()
    for binary in args.extra_binary:
        if binary.name in binary_names:
            raise ValueError(f"extra binaries share destination /bin/{binary.name}")
        binary_names.add(binary.name)
        validate_static_arm64(binary)
    output.mkdir(parents=True, exist_ok=False)
    config_path = kernel_build / ".config"
    if config_path.is_file():
        shutil.copyfile(config_path, output / "kernel.config")
    (output / "Image.gz").write_bytes(compressed(raw_image, args.source_date_epoch))
    (output / "zx279133-g7715v5.dtb").write_bytes(dtb)
    with tempfile.TemporaryDirectory(prefix=".rootfs-", dir=output) as temporary:
        root = Path(temporary)
        make_rootfs(root, firmware, args.busybox, args.docker_image, args.extra_binary)
        archive = newc_archive(root, args.source_date_epoch)
    initramfs = compressed(archive, args.source_date_epoch)
    (output / "initramfs.cpio.gz").write_bytes(initramfs)
    ramdisk_size = max(len(archive), len(initramfs))
    for layout, fdt_load, ramdisk_load, fit_load in (
        ("default", 0x82000000, 0x84000000, 0x88000000),
        ("large", 0x84000000, 0x85000000, 0x90000000),
    ):
        if (kernel_load + image_size <= fdt_load and
                fdt_load + len(dtb) <= ramdisk_load and
                ramdisk_load + ramdisk_size <= fit_load):
            break
    else:
        raise ValueError("kernel, DTB and ramdisk do not fit a supported RAM layout")
    image_end = check_range("Image", kernel_load, image_size, fdt_load)
    fdt_end = check_range("DTB", fdt_load, len(dtb), ramdisk_load)
    ramdisk_end = check_range("ramdisk", ramdisk_load, ramdisk_size, fit_load)
    archive_listing = run(docker_command(args.docker_image, "-i") +
                          ["cpio", "-it", "--quiet"], input=archive, capture_output=True)
    (output / "initramfs.cpio.lst").write_bytes(archive_listing.stdout)
    write_its(output, fdt_load, ramdisk_load, kernel_load)
    mounted = docker_command(args.docker_image, "-e", f"SOURCE_DATE_EPOCH={args.source_date_epoch}",
                             "-v", f"{output}:/output", "-w", "/output")
    run(mounted + ["mkimage", "-f", "g7715v5-bringup.its", "g7715v5-bringup.itb"],
        stdout=subprocess.DEVNULL)
    itb_path = output / "g7715v5-bringup.itb"
    itb = itb_path.read_bytes()
    fit_end = check_range("FIT", fit_load, len(itb), RESERVED_START)
    nodes = read_fdt(itb)
    for name, payload, load in (("kernel", (output / "Image.gz").read_bytes(), kernel_load),
                                ("fdt", dtb, fdt_load), ("ramdisk", initramfs, ramdisk_load)):
        node = nodes[f"/images/{name}"]
        digest = nodes[f"/images/{name}/hash-1"]
        if (node["data"] != payload or node["arch"] != b"arm64\0" or
                node["load"] != struct.pack(">I", load) or digest["algo"] != b"sha256\0" or
                digest["value"] != hashlib.sha256(payload).digest()):
            raise ValueError(f"FIT payload, load address or hash validation failed for {name}")
    if nodes["/images/kernel"]["entry"] != struct.pack(">I", kernel_load):
        raise ValueError("FIT kernel entry address validation failed")
    listing = run(mounted + ["mkimage", "-l", "g7715v5-bringup.itb"],
                  capture_output=True, text=True).stdout
    (output / "g7715v5-bringup.itb.lst").write_text(listing)
    if not re.search(rf"Entry Point:\s+{kernel_load:#x}\b", listing):
        raise ValueError("mkimage listing lacks the requested kernel entry address")
    values = dict(LAYOUT=layout, IMAGE_LOAD=f"{kernel_load:#010x}", IMAGE_ENTRY=f"{kernel_load:#010x}",
                  IMAGE_SIZE=len(raw_image), IMAGE_MEMORY_SIZE=image_size, IMAGE_END=f"{image_end:#010x}",
                  FDT_LOAD=f"{fdt_load:#010x}", FDT_SIZE=len(dtb), FDT_END=f"{fdt_end:#010x}",
                  RAMDISK_LOAD=f"{ramdisk_load:#010x}", RAMDISK_SIZE=len(initramfs),
                  RAMDISK_RAW_SIZE=len(archive), RAMDISK_MEMORY_SIZE=ramdisk_size,
                  RAMDISK_END=f"{ramdisk_end:#010x}", FIT_LOAD=f"{fit_load:#010x}",
                  FIT_SIZE=len(itb), FIT_END=f"{fit_end:#010x}", RESERVED_START=f"{RESERVED_START:#010x}",
                  SOURCE_DATE_EPOCH=args.source_date_epoch, ITB=itb_path,
                  INITRAMFS=output / "initramfs.cpio.gz", LAYOUT_FILE=output / "itb-layout.txt")
    (output / "itb-layout.env").write_text("".join(f"{key}={shlex.quote(str(value))}\n" for key, value in values.items()))
    (output / "itb-layout.txt").write_text(
        f"G7715V5 FIT layout ({layout})\n\n"
        f"kernel    {kernel_load:#010x} - {image_end:#010x}  (Image memory {image_size} bytes)\n"
        f"fdt       {fdt_load:#010x} - {fdt_end:#010x}  ({len(dtb)} bytes)\n"
        f"ramdisk   {ramdisk_load:#010x} - {ramdisk_end:#010x}  (raw {len(archive)}, gzip {len(initramfs)} bytes)\n"
        f"FIT       {fit_load:#010x} - {fit_end:#010x}  ({len(itb)} bytes)\n"
        f"reserved  {RESERVED_START:#010x} onward\n\n"
        "U-Boot temporary environment before bootm:\n"
        "setenv bootargs\n"
        "setenv fdt_high 0x90000000\n"
        "setenv initrd_high 0x90000000\n\n"
        f"U-Boot TFTP: tftpboot {fit_load:#010x} {itb_path.name}\n"
        f"U-Boot boot: bootm {fit_load:#010x}\n"
        f"U-Boot loady fallback: loady {fit_load:#010x} then bootm {fit_load:#010x}\n")
    checksums = []
    for path in sorted(output.iterdir()):
        if path.is_file():
            checksums.append(f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}\n")
    (output / "SHA256SUMS").write_text("".join(checksums))
    print(f"build_fit: wrote {itb_path} ({len(itb)} bytes, {layout} layout)")
    print(f"build_fit: addresses in {output / 'itb-layout.txt'}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kernel-build-dir", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True, help="new directory for all build artifacts")
    parser.add_argument("--firmware-overlay", type=Path, required=True, help="contents of /lib/firmware")
    parser.add_argument("--kernel-load", type=lambda value: int(value, 0), default=KERNEL_LOAD,
                        help="kernel load/entry address (default: 0x80200000)")
    parser.add_argument("--busybox", type=Path, help="static ARM64 BusyBox, defaults to Docker /bin/busybox")
    parser.add_argument("--extra-binary", type=Path, action="append", default=[], metavar="PATH",
                        help="install a static ARM64 executable as /bin/basename (repeatable)")
    parser.add_argument("--docker-image", default=os.environ.get("DOCKER_IMAGE", "g7715-kbuild:ubuntu24"))
    parser.add_argument("--source-date-epoch", type=int, default=int(os.environ.get("SOURCE_DATE_EPOCH", "0")))
    args = parser.parse_args()
    if not 0 <= args.source_date_epoch <= 0xFFFFFFFF:
        parser.error("SOURCE_DATE_EPOCH must fit in an unsigned 32-bit timestamp")
    try:
        build(args)
    except (OSError, ValueError, KeyError, struct.error, subprocess.CalledProcessError) as error:
        print(f"build_fit: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
