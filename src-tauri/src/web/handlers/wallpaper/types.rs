// Wallpaper engine settings, item, and job types.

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

