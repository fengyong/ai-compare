//! 文件操作执行层（P6，FR-DIR-060~065 / OP-001/002）。
//!
//! 消费 P2 的 [`PlannedOperation`] 计划（[`crate::sync::plan_operations`] 产物）
//! 与 UI 右键/批量操作构造的 [`FileOp`]，经 VFS 写路径（ai-vfs P6）落盘。
//!
//! 语义要点：
//! - **部分成功**（OP-002）：逐项执行、失败收集，单项失败不中断批次；
//!   报告成功/失败/跳过三清单；
//! - **执行前校验**：源存在性、目标类型冲突（文件↔目录）、rel 路径安全护栏
//!   （拒绝空路径/根路径/`..` 逃逸；目录树删除不跟随符号链接）；
//! - **dry_run**：只做校验不落盘，返回"将执行清单"（可对拍）；
//! - **进度**：逐项回调 `progress(done, total, op)`；**取消**：批次间检查
//!   [`CancelFlag`]，取消后剩余项记 Skipped；
//! - 复制保留源 mtime（BC 复制语义）；move = copy + 删源；
//!   rename 优先走 VFS 原子 rename（能力位 [`ai_vfs::VfsCaps::MOVE`]）。

use ai_protocol::{PlannedOpKind, PlannedOperation};
use ai_vfs::{EntryKind, StatInfo, VfsCaps, VfsPath, VfsProvider};

use crate::CancelFlag;

/// 操作侧
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Side {
    Left,
    Right,
}

impl std::fmt::Display for Side {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Side::Left => write!(f, "左"),
            Side::Right => write!(f, "右"),
        }
    }
}

/// 执行级操作（PlannedOperation 展开后的统一形态；右键/批量操作直接构造）
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum FileOp {
    /// 跨侧复制（FR-DIR-060）。
    /// `path` = 源侧真实 rel；`target_path` = 目标侧真实 rel（R3-03：平铺/手动
    /// 异名对齐时两者不同）；None = 目标沿用源 rel（旧行为，兼容树形同路径）。
    Copy {
        path: String,
        target_path: Option<String>,
        from: Side,
        to: Side,
    },
    /// 跨侧移动 = 复制 + 删源（FR-DIR-062）
    Move {
        path: String,
        target_path: Option<String>,
        from: Side,
        to: Side,
    },
    /// 同侧改名（FR-DIR-064；目标 = 源父目录 + new_name）
    Rename {
        path: String,
        side: Side,
        new_name: String,
    },
    /// 删除（目录为递归删除；FR-DIR-063）
    Delete { path: String, side: Side },
    /// 时间戳：mtime_ms > 0 设为指定值；0 = 从对侧复制（FR-DIR-065 touch）。
    /// `target_path` 为 mtime=0 时取时间戳的**对侧**真实 rel（None = 同源 rel）。
    Touch {
        path: String,
        target_path: Option<String>,
        side: Side,
        mtime_ms: u64,
    },
    /// 新建文件夹（FR-DIR-066）
    Mkdir { path: String, side: Side },
}

impl FileOp {
    /// P2 计划操作 -> 执行级操作。
    ///
    /// R3-03：一律使用引擎在计划阶段解析好的真实侧路径（sourcePath /
    /// targetPath / operationPath），**绝不使用 p.path（行 id）寻址**；
    /// 旧载荷无这些字段时按行 id 回退（树形同路径兼容）。
    pub fn from_planned(p: &PlannedOperation) -> Self {
        let fallback = || p.path.clone();
        match p.op {
            PlannedOpKind::CopyLeftToRight => FileOp::Copy {
                path: p.source_path.clone().unwrap_or_else(fallback),
                target_path: p.target_path.clone(),
                from: Side::Left,
                to: Side::Right,
            },
            PlannedOpKind::CopyRightToLeft => FileOp::Copy {
                path: p.source_path.clone().unwrap_or_else(fallback),
                target_path: p.target_path.clone(),
                from: Side::Right,
                to: Side::Left,
            },
            PlannedOpKind::DeleteLeft => FileOp::Delete {
                path: p.operation_path.clone().unwrap_or_else(fallback),
                side: Side::Left,
            },
            PlannedOpKind::DeleteRight => FileOp::Delete {
                path: p.operation_path.clone().unwrap_or_else(fallback),
                side: Side::Right,
            },
            PlannedOpKind::TouchLeft => FileOp::Touch {
                path: p.operation_path.clone().unwrap_or_else(fallback),
                target_path: p.source_path.clone(),
                side: Side::Left,
                mtime_ms: 0,
            },
            PlannedOpKind::TouchRight => FileOp::Touch {
                path: p.operation_path.clone().unwrap_or_else(fallback),
                target_path: p.source_path.clone(),
                side: Side::Right,
                mtime_ms: 0,
            },
        }
    }

    /// 人类可读描述（dry_run 清单 / 确认框明细行）
    pub fn describe(&self) -> String {
        match self {
            FileOp::Copy {
                path,
                target_path,
                from,
                to,
            } => {
                let dst = target_path.as_deref().unwrap_or(path);
                if dst == path {
                    format!("复制 {from}→{to}: {path}")
                } else {
                    format!("复制 {from}→{to}: {path} → {dst}")
                }
            }
            FileOp::Move {
                path,
                target_path,
                from,
                to,
            } => {
                let dst = target_path.as_deref().unwrap_or(path);
                if dst == path {
                    format!("移动 {from}→{to}: {path}")
                } else {
                    format!("移动 {from}→{to}: {path} → {dst}")
                }
            }
            FileOp::Rename {
                path,
                side,
                new_name,
            } => format!("改名（{side}）: {path} → {new_name}"),
            FileOp::Delete { path, side } => format!("删除（{side}）: {path}"),
            FileOp::Touch {
                path,
                side,
                mtime_ms,
                ..
            } => {
                if *mtime_ms == 0 {
                    format!("对时（{side}，取对侧时间戳）: {path}")
                } else {
                    format!("对时（{side}，mtime={mtime_ms}）: {path}")
                }
            }
            FileOp::Mkdir { path, side } => format!("新建文件夹（{side}）: {path}"),
        }
    }

    /// 源侧/操作侧 rel 路径（校验/展示用）
    pub fn path(&self) -> &str {
        match self {
            FileOp::Copy { path, .. } | FileOp::Move { path, .. } | FileOp::Rename { path, .. } => {
                path
            }
            FileOp::Delete { path, .. }
            | FileOp::Touch { path, .. }
            | FileOp::Mkdir { path, .. } => path,
        }
    }

    /// 目标侧真实 rel（copy/move 的目标；touch 为对侧取时间戳的地址）。
    /// 缺省 = 源侧 rel（旧载荷兼容）。
    pub fn target_rel(&self) -> &str {
        match self {
            FileOp::Copy {
                path, target_path, ..
            }
            | FileOp::Move {
                path, target_path, ..
            }
            | FileOp::Touch {
                path, target_path, ..
            } => target_path.as_deref().unwrap_or(path),
            _ => self.path(),
        }
    }

    /// 该操作涉及的全部 rel 路径（安全护栏必须逐一校验，R3-03 §1.1 要求 7）
    pub fn all_rels(&self) -> Vec<&str> {
        match self {
            FileOp::Copy {
                path, target_path, ..
            }
            | FileOp::Move {
                path, target_path, ..
            }
            | FileOp::Touch {
                path, target_path, ..
            } => match target_path {
                Some(dst) if dst != path => vec![path.as_str(), dst.as_str()],
                _ => vec![path.as_str()],
            },
            _ => vec![self.path()],
        }
    }
}

/// 执行选项
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ExecuteOptions {
    /// 试运行：只校验不落盘（返回将执行清单，可对拍）
    pub dry_run: bool,
}

/// 单项结果状态
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpStatus {
    Succeeded,
    Failed,
    /// 未执行（不存在/已取消/护栏拒绝且可预期）
    Skipped,
}

/// 单项结果
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpResult {
    pub op: FileOp,
    pub status: OpStatus,
    /// 失败原因 / 跳过原因 / dry_run 说明
    pub detail: Option<String>,
}

/// 批次报告（部分成功语义：成功/失败/跳过三清单）
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExecuteReport {
    pub total: usize,
    pub succeeded: Vec<OpResult>,
    pub failed: Vec<OpResult>,
    pub skipped: Vec<OpResult>,
    pub dry_run: bool,
    /// 取消后中止（剩余项进 skipped）
    pub cancelled: bool,
}

impl ExecuteReport {
    pub fn is_all_ok(&self) -> bool {
        self.failed.is_empty()
    }

    /// dry_run 语义别名：将执行清单（校验通过项）
    pub fn will_execute(&self) -> &[OpResult] {
        &self.succeeded
    }
}

