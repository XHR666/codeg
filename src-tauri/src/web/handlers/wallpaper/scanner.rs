// Wallpaper settings persistence, WS broadcast, and directory scanner.

fn default_upload_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("wallpapers")
}

fn thumbs_cache_dir(data_dir: &Path) -> PathBuf {
    default_upload_dir(data_dir).join(".thumbs")
}

fn transcoded_cache_dir(data_dir: &Path) -> PathBuf {
    default_upload_dir(data_dir).join(".transcoded")
}

fn scene_cache_dir(data_dir: &Path) -> PathBuf {
    default_upload_dir(data_dir).join(".scene-cache")
}

fn enforce_dir_budget(dir: &Path, max_files: usize, max_bytes: u64, protect: Option<&Path>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<(PathBuf, u64, u64)> = Vec::new();
    let mut total_bytes: u64 = 0;
    for item in rd.flatten() {
        let p = item.path();
        if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
            if name.starts_with('.') {
                continue;
            }
        }
        let Ok(meta) = item.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let mtime = modified_ms(&meta).unwrap_or(0);
        let len = meta.len();
        total_bytes = total_bytes.saturating_add(len);
        entries.push((p, mtime, len));
    }
    if entries.len() <= max_files && total_bytes <= max_bytes {
        return;
    }
    // Oldest first (LRU eviction)
    entries.sort_by_key(|(_, mtime, _)| *mtime);
    let mut count = entries.len();
    for (p, _, len) in entries {
        if count <= max_files && total_bytes <= max_bytes {
            break;
        }
        if protect.is_some_and(|prot| prot == p) {
            continue;
        }
        if std::fs::remove_file(&p).is_ok() {
            count = count.saturating_sub(1);
            total_bytes = total_bytes.saturating_sub(len);
        }
    }
}

/// Discover default wallpaper directories on first use:
/// 1. Optional `CODEG_WALLPAPER_DIR` environment variable (`:`-separated on Unix)
/// 2. Managed `$DATA_DIR/wallpapers`
/// 3. Standard user directories (`~/Wallpapers`, `~/Pictures/Wallpapers`) if present
fn discover_default_dirs(data_dir: &Path) -> Vec<String> {
    let mut dirs_out: Vec<String> = Vec::new();
    let mut push_if_new = |p: PathBuf| {
        if p.is_dir() {
            let s = p.to_string_lossy().to_string();
            if !dirs_out.iter().any(|existing| existing == &s) {
                dirs_out.push(s);
            }
        }
    };

    if let Some(env_dirs) = std::env::var_os("CODEG_WALLPAPER_DIR") {
        for dir in std::env::split_paths(&env_dirs) {
            if !dir.as_os_str().is_empty() {
                push_if_new(dir);
            }
        }
    }

    let managed = default_upload_dir(data_dir);
    let _ = std::fs::create_dir_all(&managed);
    push_if_new(managed);

    if let Some(home) = dirs::home_dir() {
        push_if_new(home.join("Wallpapers"));
        push_if_new(home.join("Pictures").join("Wallpapers"));
    }

    dirs_out
}

async fn load_settings(state: &AppState) -> WallpaperSettings {
    let stored = app_metadata_service::get_value(&state.db.conn, WALLPAPER_SETTINGS_KEY)
        .await
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<WallpaperSettings>(&raw).ok());

    match stored {
        Some(mut s) => {
            if s.directories.is_empty() {
                s.directories = discover_default_dirs(&state.data_dir);
            }
            if s.engine_mode != "native" && s.engine_mode != "external" {
                s.engine_mode = "native".to_string();
            }
            if !matches!(s.fit_mode.as_str(), "cover" | "contain" | "fill") {
                s.fit_mode = "cover".to_string();
            }
            s
        }
        None => WallpaperSettings {
            directories: discover_default_dirs(&state.data_dir),
            ..WallpaperSettings::default()
        },
    }
}

