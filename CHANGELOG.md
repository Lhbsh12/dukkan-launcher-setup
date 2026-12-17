# Changelog

## 2.4.1

- Fix CDN `HTTP 401` downloads when `Setup\activation.json` holds an older pre-Ed25519 receipt while `Port\activation-receipt.json` is already Ed25519-signed (automatically heals and upgrades the Setup receipt cache, or prompts on Step 3 for a one-time refresh if neither file holds an Ed25519 signature).
- Abort Step 4 download and Repair Files immediately on `HTTP 401` without flooding empty `.part` files, tripping mirror cooldowns, or reporting a false `100%` progress bar when files fail.

## 2.4.0

- Added `v0.8.0` Dukkan Engine support.
- Isolated `cache-v06` alongside existing cache paths during extraction and updates.
- Pruned stale `shader-replace/` directories cleanly before extracting updated ZIP archives so obsolete shader overrides are removed while protected user files remain untouched.
- Added pre-extract `save-backups` mirroring for automatic save-file vault protection under `%LOCALAPPDATA%\DukkanGames\Port`.
- Updated Step 5 EN/AR copy (`portReadyDesc`) to explain the Stage 1 -> Stage 2 shader/pipeline preparation flow and save-file vault protection.
