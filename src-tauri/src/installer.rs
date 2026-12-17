use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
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

pub const DEFAULT_PORT_REPO: &str = "Lhbsh12/dukkangames-port";
pub const DEFAULT_SETUP_REPO: &str = "Lhbsh12/dukkangames-launcher";
pub const PORT_ASSET_NAME: &str = "dukkangames-port-win64.zip";
pub const SETUP_ASSET_NAME: &str = "DukkanGamesLauncher.exe";
pub const CHECKSUMS_NAME: &str = "SHA256SUMS.txt";
pub const CHECKSUMS_SIG_NAME: &str = "SHA256SUMS.txt.sig";
pub const MAX_CHECKSUMS_BYTES: usize = 1024 * 1024; // 1 MB
pub const MAX_SIGNATURE_BYTES: usize = 64 * 1024; // 64 KB
pub const MAX_SETUP_EXE_BYTES: u64 = 128 * 1024 * 1024; // 128 MB
pub const SETUP_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const SETUP_LATEST_DOWNLOAD_URL: &str =
    "https://github.com/Lhbsh12/dukkangames-launcher/releases/latest/download/DukkanGamesLauncher.exe";
pub const PORT_RELEASE_PUBLIC_KEY: &[u8; 32] = include_bytes!("../keys/dukkan-port-release.pub");

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PortConfig {
    pub language: String,
    pub game_path: String,
    pub audio_muted: bool,
}

impl Default for PortConfig {
    fn default() -> Self {
        Self {
            language: "en".to_owned(),
            game_path: String::new(),
            audio_muted: false,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupSelfUpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub release_url: String,
    pub download_url: Option<String>,
    pub expected_sha256: Option<String>,
    pub verified_signature: bool,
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
pub struct PortInstallResult {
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

pub fn default_port_install_dir() -> PathBuf {
    let base = env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(env::temp_dir);
    base.join("DukkanGames").join("Port")
}

pub fn default_port_config_path() -> PathBuf {
    if let Some(override_path) = env::var_os("DUKKAN_PORT_CONFIG")
        .filter(|v| !v.is_empty())
    {
        return PathBuf::from(override_path);
    }
    default_port_install_dir().join("config.json")
}

pub fn default_game_data_dir() -> PathBuf {
    let base = env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(env::temp_dir);
    base.join("DukkanGames").join("GameData")
}

pub fn normalize_port_language(raw: &str) -> String {
    if raw.trim().to_ascii_lowercase().starts_with("ar") {
        "ar".to_owned()
    } else {
        "en".to_owned()
    }
}

pub fn detect_installed_port(install_dir: &Path) -> Option<PathBuf> {
    for candidate in ["DukkanGamesPort.exe", "larp-launcher.exe", "DukkanPort.exe"] {
        let p = install_dir.join(candidate);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

pub fn load_saved_port_config_primary(primary: &Path) -> Option<PortConfig> {
    let mut cfg = fs::read(primary)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<PortConfig>(&bytes).ok())?;
    cfg.language = normalize_port_language(&cfg.language);
    cfg.game_path = cfg.game_path.trim().to_owned();
    Some(cfg)
}

pub fn save_port_config_full(
    config_path: &Path,
    language: Option<&str>,
    game_path: Option<&str>,
    audio_muted: Option<bool>,
) -> Result<PortConfig> {
    let mut current = match fs::read(config_path) {
        Ok(bytes) => serde_json::from_slice::<PortConfig>(&bytes).unwrap_or_default(),
        Err(_) => PortConfig::default(),
    };
    if let Some(lang) = language {
        current.language = normalize_port_language(lang);
    } else {
        current.language = normalize_port_language(&current.language);
    }
    if let Some(path) = game_path {
        current.game_path = path.trim().to_owned();
    }
    if let Some(muted) = audio_muted {
        current.audio_muted = muted;
    }
    let mut encoded = serde_json::to_vec_pretty(&current)?;
    encoded.push(b'\n');
    atomic_write_bytes(config_path, &encoded)?;
    Ok(current)
}

pub fn save_port_config(
    config_path: &Path,
    language: Option<&str>,
    game_path: Option<&str>,
) -> Result<PortConfig> {
    save_port_config_full(config_path, language, game_path, None)
}

fn has_saved_game_data(data_dir: &Path) -> bool {
    if data_dir.as_os_str().is_empty() {
        return false;
    }
    let saves = data_dir.join("7952987A").join("saves");
    if !saves.is_dir() {
        return false;
    }
    let mut stack = vec![saves];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_file() {
                return true;
            }
            if ft.is_dir() {
                stack.push(entry.path());
            }
        }
    }
    false
}

fn collect_zip_entries_recursive(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let ft = entry.file_type()?;
        if ft.is_dir() {
            collect_zip_entries_recursive(root, &path, out)?;
        } else if ft.is_file() {
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            out.push((format!("saves/{rel}"), path));
        }
    }
    Ok(())
}

fn write_saves_zip(saves_dir: &Path, dest_zip: &Path) -> Result<usize> {
    let mut files = Vec::new();
    collect_zip_entries_recursive(saves_dir, saves_dir, &mut files)?;
    if files.is_empty() {
        return Ok(0);
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let parent = dest_zip
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    {
        let mut writer = zip::ZipWriter::new(&mut tmp);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (name, src_path) in &files {
            writer.start_file(name, opts)?;
            let mut src = File::open(src_path)?;
            std::io::copy(&mut src, &mut writer)?;
        }
        writer.finish()?;
    }
    tmp.as_file().sync_all()?;
    tmp.persist(dest_zip)
        .map_err(|e| e.error)
        .with_context(|| format!("Saving pre-setup save backup {}", dest_zip.display()))?;
    Ok(files.len())
}

fn retain_recent_setup_save_backups(dir: &Path, keep: usize) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut backups: Vec<(u128, String, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if !(name.starts_with("pre-setup-update-") && name.ends_with(".zip")) {
                return None;
            }
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_nanos());
            Some((mtime, name, e.path()))
        })
        .collect();
    if backups.len() <= keep {
        return;
    }
    backups.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    for (_, _, old) in backups.into_iter().skip(keep) {
        let _ = fs::remove_file(old);
    }
}