/// rel 路径安全护栏（FR-DIR-063 目录树删除防线）
///
/// 拒绝：空路径、绝对路径、含空/`.`/`..` 段、反斜杠分隔符。
/// 通过护栏后 `root.join(rel)` 不可能逃出根（VfsPath::join 词法拼接 + 无 `..`）。
pub fn sanitize_rel(path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("拒绝空路径（根目录不可作为操作目标）".into());
    }
    if path.starts_with('/') || path.starts_with('\\') {
        return Err(format!("拒绝绝对路径: {path}"));
    }
    if path.contains('\\') {
        return Err(format!("拒绝反斜杠分隔符: {path}"));
    }
    for seg in path.split('/') {
        match seg {
            "" => return Err(format!("拒绝空路径段: {path}")),
            "." | ".." => return Err(format!("拒绝相对引用段（{seg}）: {path}")),
            _ => {}
        }
    }
    Ok(())
}

/// 执行进度回调：done 为已处理数（含当前项），total 为批次大小
pub type ProgressFn<'a> = dyn FnMut(usize, usize, &FileOp) + Send + 'a;

/// 消费 P2 计划执行（dir/operate -> 执行链路主入口）
pub async fn execute_planned_operations(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    plan: &[PlannedOperation],
    opts: &ExecuteOptions,
    progress: Option<&mut ProgressFn<'_>>,
    cancel: &CancelFlag,
) -> ExecuteReport {
    let ops: Vec<FileOp> = plan.iter().map(FileOp::from_planned).collect();
    execute_ops(vfs, roots, &ops, opts, progress, cancel).await
}

/// 执行操作批次（右键/批量操作入口）
pub async fn execute_ops(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    ops: &[FileOp],
    opts: &ExecuteOptions,
    mut progress: Option<&mut ProgressFn<'_>>,
    cancel: &CancelFlag,
) -> ExecuteReport {
    let total = ops.len();
    let mut report = ExecuteReport {
        total,
        dry_run: opts.dry_run,
        ..Default::default()
    };
    for (i, op) in ops.iter().enumerate() {
        if let Some(cb) = progress.as_deref_mut() {
            cb(i + 1, total, op);
        }
        if cancel.is_cancelled() {
            report.cancelled = true;
            report.skipped.push(OpResult {
                op: op.clone(),
                status: OpStatus::Skipped,
                detail: Some("已取消".into()),
            });
            continue;
        }
        let result = execute_one(vfs, roots, op, opts).await;
        match result.status {
            OpStatus::Succeeded => report.succeeded.push(result),
            OpStatus::Failed => report.failed.push(result),
            OpStatus::Skipped => report.skipped.push(result),
        }
    }
    report
}

/// 会话/同步入口：目录操作只展开快照中的可见路径，不重新枚举整树。
/// 每个输入 op 仍只产生一个结果/进度事件，内部展开不泄露到协议。
pub async fn execute_ops_scoped(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    ops: &[FileOp],
    rows: &[ai_protocol::DirRow],
    opts: &ExecuteOptions,
    mut progress: Option<&mut ProgressFn<'_>>,
    cancel: &CancelFlag,
) -> ExecuteReport {
    let mut report = ExecuteReport {
        total: ops.len(),
        dry_run: opts.dry_run,
        ..Default::default()
    };
    // 父目录操作和显式子项可以重叠；缓存内部结果，避免重复删除报失败。
    let mut completed = std::collections::HashMap::<FileOp, OpResult>::new();
    for (i, op) in ops.iter().enumerate() {
        if let Some(cb) = progress.as_deref_mut() {
            cb(i + 1, ops.len(), op);
        }
        let result = if cancel.is_cancelled() {
            report.cancelled = true;
            OpResult {
                op: op.clone(),
                status: OpStatus::Skipped,
                detail: Some("已取消".into()),
            }
        } else {
            execute_scoped_one(vfs, roots, op, rows, opts, &mut completed).await
        };
        match result.status {
            OpStatus::Succeeded => report.succeeded.push(result),
            OpStatus::Failed => report.failed.push(result),
            OpStatus::Skipped => report.skipped.push(result),
        }
    }
    report
}

fn row_side_path(row: &ai_protocol::DirRow, side: Side) -> Option<&str> {
    let (info, path) = match side {
        Side::Left => (&row.left, &row.left_path),
        Side::Right => (&row.right, &row.right_path),
    };
    info.as_ref().map(|_| path.as_deref().unwrap_or(&row.id))
}

#[derive(Clone)]
struct ScopedStep {
    op: FileOp,
    directory: bool,
}

/// 仅使用真实侧路径；不是按行 id 或 basename 猜测子树。
fn scoped_steps(op: &FileOp, rows: &[ai_protocol::DirRow]) -> Result<Vec<ScopedStep>, String> {
    let (side, copy_to, moving) = match op {
        FileOp::Copy { from, to, .. } => (*from, Some(*to), false),
        FileOp::Move { from, to, .. } => (*from, Some(*to), true),
        FileOp::Delete { side, .. } => (*side, None, false),
        _ => return Ok(Vec::new()),
    };
    let parent = rows
        .iter()
        .find(|r| !r.hidden && row_side_path(r, side) == Some(op.path()))
        .ok_or_else(|| format!("路径不在会话可见快照中: {}", op.path()))?;
    let prefix = format!("{}/", op.path());
    let mut entries: Vec<_> = rows
        .iter()
        .filter(|r| !r.hidden)
        .filter_map(|r| {
            let path = row_side_path(r, side)?;
            (path == op.path()
                || (parent.kind == ai_protocol::EntryKind::Dir && path.starts_with(&prefix)))
            .then_some((path, r.kind == ai_protocol::EntryKind::Dir))
        })
        .collect();
    entries.sort_unstable_by(|a, b| a.0.cmp(b.0));
    entries.dedup_by_key(|e| e.0);
    let mut steps = Vec::new();
    if let Some(to) = copy_to {
        for &(path, directory) in &entries {
            let target = format!("{}{}", op.target_rel(), &path[op.path().len()..]);
            steps.push(ScopedStep {
                op: FileOp::Copy {
                    path: path.into(),
                    target_path: Some(target),
                    from: side,
                    to,
                },
                directory,
            });
        }
    }
    if copy_to.is_none() || moving {
        // 子项先删，最后仅尝试非递归删除目录；未列出的内容永不删除。
        for &(path, directory) in entries.iter().rev() {
            steps.push(ScopedStep {
                op: FileOp::Delete {
                    path: path.into(),
                    side,
                },
                directory,
            });
        }
    }
    Ok(steps)
}

async fn validate_scoped_step(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    step: &ScopedStep,
    rows: &[ai_protocol::DirRow],
) -> Result<(), String> {
    for rel in step.op.all_rels() {
        sanitize_rel(rel)?;
    }
    reject_symlink_escape(vfs, roots, &step.op).await?;
    let stat = match &step.op {
        FileOp::Copy { path, from, to, .. } => {
            let dst = resolve(roots, *to, step.op.target_rel());
            if vfs.stat(&dst).await.is_ok()
                && !rows
                    .iter()
                    .any(|r| !r.hidden && row_side_path(r, *to) == Some(step.op.target_rel()))
            {
                return Err(format!("目标不在会话可见快照中: {}", step.op.target_rel()));
            }
            validate_copy_pair(vfs, &resolve(roots, *from, path), &dst).await?
        }
        FileOp::Delete { path, side } => {
            let target = resolve(roots, *side, path);
            if !vfs.capabilities_for(&target).has(VfsCaps::DELETE) {
                return Err("目标侧不支持删除".into());
            }
            vfs.stat(&target)
                .await
                .map_err(|e| format!("目标不存在: {path}: {e}"))?
        }
        _ => unreachable!(),
    };
    if (stat.kind == EntryKind::Dir) != step.directory {
        return Err(format!("快照后路径类型已改变: {}", step.op.path()));
    }
    Ok(())
}

async fn execute_scoped_one(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    op: &FileOp,
    rows: &[ai_protocol::DirRow],
    opts: &ExecuteOptions,
    completed: &mut std::collections::HashMap<FileOp, OpResult>,
) -> OpResult {
    let result = |status, detail| OpResult {
        op: op.clone(),
        status,
        detail,
    };
    let steps = match scoped_steps(op, rows) {
        Ok(steps) if steps.is_empty() => return execute_one(vfs, roots, op, opts).await,
        Ok(steps) => steps,
        Err(e) => return result(OpStatus::Failed, Some(e)),
    };
    // 整项预检（含子文件身份），失败时 Move 不得进入删源阶段。
    for step in &steps {
        if let Some(done) = completed.get(&step.op) {
            if done.status == OpStatus::Failed {
                return result(done.status, done.detail.clone());
            }
        } else if let Err(e) = validate_scoped_step(vfs, roots, step, rows).await {
            return result(OpStatus::Failed, Some(e));
        }
    }
    let mut retained = Vec::new();
    let mut root_retained = false;
    for step in &steps {
        let done = if let Some(done) = completed.get(&step.op) {
            done.clone()
        } else {
            let done = execute_scoped_step(vfs, roots, step, opts, completed).await;
            completed.insert(step.op.clone(), done.clone());
            done
        };
        if done.status == OpStatus::Failed {
            return result(done.status, done.detail);
        }
        if done.status == OpStatus::Skipped && step.op.path() == op.path() {
            root_retained = true;
        }
        if let Some(note) = done.detail {
            retained.push(note);
        }
    }
    result(
        if root_retained {
            OpStatus::Skipped
        } else {
            OpStatus::Succeeded
        },
        (!retained.is_empty()).then(|| retained.join("; ")),
    )
}

