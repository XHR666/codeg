// ffprobe compatibility probe and detached single-flight ffmpeg transcoding.

// ─── Materialize archive video entry to seekable temp file for ffprobe/ffmpeg ──

fn materialize_video_source(
    raw_path: &Path,
    entry: Option<&str>,
    data_dir: &Path,
) -> Option<(PathBuf, String)> {
    let canon = std::fs::canonicalize(raw_path).ok()?;
    let meta = std::fs::metadata(&canon).ok()?;
    let ext = ext_lower(&canon.to_string_lossy());
    let sig = format!(
        "{}:{}:{}:{}",
        canon.to_string_lossy(),
        meta.len(),
        modified_ms(&meta).unwrap_or(0),
        entry.unwrap_or("")
    );

    if ext == "mpkg" || ext == "pkg" {
        if let Some(entry_name) = entry.filter(|s| !s.trim().is_empty()) {
            let lower_entry = entry_name.to_ascii_lowercase();
            if lower_entry != "scene.pkg"
                && !lower_entry.ends_with("/scene.pkg")
                && lower_entry != "scene.json"
                && !lower_entry.ends_with("/scene.json")
            {
                let cache_dir = scene_cache_dir(data_dir);
                let _ = std::fs::create_dir_all(&cache_dir);
                let e_ext = ext_lower(entry_name);
                let out_ext = if is_video_ext(&e_ext) { e_ext } else { "mp4".to_string() };
                let out_path = cache_dir.join(format!(
                    "src_{}.{}",
                    &sha256_hex(sig.as_bytes())[..20],
                    out_ext
                ));
                if !out_path.is_file() {
                    let table = parse_pkg_table(&canon)?;
                    let pkg_entry = table
                        .entries
                        .iter()
                        .find(|e| e.name.eq_ignore_ascii_case(entry_name))?;
                    let abs_start = table.data_start.checked_add(pkg_entry.offset)?;
                    let mut src_f = File::open(&canon).ok()?;
                    src_f.seek(SeekFrom::Start(abs_start)).ok()?;
                    let tmp_path = cache_dir.join(format!(
                        ".tmp_src_{}.{}",
                        &sha256_hex(sig.as_bytes())[..20],
                        out_ext
                    ));
                    let mut dst_f = File::create(&tmp_path).ok()?;
                    let mut limited = src_f.take(pkg_entry.length);
                    std::io::copy(&mut limited, &mut dst_f).ok()?;
                    let _ = std::fs::rename(&tmp_path, &out_path);
                    enforce_dir_budget(&cache_dir, 16, MAX_SCENE_CACHE_BYTES, Some(&out_path));
                }
                return Some((out_path, sig));
            }
        }
        // Embedded TEX video inside scene.pkg / .mpkg
        let (carved, _) = extract_scene_asset_to_cache(&canon, data_dir, true)?;
        return Some((carved, sig));
    }

    Some((canon, sig))
}

// ─── ffprobe media probe & browser-compatibility gate ──────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperProbeResult {
    pub ffprobe_available: bool,
    pub ffmpeg_available: bool,
    pub width: u32,
    pub height: u32,
    pub fps: f32,
    pub duration_sec: f64,
    pub video_codec: String,
    pub video_profile: String,
    pub audio_codec: String,
    pub container: String,
    pub browser_playable: bool,
    pub needs_transcode: bool,
    pub reason: String,
    pub recommended_max_width: u32,
    pub recommended_fps_cap: u32,
    pub cache_key: String,
    pub cached_ready: bool,
    pub cached_path: Option<String>,
    pub active_job: Option<TranscodeJobSnapshot>,
}

fn parse_fraction(raw: &str) -> f32 {
    let trimmed = raw.trim();
    if let Some((a, b)) = trimmed.split_once('/') {
        let num: f32 = a.trim().parse().unwrap_or(0.0);
        let den: f32 = b.trim().parse().unwrap_or(1.0);
        if den > 0.0 {
            return num / den;
        }
    }
    trimmed.parse().unwrap_or(0.0)
}

fn parse_kv_lines(raw: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in raw.lines() {
        if let Some((k, v)) = line.split_once('=') {
            let key = k.trim().to_string();
            let val = v.trim().to_string();
            if !key.is_empty() && !map.contains_key(&key) {
                map.insert(key, val);
            }
        }
    }
    map
}

