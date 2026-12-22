//! P12-c：FTP Provider（suppaftp 12 tokio，纯 Rust）。
//!
//! URI 形态（凭据**内存态**，协议/持久化层不落盘）：
//! `ftp://[user[:pass]@]host[:port]/root`。
//!
//! 模型：连接惰性建立 + 单流复用（会话请求已串行，docs/03 §2.3）；连接层失败
//! （服务器空闲踢线 / 断链）即丢弃坏流，**下一次调用**重连；不在同一次调用里重放
//! 命令——写操作（rm/rename/put）首次可能已在服务器生效，重放会重复执行或把
//! "已成功"变成报错。`stat` 文件走 SIZE+MDTM，目录判定以
//! LIST 成功为准；`list_dir` MLSD 优先（RFC3659）回退 LIST+POSIX/DOS 解析；
//! 返回行全部解析失败时报错而非空集（SEC-03：防镜像同步把非空目录判空真删）；
//! `copy_file` 经 RETR+STOR 组合（RFC 959 无服务器端 copy）；`set_mtime`
//! 需 MFMT 非标扩展，本实现 Unsupported（与 BC 行为差异已记录）。
//!
//! 已知边界：
//! - `retr`/`put_file` 全量内存（大文件流式分页属后续优化）
//! - **FTPS（AUTH TLS）暂缓**：rustls verifier 构造与 into_secure 类型转换
//!   需真实 FTPS 服务器验证（route 层 ftps:// 报 Unsupported，后续批次交付）
//! - SFTP 属独立 provider（ssh 系协议栈，P12-c 后半）

use std::pin::Pin;
use std::sync::Arc;

use async_trait::async_trait;
use suppaftp::list::File as ListFile;
use suppaftp::tokio::AsyncFtpStream;
use suppaftp::types::FileType as FtpTransferType;
use tokio::io::AsyncReadExt;

use crate::{EntryKind, StatInfo, VfsCaps, VfsDirEntry, VfsError, VfsPath, VfsProvider};

/// 连接与鉴权配置（凭据内存态）
#[derive(Debug, Clone)]
pub struct FtpConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
}

/// 错误文案用的脱敏 URI：去掉 authority 里的 `user[:pass]@`，绝不回显凭据。
///
/// 过去三个错误分支直接回显完整 URI，`ftp://` 接通后畸形 URI（如缺主机名）会把
/// 密码带进 CLI stderr / 引擎错误 / 日志。
fn redact_uri(s: &str) -> String {
    let (head, tail) = match s.split_once("://") {
        Some((scheme, rest)) => (format!("{scheme}://"), rest),
        None => (String::new(), s),
    };
    let (authority, path) = match tail.split_once('/') {
        Some((a, p)) => (a, Some(p)),
        None => (tail, None),
    };
    let hostport = match authority.rsplit_once('@') {
        Some((_, h)) => h,
        None => authority,
    };
    match path {
        Some(p) => format!("{head}{hostport}/{p}"),
        None => format!("{head}{hostport}"),
    }
}

/// 拆 `ftp://[user[:pass]@]host[:port]/root` -> (配置, 服务器根路径)。
/// 缺省 user=anonymous、pass 空、port 21；用户信息不进入根路径。
pub fn split_ftp_uri(s: &str) -> Result<(FtpConfig, String), VfsError> {
    let (scheme, rest) = s
        .split_once("://")
        .ok_or_else(|| VfsError::InvalidPath(format!("非 URI 形态: {}", redact_uri(s))))?;
    if !scheme.eq_ignore_ascii_case("ftp") {
        return Err(VfsError::InvalidPath(format!(
            "非 ftp URI: {}",
            redact_uri(s)
        )));
    }
    let (authority, path) = match rest.split_once('/') {
        Some((a, p)) => (a, format!("/{p}")),
        None => (rest, "/".to_string()),
    };
    let (userinfo, hostport) = match authority.rsplit_once('@') {
        Some((u, h)) => (u, h),
        None => ("anonymous", authority),
    };
    let (user, password) = match userinfo.split_once(':') {
        Some((u, p)) => (u.to_string(), p.to_string()),
        None => (userinfo.to_string(), String::new()),
    };
    let (host, port) = match hostport.rsplit_once(':') {
        Some((h, p)) => (
            h.to_string(),
            p.parse::<u16>()
                .map_err(|_| VfsError::InvalidPath(format!("非法端口: {p}")))?,
        ),
        None => (hostport.to_string(), 21),
    };
    if host.is_empty() {
        return Err(VfsError::InvalidPath(format!(
            "缺主机名: {}",
            redact_uri(s)
        )));
    }
    Ok((
        FtpConfig {
            host,
            port,
            user,
            password,
        },
        path,
    ))
}

