#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{path::PathBuf, sync::atomic::Ordering, time::Duration};

use dukkan_setup::{
    DownloaderRuntimeState, ExistingFolderResult, InitialWizardState, ManifestPreview,
    activation::{
        ActivationResult, DEFAULT_API_BASE, activate_code_with_api, default_activation_cache_path,
    },
    build_initial_wizard_state,
    fingerprint::collect_fingerprint,
    gamedownloader::{
        DownloadMode, DownloadOutcome, DownloaderConfig, MANIFEST_PUBLIC_KEY, VerifyRepairReport,
        download_game_data, estimate_committed_bytes, export_file_checklist,
        fetch_verified_manifest, fetch_verified_manifest_with_timeout,
        import_offline_bundle_with_progress, verify_and_repair,
    },
    installer::{
        DEFAULT_PORT_REPO, PORT_RELEASE_PUBLIC_KEY, PortInstallResult, SETUP_VERSION,
        check_min_client_version, default_port_config_path, default_port_install_dir,
        detect_installed_port, install_verified_port, save_port_config,
    },
    preflight::{
        OsSystemProvider, PreflightReport, collect_os_gpu_summary, is_fat32_or_fat,
        run_preflight_checks,
    },
};
use tauri::{AppHandle, Emitter, State};

#[tauri::command]
fn get_initial_state() -> InitialWizardState {
    build_initial_wizard_state()
}

#[tauri::command]
fn read_clipboard_text() -> Option<String> {
    dukkan_setup::read_windows_clipboard_text()
}

#[tauri::command]
async fn activate_code(
    state: State<'_, DownloaderRuntimeState>,
    code: String,
    api_base: Option<String>,
) -> Result<ActivationResult, String> {
    let fp = collect_fingerprint().map_err(|e| e.to_string())?;
    let (os_summary, gpu_summary) = collect_os_gpu_summary();
    let base = api_base
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_API_BASE.to_owned());
    Ok(activate_code_with_api(
        &state.client,
        &base,
        &default_activation_cache_path(),
        &code,
        &fp.machine_hash,
        SETUP_VERSION,
        &os_summary,
        &gpu_summary,
    )
    .await)
}

#[tauri::command]
async fn fetch_manifest_info(
    state: State<'_, DownloaderRuntimeState>,
    manifest_url: String,
) -> Result<ManifestPreview, String> {
    let manifest = fetch_verified_manifest(&state.client, manifest_url.trim(), MANIFEST_PUBLIC_KEY)
        .await
        .map_err(|e| e.to_string())?;
    let ver_status = check_min_client_version(SETUP_VERSION, &manifest.min_client_version)
        .map_err(|e| e.to_string())?;
    let critical_count = manifest.files.iter().filter(|f| f.critical).count();
    let optional_count = manifest.files.len().saturating_sub(critical_count);
    let mut hosts: Vec<String> = manifest
        .files
        .iter()
        .flat_map(|f| f.mirrors.iter().map(|m| m.url.clone()))
        .collect();
    hosts.sort();
    hosts.dedup();
    Ok(ManifestPreview {
        game_id: manifest.game_id,
        data_version: manifest.data_version,
        total_bytes: manifest.total_bytes,
        min_client_version: manifest.min_client_version,
        update_required: ver_status.update_required,
        file_count: manifest.files.len(),
        critical_count,
        optional_count,
        roots_hash: manifest.roots_hash,
        mirror_hosts: hosts.into_iter().take(6).collect(),
    })
}

#[tauri::command]
async fn run_preflight(
    state: State<'_, DownloaderRuntimeState>,
    target_dir: String,
    manifest_url: Option<String>,
    fallback_total_bytes: Option<u64>,
) -> Result<PreflightReport, String> {
    let target = PathBuf::from(target_dir.trim());
    let mut total_bytes = fallback_total_bytes.unwrap_or(0);
    let mut already_bytes = 0u64;
    let mut probe_urls = Vec::new();

    if let Some(url) = manifest_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(manifest) =
            fetch_verified_manifest_with_timeout(&state.client, url, MANIFEST_PUBLIC_KEY, Duration::from_secs(4)).await
        {
            total_bytes = manifest.total_bytes;
            already_bytes = estimate_committed_bytes(&manifest, &target);
            for f in &manifest.files {
                for m in &f.mirrors {
                    if !probe_urls.contains(&m.url) {
                        probe_urls.push(m.url.clone());
                    }
                }
            }
            probe_urls.truncate(4);
        }
    }

    Ok(run_preflight_checks(
        &state.client,
        &target,
        total_bytes,
        already_bytes,
        &probe_urls,
        &OsSystemProvider,
        &OsSystemProvider,
    )
    .await)
}

