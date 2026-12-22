//! P12 scheme 路由：按路径前缀分发到对应 Provider。
//!
//! - 无 scheme（`/abs/path`、`C:/path`、相对）→ [`LocalFs`]
//! - `zip://<本地归档>![内部路径]` → [`ZipFsMut`]（可写归档；同归档路径
//!   复用同一实例，write-through 自动回写）
//! - `ftp://` → 内嵌 `FtpFs`（按 authority 复用控制连接）；`ftps://` / `sftp://` → 明确 Unsupported
//!
//! [`RouteFs`] 实现 [`VfsProvider`]：引擎/CLI 以单一 provider 服务
//! 「本地目录 vs 压缩包内 vs 远程」混合会话（两侧 scheme 可不同）。
//! 路径的 scheme 部分由 [`VfsPath::parse`] 词法保留（大小写原样）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;

use crate::ftp::{split_ftp_uri, FtpFs};
use crate::snapshot::SnapshotFs;
use crate::zip::ZipFsMut;
use crate::{StatInfo, VfsCaps, VfsDirEntry, VfsError, VfsPath, VfsProvider};

/// 检测路径是否带 ai-vfs 认识的 scheme（zip/bcss/aicss/ftp/ftps/sftp）
pub fn scheme_of(s: &str) -> Option<&'static str> {
    // 前缀比较必须走字节：路径里可能有非 ASCII 字符（如中文目录名），
    // `s[..p.len()]` 按字节下标切在多字节字符中间会 panic
    // （"end byte index N is not a char boundary"），进而让整条 RPC
    // 以 handler panic 收场。字节切片没有字符边界要求。
    let lower_prefix =
        |p: &str| s.len() > p.len() && s.as_bytes()[..p.len()].eq_ignore_ascii_case(p.as_bytes());
    if lower_prefix("zip://") {
        Some("zip")
    } else if lower_prefix("ftps://") {
        Some("ftps")
    } else if lower_prefix("ftp://") {
        Some("ftp")
    } else if lower_prefix("sftp://") {
        Some("sftp")
    } else if lower_prefix("bcss://") {
        Some("bcss")
    } else if lower_prefix("aicss://") {
        Some("aicss")
    } else {
        None
    }
}

/// 拆 zip URI：`zip://<本地归档路径>![内部路径]` -> (归档路径, 内部路径或空)。
/// 归档路径不含 `!`（zip 条目名允许 `!`，分隔取**第一个** `!`）。
fn split_scheme_uri(s: &str, scheme_prefix: &str) -> Option<(String, String)> {
    let rest = s
        .get(..scheme_prefix.len())
        .filter(|p| p.eq_ignore_ascii_case(scheme_prefix))
        .map(|_| &s[scheme_prefix.len()..])?;
    match rest.split_once('!') {
        Some((archive, inner)) => Some((archive.to_string(), inner.to_string())),
        None => Some((rest.to_string(), String::new())),
    }
}

fn split_zip_uri(s: &str) -> Option<(String, String)> {
    split_scheme_uri(s, "zip://")
}

fn split_bcss_uri(s: &str) -> Option<(String, String)> {
    split_scheme_uri(s, "bcss://")
}

/// 无 scheme 路径里的归档边界候选：`.zip` / `.aicss` / `.bcss` 之后须为 `/` 或结尾。
/// 返回 `(边界结束下标, 是否快照)`，按下标升序。
fn archive_boundaries(s: &str) -> Vec<(usize, bool)> {
    let lower = s.to_ascii_lowercase();
    let bytes = s.as_bytes();
    let mut out = Vec::new();
    for (idx, _) in lower.match_indices(".zip") {
        let end = idx + 4;
        if end == s.len() || bytes[end] == b'/' {
            out.push((end, false));
        }
    }
    for ext in [".aicss", ".bcss"] {
        for (idx, _) in lower.match_indices(ext) {
            let end = idx + ext.len();
            if end == s.len() || bytes[end] == b'/' {
                out.push((end, true));
            }
        }
    }
    out.sort_by_key(|(end, _)| *end);
    out
}

/// 无状态裸归档**内部路径**匹配（不含归档文件根本身）。
///
/// 设计要点（替代原先的全局 `bare_roots` 注册表——注册表跨会话共享且永不清理，
/// 会导致会话 A 打开过的 `a.zip` 在会话 B 目录比较中仍被劫持成容器）：
/// - 精确等于归档路径（如 `/dir/data.zip`）**一律走本地文件**，不当作归档容器；
///   会话要把裸归档当目录根打开时由入口调用 [`canonical_dir_session_root`] 转成显式 scheme。
/// - `<真实本地 .zip/.aicss/.bcss 文件>/<内部子路径>` 在操作系统上不可能与真实本地文件
///   同时存在（`archive` 已是普通文件，其下不可能有目录项），因此内路径匹配**无歧义**，
///   不依赖任何全局可变状态，天然跨会话隔离。
fn bare_archive_inner_match(s: &str) -> Option<(String, String, bool)> {
    let mut best: Option<(usize, bool)> = None;
    for (end, is_snap) in archive_boundaries(s) {
        if end >= s.len() {
            continue; // 排除精确归档文件根
        }
        if !std::path::Path::new(&s[..end]).is_file() {
            continue;
        }
        if best.map(|(b, _)| end > b).unwrap_or(true) {
            best = Some((end, is_snap));
        }
    }
    let (end, is_snap) = best?;
    Some((s[..end].to_string(), s[end + 1..].to_string(), is_snap))
}