/// FTP Provider：单流复用 + 失败重连一次。
pub struct FtpFs {
    config: FtpConfig,
    /// 服务器路径根前缀（URI path；条目相对路径拼接于此）
    root: String,
    stream: tokio::sync::Mutex<Option<AsyncFtpStream>>,
}

impl FtpFs {
    pub fn new(config: FtpConfig, root: String) -> Self {
        FtpFs {
            config,
            root,
            stream: tokio::sync::Mutex::new(None),
        }
    }

    /// 相对路径 -> 服务器绝对路径（root 拼接）
    fn server_path(&self, rel: &str) -> String {
        let rel = rel.trim_start_matches('/');
        if rel.is_empty() {
            return if self.root.is_empty() {
                "/".into()
            } else {
                self.root.clone()
            };
        }
        if self.root.ends_with('/') {
            format!("{}{}", self.root, rel)
        } else if self.root.is_empty() {
            format!("/{rel}")
        } else {
            format!("{}/{}", self.root, rel)
        }
    }

    /// 取流（惰性连接；单次执行——P12 简化：连接失败即报错，
    /// 断线自动重连属健壮性优化后续批次）。闭包 move 捕获 Arc 数据（'static），
    /// trait &self 下经 state 引用注入流。
    async fn with_stream<T, F>(&self, op: F) -> Result<T, VfsError>
    where
        T: Send,
        F: for<'a> FnOnce(
            &'a mut AsyncFtpStream,
        ) -> Pin<
            Box<dyn std::future::Future<Output = Result<T, suppaftp::FtpError>> + Send + 'a>,
        >,
    {
        let mut guard = self.stream.lock().await;
        if guard.is_none() {
            *guard = Some(self.connect().await?);
        }
        let stream = guard.as_mut().expect("已建立连接");
        let res = op(stream).await.map_err(ftp_err);
        if matches!(res, Err(VfsError::Io(_))) {
            // 连接层失败：丢弃坏流，下一次调用重连（否则坏流会一直留在锁里，
            // 一次瞬时断链就让整个会话永久失败）。本次命令不重放，见模块头注释。
            *guard = None;
        }
        res
    }

    async fn connect(&self) -> Result<AsyncFtpStream, VfsError> {
        let addr = format!("{}:{}", self.config.host, self.config.port);
        // 连接 + 登录 + 切目录 + 传输类型整体限时：只包 connect 时，登录阶段挂住仍会无限等
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            let mut stream = AsyncFtpStream::connect(&addr).await.map_err(ftp_err)?;
            stream
                .login(&self.config.user, &self.config.password)
                .await
                .map_err(ftp_err)?;
            if !self.root.is_empty() && self.root != "/" {
                stream.cwd(&self.root).await.map_err(ftp_err)?;
            }
            stream
                .transfer_type(FtpTransferType::Binary)
                .await
                .map_err(ftp_err)?;
            Ok::<AsyncFtpStream, VfsError>(stream)
        })
        .await
        .map_err(|_| {
            VfsError::Io(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("ftp 连接超时（15s）: {addr}"),
            ))
        })?
    }
}

