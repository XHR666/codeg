//! Native Rust Wallpaper Engine backend for Codeg Web.
//!
//! Capabilities:
//! - Persistent settings & named presets stored in SQLite
//!   `app_metadata["wallpaper_settings"]`.
//! - Pure-Rust `PKGM####` / `PKGV####` (`.mpkg` / `scene.pkg`) binary entry-table
//!   parser + nested `scene.pkg` + pure-Rust LZ4 / `TEXV0005` / `TEXB0001..4`
//!   texture carver (extracts embedded `.tex` MP4 video textures & main PNG/JPEG
//!   frames on demand and caches them on disk).
//! - Zero-copy HTTP `Range` (206 Partial Content) streaming directly from disk
//!   or byte-sliced inside `.mpkg` archives using `tokio::fs::File` + `ReaderStream`.
//! - `ffprobe` media metadata & browser-codec compatibility inspection
//!   (`GET /api/wallpaper/probe`).
//! - Decoupled, single-flight background `ffmpeg` transcoding with persistent
//!   disk cache (`POST /api/wallpaper_transcode`, `GET /api/wallpaper/transcode_status`):
//!   never cancelled on browser refresh or `<video>` disconnect, validates ISO-BMFF
//!   `ftyp` headers, auto-falls back to single-thread mode on sandbox `futex` errors,
//!   and enforces an LRU disk budget (12 files / 512 MiB).
//! - Thumbnail generation (`GET /api/wallpaper/thumb`), static HTML Web wallpaper
//!   serving (`GET /api/wallpaper/web/{root_b64}/{*rel}`), streaming multipart
//!   upload (`POST /api/wallpaper_upload`), cache stats/cleanup, and safe managed
//!   file deletion (`POST /api/wallpaper_delete`).

use std::collections::{BTreeSet, HashMap};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use axum::{
    body::Body,
    extract::{Extension, Multipart, Path as AxumPath, Query},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader};
use tokio_util::io::ReaderStream;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::db::service::app_metadata_service;
use crate::web::auth::{verify_stream_token, WebAuth};

const WALLPAPER_SETTINGS_KEY: &str = "wallpaper_settings";
const MAX_MPKG_ENTRIES: u32 = 50_000;
const MAX_PROJECT_JSON_BYTES: u64 = 512 * 1024;
const MAX_THUMB_EMBED_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TEX_BYTES: u64 = 96 * 1024 * 1024;
const MAX_LZ4_OUT_BYTES: usize = 96 * 1024 * 1024;
const MAX_SCAN_DEPTH: usize = 3;
const MAX_SCAN_ITEMS: usize = 600;
const MAX_PRESETS: usize = 32;
const WP_WEB_COOKIE_NAME: &str = "codeg_wp_tok";
const MIN_VALID_MP4_BYTES: u64 = 16 * 1024;
const MAX_TRANSCODE_CACHE_FILES: usize = 12;
const MAX_TRANSCODE_CACHE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_SCENE_CACHE_BYTES: u64 = 512 * 1024 * 1024;

// Remembers if this host's sandbox (e.g. proot/seccomp) rejects multi-thread ffmpeg futex.
static FFMPEG_SINGLE_THREAD: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscodeJobSnapshot {
    pub key: String,
    pub status: String, // "running" | "ready" | "failed"
    pub progress: u8,
    pub path: Option<String>,
    pub file_name: Option<String>,
    pub bytes: u64,
    pub cached: bool,
    pub error: Option<String>,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone)]
struct TranscodeJobRecord {
    key: String,
    status: String,
    progress: u8,
    path: Option<String>,
    file_name: Option<String>,
    bytes: u64,
    error: Option<String>,
    started_at: Instant,
    finished_elapsed_ms: Option<u64>,
}

impl TranscodeJobRecord {
    fn snapshot(&self, cached: bool) -> TranscodeJobSnapshot {
        TranscodeJobSnapshot {
            key: self.key.clone(),
            status: self.status.clone(),
            progress: self.progress,
            path: self.path.clone(),
            file_name: self.file_name.clone(),
            bytes: self.bytes,
            cached,
            error: self.error.clone(),
            elapsed_ms: self
                .finished_elapsed_ms
                .unwrap_or_else(|| self.started_at.elapsed().as_millis() as u64),
        }
    }
}