/// 目录会话根规范化：把裸 `.zip` / `.aicss` / `.bcss` 归档文件根转成显式容器 URI
/// （`zip://<archive>!` / `aicss://<archive>!`），使扫描器拼出的所有子路径都带显式 scheme。
/// 显式 URI 或普通目录/内部路径原样返回。
pub fn canonical_dir_session_root(path: &VfsPath) -> VfsPath {
    let s = path.as_str();
    if scheme_of(s).is_some() {
        return path.clone();
    }
    for (end, is_snap) in archive_boundaries(s) {
        if end != s.len() || !std::path::Path::new(&s[..end]).is_file() {
            continue;
        }
        let scheme = if is_snap { "aicss" } else { "zip" };
        if let Ok(v) = VfsPath::parse(&format!("{scheme}://{}!", &s[..end])) {
            return v;
        }
    }
    path.clone()
}

fn transport_kind(s: &str) -> Option<&'static str> {
    if let Some(sc) = scheme_of(s) {
        return Some(sc);
    }
    bare_archive_inner_match(s).map(|(_, _, is_snap)| if is_snap { "bcss" } else { "zip" })
}

/// 剥 scheme 前缀的包装 Provider：`zip://repo.zip!/a.txt` -> 内层收到 `a.txt`。
/// 内层命名空间为条目相对路径（[`ZipFsMut`]）。
struct ZipPrefixProvider {
    inner: Arc<ZipFsMut>,
    /// 剥除前缀（`zip:///repo.zip!`，含尾分隔）
    base: String,
    /// 无 scheme 直接输入的归档路径前缀（如 `/a/b.zip`）
    bare_root: String,
}

impl ZipPrefixProvider {
    fn strip(&self, path: &VfsPath) -> Result<VfsPath, VfsError> {
        let s = path.as_str();
        let rel = if let Some(r) = s.strip_prefix(&self.base) {
            r.to_string()
        } else if s == self.bare_root {
            String::new()
        } else if let Some(r) =
            s.strip_prefix(&format!("{}/", self.bare_root.trim_end_matches('/')))
        {
            r.to_string()
        } else {
            return Err(VfsError::InvalidPath(format!("路径不属于该归档: {s}")));
        };
        let rel = rel.trim_start_matches('/');
        if rel.is_empty() {
            Ok(VfsPath::parse("/").expect("根路径恒可解析"))
        } else {
            VfsPath::parse(rel)
        }
    }
}

#[async_trait]
impl VfsProvider for ZipPrefixProvider {
    fn scheme(&self) -> &'static str {
        "zip"
    }

    fn capabilities(&self) -> VfsCaps {
        self.inner.capabilities()
    }

    async fn stat(&self, path: &VfsPath) -> Result<StatInfo, VfsError> {
        self.inner.stat(&self.strip(path)?).await
    }

    async fn list_dir(&self, path: &VfsPath) -> Result<Vec<VfsDirEntry>, VfsError> {
        self.inner.list_dir(&self.strip(path)?).await
    }

    async fn read_file_bytes(&self, path: &VfsPath) -> Result<Vec<u8>, VfsError> {
        self.inner.read_file_bytes(&self.strip(path)?).await
    }

    async fn stored_crc32(&self, path: &VfsPath) -> Result<Option<u32>, VfsError> {
        self.inner.stored_crc32(&self.strip(path)?).await
    }

    async fn write_file_bytes(&self, path: &VfsPath, data: &[u8]) -> Result<(), VfsError> {
        self.inner.write_file_bytes(&self.strip(path)?, data).await
    }

    async fn mkdir(&self, path: &VfsPath) -> Result<(), VfsError> {
        self.inner.mkdir(&self.strip(path)?).await
    }

    async fn rename(&self, from: &VfsPath, to: &VfsPath) -> Result<(), VfsError> {
        self.inner
            .rename(&self.strip(from)?, &self.strip(to)?)
            .await
    }

    async fn remove(&self, path: &VfsPath, recursive: bool) -> Result<(), VfsError> {
        self.inner.remove(&self.strip(path)?, recursive).await
    }

    async fn copy_file(&self, from: &VfsPath, to: &VfsPath) -> Result<(), VfsError> {
        self.inner
            .copy_file(&self.strip(from)?, &self.strip(to)?)
            .await
    }

    async fn set_mtime(&self, path: &VfsPath, mtime_ms: u64) -> Result<(), VfsError> {
        self.inner.set_mtime(&self.strip(path)?, mtime_ms).await
    }
}

