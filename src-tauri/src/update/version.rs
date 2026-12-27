//! Update manifest fetching and version comparison.
//!
//! The manifest (`latest.json`) is the same artifact the desktop
//! `tauri-plugin-updater` consults, so desktop and server modes agree on
//! "what is the latest version". Server mode additionally downloads the
//! platform tarball from the deterministic `releases/latest/download/`
//! path (see `install.rs`).

use std::process::Stdio;
use std::sync::LazyLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::app_error::AppCommandError;

/// Default private fork repository for custom builds. Overridable via
/// `CODEG_UPDATE_REPO` (e.g. `owner/repo`).
pub const DEFAULT_PRIVATE_REPO: &str = "XHR666/codeg";

/// Default upstream repository checked read-only for upstream release awareness.
/// Overridable via `CODEG_UPSTREAM_REPO`.
pub const DEFAULT_UPSTREAM_REPO: &str = "spacering-net/codeg";

/// Upstream release tag this custom build was branched/synced from.
pub const UPSTREAM_BASE_VERSION: &str = "0.60.0";

/// Update manifest URL — mirrors the `endpoints` entry in `tauri.conf.json`
/// so desktop and server modes consult the same source of truth.
pub const UPDATE_MANIFEST_URL: &str =
    "https://github.com/spacering-net/codeg/releases/latest/download/latest.json";

/// Deterministic base for "latest" release assets (server tarballs + their
/// `.sig` detached signatures). Same channel as the manifest.
pub const RELEASE_DOWNLOAD_BASE: &str =
    "https://github.com/spacering-net/codeg/releases/latest/download";

pub fn private_repo() -> String {
    std::env::var("CODEG_UPDATE_REPO")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_PRIVATE_REPO.to_string())
}

pub fn upstream_repo() -> String {
    std::env::var("CODEG_UPSTREAM_REPO")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_UPSTREAM_REPO.to_string())
}

/// The release assets of one version, whatever the latest is by now.
pub fn release_base(version: &str) -> String {
    format!(
        "https://github.com/{}/releases/download/v{version}",
        private_repo()
    )
}

