// Zero-copy HTTP 206 streaming, thumbnails, and static Web wallpaper serving.

// ─── Zero-copy HTTP Range 206 streaming ────────────────────────────────────

#[derive(Deserialize)]
pub struct WallpaperStreamQuery {
    pub path: String,
    #[serde(default)]
    pub entry: Option<String>,
    #[serde(default)]
    pub token: Option<String>,
    /// When truthy (`raw=1` / `raw=true`), streams the raw `.mpkg`/`.pkg` container
    /// verbatim without carving embedded `.tex` assets (required by WebGL scene parsers).
    #[serde(default)]
    pub raw: Option<String>,
}

fn is_truthy_flag(val: Option<&str>) -> bool {
    matches!(
        val.map(|s| s.trim().to_ascii_lowercase()).as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

fn is_path_within_allowed_dirs(target: &Path, allowed_dirs: &[String], data_dir: &Path) -> bool {
    let Ok(canon_target) = std::fs::canonicalize(target) else {
        return false;
    };
    let mut roots: Vec<PathBuf> = allowed_dirs.iter().map(PathBuf::from).collect();
    roots.push(default_upload_dir(data_dir));
    for root in roots {
        if let Ok(canon_root) = std::fs::canonicalize(&root) {
            if canon_target.starts_with(&canon_root) {
                return true;
            }
        }
    }
    false
}

fn content_type_for_name(name: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    let ext = if lower.contains('.') {
        ext_lower(&lower)
    } else {
        lower
    };
    match ext.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "ogv" => "video/ogg",
        "gif" => "image/gif",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "m4a" | "aac" => "audio/mp4",
        "json" => "application/json; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "wasm" => "application/wasm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        _ => "application/octet-stream",
    }
}

fn parse_byte_range(header_val: &str, total_len: u64) -> Option<(u64, u64)> {
    let raw = header_val.trim().strip_prefix("bytes=")?;
    let first = raw.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;
    if total_len == 0 {
        return None;
    }
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, total_len - 1));
    }
    let start: u64 = start_s.parse().ok()?;
    if start >= total_len {
        return None;
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        end_s.parse::<u64>().ok()?.min(total_len - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

async fn stream_file_slice(
    file_path: &Path,
    slice_start: u64,
    slice_len: u64,
    mime: &'static str,
    headers: &HeaderMap,
) -> Response {
    let range_header = headers.get(header::RANGE).and_then(|v| v.to_str().ok());

    let (status, rel_start, rel_end) = if let Some(rh) = range_header {
        match parse_byte_range(rh, slice_len) {
            Some((s, e)) => (StatusCode::PARTIAL_CONTENT, s, e),
            None => {
                return (
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    [(
                        header::CONTENT_RANGE,
                        HeaderValue::from_str(&format!("bytes */{slice_len}"))
                            .unwrap_or_else(|_| HeaderValue::from_static("bytes */0")),
                    )],
                    "Requested range not satisfiable",
                )
                    .into_response();
            }
        }
    } else if slice_len == 0 {
        return (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, HeaderValue::from_static(mime)),
                (header::ACCEPT_RANGES, HeaderValue::from_static("bytes")),
                (header::CONTENT_LENGTH, HeaderValue::from_static("0")),
            ],
            Body::empty(),
        )
            .into_response();
    } else {
        (StatusCode::OK, 0, slice_len - 1)
    };

    let content_len = rel_end - rel_start + 1;
    let abs_seek = slice_start + rel_start;

    let Ok(mut file) = tokio::fs::File::open(file_path).await else {
        return (StatusCode::NOT_FOUND, "Unable to open wallpaper file").into_response();
    };
    if file.seek(SeekFrom::Start(abs_seek)).await.is_err() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to seek wallpaper file",
        )
            .into_response();
    }

    let stream = ReaderStream::with_capacity(file.take(content_len), 64 * 1024);
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, content_len.to_string())
        .header(header::CACHE_CONTROL, "private, max-age=3600");

    if status == StatusCode::PARTIAL_CONTENT {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!("bytes {rel_start}-{rel_end}/{slice_len}"),
        );
    }

    builder
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub async fn wallpaper_stream(
    Extension(state): Extension<Arc<AppState>>,
    Extension(web_auth): Extension<WebAuth>,
    headers: HeaderMap,
    Query(query): Query<WallpaperStreamQuery>,
) -> Response {
    if !verify_stream_token(&state, &web_auth, &headers, query.token.as_deref()).await {
        return (StatusCode::UNAUTHORIZED, "Invalid or missing token").into_response();
    }

    let settings = load_settings(&state).await;
    let raw_path = PathBuf::from(query.path.trim());
    if !is_path_within_allowed_dirs(&raw_path, &settings.directories, &state.data_dir) {
        return (
            StatusCode::FORBIDDEN,
            "Path is outside configured wallpaper directories",
        )
            .into_response();
    }

    let ext = ext_lower(&raw_path.to_string_lossy());

    let raw_container = is_truthy_flag(query.raw.as_deref());

    // Special case: scene.pkg or .mpkg scene without explicit entry -> carve TEX video/main image
    // (skipped when ?raw=1 so client-side WebGL scene renderers receive the intact PKGM/PKGV archive).
    if !raw_container
        && (ext == "pkg" || ext == "mpkg")
        && query
            .entry
            .as_deref()
            .map(|s| {
                s.trim().is_empty()
                    || s.eq_ignore_ascii_case("scene.pkg")
                    || s.ends_with("/scene.pkg")
                    || s.eq_ignore_ascii_case("scene.json")
                    || s.ends_with("/scene.json")
            })
            .unwrap_or(true)
    {
        let p_clone = raw_path.clone();
        let data_dir = state.data_dir.clone();
        let carved = tokio::task::spawn_blocking(move || {
            extract_scene_asset_to_cache(&p_clone, &data_dir, true)
                .or_else(|| extract_scene_asset_to_cache(&p_clone, &data_dir, false))
        })
        .await
        .ok()
        .flatten();
        if let Some((cached_file, mime)) = carved {
            if let Ok(meta) = tokio::fs::metadata(&cached_file).await {
                return stream_file_slice(&cached_file, 0, meta.len(), mime, &headers).await;
            }
        }
    }

    if let Some(entry_name) = query
        .entry
        .as_deref()
        .filter(|s| !raw_container && !s.trim().is_empty())
    {
        if ext == "mpkg" || ext == "pkg" {
            let p_clone = raw_path.clone();
            let e_clone = entry_name.to_string();
            let resolved = tokio::task::spawn_blocking(move || {
                let table = parse_pkg_table(&p_clone)?;
                let entry = table
                    .entries
                    .iter()
                    .find(|e| e.name == e_clone)
                    .or_else(|| {
                        table
                            .entries
                            .iter()
                            .find(|e| e.name.eq_ignore_ascii_case(&e_clone))
                    })?;
                let abs_start = table.data_start.checked_add(entry.offset)?;
                Some((abs_start, entry.length, content_type_for_name(&entry.name)))
            })
            .await
            .ok()
            .flatten();

            return match resolved {
                Some((start, len, mime)) => {
                    stream_file_slice(&raw_path, start, len, mime, &headers).await
                }
                None => {
                    (StatusCode::NOT_FOUND, "Wallpaper archive entry not found").into_response()
                }
            };
        } else if let Some(parent) = raw_path.parent() {
            let sibling = parent.join(entry_name);
            if sibling.is_file()
                && is_path_within_allowed_dirs(&sibling, &settings.directories, &state.data_dir)
            {
                if let Ok(meta) = tokio::fs::metadata(&sibling).await {
                    let mime = content_type_for_name(entry_name);
                    return stream_file_slice(&sibling, 0, meta.len(), mime, &headers).await;
                }
            }
        }
    }

    let Ok(meta) = tokio::fs::metadata(&raw_path).await else {
        return (StatusCode::NOT_FOUND, "Wallpaper file not found").into_response();
    };
    if !meta.is_file() {
        return (StatusCode::BAD_REQUEST, "Target path is not a file").into_response();
    }
    let mime = content_type_for_name(&raw_path.to_string_lossy());
    stream_file_slice(&raw_path, 0, meta.len(), mime, &headers).await
}

