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
//! **图片文件**是例外：Finder 的列表视图给图片显示的是**图片缩略图本身**
//! （不是「PNG 图标」）。这条链路走的是 **ImageIO**（Finder / QuickLook
//! 的同款底层解码器），好处有三：
//! - 原生支持 HEIC / TIFF / BMP / ICO / WEBP 等格式（纯 Rust 解码器覆盖不全，
//!   不支持的格式会静默回退成类型图标，和 Finder 不一致）；
//! - 降采样解码（`kCGImageSourceThumbnailMaxPixelSize`）：50MP 大图不会整图
//!   解码进内存，也不会卡住 UI；
//! - 自动应用 EXIF 方向（`kCGImageSourceCreateThumbnailWithTransform`），
//!   竖拍照片的朝向和 Finder 一致。
//!
//! 性能：取图标要问 Launch Services、缩略图要解码图片，故
//! - 命令走异步 + blocking 线程池（不占主线程，见 [`file_icons`]）；
//! - 进程内缓存：路径 → (mtime|size 指纹, data URL)；文件变了指纹变，缓存失效；
//!   取不到的结果也缓存（None），避免反复重试；
//! - UI 侧还有一层「按路径取图标」的请求合批与缓存
//!   （见 ui/src/views/folder-compare/systemIcon.ts）。

use std::collections::HashMap;
use std::sync::Mutex;

#[cfg(target_os = "macos")]
use objc2_core_foundation::{
    CFBoolean, CFDictionary, CFMutableData, CFNumber, CFString, CFType, CFURL,
};
#[cfg(target_os = "macos")]
use objc2_image_io::{
    kCGImageSourceCreateThumbnailFromImageAlways, kCGImageSourceCreateThumbnailWithTransform,
    kCGImageSourceThumbnailMaxPixelSize, CGImageDestination, CGImageSource,
};

/// 进程内缓存的一项：路径 → (指纹, data URL)
type IconCache = HashMap<String, (String, Option<String>)>;

/// 进程内缓存：路径 → (指纹, data URL)
/// 失败结果也缓存（None）—— 否则取不到图标的路径会被反复重试。
static ICON_CACHE: Mutex<Option<IconCache>> = Mutex::new(None);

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
///
/// 走异步命令 + blocking 线程池：取图标（问 Launch Services）与解码缩略图
/// 都是 IO/CPU 密集的活，放主线程会卡 UI（大图尤甚）。
#[tauri::command]
pub async fn file_icons(paths: Vec<String>) -> HashMap<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = HashMap::new();
        for p in paths {
            if let Some(url) = icon_for_path(&p) {
                out.insert(p, url);
            }
        }
        out
    })
    .await
    .unwrap_or_default()
}

/// 平台实现：macOS 走 NSWorkspace；其它平台无系统图标（回退自绘图标）
#[cfg(target_os = "macos")]
fn platform_icon(path: &str) -> Option<String> {
    use objc2::AnyThread;
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSDeviceRGBColorSpace, NSGraphicsContext, NSImage,
        NSWorkspace,
    };
    use objc2_foundation::{NSDictionary, NSPoint, NSRect, NSSize, NSString};

    // 图标边长（像素）：32 → 缩到 15px 显示也不糊
    const SIZE: isize = 32;

    // Finder 对**图片文件显示缩略图本身**（不是类型图标）→ 先走这一条
    if let Some(url) = image_thumbnail(path) {
        return Some(url);
    }

    unsafe {
        let workspace = NSWorkspace::sharedWorkspace();
        let ns_path = NSString::from_str(path);
        let image: objc2::rc::Retained<NSImage> = workspace.iconForFile(&ns_path);
        if image.size().width <= 0.0 {
            return None;
        }
        // 直接取 TIFF 会拿到系统图标**最大的那个表示**（实测 1024×1024、单个 508 KB）
        // → 一个几百行的目录树就是几百 MB。所以显式画进 32×32 位图再编码。
        let rep = NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
            NSBitmapImageRep::alloc(),
            std::ptr::null_mut(),
            SIZE,
            SIZE,
            8,
            4,
            true,
            false,
            NSDeviceRGBColorSpace,
            0,
            0,
        )?;
        let ctx = NSGraphicsContext::graphicsContextWithBitmapImageRep(&rep)?;
        NSGraphicsContext::saveGraphicsState_class();
        NSGraphicsContext::setCurrentContext(Some(&ctx));
        image.drawInRect(NSRect::new(
            NSPoint::new(0.0, 0.0),
            NSSize::new(SIZE as f64, SIZE as f64),
        ));
        NSGraphicsContext::restoreGraphicsState_class();
        let png = rep
            .representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new())?;
        let bytes = png.to_vec();
        if bytes.is_empty() {
            return None;
        }
        Some(format!("data:image/png;base64,{}", base64_encode(&bytes)))
    }
}