fn compute_transcode_key(source_sig: &str, max_width: u32, fps_cap: u32) -> String {
    let raw = format!("{source_sig}|w:{max_width}|fps:{fps_cap}|v2");
    sha256_hex(raw.as_bytes())[..20].to_string()
}

fn transcode_output_path(data_dir: &Path, key: &str) -> PathBuf {
    transcoded_cache_dir(data_dir).join(format!("tc_{key}.mp4"))
}

fn evaluate_browser_compatibility(
    video_codec: &str,
    video_profile: &str,
    audio_codec: &str,
    container: &str,
) -> (bool, String) {
    let vc = video_codec.to_ascii_lowercase();
    let vp = video_profile.to_ascii_lowercase();
    let ac = audio_codec.to_ascii_lowercase();
    let ct = container.to_ascii_lowercase();

    if vc.is_empty() {
        return (true, "probe unavailable; using direct stream".to_string());
    }
    if vc == "hevc" || vc == "h265" {
        if vp.contains("main 10") || vp.contains("main10") {
            return (false, "HEVC Main10 (10-bit) requires H.264 transcode".to_string());
        }
        return (false, "HEVC/H.265 transcoded for broad browser support".to_string());
    }
    if vc == "h264"
        && (vp.contains("high 10")
            || vp.contains("high 4:2:2")
            || vp.contains("high 4:4:4")
            || vp.contains("10"))
    {
        return (false, format!("H.264 {video_profile} (10-bit) requires 8-bit yuv420p transcode"));
    }
    if !matches!(vc.as_str(), "h264" | "vp8" | "vp9" | "av1") {
        return (false, format!("Unsupported video codec: {video_codec}"));
    }
    if vc == "h264" && ac == "opus" && !ct.contains("webm") && !ct.contains("matroska") {
        return (false, "MP4 with H.264+Opus requires AAC audio transcode".to_string());
    }
    if !ac.is_empty() && !matches!(ac.as_str(), "aac" | "mp3" | "opus" | "vorbis" | "flac") {
        return (false, format!("Unsupported audio codec: {audio_codec}"));
    }
    if !ct.is_empty()
        && !ct.contains("mp4")
        && !ct.contains("mov")
        && !ct.contains("webm")
        && !ct.contains("m4v")
    {
        return (false, format!("Container '{container}' requires MP4 remux/transcode"));
    }
    (true, "Direct browser playback supported".to_string())
}

#[derive(Debug, Clone)]
struct ProbeMediaMeta {
    width: u32,
    height: u32,
    fps: f32,
    duration_sec: f64,
    video_codec: String,
    video_profile: String,
    audio_codec: String,
    container: String,
}

fn probe_meta_cache() -> &'static Mutex<HashMap<String, ProbeMediaMeta>> {
    static CACHE: OnceLock<Mutex<HashMap<String, ProbeMediaMeta>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