pub fn backup_saves_before_setup_extract_with_mirror(
    candidate_data_dirs: &[PathBuf],
    mirror_root: Option<&Path>,
) -> Result<Vec<PathBuf>> {
    let mut seen: Vec<PathBuf> = Vec::new();
    let mut created: Vec<PathBuf> = Vec::new();
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    for raw in candidate_data_dirs {
        if raw.as_os_str().is_empty() || !has_saved_game_data(raw) {
            continue;
        }
        let canon = fs::canonicalize(raw).unwrap_or_else(|_| raw.clone());
        if seen.iter().any(|existing| existing == &canon) {
            continue;
        }
        seen.push(canon);

        let saves_dir = raw.join("7952987A").join("saves");
        let local_backup_dir = raw.join("7952987A").join("save-backups");
        let mut local_zip = local_backup_dir.join(format!("pre-setup-update-{stamp}.zip"));
        if local_zip.exists() {
            for n in 1u32..10_000 {
                let c = local_backup_dir.join(format!("pre-setup-update-{stamp}-{n}.zip"));
                if !c.exists() {
                    local_zip = c;
                    break;
                }
            }
        }
        if write_saves_zip(&saves_dir, &local_zip)? == 0 {
            continue;
        }
        retain_recent_setup_save_backups(&local_backup_dir, 5);
        created.push(local_zip.clone());

        if let Some(mirror_dir) = mirror_root {
            let mirror_canon = fs::canonicalize(mirror_dir).ok();
            let local_canon = fs::canonicalize(&local_backup_dir).ok();
            if mirror_canon.is_none() || mirror_canon != local_canon {
                fs::create_dir_all(mirror_dir)?;
                let mut mirror_zip = mirror_dir.join(format!("pre-setup-update-{stamp}.zip"));
                if mirror_zip.exists() {
                    for n in 1u32..10_000 {
                        let c = mirror_dir.join(format!("pre-setup-update-{stamp}-{n}.zip"));
                        if !c.exists() {
                            mirror_zip = c;
                            break;
                        }
                    }
                }
                let mut tmp = tempfile::NamedTempFile::new_in(mirror_dir)?;
                let mut src = File::open(&local_zip)?;
                std::io::copy(&mut src, &mut tmp)?;
                tmp.as_file().sync_all()?;
                tmp.persist(&mirror_zip)
                    .map_err(|e| e.error)
                    .with_context(|| format!("Writing setup mirror save backup {}", mirror_zip.display()))?;
                retain_recent_setup_save_backups(mirror_dir, 5);
                created.push(mirror_zip);
            }
        }
    }
    Ok(created)
}

fn read_configured_data_dir(install_dir: &Path) -> Option<PathBuf> {
    let raw = fs::read(install_dir.join("launcher-config.json")).ok()?;
    let stripped = raw.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&raw);
    let parsed: serde_json::Value = serde_json::from_slice(stripped).ok()?;
    let data_dir = parsed.get("paths")?.get("dataDir")?.as_str()?.trim();
    (!data_dir.is_empty()).then(|| PathBuf::from(data_dir))
}

