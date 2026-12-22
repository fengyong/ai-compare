//! 快照（.bcss）读写与只读 VFS Provider（FR-SNAP-001/002）。
//!
//! 文件格式：UTF-8 NDJSON（首行 magic/version 头 + 每行一个目录项 JSON 对象），
//! 用 `serde_json` 序列化保证文件名中的引号/反斜杠/换行符都安全转义。
//! 快照只保存目录项元数据与可选 CRC-32，**不保存文件内容**：
//! - `stat` / `list_dir` 正常返回目录树；
//! - `stored_crc32` 返回保存时的 CRC（配合 `save-crc` 选项，CRC 比较无需文件内容）；
//! - `read_file_bytes` 返回 `Unsupported`（二进制/规则内容比较在无内容快照上不适用，
//!   符合 BC 快照语义），写操作全部走默认 `Unsupported` 且能力位只有 `READ`。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{BufRead, Read};
use std::path::Path;

use async_trait::async_trait;

use crate::{EntryKind, StatInfo, VfsCaps, VfsDirEntry, VfsError, VfsPath, VfsProvider};

/// 写入快照的单项
#[derive(Debug, Clone)]
pub struct SnapshotItem {
    pub path: String,
    pub kind: EntryKind,
    pub size: u64,
    pub mtime_ms: u64,
    pub crc32: Option<u32>,
    /// DOS 属性位（写入 ADR 行字段 `attr`；读取时回填 StatInfo.dos_attrs）
    pub dos_attrs: u8,
}

/// ADR C4 `.aicss` 头部元数据（记住源基文件夹 `base`、生成时间 `created` 与保存选项 `options`）
#[derive(Debug, Clone)]
pub struct SnapshotHeader {
    pub base: String,
    pub created_ms: u64,
    pub options: serde_json::Value,
}

const ZSTD_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];
const AICSS_MAGIC: &str = "ai-compare-aicss";
const LEGACY_MAGIC: &str = "ai-compare-snapshot";

fn kind_str(k: EntryKind) -> &'static str {
    match k {
        EntryKind::File => "file",
        EntryKind::Dir => "dir",
        EntryKind::Symlink => "symlink",
    }
}

fn parse_kind(s: &str) -> Option<EntryKind> {
    match s {
        "file" => Some(EntryKind::File),
        "dir" => Some(EntryKind::Dir),
        "symlink" => Some(EntryKind::Symlink),
        _ => None,
    }
}

/// 把条目序列化为单行 JSON（供 `write_snapshot_file` 调用）
pub fn item_json_line(item: &SnapshotItem) -> String {
    let mut v = serde_json::json!({
        "path": item.path.replace('\\', "/"),
        "kind": kind_str(item.kind),
        "size": item.size,
        "mtimeMs": item.mtime_ms,
    });
    if let Some(crc) = item.crc32 {
        v["crc32"] = serde_json::json!(crc);
    }
    serde_json::to_string(&v).expect("snapshot item JSON 序列化不会失败")
}

/// 写快照文件（覆盖写）
pub fn write_snapshot_file(path: &Path, items: &[SnapshotItem]) -> Result<(), VfsError> {
    let mut buf = String::from("{\"magic\":\"ai-compare-snapshot\",\"version\":1}\n");
    for it in items {
        buf.push_str(&item_json_line(it));
        buf.push('\n');
    }
    std::fs::write(path, buf.as_bytes())?;
    Ok(())
}

/// ADR `.aicss` 行格式：`{rel_path, kind, size, mtime, attr?, crc32?}`（另保留 `kind` 区分目录/符号链接）
fn aicss_item_json_line(item: &SnapshotItem) -> String {
    let mut v = serde_json::json!({
        "rel_path": item.path.replace('\\', "/"),
        "kind": kind_str(item.kind),
        "size": item.size,
        "mtime": item.mtime_ms,
    });
    if item.dos_attrs != 0 {
        v["attr"] = serde_json::json!(item.dos_attrs);
    }
    if let Some(crc) = item.crc32 {
        v["crc32"] = serde_json::json!(crc);
    }
    serde_json::to_string(&v).expect("aicss item JSON 序列化不会失败")
}