async fn execute_scoped_step(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    step: &ScopedStep,
    opts: &ExecuteOptions,
    completed: &std::collections::HashMap<FileOp, OpResult>,
) -> OpResult {
    let result = |status, detail| OpResult {
        op: step.op.clone(),
        status,
        detail,
    };
    // 与预检共用同一展开清单，执行期间绝不调用递归 copy/remove。
    let action = async {
        match &step.op {
            FileOp::Copy { path, from, to, .. } => {
                let src = resolve(roots, *from, path);
                let dst = resolve(roots, *to, step.op.target_rel());
                validate_copy_pair(vfs, &src, &dst).await?;
                if !opts.dry_run {
                    mkdir_parents(vfs, roots, *to, step.op.target_rel()).await?;
                    if step.directory {
                        vfs.mkdir_all(&dst).await.map_err(|e| e.to_string())?;
                    } else {
                        copy_file_via(vfs, &src, &dst, step.op.target_rel()).await?;
                    }
                }
            }
            FileOp::Delete { path, side } => {
                let target = resolve(roots, *side, path);
                if step.directory {
                    let remaining = vfs.list_dir(&target).await.map_err(|e| e.to_string())?;
                    let has_remaining = remaining.iter().any(|entry| {
                        let child = FileOp::Delete {
                            path: format!("{path}/{}", entry.name),
                            side: *side,
                        };
                        !opts.dry_run
                            || !completed
                                .get(&child)
                                .is_some_and(|r| r.status == OpStatus::Succeeded)
                    });
                    if has_remaining {
                        return Ok(Some(format!(
                            "保留含范围外条目的目录: {path}（仅清理允许子项）"
                        )));
                    }
                }
                if !opts.dry_run {
                    vfs.remove(&target, false)
                        .await
                        .map_err(|e| format!("非递归删除失败: {path}: {e}"))?;
                }
            }
            _ => unreachable!(),
        }
        Ok::<Option<String>, String>(None)
    }
    .await;
    match action {
        Ok(Some(note)) => result(OpStatus::Skipped, Some(note)),
        Ok(None) => result(OpStatus::Succeeded, None),
        Err(e) => result(OpStatus::Failed, Some(e)),
    }
}

/// 执行带独立根对的操作批次（P8 文件夹合并输出侧复用：
/// 每个 op 携带自己的 (逻辑左根, 逻辑右根)，进度/取消语义与 [`execute_ops`] 一致）。
pub async fn execute_ops_with_roots(
    vfs: &dyn VfsProvider,
    items: &[(FileOp, VfsPath, VfsPath)],
    opts: &ExecuteOptions,
    mut progress: Option<&mut ProgressFn<'_>>,
    cancel: &CancelFlag,
) -> ExecuteReport {
    let total = items.len();
    let mut report = ExecuteReport {
        total,
        dry_run: opts.dry_run,
        ..Default::default()
    };
    for (i, (op, left_root, right_root)) in items.iter().enumerate() {
        if let Some(cb) = progress.as_deref_mut() {
            cb(i + 1, total, op);
        }
        if cancel.is_cancelled() {
            report.cancelled = true;
            report.skipped.push(OpResult {
                op: op.clone(),
                status: OpStatus::Skipped,
                detail: Some("已取消".into()),
            });
            continue;
        }
        let result = execute_one(vfs, &(left_root.clone(), right_root.clone()), op, opts).await;
        match result.status {
            OpStatus::Succeeded => report.succeeded.push(result),
            OpStatus::Failed => report.failed.push(result),
            OpStatus::Skipped => report.skipped.push(result),
        }
    }
    report
}

/// 单项执行（校验 + 落盘；dry_run 只校验）
async fn execute_one(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    op: &FileOp,
    opts: &ExecuteOptions,
) -> OpResult {
    let mk = |status: OpStatus, detail: Option<String>| OpResult {
        op: op.clone(),
        status,
        detail,
    };
    let detail_of = |r: Result<OpStatus, String>| match r {
        Ok(s) => mk(s, None),
        Err(msg) => mk(OpStatus::Failed, Some(msg)),
    };

    // 1. 安全护栏（全部操作一致：路径不可逃逸）。
    // R3-03：新增的目标侧真实路径同样是外部输入，必须逐一做词法校验，
    // 否则平铺/异名对齐会成为绕过 `..`/绝对路径护栏的新入口。
    for rel in op.all_rels() {
        if let Err(msg) = sanitize_rel(rel) {
            return mk(OpStatus::Failed, Some(msg));
        }
    }
    // 符号链接逃逸护栏必须在此公共路径上：validate 只在 dry_run 与 copy_path
    // 内被调用，真实落盘的 delete/rename/touch/mkdir 根本不经过它。
    if let Err(msg) = reject_symlink_escape(vfs, roots, op).await {
        return mk(OpStatus::Failed, Some(msg));
    }

    // 2. dry_run：只做存在性/冲突校验，产出将执行清单
    if opts.dry_run {
        return match validate(vfs, roots, op).await {
            Ok(Some(note)) => mk(OpStatus::Succeeded, Some(note)),
            Ok(None) => mk(OpStatus::Succeeded, Some(format!("DRY: {}", op.describe()))),
            Err(msg) => mk(OpStatus::Failed, Some(msg)),
        };
    }

    // 3. 落盘
    let ok = |r: Result<(), String>| match r {
        Ok(()) => mk(OpStatus::Succeeded, None),
        Err(msg) => mk(OpStatus::Failed, Some(msg)),
    };
    match op {
        FileOp::Copy {
            path,
            target_path,
            from,
            to,
        } => {
            let dst = target_path.as_deref().unwrap_or(path);
            ok(copy_path(vfs, roots, path, dst, *from, *to).await)
        }
        FileOp::Move {
            path,
            target_path,
            from,
            to,
        } => {
            let dst = target_path.as_deref().unwrap_or(path);
            let r = copy_path(vfs, roots, path, dst, *from, *to).await;
            if let Err(msg) = r {
                return mk(OpStatus::Failed, Some(msg));
            }
            detail_of(remove_side(vfs, roots, path, *from, false).await)
        }
        FileOp::Rename {
            path,
            side,
            new_name,
        } => ok(rename_side(vfs, roots, path, *side, new_name).await),
        FileOp::Delete { path, side } => {
            detail_of(remove_side(vfs, roots, path, *side, true).await)
        }
        FileOp::Touch {
            path,
            target_path,
            side,
            mtime_ms,
        } => {
            let other = target_path.as_deref().unwrap_or(path);
            ok(touch_side(vfs, roots, path, other, *side, *mtime_ms).await)
        }
        FileOp::Mkdir { path, side } => ok(mkdir_side(vfs, roots, path, *side).await),
    }
}

/// 根路径（side 对应侧）
fn side_root(roots: &(VfsPath, VfsPath), side: Side) -> &VfsPath {
    match side {
        Side::Left => &roots.0,
        Side::Right => &roots.1,
    }
}

/// rel -> 侧内绝对 VfsPath（护栏已保证不逃逸）
fn resolve(roots: &(VfsPath, VfsPath), side: Side, rel: &str) -> VfsPath {
    side_root(roots, side).join(rel)
}

/// rel 父目录（无父 = 根）
fn parent_rel(rel: &str) -> String {
    match rel.rsplit_once('/') {
        Some((parent, _)) => parent.to_string(),
        None => String::new(),
    }
}

/// 符号链接逃逸护栏（FR-DIR-063）。
///
/// `sanitize_rel` 只做词法校验，其「通过护栏后不可能逃出根」的断言仅对词法路径
/// 成立：符号链接分量会在文件系统层解析到比较根之外，使 copy 覆写、delete 销毁
/// 根外数据。`vfs.stat` 为 lstat 语义，逐分量检查即可拦住。
///
/// 只检查**祖先**分量：删除符号链接本身是安全的 unlink（不跟随），必须继续放行。
async fn reject_symlink_ancestors(
    vfs: &dyn VfsProvider,
    root: &VfsPath,
    rel: &str,
) -> Result<(), String> {
    let mut segs = rel.split('/').peekable();
    let mut cur = root.clone();
    while let Some(seg) = segs.next() {
        cur = cur.join(seg);
        if segs.peek().is_none() {
            break; // 末分量交由各操作自行判定
        }
        if let Ok(st) = vfs.stat(&cur).await {
            if st.kind == EntryKind::Symlink {
                return Err(format!("拒绝符号链接目录分量（{rel}）：会越过比较根"));
            }
        }
    }
    Ok(())
}

/// 写入型操作的目标末分量若为符号链接，写入会跟随它落到根外，必须拒绝。
async fn reject_symlink_target(
    vfs: &dyn VfsProvider,
    root: &VfsPath,
    rel: &str,
) -> Result<(), String> {
    if let Ok(st) = vfs.stat(&root.join(rel)).await {
        if st.kind == EntryKind::Symlink {
            return Err(format!("拒绝写入符号链接目标（{rel}）：会越过比较根"));
        }
    }
    Ok(())
}