/// 快照前缀包装：`bcss://s.bcss!sub/a` 或裸路径 `s.bcss/sub/a` -> 内层相对路径
struct SnapshotPrefixProvider {
    inner: Arc<SnapshotFs>,
    /// 归档/快照容器本地文件路径（不含 scheme）
    archive: String,
}

impl SnapshotPrefixProvider {
    fn strip(&self, path: &VfsPath) -> Result<VfsPath, VfsError> {
        let s = path.as_str();
        // scheme 形态（aicss://<archive>!sub 或 bcss://<archive>!sub）：去 scheme 后剥 <archive>!
        if scheme_of(s).is_some() {
            if let Some((_, rest)) = s.split_once("://") {
                if let Some(rel) = rest.strip_prefix(&format!("{}!", self.archive)) {
                    return make_inner_vfs_path(rel);
                }
            }
            return Err(VfsError::InvalidPath("路径不属于该快照前缀".into()));
        }
        // 裸内部路径形态：<archive>/sub
        if let Some(rel) = s.strip_prefix(&format!("{}/", self.archive.trim_end_matches('/'))) {
            return make_inner_vfs_path(rel);
        }
        Err(VfsError::InvalidPath("路径不属于该快照前缀".into()))
    }
}

fn make_inner_vfs_path(rel: &str) -> Result<VfsPath, VfsError> {
    let rel = rel.trim_start_matches('/');
    if rel.is_empty() {
        Ok(VfsPath::parse("/").expect("根路径恒可解析"))
    } else {
        VfsPath::parse(rel)
    }
}

#[async_trait]
impl VfsProvider for SnapshotPrefixProvider {
    fn scheme(&self) -> &'static str {
        "bcss"
    }

    fn capabilities(&self) -> VfsCaps {
        self.inner.capabilities()
    }

    async fn stat(&self, path: &VfsPath) -> Result<StatInfo, VfsError> {
        self.inner.stat(&self.strip(path)?).await
    }

    async fn list_dir(&self, path: &VfsPath) -> Result<Vec<VfsDirEntry>, VfsError> {
        self.inner.list_dir(&self.strip(path)?).await
    }

    async fn read_file_bytes(&self, path: &VfsPath) -> Result<Vec<u8>, VfsError> {
        self.inner.read_file_bytes(&self.strip(path)?).await
    }

    async fn read_range(
        &self,
        path: &VfsPath,
        offset: u64,
        len: usize,
    ) -> Result<Vec<u8>, VfsError> {
        self.inner.read_range(&self.strip(path)?, offset, len).await
    }

    async fn stored_crc32(&self, path: &VfsPath) -> Result<Option<u32>, VfsError> {
        self.inner.stored_crc32(&self.strip(path)?).await
    }
}

/// FTP 前缀包装：`ftp://[user:pass@]host[:port]/rel` -> `FtpFs`（root = 服务器根）相对路径。
/// 按 authority 缓存：同一服务器+同一用户的多个目录会话复用同一控制连接。
/// 所有错误文案均不回显 authority（可能含密码）。
struct FtpPrefixProvider {
    inner: Arc<FtpFs>,
    authority: String,
}

impl FtpPrefixProvider {
    fn strip(&self, path: &VfsPath) -> Result<VfsPath, VfsError> {
        let s = path.as_str();
        let rest = s.split_once("://").map(|(_, r)| r).unwrap_or(s);
        let rel = if rest == self.authority || rest == format!("{}/", self.authority) {
            String::new()
        } else if let Some(r) = rest.strip_prefix(&format!("{}/", self.authority)) {
            r.to_string()
        } else {
            return Err(VfsError::InvalidPath("路径不属于该 FTP 服务器前缀".into()));
        };
        let rel = rel.trim_start_matches('/');
        if rel.is_empty() {
            VfsPath::parse("/")
        } else {
            VfsPath::parse(rel)
        }
    }
}

#[async_trait]
impl VfsProvider for FtpPrefixProvider {
    fn scheme(&self) -> &'static str {
        "ftp"
    }

    fn capabilities(&self) -> VfsCaps {
        self.inner.capabilities()
    }

    async fn stat(&self, path: &VfsPath) -> Result<StatInfo, VfsError> {
        self.inner.stat(&self.strip(path)?).await
    }

    async fn list_dir(&self, path: &VfsPath) -> Result<Vec<VfsDirEntry>, VfsError> {
        self.inner.list_dir(&self.strip(path)?).await
    }

    async fn read_file_bytes(&self, path: &VfsPath) -> Result<Vec<u8>, VfsError> {
        self.inner.read_file_bytes(&self.strip(path)?).await
    }

    async fn read_range(
        &self,
        path: &VfsPath,
        offset: u64,
        len: usize,
    ) -> Result<Vec<u8>, VfsError> {
        self.inner.read_range(&self.strip(path)?, offset, len).await
    }

    async fn write_file_bytes(&self, path: &VfsPath, data: &[u8]) -> Result<(), VfsError> {
        self.inner.write_file_bytes(&self.strip(path)?, data).await
    }

    async fn mkdir(&self, path: &VfsPath) -> Result<(), VfsError> {
        self.inner.mkdir(&self.strip(path)?).await
    }

    async fn rename(&self, from: &VfsPath, to: &VfsPath) -> Result<(), VfsError> {
        self.inner
            .rename(&self.strip(from)?, &self.strip(to)?)
            .await
    }

    async fn remove(&self, path: &VfsPath, recursive: bool) -> Result<(), VfsError> {
        self.inner.remove(&self.strip(path)?, recursive).await
    }

    async fn copy_file(&self, from: &VfsPath, to: &VfsPath) -> Result<(), VfsError> {
        self.inner
            .copy_file(&self.strip(from)?, &self.strip(to)?)
            .await
    }

    async fn set_mtime(&self, path: &VfsPath, mtime_ms: u64) -> Result<(), VfsError> {
        self.inner.set_mtime(&self.strip(path)?, mtime_ms).await
    }
}