fn transcode_jobs() -> &'static Mutex<HashMap<String, TranscodeJobRecord>> {
    static JOBS: OnceLock<Mutex<HashMap<String, TranscodeJobRecord>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WallpaperPreset {
    pub id: String,
    pub name: String,
    pub selected_id: Option<String>,
    pub selected_path: Option<String>,
    pub selected_kind: Option<String>,
    pub selected_entry: Option<String>,
    pub selected_preview_entry: Option<String>,
    pub selected_web_url: Option<String>,
    pub selected_title: Option<String>,
    pub blur_global: f32,
    pub blur_sidebar: f32,
    pub blur_header: f32,
    pub blur_chat_card: f32,
    pub blur_modal: f32,
    pub blur_unified: bool,
    pub fog_enabled: bool,
    pub fog_color: String,
    pub fog_opacity: f32,
    pub show_sidebar_wp: bool,
    pub show_header_wp: bool,
    pub show_chat_wp: bool,
    pub surface_opacity: f32,
    pub dim_opacity: f32,
    pub floating_cards: bool,
    pub brightness: f32,
    pub saturation: f32,
    pub zoom: f32,
    pub pan_x: f32,
    pub pan_y: f32,
    pub flip_x: bool,
    pub flip_y: bool,
    pub fit_mode: String,
    pub mouse_glow: bool,
}