#[tauri::command]
async fn install_port(
    app: AppHandle,
    state: State<'_, DownloaderRuntimeState>,
    repo: Option<String>,
    install_dir: String,
    language: String,
    game_path: Option<String>,
    create_shortcuts: bool,
) -> Result<PortInstallResult, String> {
    let repo_name = repo
        .filter(|s| !s.trim().is_empty())
        .map(|r| {
            if r.eq_ignore_ascii_case("Lhbsh12/dukkan-whiskey") {
                DEFAULT_PORT_REPO.to_owned()
            } else {
                r
            }
        })
        .unwrap_or_else(|| DEFAULT_PORT_REPO.to_owned());
    let install_path = PathBuf::from(install_dir.trim());
    let cfg_path = default_port_config_path();
    let app_clone = app.clone();
    install_verified_port(
        &state.client,
        "https://api.github.com",
        &repo_name,
        &install_path,
        &cfg_path,
        &language,
        game_path.as_deref(),
        PORT_RELEASE_PUBLIC_KEY,
        create_shortcuts,
        move |evt| {
            let _ = app_clone.emit("port-install-progress", evt);
        },
    )
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn start_game_download(
    app: AppHandle,
    state: State<'_, DownloaderRuntimeState>,
    manifest_url: String,
    target_dir: String,
    mode: String,
    api_base: Option<String>,
) -> Result<DownloadOutcome, String> {
    state.cancel_flag.store(false, Ordering::SeqCst);
    let manifest = fetch_verified_manifest(&state.client, manifest_url.trim(), MANIFEST_PUBLIC_KEY)
        .await
        .map_err(|e| e.to_string())?;
    let dl_mode = if mode.eq_ignore_ascii_case("critical") || mode.eq_ignore_ascii_case("criticalOnly") {
        DownloadMode::CriticalOnly
    } else {
        DownloadMode::Full
    };
    let mut cfg = DownloaderConfig::default();
    if let Some(base) = api_base.filter(|s| !s.trim().is_empty()) {
        cfg.api_base = Some(base);
    }
    let app_clone = app.clone();
    let outcome = download_game_data(
        &state.client,
        &manifest,
        MANIFEST_PUBLIC_KEY,
        &PathBuf::from(target_dir.trim()),
        dl_mode,
        &cfg,
        Some(&state.cancel_flag),
        move |evt| {
            let _ = app_clone.emit("game-download-progress", evt);
        },
    )
    .await
    .map_err(|e| e.to_string())?;

    if matches!(outcome.status.as_str(), "completed" | "selective_completed") {
        let _ = save_port_config(&default_port_config_path(), None, Some(target_dir.trim()));
    }
    Ok(outcome)
}

#[tauri::command]
fn cancel_game_download(state: State<'_, DownloaderRuntimeState>) {
    state.cancel_flag.store(true, Ordering::SeqCst);
}

#[tauri::command]
async fn verify_or_repair_data(
    app: AppHandle,
    state: State<'_, DownloaderRuntimeState>,
    manifest_url: String,
    target_dir: String,
    refetch_missing: bool,
    api_base: Option<String>,
) -> Result<VerifyRepairReport, String> {
    state.cancel_flag.store(false, Ordering::SeqCst);
    let manifest = fetch_verified_manifest(&state.client, manifest_url.trim(), MANIFEST_PUBLIC_KEY)
        .await
        .map_err(|e| e.to_string())?;
    let mut cfg = DownloaderConfig::default();
    if let Some(base) = api_base.filter(|s| !s.trim().is_empty()) {
        cfg.api_base = Some(base);
    }
    let app_clone = app.clone();
    let report = verify_and_repair(
        &state.client,
        &manifest,
        MANIFEST_PUBLIC_KEY,
        &PathBuf::from(target_dir.trim()),
        &cfg,
        refetch_missing,
        Some(&state.cancel_flag),
        move |evt| {
            let _ = app_clone.emit("game-download-progress", evt);
        },
    )
    .await
    .map_err(|e| e.to_string())?;
    if report.ok {
        let _ = save_port_config(&default_port_config_path(), None, Some(target_dir.trim()));
    }
    Ok(report)
}

#[tauri::command]
async fn verify_existing_folder(
    app: AppHandle,
    state: State<'_, DownloaderRuntimeState>,
    target_dir: String,
    manifest_url: Option<String>,
) -> Result<ExistingFolderResult, String> {
    state.cancel_flag.store(false, Ordering::SeqCst);
    let path = PathBuf::from(target_dir.trim());
    if !path.is_dir() {
        return Ok(ExistingFolderResult {
            ok: false,
            path: target_dir,
            verified: None,
            message_en: "That folder does not exist. Click 'Browse' and pick the folder with your game files.".to_owned(),
            message_ar: "المجلد غير موجود. اضغط «اختيار» وحدد المجلد الذي يحتوي على ملفات اللعبة.".to_owned(),
        });
    }
    let has_any_entry = std::fs::read_dir(&path)
        .ok()
        .and_then(|mut it| it.next())
        .is_some();
    if !has_any_entry {
        return Ok(ExistingFolderResult {
            ok: false,
            path: target_dir,
            verified: None,
            message_en: "This folder is empty! Please pick the folder that already has your game files inside it.".to_owned(),
            message_ar: "هذا المجلد فارغ! يرجى اختيار المجلد الذي يحتوي بالفعل على ملفات اللعبة.".to_owned(),
        });
    }
    if let Ok(fs_name) =
        <OsSystemProvider as dukkan_setup::preflight::FilesystemChecker>::filesystem_name(
            &OsSystemProvider,
            &path,
        )
    {
        if is_fat32_or_fat(&fs_name) {
            return Ok(ExistingFolderResult {
                ok: false,
                path: target_dir,
                verified: None,
                message_en: "This folder is on a FAT32 drive (4 GB file limit). Move your game folder to a normal NTFS drive (like C: or D:).".to_owned(),
                message_ar: "هذا المجلد على قرص FAT32 ولا يدعم الملفات الكبيرة. انقل المجلد إلى قرص NTFS عادي (مثل C أو D).".to_owned(),
            });
        }
    }

    if let Some(url) = manifest_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(manifest) =
            fetch_verified_manifest_with_timeout(&state.client, url, MANIFEST_PUBLIC_KEY, Duration::from_secs(4)).await
        {
            let app_clone = app.clone();
            if let Ok(rep) = verify_and_repair(
                &state.client,
                &manifest,
                MANIFEST_PUBLIC_KEY,
                &path,
                &DownloaderConfig::default(),
                false,
                Some(&state.cancel_flag),
                move |evt| {
                    let _ = app_clone.emit("game-download-progress", evt);
                },
            )
            .await
            {
                if rep.ok {
                    let _ = save_port_config(&default_port_config_path(), None, Some(target_dir.trim()));
                    return Ok(ExistingFolderResult {
                        ok: true,
                        path: target_dir,
                        message_en: rep.message_en.clone(),
                        message_ar: rep.message_ar.clone(),
                        verified: Some(rep),
                    });
                }
                return Ok(ExistingFolderResult {
                    ok: false,
                    path: target_dir,
                    message_en: format!(
                        "This folder is missing {} expected game file(s) ({} matched). Pick the exact game folder, or use 'Verify / Repair Files' to download what's missing.",
                        rep.missing_unrepaired, rep.verified_ok
                    ),
                    message_ar: format!(
                        "هذا المجلد ينقصه {} ملفات من اللعبة ({} مطابقة). اختر مجلد اللعبة الصحيح، أو استخدم «فحص وإصلاح الملفات» لتحميل الملفات الناقصة.",
                        rep.missing_unrepaired, rep.verified_ok
                    ),
                    verified: Some(rep),
                });
            }
        }
    }

    // Offline fallback when manifest server is unreachable: save non-empty NTFS folder cleanly.
    let _ = save_port_config(&default_port_config_path(), None, Some(target_dir.trim()));
    Ok(ExistingFolderResult {
        ok: true,
        path: target_dir,
        verified: None,
        message_en: "Game folder saved! You're ready to continue and launch Dukkan Port."
            .to_owned(),
        message_ar: "تم حفظ مجلد اللعبة بنجاح! يمكنك المتابعة وتشغيل دكّان بورت الآن.".to_owned(),
    })
}

