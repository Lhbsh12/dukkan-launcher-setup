use std::time::Duration;

use reqwest::Client;
use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryReport {
    pub game_id: String,
    pub app_version: String,
    pub data_version: Option<String>,
    pub host_used: String,
    pub bytes_downloaded: u64,
    pub mirror_switches: u32,
    pub retry_count: u32,
    pub verify_result: String,
    pub degradation_step: u8,
    pub os_summary: Option<String>,
}

pub fn sanitize_host_label(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "unknown".to_owned();
    }
    if let Ok(parsed) = reqwest::Url::parse(trimmed) {
        if let Some(host) = parsed.host_str() {
            return host.to_ascii_lowercase();
        }
    }
    let without_port = trimmed.split(':').next().unwrap_or(trimmed);
    let clean: String = without_port
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '-'))
        .take(120)
        .collect();
    if clean.is_empty() {
        "unknown".to_owned()
    } else {
        clean
    }
}

pub async fn send_telemetry(client: &Client, api_base: &str, report: &TelemetryReport) -> bool {
    let endpoint = format!("{}/api/launcher/telemetry", api_base.trim_end_matches('/'));
    let sanitized = TelemetryReport {
        host_used: sanitize_host_label(&report.host_used),
        ..report.clone()
    };
    match client
        .post(&endpoint)
        .timeout(Duration::from_secs(5))
        .json(&sanitized)
        .send()
        .await
    {
        Ok(resp) => resp.status().is_success() || resp.status().as_u16() == 202,
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_credentials_paths_and_query_strings_from_host_label() {
        assert_eq!(
            sanitize_host_label("https://user:pass@cdn.dukkangames.com:8443/data/file.pak?token=abc"),
            "cdn.dukkangames.com"
        );
        assert_eq!(sanitize_host_label("127.0.0.1:8080"), "127.0.0.1");
        assert_eq!(sanitize_host_label("CDN.DukkanGames.COM:443"), "cdn.dukkangames.com");
        assert_eq!(sanitize_host_label("offline-bundle"), "offline-bundle");
    }
}