pub async fn wallpaper_get_settings(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<WallpaperSettings>, AppCommandError> {
    Ok(Json(load_settings(&state).await))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveWallpaperSettingsParams {
    pub settings: WallpaperSettings,
}

pub async fn wallpaper_save_settings(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SaveWallpaperSettingsParams>,
) -> Result<Json<WallpaperSettings>, AppCommandError> {
    let mut settings = params.settings;
    if settings.engine_mode != "native" && settings.engine_mode != "external" {
        settings.engine_mode = "native".to_string();
    }
    if !matches!(settings.fit_mode.as_str(), "cover" | "contain" | "fill") {
        settings.fit_mode = "cover".to_string();
    }
    settings.blur_global = settings.blur_global.clamp(0.0, 48.0);
    settings.blur_sidebar = settings.blur_sidebar.clamp(0.0, 48.0);
    settings.blur_header = settings.blur_header.clamp(0.0, 48.0);
    settings.blur_chat_card = settings.blur_chat_card.clamp(0.0, 48.0);
    settings.blur_modal = settings.blur_modal.clamp(0.0, 48.0);
    settings.fog_opacity = settings.fog_opacity.clamp(0.0, 0.75);
    settings.surface_opacity = settings.surface_opacity.clamp(0.15, 1.0);
    settings.dim_opacity = settings.dim_opacity.clamp(0.0, 0.85);
    settings.brightness = settings.brightness.clamp(0.2, 2.0);
    settings.saturation = settings.saturation.clamp(0.0, 2.0);
    settings.zoom = settings.zoom.clamp(0.5, 2.5);
    settings.pan_x = settings.pan_x.clamp(0.0, 100.0);
    settings.pan_y = settings.pan_y.clamp(0.0, 100.0);
    settings.volume = settings.volume.clamp(0.0, 1.0);
    settings.playback_rate = settings.playback_rate.clamp(0.25, 2.5);
    settings.res_max = match settings.res_max {
        0 | 1280 | 1920 | 2560 => settings.res_max,
        v => v.clamp(640, 3840),
    };
    settings.fps_cap = match settings.fps_cap {
        0 | 24 | 30 | 48 | 60 => settings.fps_cap,
        _ => 0,
    };
    settings.rotation_minutes = settings.rotation_minutes.clamp(1, 1440);
    settings.scene_fps_cap = settings.scene_fps_cap.clamp(15, 60);
    if settings.presets.len() > MAX_PRESETS {
        settings.presets.truncate(MAX_PRESETS);
    }

    let serialized = serde_json::to_string(&settings).map_err(|e| {
        AppCommandError::invalid_input("Failed to serialize wallpaper settings")
            .with_detail(e.to_string())
    })?;
    app_metadata_service::upsert_value(&state.db.conn, WALLPAPER_SETTINGS_KEY, &serialized)
        .await
        .map_err(AppCommandError::from)?;
    crate::web::event_bridge::emit_event(
        &state.emitter,
        WALLPAPER_SETTINGS_UPDATED_EVENT,
        &settings,
    );
    Ok(Json(settings))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperScanParams {
    #[serde(default)]
    pub directories: Option<Vec<String>>,
}

pub async fn wallpaper_scan(
    Extension(state): Extension<Arc<AppState>>,
    payload: Option<Json<WallpaperScanParams>>,
) -> Result<Json<WallpaperScanResult>, AppCommandError> {
    let settings = load_settings(&state).await;
    let dirs_to_scan = payload
        .and_then(|Json(p)| p.directories)
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| settings.directories.clone());
    let upload_dir = default_upload_dir(&state.data_dir);
    let _ = std::fs::create_dir_all(&upload_dir);
    let upload_dir_str = upload_dir.to_string_lossy().to_string();

    let result =
        tokio::task::spawn_blocking(move || scan_directories(&dirs_to_scan, &upload_dir_str))
            .await
            .map_err(|e| {
                AppCommandError::task_execution_failed("Wallpaper scan task failed")
                    .with_detail(e.to_string())
            })?;
    Ok(Json(result))
}

fn scan_directories(directories: &[String], upload_dir: &str) -> WallpaperScanResult {
    let mut items = Vec::new();
    let mut seen_paths = BTreeSet::new();
    let mut categories_set = BTreeSet::new();
    let managed_canon = std::fs::canonicalize(upload_dir).ok();

    for dir_str in directories {
        let root = PathBuf::from(dir_str.trim());
        if !root.is_dir() {
            continue;
        }
        let root_cat = root
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "Library".to_string());
        walk_wallpaper_dir(
            &root,
            &root,
            &root_cat,
            managed_canon.as_deref(),
            0,
            &mut seen_paths,
            &mut items,
        );
        if items.len() >= MAX_SCAN_ITEMS {
            break;
        }
    }

    for item in &items {
        categories_set.insert(item.category.clone());
    }
    items.sort_by(|a, b| {
        a.category
            .cmp(&b.category)
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });

    WallpaperScanResult {
        directories: directories.to_vec(),
        default_upload_dir: upload_dir.to_string(),
        ffmpeg_available: has_binary_in_path("ffmpeg"),
        ffprobe_available: has_binary_in_path("ffprobe"),
        categories: categories_set.into_iter().collect(),
        items,
    }
}

fn is_under_managed(path: &Path, managed_canon: Option<&Path>) -> bool {
    let Some(managed) = managed_canon else {
        return false;
    };
    path.starts_with(managed)
}

fn build_web_url(dir: &Path, rel_entry: &str) -> String {
    let canon_dir = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let dir_b64 = URL_SAFE_NO_PAD.encode(canon_dir.to_string_lossy().as_bytes());
    let clean_rel = rel_entry.trim_start_matches('/').replace('\\', "/");
    format!("/api/wallpaper/web/{dir_b64}/{clean_rel}")
}

fn walk_wallpaper_dir(
    root: &Path,
    dir: &Path,
    root_cat: &str,
    managed_canon: Option<&Path>,
    depth: usize,
    seen: &mut BTreeSet<String>,
    out: &mut Vec<WallpaperItem>,
) {
    if depth > MAX_SCAN_DEPTH || out.len() >= MAX_SCAN_ITEMS {
        return;
    }

    let project_json_path = dir.join("project.json");
    if project_json_path.is_file() {
        if let Some(item) =
            inspect_loose_project_dir(root, dir, root_cat, &project_json_path, managed_canon)
        {
            if seen.insert(item.path.clone()) {
                out.push(item);
            }
            return;
        }
    }

    if depth > 0 {
        let index_html = dir.join("index.html");
        if index_html.is_file() {
            if let Ok(meta) = std::fs::metadata(&index_html) {
                let canonical = std::fs::canonicalize(&index_html).unwrap_or(index_html);
                let canon_str = canonical.to_string_lossy().to_string();
                if seen.insert(canon_str.clone()) {
                    let title = dir
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| "Web Wallpaper".to_string());
                    let preview = find_sibling_preview(dir);
                    out.push(WallpaperItem {
                        id: canon_str.clone(),
                        title,
                        category: category_for_file(root, dir, root_cat),
                        kind: "web".to_string(),
                        container: "html".to_string(),
                        path: canon_str,
                        file_size: meta.len(),
                        managed: is_under_managed(&canonical, managed_canon),
                        needs_transcode: false,
                        media_entry: None,
                        preview_entry: preview,
                        scene_entry: None,
                        audio_entries: Vec::new(),
                        web_entry: Some("index.html".to_string()),
                        web_url: Some(build_web_url(dir, "index.html")),
                        modified_ms: modified_ms(&meta),
                    });
                    return;
                }
            }
        }
    }

    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        if out.len() >= MAX_SCAN_ITEMS {
            break;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            subdirs.push(path);
            continue;
        }
        if !meta.is_file() {
            continue;
        }
        let canonical = std::fs::canonicalize(&path).unwrap_or(path);
        let canon_str = canonical.to_string_lossy().to_string();
        if !seen.insert(canon_str.clone()) {
            continue;
        }
        let category = category_for_file(root, &canonical, root_cat);
        if let Some(item) =
            inspect_wallpaper_file(&canonical, &canon_str, &category, &meta, managed_canon)
        {
            out.push(item);
        }
    }
    for sub in subdirs {
        walk_wallpaper_dir(root, &sub, root_cat, managed_canon, depth + 1, seen, out);
    }
}

