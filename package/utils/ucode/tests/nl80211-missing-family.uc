#!/usr/bin/env ucode
/* SPDX-License-Identifier: ISC */
/*
 * Run with the target ucode and its fs and nl80211 modules on Linux
 * without cfg80211. A registered family or unavailable netlink skips it.
 */
'use strict';

import * as nl from 'nl80211';
import { readfile } from 'fs';

function request(command, data) {
	const reply = nl.request(command, nl.const.NLM_F_DUMP, data);
	const err = nl.error();

	if (reply !== null || err != 'Object not found') {
		warn('SKIP: requires generic netlink without the nl80211 family\n');
		exit(77);
	}
}

function batch(n) {
	for (let i = 0; i < n; i++) {
		request(nl.const.NL80211_CMD_GET_INTERFACE, {});
		request(nl.const.NL80211_CMD_GET_WIPHY, { split_wiphy_dump: true });
	}
	gc();
}

function anon_kib() {
	const m = match(readfile('/proc/self/status') || '', /RssAnon:[ \t]+([0-9]+)/);
	assert(m, 'missing RssAnon in /proc/self/status');
	return +m[1];
}

/* Warm up the VM and allocator. The leak costs about 8 MiB per 1024 pairs. */
batch(128);
const before = anon_kib();
batch(1024);
const delta = anon_kib() - before;
printf('RssAnon change after 2048 failed requests: %d KiB\n', delta);
assert(delta < 2048, 'nl80211 missing-family path leaked memory');
