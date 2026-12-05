# G7715V5 stock WOE stress harness

Run these macOS tests only with G7715V5 on `en6` and its 5 GHz station on
`en0`. The C endpoints bind their sockets to those interfaces. The routed
test network uses Wi-Fi `192.168.1.0/24` and lan1 `192.168.9.0/24`.

Set `G7715_TEST_DIR` to a test directory containing an executable `ssh-rtest`
wrapper for the RAM-booted router, a private `wifi-test-key` file for the
test SSID `G7715V5-ZWRT-5G`, and the compiled UDP sender:

```sh
export G7715_TEST_DIR=/tmp/g7715-build/zwrt/full
clang -O2 -Wall -Wextra -Werror -pthread scripts/g7715v5/stock-udp.c \
  -o "$G7715_TEST_DIR/stock-udp"
python3 scripts/g7715v5/stock-bench.py v84-final all
python3 scripts/g7715v5/stock-s4.py v84-final
python3 scripts/g7715v5/stock-recovery.py v84-final
python3 scripts/g7715v5/stock-ser.py v84-final
```

`stock-bench.py` records 4-second idle, 15-second TCP P1/P4 in both
directions and simultaneous P1 bidirectional TCP, then 8-second 1200-byte
UDP at 6k/30k/50k/80k pps. CPU samples use seconds 2–13 for TCP and 2–6
for UDP. Interrupt deltas and rates cover the complete snapshot interval.
The `.during` snapshot records current hardware flow masks. JSON results
and before/during/after snapshots go into `$G7715_TEST_DIR/<label>-live/`.

`stock-s4.py` sends small and fragmented ICMP/UDP, runs router-local TCP,
and arms the one-shot raw REO diagnostic on images with patch 167. Ordinary
fragmented traffic need not produce raw type 0x62. Check `idm_wifi`,
`rx_raw`, `rx_stock`, release0/1/2, the RX refill state and dmesg together.
At idle, release0 hardware may retain an unpublished tail below 32 entries;
watch for a growing deficit across cycles rather than resetting counters.

`stock-recovery.py` runs three cycles of explicit TX stop/start, Wi-Fi
down/up including DFS CAC, and hostapd station deauthentication under
120-second UDP traffic. It checks automatic TX recovery and measures fresh
TCP flows after each cycle. Label `v82` enables the historical manual TX
restart workaround; other labels require automatic recovery.

`stock-ser.py` deliberately asserts the Wi-Fi firmware under UDP traffic.
Have the G7715V5 serial console ready for RAM reboot. It records the
recovery or fault without clearing ownership counters or retained mappings.

These scripts do not flash storage. Restore the Mac's DHCP, automatic IPv6
and any temporary test routes after testing. Keep the SSH identity and
Wi-Fi credential outside the repository.
