use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::version_control as vc_commands;
use crate::db::service::app_metadata_service;
use crate::models::*;

const GIT_SETTINGS_KEY: &str = "git_settings";
const GITHUB_ACCOUNTS_KEY: &str = "github_accounts";
const GH_CLI_AUTO_IMPORTED_KEY: &str = "gh_cli_auto_imported";

// ---------------------------------------------------------------------------
// Param structs
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestGitPathParams {
    pub path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidateGitHubTokenParams {
    pub server_url: String,
    pub token: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountIdParams {
    pub account_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAccountTokenParams {
    pub account_id: String,
    pub token: String,
}

#[derive(Deserialize)]
pub struct UpdateGitSettingsParams {
    pub settings: GitSettings,
}

#[derive(Deserialize)]
pub struct UpdateGitHubAccountsParams {
    pub settings: GitHubAccountsSettings,
}

// ---------------------------------------------------------------------------
// Git detection
// ---------------------------------------------------------------------------

pub async fn detect_git(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<GitDetectResult>, AppCommandError> {
    let db = &state.db;
    let result = vc_commands::detect_git_core(&db.conn).await?;
    Ok(Json(result))
}

pub async fn test_git_path(
    Json(params): Json<TestGitPathParams>,
) -> Result<Json<GitDetectResult>, AppCommandError> {
    let result = vc_commands::test_git_path(params.path).await?;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// Git settings
// ---------------------------------------------------------------------------

pub async fn get_git_settings(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<GitSettings>, AppCommandError> {
    let db = &state.db;
    let raw = app_metadata_service::get_value(&db.conn, GIT_SETTINGS_KEY)
        .await
        .map_err(AppCommandError::from)?;

    let settings = match raw {
        Some(raw) => serde_json::from_str::<GitSettings>(&raw).map_err(|e| {
            AppCommandError::configuration_invalid("Failed to parse stored git settings")
                .with_detail(e.to_string())
        })?,
        None => GitSettings::default(),
    };
    Ok(Json(settings))
}

pub async fn update_git_settings(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UpdateGitSettingsParams>,
) -> Result<Json<GitSettings>, AppCommandError> {
    let settings = params.settings;
    let db = &state.db;
    let serialized = serde_json::to_string(&settings).map_err(|e| {
        AppCommandError::invalid_input("Failed to serialize git settings")
            .with_detail(e.to_string())
    })?;

    app_metadata_service::upsert_value(&db.conn, GIT_SETTINGS_KEY, &serialized)
        .await
        .map_err(AppCommandError::from)?;

    Ok(Json(settings))
}

// ---------------------------------------------------------------------------
// GitHub accounts
// ---------------------------------------------------------------------------

pub async fn get_github_accounts(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<GitHubAccountsSettings>, AppCommandError> {
    let db = &state.db;
    let raw = app_metadata_service::get_value(&db.conn, GITHUB_ACCOUNTS_KEY)
        .await
        .map_err(AppCommandError::from)?;

    let mut settings = match raw {
        Some(raw) => serde_json::from_str::<GitHubAccountsSettings>(&raw).map_err(|e| {
            AppCommandError::configuration_invalid("Failed to parse stored GitHub accounts")
                .with_detail(e.to_string())
        })?,
        None => GitHubAccountsSettings::default(),
    };

    // Seamless first-time recognition of an active local `gh` CLI login so the
    // user doesn't have to re-authenticate manually when `gh` is already signed in.
    let has_github = settings.accounts.iter().any(|a| {
        crate::forge::auth::host_of_server_url(&a.server_url) == "github.com"
            && a.provider
                .as_deref()
                .map(|p| p.eq_ignore_ascii_case("github"))
                .unwrap_or(true)
    });
    if !has_github {
        let already_imported = app_metadata_service::get_value(&db.conn, GH_CLI_AUTO_IMPORTED_KEY)
            .await
            .ok()
            .flatten()
            .is_some();
        if !already_imported {
            if let Some(gh) = crate::forge::auth::detect_gh_cli_credentials_cached().await {
                let account = gh.to_account_record();
                if crate::keyring_store::set_token(&account.id, &gh.token).is_ok() {
                    settings.accounts.push(account);
                    if let Ok(serialized) = serde_json::to_string(&settings) {
                        let _ = app_metadata_service::upsert_value(
                            &db.conn,
                            GITHUB_ACCOUNTS_KEY,
                            &serialized,
                        )
                        .await;
                        let _ = app_metadata_service::upsert_value(
                            &db.conn,
                            GH_CLI_AUTO_IMPORTED_KEY,
                            "1",
                        )
                        .await;
                    }
                }
            }
        }
    }

    Ok(Json(settings))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GhCliDetectResult {
    pub detected: bool,
    pub username: Option<String>,
    pub avatar_url: Option<String>,
    pub scopes: Vec<String>,
    pub already_configured: bool,
}

pub async fn detect_gh_cli_account(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<GhCliDetectResult>, AppCommandError> {
    let detected = crate::forge::auth::detect_gh_cli_credentials().await;
    let raw = app_metadata_service::get_value(&state.db.conn, GITHUB_ACCOUNTS_KEY)
        .await
        .ok()
        .flatten();
    let stored: GitHubAccountsSettings = raw
        .and_then(|r| serde_json::from_str(&r).ok())
        .unwrap_or_default();

    let Some(gh) = detected else {
        return Ok(Json(GhCliDetectResult {
            detected: false,
            username: None,
            avatar_url: None,
            scopes: Vec::new(),
            already_configured: false,
        }));
    };

    let already_configured = stored.accounts.iter().any(|a| {
        crate::forge::auth::host_of_server_url(&a.server_url) == "github.com"
            && a.username.eq_ignore_ascii_case(&gh.username)
    });

    Ok(Json(GhCliDetectResult {
        detected: true,
        username: Some(gh.username),
        avatar_url: gh.avatar_url,
        scopes: gh.scopes,
        already_configured,
    }))
}

pub async fn import_gh_cli_account(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<GitHubAccountsSettings>, AppCommandError> {
    let Some(gh) = crate::forge::auth::detect_gh_cli_credentials().await else {
        return Err(AppCommandError::not_found(
            "No authenticated local gh CLI account found for github.com",
        ));
    };

    let db = &state.db;
    let raw = app_metadata_service::get_value(&db.conn, GITHUB_ACCOUNTS_KEY)
        .await
        .map_err(AppCommandError::from)?;
    let mut settings = match raw {
        Some(raw) => serde_json::from_str::<GitHubAccountsSettings>(&raw).unwrap_or_default(),
        None => GitHubAccountsSettings::default(),
    };

    let mut account = gh.to_account_record();
    let existing_idx = settings.accounts.iter().position(|a| {
        crate::forge::auth::host_of_server_url(&a.server_url) == "github.com"
            && a.username.eq_ignore_ascii_case(&gh.username)
    });

    if let Some(idx) = existing_idx {
        account.id = settings.accounts[idx].id.clone();
        account.is_default = settings.accounts[idx].is_default;
        account.created_at = settings.accounts[idx].created_at.clone();
        settings.accounts[idx] = account.clone();
    } else {
        let has_default_github = settings.accounts.iter().any(|a| {
            crate::forge::auth::host_of_server_url(&a.server_url) == "github.com" && a.is_default
        });
        account.is_default = !has_default_github;
        settings.accounts.push(account.clone());
    }

    crate::keyring_store::set_token(&account.id, &gh.token)
        .map_err(|e| AppCommandError::io_error("Failed to save gh CLI token").with_detail(e))?;

    let serialized = serde_json::to_string(&settings).map_err(|e| {
        AppCommandError::invalid_input("Failed to serialize GitHub accounts")
            .with_detail(e.to_string())
    })?;
    app_metadata_service::upsert_value(&db.conn, GITHUB_ACCOUNTS_KEY, &serialized)
        .await
        .map_err(AppCommandError::from)?;
    let _ = app_metadata_service::upsert_value(&db.conn, GH_CLI_AUTO_IMPORTED_KEY, "1").await;

    Ok(Json(settings))
}

pub async fn update_github_accounts(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UpdateGitHubAccountsParams>,
) -> Result<Json<GitHubAccountsSettings>, AppCommandError> {
    let settings = params.settings;
    let db = &state.db;
    let serialized = serde_json::to_string(&settings).map_err(|e| {
        AppCommandError::invalid_input("Failed to serialize GitHub accounts")
            .with_detail(e.to_string())
    })?;

    app_metadata_service::upsert_value(&db.conn, GITHUB_ACCOUNTS_KEY, &serialized)
        .await
        .map_err(AppCommandError::from)?;

    Ok(Json(settings))
}

// ---------------------------------------------------------------------------
// GitHub token validation
// ---------------------------------------------------------------------------

pub async fn validate_github_token(
    Json(params): Json<ValidateGitHubTokenParams>,
) -> Result<Json<GitHubTokenValidation>, AppCommandError> {
    let result = vc_commands::validate_github_token(params.server_url, params.token).await?;
    Ok(Json(result))
}

/// Same request shape, different forge: GitLab takes a personal access token
/// (there is no `gh auth token` to lift one from) and reports its scopes on a
/// separate endpoint.
pub async fn validate_gitlab_token(
    Json(params): Json<ValidateGitHubTokenParams>,
) -> Result<Json<GitHubTokenValidation>, AppCommandError> {
    let result = vc_commands::validate_gitlab_token(params.server_url, params.token).await?;
    Ok(Json(result))
}

/// Same again for Gitea/Forgejo, which answers GitHub's `/user` shape behind a
/// `token` authorization header and reports no scopes at all.
pub async fn validate_gitea_token(
    Json(params): Json<ValidateGitHubTokenParams>,
) -> Result<Json<GitHubTokenValidation>, AppCommandError> {
    let result = vc_commands::validate_gitea_token(params.server_url, params.token).await?;
    Ok(Json(result))
}

/// CNB's OpenAPI lives on its own host and takes a `Bearer` token; the
/// response shape is CNB's own (`username`/`nickname`/`avatar`).
pub async fn validate_cnb_token(
    Json(params): Json<ValidateGitHubTokenParams>,
) -> Result<Json<GitHubTokenValidation>, AppCommandError> {
    let result = vc_commands::validate_cnb_token(params.server_url, params.token).await?;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// Keyring token management
// ---------------------------------------------------------------------------

pub async fn save_account_token(
    Json(params): Json<SaveAccountTokenParams>,
) -> Result<Json<()>, AppCommandError> {
    vc_commands::save_account_token(params.account_id, params.token).await?;
    Ok(Json(()))
}

pub async fn get_account_token(
    Json(params): Json<AccountIdParams>,
) -> Result<Json<Option<String>>, AppCommandError> {
    let result = vc_commands::get_account_token(params.account_id).await?;
    Ok(Json(result))
}

pub async fn delete_account_token(
    Json(params): Json<AccountIdParams>,
) -> Result<Json<()>, AppCommandError> {
    vc_commands::delete_account_token(params.account_id).await?;
    Ok(Json(()))
}