fn ftp_err(e: suppaftp::FtpError) -> VfsError {
    // 连接层 IO 错误（拒绝连接/DNS 失败/断链）透传为 Io，避免误报“不支持的操作”；
    // suppaftp 的 Display 只含 io 错误与服务器状态码，不回显 PASS 密码。
    match e {
        suppaftp::FtpError::ConnectionError(io) => VfsError::Io(io),
        other => VfsError::Unsupported(format!("ftp: {other}")),
    }
}

fn not_found(path: &VfsPath) -> VfsError {
    VfsError::NotFound {
        path: path.as_str().to_string(),
    }
}

#[async_trait]
impl VfsProvider for FtpFs {
    fn scheme(&self) -> &'static str {
        "ftp"
    }

    fn capabilities(&self) -> VfsCaps {
        // 读 + 写面（RFC 959 标准命令族）；TOUCH 不支持（MFMT 非标）
        VfsCaps::READ
            .union(VfsCaps::WRITE)
            .union(VfsCaps::MKDIR)
            .union(VfsCaps::DELETE)
            .union(VfsCaps::MOVE)
            .union(VfsCaps::COPY)
    }

    async fn stat(&self, path: &VfsPath) -> Result<StatInfo, VfsError> {
        let rel = path.as_str().trim_start_matches('/').to_string();
        if rel.is_empty() {
            return Ok(StatInfo::minimal(0, 0, EntryKind::Dir));
        }
        let sp: Arc<str> = Arc::from(self.server_path(&rel).as_str());
        // 文件优先：SIZE + MDTM；SIZE 失败再探目录（LIST 成功即目录）
        let sp_arc: Arc<str> = sp.clone();
        let size_mdtm = self
            .with_stream(move |s| {
                let sp = sp_arc.clone();
                Box::pin(async move {
                    let size = s.size(&sp).await?;
                    let mdtm = s.mdtm(&sp).await?;
                    Ok((size, mdtm))
                })
            })
            .await;
        match size_mdtm {
            Ok((size, mdtm)) => {
                let mtime_ms = mdtm.and_utc().timestamp_millis().try_into().unwrap_or(0);
                return Ok(StatInfo {
                    size: size as u64,
                    mtime_ms,
                    kind: EntryKind::File,
                    unix_mode: None,
                    uid: None,
                    gid: None,
                    dos_attrs: 0,
                });
            }
            // 网络拒绝/超时/断链不能当成“文件不存在”：直接上抛真实 IO 错误
            Err(e @ VfsError::Io(_)) => return Err(e),
            Err(_) => {}
        }
        let dir_probe = self
            .with_stream(move |s| {
                let sp = sp.clone();
                Box::pin(async move { s.list(Some(&sp)).await.map(|_| ()) })
            })
            .await;
        match dir_probe {
            Ok(()) => return Ok(StatInfo::minimal(0, 0, EntryKind::Dir)),
            Err(e @ VfsError::Io(_)) => return Err(e),
            Err(_) => {}
        }
        Err(not_found(path))
    }

    async fn list_dir(&self, path: &VfsPath) -> Result<Vec<VfsDirEntry>, VfsError> {
        let rel = path.as_str().trim_start_matches('/').to_string();
        let sp: Arc<str> = Arc::from(self.server_path(&rel).as_str());
        // MLSD 优先（机器可读），失败回退 LIST+POSIX/DOS 解析
        let sp_arc: Arc<str> = sp.clone();
        let mlsd_lines = self
            .with_stream(move |s| {
                let sp = sp_arc.clone();
                Box::pin(async move { s.mlsd(Some(&sp)).await })
            })
            .await;
        let mut out = Vec::new();
        // 任何候选条目解析失败都不能发布部分快照，否则镜像可能删除遗漏项。
        let unparseable = |kind: &str| {
            VfsError::Unsupported(format!(
                "ftp: {kind} 含无法解析的候选条目，拒绝部分快照（SEC-03）"
            ))
        };
        match mlsd_lines {
            Ok(lines) => {
                for line in &lines {
                    // RFC 3659 的 cdir/pdir 是目录自身/父目录元数据，不是子条目。
                    if let Some((facts, name)) = line.split_once(' ') {
                        if !name.is_empty()
                            && facts.split(';').any(|fact| {
                                fact.split_once('=').is_some_and(|(key, value)| {
                                    key.eq_ignore_ascii_case("type")
                                        && (value.eq_ignore_ascii_case("cdir")
                                            || value.eq_ignore_ascii_case("pdir"))
                                })
                            })
                        {
                            continue;
                        }
                    }
                    // 12.2.1 的替代 API（FileParser）尚未落地，from_mlsx_line 为当前唯一入口
                    #[allow(deprecated)]
                    let f = ListFile::from_mlsx_line(line).map_err(|_| unparseable("MLSD"))?;
                    if f.name() != "." && f.name() != ".." {
                        out.push(list_file_to_entry(&f));
                    }
                }
            }
            Err(_) => {
                let lines = self
                    .with_stream(move |s| {
                        let sp = sp.clone();
                        Box::pin(async move { s.list(Some(&sp)).await })
                    })
                    .await?;
                for line in &lines {
                    // 只豁免合法的 ls 总容量元数据，不能吞掉 total 开头的坏条目。
                    let mut words = line.split_whitespace();
                    if words.next() == Some("total")
                        && words
                            .next()
                            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
                        && words.next().is_none()
                    {
                        continue;
                    }
                    // 同上：from_posix_line 为 12.2.1 当前入口
                    #[allow(deprecated)]
                    let f = ListFile::from_posix_line(line).map_err(|_| unparseable("LIST"))?;
                    let name = f.name().to_string();
                    if name == "." || name == ".." {
                        continue;
                    }
                    out.push(list_file_to_entry(&f));
                }
            }
        }
        Ok(out)
    }

    async fn read_file_bytes(&self, path: &VfsPath) -> Result<Vec<u8>, VfsError> {
        let sp: Arc<str> = Arc::from(
            self.server_path(path.as_str().trim_start_matches('/'))
                .as_str(),
        );
        self.with_stream(move |s| {
            let sp = sp.clone();
            Box::pin(async move {
                s.retr(&sp, |stream| {
                    Box::pin(async move {
                        let mut stream = stream;
                        let mut buf = Vec::new();
                        stream
                            .read_to_end(&mut buf)
                            .await
                            .map_err(suppaftp::FtpError::ConnectionError)?;
                        Ok((buf, stream))
                    })
                })
                .await
            })
        })
        .await
    }

    async fn write_file_bytes(&self, path: &VfsPath, data: &[u8]) -> Result<(), VfsError> {
        let sp: Arc<str> = Arc::from(
            self.server_path(path.as_str().trim_start_matches('/'))
                .as_str(),
        );
        let data = data.to_vec();
        self.with_stream(move |s| {
            let sp = sp.clone();
            Box::pin(async move {
                let mut cursor = std::io::Cursor::new(&*data);
                s.put_file(&sp, &mut cursor).await.map(|_| ())
            })
        })
        .await
    }

    async fn mkdir(&self, path: &VfsPath) -> Result<(), VfsError> {
        let sp: Arc<str> = Arc::from(
            self.server_path(path.as_str().trim_start_matches('/'))
                .as_str(),
        );
        self.with_stream(move |s| {
            let sp = sp.clone();
            Box::pin(async move { s.mkdir(&sp).await })
        })
        .await
    }

    async fn rename(&self, from: &VfsPath, to: &VfsPath) -> Result<(), VfsError> {
        let sp_from: Arc<str> = Arc::from(
            self.server_path(from.as_str().trim_start_matches('/'))
                .as_str(),
        );
        let sp_to: Arc<str> = Arc::from(
            self.server_path(to.as_str().trim_start_matches('/'))
                .as_str(),
        );
        self.with_stream(move |s| {
            let sp_from = sp_from.clone();
            let sp_to = sp_to.clone();
            Box::pin(async move { s.rename(&sp_from, &sp_to).await })
        })
        .await
    }

    async fn remove(&self, path: &VfsPath, recursive: bool) -> Result<(), VfsError> {
        let rel = path.as_str().trim_start_matches('/').to_string();
        let sp: Arc<str> = Arc::from(self.server_path(&rel).as_str());
        // 文件先试 DELE；失败按目录处理（RMD；递归则先清子树）
        let sp_arc: Arc<str> = sp.clone();
        let file_del = self
            .with_stream(move |s| {
                let sp = sp_arc.clone();
                Box::pin(async move { s.rm(&sp).await })
            })
            .await;
        if file_del.is_ok() {
            return Ok(());
        }
        if recursive {
            for entry in self.list_dir(path).await? {
                let child_rel = if rel.is_empty() {
                    entry.name.clone()
                } else {
                    format!("{rel}/{}", entry.name)
                };
                let child = VfsPath::parse(&format!("/{child_rel}"))?;
                Box::pin(self.remove(&child, true)).await?;
            }
            self.with_stream(move |s| {
                let sp = sp.clone();
                Box::pin(async move { s.rmdir(&sp).await })
            })
            .await
        } else {
            let children = self.list_dir(path).await?;
            if !children.is_empty() {
                return Err(VfsError::InvalidPath(format!(
                    "目录非空（需 recursive）: {rel}"
                )));
            }
            self.with_stream(move |s| {
                let sp = sp.clone();
                Box::pin(async move { s.rmdir(&sp).await })
            })
            .await
        }
    }

    async fn copy_file(&self, from: &VfsPath, to: &VfsPath) -> Result<(), VfsError> {
        // RFC 959 无服务器端 copy：RETR 内存 + STOR（P12 全量内存边界，同 read/write）
        let data = self.read_file_bytes(from).await?;
        self.write_file_bytes(to, &data).await
    }

    async fn set_mtime(&self, _path: &VfsPath, _mtime_ms: u64) -> Result<(), VfsError> {
        // RFC 3659 只定义读 MDTM；写时间戳需 MFMT 非标扩展——Unsupported（差异记录）
        Err(VfsError::Unsupported(
            "ftp: 服务器时间戳写回需 MFMT 非标扩展，暂不支持".into(),
        ))
    }
}