/// 写自有开放快照格式 `.aicss`（ADR C4：zstd 压缩 JSON 行流，头含 base/created/options）。
/// 注意：`.bcss` 是 BC 专有二进制扩展名，自有格式不应伪装成 BC 快照。
pub fn write_aicss_file(
    path: &Path,
    header: &SnapshotHeader,
    items: &[SnapshotItem],
) -> Result<(), VfsError> {
    let mut text = serde_json::json!({
        "magic": AICSS_MAGIC,
        "version": 1,
        "base": header.base,
        "created": header.created_ms,
        "options": header.options,
    })
    .to_string();
    text.push('\n');
    for it in items {
        text.push_str(&aicss_item_json_line(it));
        text.push('\n');
    }
    let compressed = zstd::stream::encode_all(text.as_bytes(), 3)
        .map_err(|e| VfsError::Io(std::io::Error::other(format!("zstd 压缩失败: {e}"))))?;
    std::fs::write(path, compressed)?;
    Ok(())
}

fn decode_file_text(path: &Path) -> Result<String, VfsError> {
    let bytes = std::fs::read(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => VfsError::NotFound {
            path: path.display().to_string(),
        },
        _ => VfsError::Io(e),
    })?;
    if bytes.starts_with(&ZSTD_MAGIC) {
        let plain = zstd::stream::decode_all(&bytes[..])
            .map_err(|e| VfsError::InvalidPath(format!("快照 zstd 解压失败: {e}")))?;
        String::from_utf8(plain)
            .map_err(|_| VfsError::InvalidPath("快照解压后不是合法 UTF-8".into()))
    } else {
        String::from_utf8(bytes).map_err(|_| VfsError::InvalidPath("快照不是合法 UTF-8".into()))
    }
}

fn parse_header_line(text: &str) -> Result<(SnapshotHeader, bool), VfsError> {
    let first = text
        .lines()
        .find(|l| !l.trim().is_empty())
        .ok_or_else(|| VfsError::InvalidPath("空快照文件".into()))?;
    let hv: serde_json::Value = serde_json::from_str(first)
        .map_err(|e| VfsError::InvalidPath(format!("快照头不是合法 JSON: {e}")))?;
    let magic = hv.get("magic").and_then(|v| v.as_str()).unwrap_or("");
    if magic == AICSS_MAGIC {
        Ok((
            SnapshotHeader {
                base: hv
                    .get("base")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                created_ms: hv.get("created").and_then(|v| v.as_u64()).unwrap_or(0),
                options: hv
                    .get("options")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({})),
            },
            true,
        ))
    } else if magic == LEGACY_MAGIC {
        Ok((
            SnapshotHeader {
                base: String::new(),
                created_ms: 0,
                options: serde_json::json!({}),
            },
            false,
        ))
    } else {
        Err(VfsError::InvalidPath(
            "不是受支持的快照文件（缺 aicss/ai-compare-snapshot magic）".into(),
        ))
    }
}

/// 只读取快照头部（不解压/解析全部条目，快速探测文件是否为本工具快照）。
pub fn read_snapshot_header(path: &Path) -> Result<SnapshotHeader, VfsError> {
    let file = std::fs::File::open(path)?;
    let mut line = String::new();
    if file.metadata()?.len() >= 4 {
        let reader: Box<dyn BufRead> = if zstd_header_peek(path) {
            Box::new(std::io::BufReader::new(
                zstd::stream::read::Decoder::new(file)
                    .map_err(|e| VfsError::InvalidPath(format!("zstd 解码器打开失败: {e}")))?,
            ))
        } else {
            Box::new(std::io::BufReader::new(file))
        };
        // 头部行上限 64 KiB：恶意/二进制大文件无换行符时最多读 64 KiB，防内存爆涨
        reader
            .take(64 * 1024)
            .read_line(&mut line)
            .map_err(|e| VfsError::InvalidPath(format!("读取快照头失败: {e}")))?;
    }
    if line.trim().is_empty() {
        return Err(VfsError::InvalidPath("空快照文件".into()));
    }
    let text = format!("{line}\n");
    parse_header_line(&text).map(|(h, _)| h)
}