fn find_sibling_preview(dir: &Path) -> Option<String> {
    for candidate in [
        "preview.jpg",
        "preview.jpeg",
        "preview.png",
        "preview.webp",
        "preview.gif",
    ] {
        if dir.join(candidate).is_file() {
            return Some(candidate.to_string());
        }
    }
    None
}

fn category_for_file(root: &Path, file: &Path, root_cat: &str) -> String {
    if let Some(parent) = file.parent() {
        if parent == root {
            return root_cat.to_string();
        }
        if let Some(name) = parent.file_name().map(|n| n.to_string_lossy().to_string()) {
            if !name.is_empty() {
                return name;
            }
        }
    }
    root_cat.to_string()
}

fn is_video_ext(ext: &str) -> bool {
    matches!(ext, "mp4" | "webm" | "mov" | "m4v" | "mkv" | "avi" | "ogv")
}

fn is_transcodable_video_ext(ext: &str) -> bool {
    matches!(ext, "mkv" | "avi" | "mov")
}

fn is_image_ext(ext: &str) -> bool {
    matches!(ext, "jpg" | "jpeg" | "png" | "webp" | "gif" | "avif")
}

fn is_audio_ext(ext: &str) -> bool {
    matches!(ext, "mp3" | "ogg" | "wav" | "flac" | "m4a" | "aac")
}

