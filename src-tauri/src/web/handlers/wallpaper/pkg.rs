// PKGM/PKGV archive parser, LZ4 decoder, and TEX video/image carver.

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