fn zstd_header_peek(path: &Path) -> bool {
    std::fs::File::open(path)
        .ok()
        .and_then(|mut f| {
            let mut b = [0u8; 4];
            f.read_exact(&mut b).ok().map(|_| b)
        })
        .map(|b| b == ZSTD_MAGIC)
        .unwrap_or(false)
}

/// 只读快照 Provider（内部键为 `/` 分隔的相对路径，根为 `""`）
pub struct SnapshotFs {
    entries: BTreeMap<String, StatInfo>,
    crcs: HashMap<String, u32>,
    dirs: BTreeSet<String>,
    header: SnapshotHeader,
}

impl SnapshotFs {
    /// 生成快照时记录的源基文件夹（FR-SNAP-001 自动配对源文件夹；无记录返回 None）
    pub fn header_base(&self) -> Option<&str> {
        if self.header.base.is_empty() {
            None
        } else {
            Some(&self.header.base)
        }
    }

    pub fn header_created_ms(&self) -> u64 {
        self.header.created_ms
    }
}

fn normalize_rel(p: &VfsPath) -> String {
    p.as_str().trim_matches('/').to_string()
}

fn valid_rel(raw: &str) -> Result<String, VfsError> {
    let norm = raw.replace('\\', "/");
    let mut out = Vec::new();
    for seg in norm.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                return Err(VfsError::InvalidPath(format!("快照路径含越界 ..: {raw}")));
            }
            s => out.push(s),
        }
    }
    Ok(out.join("/"))
}

impl SnapshotFs {
    pub fn from_file(path: &Path) -> Result<Self, VfsError> {
        let text = decode_file_text(path)?;
        Self::from_text_stream(&text)
    }

    pub fn from_ndjson(text: &str) -> Result<Self, VfsError> {
        Self::from_text_stream(text)
    }

    fn from_text_stream(text: &str) -> Result<Self, VfsError> {
        let (header, is_aicss) = parse_header_line(text)?;
        let mut lines = text.lines().filter(|l| !l.trim().is_empty());
        let _ = lines.next(); // 跳过头部行
        let mut entries = BTreeMap::new();
        let mut crcs = HashMap::new();
        let mut dirs = BTreeSet::new();
        dirs.insert(String::new()); // 根目录恒存在
        for (lineno, line) in lines.enumerate() {
            let v: serde_json::Value = serde_json::from_str(line).map_err(|e| {
                VfsError::InvalidPath(format!("快照第 {} 行 JSON 错误: {e}", lineno + 2))
            })?;
            let raw_path = v
                .get(if is_aicss { "rel_path" } else { "path" })
                .or_else(|| v.get("path"))
                .or_else(|| v.get("rel_path"))
                .and_then(|x| x.as_str())
                .ok_or_else(|| {
                    VfsError::InvalidPath(format!("快照第 {} 行缺路径字段", lineno + 2))
                })?;
            let rel = valid_rel(raw_path)?;
            if rel.is_empty() {
                continue;
            }
            let kind = parse_kind(v.get("kind").and_then(|x| x.as_str()).unwrap_or("file"))
                .ok_or_else(|| VfsError::InvalidPath(format!("快照未知条目种类: {raw_path}")))?;
            let size = v.get("size").and_then(|x| x.as_u64()).unwrap_or(0);
            let mtime_ms = v
                .get(if is_aicss { "mtime" } else { "mtimeMs" })
                .or_else(|| v.get("mtime_ms"))
                .or_else(|| v.get("mtimeMs"))
                .and_then(|x| x.as_u64())
                .unwrap_or(0);
            if let Some(crc) = v.get("crc32").and_then(|x| x.as_u64()) {
                if crc <= u64::from(u32::MAX) {
                    crcs.insert(rel.clone(), crc as u32);
                }
            }
            let dos_attrs = v.get("attr").and_then(|x| x.as_u64()).unwrap_or(0).min(255) as u8;
            // 补齐所有祖先目录
            let mut acc = String::new();
            for seg in rel.split('/').take(rel.matches('/').count()) {
                if !acc.is_empty() {
                    acc.push('/');
                }
                acc.push_str(seg);
                dirs.insert(acc.clone());
            }
            if kind == EntryKind::Dir {
                dirs.insert(rel.clone());
            }
            entries.insert(
                rel,
                StatInfo {
                    size,
                    mtime_ms,
                    kind,
                    unix_mode: None,
                    uid: None,
                    gid: None,
                    dos_attrs,
                },
            );
        }
        Ok(SnapshotFs {
            entries,
            crcs,
            dirs,
            header,
        })
    }