/// 对一项操作涉及的全部侧做祖先分量护栏；写入型操作再加末分量护栏。
async fn reject_symlink_escape(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    op: &FileOp,
) -> Result<(), String> {
    let targets: Vec<(Side, &str)> = match op {
        // R3-03：源与目标各自用真实 rel 做祖先护栏；异名对齐时目标侧
        // 的目录链可能与源侧完全不同，只校验源会漏掉目标侧符号链接。
        FileOp::Copy {
            path,
            target_path,
            from,
            to,
        }
        | FileOp::Move {
            path,
            target_path,
            from,
            to,
        } => {
            vec![
                (*from, path.as_str()),
                (*to, target_path.as_deref().unwrap_or(path)),
            ]
        }
        FileOp::Touch {
            path,
            target_path,
            side,
            mtime_ms,
        } => {
            let other = match side {
                Side::Left => Side::Right,
                Side::Right => Side::Left,
            };
            let mut v = vec![(*side, path.as_str())];
            if *mtime_ms == 0 {
                v.push((other, target_path.as_deref().unwrap_or(path)));
            }
            v
        }
        FileOp::Rename { path, side, .. }
        | FileOp::Delete { path, side }
        | FileOp::Mkdir { path, side } => vec![(*side, path.as_str())],
    };
    for (side, rel) in &targets {
        reject_symlink_ancestors(vfs, side_root(roots, *side), rel).await?;
    }
    // 写入会跟随末分量符号链接落到根外；删除符号链接本身是安全 unlink，放行。
    match op {
        FileOp::Copy {
            path,
            target_path,
            to,
            ..
        }
        | FileOp::Move {
            path,
            target_path,
            to,
            ..
        } => {
            reject_symlink_target(
                vfs,
                side_root(roots, *to),
                target_path.as_deref().unwrap_or(path),
            )
            .await
        }
        FileOp::Touch { path, side, .. } => {
            reject_symlink_target(vfs, side_root(roots, *side), path).await
        }
        _ => Ok(()),
    }
}

/// 执行前校验（dry_run / 复制冲突检查共用）
///
/// 返回 Ok(Some(note))：附注（如"将覆盖目标"）；Ok(None)：无附注。
async fn validate(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    op: &FileOp,
) -> Result<Option<String>, String> {
    match op {
        FileOp::Copy {
            path,
            target_path,
            from,
            to,
        }
        | FileOp::Move {
            path,
            target_path,
            from,
            to,
        } => {
            let dst_rel = target_path.as_deref().unwrap_or(path);
            let src = resolve(roots, *from, path);
            let dst = resolve(roots, *to, dst_rel);
            let src_stat = validate_copy_pair(vfs, &src, &dst).await?;
            if src_stat.kind == EntryKind::Dir {
                validate_copy_tree(vfs, &src, &dst).await?;
            }
            Ok(vfs
                .stat(&dst)
                .await
                .ok()
                .map(|_| format!("将覆盖目标（{to}）: {dst_rel}")))
        }
        FileOp::Rename {
            path,
            side,
            new_name,
        } => {
            let src = resolve(roots, *side, path);
            vfs.stat(&src)
                .await
                .map_err(|e| format!("源不存在（{side}）: {path}: {e}"))?;
            if sanitize_rel(new_name).is_err() {
                return Err(format!("新名称非法: {new_name}"));
            }
            let parent = parent_rel(path);
            let dst = side_root(roots, *side).join(&parent).join(new_name);
            if dst.as_str() != resolve(roots, *side, path).as_str() && vfs.stat(&dst).await.is_ok()
            {
                return Err(format!("目标名已存在（{side}）: {parent}/{new_name}"));
            }
            Ok(None)
        }
        FileOp::Delete { path, side } => {
            let target = resolve(roots, *side, path);
            match vfs.stat(&target).await {
                Ok(_) => Ok(None),
                Err(_) => Err(format!("目标不存在（{side}）: {path}")),
            }
        }
        FileOp::Touch {
            path,
            target_path,
            side,
            mtime_ms,
        } => {
            let target = resolve(roots, *side, path);
            vfs.stat(&target)
                .await
                .map_err(|e| format!("目标不存在（{side}）: {path}: {e}"))?;
            if *mtime_ms == 0 {
                let other = match side {
                    Side::Left => Side::Right,
                    Side::Right => Side::Left,
                };
                let other_rel = target_path.as_deref().unwrap_or(path);
                let src = resolve(roots, other, other_rel);
                vfs.stat(&src)
                    .await
                    .map_err(|e| format!("对侧不存在，无法取时间戳: {other_rel}: {e}"))?;
            }
            Ok(None)
        }
        FileOp::Mkdir { path, side } => {
            let target = resolve(roots, *side, path);
            if vfs.stat(&target).await.is_ok() {
                return Err(format!("目标已存在（{side}）: {path}"));
            }
            Ok(None)
        }
    }
}

async fn reject_same_object(
    vfs: &dyn VfsProvider,
    src: &VfsPath,
    dst: &VfsPath,
) -> Result<(), String> {
    if vfs
        .same_object(src, dst)
        .await
        .map_err(|e| format!("文件身份检查失败: {e}"))?
    {
        return Err(format!("拒绝复制/移动到同一物理对象: {src} → {dst}"));
    }
    Ok(())
}

/// 浅层校验，供整树预检与快照展开共用；目标尚不存在时也检查其祖先身份。
async fn validate_copy_pair(
    vfs: &dyn VfsProvider,
    src: &VfsPath,
    dst: &VfsPath,
) -> Result<StatInfo, String> {
    let st = vfs
        .stat(src)
        .await
        .map_err(|e| format!("源不存在或不可读: {src}: {e}"))?;
    reject_same_object(vfs, src, dst).await?;
    if let Ok(dest) = vfs.stat(dst).await {
        if dest.kind == EntryKind::Symlink {
            return Err(format!("拒绝写入符号链接目标: {dst}"));
        }
        type_conflict(&st, &dest, dst.as_str())?;
    }
    if st.kind == EntryKind::Dir {
        let mut parent = dst.as_str();
        while let Some((p, _)) = parent.rsplit_once('/') {
            if p.is_empty() || p.ends_with(':') {
                break;
            }
            reject_same_object(vfs, src, &VfsPath::from(p))
                .await
                .map_err(|e| format!("拒绝目录复制到自身子树: {e}"))?;
            parent = p;
        }
    }
    Ok(st)
}

/// dry_run 与真实复制均先检查整树，避免子文件硬链接在执行时才被截断。
fn validate_copy_tree<'a>(
    vfs: &'a dyn VfsProvider,
    src: &'a VfsPath,
    dst: &'a VfsPath,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
    Box::pin(async move {
        for entry in vfs
            .list_dir(src)
            .await
            .map_err(|e| format!("读源目录失败: {src}: {e}"))?
        {
            let child_src = src.join(&entry.name);
            let child_dst = dst.join(&entry.name);
            let st = validate_copy_pair(vfs, &child_src, &child_dst).await?;
            if st.kind == EntryKind::Dir {
                validate_copy_tree(vfs, &child_src, &child_dst).await?;
            }
        }
        Ok(())
    })
}

/// 文件↔目录类型冲突
fn type_conflict(src: &StatInfo, dst: &StatInfo, path: &str) -> Result<(), String> {
    let src_dir = src.kind == EntryKind::Dir;
    let dst_dir = dst.kind == EntryKind::Dir;
    if src_dir != dst_dir {
        return Err(format!("目标类型冲突（文件/目录）：{path}"));
    }
    Ok(())
}

/// 跨侧复制（文件 or 目录树；覆盖语义；保留源 mtime）
async fn copy_path(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    src_rel: &str,
    dst_rel: &str,
    from: Side,
    to: Side,
) -> Result<(), String> {
    // R3-03：源与目标 rel 分离。validate 里也必须用同一对路径，
    // 否则会拿目标地址去查源（或反之），把存在性校验做错。
    validate(
        vfs,
        roots,
        &FileOp::Copy {
            path: src_rel.to_string(),
            target_path: (dst_rel != src_rel).then(|| dst_rel.to_string()),
            from,
            to,
        },
    )
    .await?;
    let src = resolve(roots, from, src_rel);
    let dst = resolve(roots, to, dst_rel);
    // 父目录链按**目标** rel 创建（异名对齐时目标侧目录链不同于源侧）
    mkdir_parents(vfs, roots, to, dst_rel).await?;
    let src_stat = vfs
        .stat(&src)
        .await
        .map_err(|e| format!("源不可读（{from}）: {src_rel}: {e}"))?;
    if src_stat.kind == EntryKind::Dir {
        copy_tree(vfs, &src, &dst, dst_rel).await
    } else {
        copy_file_via(vfs, &src, &dst, dst_rel).await
    }
}

/// 复制根 rel 的父目录链（目的侧）
async fn mkdir_parents(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    side: Side,
    rel: &str,
) -> Result<(), String> {
    let parent = parent_rel(rel);
    if parent.is_empty() {
        return Ok(());
    }
    let dst_parent = resolve(roots, side, &parent);
    vfs.mkdir_all(&dst_parent)
        .await
        .map_err(|e| format!("创建目标父目录失败（{side}）: {parent}: {e}"))
}