#[tauri::command]
async fn export_checklist(
    state: State<'_, DownloaderRuntimeState>,
    manifest_url: String,
    dest_path: String,
) -> Result<String, String> {
    let manifest = fetch_verified_manifest(&state.client, manifest_url.trim(), MANIFEST_PUBLIC_KEY)
        .await
        .map_err(|e| e.to_string())?;
    export_file_checklist(&manifest, &PathBuf::from(dest_path.trim())).map_err(|e| e.to_string())?;
    Ok(dest_path)
}

#[tauri::command]
async fn import_offline_package(
    app: AppHandle,
    state: State<'_, DownloaderRuntimeState>,
    bundle_dir: String,
    target_dir: String,
) -> Result<VerifyRepairReport, String> {
    state.cancel_flag.store(false, Ordering::SeqCst);
    let cancel = std::sync::Arc::clone(&state.cancel_flag);
    let bdir = PathBuf::from(bundle_dir.trim());
    let tdir = PathBuf::from(target_dir.trim());
    let target_trim = target_dir.trim().to_owned();
    let app_clone = app.clone();

    let rep = tokio::task::spawn_blocking(move || {
        import_offline_bundle_with_progress(
            &bdir,
            &tdir,
            MANIFEST_PUBLIC_KEY,
            &DownloaderConfig::default(),
            Some(&cancel),
            move |evt| {
                let _ = app_clone.emit("game-download-progress", evt);
            },
        )
    })
    .await
    .map_err(|e| format!("Offline import worker failed: {e}"))?
    .map_err(|e| e.to_string())?;

    if rep.ok {
        let _ = save_port_config(&default_port_config_path(), None, Some(&target_trim));
    }
    Ok(rep)
}