fn list_file_to_entry(f: &ListFile) -> VfsDirEntry {
    let kind = if f.is_directory() {
        EntryKind::Dir
    } else {
        EntryKind::File
    };
    let mtime_ms = f
        .modified()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    VfsDirEntry {
        name: f.name().to_string(),
        stat: StatInfo {
            size: f.size() as u64,
            mtime_ms,
            kind,
            unix_mode: None,
            uid: None,
            gid: None,
            dos_attrs: 0,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    /// 最小伪 FTP 服务器（单控制连接 + PASV 数据连接），覆盖 suppaftp 12
    /// 的命令序列：220 欢迎 → USER/PASS → TYPE → PASV/MLSD/LIST → 226。
    /// `mlsd` 为 None 时 MLSD 回 500（触发 LIST 回退）；否则经数据连接返回。
    async fn spawn_fake_ftp(list_payload: &'static str, mlsd: Option<&'static str>) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (ctrl, _) = listener.accept().await.unwrap();
            let (rd, mut wr) = ctrl.into_split();
            let mut lines = BufReader::new(rd).lines();
            wr.write_all(b"220 fake\r\n").await.unwrap();
            let mut data_listener: Option<TcpListener> = None;
            while let Ok(Some(line)) = lines.next_line().await {
                let cmd = line.split(' ').next().unwrap_or("").to_ascii_uppercase();
                match cmd.as_str() {
                    "USER" => wr.write_all(b"331 need password\r\n").await.unwrap(),
                    "PASS" => wr.write_all(b"230 logged in\r\n").await.unwrap(),
                    "TYPE" | "CWD" => wr.write_all(b"200 ok\r\n").await.unwrap(),
                    "PASV" => {
                        let dl = TcpListener::bind("127.0.0.1:0").await.unwrap();
                        let p = dl.local_addr().unwrap().port();
                        wr.write_all(
                            format!(
                                "227 Entering Passive Mode (127,0,0,1,{},{})\r\n",
                                p >> 8,
                                p & 0xff
                            )
                            .as_bytes(),
                        )
                        .await
                        .unwrap();
                        data_listener = Some(dl);
                    }
                    "MLSD" | "LIST" => {
                        let payload = if cmd == "MLSD" {
                            match mlsd {
                                Some(p) => p,
                                None => {
                                    wr.write_all(b"500 unknown command\r\n").await.unwrap();
                                    data_listener = None;
                                    continue;
                                }
                            }
                        } else {
                            list_payload
                        };
                        wr.write_all(b"150 opening\r\n").await.unwrap();
                        let dl = data_listener.take().expect("先 PASV");
                        let (mut ds, _) = dl.accept().await.unwrap();
                        ds.write_all(payload.as_bytes()).await.unwrap();
                        ds.shutdown().await.unwrap();
                        drop(ds);
                        wr.write_all(b"226 done\r\n").await.unwrap();
                    }
                    "QUIT" => {
                        wr.write_all(b"221 bye\r\n").await.unwrap();
                        break;
                    }
                    _ => wr.write_all(b"500 unknown\r\n").await.unwrap(),
                }
            }
        });
        port
    }

    async fn fake_fs(list_payload: &'static str, mlsd: Option<&'static str>) -> FtpFs {
        let port = spawn_fake_ftp(list_payload, mlsd).await;
        FtpFs::new(
            FtpConfig {
                host: "127.0.0.1".into(),
                port,
                user: "u".into(),
                password: "p".into(),
            },
            "/".into(),
        )
    }

    /// SEC-03 验收：方言服务器 LIST 全不可解析 → 报错，绝不返回空集。
    #[tokio::test]
    async fn list_all_unparseable_is_error_not_empty() {
        let fs = fake_fs("DIR0001 FILE-A\r\nDIR0002 FILE-B\r\n", None).await;
        let err = fs
            .list_dir(&VfsPath::parse("/").unwrap())
            .await
            .unwrap_err();
        assert!(matches!(err, VfsError::Unsupported(_)), "实际: {err:?}");
        assert!(
            err.to_string().contains("拒绝部分快照"),
            "应说明安全降级原因: {err}"
        );
    }

    /// MLSD 全不可解析同样报错（不回退 LIST——MLSD 已成功返回）。
    /// 注：suppaftp 对无 fact 行宽松收编为条目，须用非法 fact 值才触发硬失败。
    #[tokio::test]
    async fn mlsd_all_unparseable_is_error() {
        let fs = fake_fs("", Some("type=bogus; a\r\ntype=weird; b\r\n")).await;
        let err = fs
            .list_dir(&VfsPath::parse("/").unwrap())
            .await
            .unwrap_err();
        assert!(matches!(err, VfsError::Unsupported(_)), "实际: {err:?}");
    }

    /// 正常 POSIX 服务器行为不变。
    #[tokio::test]
    async fn list_normal_posix_unchanged() {
        let fs = fake_fs(
            "total 8\r\n\
             drwxr-xr-x 2 u g 4096 Nov 18 10:00 sub\r\n\
             -rw-r--r-- 1 u g 12 Nov 18 10:00 a.txt\r\n",
            None,
        )
        .await;
        let entries = fs.list_dir(&VfsPath::parse("/").unwrap()).await.unwrap();
        assert_eq!(entries.len(), 2);
        let sub = entries.iter().find(|e| e.name == "sub").unwrap();
        assert_eq!(sub.stat.kind, EntryKind::Dir);
        let a = entries.iter().find(|e| e.name == "a.txt").unwrap();
        assert_eq!(a.stat.kind, EntryKind::File);
        assert_eq!(a.stat.size, 12);
    }

    /// 正常 MLSD 服务器行为不变。
    #[tokio::test]
    async fn mlsd_normal_unchanged() {
        let fs = fake_fs(
            "",
            Some("type=file;size=12;modify=20261118100000; a.txt\r\ntype=dir;modify=20261118100000; sub\r\n"),
        )
        .await;
        let entries = fs.list_dir(&VfsPath::parse("/").unwrap()).await.unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries
            .iter()
            .any(|e| e.name == "a.txt" && e.stat.kind == EntryKind::File));
        assert!(entries
            .iter()
            .any(|e| e.name == "sub" && e.stat.kind == EntryKind::Dir));
    }

    /// 空目录不误报：仅 total 行 / 空应答 / 仅 . 与 .. 都仍是 Ok(空)。
    #[tokio::test]
    async fn empty_dir_shapes_stay_ok() {
        for payload in [
            "total 0\r\n",
            "",
            "total 4\r\ndrwxr-xr-x 2 u g 4096 Nov 18 10:00 .\r\ndrwxr-xr-x 2 u g 4096 Nov 18 10:00 ..\r\n",
        ] {
            let fs = fake_fs(payload, None).await;
            let entries = fs.list_dir(&VfsPath::parse("/").unwrap()).await.unwrap();
            assert!(entries.is_empty(), "payload={payload:?} 应判空目录");
        }
    }

    /// 部分行畸形也必须拒绝整份快照：返回完整列表会让镜像误删坏行对应的文件。
    #[tokio::test]
    async fn partial_parse_is_error_not_partial_snapshot() {
        for mlsd in [
            None,
            Some("type=file;size=3;modify=20261118100000; ok.txt\r\ntype=bogus; broken\r\n"),
        ] {
            let fs = fake_fs(
                "JUNK DIALECT LINE\r\n-rw-r--r-- 1 u g 3 Nov 18 10:00 ok.txt\r\n",
                mlsd,
            )
            .await;
            let err = fs
                .list_dir(&VfsPath::parse("/").unwrap())
                .await
                .unwrap_err();
            assert!(matches!(err, VfsError::Unsupported(_)), "实际: {err:?}");
        }
    }

    /// 伪服务器：第一条控制连接在收到 SIZE 时不应答直接断开（模拟服务器空闲踢线），
    /// 第二条连接正常应答 SIZE/MDTM。
    async fn spawn_kicking_ftp() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            for conn_idx in 0..2 {
                let (ctrl, _) = listener.accept().await.unwrap();
                let (rd, mut wr) = ctrl.into_split();
                let mut lines = BufReader::new(rd).lines();
                wr.write_all(b"220 fake\r\n").await.unwrap();
                while let Ok(Some(line)) = lines.next_line().await {
                    let cmd = line.split(' ').next().unwrap_or("").to_ascii_uppercase();
                    match cmd.as_str() {
                        "USER" => wr.write_all(b"331 need password\r\n").await.unwrap(),
                        "PASS" => wr.write_all(b"230 logged in\r\n").await.unwrap(),
                        "TYPE" | "CWD" => wr.write_all(b"200 ok\r\n").await.unwrap(),
                        "SIZE" => {
                            if conn_idx == 0 {
                                break; // 踢线：不应答，循环结束后连接整体关闭
                            }
                            wr.write_all(b"213 12\r\n").await.unwrap();
                        }
                        "MDTM" => wr.write_all(b"213 20261118100000\r\n").await.unwrap(),
                        "QUIT" => {
                            wr.write_all(b"221 bye\r\n").await.unwrap();
                            break;
                        }
                        _ => wr.write_all(b"500 unknown\r\n").await.unwrap(),
                    }
                }
            }
        });
        port
    }

    /// 回归：连接层失败后必须丢弃坏流，下一次调用重连。
    ///
    /// 过去坏流会一直留在锁里，一次瞬时断链就让整个会话永久失败（且 stat 会把
    /// 连接失败谎报成"路径不存在"）。
    #[tokio::test]
    async fn connection_error_drops_stream_and_next_call_reconnects() {
        let port = spawn_kicking_ftp().await;
        let fs = FtpFs::new(
            FtpConfig {
                host: "127.0.0.1".into(),
                port,
                user: "u".into(),
                password: "p".into(),
            },
            "/".into(),
        );
        let p = VfsPath::parse("/pub/a.txt").unwrap();
        let first = fs.stat(&p).await.unwrap_err();
        assert!(
            matches!(first, VfsError::Io(_)),
            "首次应为连接层 Io 错误（不得谎报路径不存在）: {first:?}"
        );
        let st = fs.stat(&p).await.expect("丢弃坏流后第二次调用应重连成功");
        assert_eq!(st.size, 12);
        assert_eq!(st.kind, EntryKind::File);
    }

    /// 回归：畸形 URI 的错误文案不得回显凭据。
    ///
    /// `ftp://` 接通后这些分支才真正可达；过去直接回显完整 URI，密码会进
    /// CLI stderr / 引擎错误 / 日志。
    #[test]
    fn malformed_uri_errors_never_echo_credentials() {
        for bad in [
            "ftp://user:secretpw@/pub",      // 缺主机名
            "ftp://user:secretpw@",          // 无路径且缺主机名
            "sftp://user:secretpw@host/pub", // 非 ftp scheme
            "user:secretpw@host/pub",        // 非 URI 形态
        ] {
            let err = split_ftp_uri(bad).expect_err("畸形 URI 必须报错");
            let msg = format!("{err}");
            assert!(!msg.contains("secretpw"), "{bad} 错误文案含密码: {msg}");
            assert!(!msg.contains("user:"), "{bad} 错误文案含 userinfo: {msg}");
        }
        // 合法 URI 仍能解析
        let (cfg, root) = split_ftp_uri("ftp://u:p@127.0.0.1:2121/pub").unwrap();
        assert_eq!(cfg.host, "127.0.0.1");
        assert_eq!(cfg.port, 2121);
        assert_eq!(cfg.user, "u");
        assert_eq!(cfg.password, "p");
        assert_eq!(root, "/pub");
    }

    #[tokio::test]
    async fn routefs_ftp_end_to_end_lists_via_authority_prefix() {
        use crate::route::RouteFs;
        let port = spawn_fake_ftp(
            "",
            Some("type=file;size=12;modify=20261118100000; a.txt\r\ntype=dir;modify=20261118100000; sub\r\n"),
        )
        .await;
        let rf = RouteFs::new();
        let root = VfsPath::parse(&format!("ftp://u:p@127.0.0.1:{port}/pub")).unwrap();
        let entries = rf
            .list_dir(&root)
            .await
            .expect("RouteFs 应路由到 FTP 并返回条目");
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert!(
            names.contains(&"a.txt") && names.contains(&"sub"),
            "实际条目: {names:?}"
        );
        // 相同 authority 的第二个子目录复用同一 FtpFs 控制连接（伪服务器只接受单控制连接）
        let sub = VfsPath::parse(&format!("ftp://u:p@127.0.0.1:{port}/pub/sub")).unwrap();
        let entries2 = rf
            .list_dir(&sub)
            .await
            .expect("同一 authority 子路径应复用连接");
        assert_eq!(entries2.len(), 2);
    }
}