impl Default for WallpaperPreset {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: "Preset".to_string(),
            selected_id: None,
            selected_path: None,
            selected_kind: None,
            selected_entry: None,
            selected_preview_entry: None,
            selected_web_url: None,
            selected_title: None,
            blur_global: 6.0,
            blur_sidebar: 14.0,
            blur_header: 12.0,
            blur_chat_card: 10.0,
            blur_modal: 18.0,
            blur_unified: true,
            fog_enabled: false,
            fog_color: "#ffffff".to_string(),
            fog_opacity: 0.16,
            show_sidebar_wp: true,
            show_header_wp: true,
            show_chat_wp: true,
            surface_opacity: 0.78,
            dim_opacity: 0.18,
            floating_cards: true,
            brightness: 1.0,
            saturation: 1.0,
            zoom: 1.0,
            pan_x: 50.0,
            pan_y: 50.0,
            flip_x: false,
            flip_y: false,
            fit_mode: "cover".to_string(),
            mouse_glow: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WallpaperSettings {
    pub enabled: bool,
    pub engine_mode: String,
    pub directories: Vec<String>,
    pub selected_id: Option<String>,
    pub selected_path: Option<String>,
    pub selected_kind: Option<String>,
    pub selected_entry: Option<String>,
    pub selected_preview_entry: Option<String>,
    pub selected_web_url: Option<String>,
    pub selected_title: Option<String>,
    pub blur_global: f32,
    pub blur_sidebar: f32,
    pub blur_header: f32,
    pub blur_chat_card: f32,
    pub blur_modal: f32,
    pub blur_unified: bool,
    pub fog_enabled: bool,
    pub fog_color: String,
    pub fog_opacity: f32,
    pub show_sidebar_wp: bool,
    pub show_header_wp: bool,
    pub show_chat_wp: bool,
    pub surface_opacity: f32,
    pub dim_opacity: f32,
    pub floating_cards: bool,
    pub brightness: f32,
    pub saturation: f32,
    pub zoom: f32,
    pub pan_x: f32,
    pub pan_y: f32,
    pub flip_x: bool,
    pub flip_y: bool,
    pub fit_mode: String,
    pub mouse_glow: bool,
    pub muted: bool,
    pub volume: f32,
    pub playback_rate: f32,
    pub pause_when_hidden: bool,
    pub auto_downscale_4k: bool,
    pub res_max: u32,
    pub fps_cap: u32,
    pub rotation_enabled: bool,
    pub rotation_minutes: u32,
    pub scene_fps_cap: u32,
    pub active_audio_entry: Option<String>,
    pub playlist: Vec<String>,
    pub presets: Vec<WallpaperPreset>,
}

impl Default for WallpaperSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            engine_mode: "native".to_string(),
            directories: Vec::new(),
            selected_id: None,
            selected_path: None,
            selected_kind: None,
            selected_entry: None,
            selected_preview_entry: None,
            selected_web_url: None,
            selected_title: None,
            blur_global: 6.0,
            blur_sidebar: 14.0,
            blur_header: 12.0,
            blur_chat_card: 10.0,
            blur_modal: 18.0,
            blur_unified: true,
            fog_enabled: false,
            fog_color: "#ffffff".to_string(),
            fog_opacity: 0.16,
            show_sidebar_wp: true,
            show_header_wp: true,
            show_chat_wp: true,
            surface_opacity: 0.78,
            dim_opacity: 0.18,
            floating_cards: true,
            brightness: 1.0,
            saturation: 1.0,
            zoom: 1.0,
            pan_x: 50.0,
            pan_y: 50.0,
            flip_x: false,
            flip_y: false,
            fit_mode: "cover".to_string(),
            mouse_glow: false,
            muted: true,
            volume: 0.5,
            playback_rate: 1.0,
            pause_when_hidden: true,
            auto_downscale_4k: true,
            res_max: 0,
            fps_cap: 0,
            rotation_enabled: false,
            rotation_minutes: 15,
            scene_fps_cap: 30,
            active_audio_entry: None,
            playlist: Vec::new(),
            presets: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperItem {
    pub id: String,
    pub title: String,
    pub category: String,
    pub kind: String,
    pub container: String,
    pub path: String,
    pub file_size: u64,
    pub managed: bool,
    pub needs_transcode: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_entry: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_entry: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scene_entry: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub audio_entries: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_entry: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WallpaperScanResult {
    pub directories: Vec<String>,
    pub default_upload_dir: String,
    pub ffmpeg_available: bool,
    pub ffprobe_available: bool,
    pub categories: Vec<String>,
    pub items: Vec<WallpaperItem>,
}

#[derive(Debug, Clone)]
struct PkgEntry {
    name: String,
    offset: u64,
    length: u64,
}

#[derive(Debug, Clone)]
struct PkgTable {
    magic: String,
    data_start: u64,
    entries: Vec<PkgEntry>,
}

fn sha256_hex(input: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn has_binary_in_path(bin: &str) -> bool {
    let Some(paths) = std::env::var_os("PATH") else {
        return false;
    };
    for dir in std::env::split_paths(&paths) {
        if dir.join(bin).is_file() {
            return true;
        }
    }
    false
}

/// Verify an MP4 file on disk is non-trivial and begins with a valid ISO-BMFF `ftyp` box.
fn is_valid_mp4_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() < MIN_VALID_MP4_BYTES {
        return false;
    }
    let Ok(mut f) = File::open(path) else {
        return false;
    };
    let mut hdr = [0u8; 12];
    if f.read_exact(&mut hdr).is_err() {
        return false;
    }
    let box_size = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as u64;
    &hdr[4..8] == b"ftyp" && box_size >= 8 && box_size <= meta.len()
}

/// Pure-Rust raw LZ4 block decompressor used by Wallpaper Engine `.tex` mipmaps.
fn lz4_decompress_block(src: &[u8], expected_len: usize) -> Option<Vec<u8>> {
    if expected_len == 0 || expected_len > MAX_LZ4_OUT_BYTES {
        return None;
    }
    let mut out = Vec::with_capacity(expected_len);
    let mut i = 0usize;
    let n = src.len();
    while i < n {
        let token = src[i] as usize;
        i += 1;
        let mut lit_len = token >> 4;
        if lit_len == 15 {
            loop {
                if i >= n {
                    return None;
                }
                let b = src[i] as usize;
                i += 1;
                lit_len = lit_len.checked_add(b)?;
                if lit_len > MAX_LZ4_OUT_BYTES {
                    return None;
                }
                if b != 255 {
                    break;
                }
            }
        }
        if i.checked_add(lit_len)? > n || out.len().checked_add(lit_len)? > expected_len + 64 {
            return None;
        }
        out.extend_from_slice(&src[i..i + lit_len]);
        i += lit_len;
        if i >= n {
            break;
        }
        if i + 2 > n {
            return None;
        }
        let offset = u16::from_le_bytes([src[i], src[i + 1]]) as usize;
        i += 2;
        if offset == 0 || offset > out.len() {
            return None;
        }
        let mut match_len = (token & 0x0f) + 4;
        if (token & 0x0f) == 15 {
            loop {
                if i >= n {
                    return None;
                }
                let b = src[i] as usize;
                i += 1;
                match_len = match_len.checked_add(b)?;
                if match_len > MAX_LZ4_OUT_BYTES {
                    return None;
                }
                if b != 255 {
                    break;
                }
            }
        }
        if out.len().checked_add(match_len)? > expected_len + 64 {
            return None;
        }
        let start = out.len() - offset;
        for k in 0..match_len {
            let b = out[start + k];
            out.push(b);
        }
    }
    Some(out)
}

struct SliceReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> SliceReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }
    fn i32(&mut self) -> Option<i32> {
        let end = self.pos.checked_add(4)?;
        if end > self.data.len() {
            return None;
        }
        let v = i32::from_le_bytes([
            self.data[self.pos],
            self.data[self.pos + 1],
            self.data[self.pos + 2],
            self.data[self.pos + 3],
        ]);
        self.pos = end;
        Some(v)
    }
    fn u32(&mut self) -> Option<u32> {
        Some(self.i32()? as u32)
    }
    fn nstring(&mut self, max_len: usize) -> Option<String> {
        let start = self.pos;
        let limit = (start.saturating_add(max_len)).min(self.data.len());
        let mut idx = start;
        while idx < limit && self.data[idx] != 0 {
            idx += 1;
        }
        if idx >= self.data.len() || self.data[idx] != 0 {
            return None;
        }
        let s = String::from_utf8_lossy(&self.data[start..idx]).into_owned();
        self.pos = idx + 1;
        Some(s)
    }
    fn bytes(&mut self, len: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(len)?;
        if end > self.data.len() {
            return None;
        }
        let slice = &self.data[self.pos..end];
        self.pos = end;
        Some(slice)
    }
}