async fn run_ffprobe(src: &Path) -> ProbeMediaMeta {
    let mut v_cmd = tokio::process::Command::new("ffprobe");
    v_cmd
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name,profile,width,height,avg_frame_rate,r_frame_rate",
            "-show_entries",
            "format=format_name,duration",
            "-of",
            "default=noprint_wrappers=1",
        ])
        .arg(src);

    let mut a_cmd = tokio::process::Command::new("ffprobe");
    a_cmd
        .args([
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=codec_name",
            "-of",
            "default=noprint_wrappers=1",
        ])
        .arg(src);

    let (v_out, a_out) = tokio::join!(v_cmd.output(), a_cmd.output());

    let v_map = v_out
        .ok()
        .filter(|o| o.status.success())
        .map(|o| parse_kv_lines(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or_default();
    let a_map = a_out
        .ok()
        .filter(|o| o.status.success())
        .map(|o| parse_kv_lines(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or_default();

    let width = v_map.get("width").and_then(|s| s.parse().ok()).unwrap_or(0);
    let height = v_map.get("height").and_then(|s| s.parse().ok()).unwrap_or(0);
    let avg_fps = v_map
        .get("avg_frame_rate")
        .map(|s| parse_fraction(s))
        .unwrap_or(0.0);
    let r_fps = v_map
        .get("r_frame_rate")
        .map(|s| parse_fraction(s))
        .unwrap_or(0.0);
    let fps = if avg_fps > 1.0 && avg_fps < 240.0 {
        avg_fps
    } else if r_fps > 1.0 && r_fps < 240.0 {
        r_fps
    } else {
        0.0
    };
    let duration_sec = v_map
        .get("duration")
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);
    let video_codec = v_map.get("codec_name").cloned().unwrap_or_default();
    let video_profile = v_map.get("profile").cloned().unwrap_or_default();
    let container = v_map.get("format_name").cloned().unwrap_or_default();
    let audio_codec = a_map.get("codec_name").cloned().unwrap_or_default();

    ProbeMediaMeta {
        width,
        height,
        fps,
        duration_sec,
        video_codec,
        video_profile,
        audio_codec,
        container,
    }
}

pub async fn wallpaper_probe(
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

    let ffprobe_avail = has_binary_in_path("ffprobe");
    let ffmpeg_avail = has_binary_in_path("ffmpeg");

    let p_clone = raw_path.clone();
    let e_clone = query.entry.clone();
    let data_dir = state.data_dir.clone();
    let materialized = tokio::task::spawn_blocking(move || {
        materialize_video_source(&p_clone, e_clone.as_deref(), &data_dir)
    })
    .await
    .ok()
    .flatten();

    let Some((src_file, sig)) = materialized else {
        return (StatusCode::NOT_FOUND, "Unable to locate wallpaper media source").into_response();
    };

    let cached_meta = probe_meta_cache()
        .lock()
        .ok()
        .and_then(|map| map.get(&sig).cloned());

    let meta = if let Some(hit) = cached_meta {
        hit
    } else if ffprobe_avail {
        let probed = run_ffprobe(&src_file).await;
        if probed.width > 0 {
            if let Ok(mut map) = probe_meta_cache().lock() {
                if map.len() >= 128 {
                    map.clear();
                }
                map.insert(sig.clone(), probed.clone());
            }
        }
        probed
    } else {
        ProbeMediaMeta {
            width: 0,
            height: 0,
            fps: 0.0,
            duration_sec: 0.0,
            video_codec: String::new(),
            video_profile: String::new(),
            audio_codec: String::new(),
            container: ext_lower(&src_file.to_string_lossy()),
        }
    };

    let ProbeMediaMeta {
        width,
        height,
        fps,
        duration_sec,
        video_codec,
        video_profile,
        audio_codec,
        container,
    } = meta;

    let (browser_playable, compat_reason) =
        evaluate_browser_compatibility(&video_codec, &video_profile, &audio_codec, &container);

    let recommended_max_width = if settings.res_max > 0 && (width == 0 || width > settings.res_max) {
        settings.res_max
    } else if settings.auto_downscale_4k && width >= 2560 {
        1920
    } else {
        0
    };
    let recommended_fps_cap = if settings.fps_cap > 0 && (fps == 0.0 || fps > settings.fps_cap as f32 + 1.0) {
        settings.fps_cap
    } else {
        0
    };

    let (needs_transcode, reason) = if !ffmpeg_avail {
        (false, "ffmpeg not installed; using direct stream".to_string())
    } else if !browser_playable {
        (true, compat_reason)
    } else if recommended_max_width > 0 && width > recommended_max_width {
        (
            true,
            format!(
                "Auto-downscale {}x{} -> {}p for smooth playback (cached permanently)",
                width, height, recommended_max_width
            ),
        )
    } else if recommended_fps_cap > 0 {
        (
            true,
            format!(
                "FPS cap {:.0} -> {} fps (cached permanently)",
                fps, recommended_fps_cap
            ),
        )
    } else {
        (false, compat_reason)
    };

    let eff_w = if recommended_max_width > 0 {
        recommended_max_width
    } else if !browser_playable && width >= 2560 {
        1920
    } else {
        0
    };
    let cache_key = compute_transcode_key(&sig, eff_w, recommended_fps_cap);
    let dest = transcode_output_path(&state.data_dir, &cache_key);
    let cached_ready = is_valid_mp4_file(&dest);
    let cached_path = cached_ready
        .then(|| std::fs::canonicalize(&dest).unwrap_or(dest))
        .map(|p| p.to_string_lossy().to_string());

    let active_job = transcode_jobs()
        .lock()
        .ok()
        .and_then(|map| map.get(&cache_key).map(|j| j.snapshot(false)));

    Json(WallpaperProbeResult {
        ffprobe_available: ffprobe_avail,
        ffmpeg_available: ffmpeg_avail,
        width,
        height,
        fps,
        duration_sec,
        video_codec,
        video_profile,
        audio_codec,
        container,
        browser_playable,
        needs_transcode,
        reason,
        recommended_max_width: eff_w,
        recommended_fps_cap,
        cache_key,
        cached_ready,
        cached_path,
        active_job,
    })
    .into_response()
}

// ─── Detached, persistent single-flight background ffmpeg transcoding ──────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperTranscodeParams {
    pub path: String,
    #[serde(default)]
    pub entry: Option<String>,
    #[serde(default)]
    pub max_width: Option<u32>,
    #[serde(default)]
    pub fps_cap: Option<u32>,
}

pub async fn wallpaper_transcode(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<WallpaperTranscodeParams>,
) -> Result<Json<TranscodeJobSnapshot>, AppCommandError> {
    if !has_binary_in_path("ffmpeg") {
        return Err(AppCommandError::task_execution_failed(
            "ffmpeg is not installed on this host",
        ));
    }

    let settings = load_settings(&state).await;
    let raw_path = PathBuf::from(params.path.trim());
    if !is_path_within_allowed_dirs(&raw_path, &settings.directories, &state.data_dir) {
        return Err(AppCommandError::permission_denied(
            "Target file is outside configured wallpaper directories",
        ));
    }

    let p_clone = raw_path.clone();
    let e_clone = params.entry.clone();
    let data_dir = state.data_dir.clone();
    let (src_file, sig) = tokio::task::spawn_blocking(move || {
        materialize_video_source(&p_clone, e_clone.as_deref(), &data_dir)
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
    .ok_or_else(|| AppCommandError::invalid_input("Unable to resolve wallpaper video source"))?;

    let max_width = params.max_width.unwrap_or_else(|| {
        if settings.res_max > 0 {
            settings.res_max
        } else if settings.auto_downscale_4k {
            1920
        } else {
            0
        }
    });
    let fps_cap = params.fps_cap.unwrap_or(settings.fps_cap);

    let key = compute_transcode_key(&sig, max_width, fps_cap);
    let out_dir = transcoded_cache_dir(&state.data_dir);
    tokio::fs::create_dir_all(&out_dir)
        .await
        .map_err(AppCommandError::io)?;
    let dest = transcode_output_path(&state.data_dir, &key);
    let file_name = dest
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| format!("tc_{key}.mp4"));

    // 1. Instant 0ms disk cache hit (validates size + ISO-BMFF ftyp header!)
    if is_valid_mp4_file(&dest) {
        let bytes = tokio::fs::metadata(&dest).await.map(|m| m.len()).unwrap_or(0);
        let canon_dest = std::fs::canonicalize(&dest).unwrap_or(dest);
        return Ok(Json(TranscodeJobSnapshot {
            key,
            status: "ready".to_string(),
            progress: 100,
            path: Some(canon_dest.to_string_lossy().to_string()),
            file_name: Some(file_name),
            bytes,
            cached: true,
            error: None,
            elapsed_ms: 0,
        }));
    }
    // Remove corrupt/partial residue if any
    if dest.exists() {
        let _ = tokio::fs::remove_file(&dest).await;
    }

    // 2. Single-flight check: if already running, attach to existing background task!
    {
        let mut jobs = transcode_jobs()
            .lock()
            .map_err(|_| AppCommandError::task_execution_failed("Transcode lock poisoned"))?;
        if let Some(existing) = jobs.get(&key) {
            if existing.status == "running" {
                return Ok(Json(existing.snapshot(false)));
            }
        }
        let rec = TranscodeJobRecord {
            key: key.clone(),
            status: "running".to_string(),
            progress: 1,
            path: None,
            file_name: Some(file_name.clone()),
            bytes: 0,
            error: None,
            started_at: Instant::now(),
            finished_elapsed_ms: None,
        };
        jobs.insert(key.clone(), rec);
    }

    // 3. Detached background tokio task — survives browser refresh & HTTP disconnects!
    let bg_key = key.clone();
    let bg_data_dir = state.data_dir.clone();
    let bg_file_name = file_name.clone();
    tokio::spawn(async move {
        let duration_us: f64 = if has_binary_in_path("ffprobe") {
            let (_, _, _, dur, _, _, _, _) = run_ffprobe(&src_file).await;
            (dur * 1_000_000.0).max(0.0)
        } else {
            0.0
        };

        let tmp_dest = out_dir.join(format!(".tmp_{bg_file_name}"));
        let res = run_ffmpeg_transcode_with_fallback(
            &bg_key,
            &src_file,
            &tmp_dest,
            max_width,
            fps_cap,
            duration_us,
        )
        .await;

        match res {
            Ok(()) if is_valid_mp4_file(&tmp_dest) => {
                if tokio::fs::rename(&tmp_dest, &dest).await.is_ok() {
                    let bytes = tokio::fs::metadata(&dest).await.map(|m| m.len()).unwrap_or(0);
                    let meta_path = out_dir.join(format!("{bg_file_name}.meta.json"));
                    let src_label = src_file
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| bg_file_name.clone());
                    let meta_json = serde_json::json!({
                        "title": src_label,
                        "sourcePath": src_file.to_string_lossy().to_string(),
                        "bytes": bytes,
                        "createdAt": chrono::Utc::now().to_rfc3339(),
                    });
                    let _ = tokio::fs::write(&meta_path, meta_json.to_string()).await;
                    let canon_dest = std::fs::canonicalize(&dest).unwrap_or_else(|_| dest.clone());
                    let out_dir_clone = out_dir.clone();
                    let prot = canon_dest.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        enforce_dir_budget(
                            &out_dir_clone,
                            MAX_TRANSCODE_CACHE_FILES,
                            MAX_TRANSCODE_CACHE_BYTES,
                            Some(&prot),
                        );
                    })
                    .await;
                    if let Ok(mut jobs) = transcode_jobs().lock() {
                        if let Some(rec) = jobs.get_mut(&bg_key) {
                            rec.status = "ready".to_string();
                            rec.progress = 100;
                            rec.path = Some(canon_dest.to_string_lossy().to_string());
                            rec.bytes = bytes;
                            rec.error = None;
                            rec.finished_elapsed_ms =
                                Some(rec.started_at.elapsed().as_millis() as u64);
                        }
                    }
                    let _ = bg_data_dir;
                    return;
                }
                let _ = tokio::fs::remove_file(&tmp_dest).await;
                mark_transcode_failed(&bg_key, "Failed to finalize cached MP4 file");
            }
            Ok(()) => {
                let _ = tokio::fs::remove_file(&tmp_dest).await;
                mark_transcode_failed(&bg_key, "Transcoded MP4 failed integrity validation");
            }
            Err(err_msg) => {
                let _ = tokio::fs::remove_file(&tmp_dest).await;
                mark_transcode_failed(&bg_key, &err_msg);
            }
        }
    });

    let snap = transcode_jobs()
        .lock()
        .ok()
        .and_then(|m| m.get(&key).map(|r| r.snapshot(false)))
        .unwrap_or(TranscodeJobSnapshot {
            key,
            status: "running".to_string(),
            progress: 1,
            path: None,
            file_name: Some(file_name),
            bytes: 0,
            cached: false,
            error: None,
            elapsed_ms: 0,
        });
    Ok(Json(snap))
}

