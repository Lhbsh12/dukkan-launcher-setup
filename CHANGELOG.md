# Changelog

## 2.4.0

- Added `v0.8.0` Dukkan Engine support.
- Isolated `cache-v06` alongside existing cache paths during extraction and updates.
- Pruned stale `shader-replace/` directories cleanly before extracting updated ZIP archives so obsolete shader overrides are removed while protected user files remain untouched.
- Added pre-extract `save-backups` mirroring for automatic save-file vault protection under `%LOCALAPPDATA%\DukkanGames\Port`.
- Updated Step 5 EN/AR copy (`portReadyDesc`) to explain the Stage 1 -> Stage 2 shader/pipeline preparation flow and save-file vault protection.
