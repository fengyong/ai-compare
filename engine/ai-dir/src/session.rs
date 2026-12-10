//! 目录会话模型（ADR-004：惰性 + 后台扫描 + 可视优先 + 聚合状态增量上推）。
//!
//! 生命周期：
//! 1. [`DirModel::open`]：立即同步展开可视层（默认顶层）并产出首个 delta
//!    —— UI 可立即滚动（FR-DIR-043 后台扫描语义）；
//! 2. [`DirModel::start_background`]：tokio worker 池继续全量扫描，
//!    信号量式限并发（worker 数 `min(32, cpus*4)`）、两级优先级队列
//!    （前台 expand > 后台全量）、逐目录聚合状态增量上推（FR-DIR-002）、
//!    取消令牌全链路、进度事件（scanned / total 估算）；
//! 3. [`DirModel::take_delta`]：引擎 pump 轮询取增量（rev 单调递增）；
//! 4. dir/expand（前台优先）/ dir/filter（重扫）/ dir/align（手动对齐）/
//!    平铺模式（FR-DIR-021）在会话存续期间动态施加。
//!
//! 并发纪律：`std::sync::Mutex<ModelState>` 只保护 arena/队列/脏集等纯数据；
//! 任何 IO（list_dir / 内容比较）在锁外执行；worker 在每个 await 后检查
//! 取消令牌与重扫代际，保证取消后无悬挂任务。
//!
//! 每条目恰被一个处理者展开：工作项在**出队时**登记 in_flight（持锁），
//! 已展开/在途的目录项直接丢弃；dir/expand 预登记后由 worker 或同步路径执行。

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ai_protocol::{
    CompareCriteria, ContentCompareMethod, ContentCompareMode, ContentCompareResult,
    DirEntryStatus, DirRow, DirStats, DisplayFilterSpec, EntryKind, NameFilterSpec,
    OtherFilterSpec, ProgressPhase, ScanProgress, SideInfo,
};
use ai_vfs::{
    dos_attr, EntryKind as VfsEntryKind, StatInfo as VfsStat, VfsDirEntry, VfsPath, VfsProvider,
};

use crate::align::{AlignedPair, NameAligner};
use crate::cache::HashCache;
use crate::filter::{NameFilter, OtherFilter};
use crate::quick::{QuickDiffReason, QuickOutcome, QuickTest};
use crate::{aggregate_children, DirNode, DirScanError, NodeId};

/// 后台扫描 worker 并发上限（ADR-004：本地默认 min(32, cpus*4)）
pub fn default_workers() -> usize {
    let cpus = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    (cpus * 4).clamp(1, 32)
}

/// 会话选项
#[derive(Clone)]
pub struct DirSessionOptions {
    /// 后台目标深度（None = 全量；与协议 DirOpenParams.depth 对应）
    pub target_depth: Option<u32>,
    /// open 时同步展开层级（可视优先；默认 1 = 顶层）
    pub visible_depth: u32,
    pub criteria: CompareCriteria,
    /// 基于规则内容比较的重要性模型（FR-DIR-011 rulesBased；其余方法忽略）
    pub importance: ai_core::ImportanceOptions,
    pub aligner: Arc<dyn NameAligner>,
    pub name_filter: Option<NameFilterSpec>,
    pub other_filter: Option<OtherFilterSpec>,
    pub display_filter: DisplayFilterSpec,
    pub suppress: bool,
    pub flat: bool,
    /// 手动对齐（两侧 rel 路径对）
    pub manual_pairs: Vec<(String, String)>,
    /// stat/hash 持久缓存
    pub cache: Option<Arc<HashCache>>,
    /// worker 数（0 = default_workers()）
    pub workers: usize,
}

impl std::fmt::Debug for DirSessionOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DirSessionOptions")
            .field("target_depth", &self.target_depth)
            .field("visible_depth", &self.visible_depth)
            .field("criteria", &self.criteria)
            .field("importance", &self.importance)
            .field("aligner", &self.aligner.mode_name())
            .field("has_name_filter", &self.name_filter.is_some())
            .field("has_other_filter", &self.other_filter.is_some())
            .field("display_filter", &self.display_filter)
            .field("suppress", &self.suppress)
            .field("flat", &self.flat)
            .field("manual_pairs", &self.manual_pairs.len())
            .field("cache", &self.cache.is_some())
            .field("workers", &self.workers)
            .finish()
    }
}

