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


pub const WALLPAPER_SETTINGS_UPDATED_EVENT: &str = "wallpaper://settings-updated";

include!("types.rs");
include!("pkg.rs");
include!("scanner.rs");
include!("media.rs");
include!("transcode.rs");
include!("cache.rs");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_cache_file_name_rejects_traversal() {
        assert!(is_safe_cache_file_name("abc123.mp4"));
        assert!(!is_safe_cache_file_name(""));
        assert!(!is_safe_cache_file_name(".."));
        assert!(!is_safe_cache_file_name("../codeg.db"));
        assert!(!is_safe_cache_file_name("dir/file.mp4"));
        assert!(!is_safe_cache_file_name(r"dir\file.mp4"));
    }

    #[test]
    fn sanitize_rel_subpath_blocks_parent_dir() {
        assert_eq!(
            sanitize_rel_subpath("assets/bg.png"),
            Some(PathBuf::from("assets/bg.png"))
        );
        assert_eq!(sanitize_rel_subpath("../secret"), None);
        assert_eq!(sanitize_rel_subpath("/etc/passwd"), None);
    }

    #[test]
    fn parse_byte_range_and_fraction_work() {
        assert_eq!(parse_byte_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_byte_range("bytes=500-", 1000), Some((500, 999)));
        assert_eq!(parse_byte_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_byte_range("bytes=2000-2500", 1000), None);
        assert!((parse_fraction("60000/1001") - 59.94006).abs() < 0.01);
        assert_eq!(parse_fraction("30/0"), 0.0);
    }

    #[test]
    fn classify_pkg_kind_detects_flat_pkgm_scene_json() {
        let table = PkgTable {
            magic: "PKGM0018".to_string(),
            data_start: 128,
            entries: vec![
                PkgEntry { name: "project.json".to_string(), offset: 0, length: 64 },
                PkgEntry { name: "scene.json".to_string(), offset: 64, length: 512 },
                PkgEntry { name: "preview.gif".to_string(), offset: 576, length: 2048 },
                PkgEntry { name: "materials/bg.tex".to_string(), offset: 2624, length: 4096 },
            ],
        };
        let proj = serde_json::json!({ "type": "Scene", "file": "scene.json", "preview": "preview.gif" });
        let (kind, media, scene) = classify_pkg_kind(
            &table,
            Some(&proj),
            None,
            Some("preview.gif".to_string()),
        );
        assert_eq!(kind, "scene");
        assert_eq!(media.as_deref(), Some("scene.json"));
        assert_eq!(scene.as_deref(), Some("scene.json"));
    }

    #[test]
    fn classify_pkg_kind_preserves_video_and_pure_image_packs() {
        let vid_table = PkgTable {
            magic: "PKGM0018".to_string(),
            data_start: 64,
            entries: vec![
                PkgEntry { name: "loop.mp4".to_string(), offset: 0, length: 1024 },
                PkgEntry { name: "preview.jpg".to_string(), offset: 1024, length: 256 },
            ],
        };
        let (kind_v, media_v, scene_v) = classify_pkg_kind(
            &vid_table,
            None,
            Some("loop.mp4".to_string()),
            Some("preview.jpg".to_string()),
        );
        assert_eq!(kind_v, "video");
        assert_eq!(media_v.as_deref(), Some("loop.mp4"));
        assert_eq!(scene_v, None);

        let img_table = PkgTable {
            magic: "PKGM0018".to_string(),
            data_start: 64,
            entries: vec![
                PkgEntry { name: "preview.png".to_string(), offset: 0, length: 256 },
            ],
        };
        let (kind_i, media_i, scene_i) = classify_pkg_kind(
            &img_table,
            None,
            None,
            Some("preview.png".to_string()),
        );
        assert_eq!(kind_i, "image");
        assert_eq!(media_i.as_deref(), Some("preview.png"));
        assert_eq!(scene_i, None);
    }

    #[test]
    fn is_truthy_flag_accepts_one_and_true() {
        assert!(is_truthy_flag(Some("1")));
        assert!(is_truthy_flag(Some("true")));
        assert!(is_truthy_flag(Some(" TRUE ")));
        assert!(!is_truthy_flag(Some("0")));
        assert!(!is_truthy_flag(Some("false")));
        assert!(!is_truthy_flag(None));
    }
}
