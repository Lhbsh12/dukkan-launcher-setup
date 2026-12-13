use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use futures_util::StreamExt;
use reqwest::Client;
use ring::signature::{ED25519, UnparsedPublicKey};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use crate::activation::atomic_write_bytes;

pub const DEFAULT_WHISKEY_REPO: &str = "Lhbsh12/dukkan-whiskey";
pub const WHISKEY_ASSET_NAME: &str = "dukkan-whiskey-win64.zip";
pub const CHECKSUMS_NAME: &str = "SHA256SUMS.txt";
pub const CHECKSUMS_SIG_NAME: &str = "SHA256SUMS.txt.sig";
pub const SETUP_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const WHISKEY_RELEASE_PUBLIC_KEY: &[u8; 32] = include_bytes!("../keys/whiskey-release.pub");

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WhiskeyConfig {
    pub language: String,
    pub game_path: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallProgress {
    pub stage: String,
    pub bytes_downloaded: u64,
    pub total_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WhiskeyInstallResult {
    pub version: String,
    pub install_dir: String,
    pub launcher_exe: String,
    pub zip_sha256: String,
    pub verified_ed25519: bool,
    pub shortcuts_created: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientUpdateStatus {
    pub current_version: String,
    pub min_required_version: String,
    pub update_required: bool,
}

#[derive(Debug, Deserialize)]
struct GitHubReleaseApi {
    tag_name: String,
    #[serde(default)]
    assets: Vec<GitHubAssetApi>,
}

#[derive(Debug, Deserialize)]
struct GitHubAssetApi {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
}

pub fn default_whiskey_install_dir() -> PathBuf {
    let base = env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(env::temp_dir);
    base.join("DukkanGames").join("Whiskey")
}

pub fn default_whiskey_config_path() -> PathBuf {
    if let Some(override_path) = env::var_os("DUKKAN_WHISKEY_CONFIG").filter(|v| !v.is_empty()) {
        return PathBuf::from(override_path);
    }
    default_whiskey_install_dir().join("config.json")
}

pub fn default_game_data_dir() -> PathBuf {
    let base = env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(env::temp_dir);
    base.join("DukkanGames").join("GameData")
}

pub fn normalize_whiskey_language(raw: &str) -> String {
    if raw.trim().to_ascii_lowercase().starts_with("ar") {
        "ar".to_owned()
    } else {
        "en".to_owned()
    }
}

pub fn save_whiskey_config(
    config_path: &Path,
    language: Option<&str>,
    game_path: Option<&str>,
) -> Result<WhiskeyConfig> {
    let mut current = match fs::read(config_path) {
        Ok(bytes) => serde_json::from_slice::<WhiskeyConfig>(&bytes).unwrap_or(WhiskeyConfig {
            language: "en".to_owned(),
            game_path: String::new(),
        }),
        Err(_) => WhiskeyConfig {
            language: "en".to_owned(),
            game_path: String::new(),
        },
    };
    if let Some(lang) = language {
        current.language = normalize_whiskey_language(lang);
    } else {
        current.language = normalize_whiskey_language(&current.language);
    }
    if let Some(path) = game_path {
        current.game_path = path.trim().to_owned();
    }
    let mut encoded = serde_json::to_vec_pretty(&current)?;
    encoded.push(b'\n');
    atomic_write_bytes(config_path, &encoded)?;
    Ok(current)
}

pub fn parse_ed25519_signature(sig_bytes: &[u8]) -> Result<[u8; 64]> {
    if sig_bytes.len() == 64 {
        let mut raw = [0u8; 64];
        raw.copy_from_slice(sig_bytes);
        return Ok(raw);
    }
    let as_text = std::str::from_utf8(sig_bytes)
        .map_err(|_| anyhow!("Ed25519 signature file must be 64 raw bytes or 128 hex characters"))?
        .trim();
    let decoded = hex::decode(as_text).context("Decoding hex Ed25519 signature")?;
    ensure!(
        decoded.len() == 64,
        "Decoded Ed25519 signature length must be 64 bytes, got {}",
        decoded.len()
    );
    let mut out = [0u8; 64];
    out.copy_from_slice(&decoded);
    Ok(out)
}

pub fn verify_checksums_ed25519(
    checksums_bytes: &[u8],
    sig_bytes: &[u8],
    public_key: &[u8; 32],
) -> Result<()> {
    let sig = parse_ed25519_signature(sig_bytes)?;
    let verifier = UnparsedPublicKey::new(&ED25519, public_key);
    verifier
        .verify(checksums_bytes, &sig)
        .map_err(|_| anyhow!("SHA256SUMS.txt Ed25519 signature verification failed"))?;
    Ok(())
}

pub fn extract_checksum_for_asset(checksums_text: &str, filename: &str) -> Result<String> {
    for line in checksums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next() else {
            continue;
        };
        let target = parts.next().unwrap_or("").trim_start_matches('*');
        let base = Path::new(target)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(target);
        if hash.len() == 64
            && hash.bytes().all(|b| b.is_ascii_hexdigit())
            && (target.eq_ignore_ascii_case(filename) || base.eq_ignore_ascii_case(filename))
        {
            return Ok(hash.to_ascii_lowercase());
        }
    }
    bail!("Checksum entry for {filename} not found in SHA256SUMS.txt")
}

pub fn check_min_client_version(current: &str, min_required: &str) -> Result<ClientUpdateStatus> {
    let clean_cur = current.trim().trim_start_matches(['v', 'V']);
    let clean_req = min_required.trim().trim_start_matches(['v', 'V']);
    let cur_ver = Version::parse(clean_cur)
        .with_context(|| format!("Invalid current setup version: {current}"))?;
    let req_ver = Version::parse(clean_req)
        .with_context(|| format!("Invalid manifest minClientVersion: {min_required}"))?;
    Ok(ClientUpdateStatus {
        current_version: cur_ver.to_string(),
        min_required_version: req_ver.to_string(),
        update_required: cur_ver < req_ver,
    })
}

async fn download_resumable_file<F>(
    client: &Client,
    url: &str,
    part_path: &Path,
    expected_total: Option<u64>,
    stage: &str,
    mut on_progress: F,
) -> Result<()>
where
    F: FnMut(InstallProgress),
{
    if let Some(parent) = part_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let existing = fs::metadata(part_path).map(|m| m.len()).unwrap_or(0);
    if let Some(total) = expected_total {
        if existing == total && total > 0 {
            on_progress(InstallProgress {
                stage: stage.to_owned(),
                bytes_downloaded: existing,
                total_bytes: total,
            });
            return Ok(());
        }
    }

    let mut req = client.get(url).timeout(Duration::from_secs(60));
    if existing > 0 {
        req = req.header("Range", format!("bytes={existing}-"));
    }
    let resp = req
        .send()
        .await
        .with_context(|| format!("Downloading {url}"))?;
    let status = resp.status();

    let (mut file, mut written, known_total) = if status.as_u16() == 206 {
        let mut f = OpenOptions::new().create(true).append(true).open(part_path)?;
        f.seek(SeekFrom::End(0))?;
        let remaining = resp.content_length().unwrap_or(0);
        let total = expected_total.unwrap_or_else(|| existing.saturating_add(remaining));
        (f, existing, total)
    } else if status.is_success() {
        let f = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(part_path)?;
        let total = resp.content_length().or(expected_total).unwrap_or(0);
        (f, 0u64, total)
    } else if status.as_u16() == 416 && expected_total.is_some_and(|t| existing == t) {
        on_progress(InstallProgress {
            stage: stage.to_owned(),
            bytes_downloaded: existing,
            total_bytes: existing,
        });
        return Ok(());
    } else {
        bail!("HTTP {} while downloading {}", status.as_u16(), url);
    };

    let mut stream = resp.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.context("Reading installer stream chunk")?;
        file.write_all(&chunk)?;
        written = written.saturating_add(chunk.len() as u64);
        on_progress(InstallProgress {
            stage: stage.to_owned(),
            bytes_downloaded: written,
            total_bytes: known_total.max(written),
        });
    }
    file.flush()?;
    Ok(())
}

pub fn sha256_file_hex(path: &Path) -> Result<String> {
    let mut file = File::open(path).with_context(|| format!("Opening {}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn safe_extract_zip(zip_path: &Path, dest_dir: &Path) -> Result<Vec<PathBuf>> {
    fs::create_dir_all(dest_dir)?;
    let file = File::open(zip_path)?;
    let mut archive = ZipArchive::new(file).context("Opening ZIP archive")?;
    let mut extracted = Vec::with_capacity(archive.len());

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        let enclosed = entry
            .enclosed_name()
            .ok_or_else(|| anyhow!("ZIP archive contains unsafe traversal path: {}", entry.name()))?;
        let out_path = dest_dir.join(&enclosed);
        if entry.is_dir() {
            fs::create_dir_all(&out_path)?;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)?;
        }
        // Preserve existing user config.json if re-installing/updating over existing Whiskey directory
        if enclosed == Path::new("config.json") && out_path.exists() {
            continue;
        }
        let mut out_file = File::create(&out_path)?;
        std::io::copy(&mut entry, &mut out_file)?;
        extracted.push(out_path);
    }
    Ok(extracted)
}

fn find_launcher_executable(install_dir: &Path, extracted: &[PathBuf]) -> PathBuf {
    for candidate in ["whiskey-launcher.exe", "larp-launcher.exe", "DukkanWhiskey.exe"] {
        let direct = install_dir.join(candidate);
        if direct.is_file() {
            return direct;
        }
        if let Some(found) = extracted
            .iter()
            .find(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.eq_ignore_ascii_case(candidate)))
        {
            return found.clone();
        }
    }
    if let Some(any_exe) = extracted
        .iter()
        .find(|p| p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("exe")))
    {
        return any_exe.clone();
    }
    install_dir.join("larp-launcher.exe")
}