/// 单文件复制：优先 VFS 原生 copy_file（含 mtime 保留）；
/// 无 COPY 能力位时 read+write 组合降级（跨 Provider 组合）
async fn copy_file_via(
    vfs: &dyn VfsProvider,
    src: &VfsPath,
    dst: &VfsPath,
    rel: &str,
) -> Result<(), String> {
    reject_same_object(vfs, src, dst).await?;
    let copyable = |p: &VfsPath| vfs.capabilities_for(p).has(VfsCaps::COPY);
    if copyable(src) && copyable(dst) {
        return vfs
            .copy_file(src, dst)
            .await
            .map_err(|e| format!("复制失败: {rel}: {e}"));
    }
    let bytes = vfs
        .read_file_bytes(src)
        .await
        .map_err(|e| format!("读源失败: {rel}: {e}"))?;
    vfs.write_file_bytes(dst, &bytes)
        .await
        .map_err(|e| format!("写目标失败: {rel}: {e}"))
}

/// 目录树递归复制（覆盖语义；符号链接按目标内容复制，失败项终止该树）
fn copy_tree<'a>(
    vfs: &'a dyn VfsProvider,
    src_dir: &'a VfsPath,
    dst_dir: &'a VfsPath,
    rel_prefix: &'a str,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
    Box::pin(async move { copy_tree_inner(vfs, src_dir, dst_dir, rel_prefix).await })
}

async fn copy_tree_inner(
    vfs: &dyn VfsProvider,
    src_dir: &VfsPath,
    dst_dir: &VfsPath,
    rel_prefix: &str,
) -> Result<(), String> {
    validate_copy_pair(vfs, src_dir, dst_dir).await?;
    vfs.mkdir_all(dst_dir)
        .await
        .map_err(|e| format!("创建目录失败: {rel_prefix}: {e}"))?;
    let entries = vfs
        .list_dir(src_dir)
        .await
        .map_err(|e| format!("读源目录失败: {rel_prefix}: {e}"))?;
    for entry in entries {
        let child_src = src_dir.join(&entry.name);
        let child_dst = dst_dir.join(&entry.name);
        let child_rel = format!("{rel_prefix}/{}", entry.name);
        // 递归层必须重做末分量护栏：顶层 reject_symlink_escape 只校验 op.path()
        // 自身，目标侧子项若是指向根外的符号链接，mkdir_all 与写入都会跟随它，
        // 把根外数据覆写掉（且整批仍报 succeeded）。
        if let Ok(st) = vfs.stat(&child_dst).await {
            if st.kind == EntryKind::Symlink {
                return Err(format!("拒绝写入符号链接目标（{child_rel}）：会越过比较根"));
            }
        }
        if entry.stat.kind == EntryKind::Dir {
            copy_tree(vfs, &child_src, &child_dst, &child_rel).await?;
        } else {
            copy_file_via(vfs, &child_src, &child_dst, &child_rel).await?;
        }
    }
    Ok(())
}

/// 删除（side 内；recursive 仅用于目录；对已不存在目标返回 Skipped）
async fn remove_side(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    rel: &str,
    side: Side,
    strict_missing: bool,
) -> Result<OpStatus, String> {
    let target = resolve(roots, side, rel);
    if !vfs.capabilities_for(&target).has(VfsCaps::DELETE) {
        return Err(format!("目标侧不支持删除（能力位缺失，{side}）"));
    }
    let stat = match vfs.stat(&target).await {
        Ok(s) => s,
        Err(_) => {
            if strict_missing {
                return Err(format!("目标不存在（{side}）: {rel}"));
            }
            return Ok(OpStatus::Skipped);
        }
    };
    // 根护栏双保险：resolve(root, "") == root；sanitize_rel 已拒绝空路径
    if target.as_str() == side_root(roots, side).as_str() {
        return Err(format!("拒绝删除根目录（{side}）"));
    }
    let recursive = stat.kind == EntryKind::Dir;
    vfs.remove(&target, recursive)
        .await
        .map_err(|e| format!("删除失败（{side}）: {rel}: {e}"))?;
    Ok(OpStatus::Succeeded)
}

/// 同侧改名（优先 VFS 原子 rename）
async fn rename_side(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    rel: &str,
    side: Side,
    new_name: &str,
) -> Result<(), String> {
    let src = resolve(roots, side, rel);
    if !vfs.capabilities_for(&src).has(VfsCaps::MOVE) {
        return Err(format!("目标侧不支持改名（能力位缺失，{side}）"));
    }
    validate(
        vfs,
        roots,
        &FileOp::Rename {
            path: rel.to_string(),
            side,
            new_name: new_name.to_string(),
        },
    )
    .await?;
    let dst = side_root(roots, side).join(&parent_rel(rel)).join(new_name);
    vfs.rename(&src, &dst)
        .await
        .map_err(|e| format!("改名失败（{side}）: {rel} → {new_name}: {e}"))
}

/// 时间戳（mtime_ms=0 取对侧；FR-DIR-065 touch）
async fn touch_side(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    rel: &str,
    other_rel: &str,
    side: Side,
    mtime_ms: u64,
) -> Result<(), String> {
    let target = resolve(roots, side, rel);
    if !vfs.capabilities_for(&target).has(VfsCaps::TOUCH) {
        return Err(format!("目标侧不支持修改时间戳（能力位缺失，{side}）"));
    }
    let mtime = if mtime_ms > 0 {
        mtime_ms
    } else {
        let other = match side {
            Side::Left => Side::Right,
            Side::Right => Side::Left,
        };
        // R3-03：手动异名对齐时，对侧时间戳来源的真实 rel 可能不同于本侧
        let src_stat = vfs
            .stat(&resolve(roots, other, other_rel))
            .await
            .map_err(|e| format!("对侧不存在，无法取时间戳: {other_rel}: {e}"))?;
        src_stat.mtime_ms
    };
    vfs.set_mtime(&target, mtime)
        .await
        .map_err(|e| format!("对时失败（{side}）: {rel}: {e}"))
}

