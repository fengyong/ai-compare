//! 系统文件图标（macOS Finder 同款逻辑）。
//!
//! Finder 的图标不是按扩展名硬编码的：IconServices 按文件的 **UTI** 找
//! 「文档类型图标」（.pdf → Adobe PDF、.png → 图片、.app → 应用图标、
//! 未知类型 → 通用文档），目录则用系统文件夹图标（部分目录有专属图标，
//! 如「下载」）。也就是「文件类型决定图标」这条链路，在 macOS 上由
//! Launch Services / `NSWorkspace` 提供。
//!
//! 本模块走同一条链路：`NSWorkspace.iconForFile` → PNG → 交给 UI 显示。
//! 非 macOS 平台返回 None → UI 回退到自绘的文件夹/文档图标。
//!
//! 性能：图标编码（TIFF→PNG）不便宜，故
//! - 进程内缓存：路径 → (mtime|size 指纹, data URL)；文件变了指纹变，缓存失效；
//! - 目录图标天然同形（同一份 PNG），缓存命中率极高；
//! - UI 侧还有一层「按路径取图标」的请求合批（见 ui/src/views/folder-compare/systemIcon.ts）。

use std::collections::HashMap;
use std::sync::Mutex;

/// 进程内缓存：路径 → (指纹, data URL)
/// 失败结果也缓存（None）—— 否则取不到图标的路径会被反复重试。
static ICON_CACHE: Mutex<Option<HashMap<String, (String, Option<String>)>>> = Mutex::new(None);

/// 文件指纹（mtime + 长度）：内容变了就重新取图标（图标一般只跟类型有关，
/// 但可执行文件/包的内容会影响图标）
fn fingerprint(path: &str) -> String {
    match std::fs::metadata(path) {
        Ok(m) => {
            let mtime = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            format!("{mtime}:{}", m.len())
        }
        Err(_) => String::from("missing"),
    }
}

/// 取单个路径的系统图标（data URL）；不可用时 None
fn icon_for_path(path: &str) -> Option<String> {
    if path.is_empty() {
        return None;
    }
    let fp = fingerprint(path);
    if let Ok(guard) = ICON_CACHE.lock() {
        if let Some(map) = guard.as_ref() {
            if let Some((cached_fp, url)) = map.get(path) {
                if cached_fp == &fp {
                    return url.clone();
                }
            }
        }
    }
    let url = platform_icon(path);
    if let Ok(mut guard) = ICON_CACHE.lock() {
        guard
            .get_or_insert_with(HashMap::new)
            .insert(path.to_string(), (fp, url.clone()));
    }
    url
}

/// 批量取图标（一次 IPC 取多行，避免每行一次往返）。
///
/// 返回：路径 → data URL（取不到则该键缺省）。
#[tauri::command]
pub fn file_icons(paths: Vec<String>) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for p in paths {
        if let Some(url) = icon_for_path(&p) {
            out.insert(p, url);
        }
    }
    out
}

/// 平台实现：macOS 走 NSWorkspace；其它平台无系统图标（回退自绘图标）
#[cfg(target_os = "macos")]
fn platform_icon(path: &str) -> Option<String> {
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage, NSWorkspace};
    use objc2_foundation::{NSDictionary, NSString};

    // 图标边长（点）：32 → 编码出的 PNG 至少 32px，缩到 14~16px 显示也不糊
    const SIZE: f64 = 32.0;

    unsafe {
        let workspace = NSWorkspace::sharedWorkspace();
        let ns_path = NSString::from_str(path);
        let image: objc2::rc::Retained<NSImage> = workspace.iconForFile(&ns_path);
        if image.size().width <= 0.0 {
            return None;
        }
        image.setSize(objc2_foundation::NSSize {
            width: SIZE,
            height: SIZE,
        });
        let tiff = image.TIFFRepresentation()?;
        let rep = NSBitmapImageRep::imageRepWithData(&tiff)?;
        let png = rep.representationUsingType_properties(
            NSBitmapImageFileType::PNG,
            &NSDictionary::new(),
        )?;
        let bytes = png.to_vec();
        if bytes.is_empty() {
            return None;
        }
        Some(format!("data:image/png;base64,{}", base64_encode(&bytes)))
    }
}

#[cfg(not(target_os = "macos"))]
fn platform_icon(_path: &str) -> Option<String> {
    None
}

/// 标准 base64 编码（避免为一个函数再引依赖）
fn base64_encode(data: &[u8]) -> String {
    const ALPHABET: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(ALPHABET[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_与标准实现一致() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn 缺失路径不返回图标() {
        assert_eq!(icon_for_path(""), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn 系统目录能取到图标() {
        let icon = icon_for_path("/tmp");
        assert!(icon.is_some(), "系统目录应能取到文件夹图标");
        assert!(icon.unwrap().starts_with("data:image/png;base64,"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn 不同类型的文件给出不同图标_finder同款逻辑() {
        // Finder 的图标按文件类型给（Launch Services 的文档类型图标）：
        // 目录 = 文件夹，.png = 图片，.txt = 通用文档 → 三者应互不相同。
        let dir = tempfile::tempdir().expect("临时目录");
        let png_path = dir.path().join("a.png");
        let txt_path = dir.path().join("b.txt");
        std::fs::write(&png_path, b"\x89PNG\r\n\x1a\n").expect("写 png");
        std::fs::write(&txt_path, b"hello").expect("写 txt");

        let folder = icon_for_path(dir.path().to_str().unwrap());
        let image = icon_for_path(png_path.to_str().unwrap());
        let doc = icon_for_path(txt_path.to_str().unwrap());
        assert!(folder.is_some() && image.is_some() && doc.is_some());
        assert_ne!(folder, image, "图片与文件夹图标应不同");
        assert_ne!(image, doc, "图片与文本文档图标应不同");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn 同一路径重复请求命中缓存() {
        let a = icon_for_path("/tmp");
        let b = icon_for_path("/tmp");
        assert_eq!(a, b);
    }
}
