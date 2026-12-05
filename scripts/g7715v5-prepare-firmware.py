#!/usr/bin/env python3
"""Prepare the G7715V5 private firmware overlay for a RAM image.

Read the firmware source directory as the contents of /lib/firmware. Validate
all inputs against the pinned hashes before installing files. Existing identical
files are accepted, and different files require --force. Board and calibration
data belong to this device. Keep the generated overlay local.
"""

# Copyright (C) 2026 Enceka <enceka@yeah.net>
# SPDX-License-Identifier: GPL-2.0-only

import argparse
import hashlib
import os
from pathlib import Path
import re
import struct
import sys
import tempfile


REPOSITORY = Path(__file__).resolve().parents[1]
HARDWARE = Path("ath12k/QCN9274/hw2.0")
BOARD_KEY = b"bus=pci,qmi-chip-id=0,qmi-board-id=255"
BOARD_MAGIC = b"QCA-ATH12K-BOARD\0"
CALIBRATION = "cal-pci-0000:01:00.0.bin"

# Firmware commit 66a9a75560fcb9fa1db6615e7ea3922ce0dbefea and this device's
# runtime BDF/calibration. wireless-regdb release 2026.09.03 supplies cfg80211.
INPUTS = {
    "board.bin": (122880, "908fe74b47ef8eb11cf32ca67cc0095ae3796f102122bcb23a5a062d2dd0fa48"),
    CALIBRATION: (122880, "271d5c0f9c0c7105dc95d0cac23efe5768246a3c6e03d96fe326beae0469beb9"),
    "firmware-2.bin": (16035896, "5115c1c1e91278f0c50dcf2bbdacf9ba666cd5e99d225005c4d462d234deebfc"),
    "regdb.bin": (25656, "3b064e269c22861ca80b2c2052df28b0d414344ba810b47b302eecbfb0310eb9"),
    "regulatory.db": (6348, "7e236caecd939c8ec98be4870bf30422f28ffef2565a38aaaa2d9ddabd0c2641"),
    "regulatory.db.p7s": (1085, "50332f0db09b8bcc719235ec4985c27377f2cc2f42abb7b5dcf951866c5a888a"),
    "mcode_qca9224_v2.bin": (103456, "3103d6c9a36fa082c0060a27ea57d8350a09cb39a232e5c6c779a4c9a39be1f2"),
}


def firmware_name(dts):
    text = re.sub(r"/\*.*?\*/|//[^\n]*", "", dts.read_text(), flags=re.DOTALL)
    names = re.findall(r'\bfirmware-name\s*=\s*"([^"\n]+)"\s*;', text)
    if len(names) != 1 or not re.fullmatch(r"[A-Za-z0-9_-]+", names[0]):
        raise ValueError(f"{dts}: expected one firmware-name directory component")
    return names[0]


def checked_input(path):
    data = path.read_bytes()
    size, digest = INPUTS[path.name]
    if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"{path}: size or SHA-256 does not match the pinned source")
    return data


def information_element(identifier, data):
    return struct.pack("<II", identifier, len(data)) + data + b"\0" * (-len(data) % 4)


def board_container(board, regdb):
    # Linux 7.3 ath12k hw.h defines BOARD=0, REGDB=1, NAME=0 and DATA=1.
    magic = BOARD_MAGIC + b"\0" * (-len(BOARD_MAGIC) % 4)
    board_entry = information_element(0, BOARD_KEY) + information_element(1, board)
    regdb_entry = information_element(0, BOARD_KEY) + information_element(1, regdb)
    return magic + information_element(0, board_entry) + information_element(1, regdb_entry)


def prepare(args):
    name = firmware_name(args.dts)
    source = args.source_dir.resolve()
    child = source / HARDWARE / name
    # Read and validate every source before inspecting or modifying the overlay.
    board = checked_input(source / HARDWARE / "board.bin")
    calibration = checked_input(child / CALIBRATION)
    firmware = checked_input(child / "firmware-2.bin")
    regdb = checked_input(child / "regdb.bin")
    regulatory = checked_input(source / "regulatory.db")
    signature = checked_input(source / "regulatory.db.p7s")
    ppu = checked_input(source / "zte/zx279133/mcode_qca9224_v2.bin")
    payloads = {
        HARDWARE / "board-2.bin": board_container(board, regdb),
        HARDWARE / name / "firmware-2.bin": firmware,
        HARDWARE / name / CALIBRATION: calibration,
        HARDWARE / name / "regdb.bin": regdb,
        Path("regulatory.db"): regulatory,
        Path("regulatory.db.p7s"): signature,
        Path("zte/zx279133/mcode_qca9224_v2.bin"): ppu,
    }
    output = args.output_dir.absolute()
    originals = {}
    updates = {}
    for relative, data in payloads.items():
        destination = output / "lib/firmware" / relative
        for parent in (destination, *destination.parents):
            if parent.is_symlink():
                raise ValueError(f"overlay path is a symlink: {parent}")
            if parent == output:
                break
        if destination.exists():
            if not destination.is_file():
                raise ValueError(f"overlay destination is not a file: {destination}")
            original = destination.read_bytes()
            if original == data:
                continue
            if not args.force:
                raise ValueError(f"conflicting overlay file: {destination}; use --force to replace")
            originals[destination] = original
        else:
            originals[destination] = None
        updates[destination] = data

    # Stage all bytes before installation. Roll back installed files if an I/O
    # error interrupts the operation. Repeated imports of identical data are idle.
    installed = []
    with tempfile.TemporaryDirectory(prefix="g7715-firmware-") as temporary:
        staging = Path(temporary)
        for index, (destination, data) in enumerate(updates.items()):
            (staging / str(index)).write_bytes(data)
        try:
            for index, destination in enumerate(updates):
                destination.parent.mkdir(parents=True, exist_ok=True)
                staged = staging / str(index)
                # Keep the final rename on the destination filesystem.
                with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as stream:
                    local = Path(stream.name)
                    stream.write(staged.read_bytes())
                try:
                    local.chmod(0o644)
                    if originals[destination] is None:
                        os.link(local, destination)
                    else:
                        os.replace(local, destination)
                    installed.append(destination)
                finally:
                    local.unlink(missing_ok=True)
        except OSError:
            for destination in reversed(installed):
                original = originals[destination]
                if original is None:
                    destination.unlink()
                else:
                    with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as stream:
                        restored = Path(stream.name)
                        stream.write(original)
                    restored.chmod(0o644)
                    os.replace(restored, destination)
            raise

    print(f"Firmware directory from DTS: {name}")
    print(f"Board and REGDB key: {BOARD_KEY.decode()}")
    for relative, data in payloads.items():
        print(f"{len(data):9d}  {hashlib.sha256(data).hexdigest()}  {output / 'lib/firmware' / relative}")
    print(f"Prepared {len(payloads)} verified files, updated {len(updates)}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-dir", type=Path, required=True,
                        help="source contents of /lib/firmware")
    parser.add_argument("--output-dir", type=Path, default=REPOSITORY / "files",
                        help="OpenWrt files overlay directory (defaults to ZWRT/files)")
    parser.add_argument("--dts", type=Path,
                        default=REPOSITORY / "target/linux/zte/files/arch/arm64/boot/dts/zte/zx279133-g7715v5.dts",
                        help="G7715V5 DTS supplying the firmware-name directory")
    parser.add_argument("--force", action="store_true", help="replace conflicting regular files")
    args = parser.parse_args()
    try:
        prepare(args)
    except (OSError, ValueError) as error:
        print(f"prepare-firmware: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