/// 新建文件夹（父目录链自动创建；目标已存在报错）
async fn mkdir_side(
    vfs: &dyn VfsProvider,
    roots: &(VfsPath, VfsPath),
    rel: &str,
    side: Side,
) -> Result<(), String> {
    let target = resolve(roots, side, rel);
    if !vfs.capabilities_for(&target).has(VfsCaps::MKDIR) {
        return Err(format!("目标侧不支持创建目录（能力位缺失，{side}）"));
    }
    if vfs.stat(&target).await.is_ok() {
        return Err(format!("目标已存在（{side}）: {rel}"));
    }
    vfs.mkdir_all(&target)
        .await
        .map_err(|e| format!("创建目录失败（{side}）: {rel}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ai_vfs::LocalFs;

    /// 两侧测试树：
    /// L: same.txt("L") / diff.txt("L") / lonly.txt("L") / tree/(a.txt b.txt)
    /// R: same.txt("R") / diff.txt("R") / ronly.txt("R")
    async fn make_trees() -> (tempfile::TempDir, VfsPath, VfsPath) {
        let dir = tempfile::tempdir().unwrap();
        let l = dir.path().join("L");
        let r = dir.path().join("R");
        std::fs::create_dir_all(l.join("tree")).unwrap();
        std::fs::write(l.join("same.txt"), b"L").unwrap();
        std::fs::write(l.join("diff.txt"), b"LEFT").unwrap();
        std::fs::write(l.join("lonly.txt"), b"L").unwrap();
        std::fs::write(l.join("tree").join("a.txt"), b"a-L").unwrap();
        std::fs::write(l.join("tree").join("b.txt"), b"b-L").unwrap();
        std::fs::create_dir_all(&r).unwrap();
        std::fs::write(r.join("same.txt"), b"R").unwrap();
        std::fs::write(r.join("diff.txt"), b"RIGHT").unwrap();
        std::fs::write(r.join("ronly.txt"), b"R").unwrap();
        (
            dir,
            VfsPath::parse(l.to_str().unwrap()).unwrap(),
            VfsPath::parse(r.to_str().unwrap()).unwrap(),
        )
    }

    fn opts(dry_run: bool) -> ExecuteOptions {
        ExecuteOptions { dry_run }
    }

    fn copy_l2r(rel: &str) -> FileOp {
        FileOp::Copy {
            path: rel.into(),
            target_path: None,
            from: Side::Left,
            to: Side::Right,
        }
    }

    fn planned(kind: PlannedOpKind, path: &str) -> PlannedOperation {
        PlannedOperation {
            op: kind,
            path: path.into(),
            reason: "test".into(),
            source_path: None,
            target_path: None,
            operation_path: None,
            display_path: None,
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn regression_copy_move_reject_physical_aliases() {
        for routed in [false, true] {
            for alias in [
                "same",
                "root_symlink",
                "ancestor_symlink",
                "hardlink",
                "case",
            ] {
                for moving in [false, true] {
                    for directory in [false, true] {
                        if directory && alias == "hardlink" {
                            continue;
                        }
                        let d = tempfile::tempdir().unwrap();
                        let l = d.path().join("L");
                        let r = d.path().join("R");
                        std::fs::create_dir(&l).unwrap();
                        if directory {
                            std::fs::create_dir(l.join("f")).unwrap();
                        } else {
                            std::fs::write(l.join("f"), b"PRECIOUS").unwrap();
                        }
                        let dest = match alias {
                            "same" => l.clone(),
                            "root_symlink" => {
                                std::os::unix::fs::symlink(&l, &r).unwrap();
                                r
                            }
                            "ancestor_symlink" => {
                                let link = d.path().join("alias");
                                std::os::unix::fs::symlink(d.path(), &link).unwrap();
                                link.join("L")
                            }
                            "hardlink" => {
                                std::fs::create_dir(&r).unwrap();
                                std::fs::hard_link(l.join("f"), r.join("f")).unwrap();
                                r
                            }
                            _ => {
                                let lower = d.path().join("l");
                                if !lower.exists() {
                                    continue;
                                } // case-sensitive volume
                                lower
                            }
                        };
                        let roots = (
                            VfsPath::parse(l.to_str().unwrap()).unwrap(),
                            VfsPath::parse(dest.to_str().unwrap()).unwrap(),
                        );
                        let vfs: Box<dyn VfsProvider> = if routed {
                            Box::new(ai_vfs::RouteFs::new())
                        } else {
                            Box::new(LocalFs::new())
                        };
                        let op = if moving {
                            FileOp::Move {
                                path: "f".into(),
                                target_path: None,
                                from: Side::Left,
                                to: Side::Right,
                            }
                        } else {
                            copy_l2r("f")
                        };
                        for dry_run in [true, false] {
                            let report = execute_ops(
                                vfs.as_ref(),
                                &roots,
                                std::slice::from_ref(&op),
                                &opts(dry_run),
                                None,
                                &CancelFlag::new(),
                            )
                            .await;
                            assert_eq!(
                                report.failed.len(),
                                1,
                                "{alias} moving={moving} dir={directory} dry={dry_run}: {report:?}"
                            );
                            assert!(l.join("f").exists());
                            if !directory {
                                assert_eq!(std::fs::read(l.join("f")).unwrap(), b"PRECIOUS");
                            }
                        }
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn regression_recursive_copy_move_reject_child_hardlink() {
        for moving in [false, true] {
            let (d, l, r) = make_trees().await;
            std::fs::create_dir(d.path().join("R/tree")).unwrap();
            std::fs::hard_link(d.path().join("L/tree/a.txt"), d.path().join("R/tree/a.txt"))
                .unwrap();
            let op = if moving {
                FileOp::Move {
                    path: "tree".into(),
                    target_path: None,
                    from: Side::Left,
                    to: Side::Right,
                }
            } else {
                copy_l2r("tree")
            };
            for dry_run in [true, false] {
                let report = execute_ops(
                    &LocalFs::new(),
                    &(l.clone(), r.clone()),
                    std::slice::from_ref(&op),
                    &opts(dry_run),
                    None,
                    &CancelFlag::new(),
                )
                .await;
                assert_eq!(report.failed.len(), 1, "{report:?}");
                assert_eq!(
                    std::fs::read(d.path().join("L/tree/a.txt")).unwrap(),
                    b"a-L"
                );
                assert_eq!(
                    std::fs::read(d.path().join("R/tree/a.txt")).unwrap(),
                    b"a-L"
                );
            }
        }
    }

    #[tokio::test]
    async fn regression_directory_copy_rejects_own_subtree_but_allows_siblings() {
        let (d, l, _) = make_trees().await;
        let roots = (l.clone(), l.join("tree"));
        for dry_run in [true, false] {
            let report = execute_ops(
                &LocalFs::new(),
                &roots,
                &[copy_l2r("tree")],
                &opts(dry_run),
                None,
                &CancelFlag::new(),
            )
            .await;
            assert_eq!(report.failed.len(), 1, "{report:?}");
            assert!(!d.path().join("L/tree/tree").exists());
        }
        let op = FileOp::Copy {
            path: "tree".into(),
            target_path: Some("sibling".into()),
            from: Side::Left,
            to: Side::Right,
        };
        let report = execute_ops(
            &LocalFs::new(),
            &(l.clone(), l),
            &[op],
            &opts(false),
            None,
            &CancelFlag::new(),
        )
        .await;
        assert_eq!(report.succeeded.len(), 1, "{report:?}");
        assert_eq!(
            std::fs::read(d.path().join("L/sibling/a.txt")).unwrap(),
            b"a-L"
        );
    }

    #[tokio::test]
    async fn guard_rejects_empty_root_and_escape() {
        assert!(sanitize_rel("").is_err(), "空路径必须拒绝");
        assert!(sanitize_rel("/etc/passwd").is_err(), "绝对路径必须拒绝");
        assert!(sanitize_rel("a/../b").is_err(), ".. 必须拒绝");
        assert!(sanitize_rel("../escape").is_err());
        assert!(sanitize_rel("a//b").is_err(), "空段必须拒绝");
        assert!(sanitize_rel("a\\b").is_err(), "反斜杠必须拒绝");
        assert!(sanitize_rel("a/b.txt").is_ok());
        assert!(sanitize_rel("single.txt").is_ok());
    }

    #[tokio::test]
    async fn dry_run_lists_without_touching_fs() {
        let (_dir, l, r) = make_trees().await;
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let plan = vec![
            planned(PlannedOpKind::CopyLeftToRight, "lonly.txt"),
            planned(PlannedOpKind::DeleteRight, "ronly.txt"),
        ];
        let mut progress_count = 0usize;
        let report = execute_planned_operations(
            &vfs,
            &roots,
            &plan,
            &opts(true),
            Some(&mut |_, _, _| progress_count += 1),
            &CancelFlag::new(),
        )
        .await;
        assert!(report.dry_run);
        assert_eq!(report.total, 2);
        assert_eq!(
            report.succeeded.len(),
            2,
            "校验通过项进将执行清单: {report:?}"
        );
        assert_eq!(progress_count, 2, "dry_run 同样产出进度事件");
        // 文件系统未变：右仍存在、左→右复制未发生
        assert!(vfs.stat(&r.join("ronly.txt")).await.is_ok());
        assert!(vfs.stat(&r.join("lonly.txt")).await.is_err());
        // 源不存在的项应进失败清单
        let plan2 = vec![planned(PlannedOpKind::CopyLeftToRight, "ghost.txt")];
        let report2 =
            execute_planned_operations(&vfs, &roots, &plan2, &opts(true), None, &CancelFlag::new())
                .await;
        assert_eq!(report2.failed.len(), 1);
        assert!(report2.failed[0]
            .detail
            .as_deref()
            .unwrap()
            .contains("ghost.txt"));
    }

    #[tokio::test]
    async fn copy_file_left_to_right() {
        let (_dir, l, r) = make_trees().await;
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let report = execute_ops(
            &vfs,
            &roots,
            &[copy_l2r("lonly.txt")],
            &opts(false),
            None,
            &CancelFlag::new(),
        )
        .await;
        assert_eq!(report.succeeded.len(), 1, "{report:?}");
        let st = vfs.stat(&r.join("lonly.txt")).await.unwrap();
        assert_eq!(st.size, 1);
        assert_eq!(
            vfs.read_file_bytes(&r.join("lonly.txt")).await.unwrap(),
            b"L"
        );
        // mtime 保留（BC 复制语义）
        let src = vfs.stat(&l.join("lonly.txt")).await.unwrap();
        assert_eq!(st.mtime_ms, src.mtime_ms);
    }

    #[tokio::test]
    async fn copy_dir_tree_recursive() {
        let (_dir, l, r) = make_trees().await;
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let report = execute_ops(
            &vfs,
            &roots,
            &[copy_l2r("tree")],
            &opts(false),
            None,
            &CancelFlag::new(),
        )
        .await;
        assert_eq!(report.succeeded.len(), 1, "{report:?}");
        assert_eq!(
            vfs.read_file_bytes(&r.join("tree/a.txt")).await.unwrap(),
            b"a-L"
        );
        assert_eq!(
            vfs.read_file_bytes(&r.join("tree/b.txt")).await.unwrap(),
            b"b-L"
        );
    }

    #[tokio::test]
    async fn copy_overwrites_existing_file_but_rejects_type_conflict() {
        let (_dir, l, r) = make_trees().await;
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        // 文件→文件：覆盖
        let report = execute_ops(
            &vfs,
            &roots,
            &[copy_l2r("diff.txt")],
            &opts(false),
            None,
            &CancelFlag::new(),
        )
        .await;
        assert_eq!(report.succeeded.len(), 1);
        assert_eq!(
            vfs.read_file_bytes(&r.join("diff.txt")).await.unwrap(),
            b"LEFT"
        );
        // 文件→目录：类型冲突
        std::fs::create_dir_all(r.as_str().to_string() + "/clash").unwrap();
        let report2 = execute_ops(
            &vfs,
            &roots,
            &[copy_l2r("lonly.txt")],
            &opts(false),
            None,
            &CancelFlag::new(),
        )
        .await;
        // 注意路径不同名，此处构造同名冲突：lonly.txt 在右建为目录
        let _ = report2;
        let roots2 = (l.clone(), r.clone());
        let op = FileOp::Copy {
            path: "same.txt".into(),
            target_path: None,
            from: Side::Left,
            to: Side::Right,
        };
        std::fs::remove_file(r.as_str().to_string() + "/same.txt").unwrap();
        std::fs::create_dir(r.as_str().to_string() + "/same.txt").unwrap();
        let report3 =
            execute_ops(&vfs, &roots2, &[op], &opts(false), None, &CancelFlag::new()).await;
        assert_eq!(
            report3.failed.len(),
            1,
            "文件→目录应报类型冲突: {report3:?}"
        );
        assert!(report3.failed[0]
            .detail
            .as_deref()
            .unwrap()
            .contains("类型冲突"));
    }

    #[tokio::test]
    async fn delete_file_and_dir_tree() {
        let (_dir, l, r) = make_trees().await;
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let ops = vec![
            FileOp::Delete {
                path: "lonly.txt".into(),
                side: Side::Left,
            },
            FileOp::Delete {
                path: "tree".into(),
                side: Side::Left,
            },
        ];
        let report = execute_ops(&vfs, &roots, &ops, &opts(false), None, &CancelFlag::new()).await;
        assert_eq!(report.succeeded.len(), 2, "{report:?}");
        assert!(vfs.stat(&l.join("lonly.txt")).await.is_err());
        assert!(vfs.stat(&l.join("tree")).await.is_err());
        // 删除不存在 → 失败（带明细）
        let report2 = execute_ops(&vfs, &roots, &ops, &opts(false), None, &CancelFlag::new()).await;
        assert_eq!(report2.failed.len(), 2);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn delete_symlink_does_not_follow() {
        use std::os::unix::fs::symlink;
        let (_dir, l, r) = make_trees().await;
        let fs_path = l.as_str().to_string();
        let esc_path = fs_path.clone() + "/esc";
        symlink(r.as_str(), &esc_path).unwrap();
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let op = FileOp::Delete {
            path: "esc".into(),
            side: Side::Left,
        };
        let report = execute_ops(&vfs, &roots, &[op], &opts(false), None, &CancelFlag::new()).await;
        assert_eq!(report.succeeded.len(), 1, "{report:?}");
        assert!(std::fs::symlink_metadata(&esc_path).is_err(), "链接已删");
        assert!(
            vfs.stat(&r.join("same.txt")).await.is_ok(),
            "链接目标（右根）完好无损"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn copy_through_destination_symlink_is_rejected() {
        use std::os::unix::fs::symlink;
        let (dir, l, r) = make_trees().await;
        let outside = dir.path().join("OUTSIDE");
        std::fs::create_dir_all(&outside).unwrap();
        let precious = outside.join("precious.txt");
        std::fs::write(&precious, "PRECIOUS-OUTSIDE").unwrap();
        std::fs::write(
            std::path::Path::new(l.as_str()).join("notes.txt"),
            "LEFT-CONTENT",
        )
        .unwrap();
        symlink(
            &precious,
            std::path::Path::new(r.as_str()).join("notes.txt"),
        )
        .unwrap();
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let op = FileOp::Copy {
            path: "notes.txt".into(),
            target_path: None,
            from: Side::Left,
            to: Side::Right,
        };
        let report = execute_ops(&vfs, &roots, &[op], &opts(false), None, &CancelFlag::new()).await;
        assert_eq!(
            report.succeeded.len(),
            0,
            "不得穿过目标符号链接写出根外: {report:?}"
        );
        assert_eq!(
            std::fs::read_to_string(&precious).unwrap(),
            "PRECIOUS-OUTSIDE",
            "根外文件必须完好"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn delete_through_symlinked_parent_is_rejected() {
        use std::os::unix::fs::symlink;
        let (dir, l, r) = make_trees().await;
        let outside = dir.path().join("OUTSIDE2");
        std::fs::create_dir_all(&outside).unwrap();
        let victim = outside.join("victim.txt");
        std::fs::write(&victim, "victim").unwrap();
        symlink(&outside, std::path::Path::new(r.as_str()).join("sub")).unwrap();
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let op = FileOp::Delete {
            path: "sub/victim.txt".into(),
            side: Side::Right,
        };
        let report = execute_ops(&vfs, &roots, &[op], &opts(false), None, &CancelFlag::new()).await;
        assert_eq!(
            report.succeeded.len(),
            0,
            "不得穿过符号链接父目录删除根外文件: {report:?}"
        );
        assert!(victim.exists(), "根外文件必须完好");
    }

    /// R3-01：递归目录复制必须逐层重做符号链接护栏。顶层护栏只校验 op.path()
    /// 自身（"tree" 是真目录），目标侧 `tree/sub` 指向根外时旧实现会跟随它
    /// 覆写根外文件，且整批仍报 succeeded。
    #[cfg(unix)]
    #[tokio::test]
    async fn recursive_copy_through_nested_symlink_dir_is_rejected() {
        use std::os::unix::fs::symlink;
        let (dir, l, r) = make_trees().await;
        let outside = dir.path().join("OUTSIDE3");
        std::fs::create_dir_all(&outside).unwrap();
        let precious = outside.join("file.txt");
        std::fs::write(&precious, "PRECIOUS-OUTSIDE").unwrap();
        let lsub = std::path::Path::new(l.as_str()).join("tree").join("sub");
        std::fs::create_dir_all(&lsub).unwrap();
        std::fs::write(lsub.join("file.txt"), "LEFT-CONTENT").unwrap();
        let rtree = std::path::Path::new(r.as_str()).join("tree");
        std::fs::create_dir_all(&rtree).unwrap();
        symlink(&outside, rtree.join("sub")).unwrap();
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let report = execute_ops(
            &vfs,
            &roots,
            &[copy_l2r("tree")],
            &opts(false),
            None,
            &CancelFlag::new(),
        )
        .await;
        assert_eq!(
            report.succeeded.len(),
            0,
            "递归复制不得穿过嵌套符号链接目录写根外: {report:?}"
        );
        assert_eq!(report.failed.len(), 1);
        let detail = report.failed[0].detail.as_deref().unwrap_or("");
        assert!(detail.contains("符号链接"), "失败明细须说明原因: {detail}");
        assert_eq!(
            std::fs::read_to_string(&precious).unwrap(),
            "PRECIOUS-OUTSIDE",
            "根外文件必须完好"
        );
    }

    /// R3-01 变体：嵌套目录里的**文件**末分量是符号链接（目录本身是真的）。
    #[cfg(unix)]
    #[tokio::test]
    async fn recursive_copy_through_nested_symlink_file_is_rejected() {
        use std::os::unix::fs::symlink;
        let (dir, l, r) = make_trees().await;
        let outside = dir.path().join("OUTSIDE4");
        std::fs::create_dir_all(&outside).unwrap();
        let precious = outside.join("precious.txt");
        std::fs::write(&precious, "PRECIOUS-OUTSIDE").unwrap();
        let lsub = std::path::Path::new(l.as_str()).join("tree").join("sub");
        std::fs::create_dir_all(&lsub).unwrap();
        std::fs::write(lsub.join("file.txt"), "LEFT-CONTENT").unwrap();
        let rsub = std::path::Path::new(r.as_str()).join("tree").join("sub");
        std::fs::create_dir_all(&rsub).unwrap();
        symlink(&precious, rsub.join("file.txt")).unwrap();
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let report = execute_ops(
            &vfs,
            &roots,
            &[copy_l2r("tree")],
            &opts(false),
            None,
            &CancelFlag::new(),
        )
        .await;
        assert_eq!(
            report.succeeded.len(),
            0,
            "不得穿过嵌套符号链接文件写根外: {report:?}"
        );
        assert_eq!(
            std::fs::read_to_string(&precious).unwrap(),
            "PRECIOUS-OUTSIDE",
            "根外文件必须完好"
        );
    }

    /// 递归复制的**覆盖语义**：目标树已存在真实文件时必须被源内容覆写。
    ///
    /// 为什么单列：符号链接护栏的过度修复变异（一律拒绝已存在的目标子项）
    /// 在既有 130 条用例下全绿 —— 说明此前没有任何用例走过「目标树已存在」
    /// 的递归路径，护栏是否过宽无人守护。
    #[tokio::test]
    async fn recursive_copy_overwrites_existing_destination_tree() {
        let (_dir, l, r) = make_trees().await;
        let lp = std::path::Path::new(l.as_str());
        let rp = std::path::Path::new(r.as_str());
        std::fs::create_dir_all(lp.join("tree").join("sub")).unwrap();
        std::fs::write(lp.join("tree").join("sub").join("file.txt"), "LEFT-CONTENT").unwrap();
        std::fs::create_dir_all(rp.join("tree").join("sub")).unwrap();
        std::fs::write(rp.join("tree").join("a.txt"), "OLD-A").unwrap();
        std::fs::write(rp.join("tree").join("sub").join("file.txt"), "OLD-DEEP").unwrap();
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let report = execute_ops(
            &vfs,
            &roots,
            &[copy_l2r("tree")],
            &opts(false),
            None,
            &CancelFlag::new(),
        )
        .await;
        assert_eq!(
            report.failed.len(),
            0,
            "覆盖已存在的目标树不应失败: {report:?}"
        );
        assert_eq!(report.succeeded.len(), 1);
        assert_eq!(
            std::fs::read_to_string(rp.join("tree").join("a.txt")).unwrap(),
            "a-L"
        );
        assert_eq!(
            std::fs::read_to_string(rp.join("tree").join("sub").join("file.txt")).unwrap(),
            "LEFT-CONTENT"
        );
    }

    #[tokio::test]
    async fn move_copies_then_removes_source() {
        let (_dir, l, r) = make_trees().await;
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let op = FileOp::Move {
            path: "lonly.txt".into(),
            target_path: None,
            from: Side::Left,
            to: Side::Right,
        };
        let report = execute_ops(&vfs, &roots, &[op], &opts(false), None, &CancelFlag::new()).await;
        assert_eq!(report.succeeded.len(), 1, "{report:?}");
        assert_eq!(
            vfs.read_file_bytes(&r.join("lonly.txt")).await.unwrap(),
            b"L"
        );
        assert!(vfs.stat(&l.join("lonly.txt")).await.is_err(), "源应已删除");
    }

    #[tokio::test]
    async fn rename_within_side() {
        let (_dir, l, r) = make_trees().await;
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let op = FileOp::Rename {
            path: "lonly.txt".into(),
            side: Side::Left,
            new_name: "renamed.txt".into(),
        };
        let report = execute_ops(&vfs, &roots, &[op], &opts(false), None, &CancelFlag::new()).await;
        assert_eq!(report.succeeded.len(), 1, "{report:?}");
        assert!(vfs.stat(&l.join("renamed.txt")).await.is_ok());
        assert!(vfs.stat(&l.join("lonly.txt")).await.is_err());
        // 目标名已存在 → 失败
        let op2 = FileOp::Rename {
            path: "diff.txt".into(),
            side: Side::Left,
            new_name: "same.txt".into(),
        };
        let report2 =
            execute_ops(&vfs, &roots, &[op2], &opts(false), None, &CancelFlag::new()).await;
        assert_eq!(report2.failed.len(), 1);
    }

    #[tokio::test]
    async fn touch_copies_other_side_mtime() {
        let (_dir, l, r) = make_trees().await;
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        // 左 diff.txt mtime < 右 diff.txt mtime（先读，再对时）
        //
        // 必须显式把左侧 mtime 拨到 60 秒前：两次写入可能落在**同一毫秒**内，
        // 而 stat 只给到毫秒精度 —— 此时「touch 后的 mtime == touch 前的 mtime」，
        // 「touch 应改写时间戳」这条断言会随机失败（与被测逻辑无关）。
        let times = std::fs::FileTimes::new()
            .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(60));
        std::fs::File::options()
            .write(true)
            .open(l.join("diff.txt").as_str())
            .expect("打开左侧文件")
            .set_times(times)
            .expect("设置左侧 mtime");
        let before = vfs.stat(&l.join("diff.txt")).await.unwrap();
        std::fs::write(r.as_str().to_string() + "/diff.txt", b"RIGHT2").unwrap();
        let op = FileOp::Touch {
            path: "diff.txt".into(),
            target_path: None,
            side: Side::Left,
            mtime_ms: 0,
        };
        let report = execute_ops(&vfs, &roots, &[op], &opts(false), None, &CancelFlag::new()).await;
        assert_eq!(report.succeeded.len(), 1, "{report:?}");
        let after = vfs.stat(&l.join("diff.txt")).await.unwrap();
        assert_ne!(after.mtime_ms, before.mtime_ms, "touch 应改写时间戳");
        let r_stat = vfs.stat(&r.join("diff.txt")).await.unwrap();
        assert_eq!(after.mtime_ms, r_stat.mtime_ms, "应取对侧时间戳");
    }

    #[tokio::test]
    async fn mkdir_creates_folder() {
        let (_dir, l, r) = make_trees().await;
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let op = FileOp::Mkdir {
            path: "newfolder".into(),
            side: Side::Right,
        };
        let report = execute_ops(
            &vfs,
            &roots,
            std::slice::from_ref(&op),
            &opts(false),
            None,
            &CancelFlag::new(),
        )
        .await;
        assert_eq!(report.succeeded.len(), 1, "{report:?}");
        assert_eq!(
            vfs.stat(&r.join("newfolder")).await.unwrap().kind,
            EntryKind::Dir
        );
        // 已存在 → 失败
        let report2 =
            execute_ops(&vfs, &roots, &[op], &opts(false), None, &CancelFlag::new()).await;
        assert_eq!(report2.failed.len(), 1);
    }

    #[tokio::test]
    async fn partial_success_collects_failures() {
        let (_dir, l, r) = make_trees().await;
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let ops = vec![
            copy_l2r("lonly.txt"), // 成功
            copy_l2r("ghost.txt"), // 失败：源不存在
            FileOp::Delete {
                path: "ronly.txt".into(),
                side: Side::Right,
            }, // 成功
            FileOp::Delete {
                path: "missing.txt".into(),
                side: Side::Right,
            }, // 失败
        ];
        let report = execute_ops(&vfs, &roots, &ops, &opts(false), None, &CancelFlag::new()).await;
        assert_eq!(report.total, 4);
        assert_eq!(report.succeeded.len(), 2, "{report:?}");
        assert_eq!(report.failed.len(), 2);
        assert!(!report.is_all_ok());
        // 部分成功：成功项已落盘
        assert!(vfs.stat(&r.join("lonly.txt")).await.is_ok());
        assert!(vfs.stat(&r.join("ronly.txt")).await.is_err());
    }

    #[tokio::test]
    async fn progress_callback_counts_each_op() {
        let (_dir, l, r) = make_trees().await;
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let ops = vec![
            copy_l2r("lonly.txt"),
            copy_l2r("diff.txt"),
            copy_l2r("same.txt"),
        ];
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen2 = std::sync::Arc::clone(&seen);
        let report = execute_ops(
            &vfs,
            &roots,
            &ops,
            &opts(false),
            Some(&mut move |done, total, op| {
                seen2
                    .lock()
                    .unwrap()
                    .push((done, total, op.path().to_string()));
            }),
            &CancelFlag::new(),
        )
        .await;
        assert_eq!(report.succeeded.len(), 3);
        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 3);
        assert_eq!(seen[0], (1, 3, "lonly.txt".to_string()));
        assert_eq!(seen[2], (3, 3, "same.txt".to_string()));
    }

    #[tokio::test]
    async fn cancel_skips_remaining_ops() {
        let (_dir, l, r) = make_trees().await;
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let ops = vec![copy_l2r("lonly.txt"), copy_l2r("diff.txt")];
        let cancel = CancelFlag::new();
        cancel.cancel();
        let report = execute_ops(&vfs, &roots, &ops, &opts(false), None, &cancel).await;
        assert!(report.cancelled);
        assert_eq!(report.succeeded.len(), 0);
        assert_eq!(report.skipped.len(), 2, "{report:?}");
        assert!(
            vfs.stat(&r.join("lonly.txt")).await.is_err(),
            "取消后不落盘"
        );
    }

    #[tokio::test]
    async fn planned_ops_map_and_execute_mirror_plan() {
        let (_dir, l, r) = make_trees().await;
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        // 镜像 左→右 手工计划（sync.rs plan 语义同形）
        let plan = vec![
            planned(PlannedOpKind::CopyLeftToRight, "lonly.txt"),
            planned(PlannedOpKind::DeleteRight, "ronly.txt"),
            planned(PlannedOpKind::CopyLeftToRight, "diff.txt"),
        ];
        let report =
            execute_planned_operations(&vfs, &roots, &plan, &opts(false), None, &CancelFlag::new())
                .await;
        assert_eq!(report.succeeded.len(), 3, "{report:?}");
        assert!(vfs.stat(&r.join("lonly.txt")).await.is_ok());
        assert!(vfs.stat(&r.join("ronly.txt")).await.is_err());
        assert_eq!(
            vfs.read_file_bytes(&r.join("diff.txt")).await.unwrap(),
            b"LEFT"
        );
    }

    #[tokio::test]
    async fn guard_blocks_root_and_empty_paths_at_execute() {
        let (_dir, l, r) = make_trees().await;
        let vfs = LocalFs::new();
        let roots = (l.clone(), r.clone());
        let ops = vec![
            FileOp::Delete {
                path: String::new(),
                side: Side::Left,
            },
            FileOp::Delete {
                path: "a/../..".into(),
                side: Side::Right,
            },
            FileOp::Delete {
                path: "/etc".into(),
                side: Side::Right,
            },
        ];
        let report = execute_ops(&vfs, &roots, &ops, &opts(false), None, &CancelFlag::new()).await;
        assert_eq!(report.failed.len(), 3, "全部被护栏拒绝: {report:?}");
        // 根目录内容完好
        assert!(vfs.stat(&l.join("same.txt")).await.is_ok());
    }
}
