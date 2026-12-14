# Clean Windows 11 VM E2E Checklist (Phase 5)

Automated full-stack loopback verification (`node tools/e2e/run-e2e.mjs`) exercises the real Dukkan Website Cloudflare handlers (`activate.js`, `launcher-codes-admin.js`, `telemetry.js`), SQLite D1 migrations, Manifest v2 generator, `dukkan_setup` Rust engine, and the compiled `dukkangames-port` binary locally.

Because the development workstation does not have a local VM hypervisor (`Hyper-V`, `Windows Sandbox`, `VirtualBox`, or `VMware`) installed, run this manual confirmation checklist once inside a clean **Windows 11 x64 VM** snapshot before tagging a public release.

---

## Pre-Conditions

1. Revert VM to a clean Windows 11 x64 snapshot (no Rust/Node/Visual Studio dev tools, clean `%LocalAppData%\DukkanGames`).
2. Copy the release `DukkanGamesLauncher.exe` from GitHub Releases or `src-tauri/target/release/DukkanGamesLauncher.exe`.
3. Mint a test batch of 1-PC codes in `https://dukkangames.com/orders` -> **Launcher Codes**.

---

## Manual Verification Steps

1. **SmartScreen + Language Switch (Screen 1)**
   - Verify SHA-256 matches `https://dukkangames.com/launcher-guide.html`.
   - Click **More info → Run anyway** (or **معلومات إضافية ← التشغيل على أي حال**) if Authenticode is not yet enabled.
   - Switch between **العربية (RTL)** and **English (LTR)**; confirm immediate layout mirror and clean Arabic typography.
2. **PC Check & SSD Drive Selection + FAT32 / HDD Block (Screen 2)**
   - Confirm an internal NTFS SSD is marked **Recommended SSD** and mechanical HDDs show **HDD · SSD Required** and are blocked from proceeding.
   - Create and mount a small FAT32 VHDX in elevated PowerShell on the VM:
     ```powershell
     New-VHD -Path C:\fat32-test.vhdx -SizeBytes 100MB -Dynamic | Mount-VHD -Passthru | Initialize-Disk -PartitionStyle MBR -PassThru | New-Partition -AssignDriveLetter -UseMaximumSize | Format-Volume -FileSystem FAT32 -Confirm:$false
     ```
   - Point Screen 2's target folder to that FAT32 drive (and to an HDD if attached) -> confirm red blocking banner prevents proceeding until switched back to an eligible NTFS SSD.
3. **1-PC Activation & Same-PC Retry (Screen 3)**
   - Enter a minted `DKN-…` code on VM #1 -> confirm green activation status and advance to Step 4.
   - Close and relaunch `DukkanGamesLauncher.exe` -> verify cached activation fast-continue, and re-submitting the same code succeeds cleanly (`retry: true`).
4. **Dual-PC 409 Block & Supervisor Reset**
   - Clone or launch VM #2 (distinct `MachineGuid`/SMBIOS UUID) with the same code -> confirm **409 bound-to-other-PC** bilingual error and **WhatsApp Support** button containing only the 8-char `DKN-XXXX` prefix.
   - In `dukkangames.com/orders`, click **Reset PC** -> re-try on VM #2 -> confirm activation succeeds.
5. **Verified DukkanGames Port Install & Bilingual Boot (Step 5)**
   - Run Step 5 -> confirm `DukkanGamesPort.exe` + `DukkanGamesEngine.exe` + `launcher-config.json` extract cleanly to `<Drive>\GTA 6\DukkanGames Port`, `%LocalAppData%\DukkanGames\Port\config.json` saves `gamePath` (`<Drive>\GTA 6\Game Files`), and `DukkanGames Port.lnk` Desktop / Start Menu shortcuts work.
6. **Hardened Data Download, Resume & Mirror Failover (Step 4)**
   - Start download from hosted `data-manifest.json`, terminate `DukkanGamesLauncher.exe` via Task Manager mid-download, relaunch and click **Resume** -> verify `.part` + `download-state.json` continue cleanly without resetting to 0%.
   - Simulate primary mirror outage on the VM via Windows Firewall:
     ```powershell
     New-NetFirewallRule -DisplayName "Dukkan-E2E-Block-Primary" -Direction Outbound -RemoteAddress "<PRIMARY_CDN_IP>" -Action Block
     ```
   - Observe automatic circuit-breaker failover to fallback mirror completing cleanly (`Remove-NetFirewallRule -DisplayName "Dukkan-E2E-Block-Primary"` afterwards).
   - Corrupt 1 byte in one downloaded file with PowerShell/HxD -> click **Repair Files** -> verify bad copy moves to `.quarantine/` and clean copy refetches.