enum TexMipAsset {
    VideoMp4(Vec<u8>),
    Image { bytes: Vec<u8>, ext: &'static str },
}

/// Parse a Wallpaper Engine `TEXV0005` / `TEXI0001` / `TEXB0001..4` payload and
/// extract mipmap 0 when it is an embedded MP4 video texture or PNG/JPEG/WebP/GIF image.
fn extract_tex_mip0(data: &[u8]) -> Option<TexMipAsset> {
    let mut r = SliceReader::new(data);
    if r.nstring(16)? != "TEXV0005" {
        return None;
    }
    if r.nstring(16)? != "TEXI0001" {
        return None;
    }
    let _format = r.i32()?;
    let _flags = r.i32()?;
    let _tex_w = r.i32()?;
    let _tex_h = r.i32()?;
    let _img_w = r.i32()?;
    let _img_h = r.i32()?;
    let _unk = r.u32()?;

    let container_magic = r.nstring(16)?;
    let mut container_ver: u32 = match container_magic.as_str() {
        "TEXB0001" => 1,
        "TEXB0002" => 2,
        "TEXB0003" => 3,
        "TEXB0004" => 4,
        _ => return None,
    };
    let image_count = r.i32()?;
    if !(1..=256).contains(&image_count) {
        return None;
    }
    let mut is_video_mp4 = false;
    if container_ver == 3 {
        let _ = r.i32()?;
    } else if container_ver == 4 {
        let free_image_fmt = r.i32()?;
        let vid_flag = r.i32()? == 1;
        is_video_mp4 = vid_flag;
        if !(free_image_fmt == -1 && vid_flag) {
            container_ver = 3;
        }
    }

    let mip_count = r.i32()?;
    if !(1..=32).contains(&mip_count) {
        return None;
    }
    if container_ver == 4 {
        let p1 = r.i32()?;
        let p2 = r.i32()?;
        let _json = r.nstring(1 << 20)?;
        let p3 = r.i32()?;
        if !(p1 == 1 && p2 == 2 && p3 == 1) {
            return None;
        }
    }
    let w = r.i32()?;
    let h = r.i32()?;
    if !(1..=16384).contains(&w) || !(1..=16384).contains(&h) {
        return None;
    }

    let payload: Vec<u8> = if container_ver == 1 {
        let len = r.i32()?;
        if len <= 0 || (len as usize) > MAX_LZ4_OUT_BYTES {
            return None;
        }
        r.bytes(len as usize)?.to_vec()
    } else {
        let is_lz4 = r.i32()? == 1;
        let decomp_len = r.i32()?;
        let stored_len = r.i32()?;
        if stored_len <= 0 || (stored_len as usize) > MAX_LZ4_OUT_BYTES {
            return None;
        }
        let stored = r.bytes(stored_len as usize)?;
        if is_lz4 {
            if decomp_len <= 0 || (decomp_len as usize) > MAX_LZ4_OUT_BYTES {
                return None;
            }
            lz4_decompress_block(stored, decomp_len as usize)?
        } else {
            stored.to_vec()
        }
    };

    if payload.len() >= 12 && &payload[4..8] == b"ftyp" {
        let box_sz = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]) as usize;
        if is_video_mp4 || (box_sz >= 8 && box_sz <= payload.len()) {
            return Some(TexMipAsset::VideoMp4(payload));
        }
    }
    if is_video_mp4 && payload.len() >= MIN_VALID_MP4_BYTES as usize {
        return Some(TexMipAsset::VideoMp4(payload));
    }
    if payload.len() >= 8 && &payload[0..4] == b"\x89PNG" {
        return Some(TexMipAsset::Image {
            bytes: payload,
            ext: "png",
        });
    }
    if payload.len() >= 4 && payload[0] == 0xff && payload[1] == 0xd8 {
        return Some(TexMipAsset::Image {
            bytes: payload,
            ext: "jpg",
        });
    }
    if payload.len() >= 12 && &payload[0..4] == b"RIFF" && &payload[8..12] == b"WEBP" {
        return Some(TexMipAsset::Image {
            bytes: payload,
            ext: "webp",
        });
    }
    if payload.len() >= 6 && (&payload[0..6] == b"GIF89a" || &payload[0..6] == b"GIF87a") {
        return Some(TexMipAsset::Image {
            bytes: payload,
            ext: "gif",
        });
    }
    None
}