fn mark_transcode_failed(key: &str, msg: &str) {
    if let Ok(mut jobs) = transcode_jobs().lock() {
        if let Some(rec) = jobs.get_mut(key) {
            rec.status = "failed".to_string();
            rec.error = Some(msg.to_string());
            rec.finished_elapsed_ms = Some(rec.started_at.elapsed().as_millis() as u64);
        }
    }
}

async fn run_ffmpeg_transcode_with_fallback(
    key: &str,
    src: &Path,
    dst: &Path,
    max_width: u32,
    fps_cap: u32,
    duration_us: f64,
) -> Result<(), String> {
    let single_thread = FFMPEG_SINGLE_THREAD.load(Ordering::Relaxed);
    match run_ffmpeg_transcode_once(key, src, dst, max_width, fps_cap, duration_us, single_thread)
        .await
    {
        Ok(()) => Ok(()),
        Err(err) => {
            if !single_thread && err.to_ascii_lowercase().contains("futex") {
                FFMPEG_SINGLE_THREAD.store(true, Ordering::Relaxed);
                let _ = tokio::fs::remove_file(dst).await;
                run_ffmpeg_transcode_once(key, src, dst, max_width, fps_cap, duration_us, true)
                    .await
            } else {
                Err(err)
            }
        }
    }
}