fn ext_lower(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default()
}

fn modified_ms(meta: &std::fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
}

fn scan_item_cache() -> &'static Mutex<HashMap<(String, u64, u64), WallpaperItem>> {
    static CACHE: OnceLock<Mutex<HashMap<(String, u64, u64), WallpaperItem>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn classify_pkg_kind(
    table: &PkgTable,
    project: Option<&serde_json::Value>,
    video_entry: Option<String>,
    preview_entry: Option<String>,
) -> (String, Option<String>, Option<String>) {
    if let Some(vid) = video_entry {
        return ("video".to_string(), Some(vid), None);
    }

    let scene_pkg_entry = table
        .entries
        .iter()
        .find(|e| {
            let lower = e.name.to_ascii_lowercase();
            lower == "scene.pkg" || lower.ends_with("/scene.pkg")
        })
        .map(|e| e.name.clone());

    let scene_json_entry = table
        .entries
        .iter()
        .find(|e| {
            let lower = e.name.to_ascii_lowercase();
            lower == "scene.json" || lower.ends_with("/scene.json")
        })
        .map(|e| e.name.clone());

    let project_type_is_scene = project
        .and_then(|p| p.get("type").and_then(serde_json::Value::as_str))
        .is_some_and(|t| t.trim().eq_ignore_ascii_case("scene"));

    let project_file_is_scene = project
        .and_then(|p| p.get("file").and_then(serde_json::Value::as_str))
        .map(|f| f.trim().to_ascii_lowercase())
        .is_some_and(|f| f == "scene.json" || f.ends_with("/scene.json") || f.ends_with(".pkg"));

    let has_tex_assets = table.entries.iter().any(|e| ext_lower(&e.name) == "tex");
    let scene_entry = scene_pkg_entry.or(scene_json_entry);

    if scene_entry.is_some()
        || project_type_is_scene
        || project_file_is_scene
        || has_tex_assets
        || table.magic.starts_with("PKGV")
    {
        return ("scene".to_string(), scene_entry.clone(), scene_entry);
    }

    if let Some(prev) = preview_entry {
        return ("image".to_string(), Some(prev), None);
    }

    let any_img = table
        .entries
        .iter()
        .filter(|e| is_image_ext(&ext_lower(&e.name)))
        .max_by_key(|e| e.length)
        .map(|e| e.name.clone());
    ("image".to_string(), any_img, None)
}

