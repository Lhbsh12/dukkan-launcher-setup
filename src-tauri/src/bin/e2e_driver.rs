use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use anyhow::{Result, bail};
use dukkan_setup::{
    activation::activate_code_with_api,
    gamedownloader::{
        DownloadMode, DownloaderConfig, MANIFEST_PUBLIC_KEY, download_game_data,
        fetch_verified_manifest, verify_and_repair,
    },
    installer::{DEFAULT_PORT_REPO, PORT_RELEASE_PUBLIC_KEY, install_verified_port},
    preflight::{FilesystemChecker, OsSystemProvider},
};
use reqwest::Client;

struct StaticFs(String);
impl FilesystemChecker for StaticFs {
    fn filesystem_name(&self, _path: &Path) -> Result<String> {
        Ok(self.0.clone())
    }
}

fn arg_val(args: &[String], flag: &str) -> Option<String> {
    args.windows(2)
        .find(|w| w[0] == flag)
        .map(|w| w[1].clone())
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let sub = args.get(1).map(String::as_str).unwrap_or("");
    let client = Client::new();

    match sub {
        "activate" => {
            let api_base = arg_val(&args, "--api-base").expect("--api-base required");
            let cache = PathBuf::from(arg_val(&args, "--cache").expect("--cache required"));
            let code = arg_val(&args, "--code").expect("--code required");
            let machine_hash = arg_val(&args, "--machine-hash").expect("--machine-hash required");
            let res = activate_code_with_api(
                &client,
                &api_base,
                &cache,
                &code,
                &machine_hash,
                "1.0.0",
                "Win11 x64",
                "NVIDIA GeForce RTX 4070",
            )
            .await;
            println!("{}", serde_json::to_string(&res)?);
        }
        "install-port" | "install-whiskey" => {
            let github_api = arg_val(&args, "--github-api").expect("--github-api required");
            let repo = arg_val(&args, "--repo").unwrap_or_else(|| DEFAULT_PORT_REPO.to_owned());
            let install_dir = PathBuf::from(arg_val(&args, "--install-dir").expect("--install-dir required"));
            let cfg_path = PathBuf::from(arg_val(&args, "--config").expect("--config required"));
            let lang = arg_val(&args, "--lang").unwrap_or_else(|| "ar".to_owned());
            let game_path = arg_val(&args, "--game-path");
            let out = install_verified_port(
                &client,
                &github_api,
                &repo,
                &install_dir,
                &cfg_path,
                &lang,
                game_path.as_deref(),
                PORT_RELEASE_PUBLIC_KEY,
                false,
                |_| {},
            )
            .await?;
            println!("{}", serde_json::to_string(&out)?);
        }
        "download" => {
            let manifest_url = arg_val(&args, "--manifest-url").expect("--manifest-url required");
            let target_dir = PathBuf::from(arg_val(&args, "--target-dir").expect("--target-dir required"));
            let api_base = arg_val(&args, "--api-base");
            let mode = match arg_val(&args, "--mode").as_deref() {
                Some("critical") => DownloadMode::CriticalOnly,
                _ => DownloadMode::Full,
            };
            let chunk_size: u64 = arg_val(&args, "--chunk-size")
                .and_then(|s| s.parse().ok())
                .unwrap_or(8192);
            let abort_after: Option<u64> =
                arg_val(&args, "--abort-after-bytes").and_then(|s| s.parse().ok());
            let fs_name = arg_val(&args, "--fs").unwrap_or_else(|| "NTFS".to_owned());

            let manifest = fetch_verified_manifest(&client, &manifest_url, MANIFEST_PUBLIC_KEY).await?;
            let cancel = Arc::new(AtomicBool::new(false));
            let cancel_cb = Arc::clone(&cancel);

            let mut cfg = DownloaderConfig {
                chunk_size,
                max_concurrency: if abort_after.is_some() { 1 } else { 4 },
                breaker_threshold: 3,
                breaker_cooldown: Duration::from_secs(600),
                backoff_base: Duration::from_millis(5),
                retries_per_host: 3,
                api_base,
                fs_checker: Arc::new(StaticFs(fs_name)),
                space_provider: Arc::new(OsSystemProvider),
                ..DownloaderConfig::default()
            };
            if cfg.current_client_version.is_empty() {
                cfg.current_client_version = "1.0.0".to_owned();
            }

            let out = download_game_data(
                &client,
                &manifest,
                MANIFEST_PUBLIC_KEY,
                &target_dir,
                mode,
                &cfg,
                Some(&cancel),
                move |evt| {
                    if let Some(limit) = abort_after {
                        if evt.bytes_done >= limit {
                            cancel_cb.store(true, Ordering::SeqCst);
                        }
                    }
                },
            )
            .await?;
            println!("{}", serde_json::to_string(&out)?);
        }
        "verify-repair" => {
            let manifest_url = arg_val(&args, "--manifest-url").expect("--manifest-url required");
            let target_dir = PathBuf::from(arg_val(&args, "--target-dir").expect("--target-dir required"));
            let api_base = arg_val(&args, "--api-base");
            let refetch = arg_val(&args, "--refetch").as_deref() != Some("false");

            let manifest = fetch_verified_manifest(&client, &manifest_url, MANIFEST_PUBLIC_KEY).await?;
            let cfg = DownloaderConfig {
                chunk_size: 8192,
                breaker_threshold: 3,
                backoff_base: Duration::from_millis(5),
                api_base,
                ..DownloaderConfig::default()
            };
            let rep = verify_and_repair(
                &client,
                &manifest,
                MANIFEST_PUBLIC_KEY,
                &target_dir,
                &cfg,
                refetch,
                None,
                |_| {},
            )
            .await?;
            println!("{}", serde_json::to_string(&rep)?);
        }
        other => bail!("Unknown e2e_driver subcommand: {other}"),
    }
    Ok(())
}