async fn run_ffmpeg_transcode_once(
    key: &str,
    src: &Path,
    dst: &Path,
    max_width: u32,
    fps_cap: u32,
    duration_us: f64,
    single_thread: bool,
) -> Result<(), String> {
    let mut vf_parts: Vec<String> = Vec::new();
    if max_width > 0 {
        vf_parts.push(format!("scale='trunc(min({max_width},iw)/2)*2':-2:flags=lanczos"));
    } else {
        vf_parts.push("scale='trunc(iw/2)*2':'trunc(ih/2)*2'".to_string());
    }
    if fps_cap > 0 {
        vf_parts.push(format!("fps={fps_cap}"));
    }
    let vf = vf_parts.join(",");

    let mut cmd = tokio::process::Command::new("ffmpeg");
    cmd.args(["-hide_banner", "-loglevel", "error", "-y", "-progress", "pipe:1"]);
    if single_thread {
        cmd.args(["-threads", "1"]);
    }
    cmd.arg("-i").arg(src);
    if single_thread {
        cmd.args(["-filter_threads", "1"]);
    }
    cmd.arg("-vf").arg(&vf);
    cmd.args([
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
    ]);
    if single_thread {
        cmd.args(["-threads", "1"]);
    }
    cmd.arg(dst)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| format!("Failed to spawn ffmpeg: {e}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let key_owned = key.to_string();
    let progress_task = tokio::spawn(async move {
        if let Some(out) = stdout {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(raw_us) = line.strip_prefix("out_time_us=") {
                    if duration_us > 0.0 {
                        if let Ok(us) = raw_us.trim().parse::<f64>() {
                            let pct = ((us / duration_us) * 99.0).clamp(1.0, 99.0) as u8;
                            if let Ok(mut jobs) = transcode_jobs().lock() {
                                if let Some(rec) = jobs.get_mut(&key_owned) {
                                    rec.progress = rec.progress.max(pct);
                                }
                            }
                        }
                    }
                }
            }
        }
    });

    let stderr_task = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(mut err_r) = stderr {
            let _ = err_r.read_to_string(&mut buf).await;
        }
        buf
    });

    let status = child
        .wait()
        .await
        .map_err(|e| format!("ffmpeg wait error: {e}"))?;
    let _ = progress_task.await;
    let err_text = stderr_task.await.unwrap_or_default();

    if status.success() {
        Ok(())
    } else {
        let trimmed = err_text.trim();
        Err(if trimmed.is_empty() {
            format!("ffmpeg exited with status {}", status)
        } else {
            trimmed.chars().take(400).collect()
        })
    }
}