#[cfg(windows)]
pub fn create_windows_shortcuts(launcher_exe: &Path) -> Result<Vec<String>> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let user_profile = env::var("USERPROFILE").unwrap_or_default();
    let app_data = env::var("APPDATA").unwrap_or_default();
    let mut shortcut_paths = Vec::new();
    if !user_profile.is_empty() {
        shortcut_paths.push(
            PathBuf::from(user_profile)
                .join("Desktop")
                .join("Dukkan Whiskey.lnk"),
        );
    }
    if !app_data.is_empty() {
        shortcut_paths.push(
            PathBuf::from(app_data)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs")
                .join("Dukkan Games")
                .join("Dukkan Whiskey.lnk"),
        );
    }

    let target_str = launcher_exe.to_string_lossy().into_owned();
    let work_dir = launcher_exe
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut created = Vec::new();

    for lnk in shortcut_paths {
        if let Some(parent) = lnk.parent() {
            fs::create_dir_all(parent)?;
        }
        let status = Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                "$w = New-Object -ComObject WScript.Shell; $s = $w.CreateShortcut($env:DKN_LNK_PATH); $s.TargetPath = $env:DKN_TARGET; $s.WorkingDirectory = $env:DKN_WORKDIR; $s.IconLocation = ($env:DKN_TARGET + ',0'); $s.Save()",
            ])
            .env("DKN_LNK_PATH", &lnk)
            .env("DKN_TARGET", &target_str)
            .env("DKN_WORKDIR", &work_dir)
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .context("Creating Windows shortcut")?;
        if status.success() && lnk.exists() {
            created.push(lnk.to_string_lossy().into_owned());
        }
    }
    Ok(created)
}