/// Parse the binary entry table of a Wallpaper Engine `PKGM####` (`.mpkg`) or
/// `PKGV####` (`scene.pkg`) file without reading entry payloads.
fn parse_pkg_table(path: &Path) -> Option<PkgTable> {
    let mut file = File::open(path).ok()?;
    let file_len = file.metadata().ok()?.len();
    if file_len < 16 {
        return None;
    }
    parse_pkg_table_from_reader(&mut file, file_len)
}

fn parse_pkg_table_from_reader<R: Read + Seek>(file: &mut R, file_len: u64) -> Option<PkgTable> {
    let mut buf4 = [0u8; 4];
    file.read_exact(&mut buf4).ok()?;
    let magic_len = u32::from_le_bytes(buf4);
    if !(4..=32).contains(&magic_len) {
        return None;
    }
    let mut magic_bytes = vec![0u8; magic_len as usize];
    file.read_exact(&mut magic_bytes).ok()?;
    let magic = String::from_utf8(magic_bytes).ok()?;
    if !magic.starts_with("PKGM") && !magic.starts_with("PKGV") {
        return None;
    }

    file.read_exact(&mut buf4).ok()?;
    let entry_count = u32::from_le_bytes(buf4);
    if entry_count == 0 || entry_count > MAX_MPKG_ENTRIES {
        return None;
    }

    let mut entries = Vec::with_capacity((entry_count as usize).min(256));
    let mut buf8 = [0u8; 8];
    for _ in 0..entry_count {
        file.read_exact(&mut buf4).ok()?;
        let name_len = u32::from_le_bytes(buf4);
        if name_len == 0 || name_len > 1024 {
            return None;
        }
        let mut name_bytes = vec![0u8; name_len as usize];
        file.read_exact(&mut name_bytes).ok()?;
        let name = String::from_utf8_lossy(&name_bytes).into_owned();
        file.read_exact(&mut buf8).ok()?;
        let offset = u32::from_le_bytes([buf8[0], buf8[1], buf8[2], buf8[3]]) as u64;
        let length = u32::from_le_bytes([buf8[4], buf8[5], buf8[6], buf8[7]]) as u64;
        entries.push(PkgEntry {
            name,
            offset,
            length,
        });
    }
    let data_start = file.stream_position().ok()?;
    entries.retain(|e| {
        data_start
            .checked_add(e.offset)
            .and_then(|start| start.checked_add(e.length))
            .is_some_and(|end| end <= file_len)
    });
    Some(PkgTable {
        magic,
        data_start,
        entries,
    })
}