#[derive(Deserialize)]
pub struct TranscodeStatusQuery {
    pub key: String,
    #[serde(default)]
    pub token: Option<String>,
}

pub async fn wallpaper_transcode_status(
    Extension(state): Extension<Arc<AppState>>,
    Extension(web_auth): Extension<WebAuth>,
    headers: HeaderMap,
    Query(query): Query<TranscodeStatusQuery>,
) -> Response {
    if !verify_stream_token(&state, &web_auth, &headers, query.token.as_deref()).await {
        return (StatusCode::UNAUTHORIZED, "Invalid or missing token").into_response();
    }

    let key = query.key.trim().to_string();
    if key.is_empty() || !key.chars().all(|c| c.is_ascii_hexdigit()) {
        return (StatusCode::BAD_REQUEST, "Invalid cache key").into_response();
    }

    let dest = transcode_output_path(&state.data_dir, &key);
    if is_valid_mp4_file(&dest) {
        let bytes = tokio::fs::metadata(&dest).await.map(|m| m.len()).unwrap_or(0);
        let canon = std::fs::canonicalize(&dest).unwrap_or(dest);
        let file_name = canon
            .file_name()
            .map(|s| s.to_string_lossy().to_string());
        return Json(TranscodeJobSnapshot {
            key,
            status: "ready".to_string(),
            progress: 100,
            path: Some(canon.to_string_lossy().to_string()),
            file_name,
            bytes,
            cached: true,
            error: None,
            elapsed_ms: 0,
        })
        .into_response();
    }

    if let Ok(jobs) = transcode_jobs().lock() {
        if let Some(rec) = jobs.get(&key) {
            return Json(rec.snapshot(false)).into_response();
        }
    }

    Json(TranscodeJobSnapshot {
        key,
        status: "unknown".to_string(),
        progress: 0,
        path: None,
        file_name: None,
        bytes: 0,
        cached: false,
        error: None,
        elapsed_ms: 0,
    })
    .into_response()
}