#[cfg(not(windows))]
pub fn create_windows_shortcuts(_launcher_exe: &Path) -> Result<Vec<String>> {
    Ok(Vec::new())
}

pub async fn install_verified_whiskey<F>(
    client: &Client,
    github_api_base: &str,
    repo: &str,
    install_dir: &Path,
    config_path: &Path,
    language: &str,
    game_path: Option<&str>,
    public_key: &[u8; 32],
    create_shortcuts_flag: bool,
    mut on_progress: F,
) -> Result<WhiskeyInstallResult>
where
    F: FnMut(InstallProgress),
{
    let clean_repo = repo.trim();
    ensure!(
        !clean_repo.is_empty() && clean_repo.contains('/'),
        "Invalid GitHub repository slug: {clean_repo}"
    );
    let url = format!(
        "{}/repos/{}/releases/latest",
        github_api_base.trim_end_matches('/'),
        clean_repo
    );

    on_progress(InstallProgress {
        stage: "fetching_release".to_owned(),
        bytes_downloaded: 0,
        total_bytes: 0,
    });

    let release: GitHubReleaseApi = client
        .get(&url)
        .header("User-Agent", format!("DukkanSetup/{SETUP_VERSION}"))
        .header("Accept", "application/vnd.github+json")
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .with_context(|| format!("Fetching release metadata from {url}"))?
        .error_for_status()
        .context("GitHub release API returned error")?
        .json()
        .await
        .context("Parsing GitHub release JSON")?;

    let zip_asset = release
        .assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case(WHISKEY_ASSET_NAME))
        .ok_or_else(|| anyhow!("Release {} missing {WHISKEY_ASSET_NAME}", release.tag_name))?;
    let sums_asset = release
        .assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case(CHECKSUMS_NAME))
        .ok_or_else(|| anyhow!("Release {} missing {CHECKSUMS_NAME}", release.tag_name))?;
    let sig_asset = release
        .assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case(CHECKSUMS_SIG_NAME))
        .ok_or_else(|| anyhow!("Release {} missing {CHECKSUMS_SIG_NAME}", release.tag_name))?;

    on_progress(InstallProgress {
        stage: "verifying_signature".to_owned(),
        bytes_downloaded: 0,
        total_bytes: 0,
    });

    let sums_bytes = client
        .get(&sums_asset.browser_download_url)
        .timeout(Duration::from_secs(15))
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
    let sig_bytes = client
        .get(&sig_asset.browser_download_url)
        .timeout(Duration::from_secs(15))
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;

    verify_checksums_ed25519(&sums_bytes, &sig_bytes, public_key)?;
    let sums_text = std::str::from_utf8(&sums_bytes).context("SHA256SUMS.txt is not valid UTF-8")?;
    let expected_zip_sha = extract_checksum_for_asset(sums_text, WHISKEY_ASSET_NAME)?;

    fs::create_dir_all(install_dir)?;
    let part_zip = install_dir.join(".tmp-dukkan-whiskey-win64.zip.part");
    download_resumable_file(
        client,
        &zip_asset.browser_download_url,
        &part_zip,
        if zip_asset.size > 0 { Some(zip_asset.size) } else { None },
        "downloading_whiskey",
        &mut on_progress,
    )
    .await?;

    on_progress(InstallProgress {
        stage: "verifying_archive".to_owned(),
        bytes_downloaded: zip_asset.size,
        total_bytes: zip_asset.size,
    });

    let actual_zip_sha = sha256_file_hex(&part_zip)?;
    if actual_zip_sha != expected_zip_sha {
        let quarantine_dir = install_dir.join(".quarantine");
        let _ = fs::create_dir_all(&quarantine_dir);
        let _ = fs::rename(&part_zip, quarantine_dir.join("bad-whiskey-win64.zip.part"));
        bail!(
            "Downloaded ZIP SHA-256 mismatch (expected {expected_zip_sha}, got {actual_zip_sha}); quarantined corrupt package"
        );
    }

    on_progress(InstallProgress {
        stage: "extracting".to_owned(),
        bytes_downloaded: zip_asset.size,
        total_bytes: zip_asset.size,
    });

    let extracted = safe_extract_zip(&part_zip, install_dir)?;
    let _ = fs::remove_file(&part_zip);

    let launcher_exe = find_launcher_executable(install_dir, &extracted);
    save_whiskey_config(config_path, Some(language), game_path)?;

    let shortcuts_created = if create_shortcuts_flag {
        create_windows_shortcuts(&launcher_exe).unwrap_or_default()
    } else {
        Vec::new()
    };

    on_progress(InstallProgress {
        stage: "done".to_owned(),
        bytes_downloaded: zip_asset.size,
        total_bytes: zip_asset.size,
    });

    Ok(WhiskeyInstallResult {
        version: release.tag_name,
        install_dir: install_dir.to_string_lossy().into_owned(),
        launcher_exe: launcher_exe.to_string_lossy().into_owned(),
        zip_sha256: actual_zip_sha,
        verified_ed25519: true,
        shortcuts_created,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    #[test]
    fn checksum_parser_and_config_roundtrip() {
        let sums = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  dukkan-whiskey-win64.zip\n";
        let found = extract_checksum_for_asset(sums, WHISKEY_ASSET_NAME).unwrap();
        assert_eq!(found, "a".repeat(64));

        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("Whiskey").join("config.json");
        let saved = save_whiskey_config(&cfg_path, Some("ar-JO"), Some(r"D:\Games\Dukkan")).unwrap();
        assert_eq!(saved.language, "ar");
        assert_eq!(saved.game_path, r"D:\Games\Dukkan");

        // Updating only language preserves gamePath
        let saved2 = save_whiskey_config(&cfg_path, Some("en"), None).unwrap();
        assert_eq!(saved2.language, "en");
        assert_eq!(saved2.game_path, r"D:\Games\Dukkan");
    }

    #[test]
    fn min_client_version_semver_gate_works() {
        assert!(!check_min_client_version("1.0.0", "1.0.0").unwrap().update_required);
        assert!(check_min_client_version("1.0.0", "1.1.0").unwrap().update_required);
        assert!(!check_min_client_version("1.2.0", "1.1.9").unwrap().update_required);
    }

    #[test]
    fn safe_extract_zip_rejects_zip_slip_traversal() {
        let dir = tempfile::tempdir().unwrap();
        let zip_path = dir.path().join("evil.zip");
        {
            let file = File::create(&zip_path).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            writer
                .start_file("../escape.txt", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"evil").unwrap();
            writer.finish().unwrap();
        }
        let dest = dir.path().join("out");
        let res = safe_extract_zip(&zip_path, &dest);
        assert!(res.is_err());
        assert!(!dir.path().join("escape.txt").exists());
    }
}