/// scheme 路由 Provider（P12）：单一入口服务混合来源会话。
pub struct RouteFs {
    local: Arc<dyn VfsProvider>,
    /// zip 归档实例缓存（同归档路径复用同一 ZipFsMut，跨方法状态一致）
    zips: Mutex<HashMap<String, Arc<ZipPrefixProvider>>>,
    snaps: Mutex<HashMap<String, Arc<SnapshotPrefixProvider>>>,
    ftp: Mutex<HashMap<String, Arc<FtpPrefixProvider>>>,
}

impl Default for RouteFs {
    fn default() -> Self {
        Self::new()
    }
}

impl RouteFs {
    pub fn new() -> Self {
        RouteFs {
            local: Arc::new(crate::LocalFs::new()),
            zips: Mutex::new(HashMap::new()),
            snaps: Mutex::new(HashMap::new()),
            ftp: Mutex::new(HashMap::new()),
        }
    }

    fn zip_provider(&self, archive: &str) -> Result<Arc<ZipPrefixProvider>, VfsError> {
        let mut zips = self.zips.lock().expect("route zip 缓存锁中毒");
        if let Some(p) = zips.get(archive) {
            return Ok(p.clone());
        }
        let inner = Arc::new(ZipFsMut::from_file(std::path::Path::new(archive))?);
        let base = format!("zip://{archive}!");
        let prefixed = Arc::new(ZipPrefixProvider {
            inner,
            base,
            bare_root: archive.to_string(),
        });
        zips.insert(archive.to_string(), prefixed.clone());
        Ok(prefixed)
    }

    fn snap_provider(&self, archive: &str) -> Result<Arc<SnapshotPrefixProvider>, VfsError> {
        let mut snaps = self.snaps.lock().expect("route snapshot 缓存锁中毒");
        if let Some(p) = snaps.get(archive) {
            return Ok(p.clone());
        }
        let inner = Arc::new(SnapshotFs::from_file(std::path::Path::new(archive))?);
        let prefixed = Arc::new(SnapshotPrefixProvider {
            inner,
            archive: archive.to_string(),
        });
        snaps.insert(archive.to_string(), prefixed.clone());
        Ok(prefixed)
    }

    fn ftp_provider(&self, full_uri: &str) -> Result<Arc<FtpPrefixProvider>, VfsError> {
        // split_ftp_uri 解析 authority/config；仅用 host:port 作为缓存键会导致不同用户串号，
        // 因此缓存键用完整 authority 字符串（仅存内存 HashMap，绝不写入错误文案）。
        let rest = full_uri
            .split_once("://")
            .map(|(_, r)| r)
            .unwrap_or(full_uri);
        let authority = rest.split('/').next().unwrap_or("").to_string();
        let mut map = self.ftp.lock().expect("route ftp 缓存锁中毒");
        if let Some(p) = map.get(&authority) {
            return Ok(p.clone());
        }
        let (cfg, _root) = split_ftp_uri(full_uri)?;
        let inner = Arc::new(FtpFs::new(cfg, "/".to_string()));
        let prov = Arc::new(FtpPrefixProvider {
            inner,
            authority: authority.clone(),
        });
        map.insert(authority, prov.clone());
        Ok(prov)
    }

    /// 按路径取目标 provider；zip / 快照归档惰性装载并缓存；已登记的裸 `.zip` / `.bcss` 直开
    fn route(&self, path: &VfsPath) -> Result<Arc<dyn VfsProvider>, VfsError> {
        match scheme_of(path.as_str()) {
            None => {
                if let Some((archive, _, is_bcss)) = bare_archive_inner_match(path.as_str()) {
                    if is_bcss {
                        return Ok(self.snap_provider(&archive)?);
                    }
                    return Ok(self.zip_provider(&archive)?);
                }
                Ok(self.local.clone())
            }
            Some("zip") => {
                let (archive, _) = split_zip_uri(path.as_str())
                    .ok_or_else(|| VfsError::InvalidPath(path.as_str().to_string()))?;
                Ok(self.zip_provider(&archive)?)
            }
            Some("bcss") => {
                let (archive, _) = split_bcss_uri(path.as_str())
                    .ok_or_else(|| VfsError::InvalidPath(path.as_str().to_string()))?;
                Ok(self.snap_provider(&archive)?)
            }
            Some("aicss") => {
                let (archive, _) = split_scheme_uri(path.as_str(), "aicss://")
                    .ok_or_else(|| VfsError::InvalidPath("aicss URI 格式错误".into()))?;
                Ok(self.snap_provider(&archive)?)
            }
            Some("ftp") => Ok(self.ftp_provider(path.as_str())?),
            Some("ftps") => Err(VfsError::Unsupported(
                "ftps:// 需真实 FTPS 服务器验证，P12-c 后续批次交付".into(),
            )),
            Some("sftp") => Err(VfsError::Unsupported(
                "sftp:// 属 P12-c 后半（SFTP provider 评估接入中）".into(),
            )),
            Some(other) => Err(VfsError::Unsupported(format!("未知 scheme: {other}"))),
        }
    }
}