    fn stat_of(&self, rel: &str) -> Option<StatInfo> {
        if rel.is_empty() {
            return Some(StatInfo {
                size: 0,
                mtime_ms: 0,
                kind: EntryKind::Dir,
                unix_mode: None,
                uid: None,
                gid: None,
                dos_attrs: 0,
            });
        }
        if let Some(st) = self.entries.get(rel) {
            return Some(*st);
        }
        if self.dirs.contains(rel) {
            return Some(StatInfo {
                size: 0,
                mtime_ms: 0,
                kind: EntryKind::Dir,
                unix_mode: None,
                uid: None,
                gid: None,
                dos_attrs: 0,
            });
        }
        None
    }
}

#[async_trait]
impl VfsProvider for SnapshotFs {
    fn scheme(&self) -> &'static str {
        "bcss"
    }

    fn capabilities(&self) -> VfsCaps {
        VfsCaps::READ
    }

    async fn stat(&self, path: &VfsPath) -> Result<StatInfo, VfsError> {
        let rel = normalize_rel(path);
        self.stat_of(&rel).ok_or_else(|| VfsError::NotFound {
            path: path.as_str().to_string(),
        })
    }

    async fn list_dir(&self, path: &VfsPath) -> Result<Vec<VfsDirEntry>, VfsError> {
        let dir = normalize_rel(path);
        if self.stat_of(&dir).map(|s| s.kind) != Some(EntryKind::Dir) {
            return Err(VfsError::NotADirectory {
                path: path.as_str().to_string(),
            });
        }
        let prefix = if dir.is_empty() {
            String::new()
        } else {
            format!("{dir}/")
        };
        let mut children: BTreeSet<String> = BTreeSet::new();
        for name in self.dirs.range(prefix.clone()..) {
            if !name.starts_with(&prefix) {
                break;
            }
            let rest = &name[prefix.len()..];
            if !rest.is_empty() && !rest.contains('/') {
                children.insert(name.clone());
            }
        }
        for (name, _) in self.entries.range(prefix.clone()..) {
            if !name.starts_with(&prefix) {
                break;
            }
            let rest = &name[prefix.len()..];
            if !rest.is_empty() && !rest.contains('/') {
                children.insert(name.clone());
            }
        }
        let mut out = Vec::with_capacity(children.len());
        for full in children {
            if let Some(stat) = self.stat_of(&full) {
                let name = full.rsplit('/').next().unwrap_or(&full).to_string();
                out.push(VfsDirEntry { name, stat });
            }
        }
        Ok(out)
    }

    async fn read_file_bytes(&self, path: &VfsPath) -> Result<Vec<u8>, VfsError> {
        Err(VfsError::Unsupported(format!(
            "快照不含文件内容，无法读取字节（可使用 CRC 比较）: {}",
            path.as_str()
        )))
    }

    async fn read_range(
        &self,
        path: &VfsPath,
        _offset: u64,
        _len: usize,
    ) -> Result<Vec<u8>, VfsError> {
        self.read_file_bytes(path).await
    }

    async fn stored_crc32(&self, path: &VfsPath) -> Result<Option<u32>, VfsError> {
        Ok(self.crcs.get(&normalize_rel(path)).copied())
    }
}

