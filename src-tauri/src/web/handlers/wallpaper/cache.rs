// Cache stats, targeted item deletion, upload, and safe deletion.

// ─── Cache statistics & cleanup ────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperCacheStats {
    pub transcode_files: usize,
    pub transcode_bytes: u64,
    pub scene_cache_files: usize,
    pub scene_cache_bytes: u64,
    pub thumb_files: usize,
    pub thumb_bytes: u64,
    pub active_jobs: usize,
}

fn dir_stats(dir: &Path) -> (usize, u64) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return (0, 0);
    };
    let mut count = 0usize;
    let mut bytes = 0u64;
    for item in rd.flatten() {
        if let Ok(meta) = item.metadata() {
            if meta.is_file() {
                count += 1;
                bytes = bytes.saturating_add(meta.len());
            }
        }
    }
    (count, bytes)
}

pub async fn wallpaper_cache_stats(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<WallpaperCacheStats>, AppCommandError> {
    let data_dir = state.data_dir.clone();
    let (tf, tb, sf, sb, hf, hb) = tokio::task::spawn_blocking(move || {
        let (tf, tb) = dir_stats(&transcoded_cache_dir(&data_dir));
        let (sf, sb) = dir_stats(&scene_cache_dir(&data_dir));
        let (hf, hb) = dir_stats(&thumbs_cache_dir(&data_dir));
        (tf, tb, sf, sb, hf, hb)
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;

    let active_jobs = transcode_jobs()
        .lock()
        .map(|m| m.values().filter(|j| j.status == "running").count())
        .unwrap_or(0);

    Ok(Json(WallpaperCacheStats {
        transcode_files: tf,
        transcode_bytes: tb,
        scene_cache_files: sf,
        scene_cache_bytes: sb,
        thumb_files: hf,
        thumb_bytes: hb,
        active_jobs,
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperCacheEntry {
    pub bucket: String,
    pub file_name: String,
    pub title: String,
    pub source_path: Option<String>,
    pub bytes: u64,
    pub modified_ms: u64,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperCacheClearParams {
    pub bucket: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperCacheDeleteItemParams {
    pub bucket: String,
    pub file_name: String,
}

fn cache_dir_for_bucket(data_dir: &Path, bucket: &str) -> Option<PathBuf> {
    match bucket {
        "transcoded" => Some(transcoded_cache_dir(data_dir)),
        "scene" => Some(scene_cache_dir(data_dir)),
        "thumbs" => Some(thumbs_cache_dir(data_dir)),
        _ => None,
    }
}

fn is_safe_cache_file_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
}

fn list_bucket_entries(dir: &Path, bucket: &str) -> Vec<WallpaperCacheEntry> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for entry in rd.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let file_name = entry.file_name().to_string_lossy().to_string();
        if file_name.ends_with(".meta.json") || file_name.starts_with(".tmp_") {
            continue;
        }
        let sidecar = dir.join(format!("{file_name}.meta.json"));
        let (title, source_path) = std::fs::read_to_string(&sidecar)
            .ok()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
            .map(|v| {
                let t = v
                    .get("title")
                    .and_then(|x| x.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| file_name.clone());
                let sp = v
                    .get("sourcePath")
                    .and_then(|x| x.as_str())
                    .map(|s| s.to_string());
                (t, sp)
            })
            .unwrap_or_else(|| (file_name.clone(), None));
        items.push(WallpaperCacheEntry {
            bucket: bucket.to_string(),
            file_name,
            title,
            source_path,
            bytes: meta.len(),
            modified_ms: modified_ms(&meta).unwrap_or(0),
        });
    }
    items.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms));
    items
}

pub async fn wallpaper_cache_list(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<WallpaperCacheEntry>>, AppCommandError> {
    let data_dir = state.data_dir.clone();
    let entries = tokio::task::spawn_blocking(move || {
        let mut all = Vec::new();
        all.extend(list_bucket_entries(&transcoded_cache_dir(&data_dir), "transcoded"));
        all.extend(list_bucket_entries(&scene_cache_dir(&data_dir), "scene"));
        all.extend(list_bucket_entries(&thumbs_cache_dir(&data_dir), "thumbs"));
        all
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(entries))
}

pub async fn wallpaper_cache_delete_item(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<WallpaperCacheDeleteItemParams>,
) -> Result<Json<WallpaperCacheStats>, AppCommandError> {
    let Some(dir) = cache_dir_for_bucket(&state.data_dir, params.bucket.trim()) else {
        return Err(AppCommandError::invalid_input("Invalid cache bucket"));
    };
    let name = params.file_name.trim().to_string();
    if !is_safe_cache_file_name(&name) {
        return Err(AppCommandError::invalid_input("Invalid cache file name"));
    }
    let target = dir.join(&name);
    let sidecar = dir.join(format!("{name}.meta.json"));
    let _ = tokio::fs::remove_file(&target).await;
    let _ = tokio::fs::remove_file(&sidecar).await;

    if params.bucket.trim() == "transcoded" {
        if let Ok(mut jobs) = transcode_jobs().lock() {
            jobs.retain(|_, j| j.file_name.as_deref() != Some(name.as_str()));
        }
    }

    wallpaper_cache_stats(Extension(state)).await
}

pub async fn wallpaper_cache_clear(
    Extension(state): Extension<Arc<AppState>>,
    params: Option<Json<WallpaperCacheClearParams>>,
) -> Result<Json<WallpaperCacheStats>, AppCommandError> {
    let bucket = params
        .and_then(|Json(p)| p.bucket)
        .unwrap_or_else(|| "all".to_string());
    let data_dir = state.data_dir.clone();
    tokio::task::spawn_blocking(move || {
        let dirs: Vec<PathBuf> = match bucket.as_str() {
            "transcoded" => vec![transcoded_cache_dir(&data_dir)],
            "scene" => vec![scene_cache_dir(&data_dir)],
            "thumbs" => vec![thumbs_cache_dir(&data_dir)],
            _ => vec![
                transcoded_cache_dir(&data_dir),
                scene_cache_dir(&data_dir),
                thumbs_cache_dir(&data_dir),
            ],
        };
        for dir in dirs {
            if let Ok(rd) = std::fs::read_dir(&dir) {
                for item in rd.flatten() {
                    let p = item.path();
                    if p.is_file() {
                        let _ = std::fs::remove_file(p);
                    }
                }
            }
        }
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;

    if let Ok(mut jobs) = transcode_jobs().lock() {
        jobs.retain(|_, j| j.status == "running");
    }

    wallpaper_cache_stats(Extension(state)).await
}

// ─── Safe delete (managed wallpaper directory only) ────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperPathParams {
    pub path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperDeleteResult {
    pub deleted: bool,
    pub path: String,
}

pub async fn wallpaper_delete(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<WallpaperPathParams>,
) -> Result<Json<WallpaperDeleteResult>, AppCommandError> {
    let raw_path = PathBuf::from(params.path.trim());
    let managed_root = default_upload_dir(&state.data_dir);
    let canon_managed = std::fs::canonicalize(&managed_root).map_err(AppCommandError::io)?;
    let canon_target = std::fs::canonicalize(&raw_path)
        .map_err(|_| AppCommandError::invalid_input("Wallpaper file does not exist"))?;

    if !canon_target.starts_with(&canon_managed) || canon_target == canon_managed {
        return Err(AppCommandError::permission_denied(
            "Only uploaded/managed wallpapers inside Codeg's wallpapers directory can be deleted",
        ));
    }
    if !canon_target.is_file() {
        return Err(AppCommandError::invalid_input(
            "Only individual wallpaper files can be deleted",
        ));
    }

    tokio::fs::remove_file(&canon_target)
        .await
        .map_err(AppCommandError::io)?;

    Ok(Json(WallpaperDeleteResult {
        deleted: true,
        path: canon_target.to_string_lossy().to_string(),
    }))
}

// ─── Streaming multipart upload ────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperUploadResult {
    pub path: String,
    pub file_name: String,
    pub bytes: u64,
}

fn sanitize_filename(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "wallpaper.mp4".to_string());
    let cleaned: String = base
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | '\0'))
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "wallpaper.mp4".to_string()
    } else {
        trimmed.to_string()
    }
}

pub async fn wallpaper_upload(
    Extension(state): Extension<Arc<AppState>>,
    mut multipart: Multipart,
) -> Result<Json<WallpaperUploadResult>, AppCommandError> {
    let target_dir = default_upload_dir(&state.data_dir);
    tokio::fs::create_dir_all(&target_dir)
        .await
        .map_err(AppCommandError::io)?;

    while let Some(mut field) = multipart.next_field().await.map_err(|e| {
        AppCommandError::invalid_input("Failed to read wallpaper upload stream")
            .with_detail(e.to_string())
    })? {
        if field.name() != Some("file") && field.file_name().is_none() {
            continue;
        }
        let orig_name = field.file_name().unwrap_or("wallpaper.mp4").to_string();
        let file_name = sanitize_filename(&orig_name);
        let ext = ext_lower(&file_name);
        if !(ext == "mpkg" || ext == "pkg" || is_video_ext(&ext) || is_image_ext(&ext)) {
            return Err(AppCommandError::invalid_input(
                "Unsupported wallpaper file type (supported: .mpkg, .pkg, .mp4, .webm, .mkv, .mov, .avi, .jpg, .png, .webp, .gif, .avif)",
            ));
        }

        let dest = target_dir.join(&file_name);
        let mut out = tokio::fs::File::create(&dest)
            .await
            .map_err(AppCommandError::io)?;
        let mut total_bytes: u64 = 0;
        while let Some(chunk) = field.chunk().await.map_err(|e| {
            AppCommandError::io_error("Interrupted while receiving wallpaper upload")
                .with_detail(e.to_string())
        })? {
            out.write_all(&chunk).await.map_err(AppCommandError::io)?;
            total_bytes += chunk.len() as u64;
        }
        out.flush().await.map_err(AppCommandError::io)?;

        let canonical = std::fs::canonicalize(&dest).unwrap_or(dest);
        return Ok(Json(WallpaperUploadResult {
            path: canonical.to_string_lossy().to_string(),
            file_name,
            bytes: total_bytes,
        }));
    }

    Err(AppCommandError::invalid_input(
        "No wallpaper file field found in multipart upload",
    ))
}

#[allow(dead_code)]
fn _touch_unused_std_time() {
    let _ = SystemTime::now();
}