#[async_trait]
impl VfsProvider for RouteFs {
    fn scheme(&self) -> &'static str {
        "route"
    }

    fn capabilities(&self) -> VfsCaps {
        // 路由面能力取并集语义无意义（本地满配 + zip 可写 + 远程未接）；
        // 执行层按具体 provider 协商——这里声明读（最保守公共面）
        VfsCaps::READ
    }

    fn capabilities_for(&self, path: &VfsPath) -> VfsCaps {
        // 路由失败（ftps/sftp 等未支持的 scheme）时只声明读：写门控先挡住，
        // 真正的 Unsupported 文案由 open/read 路径给出。
        self.route(path)
            .map(|p| p.capabilities())
            .unwrap_or(VfsCaps::READ)
    }

    async fn read_range(
        &self,
        path: &VfsPath,
        offset: u64,
        len: usize,
    ) -> Result<Vec<u8>, VfsError> {
        // 必须转发：默认实现会全量读，本地大文件的格式嗅探就退化成整文件读盘
        self.route(path)?.read_range(path, offset, len).await
    }

    async fn same_object(&self, from: &VfsPath, to: &VfsPath) -> Result<bool, VfsError> {
        match (transport_kind(from.as_str()), transport_kind(to.as_str())) {
            (None, None) => self.local.same_object(from, to).await,
            _ => Ok(from == to),
        }
    }

    async fn stat(&self, path: &VfsPath) -> Result<StatInfo, VfsError> {
        self.route(path)?.stat(path).await
    }

    async fn list_dir(&self, path: &VfsPath) -> Result<Vec<VfsDirEntry>, VfsError> {
        self.route(path)?.list_dir(path).await
    }

    async fn read_file_bytes(&self, path: &VfsPath) -> Result<Vec<u8>, VfsError> {
        self.route(path)?.read_file_bytes(path).await
    }

    async fn stored_crc32(&self, path: &VfsPath) -> Result<Option<u32>, VfsError> {
        self.route(path)?.stored_crc32(path).await
    }

    async fn write_file_bytes(&self, path: &VfsPath, data: &[u8]) -> Result<(), VfsError> {
        self.route(path)?.write_file_bytes(path, data).await
    }

    async fn mkdir(&self, path: &VfsPath) -> Result<(), VfsError> {
        self.route(path)?.mkdir(path).await
    }

    async fn mkdir_all(&self, path: &VfsPath) -> Result<(), VfsError> {
        // 仅本地支持父链逐级创建；zip 内经 write/mkdir 组合由执行层处理
        if transport_kind(path.as_str()).is_none() {
            return self.local.mkdir_all(path).await;
        }
        self.route(path)?.mkdir_all(path).await
    }

    async fn rename(&self, from: &VfsPath, to: &VfsPath) -> Result<(), VfsError> {
        // 跨 scheme 重命名不支持（本地<->zip 内容搬运应走 copy+delete 组合）
        match (transport_kind(from.as_str()), transport_kind(to.as_str())) {
            (None, None) => self.local.rename(from, to).await,
            (Some(a), Some(b)) if a == b => self.route(from)?.rename(from, to).await,
            _ => Err(VfsError::Unsupported(
                "跨来源 rename 不支持（用 copy+delete）".into(),
            )),
        }
    }

    async fn remove(&self, path: &VfsPath, recursive: bool) -> Result<(), VfsError> {
        self.route(path)?.remove(path, recursive).await
    }

    async fn copy_file(&self, from: &VfsPath, to: &VfsPath) -> Result<(), VfsError> {
        match (transport_kind(from.as_str()), transport_kind(to.as_str())) {
            (None, None) => self.local.copy_file(from, to).await,
            // 本地 -> zip：读源字节写入 zip（zip 侧 write_file 覆盖语义）
            (None, Some("zip")) => {
                let data = self.local.read_file_bytes(from).await?;
                self.route(to)?.write_file_bytes(to, &data).await
            }
            // zip -> 本地：读条目字节写本地
            (Some("zip"), None) => {
                let data = self.route(from)?.read_file_bytes(from).await?;
                self.local.write_file_bytes(to, &data).await
            }
            (Some(a), Some(b)) if a == b => self.route(from)?.copy_file(from, to).await,
            _ => Err(VfsError::Unsupported("该来源组合的 copy 暂不支持".into())),
        }
    }

    async fn set_mtime(&self, path: &VfsPath, mtime_ms: u64) -> Result<(), VfsError> {
        self.route(path)?.set_mtime(path, mtime_ms).await
    }
}