/// 判断路径是否为本工具可读的 `.aicss` / 旧版容器快照文件（必须是普通文件且头部 magic 合法）。
/// 目录名含 `.bcss` 子串（如 `/proj.bcss-backup/src`）或 BC 专有二进制文件一律返回 false。
pub fn is_snapshot_file(path: &Path) -> bool {
    path.is_file() && read_snapshot_header(path).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_roundtrip_list_stat_and_crc() {
        let items = vec![
            SnapshotItem {
                path: "sub/a.txt".into(),
                kind: EntryKind::File,
                size: 5,
                mtime_ms: 1000,
                crc32: Some(12345),
                dos_attrs: 0,
            },
            SnapshotItem {
                path: "子 目录/换\"行\n名.bin".into(),
                kind: EntryKind::File,
                size: 2,
                mtime_ms: 2000,
                crc32: None,
                dos_attrs: 0,
            },
            SnapshotItem {
                path: "empty".into(),
                kind: EntryKind::Dir,
                size: 0,
                mtime_ms: 0,
                crc32: None,
                dos_attrs: 0,
            },
        ];
        let mut text = String::from("{\"magic\":\"ai-compare-snapshot\",\"version\":1}\n");
        for it in &items {
            text.push_str(&item_json_line(it));
            text.push('\n');
        }
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let fs = SnapshotFs::from_ndjson(&text).unwrap();
            let root = VfsPath::parse("/").unwrap();
            let top = fs.list_dir(&root).await.unwrap();
            let mut names: Vec<_> = top.iter().map(|e| e.name.as_str()).collect();
            names.sort();
            assert_eq!(names, vec!["empty", "sub", "子 目录"]);
            let sub = fs.list_dir(&VfsPath::parse("sub").unwrap()).await.unwrap();
            assert_eq!(sub.len(), 1);
            assert_eq!(sub[0].stat.size, 5);
            let p = VfsPath::parse("sub/a.txt").unwrap();
            assert_eq!(fs.stored_crc32(&p).await.unwrap(), Some(12345));
            assert!(fs.read_file_bytes(&p).await.is_err());
            // 含换行/引号文件名精确往返（不因 NDJSON 分行被破坏）
            let special = fs
                .stat(&VfsPath::parse("子 目录/换\"行\n名.bin").unwrap())
                .await
                .unwrap();
            assert_eq!(special.size, 2);
        });
    }

    #[test]
    fn aicss_zstd_roundtrip_keeps_header_base_and_fields() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("s.aicss");
        let header = SnapshotHeader {
            base: "/orig/base".into(),
            created_ms: 1_700_000_000_000,
            options: serde_json::json!({"saveCrc": true}),
        };
        let items = vec![
            SnapshotItem {
                path: "sub/a.txt".into(),
                kind: EntryKind::File,
                size: 3,
                mtime_ms: 123_456,
                crc32: Some(99),
                dos_attrs: 0x20,
            },
            SnapshotItem {
                path: "空目录".into(),
                kind: EntryKind::Dir,
                size: 0,
                mtime_ms: 0,
                crc32: None,
                dos_attrs: 0,
            },
        ];
        write_aicss_file(&p, &header, &items).unwrap();
        // 磁盘上确实是 zstd 帧而非明文
        let raw = std::fs::read(&p).unwrap();
        assert!(raw.starts_with(&ZSTD_MAGIC));
        let h = read_snapshot_header(&p).unwrap();
        assert_eq!(h.base, "/orig/base");
        assert_eq!(h.created_ms, 1_700_000_000_000);
        assert!(is_snapshot_file(&p));
        assert!(!is_snapshot_file(&dir.path().join("nonexistent.aicss")));

        let fs = SnapshotFs::from_file(&p).unwrap();
        assert_eq!(fs.header_base(), Some("/orig/base"));
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let st = fs
                .stat(&VfsPath::parse("sub/a.txt").unwrap())
                .await
                .unwrap();
            assert_eq!(st.size, 3);
            assert_eq!(st.mtime_ms, 123_456);
            assert_eq!(st.dos_attrs, 0x20);
            assert_eq!(
                fs.stored_crc32(&VfsPath::parse("sub/a.txt").unwrap())
                    .await
                    .unwrap(),
                Some(99)
            );
            let root = fs.list_dir(&VfsPath::parse("/").unwrap()).await.unwrap();
            assert_eq!(root.len(), 2);
        });
        // 伪 .bcss / 非快照文件不能被误判为快照
        let fake = dir.path().join("other.bcss");
        std::fs::write(&fake, b"BC proprietary binary...").unwrap();
        assert!(!is_snapshot_file(&fake));
        // 10 MiB 无换行大二进制文件快速返回 false（有 64 KiB 读取上限，不会整文件读入）
        let big = dir.path().join("big.bcss");
        std::fs::write(&big, vec![0x41u8; 10 * 1024 * 1024]).unwrap();
        assert!(!is_snapshot_file(&big));
    }
}