// ─── Thumbnail generator (mpkg preview / TEX main frame / image / ffmpeg) ──

pub async fn wallpaper_thumb(
    Extension(state): Extension<Arc<AppState>>,
    Extension(web_auth): Extension<WebAuth>,
    headers: HeaderMap,
    Query(query): Query<WallpaperStreamQuery>,
) -> Response {
    if !verify_stream_token(&state, &web_auth, &headers, query.token.as_deref()).await {
        return (StatusCode::UNAUTHORIZED, "Invalid or missing token").into_response();
    }

    let settings = load_settings(&state).await;
    let raw_path = PathBuf::from(query.path.trim());
    if !is_path_within_allowed_dirs(&raw_path, &settings.directories, &state.data_dir) {
        return (
            StatusCode::FORBIDDEN,
            "Path is outside configured wallpaper directories",
        )
            .into_response();
    }

    let ext = ext_lower(&raw_path.to_string_lossy());

    // 1. Explicit preview entry inside .mpkg/.pkg or sibling file in loose folder
    if let Some(entry_name) = query.entry.as_deref().filter(|s| !s.trim().is_empty()) {
        if ext == "mpkg" || ext == "pkg" {
            let p_clone = raw_path.clone();
            let e_clone = entry_name.to_string();
            let extracted = tokio::task::spawn_blocking(move || {
                let table = parse_pkg_table(&p_clone)?;
                let entry = table
                    .entries
                    .iter()
                    .find(|e| e.name.eq_ignore_ascii_case(&e_clone))?;
                let bytes = read_pkg_entry_bytes(&p_clone, &table, entry, MAX_THUMB_EMBED_BYTES)?;
                Some((bytes, content_type_for_name(&entry.name)))
            })
            .await
            .ok()
            .flatten();

            if let Some((bytes, mime)) = extracted {
                return Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, mime)
                    .header(header::CACHE_CONTROL, "private, max-age=86400")
                    .body(Body::from(bytes))
                    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
            }
        } else if let Some(parent) = raw_path.parent() {
            let sibling = parent.join(entry_name);
            if sibling.is_file()
                && is_path_within_allowed_dirs(&sibling, &settings.directories, &state.data_dir)
            {
                if let Ok(bytes) = tokio::fs::read(&sibling).await {
                    let mime = content_type_for_name(entry_name);
                    return Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, mime)
                        .header(header::CACHE_CONTROL, "private, max-age=86400")
                        .body(Body::from(bytes))
                        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
                }
            }
        }
    }

    // 2. Archive without explicit preview: carve TEX main image (scene.pkg / .mpkg)
    if ext == "mpkg" || ext == "pkg" {
        let p_clone = raw_path.clone();
        let data_dir = state.data_dir.clone();
        let carved = tokio::task::spawn_blocking(move || {
            extract_scene_asset_to_cache(&p_clone, &data_dir, false)
        })
        .await
        .ok()
        .flatten();
        if let Some((img_path, mime)) = carved {
            return serve_image_thumb(&img_path, &mime, &state.data_dir).await;
        }
    }

    // 3. Direct image wallpaper (downscale oversized files >512 KiB into cached JPEG thumbs)
    if is_image_ext(&ext) {
        let mime = content_type_for_name(&raw_path.to_string_lossy());
        return serve_image_thumb(&raw_path, mime, &state.data_dir).await;
    }

    // 4. Video file: cached ffmpeg frame grab
    if is_video_ext(&ext) {
        let Ok(meta) = tokio::fs::metadata(&raw_path).await else {
            return (StatusCode::NOT_FOUND, "Video not found").into_response();
        };
        let canon = std::fs::canonicalize(&raw_path).unwrap_or_else(|_| raw_path.clone());
        let key_material = format!(
            "{}:{}:{}",
            canon.to_string_lossy(),
            meta.len(),
            modified_ms(&meta).unwrap_or(0)
        );
        let cache_dir = thumbs_cache_dir(&state.data_dir);
        let _ = tokio::fs::create_dir_all(&cache_dir).await;
        let thumb_path = cache_dir.join(format!("{}.jpg", sha256_hex(key_material.as_bytes())));

        if !thumb_path.is_file() {
            if !has_binary_in_path("ffmpeg") {
                return (StatusCode::NOT_FOUND, "Thumbnail unavailable (ffmpeg not installed)")
                    .into_response();
            }
            let tmp_path = cache_dir.join(format!(
                "{}.tmp.jpg",
                sha256_hex(key_material.as_bytes())
            ));
            let ok = run_ffmpeg_thumb(&canon, &tmp_path, "00:00:01").await
                || run_ffmpeg_thumb(&canon, &tmp_path, "00:00:00").await;
            if ok && tmp_path.is_file() {
                let _ = tokio::fs::rename(&tmp_path, &thumb_path).await;
                let dir_clone = cache_dir.clone();
                let prot_clone = thumb_path.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    enforce_dir_budget(&dir_clone, 400, 128 * 1024 * 1024, Some(&prot_clone));
                })
                .await;
            } else {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return (StatusCode::NOT_FOUND, "Unable to generate video thumbnail")
                    .into_response();
            }
        }

        if let Ok(bytes) = tokio::fs::read(&thumb_path).await {
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "image/jpeg")
                .header(header::CACHE_CONTROL, "private, max-age=86400")
                .body(Body::from(bytes))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
        }
    }

    (StatusCode::NOT_FOUND, "Thumbnail not available").into_response()
}