/// 图片文件 → 32px 缩略图 PNG（data URL）。
///
/// 走 macOS ImageIO（Finder / QuickLook 同款）：
/// - `CGImageSourceCreateThumbnailAtIndex` 降采样解码（大图不炸内存）；
/// - `kCGImageSourceCreateThumbnailWithTransform` 应用 EXIF 方向；
/// - HEIC / TIFF / BMP / ICO / WEBP 等系统支持的格式都能出图。
///
/// 非图片（或解码失败）→ None → 回退系统类型图标。
#[cfg(target_os = "macos")]
fn image_thumbnail(path: &str) -> Option<String> {
    // 缩略图边长（像素）：32 → 显示时缩到 15px 也不糊
    const SIDE: isize = 32;

    let url = CFURL::from_file_path(path)?;
    // ImageIO 打开文件并嗅探格式；不是图片时 source 为空或没有帧
    let source = unsafe { CGImageSource::with_url(&url, None) }?;
    if unsafe { source.count() } == 0 {
        return None;
    }

    let always = CFBoolean::new(true);
    let max_pixel = CFNumber::new_isize(SIDE);
    let options = unsafe {
        let yes = std::ops::Deref::deref(&always);
        let side = std::ops::Deref::deref(&max_pixel);
        CFDictionary::<CFString, CFType>::from_slices(
            &[
                kCGImageSourceCreateThumbnailFromImageAlways,
                kCGImageSourceThumbnailMaxPixelSize,
                kCGImageSourceCreateThumbnailWithTransform,
            ],
            &[yes, side, yes],
        )
    };
    let thumbnail = unsafe { source.thumbnail_at_index(0, Some(options.as_opaque())) }?;

    // 编码回 PNG（UI 用 data URL 交给 <img>）
    let uti = CFString::from_str("public.png");
    let data = CFMutableData::new(None, 0)?;
    let destination = unsafe { CGImageDestination::with_data(&data, &uti, 1, None) }?;
    unsafe { destination.add_image(&thumbnail, None) };
    if !unsafe { destination.finalize() } {
        return None;
    }
    let bytes: Vec<u8> = data.to_vec();
    if bytes.is_empty() {
        return None;
    }
    Some(format!("data:image/png;base64,{}", base64_encode(&bytes)))
}

#[cfg(not(target_os = "macos"))]
fn platform_icon(_path: &str) -> Option<String> {
    None
}

