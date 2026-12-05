# SPDX-License-Identifier: GPL-2.0-only
FROM ubuntu:24.04

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        bc bison build-essential flex libelf-dev libncurses-dev libssl-dev patch \
        busybox-static cpio device-tree-compiler gzip lz4 u-boot-tools xz-utils zstd \
        file git kmod python3 rsync \
        ca-certificates curl gawk gettext libpython3-dev python3-setuptools \
        swig unzip wget xsltproc zlib1g-dev clang llvm \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /work