fn read_pkg_entry_bytes(
    path: &Path,
    table: &PkgTable,
    entry: &PkgEntry,
    max_bytes: u64,
) -> Option<Vec<u8>> {
    if entry.length > max_bytes {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let abs_start = table.data_start.checked_add(entry.offset)?;
    file.seek(SeekFrom::Start(abs_start)).ok()?;
    let mut buf = vec![0u8; entry.length as usize];
    file.read_exact(&mut buf).ok()?;
    Some(buf)
}

/// Extract embedded `.tex` video (preferred) or main static image from a `scene.pkg`
/// or nested `scene.pkg` inside `.mpkg`, caching the result under `.scene-cache/`.
fn extract_scene_asset_to_cache(
    pkg_path: &Path,
    data_dir: &Path,
    prefer_video: bool,
) -> Option<(PathBuf, &'static str)> {
    let meta = std::fs::metadata(pkg_path).ok()?;
    let canon = std::fs::canonicalize(pkg_path).unwrap_or_else(|_| pkg_path.to_path_buf());
    let key_base = sha256_hex(
        format!(
            "{}:{}:{}:{}",
            canon.to_string_lossy(),
            meta.len(),
            modified_ms(&meta).unwrap_or(0),
            if prefer_video { "vid" } else { "img" }
        )
        .as_bytes(),
    );
    let cache_dir = scene_cache_dir(data_dir);
    let _ = std::fs::create_dir_all(&cache_dir);

    if prefer_video {
        let vid_cached = cache_dir.join(format!("sv_{}.mp4", &key_base[..20]));
        if is_valid_mp4_file(&vid_cached) {
            return Some((vid_cached, "video/mp4"));
        }
    }
    for (ext, mime) in [
        ("png", "image/png"),
        ("jpg", "image/jpeg"),
        ("webp", "image/webp"),
        ("gif", "image/gif"),
    ] {
        let img_cached = cache_dir.join(format!("sf_{}.{ext}", &key_base[..20]));
        if img_cached.is_file() && !prefer_video {
            return Some((img_cached, mime));
        }
    }

    let table = parse_pkg_table(&canon)?;

    // Resolve inner scene.pkg offset if this is an outer `.mpkg` containing `scene.pkg`.
    let (inner_base, inner_table): (u64, PkgTable) = if let Some(scene_entry) = table
        .entries
        .iter()
        .find(|e| {
            let l = e.name.to_ascii_lowercase();
            l == "scene.pkg" || l.ends_with("/scene.pkg")
        })
    {
        let mut f = File::open(&canon).ok()?;
        let nested_start = table.data_start.checked_add(scene_entry.offset)?;
        f.seek(SeekFrom::Start(nested_start)).ok()?;
        let nested = parse_pkg_table_from_reader(&mut f, nested_start + scene_entry.length)?;
        (0u64, nested)
    } else {
        (0u64, table)
    };
    let _ = inner_base;

    // Collect candidate `.tex` entries sorted largest first (main background/video is usually largest).
    let mut tex_entries: Vec<&PkgEntry> = inner_table
        .entries
        .iter()
        .filter(|e| ext_lower(&e.name) == "tex" && e.length <= MAX_TEX_BYTES && e.length >= 64)
        .collect();
    tex_entries.sort_by(|a, b| b.length.cmp(&a.length));

    let mut best_img: Option<(Vec<u8>, &'static str)> = None;
    for entry in tex_entries.into_iter().take(24) {
        let Some(raw) = read_pkg_entry_bytes(&canon, &inner_table, entry, MAX_TEX_BYTES) else {
            continue;
        };
        match extract_tex_mip0(&raw) {
            Some(TexMipAsset::VideoMp4(mp4)) if prefer_video && mp4.len() >= 256 * 1024 => {
                let dst = cache_dir.join(format!("sv_{}.mp4", &key_base[..20]));
                let tmp = cache_dir.join(format!(".tmp_sv_{}.mp4", &key_base[..20]));
                if std::fs::write(&tmp, &mp4).is_ok() && std::fs::rename(&tmp, &dst).is_ok() {
                    enforce_dir_budget(&cache_dir, 24, MAX_SCENE_CACHE_BYTES, Some(&dst));
                    return Some((dst, "video/mp4"));
                }
            }
            Some(TexMipAsset::Image { bytes, ext }) => {
                if best_img
                    .as_ref()
                    .map_or(true, |(prev, _)| bytes.len() > prev.len())
                {
                    best_img = Some((bytes, ext));
                }
            }
            _ => {}
        }
    }

    if let Some((bytes, ext)) = best_img {
        let dst = cache_dir.join(format!("sf_{}.{ext}", &key_base[..20]));
        let tmp = cache_dir.join(format!(".tmp_sf_{}.{ext}", &key_base[..20]));
        if std::fs::write(&tmp, &bytes).is_ok() && std::fs::rename(&tmp, &dst).is_ok() {
            enforce_dir_budget(&cache_dir, 40, MAX_SCENE_CACHE_BYTES, Some(&dst));
            return Some((dst, content_type_for_name(ext)));
        }
    }
    None
}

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

        let scene_entry = table
            .entries
            .iter()
            .find(|e| {
                let lower = e.name.to_ascii_lowercase();
                lower == "scene.pkg" || lower.ends_with("/scene.pkg")
            })
            .map(|e| e.name.clone());

        let audio_entries: Vec<String> = table
            .entries
            .iter()
            .filter(|e| is_audio_ext(&ext_lower(&e.name)))
            .map(|e| e.name.clone())
            .collect();

        let (kind, media_entry) = if let Some(vid) = video_entry {
            ("video".to_string(), Some(vid))
        } else if scene_entry.is_some() || table.magic.starts_with("PKGV") {
            ("scene".to_string(), scene_entry.clone())
        } else if let Some(prev) = preview_entry.clone() {
            ("image".to_string(), Some(prev))
        } else {
            let any_img = table
                .entries
                .iter()
                .filter(|e| is_image_ext(&ext_lower(&e.name)))
                .max_by_key(|e| e.length)
                .map(|e| e.name.clone());
            ("image".to_string(), any_img)
        };

        return Some(WallpaperItem {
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
        });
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

// ─── Zero-copy HTTP Range 206 streaming ────────────────────────────────────

#[derive(Deserialize)]
pub struct WallpaperStreamQuery {
    pub path: String,
    #[serde(default)]
    pub entry: Option<String>,
    #[serde(default)]
    pub token: Option<String>,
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

    // Special case: scene.pkg or .mpkg scene without explicit entry -> carve TEX video/main image
    if (ext == "pkg" || ext == "mpkg")
        && query
            .entry
            .as_deref()
            .map(|s| s.trim().is_empty() || s.eq_ignore_ascii_case("scene.pkg") || s.ends_with("/scene.pkg"))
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

    if let Some(entry_name) = query.entry.as_deref().filter(|s| !s.trim().is_empty()) {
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
            if !entry_name.eq_ignore_ascii_case("scene.pkg") && !entry_name.ends_with("/scene.pkg") {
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

async fn run_ffprobe(src: &Path) -> (u32, u32, f32, f64, String, String, String, String) {
    let v_out = tokio::process::Command::new("ffprobe")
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
        .arg(src)
        .output()
        .await;

    let a_out = tokio::process::Command::new("ffprobe")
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
        .arg(src)
        .output()
        .await;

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

    (
        width,
        height,
        fps,
        duration_sec,
        video_codec,
        video_profile,
        audio_codec,
        container,
    )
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

    let (width, height, fps, duration_sec, video_codec, video_profile, audio_codec, container) =
        if ffprobe_avail {
            run_ffprobe(&src_file).await
        } else {
            (0, 0, 0.0, 0.0, String::new(), String::new(), String::new(), ext_lower(&src_file.to_string_lossy()))
        };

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