/// 标准 base64 编码（避免为一个函数再引依赖）。
/// 仅 macOS 路径使用（非 macOS 无系统图标可编码）——不设门控会在 Linux
/// 上成为死代码，被 `-D warnings` 的 clippy 拦下。
#[cfg(target_os = "macos")]
fn base64_encode(data: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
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

// 本模块的用例全部针对 macOS 的系统图标行为（Linux 上该功能回退 None，
// 没有可断言的东西；整个模块门控掉，避免测试辅助函数在 Linux 成为死代码）
#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    /// data URL 里的 PNG 尺寸（IHDR 宽高）
    fn png_size_of_data_url(url: &str) -> Option<(u32, u32)> {
        let b64 = url.strip_prefix("data:image/png;base64,")?;
        let bytes = base64_decode(b64)?;
        if bytes.len() < 24 || &bytes[12..16] != b"IHDR" {
            return None;
        }
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        Some((w, h))
    }

    /// 标准 base64 解码（测试侧用：验证 PNG 头）
    fn base64_decode(s: &str) -> Option<Vec<u8>> {
        fn val(c: u8) -> Option<u32> {
            Some(match c {
                b'A'..=b'Z' => (c - b'A') as u32,
                b'a'..=b'z' => (c - b'a') as u32 + 26,
                b'0'..=b'9' => (c - b'0') as u32 + 52,
                b'+' => 62,
                b'/' => 63,
                _ => return None,
            })
        }
        let mut out = Vec::with_capacity(s.len() / 4 * 3);
        let mut buf: u32 = 0;
        let mut bits = 0;
        for c in s.bytes() {
            if c == b'=' {
                break;
            }
            buf = (buf << 6) | val(c)?;
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                out.push((buf >> bits) as u8);
            }
        }
        Some(out)
    }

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
    fn 图片文件给缩略图本身_finder同款() {
        // Finder 的列表视图对图片显示的是**图片缩略图**（不是类型图标）。
        // 判据：缩略图的像素尺寸与原图一致（4×4），而不是 32px 的类型图标。
        let dir = tempfile::tempdir().expect("临时目录");
        let png_path = dir.path().join("a.png");
        image::RgbImage::new(4, 4).save(&png_path).expect("写 png");

        let icon = icon_for_path(png_path.to_str().unwrap()).expect("应取到缩略图");
        let (w, h) = png_size_of_data_url(&icon).expect("应是 PNG");
        assert_eq!(
            (w, h),
            (4, 4),
            "缩略图应是图片本身（4×4），不是 32px 的类型图标"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn 非图片文件不生成缩略图() {
        let dir = tempfile::tempdir().expect("临时目录");
        let txt = dir.path().join("a.txt");
        std::fs::write(&txt, b"hello").expect("写 txt");
        let icon = icon_for_path(txt.to_str().unwrap()).expect("应有系统图标");
        let (w, _) = png_size_of_data_url(&icon).expect("应是 PNG");
        assert!(w >= 32, "非图片应给系统图标（≥32px），实际 {w}px");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn bmp等系统支持格式也能出缩略图() {
        // BMP 不在纯 Rust 解码器的常用集合里，但 ImageIO 原生支持 →
        // 应给出缩略图（8×8），而不是回退成类型图标。
        let dir = tempfile::tempdir().expect("临时目录");
        let bmp_path = dir.path().join("a.bmp");
        image::RgbImage::new(8, 8).save(&bmp_path).expect("写 bmp");

        let icon = icon_for_path(bmp_path.to_str().unwrap()).expect("应取到缩略图");
        let (w, h) = png_size_of_data_url(&icon).expect("应是 PNG");
        assert_eq!((w, h), (8, 8), "BMP 也应给出缩略图本身（8×8）");
    }

    /// 样本 JPEG：存储像素 64×32（横），EXIF Orientation = 6（顺时针转 90° 显示）
    #[cfg(target_os = "macos")]
    const JPEG_EXIF_6_B64: &str = concat!(
        "/9j/4QAiRXhpZgAASUkqAAgAAAABABIBAwABAAAABgAAAAAAAAD/4AAQSkZJRgABAgAAAQABAAD/wAARCAAgAEADAREAAhEBAxEB",
        "/9sAQwAIBgYHBgUIBwcHCQkICgwUDQwLCwwZEhMPFB0aHx4dGhwcICQuJyAiLCMcHCg3KSwwMTQ0NB8nOT04MjwuMzQy/9sAQwEJ",
        "CQkMCwwYDQ0YMiEcITIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIy/8QAHwAAAQUBAQEB",
        "AQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAk",
        "M2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKj",
        "pKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAA",
        "AAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl",
        "8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmq",
        "srO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDlq8M/VAoAKACgDnK/cD8e",
        "CgAoAKAOjr8PP2EKACgAoA5yv3A/HgoAKACgDo6/Dz9hCgAoAKAOcr9wPx4KACgAoA6Ovw8/YQoAKACgDnK/cD8eCgAoAKAP/9k=",
    );

    #[cfg(target_os = "macos")]
    #[test]
    fn 竖拍照片的缩略图按_exif_方向转正_finder同款() {
        // 存储像素 64×32（横），EXIF Orientation=6（顺时针转 90° 显示）。
        // 最长边限制为 32px：转正后应是竖图 16×32；不应用 EXIF 则是横图 32×16。
        let dir = tempfile::tempdir().expect("临时目录");
        let jpg = dir.path().join("portrait.jpg");
        std::fs::write(&jpg, base64_decode(JPEG_EXIF_6_B64).expect("样本可解码")).expect("写 jpg");
        let icon = icon_for_path(jpg.to_str().unwrap()).expect("应取到缩略图");
        let (w, h) = png_size_of_data_url(&icon).expect("应是 PNG");
        assert!(
            h > w,
            "EXIF 方向=6 的照片缩略图应是竖图（16×32），实际 {w}×{h}"
        );
        assert_eq!((w, h), (16, 32));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn 系统图标光栅化到32px_不吃内存() {
        // NSWorkspace 的图标是**多表示**的（16/32/…/1024）。直接取 TIFF 会拿到
        // 1024×1024 的最大表示（实测单个 508 KB）→ 几百行的目录树会吃掉几百 MB。
        // 所以必须显式光栅化到 32×32。
        let icon = icon_for_path("/tmp").expect("应取到系统文件夹图标");
        let (w, h) = png_size_of_data_url(&icon).expect("应是 PNG");
        assert_eq!((w, h), (32, 32), "系统图标应光栅化到 32×32，实际 {w}×{h}");

        let b64 = icon.strip_prefix("data:image/png;base64,").unwrap();
        let bytes = base64_decode(b64).expect("应能解码");
        assert!(
            bytes.len() < 20 * 1024,
            "单个图标应远小于 20 KB，实际 {} KB",
            bytes.len() / 1024
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn 同一路径重复请求命中缓存() {
        let a = icon_for_path("/tmp");
        let b = icon_for_path("/tmp");
        assert_eq!(a, b);
    }
}
