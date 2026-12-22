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
}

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

/// 只读快照 Provider（内部键为 `/` 分隔的相对路径，根为 `""`）
pub struct SnapshotFs {
    entries: BTreeMap<String, StatInfo>,
    crcs: HashMap<String, u32>,
    dirs: BTreeSet<String>,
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
        let text = std::fs::read_to_string(path).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => VfsError::NotFound {
                path: path.display().to_string(),
            },
            _ => VfsError::Io(e),
        })?;
        Self::from_ndjson(&text)
    }

    pub fn from_ndjson(text: &str) -> Result<Self, VfsError> {
        let mut lines = text.lines().filter(|l| !l.trim().is_empty());
        let header = lines
            .next()
            .ok_or_else(|| VfsError::InvalidPath("空快照文件".into()))?;
        let hv: serde_json::Value = serde_json::from_str(header)
            .map_err(|e| VfsError::InvalidPath(format!("快照头不是合法 JSON: {e}")))?;
        if hv.get("magic").and_then(|v| v.as_str()) != Some("ai-compare-snapshot") {
            return Err(VfsError::InvalidPath(
                "不是 ai-compare 快照文件（缺 magic）".into(),
            ));
        }
        let mut entries = BTreeMap::new();
        let mut crcs = HashMap::new();
        let mut dirs = BTreeSet::new();
        dirs.insert(String::new()); // 根目录恒存在
        for (lineno, line) in lines.enumerate() {
            let v: serde_json::Value = serde_json::from_str(line).map_err(|e| {
                VfsError::InvalidPath(format!("快照第 {} 行 JSON 错误: {e}", lineno + 2))
            })?;
            let raw_path = v
                .get("path")
                .and_then(|x| x.as_str())
                .ok_or_else(|| VfsError::InvalidPath(format!("快照第 {} 行缺 path", lineno + 2)))?;
            let rel = valid_rel(raw_path)?;
            if rel.is_empty() {
                continue;
            }
            let kind = parse_kind(v.get("kind").and_then(|x| x.as_str()).unwrap_or("file"))
                .ok_or_else(|| VfsError::InvalidPath(format!("快照未知条目种类: {raw_path}")))?;
            let size = v.get("size").and_then(|x| x.as_u64()).unwrap_or(0);
            let mtime_ms = v.get("mtimeMs").and_then(|x| x.as_u64()).unwrap_or(0);
            if let Some(crc) = v.get("crc32").and_then(|x| x.as_u64()) {
                if crc <= u64::from(u32::MAX) {
                    crcs.insert(rel.clone(), crc as u32);
                }
            }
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
                    dos_attrs: 0,
                },
            );
        }
        Ok(SnapshotFs {
            entries,
            crcs,
            dirs,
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
            },
            SnapshotItem {
                path: "子 目录/换\"行\n名.bin".into(),
                kind: EntryKind::File,
                size: 2,
                mtime_ms: 2000,
                crc32: None,
            },
            SnapshotItem {
                path: "empty".into(),
                kind: EntryKind::Dir,
                size: 0,
                mtime_ms: 0,
                crc32: None,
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
}