static THUMB_SEMAPHORE: OnceLock<tokio::sync::Semaphore> = OnceLock::new();

fn thumb_semaphore() -> &'static tokio::sync::Semaphore {
    THUMB_SEMAPHORE.get_or_init(|| tokio::sync::Semaphore::new(2))
}

const THUMB_DOWNSCALE_THRESHOLD_BYTES: u64 = 512 * 1024;

/// Downscale oversized PNG/JPG/WebP scene previews or direct images (>512 KiB)
/// into a compact 480px JPEG thumbnail cached under `.thumbs/`.
async fn serve_image_thumb(
    src_path: &Path,
    fallback_mime: &str,
    data_dir: &Path,
) -> Response {
    let Ok(meta) = tokio::fs::metadata(src_path).await else {
        return (StatusCode::NOT_FOUND, "Image not found").into_response();
    };
    let should_resize = meta.len() > THUMB_DOWNSCALE_THRESHOLD_BYTES
        && !fallback_mime.contains("gif")
        && has_binary_in_path("ffmpeg");

    if should_resize {
        let canon = std::fs::canonicalize(src_path).unwrap_or_else(|_| src_path.to_path_buf());
        let key_material = format!(
            "img:{}:{}:{}",
            canon.to_string_lossy(),
            meta.len(),
            modified_ms(&meta).unwrap_or(0)
        );
        let cache_dir = thumbs_cache_dir(data_dir);
        let _ = tokio::fs::create_dir_all(&cache_dir).await;
        let hash = sha256_hex(key_material.as_bytes());
        let thumb_path = cache_dir.join(format!("img_{hash}.jpg"));
        if !thumb_path.is_file() {
            let tmp_path = cache_dir.join(format!("img_{hash}.tmp.jpg"));
            if run_ffmpeg_image_thumb(&canon, &tmp_path).await && tmp_path.is_file() {
                let _ = tokio::fs::rename(&tmp_path, &thumb_path).await;
                let dir_clone = cache_dir.clone();
                let prot_clone = thumb_path.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    enforce_dir_budget(&dir_clone, 400, 128 * 1024 * 1024, Some(&prot_clone));
                })
                .await;
            } else {
                let _ = tokio::fs::remove_file(&tmp_path).await;
            }
        }
        if let Ok(bytes) = tokio::fs::read(&thumb_path).await {
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "image/jpeg")
                .header(header::CACHE_CONTROL, "private, max-age=86400")
                .body(Body::from(bytes))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
        }
    }

    if let Ok(bytes) = tokio::fs::read(src_path).await {
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, fallback_mime)
            .header(header::CACHE_CONTROL, "private, max-age=86400")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    }
    (StatusCode::NOT_FOUND, "Image not found").into_response()
}

