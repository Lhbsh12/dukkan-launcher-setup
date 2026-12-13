pub mod activation;
pub mod fingerprint;
pub mod gamedownloader;
pub mod installer;
pub mod preflight;
pub mod telemetry;

use std::{
    path::PathBuf,
    sync::{Arc, atomic::AtomicBool},
};

use reqwest::Client;
use serde::Serialize;

use crate::{
    activation::{DEFAULT_API_BASE, default_activation_cache_path, load_cached_activation},
    fingerprint::collect_fingerprint,
    gamedownloader::{
        MANIFEST_PUBLIC_KEY, OfflineBundleInfo, VerifyRepairReport, detect_offline_bundle,
    },
    installer::{
        DEFAULT_WHISKEY_REPO, SETUP_VERSION, default_game_data_dir, default_whiskey_config_path,
        default_whiskey_install_dir, normalize_whiskey_language,
    },
};

pub struct DownloaderRuntimeState {
    pub cancel_flag: Arc<AtomicBool>,
    pub client: Client,
}

impl Default for DownloaderRuntimeState {
    fn default() -> Self {
        Self {
            cancel_flag: Arc::new(AtomicBool::new(false)),
            client: Client::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitialWizardState {
    pub detected_locale: String,
    pub setup_version: String,
    pub default_api_base: String,
    pub default_whiskey_repo: String,
    pub default_whiskey_dir: String,
    pub default_game_data_dir: String,
    pub default_manifest_url: String,
    pub has_cached_activation: bool,
    pub cached_code_prefix: Option<String>,
    pub cached_activated_at: Option<String>,
    pub cached_release_repo: Option<String>,
    pub offline_bundle: OfflineBundleInfo,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestPreview {
    pub game_id: String,
    pub data_version: String,
    pub total_bytes: u64,
    pub min_client_version: String,
    pub update_required: bool,
    pub file_count: usize,
    pub critical_count: usize,
    pub optional_count: usize,
    pub roots_hash: String,
    pub mirror_hosts: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExistingFolderResult {
    pub ok: bool,
    pub path: String,
    pub verified: Option<VerifyRepairReport>,
    pub message_en: String,
    pub message_ar: String,
}

#[cfg(windows)]
pub fn detect_windows_locale() -> String {
    use windows::{
        Win32::Foundation::ERROR_SUCCESS,
        Win32::System::Registry::{HKEY, HKEY_CURRENT_USER, KEY_READ, REG_VALUE_TYPE, RegCloseKey, RegOpenKeyExW, RegQueryValueExW},
        core::w,
    };

    unsafe {
        let mut hkey = HKEY::default();
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            w!("Control Panel\\International"),
            Some(0),
            KEY_READ,
            &mut hkey,
        ) == ERROR_SUCCESS
        {
            let mut buf = vec![0u8; 128];
            let mut size = buf.len() as u32;
            let mut rtype = REG_VALUE_TYPE::default();
            if RegQueryValueExW(
                hkey,
                w!("LocaleName"),
                None,
                Some(&mut rtype),
                Some(buf.as_mut_ptr()),
                Some(&mut size),
            ) == ERROR_SUCCESS
            {
                let _ = RegCloseKey(hkey);
                let units: Vec<u16> = buf[..size as usize]
                    .chunks_exact(2)
                    .map(|c| u16::from_le_bytes([c[0], c[1]]))
                    .collect();
                let name = String::from_utf16_lossy(&units)
                    .trim_end_matches('\0')
                    .to_ascii_lowercase();
                if name.starts_with("ar") {
                    return "ar".to_owned();
                }
                if !name.is_empty() {
                    return "en".to_owned();
                }
            } else {
                let _ = RegCloseKey(hkey);
            }
        }
    }
    "en".to_owned()
}

#[cfg(not(windows))]
pub fn detect_windows_locale() -> String {
    "en".to_owned()
}

pub fn exe_directory() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn build_initial_wizard_state() -> InitialWizardState {
    let config_path = default_whiskey_config_path();
    let mut detected_locale = detect_windows_locale();
    if let Ok(bytes) = std::fs::read(&config_path) {
        if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&bytes) {
            if let Some(lang) = val.get("language").and_then(|v| v.as_str()) {
                detected_locale = normalize_whiskey_language(lang);
            }
        }
    }

    let cached = collect_fingerprint()
        .ok()
        .and_then(|fp| load_cached_activation(&default_activation_cache_path(), &fp.machine_hash));

    let offline_bundle = detect_offline_bundle(&exe_directory(), MANIFEST_PUBLIC_KEY);

    InitialWizardState {
        detected_locale,
        setup_version: SETUP_VERSION.to_owned(),
        default_api_base: DEFAULT_API_BASE.to_owned(),
        default_whiskey_repo: DEFAULT_WHISKEY_REPO.to_owned(),
        default_whiskey_dir: default_whiskey_install_dir().to_string_lossy().into_owned(),
        default_game_data_dir: default_game_data_dir().to_string_lossy().into_owned(),
        // Section 8 Owner Fill-In: update default hosted manifest URL if using a custom R2/CDN hostname.
        default_manifest_url: "https://cdn.dukkangames.com/data/data-manifest.json".to_owned(),
        has_cached_activation: cached.is_some(),
        cached_code_prefix: cached.as_ref().map(|c| c.code_prefix.clone()),
        cached_activated_at: cached.as_ref().map(|c| c.activated_at.clone()),
        cached_release_repo: cached.as_ref().map(|c| c.release.repo.clone()),
        offline_bundle,
    }
}