#[tauri::command]
fn check_port_installed(install_dir: Option<String>) -> bool {
    let dir = install_dir
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_port_install_dir);
    detect_installed_port(&dir).is_some()
}

#[tauri::command]
fn finalize_port_config(
    language: String,
    game_path: String,
    launch_now: bool,
    port_dir: Option<String>,
) -> Result<(), String> {
    let gpath = if game_path.trim().is_empty() {
        None
    } else {
        Some(game_path.trim())
    };
    save_port_config(&default_port_config_path(), Some(&language), gpath)
        .map_err(|e| e.to_string())?;

    if launch_now {
        let dir = port_dir
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(default_port_install_dir);
        let Some(candidate) = detect_installed_port(&dir) else {
            return Err(if language.eq_ignore_ascii_case("ar") {
                "لم يتم العثور على مشغّل دكّان بورت في مجلد التثبيت. ارجع للخطوة 4 واضغط «تثبيت دكّان بورت» أولاً.".to_owned()
            } else {
                "Dukkan Port launcher was not found in the install folder. Go back to Step 4 and click Install Dukkan Port first.".to_owned()
            });
        };
        std::process::Command::new(&candidate)
            .current_dir(&dir)
            .spawn()
            .map_err(|e| format!("Failed launching {}: {e}", candidate.display()))?;
    }
    Ok(())
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| "Invalid URL".to_owned())?;
    if parsed.scheme() != "https" {
        return Err("Only HTTPS external URLs are permitted".to_owned());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", parsed.as_str()])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(DownloaderRuntimeState::default())
        .invoke_handler(tauri::generate_handler![
            get_initial_state,
            read_clipboard_text,
            activate_code,
            fetch_manifest_info,
            run_preflight,
            install_port,
            check_port_installed,
            start_game_download,
            cancel_game_download,
            verify_or_repair_data,
            verify_existing_folder,
            export_checklist,
            import_offline_package,
            finalize_port_config,
            open_external_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Dukkan Games Setup");
}