async fn run_ffmpeg_image_thumb(src: &Path, dst: &Path) -> bool {
    let Ok(_permit) = thumb_semaphore().acquire().await else {
        return false;
    };
    let status = tokio::process::Command::new("ffmpeg")
        .arg("-hide_banner")
        .arg("-loglevel")
        .arg("error")
        .arg("-y")
        .arg("-threads")
        .arg("1")
        .arg("-i")
        .arg(src)
        .arg("-frames:v")
        .arg("1")
        .arg("-vf")
        .arg("scale='min(480,iw)':-2")
        .arg("-q:v")
        .arg("5")
        .arg(dst)
        .status()
        .await;
    matches!(status, Ok(s) if s.success())
}

async fn run_ffmpeg_thumb(src: &Path, dst: &Path, seek: &str) -> bool {
    let Ok(_permit) = thumb_semaphore().acquire().await else {
        return false;
    };
    let status = tokio::process::Command::new("ffmpeg")
        .arg("-hide_banner")
        .arg("-loglevel")
        .arg("error")
        .arg("-y")
        .arg("-threads")
        .arg("1")
        .arg("-ss")
        .arg(seek)
        .arg("-i")
        .arg(src)
        .arg("-frames:v")
        .arg("1")
        .arg("-vf")
        .arg("scale=480:-2")
        .arg("-q:v")
        .arg("4")
        .arg(dst)
        .status()
        .await;
    matches!(status, Ok(s) if s.success())
}