fn inspect_wallpaper_file(
    path: &Path,
    canon_str: &str,
    category: &str,
    meta: &std::fs::Metadata,
    managed_canon: Option<&Path>,
) -> Option<WallpaperItem> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())?;
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "Wallpaper".to_string());
    let managed = is_under_managed(path, managed_canon);

    if ext == "mpkg" || ext == "pkg" {
        let mtime = modified_ms(meta).unwrap_or(0);
        let cache_key = (canon_str.to_string(), meta.len(), mtime);
        if let Ok(cache) = scan_item_cache().lock() {
            if let Some(cached) = cache.get(&cache_key) {
                let mut hit = cached.clone();
                hit.category = category.to_string();
                hit.managed = managed;
                return Some(hit);
            }
        }

        let table = parse_pkg_table(path)?;
        let project: Option<serde_json::Value> = table
            .entries
            .iter()
            .find(|e| e.name.eq_ignore_ascii_case("project.json"))
            .and_then(|e| read_pkg_entry_bytes(path, &table, e, MAX_PROJECT_JSON_BYTES))
            .and_then(|bytes| serde_json::from_slice(&bytes).ok());

        let title = project
            .as_ref()
            .and_then(|p| p.get("title").and_then(serde_json::Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| stem.clone());

        let project_file = project
            .as_ref()
            .and_then(|p| p.get("file").and_then(serde_json::Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let preview_entry = project
            .as_ref()
            .and_then(|p| p.get("preview").and_then(serde_json::Value::as_str))
            .and_then(|name| {
                table
                    .entries
                    .iter()
                    .find(|e| e.name.eq_ignore_ascii_case(name))
                    .map(|e| e.name.clone())
            })
            .or_else(|| {
                table
                    .entries
                    .iter()
                    .find(|e| {
                        let lower = e.name.to_ascii_lowercase();
                        lower.starts_with("preview.") && is_image_ext(&ext_lower(&lower))
                    })
                    .map(|e| e.name.clone())
            });

        let video_entry = project_file
            .filter(|f| is_video_ext(&ext_lower(f)))
            .and_then(|f| {
                table
                    .entries
                    .iter()
                    .find(|e| e.name.eq_ignore_ascii_case(f))
                    .map(|e| e.name.clone())
            })
            .or_else(|| {
                table
                    .entries
                    .iter()
                    .filter(|e| is_video_ext(&ext_lower(&e.name)))
                    .max_by_key(|e| e.length)
                    .map(|e| e.name.clone())
            });

        let audio_entries: Vec<String> = table
            .entries
            .iter()
            .filter(|e| is_audio_ext(&ext_lower(&e.name)))
            .map(|e| e.name.clone())
            .collect();

        let (kind, media_entry, scene_entry) = classify_pkg_kind(
            &table,
            project.as_ref(),
            video_entry,
            preview_entry.clone(),
        );

        let item = WallpaperItem {
            id: canon_str.to_string(),
            title,
            category: category.to_string(),
            kind,
            container: ext,
            path: canon_str.to_string(),
            file_size: meta.len(),
            managed,
            needs_transcode: false,
            media_entry,
            preview_entry,
            scene_entry,
            audio_entries,
            web_entry: None,
            web_url: None,
            modified_ms: modified_ms(meta),
        };

        if let Ok(mut cache) = scan_item_cache().lock() {
            if cache.len() >= 1024 {
                cache.clear();
            }
            cache.insert(cache_key, item.clone());
        }

        return Some(item);
    }

    if is_video_ext(&ext) {
        return Some(WallpaperItem {
            id: canon_str.to_string(),
            title: stem,
            category: category.to_string(),
            kind: "video".to_string(),
            container: "file".to_string(),
            path: canon_str.to_string(),
            file_size: meta.len(),
            managed,
            needs_transcode: is_transcodable_video_ext(&ext),
            media_entry: None,
            preview_entry: None,
            scene_entry: None,
            audio_entries: Vec::new(),
            web_entry: None,
            web_url: None,
            modified_ms: modified_ms(meta),
        });
    }

    if is_image_ext(&ext) {
        return Some(WallpaperItem {
            id: canon_str.to_string(),
            title: stem,
            category: category.to_string(),
            kind: "image".to_string(),
            container: "file".to_string(),
            path: canon_str.to_string(),
            file_size: meta.len(),
            managed,
            needs_transcode: false,
            media_entry: None,
            preview_entry: None,
            scene_entry: None,
            audio_entries: Vec::new(),
            web_entry: None,
            web_url: None,
            modified_ms: modified_ms(meta),
        });
    }

    None
}

fn inspect_loose_project_dir(
    root: &Path,
    dir: &Path,
    root_cat: &str,
    project_json_path: &Path,
    managed_canon: Option<&Path>,
) -> Option<WallpaperItem> {
    let raw = std::fs::read_to_string(project_json_path).ok()?;
    let project: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let title = project
        .get("title")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| dir.file_name().map(|n| n.to_string_lossy().to_string()))
        .unwrap_or_else(|| "Wallpaper".to_string());

    let project_file = project
        .get("file")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let preview_rel = project
        .get("preview")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && dir.join(s).is_file())
        .map(String::from)
        .or_else(|| find_sibling_preview(dir));

    let category = category_for_file(root, dir, root_cat);

    let scene_pkg = dir.join("scene.pkg");
    if scene_pkg.is_file() {
        let canonical = std::fs::canonicalize(&scene_pkg).unwrap_or(scene_pkg);
        let canon_str = canonical.to_string_lossy().to_string();
        let meta = std::fs::metadata(&canonical).ok()?;
        return Some(WallpaperItem {
            id: canon_str.clone(),
            title,
            category,
            kind: "scene".to_string(),
            container: "pkg".to_string(),
            path: canon_str,
            file_size: meta.len(),
            managed: is_under_managed(&canonical, managed_canon),
            needs_transcode: false,
            media_entry: None,
            preview_entry: preview_rel,
            scene_entry: None,
            audio_entries: Vec::new(),
            web_entry: None,
            web_url: None,
            modified_ms: modified_ms(&meta),
        });
    }

    if let Some(rel) = project_file {
        let target = dir.join(rel);
        if target.is_file() {
            let ext = ext_lower(rel);
            let canonical = std::fs::canonicalize(&target).unwrap_or(target);
            let canon_str = canonical.to_string_lossy().to_string();
            let meta = std::fs::metadata(&canonical).ok()?;
            let kind = if is_video_ext(&ext) {
                "video"
            } else if is_image_ext(&ext) {
                "image"
            } else if ext == "html" || ext == "htm" {
                "web"
            } else {
                return None;
            };
            return Some(WallpaperItem {
                id: canon_str.clone(),
                title,
                category,
                kind: kind.to_string(),
                container: if kind == "web" { "html" } else { "file" }.to_string(),
                path: canon_str,
                file_size: meta.len(),
                managed: is_under_managed(&canonical, managed_canon),
                needs_transcode: kind == "video" && is_transcodable_video_ext(&ext),
                media_entry: None,
                preview_entry: preview_rel,
                scene_entry: None,
                audio_entries: Vec::new(),
                web_entry: (kind == "web").then(|| rel.to_string()),
                web_url: (kind == "web").then(|| build_web_url(dir, rel)),
                modified_ms: modified_ms(&meta),
            });
        }
    }
    None
}