/// Short-timeout client for the small manifest fetch. Proxy env vars are
/// sampled at build time, so `init_proxy_from_db` must run before the first
/// request — both startup paths already do that.
static MANIFEST_HTTP_CLIENT: LazyLock<Result<reqwest::Client, String>> = LazyLock::new(|| {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(15))
        .user_agent(concat!("codeg/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("failed to initialize update manifest client: {e}"))
});

/// Long-lived client for asset downloads (tens of MB). No *overall* request
/// timeout — a slow-but-progressing download must not be killed mid-stream —
/// but a `read_timeout` bounds stalls: a connection that stops delivering
/// bytes is dropped instead of hanging forever and holding the update lock.
static DOWNLOAD_HTTP_CLIENT: LazyLock<Result<reqwest::Client, String>> = LazyLock::new(|| {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .read_timeout(Duration::from_secs(120))
        .user_agent(concat!("codeg/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("failed to initialize update download client: {e}"))
});

pub fn manifest_client() -> Result<&'static reqwest::Client, AppCommandError> {
    MANIFEST_HTTP_CLIENT.as_ref().map_err(|err| {
        AppCommandError::network("Failed to initialize update HTTP client").with_detail(err.clone())
    })
}

pub fn download_client() -> Result<&'static reqwest::Client, AppCommandError> {
    DOWNLOAD_HTTP_CLIENT.as_ref().map_err(|err| {
        AppCommandError::network("Failed to initialize update download client")
            .with_detail(err.clone())
    })
}

#[derive(Debug, Clone, Deserialize)]
pub struct LatestManifest {
    pub version: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub pub_date: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubReleaseAsset {
    pub name: String,
    pub url: String,
    pub browser_download_url: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubReleaseInfo {
    pub tag_name: String,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub html_url: String,
    #[serde(default)]
    pub assets: Vec<GitHubReleaseAsset>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamUpdateInfo {
    pub repo: String,
    pub current_base_version: String,
    pub latest_version: Option<String>,
    pub has_update: bool,
    pub release_url: Option<String>,
    pub compare_url: String,
    pub sync_workflow_url: String,
    pub published_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Resolve a GitHub token for private-repo release checks & downloads:
/// `CODEG_GITHUB_TOKEN` → `GH_TOKEN` → local `gh auth token --hostname github.com`.
/// Token is never logged.
pub async fn resolve_github_update_token() -> Option<String> {
    for key in ["CODEG_GITHUB_TOKEN", "GH_TOKEN"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    #[cfg(not(test))]
    {
        let mut cmd = tokio::process::Command::new("gh");
        cmd.args(["auth", "token", "--hostname", "github.com"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(4), cmd.output()).await {
            if out.status.success() {
                let token = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !token.is_empty() {
                    return Some(token);
                }
            }
        }
    }
    None
}

pub async fn fetch_github_latest_release(
    repo: &str,
    token: Option<&str>,
) -> Result<GitHubReleaseInfo, AppCommandError> {
    let client = manifest_client()?;
    let url = format!("https://api.github.com/repos/{repo}/releases/latest");
    let mut req = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28");
    if let Some(tok) = token.filter(|t| !t.trim().is_empty()) {
        req = req.header("Authorization", format!("Bearer {}", tok.trim()));
    }
    let response = req.send().await.map_err(|e| {
        AppCommandError::network(format!("Failed to query GitHub releases for {repo}"))
            .with_detail(e.to_string())
    })?;
    if !response.status().is_success() {
        return Err(AppCommandError::network(format!(
            "GitHub release check for {repo} returned status {}",
            response.status()
        )));
    }
    response.json::<GitHubReleaseInfo>().await.map_err(|e| {
        AppCommandError::network(format!("Failed to parse GitHub release metadata for {repo}"))
            .with_detail(e.to_string())
    })
}

/// Fetch the latest release manifest from the configured private channel
/// (authenticated via GitHub API when a token is available), returning both
/// the manifest and the backing GitHub release metadata (for authenticated
/// asset downloads).
pub async fn fetch_latest_manifest_for_channel(
) -> Result<(LatestManifest, Option<GitHubReleaseInfo>, Option<String>), AppCommandError> {
    let repo = private_repo();
    let token = resolve_github_update_token().await;
    let release = fetch_github_latest_release(&repo, token.as_deref()).await?;

    // Prefer `latest.json` asset if shipped in the release (preserves exact
    // version/notes/pub_date fields); otherwise derive directly from release.
    if let Some(asset) = release.assets.iter().find(|a| a.name == "latest.json") {
        let client = manifest_client()?;
        let mut req = client
            .get(&asset.url)
            .header("Accept", "application/octet-stream");
        if let Some(tok) = token.as_deref() {
            req = req.header("Authorization", format!("Bearer {tok}"));
        }
        if let Ok(resp) = req.send().await {
            if resp.status().is_success() {
                if let Ok(manifest) = resp.json::<LatestManifest>().await {
                    return Ok((manifest, Some(release), token));
                }
            }
        }
    }

    let manifest = LatestManifest {
        version: trim_v_prefix(&release.tag_name).to_string(),
        notes: release.body.clone(),
        pub_date: release.published_at.clone(),
    };
    Ok((manifest, Some(release), token))
}

pub async fn fetch_latest_manifest() -> Result<LatestManifest, AppCommandError> {
    let (manifest, _, _) = fetch_latest_manifest_for_channel().await?;
    Ok(manifest)
}

/// Strip any `-custom.*` suffix to compare against upstream semver releases.
pub fn base_upstream_version(version: &str) -> String {
    let trimmed = trim_v_prefix(version);
    if trimmed.contains("-custom") {
        return UPSTREAM_BASE_VERSION.to_string();
    }
    trimmed.to_string()
}

/// Read-only check against upstream (`spacering-net/codeg`) so the user can
/// see when upstream ships a new version and decide whether to open a sync PR
/// via `.github/workflows/sync-upstream.yml`. Never auto-merges or fails the
/// primary private-channel check.
pub async fn check_upstream_update(current_version: &str) -> UpstreamUpdateInfo {
    let upstream = upstream_repo();
    let private = private_repo();
    let base_ver = base_upstream_version(current_version);
    let token = resolve_github_update_token().await;
    let sync_workflow_url =
        format!("https://github.com/{private}/actions/workflows/sync-upstream.yml");
    let default_compare =
        format!("https://github.com/{private}/compare/v{base_ver}...{upstream}:main");

    match fetch_github_latest_release(&upstream, token.as_deref()).await {
        Ok(rel) => {
            let latest = trim_v_prefix(&rel.tag_name).to_string();
            let has_update = is_newer(&latest, &base_ver);
            let compare_url = if !rel.tag_name.is_empty() {
                format!(
                    "https://github.com/{private}/compare/v{base_ver}...{upstream}:{}",
                    rel.tag_name
                )
            } else {
                default_compare
            };
            UpstreamUpdateInfo {
                repo: upstream,
                current_base_version: base_ver,
                latest_version: Some(latest),
                has_update,
                release_url: (!rel.html_url.is_empty()).then_some(rel.html_url),
                compare_url,
                sync_workflow_url,
                published_at: rel.published_at,
                error: None,
            }
        }
        Err(err) => UpstreamUpdateInfo {
            repo: upstream,
            current_base_version: base_ver,
            latest_version: None,
            has_update: false,
            release_url: Some(format!("https://github.com/{}/releases", upstream_repo())),
            compare_url: default_compare,
            sync_workflow_url,
            published_at: None,
            error: Some(err.message),
        },
    }
}

pub fn trim_v_prefix(v: &str) -> &str {
    v.strip_prefix("custom-v")
        .or_else(|| v.strip_prefix('v'))
        .unwrap_or(v)
}

/// Strict-then-lenient version comparison. Prefer `semver` (handles
/// prerelease ordering correctly); fall back to plain inequality if either
/// side is not a clean semver string — that way an unexpected manifest
/// format still surfaces *something* rather than silently claiming
/// "already latest".
pub fn is_newer(latest: &str, current: &str) -> bool {
    use semver::Version;
    match (
        Version::parse(trim_v_prefix(latest)),
        Version::parse(trim_v_prefix(current)),
    ) {
        (Ok(l), Ok(c)) => l > c,
        _ => trim_v_prefix(latest) != trim_v_prefix(current),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newer_by_semver() {
        assert!(is_newer("0.14.12", "0.14.11"));
        assert!(is_newer("v1.0.0", "0.14.11"));
        assert!(!is_newer("0.14.11", "0.14.11"));
        assert!(!is_newer("0.14.10", "0.14.11"));
    }

    #[test]
    fn prerelease_ordering() {
        // A prerelease is older than its release per semver.
        assert!(is_newer("1.0.0", "1.0.0-rc.1"));
        assert!(!is_newer("1.0.0-rc.1", "1.0.0"));
    }

    #[test]
    fn v_prefix_is_ignored() {
        assert!(!is_newer("v0.14.11", "0.14.11"));
    }

    #[test]
    fn non_semver_falls_back_to_inequality() {
        assert!(is_newer("nightly-2", "nightly-1"));
        assert!(!is_newer("same", "same"));
    }
}