impl DirSessionOptions {
    pub fn new(criteria: CompareCriteria, aligner: Arc<dyn NameAligner>) -> Self {
        DirSessionOptions {
            target_depth: None,
            visible_depth: 1,
            criteria,
            importance: ai_core::ImportanceOptions::default(),
            aligner,
            name_filter: None,
            other_filter: None,
            display_filter: DisplayFilterSpec::default(),
            suppress: false,
            flat: false,
            manual_pairs: Vec::new(),
            cache: None,
            workers: 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Prio {
    Foreground,
    Background,
}

/// 两个节点的配对状态（手动对齐的幂等/校验）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PairState {
    /// 未配对
    Unpaired,
    /// 已互相配对（重复对齐 = 幂等无操作）
    AlreadyPaired,
    /// 已与其他节点配对（不能重复配对）
    PairedWithOther,
}

#[derive(Debug, Clone)]
struct WorkItem {
    dir_id: NodeId,
    lp: VfsPath,
    rp: VfsPath,
    level: u32,
    #[allow(dead_code)]
    prio: Prio,
    /// 重扫代际（代际不符的项被 worker 丢弃）
    gen: u64,
}

/// delta 快照（引擎 pump 的取数结果）
#[derive(Debug, Clone, PartialEq)]
pub struct DirDeltaData {
    pub rev: u64,
    pub upserts: Vec<DirRow>,
    pub removals: Vec<String>,
    pub stats: DirStats,
    pub progress: ScanProgress,
    /// 扫描错误（rel -> 消息）。随 delta 回到 UI，避免「读不到」被当成「相同」。
    pub scan_errors: Vec<(String, String)>,
}

struct ModelState {
    arena: Vec<DirNode>,
    index: HashMap<String, NodeId>,
    dirty: BTreeSet<NodeId>,
    removals: Vec<String>,
    fg: VecDeque<WorkItem>,
    bg: VecDeque<WorkItem>,
    pending: usize,
    in_flight: BTreeSet<NodeId>,
    manual_pairs: Vec<(String, String)>,
    stats: DirStats,
    errors: Vec<(String, String)>,
    /// 平铺视图缓存（id -> 上次发出的行；差分输出用）
    flat_cache: BTreeMap2,
    flat_ids: std::collections::BTreeSet<String>,
    /// 平铺视图需要重算（扫描推进/显示状态变化）
    flat_dirty: bool,
    gen: u64,
}

/// BTreeMap<String, DirRow> 别名（保持字段块排版可读）
type BTreeMap2 = std::collections::BTreeMap<String, DirRow>;

const PHASE_RUNNING: u8 = 0;
const PHASE_COMPLETED: u8 = 1;
const PHASE_CANCELLED: u8 = 2;

/// 目录会话模型
pub struct DirModel {
    opts: Mutex<DirSessionOptions>,
    vfs: Arc<dyn VfsProvider>,
    roots: (VfsPath, VfsPath),
    cancel: crate::CancelFlag,
    state: Mutex<ModelState>,
    scanned: AtomicU32,
    phase: AtomicU8,
    est_extra: AtomicU32,
    avg_fanout: AtomicU32,
    rev: AtomicU64,
    /// 存活 worker 数（start_background 幂等用）
    live_workers: std::sync::atomic::AtomicUsize,
    notify: tokio::sync::Notify,
}

impl DirModel {
    // ------------------------------------------------------------------
    // 打开（同步可视层）
    // ------------------------------------------------------------------

    /// 打开会话：根 stat + 同步展开 `visible_depth` 层 + 应用手动对齐。
    /// 返回（模型, 首个 delta）。目标深度已被可视层覆盖时不启动后台。
    pub async fn open(
        vfs: Arc<dyn VfsProvider>,
        left: &VfsPath,
        right: &VfsPath,
        opts: DirSessionOptions,
        cancel: crate::CancelFlag,
    ) -> Result<(Arc<DirModel>, DirDeltaData), DirScanError> {
        let ls = vfs
            .stat(left)
            .await
            .map_err(|e| crate::map_root_err("left", left, e))?;
        let rs = vfs
            .stat(right)
            .await
            .map_err(|e| crate::map_root_err("right", right, e))?;
        if ls.kind != VfsEntryKind::Dir || rs.kind != VfsEntryKind::Dir {
            return Err(DirScanError::Vfs(ai_vfs::VfsError::NotADirectory {
                path: format!("{left} / {right}"),
            }));
        }

        let arena = vec![DirNode {
            rel_path: String::new(),
            name: String::new(),
            kind: EntryKind::Dir,
            left: Some(proto_side(&ls, &opts.criteria)),
            right: Some(proto_side(&rs, &opts.criteria)),
            right_rel: None,
            status: DirEntryStatus::DirSame,
            parent: None,
            children: Vec::new(),
            expanded: false,
            aligned_with: None,
            absorbed_by: None,
            scan_failed: false,
        }];
        // 根节点不计入可见行统计（旧 compute_stats 跳过 arena[0] 的语义）
        let stats = DirStats::default();
        let model = Arc::new(DirModel {
            opts: Mutex::new(opts.clone()),
            vfs,
            roots: (left.clone(), right.clone()),
            cancel,
            state: Mutex::new(ModelState {
                arena,
                index: HashMap::from([(String::new(), 0)]),
                dirty: BTreeSet::from([0]),
                removals: Vec::new(),
                fg: VecDeque::new(),
                bg: VecDeque::new(),
                pending: 0,
                in_flight: BTreeSet::new(),
                manual_pairs: opts.manual_pairs.clone(),
                stats,
                errors: Vec::new(),
                flat_cache: Default::default(),
                flat_ids: Default::default(),
                flat_dirty: true,
                gen: 0,
            }),
            scanned: AtomicU32::new(0),
            phase: AtomicU8::new(PHASE_RUNNING),
            est_extra: AtomicU32::new(0),
            avg_fanout: AtomicU32::new(0),
            rev: AtomicU64::new(0),
            live_workers: std::sync::atomic::AtomicUsize::new(0),
            notify: tokio::sync::Notify::new(),
        });

        // 同步展开可视层（前台）
        model.expand_sync(0, 0, opts.visible_depth).await;
        if model.cancel.is_cancelled() {
            model.phase.store(PHASE_CANCELLED, Ordering::SeqCst);
        }
        // 应用预置手动对齐（节点就绪的立即配对，未就绪的等待后台扫描推进）
        model.apply_pending_pairs().await;
        let done_now = opts
            .target_depth
            .is_some_and(|d| d <= opts.visible_depth.max(1));
        if done_now && model.phase.load(Ordering::SeqCst) == PHASE_RUNNING {
            model.finish_locked();
        } else if !done_now {
            model.enqueue_frontier_background();
        }
        let _ = model.rev.fetch_add(1, Ordering::SeqCst);
        let delta = model.take_delta().await.unwrap_or_else(|| DirDeltaData {
            rev: 1,
            upserts: Vec::new(),
            removals: Vec::new(),
            stats: DirStats::default(),
            progress: model.progress(),
            scan_errors: model.scan_errors(),
        });
        model.notify.notify_waiters();
        Ok((model, delta))
    }

    fn manual_pairs(&self) -> Vec<(String, String)> {
        self.state.lock().expect("模型锁").manual_pairs.clone()
    }

    /// 把可视层展开后仍未展开的两侧目录入队后台（深度不超目标）
    fn enqueue_frontier_background(&self) {
        let target = self.target_depth().unwrap_or(u32::MAX);
        let mut st = self.state.lock().expect("模型锁");
        let snapshot: Vec<(NodeId, String, String, u32)> = st
            .arena
            .iter()
            .enumerate()
            .filter(|(_, n)| n.can_expand_dir() && !n.expanded)
            .map(|(i, n)| {
                let level = if n.rel_path.is_empty() {
                    0
                } else {
                    n.rel_path.split('/').count() as u32
                };
                (
                    i as NodeId,
                    n.rel_path.clone(),
                    n.right_rel_path().to_string(),
                    level,
                )
            })
            .collect();
        let gen = st.gen;
        for (id, rel, right_rel, level) in snapshot {
            if level > target {
                continue;
            }
            let lp = self.roots.0.join(&rel);
            let rp = self.roots.1.join(&right_rel);
            st.bg.push_back(WorkItem {
                dir_id: id,
                lp,
                rp,
                level,
                prio: Prio::Background,
                gen,
            });
            st.pending += 1;
        }
        self.recompute_est(&mut st);
    }

    // ------------------------------------------------------------------
    // 后台 worker 池
    // ------------------------------------------------------------------

    /// 启动后台扫描 worker 池（返回句柄供取消后泄漏断言）。
    /// 幂等：已有存活 worker 或已不在 Running 时不重复启动。
    pub fn start_background(self: &Arc<Self>) -> Vec<tokio::task::JoinHandle<()>> {
        if self.phase.load(Ordering::SeqCst) != PHASE_RUNNING {
            return Vec::new();
        }
        if self.live_workers.load(Ordering::SeqCst) > 0 {
            return Vec::new();
        }
        let workers = {
            let opts = self.opts.lock().expect("选项锁");
            if opts.workers == 0 {
                default_workers()
            } else {
                opts.workers
            }
        };
        let handles: Vec<tokio::task::JoinHandle<()>> = (0..workers)
            .map(|_| {
                let m = Arc::clone(self);
                tokio::spawn(async move { m.worker_loop().await })
            })
            .collect();
        self.live_workers.fetch_add(handles.len(), Ordering::SeqCst);
        handles
    }

    /// 出队 + in_flight 登记（持锁）。已展开/在途的项丢弃（pending 一并回收）。
    fn pop_item(&self) -> Option<WorkItem> {
        let mut st = self.state.lock().expect("模型锁");
        loop {
            let item = st.fg.pop_front().or_else(|| st.bg.pop_front())?;
            if st.gen != item.gen
                || st.arena[item.dir_id as usize].expanded
                || st.in_flight.contains(&item.dir_id)
            {
                st.pending = st.pending.saturating_sub(1);
                continue;
            }
            st.in_flight.insert(item.dir_id);
            return Some(item);
        }
    }

    async fn worker_loop(self: Arc<Self>) {
        let _guard = WorkerGuard(Arc::clone(&self));
        loop {
            if self.cancel.is_cancelled() {
                if self.phase.load(Ordering::SeqCst) == PHASE_RUNNING {
                    self.phase.store(PHASE_CANCELLED, Ordering::SeqCst);
                    self.notify.notify_waiters();
                }
                return;
            }
            match self.pop_item() {
                Some(item) => {
                    self.process_item(item).await;
                    {
                        let mut st = self.state.lock().expect("模型锁");
                        st.pending = st.pending.saturating_sub(1);
                    }
                    self.notify.notify_waiters();
                }
                None => {
                    let done = {
                        let st = self.state.lock().expect("模型锁");
                        st.pending == 0
                    };
                    if done {
                        if self.phase.load(Ordering::SeqCst) == PHASE_RUNNING {
                            self.finish_locked();
                        }
                        self.notify.notify_waiters();
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(2)).await;
                }
            }
        }
    }

    /// 终态：全量聚合 + 估算清零 + 置 Completed（持锁调用）
    fn finish_locked(&self) {
        let mut st = self.state.lock().expect("模型锁");
        for id in (0..st.arena.len() as NodeId).rev() {
            let node = &st.arena[id as usize];
            if node.is_paired_dir() && node.expanded {
                let new_status = aggregate_children(node, &st.arena);
                self.set_status(&mut st, id, new_status);
            }
        }
        st.flat_dirty = true;
        self.est_extra.store(0, Ordering::SeqCst);
        self.phase.store(PHASE_COMPLETED, Ordering::SeqCst);
    }

    /// 处理一个目录工作项（IO 在锁外；提交时校验代际与展开状态）
    async fn process_item(&self, item: WorkItem) {
        if self.cancel.is_cancelled() {
            return;
        }
        let target = self.target_depth().unwrap_or(u32::MAX);
        if item.level > target {
            let mut st = self.state.lock().expect("模型锁");
            self.mark_expanded(&mut st, item.dir_id);
            return;
        }
        let opts = self.opts.lock().expect("选项锁").clone();
        let name_filter = NameFilter::from_spec(
            opts.name_filter
                .as_ref()
                .unwrap_or(&NameFilterSpec::default()),
        );
        let (parent_rel, parent_right_rel) = {
            let st = self.state.lock().expect("模型锁");
            let node = &st.arena[item.dir_id as usize];
            if !node.can_expand_dir() {
                return;
            }
            (node.rel_path.clone(), node.right_rel_path().to_string())
        };
        let dir_segments: Vec<&str> = parent_rel.split('/').filter(|s| !s.is_empty()).collect();
        if name_filter.dir_pruned(&dir_segments) {
            let mut st = self.state.lock().expect("模型锁");
            self.mark_expanded(&mut st, item.dir_id);
            return;
        }

        // 单侧目录也必须展开，缺失侧为空；已有侧读失败仍是扫描错误。
        let (has_left, has_right) = {
            let st = self.state.lock().expect("模型锁");
            let node = &st.arena[item.dir_id as usize];
            (node.left.is_some(), node.right.is_some())
        };
        let (mut le, mut re) = match (
            if has_left {
                self.vfs.list_dir(&item.lp).await
            } else {
                Ok(Vec::new())
            },
            if has_right {
                self.vfs.list_dir(&item.rp).await
            } else {
                Ok(Vec::new())
            },
        ) {
            (Ok(l), Ok(r)) => (l, r),
            (Err(e), _) | (_, Err(e)) => {
                let mut st = self.state.lock().expect("模型锁");
                if st.gen == item.gen {
                    let rel = st.arena[item.dir_id as usize].rel_path.clone();
                    st.errors.push((rel, e.to_string()));
                    // 读不到 ≠ 相同：标记扫描失败并置 Unknown，聚合会把它上推到祖先，
                    // 否则父目录仍报 DirSame，用户以为已核对过这个读不到的子树。
                    st.arena[item.dir_id as usize].scan_failed = true;
                    self.set_status(&mut st, item.dir_id, DirEntryStatus::Unknown);
                    self.mark_expanded(&mut st, item.dir_id);
                    self.aggregate_after_locked(&mut st, item.dir_id);
                }
                return;
            }
        };
        // await 后校验：取消 / 代际失效 / 已被他人展开
        if self.cancel.is_cancelled() {
            return;
        }
        {
            let st = self.state.lock().expect("模型锁");
            if st.gen != item.gen || st.arena[item.dir_id as usize].expanded {
                return;
            }
        }
        le.sort_by(|a, b| a.name.cmp(&b.name));
        re.sort_by(|a, b| a.name.cmp(&b.name));
        let pairs = opts.aligner.align(&le, &re);

        let dctx = DecideCtx {
            opts: &opts,
            name_filter: &name_filter,
        };
        let mut decided: Vec<DecidedChild> = Vec::with_capacity(pairs.len());
        for pair in &pairs {
            if self.cancel.is_cancelled() {
                return;
            }
            if let Some(d) = self
                .decide_pair(&dctx, (&parent_rel, &parent_right_rel), pair, &le, &re)
                .await
            {
                decided.push(d);
            }
        }

        let fanout = decided.len() as u32;
        {
            let mut st = self.state.lock().expect("模型锁");
            if st.gen != item.gen || st.arena[item.dir_id as usize].expanded {
                return;
            }
            self.commit_children(&mut st, &opts, item.dir_id, item.level, decided);
            self.mark_expanded(&mut st, item.dir_id);
            self.recompute_est(&mut st);
        }
        // 新节点就绪后补施加待处理的手动对齐（FR-DIR-022：配对只在两侧
        // 节点都存在时生效）
        self.apply_pending_pairs().await;
        self.scanned.fetch_add(fanout, Ordering::Relaxed);
    }

    /// 单个对齐对的过滤 + 判定（锁外）
    async fn decide_pair(
        &self,
        ctx: &DecideCtx<'_>,
        parent_rels: (&str, &str),
        pair: &AlignedPair,
        le: &[VfsDirEntry],
        re: &[VfsDirEntry],
    ) -> Option<DecidedChild> {
        let opts = ctx.opts;
        let name_filter = ctx.name_filter;
        let lname = pair
            .left
            .map(|i| le[i as usize].name.as_str())
            .unwrap_or(&pair.name);
        let rname = pair
            .right
            .map(|i| re[i as usize].name.as_str())
            .unwrap_or(&pair.name);
        let rel = crate::join_rel(parent_rels.0, lname);
        let right_rel = crate::join_rel(parent_rels.1, rname);
        let segments: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
        let lkind = pair.left.map(|i| le[i as usize].stat.kind);
        let rkind = pair.right.map(|i| re[i as usize].stat.kind);
        let is_dir = lkind == Some(VfsEntryKind::Dir) || rkind == Some(VfsEntryKind::Dir);
        let target_kind = if is_dir {
            VfsEntryKind::Dir
        } else {
            VfsEntryKind::File
        };

        // 名称过滤（目录递归语义：排除目录剪枝 / include 父链自动包含）
        if is_dir {
            if name_filter.dir_pruned(&segments) {
                return None;
            }
        } else if !name_filter.file_allowed(&segments) {
            return None;
        }

        // 两侧独立过滤；失败不是 false。保留未知/半隐藏配对，避免伪装成孤立项。
        let mut left_allowed = true;
        let mut right_allowed = true;
        let mut error = None;
        if !is_dir {
            if let Some(spec) = &opts.other_filter {
                let of = OtherFilter::from_spec(spec.clone());
                for (index, entries, path, allowed) in [
                    (pair.left, le, self.roots.0.join(&rel), &mut left_allowed),
                    (
                        pair.right,
                        re,
                        self.roots.1.join(&right_rel),
                        &mut right_allowed,
                    ),
                ] {
                    if let Some(i) = index {
                        match of
                            .allows(self.vfs.as_ref(), &path, &entries[i as usize].stat)
                            .await
                        {
                            Ok(ok) => *allowed = ok,
                            Err(e) => {
                                error = Some(format!("{path}: {e}"));
                            }
                        }
                    }
                }
            }
        }
        let left = pair
            .left
            .filter(|_| left_allowed)
            .map(|i| proto_side(&le[i as usize].stat, &opts.criteria));
        let right = pair
            .right
            .filter(|_| right_allowed)
            .map(|i| proto_side(&re[i as usize].stat, &opts.criteria));
        if left.is_none() && right.is_none() && error.is_none() {
            return None;
        }
        let type_conflict = is_dir && lkind.is_some() && rkind.is_some() && lkind != rkind;
        if type_conflict {
            error = Some("同名文件/目录类型冲突，禁止展开或同步修改".into());
        }
        let status = if type_conflict {
            DirEntryStatus::DirDiff
        } else if error.is_some() || !left_allowed || !right_allowed {
            DirEntryStatus::Unknown
        } else {
            match (pair.left, pair.right) {
                (Some(li), Some(ri)) => {
                    if is_dir {
                        DirEntryStatus::DirSame
                    } else {
                        self.file_status(
                            opts,
                            &SidePaths {
                                left: self.roots.0.join(&rel),
                                right: self.roots.1.join(&right_rel),
                            },
                            &le[li as usize].stat,
                            &re[ri as usize].stat,
                            &SideNames {
                                left: le[li as usize].name.clone(),
                                right: re[ri as usize].name.clone(),
                            },
                        )
                        .await
                    }
                }
                (Some(_), None) => DirEntryStatus::LeftOnly,
                (None, Some(_)) => DirEntryStatus::RightOnly,
                (None, None) => unreachable!("对齐器输出必含单侧"),
            }
        };
        Some(DecidedChild {
            name: pair.name.clone(),
            right_rel: (right_rel != rel).then_some(right_rel),
            rel,
            error,
            target_kind,
            left,
            right,
            status,
        })
    }

    /// 文件判定（快速测试 -> 内容比较；CRC 走缓存 / zip 预计算）。
    /// lname/rname 为两侧真实文件名（大小写差异检测依赖）。
    async fn file_status(
        &self,
        opts: &DirSessionOptions,
        paths: &SidePaths,
        ls: &VfsStat,
        rs: &VfsStat,
        names: &SideNames,
    ) -> DirEntryStatus {
        let tester = QuickTest::new(&opts.criteria);
        match tester.verdict(ls, rs, &names.left, &names.right) {
            QuickOutcome::Same => DirEntryStatus::Same,
            QuickOutcome::Diff(reason) => match reason {
                // size 判异确定性成立；mtime 判异且内容禁用 = QuickDiff；
                // 属性/大小写/Unix 元数据差异为最终判定（内容比较不覆盖）
                QuickDiffReason::Mtime => DirEntryStatus::QuickDiff,
                _ => DirEntryStatus::ContentDiff,
            },
            QuickOutcome::NeedContent => {
                if opts.criteria.content_compare == ContentCompareMode::Never {
                    return DirEntryStatus::QuickDiff;
                }
                let verdict = crate::verdict::content_verdict_stats(
                    self.vfs.as_ref(),
                    &paths.left,
                    &paths.right,
                    crate::compare::FileStatSummary::new(ls.size, ls.mtime_ms),
                    crate::compare::FileStatSummary::new(rs.size, rs.mtime_ms),
                    opts.criteria.content_method,
                    &opts.importance,
                    opts.cache.as_deref(),
                )
                .await;
                match verdict {
                    Ok(v) => crate::verdict::verdict_to_status(v),
                    Err(_) => DirEntryStatus::QuickDiff, // IO 失败不中断扫描，标记未证实
                }
            }
        }
    }

    /// 提交子项到 arena（持锁调用）：建节点、连父子、入队子目录、聚合上推
    fn commit_children(
        &self,
        st: &mut ModelState,
        _opts: &DirSessionOptions,
        dir_id: NodeId,
        level: u32,
        decided: Vec<DecidedChild>,
    ) {
        let target = self.target_depth().unwrap_or(u32::MAX);
        let fanout = decided.len() as u32;
        let gen = st.gen;
        for d in decided {
            let id = st.arena.len() as NodeId;
            let kind = if d.target_kind == VfsEntryKind::Dir {
                EntryKind::Dir
            } else {
                EntryKind::File
            };
            let rel = d.rel.clone();
            let scan_failed = d.error.is_some();
            if let Some(error) = d.error {
                st.errors.push((rel.clone(), error));
            }
            let right_rel = d.right_rel.as_deref().unwrap_or(&rel).to_string();
            st.arena.push(DirNode {
                rel_path: rel.clone(),
                name: d.name.clone(),
                kind,
                left: d.left,
                right: d.right,
                right_rel: d.right_rel,
                status: d.status,
                parent: Some(dir_id),
                children: Vec::new(),
                expanded: false,
                aligned_with: None,
                absorbed_by: None,
                scan_failed,
            });
            st.index.insert(rel.clone(), id);
            st.arena[dir_id as usize].children.push(id);
            st.dirty.insert(id);
            stats_add(&mut st.stats, d.status);
            st.stats.total += 1;
            // 包含单侧目录，确保过滤后的子项可用于受范围约束的文件操作。
            if st.arena[id as usize].can_expand_dir() {
                let child_level = level + 1;
                if child_level <= target {
                    st.bg.push_back(WorkItem {
                        dir_id: id,
                        lp: self.roots.0.join(&rel),
                        rp: self.roots.1.join(&right_rel),
                        level: child_level,
                        prio: Prio::Background,
                        gen,
                    });
                    st.pending += 1;
                }
            }
        }
        // 聚合上推（父链自底向上）
        let mut cur = st.arena[dir_id as usize].parent;
        while let Some(pid) = cur {
            let node = &st.arena[pid as usize];
            if node.is_paired_dir() && node.expanded {
                let new_status = aggregate_children(node, &st.arena);
                self.set_status(st, pid, new_status);
            }
            cur = st.arena[pid as usize].parent;
        }
        // 运行平均扇出（估算用）
        if fanout > 0 {
            let prev = self.avg_fanout.load(Ordering::Relaxed);
            self.avg_fanout
                .store((prev + fanout) / 2, Ordering::Relaxed);
        }
        st.flat_dirty = true;
    }

    fn mark_expanded(&self, st: &mut ModelState, id: NodeId) {
        st.arena[id as usize].expanded = true;
        st.in_flight.remove(&id);
    }

    /// 状态变更 + 统计增量调整 + 脏标记（持锁）
    fn set_status(&self, st: &mut ModelState, id: NodeId, new: DirEntryStatus) {
        let old = st.arena[id as usize].status;
        if old == new {
            return;
        }
        if id == 0 {
            // 根节点：仅更新状态（不进统计/不进 delta 行）
            st.arena[id as usize].status = new;
            st.flat_dirty = true;
            return;
        }
        stats_remove(&mut st.stats, old);
        st.arena[id as usize].status = new;
        stats_add(&mut st.stats, new);
        st.dirty.insert(id);
        st.flat_dirty = true;
    }

    fn recompute_est(&self, st: &mut ModelState) {
        let queued = st.fg.len() + st.bg.len() + st.in_flight.len();
        let avg = self.avg_fanout.load(Ordering::Relaxed).max(1);
        self.est_extra
            .store((queued as u32).saturating_mul(avg), Ordering::Relaxed);
    }

    // ------------------------------------------------------------------
    // 同步展开（open 可视层 / dir/expand 深层）
    // ------------------------------------------------------------------

    /// 同步展开 dir_id 之下 max_level 层（BFS 迭代；幂等跳过已展开/在途目录）
    async fn expand_sync(&self, dir_id: NodeId, level: u32, max_level: u32) {
        let mut queue: VecDeque<(NodeId, u32)> = VecDeque::new();
        queue.push_back((dir_id, level));
        while let Some((id, lv)) = queue.pop_front() {
            if lv >= max_level {
                continue;
            }
            {
                let mut st = self.state.lock().expect("模型锁");
                if !st.arena[id as usize].can_expand_dir()
                    || st.arena[id as usize].expanded
                    || st.in_flight.contains(&id)
                {
                    continue;
                }
                st.in_flight.insert(id);
            }
            self.process_item_sync(id, lv).await;
            // 子目录入队（深层）
            let children: Vec<NodeId> = {
                let st = self.state.lock().expect("模型锁");
                st.arena[id as usize]
                    .children
                    .iter()
                    .copied()
                    .filter(|&c| {
                        st.arena[c as usize].can_expand_dir() && !st.arena[c as usize].expanded
                    })
                    .collect()
            };
            for c in children {
                queue.push_back((c, lv + 1));
            }
        }
    }

    /// 同步处理一个目录（复用 process_item；前台语义）
    async fn process_item_sync(&self, dir_id: NodeId, level: u32) {
        let (lp, rp, gen) = {
            let st = self.state.lock().expect("模型锁");
            let rel = st.arena[dir_id as usize].rel_path.clone();
            let gen = st.gen;
            (
                if dir_id == 0 {
                    self.roots.0.clone()
                } else {
                    self.roots.0.join(&rel)
                },
                if dir_id == 0 {
                    self.roots.1.clone()
                } else {
                    self.roots
                        .1
                        .join(st.arena[dir_id as usize].right_rel_path())
                },
                gen,
            )
        };
        let item = WorkItem {
            dir_id,
            lp,
            rp,
            level,
            prio: Prio::Foreground,
            gen,
        };
        self.process_item(item).await;
        let mut st = self.state.lock().expect("模型锁");
        st.in_flight.remove(&dir_id);
    }

    /// 文件操作执行前把目标子树完整纳入快照。
    ///
    /// 受限执行只触碰快照里的路径；惰性会话若只扫到顶层，目录操作会漏掉未展开的
    /// 后代（复制成空壳）。这里临时解除会话深度上限并同步展开整棵子树；已展开的
    /// 目录不会重扫，所以扫描之后新增的条目仍然留在执行范围之外。
    pub async fn expand_for_execute(&self, path: &str) {
        let mut prefix = path;
        let target_id = loop {
            let st = self.state.lock().expect("模型锁");
            if let Some(&id) = st.index.get(prefix) {
                break id;
            }
            match prefix.rsplit_once('/') {
                Some((parent, _)) => prefix = parent,
                None => return,
            }
        };
        let previous = {
            let mut opts = self.opts.lock().expect("选项锁");
            let previous = opts.target_depth;
            opts.target_depth = None;
            previous
        };
        let mut queue = VecDeque::from([(target_id, 0u32)]);
        while let Some((id, level)) = queue.pop_front() {
            // 后台 worker 可能正在展开同一目录：等它收尾，避免把在途项当成已展开。
            let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
            loop {
                let busy = {
                    let st = self.state.lock().expect("模型锁");
                    st.in_flight.contains(&id)
                };
                if !busy || tokio::time::Instant::now() >= deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let needs = {
                let mut st = self.state.lock().expect("模型锁");
                let node = &st.arena[id as usize];
                if node.expanded || node.kind != EntryKind::Dir {
                    false
                } else {
                    st.in_flight.insert(id);
                    true
                }
            };
            if needs {
                self.process_item_sync(id, level).await;
            }
            let children: Vec<NodeId> = {
                let st = self.state.lock().expect("模型锁");
                st.arena[id as usize]
                    .children
                    .iter()
                    .copied()
                    .filter(|&c| {
                        let child = &st.arena[c as usize];
                        child.kind == EntryKind::Dir && !child.expanded
                    })
                    .collect()
            };
            queue.extend(children.into_iter().map(|c| (c, level + 1)));
        }
        self.opts.lock().expect("选项锁").target_depth = previous;
        self.rev.fetch_add(1, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    /// dir/expand：展开指定目录 `depth` 层（前台优先），返回新增可见行数
    pub async fn expand(&self, path: &str, depth: u32) -> Result<u32, DirScanError> {
        let target_id = {
            let st = self.state.lock().expect("模型锁");
            st.index.get(path).copied().ok_or_else(|| {
                DirScanError::Vfs(ai_vfs::VfsError::NotFound {
                    path: path.to_string(),
                })
            })?
        };
        let kind = {
            let st = self.state.lock().expect("模型锁");
            st.arena[target_id as usize].kind
        };
        if kind != EntryKind::Dir {
            return Err(DirScanError::Vfs(ai_vfs::VfsError::NotADirectory {
                path: path.to_string(),
            }));
        }
        let before = self.row_estimate();
        let level = if path.is_empty() {
            0
        } else {
            path.split('/').count() as u32
        };
        // 前台处理本层 + 深层（expand_sync 幂等；已入后台的目录等待其完成）
        {
            let mut st = self.state.lock().expect("模型锁");
            if !st.arena[target_id as usize].expanded && !st.in_flight.contains(&target_id) {
                let gen = st.gen;
                st.in_flight.insert(target_id);
                let (lp, rp) = (self.roots.0.join(path), self.roots.1.join(path));
                st.fg.push_back(WorkItem {
                    dir_id: target_id,
                    lp,
                    rp,
                    level,
                    prio: Prio::Foreground,
                    gen,
                });
                st.pending += 1;
                st.flat_dirty = true;
            }
        }
        self.notify.notify_waiters();
        // 等待本层展开（worker 或无 worker 时同步执行；超时 30s 防悬挂）
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        loop {
            let expanded = {
                let st = self.state.lock().expect("模型锁");
                st.arena[target_id as usize].expanded
            };
            if expanded {
                break;
            }
            if self.phase.load(Ordering::SeqCst) == PHASE_COMPLETED {
                // 无 worker 在跑（会话未 start_background）：同步执行
                self.process_item_sync(target_id, level).await;
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        // depth > 1：递归展开深层
        if depth > 1 {
            self.expand_sync(target_id, level, level + depth - 1).await;
        }
        let after = self.row_estimate();
        let _ = self.rev.fetch_add(1, Ordering::SeqCst);
        self.notify.notify_waiters();
        Ok(after.saturating_sub(before))
    }

    fn row_estimate(&self) -> u32 {
        let st = self.state.lock().expect("模型锁");
        (st.arena.len() as u32).saturating_sub(1)
    }

    // ------------------------------------------------------------------
    // delta / 进度
    // ------------------------------------------------------------------

    /// 取增量（脏行 + 移除 + 统计 + 进度）；无变化返回 None。
    /// 行序 = arena id 序（创建/BFS 序，确定性）。
    pub async fn take_delta(&self) -> Option<DirDeltaData> {
        let opts = self.opts.lock().expect("选项锁").clone();
        let flat = opts.flat;
        // 阶段 1（持锁）：收集脏行 id / 平铺待重判对
        #[derive(Debug)]
        enum Plan {
            None,
            Tree,
            Flat,
        }
        let plan = {
            let st = self.state.lock().expect("模型锁");
            if flat {
                if st.flat_dirty {
                    Plan::Flat
                } else {
                    Plan::None
                }
            } else if st.dirty.is_empty() && st.removals.is_empty() {
                Plan::None
            } else {
                Plan::Tree
            }
        };

        if matches!(plan, Plan::None) {
            return None;
        }
        // 阶段 2（锁外）：平铺跨路径配对的重判（内容比较 IO）
        let flat_cross: Vec<(String, String, String)> = if matches!(plan, Plan::Flat) {
            self.flat_cross_pairs().await
        } else {
            Vec::new()
        };
        // 阶段 3（持锁）：构建行
        let mut st = self.state.lock().expect("模型锁");
        let upserts = if matches!(plan, Plan::Flat) {
            self.flat_rows(&mut st, &opts, &flat_cross)
        } else {
            self.tree_rows(&mut st, &opts)
        };
        let removals = std::mem::take(&mut st.removals);
        st.dirty.clear();
        st.flat_dirty = false;
        let rev = self.rev.fetch_add(1, Ordering::SeqCst) + 1;
        let stats = st.stats;
        let scan_errors = st.errors.clone();
        // progress() 内部需要 state 锁：先释放本锁再取（同线程重入会死锁）
        drop(st);
        let progress = self.progress();
        Some(DirDeltaData {
            rev,
            upserts,
            removals,
            stats,
            progress,
            scan_errors,
        })
    }

    /// 平铺视图里需要跨路径重判的配对（rel 左, rel 右, 名键）
    async fn flat_cross_pairs(&self) -> Vec<(String, String, String)> {
        // 收集全部文件节点（按 key 分组）—— 与 flat_rows 相同的分组逻辑，
        // 此处只挑出"两侧 rel 不同"的配对供异步重判。
        let opts = self.opts.lock().expect("选项锁").clone();
        let name_filter = NameFilter::from_spec(
            opts.name_filter
                .as_ref()
                .unwrap_or(&NameFilterSpec::default()),
        );
        #[derive(Clone)]
        struct Occ {
            rel: String,
        }
        let mut groups: std::collections::BTreeMap<String, (Vec<Occ>, Vec<Occ>)> =
            Default::default();
        {
            let st = self.state.lock().expect("模型锁");
            for node in st.arena.iter().skip(1) {
                if node.kind != EntryKind::File {
                    continue;
                }
                // 被吸收节点与配对存活节点不参与按名跨路径配对：
                // 前者已并入配对行，后者左右路径由配对关系确定。
                if node.is_absorbed() || node.aligned_with.is_some() {
                    continue;
                }
                let segments: Vec<&str> =
                    node.rel_path.split('/').filter(|s| !s.is_empty()).collect();
                if !name_filter.file_allowed(&segments) {
                    continue;
                }
                let key = if opts.criteria.compare_case {
                    node.name.clone()
                } else {
                    crate::align::align_key(
                        &node.name,
                        crate::align::AlignKeyOptions {
                            case_insensitive: true,
                            ..Default::default()
                        },
                    )
                };
                let g = groups.entry(key).or_default();
                if node.left.is_some() {
                    g.0.push(Occ {
                        rel: node.rel_path.clone(),
                    });
                }
                if node.right.is_some() {
                    g.1.push(Occ {
                        rel: node.rel_path.clone(),
                    });
                }
            }
        }
        let mut out = Vec::new();
        for (key, (ls, rs)) in &groups {
            let n = ls.len().max(rs.len());
            for i in 0..n {
                if let (Some(l), Some(r)) = (ls.get(i), rs.get(i)) {
                    if l.rel != r.rel {
                        out.push((l.rel.clone(), r.rel.clone(), key.clone()));
                    }
                }
            }
        }
        out
    }

    /// 树视图行（dirty 集；显示过滤器 + 名称过滤目录可见性 -> hidden/suppressed）
    fn tree_rows(&self, st: &mut ModelState, opts: &DirSessionOptions) -> Vec<DirRow> {
        let name_filter = NameFilter::from_spec(
            opts.name_filter
                .as_ref()
                .unwrap_or(&NameFilterSpec::default()),
        );
        let mut rows = Vec::with_capacity(st.dirty.len());
        for &id in &st.dirty {
            if id == 0 {
                continue;
            }
            let node = &st.arena[id as usize];
            // 被配对吸收的节点不再独立成行（其内容已并入配对行）
            if node.is_absorbed() {
                continue;
            }
            rows.push(project_tree_row(node, id, &st.arena, opts, &name_filter));
        }
        rows
    }

    /// 平铺视图行（FR-DIR-021）：跨目录按名对齐；差分输出变更行。
    /// `flat_cross` 携带跨路径配对的重判状态。
    fn flat_rows(
        &self,
        st: &mut ModelState,
        opts: &DirSessionOptions,
        flat_cross: &[(String, String, String)],
    ) -> Vec<DirRow> {
        let name_filter = NameFilter::from_spec(
            opts.name_filter
                .as_ref()
                .unwrap_or(&NameFilterSpec::default()),
        );
        // 跨路径配对的重判使用轻量判定：size+mtime 快速判定（与 file_status
        // 相同的快速部分；内容复核在平铺视图降级为 QuickDiff 未证实标记）。
        #[derive(Clone)]
        struct Occ {
            rel: String,
            left: Option<SideInfo>,
            right: Option<SideInfo>,
        }
        let key_of = |name: &str| -> String {
            if opts.criteria.compare_case {
                name.to_string()
            } else {
                crate::align::align_key(
                    name,
                    crate::align::AlignKeyOptions {
                        case_insensitive: true,
                        ..Default::default()
                    },
                )
            }
        };
        let mut groups: std::collections::BTreeMap<String, (Vec<Occ>, Vec<Occ>)> =
            Default::default();
        // 手动配对行（FR-DIR-022 异名对齐）：单独成行，不参与按名分组
        // （两侧名字不同，按名分组会把配对拆回两个孤立项）。
        let mut paired: Vec<(String, DirRow)> = Vec::new();
        for node in st.arena.iter().skip(1) {
            if node.kind != EntryKind::File {
                continue;
            }
            // 被吸收节点不独立成行（内容已并入配对行）
            if node.is_absorbed() {
                continue;
            }
            let segments: Vec<&str> = node.rel_path.split('/').filter(|s| !s.is_empty()).collect();
            if !name_filter.file_allowed(&segments) {
                continue;
            }
            // 配对存活节点：左右真实路径不同，单独成行
            if let Some(absorbed_id) = node.aligned_with {
                let absorbed = &st.arena[absorbed_id as usize];
                let display = node
                    .rel_path
                    .rsplit('/')
                    .next()
                    .unwrap_or(&node.rel_path)
                    .to_string();
                paired.push((
                    key_of(&display),
                    DirRow {
                        id: String::new(),
                        name: display,
                        kind: EntryKind::File,
                        left: node.left.clone(),
                        right: absorbed.right.clone(),
                        status: node.status,
                        has_children: false,
                        hidden: false,
                        suppressed: false,
                        left_path: node.left.as_ref().map(|_| node.rel_path.clone()),
                        // 右侧地址用配对行的唯一口径（right_rel 缺省 = rel_path）
                        right_path: node
                            .right
                            .as_ref()
                            .map(|_| node.right_rel_path().to_string()),
                    },
                ));
                continue;
            }
            let key = key_of(&node.name);
            let g = groups.entry(key).or_default();
            if node.left.is_some() {
                g.0.push(Occ {
                    rel: node.rel_path.clone(),
                    left: node.left.clone(),
                    right: node.right.clone(),
                });
            }
            if node.right.is_some() {
                g.1.push(Occ {
                    rel: node.rel_path.clone(),
                    left: node.left.clone(),
                    right: node.right.clone(),
                });
            }
        }
        // 跨路径重判状态（rel 对 -> status）
        let mut cross_status: HashMap<(String, String), DirEntryStatus> = HashMap::new();
        for (lrel, rrel, key) in flat_cross {
            let tester = QuickTest::new(&opts.criteria);
            let l = st
                .index
                .get(lrel)
                .and_then(|i| st.arena[*i as usize].left.clone());
            let r = st
                .index
                .get(rrel)
                .and_then(|i| st.arena[*i as usize].right.clone());
            let status = match (l, r) {
                (Some(l), Some(r)) => {
                    let lstat = VfsStat::minimal(l.size, l.mtime_ms, VfsEntryKind::File);
                    let rstat = VfsStat::minimal(r.size, r.mtime_ms, VfsEntryKind::File);
                    match tester.verdict(&lstat, &rstat, key, key) {
                        QuickOutcome::Same => DirEntryStatus::Same,
                        QuickOutcome::Diff(_) => DirEntryStatus::ContentDiff,
                        // 跨路径内容复核在平铺视图降级为 QuickDiff（未证实）
                        QuickOutcome::NeedContent => DirEntryStatus::QuickDiff,
                    }
                }
                _ => DirEntryStatus::Unknown,
            };
            cross_status.insert((lrel.clone(), rrel.clone()), status);
        }

        // (显示键, 行)：id 在收集完成后统一分配（配对行与按名行共用同一
        // 消歧空间，避免 id 撞车）
        let mut pending: Vec<(String, DirRow)> = Vec::new();
        for (key, (ls, rs)) in &groups {
            let n = ls.len().max(rs.len());
            for i in 0..n {
                let name = ls
                    .get(i)
                    .map(|o| o.rel.rsplit('/').next().unwrap_or(key).to_string())
                    .or_else(|| {
                        rs.get(i)
                            .map(|o| o.rel.rsplit('/').next().unwrap_or(key).to_string())
                    })
                    .unwrap_or_else(|| key.clone());
                let (lside, rside) = (ls.get(i), rs.get(i));
                let status = match (lside, rside) {
                    (Some(l), Some(r)) => {
                        if l.rel == r.rel {
                            // 树内同名对：复用节点状态
                            st.index
                                .get(&l.rel)
                                .map(|nid| st.arena[*nid as usize].status)
                                .unwrap_or(DirEntryStatus::Unknown)
                        } else {
                            cross_status
                                .get(&(l.rel.clone(), r.rel.clone()))
                                .copied()
                                .unwrap_or(DirEntryStatus::QuickDiff)
                        }
                    }
                    (Some(_), None) => DirEntryStatus::LeftOnly,
                    (None, Some(_)) => DirEntryStatus::RightOnly,
                    (None, None) => unreachable!(),
                };
                pending.push((
                    key.clone(),
                    DirRow {
                        id: String::new(),
                        name,
                        kind: EntryKind::File,
                        left: lside.and_then(|o| o.left.clone()),
                        right: rside.and_then(|o| o.right.clone()),
                        status,
                        has_children: false,
                        hidden: false,
                        suppressed: false,
                        // 平铺 id 是 `name` / `name#i`（显示消歧用），不是文件地址；
                        // 手动对齐时左右 rel 还可能不同名。必须各自携带真实 rel。
                        left_path: lside.map(|o| o.rel.clone()),
                        right_path: rside.map(|o| o.rel.clone()),
                    },
                ));
            }
        }
        pending.extend(paired);
        // id 分配：同一显示键多行时用 `key#i` 消歧（与既有口径一致）
        let mut counts: std::collections::BTreeMap<String, usize> = Default::default();
        for (k, _) in &pending {
            *counts.entry(k.clone()).or_insert(0) += 1;
        }
        let mut seen: std::collections::BTreeMap<String, usize> = Default::default();
        let mut new_rows: Vec<DirRow> = Vec::with_capacity(pending.len());
        for (k, mut row) in pending {
            let total = counts.get(&k).copied().unwrap_or(1);
            let idx = {
                let e = seen.entry(k.clone()).or_insert(0);
                let v = *e;
                *e += 1;
                v
            };
            row.id = if total == 1 {
                k.clone()
            } else {
                format!("{k}#{idx}")
            };
            new_rows.push(row);
        }
        // 显示过滤器（平铺行同样遵守；FR-DIR-033）
        for row in &mut new_rows {
            let display_hidden = !display_visible(
                row.status,
                row.left.clone(),
                row.right.clone(),
                &opts.display_filter,
            );
            row.hidden = display_hidden && !opts.suppress;
            row.suppressed = display_hidden && opts.suppress;
        }
        // 差分 + 统计重算
        let mut rows = Vec::new();
        let mut new_stats = DirStats::default();
        let mut new_ids: std::collections::BTreeSet<String> = Default::default();
        for row in new_rows {
            new_stats = stats_after_row(&row, new_stats);
            new_ids.insert(row.id.clone());
            let changed = match st.flat_cache.get(&row.id) {
                Some(old) => old != &row,
                None => true,
            };
            if changed {
                rows.push(row.clone());
            }
            st.flat_cache.insert(row.id.clone(), row);
        }
        // 移除项（旧 id 不在新集合）
        let stale: Vec<String> = st
            .flat_ids
            .iter()
            .filter(|id| !new_ids.contains(*id))
            .cloned()
            .collect();
        st.removals.extend(stale.iter().cloned());
        st.flat_ids = new_ids;
        // 消失的行必须从平铺缓存里剔除：否则「消失后又原样回来」的行
        // （解除手动对齐后恢复的孤立项、重新出现的外部文件）会因与陈旧缓存
        // 相等而被判为「未变化」，UI 端永久缺行。
        for id in &stale {
            st.flat_cache.remove(id);
        }
        st.stats = new_stats;
        rows
    }

    /// 当前进度（scanned / total 估算；ADR-004 进度事件）
    pub fn progress(&self) -> ScanProgress {
        let scanned = self.scanned.load(Ordering::Relaxed);
        let arena_rows = self.row_estimate();
        let total = if self.phase.load(Ordering::SeqCst) == PHASE_COMPLETED {
            Some(arena_rows)
        } else {
            Some(arena_rows + self.est_extra.load(Ordering::Relaxed))
        };
        ScanProgress { scanned, total }
    }

    pub fn phase(&self) -> ProgressPhase {
        match self.phase.load(Ordering::SeqCst) {
            PHASE_COMPLETED => ProgressPhase::Completed,
            PHASE_CANCELLED => ProgressPhase::Cancelled,
            _ => ProgressPhase::Running,
        }
    }

    /// 等待后台扫描完成（测试辅助；超时返回当前 phase）
    pub async fn wait_until_done(&self, timeout: Duration) -> ProgressPhase {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let phase = self.phase();
            if phase != ProgressPhase::Running {
                return phase;
            }
            if tokio::time::Instant::now() >= deadline {
                return phase;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    // ------------------------------------------------------------------
    // 过滤器 / 显示 / 平铺 / 对齐
    // ------------------------------------------------------------------

    /// 更新名称/其他过滤器（FR-DIR-031/032）：触发重扫（旧行全部移除）
    pub async fn update_filters(
        &self,
        name_filter: Option<NameFilterSpec>,
        other_filter: Option<OtherFilterSpec>,
    ) -> Result<(), DirScanError> {
        // 过滤器未变则不重扫：重扫会重建 arena 并移除全部旧行（含已展开子树），
        // 而 UI 的显示类切换（平铺/抑制/显示过滤）每次都附带当前 nameFilter，
        // 无条件重扫会把用户展开的目录静默折叠、平铺视图丢光文件。
        let changed = {
            let mut opts = self.opts.lock().expect("选项锁");
            let mut changed = false;
            if let Some(nf) = name_filter {
                // 全空 spec 与「无过滤器」语义等价，归一为 None 以便判等
                let nf = if nf == NameFilterSpec::default() {
                    None
                } else {
                    Some(nf)
                };
                if nf != opts.name_filter {
                    opts.name_filter = nf;
                    changed = true;
                }
            }
            if let Some(of) = other_filter {
                if opts.other_filter.as_ref() != Some(&of) {
                    opts.other_filter = Some(of);
                    changed = true;
                }
            }
            changed
        };
        if !changed {
            return Ok(());
        }
        self.rescan().await
    }

    /// 文件系统已被外部改动（dir/execute 落盘）后的强制重扫：与过滤器是否变化无关
    pub async fn refresh(&self) -> Result<(), DirScanError> {
        self.rescan().await
    }

    /// 更新显示过滤器 / 抑制 / 平铺（只影响显示，不重扫：FR-DIR-033/035/021）
    pub fn set_display(
        &self,
        display_filter: Option<DisplayFilterSpec>,
        suppress: Option<bool>,
        flat: Option<bool>,
    ) {
        {
            let mut opts = self.opts.lock().expect("选项锁");
            if let Some(df) = display_filter {
                opts.display_filter = df;
            }
            if let Some(s) = suppress {
                opts.suppress = s;
            }
            if let Some(f) = flat {
                opts.flat = f;
            }
        }
        let mut st = self.state.lock().expect("模型锁");
        if flat.is_some() {
            st.flat_cache.clear();
            st.flat_ids.clear();
        }
        // 显示状态影响所有行的 hidden/suppressed 标记：全部重发
        for id in 1..st.arena.len() as NodeId {
            st.dirty.insert(id);
        }
        st.flat_dirty = true;
    }

    /// 重扫：代际 +1（后台丢弃在途项），arena 重建，旧行全部移除
    async fn rescan(&self) -> Result<(), DirScanError> {
        let (visible_depth, opts_new) = {
            let mut opts = self.opts.lock().expect("选项锁");
            let pairs = self.manual_pairs();
            opts.manual_pairs = pairs;
            (opts.visible_depth, opts.clone())
        };
        // 根 stat（锁外：tokio::fs 走 spawn_blocking，持 std 锁跨 await 会
        // 卡死并发 worker 的阻塞 lock —— 并发纪律红线）
        let ls = self.vfs.stat(&self.roots.0).await?;
        let rs = self.vfs.stat(&self.roots.1).await?;
        // 代际推进 + 重建状态
        {
            let mut st = self.state.lock().expect("模型锁");
            st.gen += 1;
            st.removals = st
                .arena
                .iter()
                .skip(1)
                .map(|n| n.rel_path.clone())
                .collect();
            st.arena = vec![DirNode {
                rel_path: String::new(),
                name: String::new(),
                kind: EntryKind::Dir,
                left: Some(proto_side(&ls, &opts_new.criteria)),
                right: Some(proto_side(&rs, &opts_new.criteria)),
                right_rel: None,
                status: DirEntryStatus::DirSame,
                parent: None,
                children: Vec::new(),
                expanded: false,
                aligned_with: None,
                absorbed_by: None,
                scan_failed: false,
            }];
            st.index = HashMap::from([(String::new(), 0)]);
            st.dirty = BTreeSet::from([0]);
            st.fg.clear();
            st.bg.clear();
            st.in_flight.clear();
            st.pending = 0;
            // 根节点不计入可见行统计
            st.stats = DirStats::default();
            st.errors.clear();
            st.flat_cache.clear();
            st.flat_ids.clear();
            st.flat_dirty = true;
            self.scanned.store(0, Ordering::Relaxed);
            self.est_extra.store(0, Ordering::Relaxed);
            self.avg_fanout.store(0, Ordering::Relaxed);
            self.phase.store(PHASE_RUNNING, Ordering::SeqCst);
        }
        // 可视层同步重扫（代际已变，旧 worker 的结果会被丢弃）
        self.expand_sync_raw(0, 0, visible_depth).await;
        // 重新施加手动对齐（配对关系随重扫重建）
        self.apply_pending_pairs().await;
        let done_now = opts_new
            .target_depth
            .is_some_and(|d| d <= visible_depth.max(1));
        if done_now {
            self.finish_locked();
        } else {
            self.enqueue_frontier_background();
        }
        let _ = self.rev.fetch_add(1, Ordering::SeqCst);
        self.notify.notify_waiters();
        Ok(())
    }

    /// rescan 专用：跳过 in_flight 幂等检查的同步展开（调用时 in_flight 必空）
    async fn expand_sync_raw(&self, dir_id: NodeId, level: u32, max_level: u32) {
        self.expand_sync(dir_id, level, max_level).await;
    }

    /// 手动对齐（FR-DIR-022）：两侧 rel 路径配对（父须并排），重判状态
    pub async fn align(&self, left: &str, right: &str) -> Result<u32, DirScanError> {
        let (lid, rid) = {
            let st = self.state.lock().expect("模型锁");
            (st.index.get(left).copied(), st.index.get(right).copied())
        };
        let (lid, rid) = match (lid, rid) {
            (Some(l), Some(r)) => (l, r),
            _ => {
                return Err(DirScanError::Vfs(ai_vfs::VfsError::NotFound {
                    path: format!("{left} | {right}"),
                }));
            }
        };
        // 幂等：同一对重复对齐不产生第二次改动
        if self.pair_state(lid, rid) == PairState::AlreadyPaired {
            return Ok(0);
        }
        // 合并（持锁：纯数据变更；IO 重判在锁外）
        let Some((survivor, absorbed)) = self.merge_pair(lid, rid)? else {
            return Ok(0);
        };
        // 记录配对（规范形式：左 rel -> 右 rel；重扫后据此复现）
        {
            let mut st = self.state.lock().expect("模型锁");
            let pair = (
                st.arena[survivor as usize].rel_path.clone(),
                st.arena[absorbed as usize].rel_path.clone(),
            );
            if !st.manual_pairs.contains(&pair) {
                st.manual_pairs.push(pair);
            }
        }
        let changed = self.rejudge_merged(survivor).await;
        let _ = self.rev.fetch_add(1, Ordering::SeqCst);
        self.notify.notify_waiters();
        Ok(changed)
    }

    /// 配对状态（幂等/校验用）
    fn pair_state(&self, a: NodeId, b: NodeId) -> PairState {
        let st = self.state.lock().expect("模型锁");
        let na = &st.arena[a as usize];
        let nb = &st.arena[b as usize];
        if na.absorbed_by == Some(b) || nb.absorbed_by == Some(a) {
            PairState::AlreadyPaired
        } else if na.aligned_with.is_some() || nb.aligned_with.is_some() {
            PairState::PairedWithOther
        } else {
            PairState::Unpaired
        }
    }

    /// 合并一对节点为**一行**（FR-DIR-022 异名手动对齐）。
    ///
    /// 返回 Ok(Some((存活节点, 被吸收节点)))：存活节点承载左侧真实路径
    /// （`rel_path`）与右侧真实路径（`right_rel`），被吸收节点不再独立成行。
    /// Ok(None) = 已配对（幂等，调用方应无操作）。
    ///
    /// 两侧必须同父、都是文件、且各自是孤立项（只有一侧存在）——
    /// 否则会造出「半配对行」（丢一侧却按另一侧名字寻址）。
    fn merge_pair(
        &self,
        lid: NodeId,
        rid: NodeId,
    ) -> Result<Option<(NodeId, NodeId)>, DirScanError> {
        let mut st = self.state.lock().expect("模型锁");
        // 幂等/并发保护（持锁原子判定）：同一对只能合并一次
        if st.arena[lid as usize].absorbed_by == Some(rid)
            || st.arena[rid as usize].absorbed_by == Some(lid)
        {
            return Ok(None);
        }
        if st.arena[lid as usize].aligned_with.is_some()
            || st.arena[rid as usize].aligned_with.is_some()
        {
            return Err(DirScanError::Vfs(ai_vfs::VfsError::InvalidPath(
                "该项已参与其他对齐".into(),
            )));
        }
        // 父文件夹必须并排（FR-DIR-022）：同父且非根
        let lp = st.arena[lid as usize].parent;
        let rp = st.arena[rid as usize].parent;
        if lp.is_none() || lp != rp {
            return Err(DirScanError::Vfs(ai_vfs::VfsError::InvalidPath(
                "手动对齐要求父文件夹并排（同父）".into(),
            )));
        }
        if st.arena[lid as usize].kind != EntryKind::File
            || st.arena[rid as usize].kind != EntryKind::File
        {
            return Err(DirScanError::Vfs(ai_vfs::VfsError::InvalidPath(
                "P2 手动对齐仅支持文件项（目录保持树形对齐）".into(),
            )));
        }
        // 存活节点 = 提供左侧的那个；被吸收节点 = 提供右侧的那个
        let (survivor, absorbed) = if st.arena[lid as usize].left.is_some()
            && st.arena[rid as usize].right.is_some()
        {
            (lid, rid)
        } else if st.arena[rid as usize].left.is_some() && st.arena[lid as usize].right.is_some() {
            (rid, lid)
        } else {
            return Err(DirScanError::Vfs(ai_vfs::VfsError::InvalidPath(
                "手动对齐要求两侧分别为左/右孤立项".into(),
            )));
        };
        if survivor == absorbed {
            return Err(DirScanError::Vfs(ai_vfs::VfsError::InvalidPath(
                "手动对齐不能自配对".into(),
            )));
        }
        // 两侧必须是孤立项：否则会丢掉一侧元数据（半配对行）
        if st.arena[survivor as usize].right.is_some() || st.arena[absorbed as usize].left.is_some()
        {
            return Err(DirScanError::Vfs(ai_vfs::VfsError::InvalidPath(
                "手动对齐仅支持两侧孤立项（未配对项）".into(),
            )));
        }
        // 合并：存活节点吸收右侧元数据与右侧真实路径
        let absorbed_rel = st.arena[absorbed as usize].rel_path.clone();
        let absorbed_status = st.arena[absorbed as usize].status;
        st.arena[survivor as usize].right = st.arena[absorbed as usize].right.clone();
        st.arena[survivor as usize].right_rel = Some(absorbed_rel.clone());
        st.arena[survivor as usize].aligned_with = Some(absorbed);
        st.arena[absorbed as usize].aligned_with = Some(survivor);
        st.arena[absorbed as usize].absorbed_by = Some(survivor);
        // 统计：被吸收节点不再独立计数（避免孤立项重复计入）
        stats_remove(&mut st.stats, absorbed_status);
        st.stats.total = st.stats.total.saturating_sub(1);
        // 行变更：存活行重发，被吸收行移除
        st.dirty.insert(survivor);
        st.dirty.insert(absorbed);
        st.removals.push(absorbed_rel);
        st.flat_dirty = true;
        Ok(Some((survivor, absorbed)))
    }

    /// 施加待处理的手动配对（FR-DIR-022）：两侧节点都扫描到后自动配对。
    ///
    /// `dir/open` 的预置 manualAlign 与运行期 `dir/align` 共用此路径：
    /// 节点尚未就绪的配对保留在 `manual_pairs` 中，等待后续扫描推进。
    async fn apply_pending_pairs(&self) -> u32 {
        let pairs = {
            let st = self.state.lock().expect("模型锁");
            st.manual_pairs.clone()
        };
        let mut changed = 0u32;
        for (l, r) in pairs {
            let (lid, rid) = {
                let st = self.state.lock().expect("模型锁");
                (st.index.get(&l).copied(), st.index.get(&r).copied())
            };
            let (Some(lid), Some(rid)) = (lid, rid) else {
                continue;
            };
            if let Ok(Some((survivor, _absorbed))) = self.merge_pair(lid, rid) {
                changed += self.rejudge_merged(survivor).await;
            }
        }
        if changed > 0 {
            let _ = self.rev.fetch_add(1, Ordering::SeqCst);
            self.notify.notify_waiters();
        }
        changed
    }

    /// 配对行的状态重判（IO 在锁外）：按左右**真实路径**比较两侧内容。
    async fn rejudge_merged(&self, survivor: NodeId) -> u32 {
        let opts = self.opts.lock().expect("选项锁").clone();
        let (lrel, rrel, ls, rs, lname, rname) = {
            let st = self.state.lock().expect("模型锁");
            let s = &st.arena[survivor as usize];
            let Some(absorbed_id) = s.aligned_with else {
                return 0;
            };
            let a = &st.arena[absorbed_id as usize];
            (
                s.rel_path.clone(),
                a.rel_path.clone(),
                s.left.clone(),
                a.right.clone(),
                s.name.clone(),
                a.name.clone(),
            )
        };
        let status = match (ls, rs) {
            (Some(l), Some(r)) => {
                let lstat = VfsStat::minimal(l.size, l.mtime_ms, VfsEntryKind::File);
                let rstat = VfsStat::minimal(r.size, r.mtime_ms, VfsEntryKind::File);
                self.file_status(
                    &opts,
                    &SidePaths {
                        left: self.roots.0.join(&lrel),
                        right: self.roots.1.join(&rrel),
                    },
                    &lstat,
                    &rstat,
                    &SideNames {
                        left: lname,
                        right: rname,
                    },
                )
                .await
            }
            (Some(_), None) => DirEntryStatus::LeftOnly,
            (None, Some(_)) => DirEntryStatus::RightOnly,
            (None, None) => DirEntryStatus::Unknown,
        };
        {
            let mut st = self.state.lock().expect("模型锁");
            self.set_status(&mut st, survivor, status);
        }
        self.aggregate_after(survivor);
        2
    }

    /// 解除对齐：涉及 path 的全部配对（恢复两个孤立项）
    ///
    /// `path` 可以是配对行的左侧真实路径（存活节点），也可以是右侧真实路径
    /// （被吸收节点）——两个入口必须完全对称（D0：此前右侧入口把角色认反，
    /// 结果被吸收行永久隐形且丢失右侧元数据）。
    pub async fn unalign(&self, path: &str) -> Result<u32, DirScanError> {
        let id = {
            let st = self.state.lock().expect("模型锁");
            st.index.get(path).copied()
        };
        let Some(id) = id else { return Ok(0) };
        // 找到配对双方：角色由 pair_roles 唯一确定（优先 absorbed_by）
        let roles = {
            let st = self.state.lock().expect("模型锁");
            pair_roles(&st, id)
        };
        let Some((survivor, absorbed)) = roles else {
            // 未参与配对：按孤立项重判（保持旧语义）
            let changed = self.rejudge_solo(id).await as u32;
            let _ = self.rev.fetch_add(1, Ordering::SeqCst);
            self.notify.notify_waiters();
            return Ok(changed);
        };
        {
            let mut st = self.state.lock().expect("模型锁");
            let survivor_rel = st.arena[survivor as usize].rel_path.clone();
            let absorbed_rel = st.arena[absorbed as usize].rel_path.clone();
            // 配对记录：两侧 rel 任一出现在左右位即移除（记录形式为
            // (左真实 rel, 右真实 rel)，但历史/预置载荷不保证顺序）
            st.manual_pairs.retain(|(l, r)| {
                l != &survivor_rel && r != &survivor_rel && l != &absorbed_rel && r != &absorbed_rel
            });
            // 存活节点恢复为左侧孤立项：保留左侧元数据，清除右侧引用
            let s = &mut st.arena[survivor as usize];
            s.right = None;
            s.right_rel = None;
            s.aligned_with = None;
            debug_assert!(s.absorbed_by.is_none(), "存活节点不应被吸收");
            // 被吸收节点恢复为右侧孤立项：保留右侧元数据，清除配对标记
            let a = &mut st.arena[absorbed as usize];
            let absorbed_status = a.status;
            a.absorbed_by = None;
            a.aligned_with = None;
            a.right_rel = None;
            // 统计：被吸收节点重新计入（merge_pair 时移出过）
            stats_add(&mut st.stats, absorbed_status);
            st.stats.total += 1;
            // 被吸收行此前在待发 removals 中（merge_pair 推送）：恢复后必须撤销，
            // 否则同一批 delta 既 upsert 又 remove，UI 会删掉刚恢复的行。
            st.removals
                .retain(|r| r != &absorbed_rel && r != &survivor_rel);
            // 两行都必须重发：存活行状态变了，被吸收行重新出现
            st.dirty.insert(survivor);
            st.dirty.insert(absorbed);
            st.flat_dirty = true;
        }
        let mut changed = self.rejudge_solo(survivor).await as u32;
        changed += self.rejudge_solo(absorbed).await as u32;
        let _ = self.rev.fetch_add(1, Ordering::SeqCst);
        self.notify.notify_waiters();
        Ok(changed)
    }

    /// 手动内容比较（R3-16，FR-DIR-012）：对指定行（空 = 全部已配对文件行）
    /// 按方法判等，回写状态并上推祖先聚合。返回每行的四态结果。
    ///
    /// **目录行会递归展开**（BC 语义：选中文件夹 → 「比较内容」→ 比较该文件夹
    /// 下的所有文件，而不是什么都不做）；孤立项跳过（内容比较只适用于两侧都
    /// 存在的文件）。
    pub async fn compare_content(
        &self,
        ids: &[String],
        method: ContentCompareMethod,
    ) -> Result<Vec<(String, ContentCompareResult, DirEntryStatus)>, DirScanError> {
        let opts = self.opts.lock().expect("选项锁").clone();
        let targets: Vec<NodeId> = {
            let st = self.state.lock().expect("模型锁");
            if ids.is_empty() {
                (1..st.arena.len() as NodeId)
                    .filter(|&i| {
                        let n = &st.arena[i as usize];
                        n.kind == EntryKind::File && n.left.is_some() && n.right.is_some()
                    })
                    .collect()
            } else {
                // 选中目录 → 递归取其下所有「两侧都存在」的文件（BC）
                let mut stack: Vec<NodeId> = ids
                    .iter()
                    .filter_map(|id| st.index.get(id).copied())
                    .collect();
                let mut files: Vec<NodeId> = Vec::new();
                while let Some(id) = stack.pop() {
                    let n = &st.arena[id as usize];
                    match n.kind {
                        EntryKind::File => {
                            if n.left.is_some() && n.right.is_some() {
                                files.push(id);
                            }
                        }
                        EntryKind::Dir => stack.extend(n.children.iter().copied()),
                        // 符号链接不参与内容比较（两侧都在也不是可比文件）
                        EntryKind::Symlink => {}
                    }
                }
                // arena 序 = BFS 序（父先于子、同层名字典序）→ 稳定可预期。
                // 同时选中目录和它的子目录（或目录与其下的文件）时，同一个文件会从
                // 多个入口进栈：排序后去重，否则同一文件被比较两遍、结果里出现两条。
                files.sort_unstable();
                files.dedup();
                files
            }
        };
        let mut out = Vec::with_capacity(targets.len());
        for id in targets {
            let (rel, rrel, ls, rs) = {
                let st = self.state.lock().expect("模型锁");
                let n = &st.arena[id as usize];
                if n.kind != EntryKind::File || n.left.is_none() || n.right.is_none() {
                    continue;
                }
                (
                    n.rel_path.clone(),
                    n.right_rel_path().to_string(),
                    n.left.clone().unwrap(),
                    n.right.clone().unwrap(),
                )
            };
            let lp = self.roots.0.join(&rel);
            let rp = self.roots.1.join(&rrel);
            let result = crate::verdict::content_compare_result(
                self.vfs.as_ref(),
                &lp,
                &rp,
                crate::compare::FileStatSummary::new(ls.size, ls.mtime_ms),
                crate::compare::FileStatSummary::new(rs.size, rs.mtime_ms),
                method,
                &opts.importance,
                opts.cache.as_deref(),
            )
            .await
            .map_err(DirScanError::Content)?;
            let status = crate::verdict::result_to_status(result);
            {
                let mut st = self.state.lock().expect("模型锁");
                self.set_status(&mut st, id, status);
            }
            self.aggregate_after(id);
            out.push((rel, result, status));
        }
        let _ = self.rev.fetch_add(1, Ordering::SeqCst);
        self.notify.notify_waiters();
        Ok(out)
    }

    /// 单节点重判（解除对齐后另一侧已重判时）
    async fn rejudge_solo(&self, id: NodeId) -> bool {
        let (left, right) = {
            let st = self.state.lock().expect("模型锁");
            (
                st.arena[id as usize].left.clone(),
                st.arena[id as usize].right.clone(),
            )
        };
        let status = match (left, right) {
            (Some(_), Some(_)) => DirEntryStatus::Same,
            (Some(_), None) => DirEntryStatus::LeftOnly,
            (None, Some(_)) => DirEntryStatus::RightOnly,
            (None, None) => DirEntryStatus::Unknown,
        };
        {
            let mut st = self.state.lock().expect("模型锁");
            self.set_status(&mut st, id, status);
        }
        self.aggregate_after(id);
        true
    }

    /// 节点状态变化后聚合其祖先链
    fn aggregate_after(&self, id: NodeId) {
        let mut st = self.state.lock().expect("模型锁");
        self.aggregate_after_locked(&mut st, id);
    }

    /// 同 [`aggregate_after`]，但调用方已持锁（扫描失败分支在锁内直接上推）
    fn aggregate_after_locked(&self, st: &mut ModelState, id: NodeId) {
        let mut cur = st.arena[id as usize].parent;
        while let Some(pid) = cur {
            let node = &st.arena[pid as usize];
            if node.is_paired_dir() && node.expanded {
                let new_status = aggregate_children(node, &st.arena);
                self.set_status(st, pid, new_status);
            }
            cur = st.arena[pid as usize].parent;
        }
    }

    // ------------------------------------------------------------------
    // 快照（operate 计划数据源）
    // ------------------------------------------------------------------

    /// 当前全部可见行（含 hidden/suppressed 标记；operate 计划数据源）。
    /// 平铺模式下返回平铺全量行。
    pub async fn rows_snapshot(&self) -> Vec<DirRow> {
        let opts = self.opts.lock().expect("选项锁").clone();
        if !opts.flat {
            let st = self.state.lock().expect("模型锁");
            let name_filter = NameFilter::from_spec(
                opts.name_filter
                    .as_ref()
                    .unwrap_or(&NameFilterSpec::default()),
            );
            let mut rows = Vec::with_capacity(st.arena.len());
            for (idx, node) in st.arena.iter().enumerate().skip(1) {
                let id = idx as NodeId;
                // 被配对吸收的节点不再独立成行（内容已并入配对行）
                if node.is_absorbed() {
                    continue;
                }
                rows.push(project_tree_row(node, id, &st.arena, &opts, &name_filter));
            }
            return rows;
        }
        // 平铺：触发一次全量重算并回收全部行
        {
            let mut st = self.state.lock().expect("模型锁");
            st.flat_cache.clear();
            st.flat_ids.clear();
            st.flat_dirty = true;
        }
        match self.take_delta().await {
            Some(d) => d.upserts,
            None => Vec::new(),
        }
    }

    /// 统计快照（handler 应答用）
    pub fn stats_snapshot(&self) -> DirStats {
        self.state.lock().expect("模型锁").stats
    }

    /// 当前 rev 快照
    pub fn rev_snapshot(&self) -> u64 {
        self.rev.load(Ordering::SeqCst)
    }

    /// 会话选项快照（判据等；供 sync 计划器使用）
    pub fn options(&self) -> DirSessionOptions {
        self.opts.lock().expect("选项锁").clone()
    }

    /// 扫描错误（目录不可读等；rel -> 消息）
    pub fn scan_errors(&self) -> Vec<(String, String)> {
        self.state.lock().expect("模型锁").errors.clone()
    }

    /// 取消（全链路：后台 worker / expand / 内容比较在 await 点间检查）
    pub fn cancel(&self) {
        self.cancel.cancel();
        self.notify.notify_waiters();
    }

    pub fn cancel_token(&self) -> crate::CancelFlag {
        self.cancel.clone()
    }

    /// 订阅通知（引擎 pump 等待增量）
    pub async fn notified(&self) {
        self.notify.notified().await;
    }

    fn target_depth(&self) -> Option<u32> {
        self.opts.lock().expect("选项锁").target_depth
    }
}

/// 配对角色（FR-DIR-022 手动对齐的**唯一角色事实源**）。
///
/// 不变式：[`DirNode::aligned_with`] 是对称标记（两侧互相指向），
/// 只有 [`DirNode::absorbed_by`] 能区分「谁吸收了谁」：
/// - 被吸收节点：`absorbed_by = Some(存活节点)`；
/// - 存活节点：`absorbed_by = None`，`aligned_with = Some(被吸收节点)`。
///
/// 因此**必须先判 `absorbed_by`**：若先判 `aligned_with`，从被吸收节点
/// （异名配对时的右侧真实路径）进入会把存活/被吸收认反，进而清错元数据、
/// 让被吸收行永久隐形（D0 缺陷根因）。
///
/// 返回 `None` = 该节点未参与配对（或配对关系不完整，按未配对处理，
/// 避免用半配对状态做破坏性修改）。
fn pair_roles(st: &ModelState, id: NodeId) -> Option<(NodeId, NodeId)> {
    let node = st.arena.get(id as usize)?;
    if let Some(survivor) = node.absorbed_by {
        // 本节点是被吸收节点：角色由 absorbed_by 唯一确定
        return Some((survivor, id));
    }
    let absorbed = node.aligned_with?;
    let absorber = st.arena.get(absorbed as usize)?;
    // 防御：对方必须反向记为 absorbed_by（否则是半配对，不做解合并）
    if absorber.absorbed_by == Some(id) {
        Some((id, absorbed))
    } else {
        None
    }
}

/// 树形行投影（arena 节点 -> 协议 DirRow）。
///
/// 唯一行表示：配对存活节点承载左右两侧元数据与**各自真实路径**
/// （FR-DIR-022 异名配对时 `left_path != right_path`）；被吸收节点不成行。
fn project_tree_row(
    node: &DirNode,
    node_id: NodeId,
    arena: &[DirNode],
    opts: &DirSessionOptions,
    name_filter: &NameFilter,
) -> DirRow {
    let segments: Vec<&str> = node.rel_path.split('/').filter(|s| !s.is_empty()).collect();
    let mut display_hidden = !display_visible(
        node.status,
        node.left.clone(),
        node.right.clone(),
        &opts.display_filter,
    );
    if node.kind == EntryKind::Dir && name_filter.has_includes() {
        // FR-DIR-034 默认语义：仅当目录包含可见文件（自身命中 include 或
        // 后代存在被包含项）时出现
        let visible = name_filter.dir_visible(&segments)
            || dir_has_included_descendant(arena, node_id, name_filter);
        if !visible {
            display_hidden = true;
        }
    }
    DirRow {
        id: node.rel_path.clone(),
        name: node.name.clone(),
        kind: node.kind,
        left: node.left.clone(),
        right: node.right.clone(),
        status: node.status,
        has_children: node.kind == EntryKind::Dir,
        hidden: display_hidden && !opts.suppress,
        suppressed: display_hidden && opts.suppress,
        left_path: node.left.as_ref().map(|_| node.rel_path.clone()),
        right_path: node
            .right
            .as_ref()
            .map(|_| node.right_rel_path().to_string()),
    }
}

/// 目录子树中是否存在被名称过滤器包含的文件（FR-DIR-034 默认可见性判定）
fn dir_has_included_descendant(arena: &[DirNode], dir_id: NodeId, filter: &NameFilter) -> bool {
    let node = &arena[dir_id as usize];
    for &c in &node.children {
        let child = &arena[c as usize];
        let segments: Vec<&str> = child
            .rel_path
            .split('/')
            .filter(|s| !s.is_empty())
            .collect();
        match child.kind {
            EntryKind::File => {
                if filter.file_allowed(&segments) {
                    return true;
                }
            }
            EntryKind::Dir => {
                if filter.dir_visible(&segments) || dir_has_included_descendant(arena, c, filter) {
                    return true;
                }
            }
            EntryKind::Symlink => {}
        }
    }
    false
}

/// worker 存活计数 RAII（退出时递减）
struct WorkerGuard(Arc<DirModel>);

impl Drop for WorkerGuard {
    fn drop(&mut self) {
        self.0.live_workers.fetch_sub(1, Ordering::SeqCst);
        self.0.notify.notify_waiters();
    }
}

/// 判定上下文（参数打包：避免超长签名）
struct DecideCtx<'a> {
    opts: &'a DirSessionOptions,
    name_filter: &'a NameFilter,
}

/// 两侧 VFS 路径对（file_status 判定参数打包）
struct SidePaths {
    left: VfsPath,
    right: VfsPath,
}

/// 两侧文件名对
struct SideNames {
    left: String,
    right: String,
}

/// 提交前的中间判定结果
struct DecidedChild {
    name: String,
    rel: String,
    right_rel: Option<String>,
    error: Option<String>,
    target_kind: VfsEntryKind,
    left: Option<SideInfo>,
    right: Option<SideInfo>,
    status: DirEntryStatus,
}

/// 协议 SideInfo（按判据门控扩展字段——旧载荷字节级兼容）
pub(crate) fn proto_side(stat: &VfsStat, criteria: &CompareCriteria) -> SideInfo {
    let mut si = SideInfo::base(stat.size, stat.mtime_ms);
    if criteria.compare_attributes {
        si.attribute = Some(dos_attr::to_letters(stat.dos_attrs));
    }
    if criteria.unix_meta {
        si.unix_mode = stat.unix_mode;
        si.uid = stat.uid;
        si.gid = stat.gid;
    }
    si
}

/// 显示过滤器可见性（FR-DIR-033：状态 -> 类别；QuickDiff 按 mtime 分左右较新）
pub fn display_visible(
    status: DirEntryStatus,
    left: Option<SideInfo>,
    right: Option<SideInfo>,
    df: &DisplayFilterSpec,
) -> bool {
    match status {
        DirEntryStatus::Same | DirEntryStatus::DirSame => df.show_same,
        DirEntryStatus::ContentDiff | DirEntryStatus::Similar => df.show_content_diff,
        DirEntryStatus::DirDiff => df.show_dir_diff,
        DirEntryStatus::QuickDiff => {
            let l = left.map(|s| s.mtime_ms).unwrap_or(0);
            let r = right.map(|s| s.mtime_ms).unwrap_or(0);
            if l >= r {
                df.show_left_newer
            } else {
                df.show_right_newer
            }
        }
        DirEntryStatus::LeftOnly => df.show_left_only,
        DirEntryStatus::RightOnly => df.show_right_only,
        DirEntryStatus::Unknown => true,
    }
}

pub(crate) fn stats_after_row(row: &DirRow, mut stats: DirStats) -> DirStats {
    stats_add(&mut stats, row.status);
    stats.total += 1;
    stats
}

pub(crate) fn stats_add(stats: &mut DirStats, status: DirEntryStatus) {
    match status {
        DirEntryStatus::Same => stats.same += 1,
        DirEntryStatus::QuickDiff => stats.quick_diff += 1,
        DirEntryStatus::ContentDiff => stats.content_diff += 1,
        DirEntryStatus::Similar => stats.similar += 1,
        DirEntryStatus::LeftOnly => stats.left_only += 1,
        DirEntryStatus::RightOnly => stats.right_only += 1,
        DirEntryStatus::DirSame => stats.dir_same += 1,
        DirEntryStatus::DirDiff => stats.dir_diff += 1,
        DirEntryStatus::Unknown => {}
    }
}

pub(crate) fn stats_remove(stats: &mut DirStats, status: DirEntryStatus) {
    match status {
        DirEntryStatus::Same => stats.same = stats.same.saturating_sub(1),
        DirEntryStatus::QuickDiff => stats.quick_diff = stats.quick_diff.saturating_sub(1),
        DirEntryStatus::ContentDiff => stats.content_diff = stats.content_diff.saturating_sub(1),
        DirEntryStatus::Similar => stats.similar = stats.similar.saturating_sub(1),
        DirEntryStatus::LeftOnly => stats.left_only = stats.left_only.saturating_sub(1),
        DirEntryStatus::RightOnly => stats.right_only = stats.right_only.saturating_sub(1),
        DirEntryStatus::DirSame => stats.dir_same = stats.dir_same.saturating_sub(1),
        DirEntryStatus::DirDiff => stats.dir_diff = stats.dir_diff.saturating_sub(1),
        DirEntryStatus::Unknown => {}
    }
}

#[cfg(test)]
mod tests;