/// 按路径字符串构造会话级 provider（供引擎/CLI 的既有单 provider 形态）：
/// 含显式 scheme 或指向归档内部/归档根形态时返回无状态 RouteFs；纯本地路径返回 LocalFs。
pub fn provider_for_session(any_spec_path: &str) -> Arc<dyn VfsProvider> {
    if transport_kind(any_spec_path).is_some()
        || (scheme_of(any_spec_path).is_none()
            && archive_boundaries(any_spec_path)
                .iter()
                .any(|(end, _)| *end == any_spec_path.len()))
    {
        Arc::new(RouteFs::new())
    } else {
        Arc::new(crate::LocalFs::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::zip::build_test_zip;

    fn temp_zip(entries: &[(&str, &[u8])]) -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("repo.zip");
        std::fs::write(&path, build_test_zip(entries)).unwrap();
        (dir, path)
    }

    /// 回归：路径含多字节字符时前缀探测不得 panic。
    ///
    /// 旧实现按字节下标切 `s[..p.len()]`——切点落在多字节字符中间时
    /// Rust 直接 panic（"end byte index N is not a char boundary"），
    /// 整条 RPC 以 handler panic 收场（真实路径：/Us 索）。
    #[test]
    fn scheme_of_handles_multibyte_paths() {
        // 切点正好落在多字节字符中间（"zip://" 是 6 字节，索 从第 4 字节起）
        assert_eq!(scheme_of("/Us 索"), None);
        assert_eq!(scheme_of("/User 索"), None);
        // 非 ASCII 前缀仍不得被误判为已知 scheme
        assert_eq!(scheme_of("/索"), None);
        // 正常路径不受影响
        assert_eq!(scheme_of("/tmp/a.txt"), None);
        assert_eq!(scheme_of("zip:///repo.zip!/a.txt"), Some("zip"));
        assert_eq!(scheme_of("ZIP:///repo.zip!/a.txt"), Some("zip"));
        assert_eq!(scheme_of("ftp://host/x"), Some("ftp"));
        assert_eq!(scheme_of("ftps://host/x"), Some("ftps"));
        assert_eq!(scheme_of("sftp://host/x"), Some("sftp"));
    }

    #[test]
    fn vfs_path_preserves_scheme() {
        // scheme:// 原样保留；其后路径规范化
        let p = VfsPath::parse("zip:///repo.zip!/src/main.rs").unwrap();
        assert_eq!(p.as_str(), "zip:///repo.zip!/src/main.rs");
        // 空段/点段规范化只作用 scheme 后路径
        let p = VfsPath::parse("zip:///repo.zip!/src/./sub//x.rs").unwrap();
        assert_eq!(p.as_str(), "zip:///repo.zip!/src/sub/x.rs");
        // Windows 盘符在 scheme 后保留
        let p = VfsPath::parse("zip://C:/data/repo.zip").unwrap();
        assert_eq!(p.as_str(), "zip://C:/data/repo.zip");
        // ftp 形态
        let p = VfsPath::parse("ftp://host.example.com/pub/f.txt").unwrap();
        assert_eq!(p.as_str(), "ftp://host.example.com/pub/f.txt");
        // 无 scheme 路径行为不变
        let p = VfsPath::parse("/a/b/c.txt").unwrap();
        assert_eq!(p.as_str(), "/a/b/c.txt");
        // scheme 大小写原样保留（路由端大小写不敏感识别）
        let p = VfsPath::parse("ZIP:///r.zip!/a").unwrap();
        assert_eq!(p.as_str(), "ZIP:///r.zip!/a");
    }

    #[test]
    fn scheme_of_detects_known_prefixes() {
        assert_eq!(scheme_of("zip:///a.zip"), Some("zip"));
        assert_eq!(scheme_of("FTP://host"), Some("ftp"));
        assert_eq!(scheme_of("sftp://host"), Some("sftp"));
        assert_eq!(scheme_of("ftps://host"), Some("ftps"));
        assert_eq!(scheme_of("/plain/path"), None);
        assert_eq!(scheme_of("C:/win.txt"), None);
    }

    #[tokio::test]
    async fn routefs_local_unaffected() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.txt");
        std::fs::write(&f, b"local").unwrap();
        let rf = RouteFs::new();
        let p = VfsPath::parse(&f.display().to_string()).unwrap();
        assert_eq!(rf.read_file_bytes(&p).await.unwrap(), b"local");
    }

    #[tokio::test]
    async fn routefs_zip_read_write_through() {
        let (_dir, zip_path) = temp_zip(&[("src/a.txt", b"alpha"), ("src/b.log", b"beta")]);
        let rf = RouteFs::new();
        let uri = format!("zip://{}!/src/a.txt", zip_path.display());
        let p = VfsPath::parse(&uri).unwrap();
        // 读
        assert_eq!(rf.read_file_bytes(&p).await.unwrap(), b"alpha");
        assert_eq!(
            rf.stored_crc32(&p).await.unwrap(),
            Some(crate::crc32::crc32(b"alpha"))
        );
        // 写（write-through：落盘）
        rf.write_file_bytes(&p, b"ALPHA-2").await.unwrap();
        // 同实例读回
        assert_eq!(rf.read_file_bytes(&p).await.unwrap(), b"ALPHA-2");
        // 落盘验证：重新独立装载归档
        let fresh = ZipFsMut::from_file(&zip_path).unwrap();
        assert_eq!(
            fresh
                .read_file_bytes(&VfsPath::parse("/src/a.txt").unwrap())
                .await
                .unwrap(),
            b"ALPHA-2"
        );
        // 目录列举
        let dir_uri = format!("zip://{}!/src", zip_path.display());
        let entries = rf
            .list_dir(&VfsPath::parse(&dir_uri).unwrap())
            .await
            .unwrap();
        let mut names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        names.sort();
        assert_eq!(names, vec!["a.txt", "b.log"]);
    }

    #[tokio::test]
    async fn routefs_local_to_zip_copy() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("local.txt");
        std::fs::write(&local, b"from local fs").unwrap();
        let (_zdir, zip_path) = temp_zip(&[("seed.txt", b"s")]);
        let rf = RouteFs::new();
        rf.copy_file(
            &VfsPath::parse(&local.display().to_string()).unwrap(),
            &VfsPath::parse(&format!("zip://{}!/copied/local.txt", zip_path.display())).unwrap(),
        )
        .await
        .unwrap();
        // 落盘 + 父链自动建立
        let fresh = ZipFsMut::from_file(&zip_path).unwrap();
        assert_eq!(
            fresh
                .read_file_bytes(&VfsPath::parse("/copied/local.txt").unwrap())
                .await
                .unwrap(),
            b"from local fs"
        );
    }

    #[tokio::test]
    async fn routefs_cross_scheme_rename_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("a.txt");
        std::fs::write(&local, b"x").unwrap();
        let (_zdir, zip_path) = temp_zip(&[("z.txt", b"z")]);
        let rf = RouteFs::new();
        let err = rf
            .rename(
                &VfsPath::parse(&local.display().to_string()).unwrap(),
                &VfsPath::parse(&format!("zip://{}!/moved.txt", zip_path.display())).unwrap(),
            )
            .await
            .unwrap_err();
        assert!(matches!(err, VfsError::Unsupported(_)));
    }

    #[tokio::test]
    async fn ftp_scheme_gated_unsupported() {
        // ftps/sftp 门控为 Unsupported：不构造 provider、不发网络命令，不回显凭据；
        // ftp:// 已接通 FtpFs 路由，单独验证路由可用与连接错误不泄露密码。
        let rf = RouteFs::new();
        for s in ["ftps://u:p@host/pub", "sftp://u:p@host/pub"] {
            let p = VfsPath::parse(s).unwrap();
            assert!(
                matches!(rf.route(&p), Err(VfsError::Unsupported(_))),
                "{s} route 应门控为 Unsupported"
            );
            let err = rf.stat(&p).await.unwrap_err();
            assert!(matches!(err, VfsError::Unsupported(_)), "{s} stat 应门控");
            let msg = format!("{err}");
            assert!(!msg.contains("u:p@"), "{s} 错误文案不应含凭据: {msg}");
            assert!(!msg.contains(s), "{s} 错误文案不应回显完整 URI: {msg}");
        }
        // provider_for_session 对 ftp 仍返回路由面（scheme=route），由 route 门控
        let p = provider_for_session("ftp://host");
        assert_eq!(p.scheme(), "route");
    }

    #[test]
    fn provider_for_session_local_is_localfs_semantics() {
        // 纯本地路径返回 LocalFs（无 scheme）——P0 行为不变
        let p = provider_for_session("/some/dir");
        assert_eq!(p.scheme(), "file");
        let p = provider_for_session("zip:///r.zip");
        assert_eq!(p.scheme(), "route");
    }

    // ---------------- R3-14：按路径协商能力 + range 读转发 ----------------

    /// 混合会话的能力位必须按来源回答：本地满配、zip 可写、未支持 scheme 只读。
    #[test]
    fn capabilities_for_answers_per_source() {
        let rf = RouteFs::new();
        let local = VfsPath::parse("/tmp/aic-caps-probe").unwrap();
        assert!(rf.capabilities_for(&local).has(VfsCaps::DELETE));
        assert!(rf.capabilities_for(&local).has(VfsCaps::MOVE));

        let (_d, zip) = temp_zip(&[("a.txt", b"A")]);
        let zp = VfsPath::parse(&format!("zip://{}!/a.txt", zip.display())).unwrap();
        assert!(rf.capabilities_for(&zp).has(VfsCaps::DELETE));

        // FTP 已接通 FtpFs（RFC 959 删除/写入/移动能力由 FtpFs::capabilities 声明）
        let fp = VfsPath::parse("ftp://h/p").unwrap();
        assert!(rf.capabilities_for(&fp).has(VfsCaps::DELETE));
        for s in ["ftps://h/p", "sftp://h/p"] {
            let p = VfsPath::parse(s).unwrap();
            assert!(
                !rf.capabilities_for(&p).has(VfsCaps::DELETE),
                "{s} 不应声称删除能力"
            );
        }
        // 全局能力位仍是最保守公共面（不因本次改动被放大）
        assert_eq!(rf.capabilities(), VfsCaps::READ);
    }

    /// range 读必须转发到目标 provider：本地与 zip 都要给出正确切片与 EOF 短读。
    #[tokio::test]
    async fn read_range_slices_both_sources() {
        let rf = RouteFs::new();
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("big.txt");
        std::fs::write(&local, b"0123456789").unwrap();
        let lp = VfsPath::parse(local.to_str().unwrap()).unwrap();
        assert_eq!(rf.read_range(&lp, 3, 4).await.unwrap(), b"3456");
        assert_eq!(rf.read_range(&lp, 8, 100).await.unwrap(), b"89");

        let (_d, zip) = temp_zip(&[("a.txt", b"0123456789")]);
        let zp = VfsPath::parse(&format!("zip://{}!/a.txt", zip.display())).unwrap();
        assert_eq!(rf.read_range(&zp, 3, 4).await.unwrap(), b"3456");
        assert_eq!(rf.read_range(&zp, 8, 100).await.unwrap(), b"89");
    }

    /// 回归：裸归档路由无全局状态——裸归档根本身始终按本地文件处理，
    /// 内路径可路由；会话 A 以显式容器 URI 打开归档不影响会话 B 同路径子文件。
    #[tokio::test]
    async fn bare_archive_inner_routing_is_stateless_and_never_hijacks_file_root() {
        let (_dir, zip_path) = temp_zip(&[("x.txt", b"abc")]);
        let rf = RouteFs::new();
        let root_file = VfsPath::parse(&zip_path.display().to_string()).unwrap();

        // 未做任何全局登记：裸 .zip 根本身永远是本地普通文件，字节可读
        assert_eq!(
            rf.stat(&root_file).await.unwrap().kind,
            crate::EntryKind::File
        );
        assert_eq!(
            rf.read_file_bytes(&root_file).await.unwrap(),
            std::fs::read(&zip_path).unwrap()
        );

        // 显式 zip:// 容器根（等价会话 A 打开归档目录）正常工作
        let canon_root = canonical_dir_session_root(&root_file);
        assert!(canon_root.as_str().starts_with("zip://"));
        assert_eq!(
            rf.stat(&canon_root).await.unwrap().kind,
            crate::EntryKind::Dir
        );
        let scheme_inner = canon_root.join("x.txt");
        assert_eq!(rf.read_file_bytes(&scheme_inner).await.unwrap(), b"abc");

        // 裸内部路径也可无状态路由（OS 上不可能与本地文件同名共存）
        let inner = VfsPath::parse(&format!("{}/x.txt", zip_path.display())).unwrap();
        assert_eq!(rf.read_file_bytes(&inner).await.unwrap(), b"abc");

        // 即使会话 A 刚刚以归档方式访问过，普通目录会话拿到的同名子路径仍读原始 zip 字节
        assert_eq!(
            rf.read_file_bytes(&root_file).await.unwrap(),
            std::fs::read(&zip_path).unwrap()
        );
    }

    #[tokio::test]
    async fn routefs_ftp_routes_and_strips_authority_without_leaking_password() {
        let rf = RouteFs::new();
        // 路由成功（不再 Unsupported 门控）
        let p = VfsPath::parse("ftp://u:secretpw@127.0.0.1:1/pub/a.txt").unwrap();
        let prov = rf.route(&p).expect("ftp route 已接通");
        assert_eq!(prov.scheme(), "ftp");
        // 不可达端口：报连接 Io 错误而非门控 Unsupported，且错误文案不含密码
        let err = rf.stat(&p).await.unwrap_err();
        assert!(
            matches!(err, VfsError::Io(_)),
            "不可达端口应为 Io 连接错误: {err}"
        );
        let msg = format!("{err}");
        assert!(!msg.contains("secretpw"), "错误不得含密码: {msg}");
        assert!(!msg.contains("u:secretpw@"), "错误不得含 userinfo: {msg}");
    }

    #[test]
    fn vfs_path_overflow_error_never_echoes_ftp_credentials() {
        let err = VfsPath::parse("ftp://u:secretpw@host/../../a").unwrap_err();
        let msg = format!("{err}");
        assert!(msg.contains("越界路径"));
        assert!(!msg.contains("secretpw"), "越界错误不得含密码: {msg}");
        assert!(
            !msg.contains("u:secretpw@"),
            "越界错误不得含 userinfo: {msg}"
        );
    }
}
