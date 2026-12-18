# Changelog

## 2.4.3

- Stabilize R2 edge download throughput and prevent endless slow-chunk reconnect loops: align chunk size to Cloudflare Edge 16 MiB cache blocks (`16 MiB` chunks), tune parallel HTTP/1.1 connections to `8` streams with a `128 KiB/s` slow-chunk floor, and add per-host slow-fallback mode (`180s` cooldown after 2 slow events, `max_slow_swaps = 1`) so genuinely slow or throttled connections finish smoothly without repeatedly aborting active transfers.

## 2.4.2

- Eliminate Step 4 download speed instability and mutex freezes: decouple disk writes from the shared transfer mutex, remove synchronous `FlushFileBuffers` (`sync_all`) calls from per-chunk checkpoints (async background compact journal flushes), and maintain `O(1)` incremental progress counters across files.
- Add slow-stream detection and automatic reconnect swapping for sluggish R2 chunk streams while falling back cleanly on genuinely constrained internet connections, increase parallel HTTP/1.1 connections to `12`, and smooth the UI speedometer with a 5-second rolling sample window across files.

## 2.4.1

- Fix CDN `HTTP 401` downloads when `Setup\activation.json` holds an older pre-Ed25519 receipt while `Port\activation-receipt.json` is already Ed25519-signed (automatically heals and upgrades the Setup receipt cache, or prompts on Step 3 for a one-time refresh if neither file holds an Ed25519 signature).
- Abort Step 4 download and Repair Files immediately on `HTTP 401` without flooding empty `.part` files, tripping mirror cooldowns, or reporting a false `100%` progress bar when files fail.

## 2.4.0

- Added `v0.8.0` Dukkan Engine support.
- Isolated `cache-v06` alongside existing cache paths during extraction and updates.
- Pruned stale `shader-replace/` directories cleanly before extracting updated ZIP archives so obsolete shader overrides are removed while protected user files remain untouched.
- Added pre-extract `save-backups` mirroring for automatic save-file vault protection under `%LOCALAPPDATA%\DukkanGames\Port`.
- Updated Step 5 EN/AR copy (`portReadyDesc`) to explain the Stage 1 -> Stage 2 shader/pipeline preparation flow and save-file vault protection.