pub fn write_port_portable_launcher_config(install_dir: &Path, game_path: Option<&str>) -> Result<()> {
    let Some(gpath) = game_path.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    let cfg_file = install_dir.join("launcher-config.json");
    let mut root: serde_json::Value = match fs::read(&cfg_file) {
        Ok(bytes) => {
            let trimmed = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
            match serde_json::from_slice(trimmed) {
                Ok(val) => val,
                Err(_) => {
                    let ts = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map_or(0, |d| d.as_millis());
                    let _ = fs::copy(&cfg_file, install_dir.join(format!("launcher-config.corrupt-{ts}.json")));
                    serde_json::json!({})
                }
            }
        }
        Err(_) => serde_json::json!({}),
    };
    let Some(obj) = root.as_object_mut() else {
        return Ok(());
    };
    let engine_exe = install_dir.join("DukkanGamesEngine.exe");
    let portable_data = install_dir.join("data");
    let game_data = Path::new(gpath).join("data");
    let chosen_data = if has_saved_game_data(&portable_data) || !has_saved_game_data(&game_data) {
        portable_data
    } else {
        game_data
    };
    let cache_dir = install_dir.join("cache-v06");
    let paths_val = obj
        .entry("paths")
        .or_insert_with(|| serde_json::json!({}));
    if let Some(paths_obj) = paths_val.as_object_mut() {
        paths_obj.insert("gameDir".to_owned(), serde_json::Value::String(gpath.to_owned()));
        if engine_exe.is_file() {
            paths_obj.insert(
                "larpExe".to_owned(),
                serde_json::Value::String(engine_exe.to_string_lossy().into_owned()),
            );
        }
        let needs_data_dir = paths_obj
            .get("dataDir")
            .and_then(|v| v.as_str())
            .is_none_or(|s| s.trim().is_empty());
        if needs_data_dir {
            paths_obj.insert(
                "dataDir".to_owned(),
                serde_json::Value::String(chosen_data.to_string_lossy().into_owned()),
            );
        }
        let needs_cache_dir = paths_obj
            .get("cacheDir")
            .and_then(|v| v.as_str())
            .is_none_or(|s| s.trim().is_empty());
        if needs_cache_dir {
            paths_obj.insert(
                "cacheDir".to_owned(),
                serde_json::Value::String(cache_dir.to_string_lossy().into_owned()),
            );
        }
    }
    obj.entry("simpleMode").or_insert(serde_json::Value::Bool(true));
    let mut encoded = serde_json::to_vec_pretty(&root)?;
    encoded.push(b'\n');
    atomic_write_bytes(&cfg_file, &encoded)?;
    Ok(())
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

pub fn verify_checksums_header(checksums_text: &str, repo: &str, tag: &str) -> Result<()> {
    let first_line = checksums_text
        .lines()
        .next()
        .unwrap_or("")
        .trim_end_matches('\r');
    let header_ok = first_line
        .strip_prefix("# DukkanGames Port ")
        .or_else(|| first_line.strip_prefix("# DukkanGames Launcher "))
        .or_else(|| first_line.strip_prefix("# Dukkan Port "))
        .and_then(|rest| rest.rsplit_once(' '))
        .is_some_and(|(hdr_repo, hdr_tag)| hdr_repo.eq_ignore_ascii_case(repo) && hdr_tag == tag);
    ensure!(
        header_ok,
        "Release repository or tag does not match signed SHA256SUMS.txt header"
    );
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

/// Checks whether a Port release tag (such as `v0.2.2-dukkangames.1`) satisfies a minimum X.Y.Z version.
pub fn port_tag_meets_minimum(tag: &str, min_required: &str) -> Result<bool> {
    let base_ver = |raw: &str| -> Result<Version> {
        let stripped = raw
            .trim()
            .trim_start_matches(['v', 'V'])
            .split(['-', '+'])
            .next()
            .unwrap_or("");
        let parsed = Version::parse(stripped)
            .with_context(|| format!("Invalid port release version: {raw}"))?;
        Ok(Version::new(parsed.major, parsed.minor, parsed.patch))
    };
    Ok(base_ver(tag)? >= base_ver(min_required)?)
}

pub fn validate_asset_url(
    url_str: &str,
    repo: &str,
    tag: &str,
    asset_name: &str,
    allow_local_http: bool,
) -> Result<()> {
    let parsed = reqwest::Url::parse(url_str).with_context(|| format!("Invalid asset URL: {url_str}"))?;
    let host = parsed.host_str().unwrap_or("");
    let is_local = allow_local_http
        && parsed.scheme() == "http"
        && matches!(host, "127.0.0.1" | "localhost");
    if is_local {
        return Ok(());
    }
    ensure!(
        parsed.scheme() == "https",
        "Refusing insecure non-HTTPS release download URL: {url_str}"
    );
    ensure!(
        !repo.is_empty()
            && !tag.is_empty()
            && tag
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-+_".contains(&b)),
        "Invalid release repository or tag: {repo} {tag}"
    );
    let pinned_ok = url_str
        .strip_prefix("https://github.com/")
        .and_then(|path| path.strip_suffix(&format!("/releases/download/{tag}/{asset_name}")))
        .is_some_and(|owner_project| owner_project.eq_ignore_ascii_case(repo));
    ensure!(
        pinned_ok,
        "Refusing unpinned release asset URL for {asset_name}: {url_str}"
    );
    Ok(())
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
    let mut existing = fs::metadata(part_path).map(|m| m.len()).unwrap_or(0);
    if let Some(total) = expected_total {
        if existing == total && total > 0 {
            on_progress(InstallProgress {
                stage: stage.to_owned(),
                bytes_downloaded: existing,
                total_bytes: total,
            });
            return Ok(());
        }
        if existing > total {
            let _ = fs::remove_file(part_path);
            existing = 0;
        }
    }

    for attempt in 0..2 {
        let mut req = client
            .get(url)
            .header("User-Agent", format!("DukkanGamesLauncher/{SETUP_VERSION}"));
        if existing > 0 {
            req = req.header("Range", format!("bytes={existing}-"));
        }
        let resp = tokio::time::timeout(Duration::from_secs(30), req.send())
            .await
            .map_err(|_| anyhow!("Timed out connecting to {url}"))?
            .with_context(|| format!("Downloading {url}"))?;
        let status = resp.status();

        if status.as_u16() == 416 {
            let content_range_total = resp
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.rsplit('/').next())
                .and_then(|n| n.trim().parse::<u64>().ok());
            if expected_total.is_some_and(|t| existing == t)
                || content_range_total.is_some_and(|t| existing == t && t > 0)
            {
                on_progress(InstallProgress {
                    stage: stage.to_owned(),
                    bytes_downloaded: existing,
                    total_bytes: existing,
                });
                return Ok(());
            }
            if attempt == 0 {
                let _ = fs::remove_file(part_path);
                existing = 0;
                continue;
            }
            bail!("HTTP 416 while downloading {url}");
        }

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
        } else {
            bail!("HTTP {} while downloading {}", status.as_u16(), url);
        };

        let mut stream = resp.bytes_stream();
        while let Some(chunk_res) = tokio::time::timeout(Duration::from_secs(30), stream.next())
            .await
            .map_err(|_| anyhow!("Download stalled while receiving {url}"))?
        {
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
        return Ok(());
    }
    unreachable!()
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

/// User data, save, config, cache, mod, or runtime paths that extracting a Port package
/// must never overwrite, replace, or delete.
pub fn is_protected_user_path(rel: &Path) -> bool {
    let mut parts = rel.components();
    let Some(std::path::Component::Normal(first)) = parts.next() else {
        return true;
    };
    let top = first.to_string_lossy().to_ascii_lowercase();
    let is_single = parts.next().is_none();
    if matches!(
        top.as_str(),
        "data"
            | "saves"
            | "save-backups"
            | "7952987a"
            | "cache"
            | "cache-v06"
            | "pipelines"
            | "shaders"
            | "dstorage"
            | "dittosr"
            | "arabic_data"
            | "bug-reports"
            | "logs"
            | "mods"
            | "webview"
            | "dlss"
            | "dlss-int8"
            | "fsr"
            | "xess"
            | "mfg"
            | "streamline"
            | "d3d12"
    ) {
        return true;
    }
    is_single
        && matches!(
            top.as_str(),
            "config.json"
                | "launcher-config.json"
                | "activation-receipt.json"
                | "shader-prep-receipt.json"
                | "settings.ini"
                | "bindings.ini"
                | "options.ini"
                | "env.ini"
                | "controls.ini"
        )
}

pub fn safe_extract_zip(zip_path: &Path, dest_dir: &Path) -> Result<Vec<PathBuf>> {
    fs::create_dir_all(dest_dir)?;
    let stale_shader_replace = dest_dir.join("shader-replace");
    match fs::remove_dir_all(&stale_shader_replace) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(err).with_context(|| {
                format!(
                    "Removing stale shader-replace directory: {}",
                    stale_shader_replace.display()
                )
            });
        }
    }
    let file = File::open(zip_path)?;
    let mut archive = ZipArchive::new(file).context("Opening ZIP archive")?;
    let mut extracted = Vec::with_capacity(archive.len());

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        if entry.unix_mode().is_some_and(|mode| (mode & 0o170000) == 0o120000) {
            continue;
        }
        let enclosed = entry
            .enclosed_name()
            .ok_or_else(|| anyhow!("ZIP archive contains unsafe traversal path: {}", entry.name()))?;
        if enclosed
            .components()
            .any(|c| matches!(c, std::path::Component::Normal(p) if p.to_string_lossy().contains(':') || p.to_string_lossy().ends_with([' ', '.'])))
        {
            continue;
        }
        if is_protected_user_path(&enclosed) {
            continue;
        }
        let out_path = dest_dir.join(&enclosed);
        if entry.is_dir() {
            fs::create_dir_all(&out_path)?;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let parent_dir = out_path.parent().unwrap_or(dest_dir);
        let mut tmp = tempfile::Builder::new()
            .prefix(".tmp-extract-")
            .tempfile_in(parent_dir)
            .with_context(|| format!("Creating temp extract file for {}", out_path.display()))?;
        std::io::copy(&mut entry, &mut tmp)?;
        tmp.flush()?;
        match tmp.persist(&out_path) {
            Ok(_) => {}
            Err(persist_err) => {
                // On Windows, a running .exe cannot be overwritten directly, but it CAN be renamed to .old!
                let mut old_os = out_path.as_os_str().to_os_string();
                old_os.push(".old");
                let backup = PathBuf::from(old_os);
                let _ = fs::remove_file(&backup);
                let replaced = if out_path.exists() && fs::rename(&out_path, &backup).is_ok() {
                    persist_err.file.persist(&out_path).is_ok()
                } else {
                    false
                };
                if !replaced {
                    bail!(
                        "Could not update DukkanGames Port because its launcher files are currently open. Close DukkanGames Port first and try again."
                    );
                }
            }
        }
        extracted.push(out_path);
    }
    // Best-effort cleanup of stale .old backup binaries or legacy binaries from a prior update
    for legacy_name in ["whiskey.exe", "whiskey-launcher.exe"] {
        let legacy_path = dest_dir.join(legacy_name);
        if legacy_path.is_file() {
            let _ = fs::remove_file(legacy_path);
        }
    }
    if let Ok(entries) = fs::read_dir(dest_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("old")) {
                let _ = fs::remove_file(p);
            }
        }
    }
    Ok(extracted)
}

fn find_launcher_executable(install_dir: &Path, extracted: &[PathBuf]) -> PathBuf {
    for candidate in ["DukkanGamesPort.exe", "larp-launcher.exe", "DukkanPort.exe"] {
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
    install_dir.join("DukkanGamesPort.exe")
}

#[cfg(windows)]
pub fn create_windows_shortcuts(launcher_exe: &Path) -> Result<Vec<String>> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let target_str = launcher_exe.to_string_lossy().into_owned();
    let work_dir = launcher_exe
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();

    // Use Windows Shell SpecialFolders so OneDrive-redirected Desktops (default on Windows 11)
    // and localized Start Menu folders receive the visible DukkanGames Port icon!
    let ps_script = concat!(
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
        "$ErrorActionPreference='Stop';",
        "$w = New-Object -ComObject WScript.Shell;",
        "$desk = $w.SpecialFolders('Desktop');",
        "$progs = $w.SpecialFolders('Programs');",
        "$paths = @();",
        "if ($desk) { $paths += (Join-Path $desk 'DukkanGames Port.lnk'); $oldD = Join-Path $desk 'Dukkan Port.lnk'; if (Test-Path -LiteralPath $oldD) { Remove-Item -LiteralPath $oldD -Force -ErrorAction SilentlyContinue } };",
        "if ($progs) { $dir = Join-Path $progs 'Dukkan Games'; New-Item -ItemType Directory -Force -Path $dir | Out-Null; $paths += (Join-Path $dir 'DukkanGames Port.lnk'); $oldS = Join-Path $dir 'Dukkan Port.lnk'; if (Test-Path -LiteralPath $oldS) { Remove-Item -LiteralPath $oldS -Force -ErrorAction SilentlyContinue } };",
        "foreach ($p in $paths) { $s = $w.CreateShortcut($p); $s.TargetPath = $env:DKN_TARGET; $s.WorkingDirectory = $env:DKN_WORKDIR; $s.Description = 'DukkanGames Port'; $s.IconLocation = ($env:DKN_TARGET + ',0'); $s.Save(); if (Test-Path -LiteralPath $p) { Write-Output $p } }"
    );

    let output = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            ps_script,
        ])
        .env("DKN_TARGET", &target_str)
        .env("DKN_WORKDIR", &work_dir)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .context("Creating Windows shortcuts")?;

    let mut created = Vec::new();
    if output.status.success() {
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            let trimmed = line.trim();
            if !trimmed.is_empty() && Path::new(trimmed).exists() {
                created.push(trimmed.to_owned());
            }
        }
    }
    Ok(created)
}