// ─── HTML Web wallpaper static server ──────────────────────────────────────

#[derive(Deserialize, Default)]
pub struct WallpaperWebQuery {
    #[serde(default)]
    pub token: Option<String>,
}

fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    for pair in raw.split(';') {
        if let Some((k, v)) = pair.trim().split_once('=') {
            if k.trim() == name {
                let val = v.trim();
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

fn sanitize_rel_subpath(rel: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if out.as_os_str().is_empty() {
        return None;
    }
    Some(out)
}

pub async fn wallpaper_web(
    Extension(state): Extension<Arc<AppState>>,
    Extension(web_auth): Extension<WebAuth>,
    headers: HeaderMap,
    AxumPath((root_b64, rel_path)): AxumPath<(String, String)>,
    Query(query): Query<WallpaperWebQuery>,
) -> Response {
    let cookie_tok = cookie_value(&headers, WP_WEB_COOKIE_NAME);
    let candidate_tok = query.token.as_deref().or(cookie_tok.as_deref());
    if !verify_stream_token(&state, &web_auth, &headers, candidate_tok).await {
        return (StatusCode::UNAUTHORIZED, "Invalid or missing token").into_response();
    }

    let Ok(dir_bytes) = URL_SAFE_NO_PAD.decode(root_b64.as_bytes()) else {
        return (StatusCode::BAD_REQUEST, "Invalid web wallpaper root").into_response();
    };
    let Ok(dir_str) = String::from_utf8(dir_bytes) else {
        return (StatusCode::BAD_REQUEST, "Invalid web wallpaper path encoding").into_response();
    };
    let base_dir = PathBuf::from(dir_str);
    let settings = load_settings(&state).await;
    if !is_path_within_allowed_dirs(&base_dir, &settings.directories, &state.data_dir) {
        return (
            StatusCode::FORBIDDEN,
            "Web wallpaper directory is outside configured directories",
        )
            .into_response();
    }
    let Some(clean_rel) = sanitize_rel_subpath(&rel_path) else {
        return (StatusCode::BAD_REQUEST, "Invalid relative asset path").into_response();
    };
    let Ok(canon_base) = std::fs::canonicalize(&base_dir) else {
        return (StatusCode::NOT_FOUND, "Web wallpaper root not found").into_response();
    };
    let candidate = canon_base.join(clean_rel);
    let Ok(canon_target) = std::fs::canonicalize(&candidate) else {
        return (StatusCode::NOT_FOUND, "Web wallpaper asset not found").into_response();
    };
    if !canon_target.starts_with(&canon_base) || !canon_target.is_file() {
        return (StatusCode::FORBIDDEN, "Asset escapes web wallpaper root").into_response();
    }

    let Ok(bytes) = tokio::fs::read(&canon_target).await else {
        return (StatusCode::NOT_FOUND, "Unable to read web wallpaper asset").into_response();
    };
    let mime = content_type_for_name(&canon_target.to_string_lossy());
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "private, max-age=300");

    if let Some(qt) = query.token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if !qt.contains(';') && !qt.contains('\r') && !qt.contains('\n') {
            builder = builder.header(
                header::SET_COOKIE,
                format!("{WP_WEB_COOKIE_NAME}={qt}; Path=/api/wallpaper/web/; HttpOnly; SameSite=Lax; Max-Age=86400"),
            );
        }
    }

    builder
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