#[cfg(not(windows))]
pub fn create_windows_shortcuts(_launcher_exe: &Path) -> Result<Vec<String>> {
    Ok(Vec::new())
}

async fn fetch_bounded_bytes(
    client: &Client,
    url: &str,
    max_bytes: usize,
    timeout: Duration,
    label: &str,
) -> Result<Vec<u8>> {
    let resp = client
        .get(url)
        .header("User-Agent", format!("DukkanGamesLauncher/{SETUP_VERSION}"))
        .timeout(timeout)
        .send()
        .await
        .with_context(|| format!("Fetching {label} from {url}"))?
        .error_for_status()
        .with_context(|| format!("{label} endpoint returned HTTP error"))?;
    if let Some(len) = resp.content_length() {
        ensure!(
            len <= max_bytes as u64,
            "{label} exceeds maximum allowed size ({len} bytes > {max_bytes} bytes)"
        );
    }
    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk_res) = tokio::time::timeout(timeout, stream.next())
        .await
        .map_err(|_| anyhow!("Timed out reading {label} from {url}"))?
    {
        let chunk = chunk_res.with_context(|| format!("Reading {label} chunk"))?;
        ensure!(
            buf.len().saturating_add(chunk.len()) <= max_bytes,
            "{label} exceeded maximum allowed size ({max_bytes} bytes)"
        );
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

pub fn extract_tag_from_github_redirect(repo: &str, final_url: &str) -> Option<String> {
    let prefix = format!("https://github.com/{repo}/releases/tag/");
    let lower_url = final_url.to_ascii_lowercase();
    let lower_prefix = prefix.to_ascii_lowercase();
    if !lower_url.starts_with(&lower_prefix) {
        return None;
    }
    let rest = final_url.get(prefix.len()..)?;
    let tag = rest.split(['/', '?', '#']).next()?.trim();
    if !tag.is_empty() && tag.bytes().all(|b| b.is_ascii_alphanumeric() || b".-+_".contains(&b)) {
        Some(tag.to_owned())
    } else {
        None
    }
}

async fn resolve_release_via_github_redirect(client: &Client, repo: &str) -> Result<GitHubReleaseApi> {
    let latest_url = format!("https://github.com/{repo}/releases/latest");
    let resp = client
        .get(&latest_url)
        .header("User-Agent", format!("DukkanGamesLauncher/{SETUP_VERSION}"))
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .with_context(|| format!("Resolving latest release redirect from {latest_url}"))?
        .error_for_status()
        .context("GitHub release page returned error")?;
    let final_url = resp.url().as_str().to_owned();
    let tag_name = extract_tag_from_github_redirect(repo, &final_url)
        .ok_or_else(|| anyhow!("Could not parse release tag from {final_url}"))?;
    let dl_base = format!("https://github.com/{repo}/releases/download/{tag_name}");
    Ok(GitHubReleaseApi {
        tag_name,
        assets: vec![
            GitHubAssetApi {
                name: PORT_ASSET_NAME.to_owned(),
                browser_download_url: format!("{dl_base}/{PORT_ASSET_NAME}"),
                size: 0,
            },
            GitHubAssetApi {
                name: CHECKSUMS_NAME.to_owned(),
                browser_download_url: format!("{dl_base}/{CHECKSUMS_NAME}"),
                size: 0,
            },
            GitHubAssetApi {
                name: CHECKSUMS_SIG_NAME.to_owned(),
                browser_download_url: format!("{dl_base}/{CHECKSUMS_SIG_NAME}"),
                size: 0,
            },
        ],
    })
}

pub async fn install_verified_port<F>(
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
) -> Result<PortInstallResult>
where
    F: FnMut(InstallProgress),
{
    let clean_repo = repo.trim();
    ensure!(
        !clean_repo.is_empty() && clean_repo.contains('/'),
        "Invalid GitHub repository slug: {clean_repo}"
    );
    let allow_local_http = reqwest::Url::parse(github_api_base)
        .ok()
        .is_some_and(|u| u.scheme() == "http" && matches!(u.host_str(), Some("127.0.0.1" | "localhost")));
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

    let api_result: Result<GitHubReleaseApi> = async {
        client
            .get(&url)
            .header("User-Agent", format!("DukkanGamesLauncher/{SETUP_VERSION}"))
            .header("Accept", "application/vnd.github+json")
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .with_context(|| format!("Fetching release metadata from {url}"))?
            .error_for_status()
            .context("GitHub release API returned error")?
            .json()
            .await
            .context("Parsing GitHub release JSON")
    }
    .await;

    let release = match api_result {
        Ok(rel) => rel,
        Err(api_err) if !allow_local_http && github_api_base.eq_ignore_ascii_case("https://api.github.com") => {
            // Bypass unauthenticated 60 req/hr GitHub API rate limits (common on ISP CGNAT) via pinned tag redirect.
            resolve_release_via_github_redirect(client, clean_repo)
                .await
                .map_err(|_| api_err)?
        }
        Err(api_err) => return Err(api_err),
    };

    let zip_asset = release
        .assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case(PORT_ASSET_NAME))
        .ok_or_else(|| anyhow!("Release {} missing {PORT_ASSET_NAME}", release.tag_name))?;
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

    validate_asset_url(
        &sums_asset.browser_download_url,
        clean_repo,
        &release.tag_name,
        CHECKSUMS_NAME,
        allow_local_http,
    )?;
    validate_asset_url(
        &sig_asset.browser_download_url,
        clean_repo,
        &release.tag_name,
        CHECKSUMS_SIG_NAME,
        allow_local_http,
    )?;
    validate_asset_url(
        &zip_asset.browser_download_url,
        clean_repo,
        &release.tag_name,
        PORT_ASSET_NAME,
        allow_local_http,
    )?;

    on_progress(InstallProgress {
        stage: "verifying_signature".to_owned(),
        bytes_downloaded: 0,
        total_bytes: 0,
    });

    let sums_bytes = fetch_bounded_bytes(
        client,
        &sums_asset.browser_download_url,
        MAX_CHECKSUMS_BYTES,
        Duration::from_secs(15),
        CHECKSUMS_NAME,
    )
    .await?;
    let sig_bytes = fetch_bounded_bytes(
        client,
        &sig_asset.browser_download_url,
        MAX_SIGNATURE_BYTES,
        Duration::from_secs(15),
        CHECKSUMS_SIG_NAME,
    )
    .await?;

    verify_checksums_ed25519(&sums_bytes, &sig_bytes, public_key)?;
    let sums_text = std::str::from_utf8(&sums_bytes).context("SHA256SUMS.txt is not valid UTF-8")?;
    verify_checksums_header(sums_text, clean_repo, &release.tag_name)?;
    let expected_zip_sha = extract_checksum_for_asset(sums_text, PORT_ASSET_NAME)?;

    fs::create_dir_all(install_dir)?;
    let sha_tag = &expected_zip_sha[..16];
    let part_zip = install_dir.join(format!(".tmp-dukkangames-port-{sha_tag}.zip.part"));

    let mut actual_zip_sha = String::new();
    for attempt in 0..2 {
        download_resumable_file(
            client,
            &zip_asset.browser_download_url,
            &part_zip,
            if zip_asset.size > 0 { Some(zip_asset.size) } else { None },
            "downloading_port",
            &mut on_progress,
        )
        .await?;

        on_progress(InstallProgress {
            stage: "verifying_archive".to_owned(),
            bytes_downloaded: zip_asset.size,
            total_bytes: zip_asset.size,
        });

        actual_zip_sha = sha256_file_hex(&part_zip)?;
        if actual_zip_sha == expected_zip_sha {
            break;
        }

        let quarantine_dir = install_dir.join(".quarantine");
        let _ = fs::create_dir_all(&quarantine_dir);
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let qdest = quarantine_dir.join(format!("{ts}-bad-dukkangames-port-win64.zip.part"));
        if fs::rename(&part_zip, &qdest).is_err() {
            let _ = fs::copy(&part_zip, &qdest);
            let _ = fs::remove_file(&part_zip);
        }
        if attempt == 1 {
            bail!(
                "Downloaded ZIP SHA-256 mismatch (expected {expected_zip_sha}, got {actual_zip_sha}); quarantined corrupt package"
            );
        }
    }

    on_progress(InstallProgress {
        stage: "extracting".to_owned(),
        bytes_downloaded: zip_asset.size,
        total_bytes: zip_asset.size,
    });

    let mut save_candidates = vec![install_dir.join("data")];
    if let Some(cfg_data) = read_configured_data_dir(install_dir) {
        save_candidates.push(cfg_data);
    }
    if let Some(gpath) = game_path.map(str::trim).filter(|s| !s.is_empty()) {
        save_candidates.push(PathBuf::from(gpath).join("data"));
    }
    let save_mirror = default_port_install_dir().join("save-backups");
    backup_saves_before_setup_extract_with_mirror(&save_candidates, Some(&save_mirror))
        .context("Creating pre-update backup of your existing game saves")?;

    let extracted = safe_extract_zip(&part_zip, install_dir)?;
    let _ = fs::remove_file(&part_zip);

    let launcher_exe = find_launcher_executable(install_dir, &extracted);
    save_port_config(config_path, Some(language), game_path)?;
    let _ = write_port_portable_launcher_config(install_dir, game_path);

    let shortcuts_created = if create_shortcuts_flag {
        let exe_for_shortcuts = launcher_exe.clone();
        tokio::task::spawn_blocking(move || create_windows_shortcuts(&exe_for_shortcuts))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    on_progress(InstallProgress {
        stage: "done".to_owned(),
        bytes_downloaded: zip_asset.size,
        total_bytes: zip_asset.size,
    });

    Ok(PortInstallResult {
        version: release.tag_name,
        install_dir: install_dir.to_string_lossy().into_owned(),
        launcher_exe: launcher_exe.to_string_lossy().into_owned(),
        zip_sha256: actual_zip_sha,
        verified_ed25519: true,
        shortcuts_created,
    })
}

pub fn cleanup_old_setup_binary() {
    if let Ok(exe) = env::current_exe() {
        for suffix in [".old", ".new"] {
            let mut s = exe.as_os_str().to_os_string();
            s.push(suffix);
            let p = PathBuf::from(s);
            if p.is_file() {
                let _ = fs::remove_file(p);
            }
        }
    }
}

pub async fn check_setup_update(
    client: &Client,
    github_api_base: &str,
    repo: &str,
    current_version: &str,
    public_key: &[u8; 32],
) -> Result<SetupSelfUpdateInfo> {
    let clean_repo = repo.trim();
    let allow_local_http = reqwest::Url::parse(github_api_base)
        .ok()
        .is_some_and(|u| u.scheme() == "http" && matches!(u.host_str(), Some("127.0.0.1" | "localhost")));
    let url = format!("{}/repos/{}/releases/latest", github_api_base.trim_end_matches('/'), clean_repo);

    let api_res: Result<GitHubReleaseApi> = async {
        client
            .get(&url)
            .header("User-Agent", format!("DukkanGamesLauncher/{SETUP_VERSION}"))
            .header("Accept", "application/vnd.github+json")
            .timeout(Duration::from_secs(12))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await
            .context("Parsing Setup release JSON")
    }
    .await;

    let release = match api_res {
        Ok(r) => r,
        Err(api_err) if !allow_local_http && github_api_base.eq_ignore_ascii_case("https://api.github.com") => {
            let latest_url = format!("https://github.com/{clean_repo}/releases/latest");
            let resp = client
                .get(&latest_url)
                .header("User-Agent", format!("DukkanGamesLauncher/{SETUP_VERSION}"))
                .timeout(Duration::from_secs(12))
                .send()
                .await
                .map_err(|_| api_err)?
                .error_for_status()?;
            let final_url = resp.url().as_str().to_owned();
            let tag_name = extract_tag_from_github_redirect(clean_repo, &final_url)
                .context("Parsing Setup release tag")?;
            let dl_base = format!("https://github.com/{clean_repo}/releases/download/{tag_name}");
            GitHubReleaseApi {
                tag_name,
                assets: vec![
                    GitHubAssetApi { name: SETUP_ASSET_NAME.to_owned(), browser_download_url: format!("{dl_base}/{SETUP_ASSET_NAME}"), size: 0 },
                    GitHubAssetApi { name: CHECKSUMS_NAME.to_owned(), browser_download_url: format!("{dl_base}/{CHECKSUMS_NAME}"), size: 0 },
                    GitHubAssetApi { name: CHECKSUMS_SIG_NAME.to_owned(), browser_download_url: format!("{dl_base}/{CHECKSUMS_SIG_NAME}"), size: 0 },
                ],
            }
        }
        Err(api_err) => return Err(api_err),
    };

    let clean_latest = release.tag_name.trim().trim_start_matches(['v', 'V']);
    let clean_current = current_version.trim().trim_start_matches(['v', 'V']);
    let update_available = match (Version::parse(clean_latest), Version::parse(clean_current)) {
        (Ok(lat), Ok(cur)) => lat > cur,
        _ => clean_latest != clean_current && !clean_latest.is_empty(),
    };
    let release_url = format!("https://github.com/{clean_repo}/releases/tag/{}", release.tag_name);
    if !update_available {
        return Ok(SetupSelfUpdateInfo {
            current_version: clean_current.to_owned(),
            latest_version: clean_latest.to_owned(),
            update_available: false,
            release_url,
            download_url: None,
            expected_sha256: None,
            verified_signature: false,
        });
    }

    let exe_asset = release.assets.iter().find(|a| a.name.eq_ignore_ascii_case(SETUP_ASSET_NAME));
    let sums_asset = release.assets.iter().find(|a| a.name.eq_ignore_ascii_case(CHECKSUMS_NAME));
    let sig_asset = release.assets.iter().find(|a| a.name.eq_ignore_ascii_case(CHECKSUMS_SIG_NAME));

    let (Some(exe_a), Some(sums_a), Some(sig_a)) = (exe_asset, sums_asset, sig_asset) else {
        return Ok(SetupSelfUpdateInfo {
            current_version: clean_current.to_owned(),
            latest_version: clean_latest.to_owned(),
            update_available: true,
            release_url,
            download_url: exe_asset.map(|a| a.browser_download_url.clone()),
            expected_sha256: None,
            verified_signature: false,
        });
    };

    validate_asset_url(&sums_a.browser_download_url, clean_repo, &release.tag_name, CHECKSUMS_NAME, allow_local_http)?;
    validate_asset_url(&sig_a.browser_download_url, clean_repo, &release.tag_name, CHECKSUMS_SIG_NAME, allow_local_http)?;
    validate_asset_url(&exe_a.browser_download_url, clean_repo, &release.tag_name, SETUP_ASSET_NAME, allow_local_http)?;

    let sums_bytes = fetch_bounded_bytes(client, &sums_a.browser_download_url, MAX_CHECKSUMS_BYTES, Duration::from_secs(12), CHECKSUMS_NAME).await?;
    let sig_bytes = fetch_bounded_bytes(client, &sig_a.browser_download_url, MAX_SIGNATURE_BYTES, Duration::from_secs(12), CHECKSUMS_SIG_NAME).await?;
    verify_checksums_ed25519(&sums_bytes, &sig_bytes, public_key)?;
    let sums_text = std::str::from_utf8(&sums_bytes)?;
    verify_checksums_header(sums_text, clean_repo, &release.tag_name)?;
    let expected_sha256 = extract_checksum_for_asset(sums_text, SETUP_ASSET_NAME)?;

    Ok(SetupSelfUpdateInfo {
        current_version: clean_current.to_owned(),
        latest_version: clean_latest.to_owned(),
        update_available: true,
        release_url,
        download_url: Some(exe_a.browser_download_url.clone()),
        expected_sha256: Some(expected_sha256),
        verified_signature: true,
    })
}

pub async fn install_setup_update(client: &Client, info: &SetupSelfUpdateInfo) -> Result<PathBuf> {
    ensure!(info.verified_signature, "Setup update requires a verified Ed25519 signature");
    let dl_url = info.download_url.as_deref().context("Missing verified Setup download URL")?;
    let expected_sha = info.expected_sha256.as_deref().context("Missing verified Setup SHA-256")?;
    let current_exe = env::current_exe().context("Locating current DukkanGamesLauncher.exe")?;
    let parent = current_exe.parent().context("Setup exe has no parent folder")?;
    let mut staged_os = current_exe.as_os_str().to_os_string();
    staged_os.push(".new");
    let staged_path = PathBuf::from(staged_os);
    let mut part_os = current_exe.as_os_str().to_os_string();
    part_os.push(".dl.part");
    let part_path = PathBuf::from(part_os);

    download_resumable_file(client, dl_url, &part_path, None, "downloading_setup", |_| {}).await?;
    let actual_sha = sha256_file_hex(&part_path)?;
    if actual_sha != expected_sha {
        let _ = fs::remove_file(&part_path);
        bail!("Downloaded DukkanGamesLauncher.exe SHA-256 mismatch (expected {expected_sha}, got {actual_sha})");
    }
    let meta_len = fs::metadata(&part_path)?.len();
    ensure!(meta_len > 0 && meta_len <= MAX_SETUP_EXE_BYTES, "Setup executable size out of bounds");
    if staged_path.exists() {
        let _ = fs::remove_file(&staged_path);
    }
    fs::rename(&part_path, &staged_path)?;

    let mut backup_os = current_exe.as_os_str().to_os_string();
    backup_os.push(".old");
    let backup_path = PathBuf::from(backup_os);
    if backup_path.exists() {
        let _ = fs::remove_file(&backup_path);
    }
    fs::rename(&current_exe, &backup_path)
        .with_context(|| format!("Staging running executable in {}", parent.display()))?;
    if let Err(err) = fs::rename(&staged_path, &current_exe) {
        let _ = fs::rename(&backup_path, &current_exe);
        let _ = fs::remove_file(&staged_path);
        return Err(err).context("Installing updated DukkanGamesLauncher.exe");
    }
    Ok(current_exe)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    #[test]
    fn checksum_parser_and_config_roundtrip() {
        let sums = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  dukkangames-port-win64.zip\n";
        let found = extract_checksum_for_asset(sums, PORT_ASSET_NAME).unwrap();
        assert_eq!(found, "a".repeat(64));

        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("Port").join("config.json");
        let saved = save_port_config(&cfg_path, Some("ar-JO"), Some(r"D:\Games\Dukkan")).unwrap();
        assert_eq!(saved.language, "ar");
        assert_eq!(saved.game_path, r"D:\Games\Dukkan");

        // Updating only language preserves gamePath
        let saved2 = save_port_config(&cfg_path, Some("en"), None).unwrap();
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

    #[test]
    fn safe_extract_zip_never_overwrites_saves_configs_or_mods_and_preserves_bom_config() {
        let dir = tempfile::tempdir().unwrap();
        let port = dir.path().join("Port");
        let save_file = port
            .join("data")
            .join("7952987A")
            .join("saves")
            .join("0009000000000001")
            .join("SARC0001~slot")
            .join("save.dat");
        fs::create_dir_all(save_file.parent().unwrap()).unwrap();
        fs::write(&save_file, b"untouched-save").unwrap();
        let receipt = port.join("activation-receipt.json");
        fs::write(&receipt, br#"{"codePrefix":"DKN-TEST"}"#).unwrap();
        let launcher_cfg = port.join("launcher-config.json");
        fs::write(
            &launcher_cfg,
            "\u{feff}{\"paths\":{\"dataDir\":\"G:\\\\CustomSaves\\\\data\"},\"launch\":{\"console\":\"series-x\"}}",
        )
        .unwrap();
        let mod_file = port.join("mods").join("GTA6_Arabic_Subs.asi");
        fs::create_dir_all(mod_file.parent().unwrap()).unwrap();
        fs::write(&mod_file, b"arabic-mod").unwrap();

        let mirror = dir.path().join("LocalMirrorBackups");
        let backups = backup_saves_before_setup_extract_with_mirror(&[port.join("data")], Some(&mirror)).unwrap();
        assert_eq!(backups.len(), 2);

        let zip_path = dir.path().join("port-update.zip");
        {
            let f = File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = SimpleFileOptions::default();
            for (name, bytes) in [
                ("DukkanGamesPort.exe", b"new-port".as_slice()),
                ("data/7952987A/saves/0009000000000001/SARC0001~slot/save.dat", b"WIPED".as_slice()),
                ("saves/slot.dat", b"WIPED".as_slice()),
                ("activation-receipt.json", b"WIPED".as_slice()),
                ("launcher-config.json", b"WIPED".as_slice()),
                ("mods/GTA6_Arabic_Subs.asi", b"WIPED".as_slice()),
            ] {
                zw.start_file(name, opts).unwrap();
                zw.write_all(bytes).unwrap();
            }
            zw.finish().unwrap();
        }

        safe_extract_zip(&zip_path, &port).unwrap();
        assert_eq!(fs::read(port.join("DukkanGamesPort.exe")).unwrap(), b"new-port");
        assert_eq!(fs::read(&save_file).unwrap(), b"untouched-save");
        assert_eq!(fs::read(&receipt).unwrap(), br#"{"codePrefix":"DKN-TEST"}"#);
        assert_eq!(fs::read(&mod_file).unwrap(), b"arabic-mod");

        write_port_portable_launcher_config(&port, Some(r"G:\GTA 6\Game Files")).unwrap();
        let cfg_after: serde_json::Value =
            serde_json::from_slice(&fs::read(&launcher_cfg).unwrap()).unwrap();
        assert_eq!(cfg_after["paths"]["dataDir"], r"G:\CustomSaves\data");
        assert_eq!(
            cfg_after["paths"]["cacheDir"],
            port.join("cache-v06").to_string_lossy().as_ref()
        );
        assert_eq!(cfg_after["launch"]["console"], "series-x");
    }

    #[test]
    fn write_port_portable_launcher_config_defaults_cache_v06_and_preserves_override() {
        let dir = tempfile::tempdir().unwrap();
        let port = dir.path().join("Port");
        fs::create_dir_all(&port).unwrap();

        // Fresh install without launcher-config.json -> writes cache-v06
        write_port_portable_launcher_config(&port, Some(r"G:\GTA 6\Game Files")).unwrap();
        let cfg_fresh: serde_json::Value =
            serde_json::from_slice(&fs::read(port.join("launcher-config.json")).unwrap()).unwrap();
        assert_eq!(
            cfg_fresh["paths"]["cacheDir"],
            port.join("cache-v06").to_string_lossy().as_ref()
        );

        // Empty/whitespace cacheDir -> writes cache-v06
        fs::write(
            port.join("launcher-config.json"),
            r#"{"paths":{"cacheDir":"   "}}"#,
        )
        .unwrap();
        write_port_portable_launcher_config(&port, Some(r"G:\GTA 6\Game Files")).unwrap();
        let cfg_empty: serde_json::Value =
            serde_json::from_slice(&fs::read(port.join("launcher-config.json")).unwrap()).unwrap();
        assert_eq!(
            cfg_empty["paths"]["cacheDir"],
            port.join("cache-v06").to_string_lossy().as_ref()
        );

        // Existing customer override -> preserved verbatim
        fs::write(
            port.join("launcher-config.json"),
            r#"{"paths":{"cacheDir":"D:\\CustomCache"}}"#,
        )
        .unwrap();
        write_port_portable_launcher_config(&port, Some(r"G:\GTA 6\Game Files")).unwrap();
        let cfg_override: serde_json::Value =
            serde_json::from_slice(&fs::read(port.join("launcher-config.json")).unwrap()).unwrap();
        assert_eq!(cfg_override["paths"]["cacheDir"], r"D:\CustomCache");
    }

    #[test]
    fn is_protected_user_path_protects_v24_paths_and_allows_engine_binaries() {
        for protected in [
            "cache-v06/shaders/shaders.data",
            "pipelines/created-pipelines.bin",
            "shaders/shaders.index",
            "dstorage/dstorage.dll",
            "dittosr/amd_fidelityfx_dx12.dll",
            "arabic_data/ar_strings_packed.bin",
            "bug-reports/dukkan-bug.zip",
            "mods/arabic_data/ar_strings_packed.bin",
            "mods/disabled/mod.dll",
            "options.ini",
            "env.ini",
            "controls.ini",
            "OPTIONS.INI",
            "Cache-V06/shaders/shaders.data",
        ] {
            assert!(
                is_protected_user_path(Path::new(protected)),
                "expected protected path: {protected}"
            );
        }

        for updatable in [
            "DukkanGamesEngine.exe",
            "DukkanGamesEngine-znver5.exe",
            "DukkanGamesPort.exe",
            "shader-replace/6_10/abc.compute.dxil",
            "subdir/options.ini",
        ] {
            assert!(
                !is_protected_user_path(Path::new(updatable)),
                "expected updatable (non-protected) path: {updatable}"
            );
        }
    }

    #[test]
    fn safe_extract_zip_preserves_v24_protected_files_and_updates_engine_and_shader_replace() {
        let dir = tempfile::tempdir().unwrap();
        let port = dir.path().join("Port");

        let protected_fixtures = [
            ("cache-v06/shaders/shaders.data", b"customer-cache-v06".as_slice()),
            ("mods/arabic_data/ar_strings_packed.bin", b"customer-arabic".as_slice()),
            ("mods/disabled/mod.dll", b"customer-disabled-mod".as_slice()),
            ("dittosr/amd_fidelityfx_dx12.dll", b"customer-dittosr".as_slice()),
            ("pipelines/blobs.data", b"customer-pipelines".as_slice()),
            ("shaders/shaders.index", b"customer-shaders".as_slice()),
            ("dstorage/dstorage.dll", b"customer-dstorage".as_slice()),
            ("arabic_data/ar_strings_packed.bin", b"customer-root-arabic".as_slice()),
            ("bug-reports/dukkan-bug.zip", b"customer-bug-report".as_slice()),
            ("options.ini", b"customer-options".as_slice()),
            ("env.ini", b"customer-env".as_slice()),
            ("controls.ini", b"customer-controls".as_slice()),
        ];

        for (rel, bytes) in protected_fixtures {
            let p = port.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, bytes).unwrap();
        }

        let updatable_fixtures = [
            ("DukkanGamesEngine.exe", b"new-engine-v061".as_slice()),
            ("DukkanGamesEngine-znver5.exe", b"new-engine-znver5".as_slice()),
            ("DukkanGamesPort.exe", b"new-port-v080".as_slice()),
            ("shader-replace/6_10/abc.compute.dxil", b"new-dxil".as_slice()),
        ];

        let zip_path = dir.path().join("port-v080.zip");
        {
            let f = File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = SimpleFileOptions::default();
            for (rel, _) in protected_fixtures {
                zw.start_file(rel, opts).unwrap();
                zw.write_all(b"OVERWRITTEN").unwrap();
            }
            for (rel, bytes) in updatable_fixtures {
                zw.start_file(rel, opts).unwrap();
                zw.write_all(bytes).unwrap();
            }
            zw.finish().unwrap();
        }

        safe_extract_zip(&zip_path, &port).unwrap();

        for (rel, expected) in protected_fixtures {
            assert_eq!(
                fs::read(port.join(rel)).unwrap(),
                expected,
                "protected file was modified during extraction: {rel}"
            );
        }
        for (rel, expected) in updatable_fixtures {
            assert_eq!(
                fs::read(port.join(rel)).unwrap(),
                expected,
                "updatable file was not extracted: {rel}"
            );
        }
    }

    #[test]
    fn safe_extract_zip_prunes_stale_shader_replace_when_absent_from_archive() {
        let dir = tempfile::tempdir().unwrap();
        let port = dir.path().join("port");
        let stale_file = port.join("shader-replace/6_10/stale-vodka.dxil");
        fs::create_dir_all(stale_file.parent().unwrap()).unwrap();
        fs::write(&stale_file, b"stale-dxil").unwrap();

        let protected_fixtures = [
            ("data/7952987A/saves/slot0.sav", b"save-data".as_slice()),
            ("launcher-config.json", br#"{"ok":true}"#.as_slice()),
            ("mods/sample.mod", b"mod-bytes".as_slice()),
            ("cache/pipeline.bin", b"old-cache".as_slice()),
            ("cache-v06/pipeline.bin", b"v06-cache".as_slice()),
        ];
        for (rel, content) in protected_fixtures {
            let p = port.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, content).unwrap();
        }

        let zip_path = dir.path().join("update.zip");
        {
            let file = File::create(&zip_path).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let options = zip::write::SimpleFileOptions::default();
            zip.start_file("DukkanEngine.exe", options).unwrap();
            std::io::Write::write_all(&mut zip, b"new-exe").unwrap();
            zip.finish().unwrap();
        }

        safe_extract_zip(&zip_path, &port).unwrap();

        assert!(
            !stale_file.exists(),
            "stale shader-replace/6_10/stale-vodka.dxil should be removed"
        );
        assert!(
            !port.join("shader-replace").exists(),
            "stale shader-replace directory should be removed when absent from archive"
        );
        assert_eq!(fs::read(port.join("DukkanEngine.exe")).unwrap(), b"new-exe");
        for (rel, expected) in protected_fixtures {
            assert_eq!(
                fs::read(port.join(rel)).unwrap(),
                expected,
                "protected path was modified during extraction: {rel}"
            );
        }
    }

    #[test]
    fn github_redirect_tag_parser_binds_exact_repository() {
        assert_eq!(
            extract_tag_from_github_redirect(
                "Lhbsh12/dukkangames-port",
                "https://github.com/Lhbsh12/dukkangames-port/releases/tag/v0.2.0-dukkangames.1"
            )
            .as_deref(),
            Some("v0.2.0-dukkangames.1")
        );
        assert_eq!(
            extract_tag_from_github_redirect(
                "Lhbsh12/dukkangames-port",
                "https://github.com/Lhbsh12/dukkangames-port/releases/tag/v0.2.0_dukkangames.2"
            )
            .as_deref(),
            Some("v0.2.0_dukkangames.2")
        );
        assert_eq!(
            extract_tag_from_github_redirect(
                "Lhbsh12/dukkangames-port",
                "https://github.com/evil/repo/releases/tag/v9.9.9"
            ),
            None
        );
        assert_eq!(
            extract_tag_from_github_redirect("Lhbsh12/dukkangames-port", "https://github.com/Lhbsh12/دكّان"),
            None
        );
    }

    #[test]
    fn verifies_signed_header_and_pins_remote_github_asset_urls() {
        let valid = "# DukkanGames Port Lhbsh12/dukkangames-port v0.2.0-dukkangames.1\naaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  dukkangames-port-win64.zip\n";
        verify_checksums_header(valid, "Lhbsh12/dukkangames-port", "v0.2.0-dukkangames.1").unwrap();
        verify_checksums_header(&valid.replace('\n', "\r\n"), "lhbsh12/dukkangames-port", "v0.2.0-dukkangames.1").unwrap();
        verify_checksums_header(
            "# Dukkan Port Lhbsh12/dukkan-port v0.1.1-dukkan.9\naaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  dukkan-port-win64.zip\n",
            "Lhbsh12/dukkan-port",
            "v0.1.1-dukkan.9",
        )
        .unwrap();
        assert!(verify_checksums_header(valid, "Lhbsh12/dukkangames-port", "v0.2.0-dukkangames.2").is_err());
        assert!(verify_checksums_header(valid, "other/repo", "v0.2.0-dukkangames.1").is_err());

        let pinned = "https://github.com/Lhbsh12/dukkangames-port/releases/download/v0.2.0-dukkangames.1/dukkangames-port-win64.zip";
        validate_asset_url(pinned, "Lhbsh12/dukkangames-port", "v0.2.0-dukkangames.1", PORT_ASSET_NAME, false).unwrap();
        assert!(
            validate_asset_url(
                "https://evil.example.com/dukkangames-port-win64.zip",
                "Lhbsh12/dukkangames-port",
                "v0.2.0-dukkangames.1",
                PORT_ASSET_NAME,
                false
            )
            .is_err()
        );
        assert!(
            validate_asset_url(
                pinned,
                "Lhbsh12/dukkangames-port",
                "v0.2.0-dukkangames.2",
                PORT_ASSET_NAME,
                false
            )
            .is_err()
        );
    }

    #[test]
    fn load_saved_port_config_preserves_audio_muted() {
        let dir = tempfile::tempdir().unwrap();
        let primary = dir.path().join("Port").join("config.json");

        save_port_config_full(&primary, Some("ar"), Some(r"G:\GTA 6\Game Files"), Some(true)).unwrap();
        let loaded = load_saved_port_config_primary(&primary).unwrap();
        assert_eq!(loaded.language, "ar");
        assert_eq!(loaded.game_path, r"G:\GTA 6\Game Files");
        assert!(loaded.audio_muted);

        // Saving language later preserves existing gamePath and audioMuted
        save_port_config(&primary, Some("en"), None).unwrap();
        let merged = load_saved_port_config_primary(&primary).unwrap();
        assert_eq!(merged.language, "en");
        assert_eq!(merged.game_path, r"G:\GTA 6\Game Files");
        assert!(merged.audio_muted);

        // Launcher header signature check succeeds cleanly
        let sums = "# DukkanGames Launcher Lhbsh12/dukkangames-launcher v2.3.0\naaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  DukkanGamesLauncher.exe\n";
        verify_checksums_header(sums, "Lhbsh12/dukkangames-launcher", "v2.3.0").unwrap();
    }

    #[tokio::test]
    async fn download_resumable_file_handles_416_when_expected_total_is_none() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let payload = b"0123456789abcdef".to_vec();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let payload_srv = payload.clone();
        let srv = tokio::spawn(async move {
            for _ in 0..4 {
                let Ok((mut s, _)) = listener.accept().await else { break };
                let p = payload_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.contains("Range: bytes=") {
                        let header = format!(
                            "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{}\r\nContent-Length: 0\r\n\r\n",
                            p.len()
                        );
                        let _ = s.write_all(header.as_bytes()).await;
                    } else {
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
                            p.len()
                        );
                        let _ = s.write_all(header.as_bytes()).await;
                        let _ = s.write_all(&p).await;
                    }
                });
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let url = format!("http://127.0.0.1:{port}/asset.zip");
        let client = Client::new();

        // Case 1: exact-size .part with expected_total = None -> accepts HTTP 416 bytes */len
        let exact_part = dir.path().join("exact.part");
        fs::write(&exact_part, &payload).unwrap();
        download_resumable_file(&client, &url, &exact_part, None, "test", |_| {}).await.unwrap();
        assert_eq!(fs::read(&exact_part).unwrap(), payload);

        // Case 2: oversized/corrupt .part with expected_total = None -> clears .part and retries cleanly
        let over_part = dir.path().join("oversized.part");
        fs::write(&over_part, vec![b'z'; payload.len() + 10]).unwrap();
        download_resumable_file(&client, &url, &over_part, None, "test", |_| {}).await.unwrap();
        assert_eq!(fs::read(&over_part).unwrap(), payload);

        srv.abort();
    }
}
