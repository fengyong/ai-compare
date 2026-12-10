# 会话生命周期与后台扫描（DirModel / DirSessionOptions）

<cite>
**本文档引用的文件**
- [session.rs](file://engine/ai-dir/src/session.rs)
- [tests.rs](file://engine/ai-dir/src/session/tests.rs)
- [03-架构设计文档.md](file://docs/03-架构设计文档.md)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖分析](#依赖分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录：调用示例与验收用例](#附录调用示例与验收用例)

## 引言

`DirModel` 是 `ai-engine` 进程内目录对比会话的核心运行时：它持有 arena、队列、脏集、统计、平铺缓存以及工作项的并发控制，对外暴露 open、start_background、take_delta、expand、align/unalign、update_filters/refresh、set_display、rows_snapshot、stats_snapshot 等操作。会话语义在模块顶层注释中被概括为四阶段：同步可视层产出首个 delta（FR-DIR-043 后台扫描语义）、启动 worker 池继续全量扫描、pump 轮询取增量（rev 单调递增）、会话存续期间可动态施加 dir/expand、dir/filter（重扫）、dir/align（手动对齐）和平铺模式（FR-DIR-021）。

本文件面向两类读者：一是需要理解"为什么首次可见行里只有顶层"的前端/协议实现者，二是负责扩展扫描流程或新增过滤策略的后端维护者。

[本节不直接分析具体源码文件]

## 项目结构

会话模型位于引擎子 crate 的 `ai-dir` 中，采用"单文件 + 测试隔离"的组织方式：主逻辑集中在一个 2300 余行的 `session.rs` 文件，按公开方法分组（打开 → 后台 worker → delta/进度 → expand → refresh → 过滤器/显示/平铺/对齐 → 快照），单元测试放在同目录的 `session/tests.rs`。与本文相关的协作方包括：

- `crate::NodeId`、`DirNode`、`aggregate_children`、`DirScanError`：arena 节点结构与聚合算法；
- `crate::verdict::content_verdict_stats`、`crate::verdict::verdict_to_status`、`crate::compare::FileStatSummary`：内容比较与状态映射；
- `crate::QuickTest`、`crate::join_rel`、`crate::map_root_err`：快速判定、路径拼接与错误归一化；
- `ai_protocol::*`：`DirRow`、`DirEntryStatus`、`DirStats`、`ScanProgress`、`DisplayFilterSpec`、`NameFilterSpec`、`OtherFilterSpec`、`CompareCriteria`、`ContentCompareMode`、`ProgressPhase` 等协议类型；
- `ai_vfs::{VfsProvider, VfsDirEntry, VfsPath, VfsStat}`：统一 IO 抽象，`list_dir`/`stat` 均在锁外调用；
- UI/协议层通过 JSON-RPC 暴露 `dir/open`、`dir/delta`、`dir/expand`、`dir/filter`、`dir/align`、`dir/unalign`、`dir/execute` 等请求，由 `ai-engine` 路由到对应 `DirModel` 方法。

```mermaid
graph TB
    subgraph "ai-engine 进程"
        ENGINE["调度器<br/>handlers / pump"]
        MODEL["DirModel<br/>arena/队列/脏集/进度"]
        OPTS["DirSessionOptions<br/>会话选项"]
        ALIGNS["NameAligner<br/>ByNameAligner"]
        CACHE["HashCache"]
    end
    subgraph "VFS 抽象"
        VFS["VfsProvider<br/>local / ftp / route"]
    end
    PROTO["ai_protocol 类型"]
    CORE["ai_core 重要性/内容判定"]
    QUIC["QuickTest<br/>快速判定"]
    AGG["aggregate_children<br/>逐目录聚合上推"]

    ENGINE --> MODEL
    MODEL --> OPTS
    MODEL --> VFS
    MODEL --> ALIGNS
    MODEL --> CACHE
    MODEL --> PROTO
    MODEL --> CORE
    MODEL --> QUIC
    MODEL --> AGG
```

**图表来源**
- [session.rs:1-120](file://engine/ai-dir/src/session.rs#L1-L120)
- [session.rs:200-330](file://engine/ai-dir/src/session.rs#L200-L330)
- [session.rs:1400-1450](file://engine/ai-dir/src/session.rs#L1400-L1450)

**章节来源**
- [session.rs:1-120](file://engine/ai-dir/src/session.rs#L1-L120)
- [session.rs:200-330](file://engine/ai-dir/src/session.rs#L200-L330)
- [03-架构设计文档.md:1-80](file://docs/03-架构设计文档.md#L1-L80)

## 核心组件

### DirSessionOptions 字段语义

`DirSessionOptions` 是创建会话时一次性传入的配置对象。所有字段均为不可变视角的"会话事实"：除 `visible_depth` 仅用于 open 的初始展开、`target_depth` 会被 `expand_for_execute` 临时改写外，其余字段在整个会话生命周期内保持不变。

| 字段 | 类型 | 默认值 | 语义与边界 |
| --- | --- | --- | --- |
| `target_depth` | `Option<u32>` | `None` | 后台扫描目标深度；`None` 表示全量扫描。当 `Some(d)` 且 `d <= visible_depth.max(1)` 时，open 完成即算完成，不会入队后台 frontier，也不会启动 worker 池。 |
| `visible_depth` | `u32` | `1` | open 时同步展开的层级数，决定首次 delta 可见范围；"可视优先"含义是 UI 立即拿到根和顶层条目，即使后面还有大量深层目录未扫描。 |
| `criteria` | `CompareCriteria` | — | mtime 容差、内容比较模式（Never/Auto/Always）、是否区分大小写、内容比较方法等，影响快速判定与内容复核。 |
| `importance` | `ai_core::ImportanceOptions` | default | 基于规则的重要性预处理（FR-DIR-011 rulesBased），仅在内容判定中生效。 |
| `aligner` | `Arc<dyn NameAligner>` | — | 名称对齐器（如 `ByNameAligner`），决定两侧文件名如何配对；同时提供 `mode_name()` 供 Debug 输出。 |
| `name_filter` | `Option<NameFilterSpec>` | `None` | 名称过滤规格；解析为 `NameFilter`，支持文件级 `file_allowed` 与目录级 `dir_pruned` 剪枝。 |
| `other_filter` | `Option<OtherFilterSpec>` | `None` | 其他过滤（如扩展名/隐藏属性），失败不会把单项判为 false。 |
| `display_filter` | `DisplayFilterSpec` | default | 显示过滤：same/diff/leftOnly/rightOnly 是否可见，仅作用于 `hidden`/`suppressed` 标记，不影响 status。 |
| `suppress` | `bool` | `false` | 抑制模式：被隐藏的项改为 suppressed=true，从而仍可通过 display_filter.show_hidden=false 配合显式展示。 |
| `flat` | `bool` | `false` | 平铺视图开关（FR-DIR-021）；为真时 `take_delta` 走 `Plan::Flat`，按 name 跨路径分组并消歧 id。 |
| `manual_pairs` | `Vec<(String, String)>` | empty | 手动对齐的左侧/右侧真实 rel 对；既可由调用方预先提供，也可运行期 `dir/align` 追加，还会随 re-scan 保留。 |
| `cache` | `Option<Arc<HashCache>>` | `None` | stat/hash 持久缓存，传给内容比较以跳过相同文件的重复读取。 |
| `workers` | `usize` | `0` | 后台 worker 数量；`0` 表示使用 `default_workers()`，由 `min(32, cpus*4)` 计算。 |

`DirSessionOptions::new(criteria, aligner)` 构造器统一设置了 `None`/`1`/default/false/etc.，因此调用方只需关心自身差异。Debug 实现把 expensive 的 aligner 降级为 mode name，避免打印整个 trait object。

**章节来源**
- [session.rs:36-120](file://engine/ai-dir/src/session.rs#L36-L120)

### ModelState：互斥保护的运行时状态

`ModelState` 是 `Mutex` 保护的核心数据面，只包含纯内存数据结构，不允许任何阻塞式 IO 操作进入其临界区：

| 字段 | 类型 | 用途 |
| --- | --- | --- |
| `arena` | `Vec<DirNode>` | 全量节点池，index=id；id=0 为根，不参与可见行统计。 |
| `index` | `HashMap<String, NodeId>` | rel_path → node_id，用于 by-path 查找（expand、align、unalign、expand_for_execute）。 |
| `dirty` | `BTreeSet<NodeId>` | 需要作为 upsert 发出的节点集合。 |
| `removals` | `Vec<String>` | 待移除的 rel_path 列表（tree 视图下由取数时 `std::mem::take` 清空；flat 视图由 `flat_ids` 差分推导）。 |
| `fg` | `VecDeque<WorkItem>` | 前台优先队列，`Prio::Foreground`。 |
| `bg` | `VecDeque<WorkItem>` | 后台全量队列，`Prio::Background`。 |
| `pending` | `usize` | 已进入队列但尚未完成的条目计数，`worker_loop` 无更多项时据此判断退出。 |
| `in_flight` | `BTreeSet<NodeId>` | 已出队处理中的目录 id；与 `expanded` 共同构成幂等守卫。 |
| `manual_pairs` | `Vec<(String, String)>` | 会话级手动对齐事实，re-scan 时回填 `opts.manual_pairs`。 |
| `stats` | `DirStats` | 实时累计 stats（total/same/content_diff/left_only/right_only/…）。 |
| `errors` | `Vec<(String, String)>` | (rel, message) 形式的扫描错误，随 delta 回传而非抛错中断。 |
| `flat_cache` | `BTreeMap<String, DirRow>` | 平铺视图的行缓存，用于差分输出。 |
| `flat_ids` | `BTreeSet<String>` | 上一版平铺 id 集合，用于生成 stale removals。 |
| `flat_dirty` | `bool` | flat 视图需要重算的标记。 |
| `gen` | `u64` | 重扫代际；与每个 WorkItem 持有的 gen 比对，代际不符则丢弃。 |

**章节来源**
- [session.rs:130-200](file://engine/ai-dir/src/session.rs#L130-L200)

## 架构总览

会话的生命周期围绕四个阶段组织，形成一条从"根 stat → 首个 delta → 后台渐进扫描 → 可选终态"的控制流。

```mermaid
sequenceDiagram
    participant Caller as "调用方 / ai-engine 处理函数"
    participant Model as "DirModel"
    participant State as "Mutex&lt;ModelState&gt;"
    participant VFS as "VfsProvider"
    participant Worker as "tokio worker 池"

    Caller->>Model: open(vfs, left, right, opts, cancel)
    Model->>VFS: stat(left/right)
    VFS-->>Model: DirEntry info
    Model->>State: 初始化 arena/index/dirty/gen=0
    Model->>Model: expand_sync(0, 0, visible_depth)
    alt 取消
        Model->>State: phase = Cancelled
    else target_depth 已被可视层覆盖
        Model->>State: finish_locked()
    else 仍有深层目录
        Model->>State: enqueue_frontier_background()
    end
    Model->>State: rev += 1
    Model-->>Caller: (model, first_delta)

    Caller->>Model: start_background()
    Model->>Worker: spawn worker_loop × workers
    loop 每个 worker
        Worker->>State: pop_item(fg 优先 > bg)
        alt 取消 或 gen 失效 或 expanded/in_flight
            Worker->>State: pending--, continue
        else 新项
            Worker->>VFS: list_dir(lp), list_dir(rp)
            VFS-->>Worker: entries
            Worker->>Model: decide_pair + file_status
            Model->>Model: commit_children + aggregate
            Worker->>State: mark_expanded, pending--
            Worker->>Model: apply_pending_pairs()
        end
        alt pending == 0
            Worker->>State: finish_locked()
        else idle
            Worker->>Worker: sleep(2ms)
        end
    end

    Caller->>Model: take_delta()
    Model->>State: 收集 dirty/flat_cross_pairs
    Model->>Model: tree_rows / flat_rows
    Model-->>Caller: DirDeltaData{rev, upserts, removals, stats, progress}

    Caller->>Model: wait_until_done(timeout)
    loop 直到非 Running 或超时
        Model->>Model: phase()
        Model->>Worker: worker_loop 继续推进
    end
    Model-->>Caller: Completed 或 Cancelled
```

**图表来源**
- [session.rs:200-330](file://engine/ai-dir/src/session.rs#L200-L330)
- [session.rs:330-608](file://engine/ai-dir/src/session.rs#L330-L608)
- [session.rs:1400-1480](file://engine/ai-dir/src/session.rs#L1400-L1480)
- [session.rs:1554-1650](file://engine/ai-dir/src/session.rs#L1554-L1650)

关键约束有三点：第一，`DirModel` 本身是 `Arc` 引用，`open` 返回 `(Arc<DirModel>, DirDeltaData)`，`start_background` 也接收引用，因此同一会话可被多个 caller 共享。第二，`phase` 是一个 `AtomicU8` 三态机：`PHASE_RUNNING`(0)、`PHASE_COMPLETED`(1)、`PHASE_CANCELLED`(2)，任一转换都必须是幂等的——取消只能发生一次，`finish_locked` 只在 running 状态下置 completed，`worker_loop` 只在 running 状态下置 cancelled。第三，`notify` 是一个 `tokio::sync::Notify`，用于 `start_background` 幂等检测之外的协同唤醒（例如 `set_display` 全部重发后唤醒泵；实际 `set_display` 当前不通知，而 `take_delta`、`expand`、`apply_pending_pairs`、`process_item` 都会 `notify_waiters`）。

**章节来源**
- [session.rs:200-330](file://engine/ai-dir/src/session.rs#L200-L330)
- [session.rs:1400-1480](file://engine/ai-dir/src/session.rs#L1400-L1480)
- [session.rs:1554-1650](file://engine/ai-dir/src/session.rs#L1554-L1650)

## 详细组件分析

### open：同步可视层与首个 delta

`open` 的执行顺序如下：

1. `vfs.stat` 左侧与右侧，任一不是目录即返回 `DirScanError::Vfs(NotADirectory)`，错误经由 `map_root_err` 带上 side & path；
2. 构造根 `DirNode`（`kind = Dir`, `status = DirSame`, `parent = None`），并把 arena 索引建好 `{empty_str -> 0}`；
3. 构造 `DirModel`，`opts`、`state`、原子计数器与 `live_workers = 0`、`notify`；
4. 同步展开 `expand_sync(0, 0, visible_depth)`；
5. 若已取消则置 `PHASE_CANCELLED`；随后 `apply_pending_pairs()` 让尚未就绪的 manual pair 保持等待；
6. 判定 `done_now = target_depth.is_some_and(|d| d <= visible_depth.max(1))`：命中则 `finish_locked()` 做全局聚合，否则 `enqueue_frontier_background()` 把尚未展开的目录入后台队列；
7. `rev.fetch_add(1)` 然后 `take_delta().await` 产出首个 delta；若无可用状态则保底返回 `rev=1` 的空 delta 与当前 progress；
8. `notify.notify_waiters()`。

`visible_depth` 的语义正是 FR-DIR-043 的关键：即使 `target_depth = None`（全量），UI 也能在 `open` 返回瞬间滚读到底层目录之前看到根与顶层，后续再由后台逐步填充。

**章节来源**
- [session.rs:200-300](file://engine/ai-dir/src/session.rs#L200-L300)

### start_background：worker 池与幂等

`start_background(self: &Arc<Self>) -> Vec<JoinHandle<()>>` 是典型的幂等工厂：

- 若 `phase != PHASE_RUNNING`，返回空 `Vec`；
- 若 `live_workers > 0`，同样短路返回空 `Vec`；
- 从 `opts.workers` 取值，为 `0` 时退化为 `default_workers()`；
- 按个数 `spawn` 闭包 `m.worker_loop().await`；
- `self.live_workers.fetch_add(len, SeqCst)` 记录存活数。

`default_workers()` 先取 `available_parallelism()` 的 `n.get()`，缺省回退 `4`，再乘以 4 并用 `.clamp(1, 32)` 截断，得到 min(32, cpus*4) 的上限。注意这里**没有**使用 tokio `Semaphore` 对并发度做二次钳制——真正的限制来自 `pop_item` 的双端队列入队与 `work_item.pending` 计数，以及 `worker_loop` 在队列为空时退出的语义；`est_extra` 估算则用 `queued × avg_fanout` 给出总工作量近似。

```mermaid
flowchart TD
    Start(["start_background"]) --> CheckRunning{"phase == RUNNING ?"}
    CheckRunning -->|否| ReturnEmpty["返回空句柄列表"]
    CheckRunning -->|是| CheckWorkers{"live_workers > 0 ?"}
    CheckWorkers -->|是| ReturnEmpty
    CheckWorkers -->|否| GetCount{"opts.workers == 0 ?"}
    GetCount -->|是| Default["workers = default_workers()"]
    GetCount -->|否| UseOpts["workers = opts.workers"]
    Default --> Spawn["spawn n 个 worker_loop"]
    UseOpts --> Spawn
    Spawn --> Inc["live_workers += n"]
    Inc --> ReturnHandles["返回 JoinHandle 列表"]
```

**图表来源**
- [session.rs:260-330](file://engine/ai-dir/src/session.rs#L260-L330)
- [session.rs:36-42](file://engine/ai-dir/src/session.rs#L36-L42)

**章节来源**
- [session.rs:260-330](file://engine/ai-dir/src/session.rs#L260-L330)
- [session.rs:36-42](file://engine/ai-dir/src/session.rs#L36-L42)

### 并发纪律：互斥、IO 分离、代际与悬挂任务消灭

会话的并发契约可归纳为五条规则：

1. **`Mutex<ModelState>` 只保护内存结构**。任何 `vfs.list_dir`、`vfs.stat`、`file_status` 内容比较都在持锁之外执行。`rescan` 中尤其强调 `vfs.stat` 必须在释放 `opts` 锁之后调用，否则持有 `std::sync::Mutex` 跨 await 会与 `spawn_blocking` 产生的阻塞产生死锁风险。
2. **worker 在每个 await 点后检查取消与代际**。`worker_loop` 开头检查 `cancel.is_cancelled()` 并在仍在 running 时置 `CANCELLED` 后 return；`process_item` 在 list_dir 前后、`decide_pair` 循环内反复检查 `cancel`；`process_item` 末尾提交前再次校验 `st.gen != item.gen || st.arena[item.dir_id].expanded`。
3. **代际（generation）驱动失效**。`WorkItem` 携带 `gen`，`rescan` 把 `st.gen += 1` 并重建 arena/index/fg/bg/in_flight/pending/stats/errors/flat_*；旧 worker 持着的旧 gen 会在下次持锁检查时被拒绝，从而自动清理悬挂结果。
4. **入队前先登记 in_flight，出队时再判已展开/在途**。`expand` 预登记后把 work 压入 `fg`，由 worker 或 `process_item_sync` 走同一通道；`pop_item` 遇到 `st.gen != item.gen || st.arena[dir_id].expanded || st.in_flight.contains(&dir_id)` 一律 `pending--` 跳过。
5. **`WorkerGuard` + Drop 保证 worker 退出**。`worker_loop` 首句 `let _guard = WorkerGuard(Arc::clone(&self))`，`WorkerGuard` 的 `Drop` 会把 `live_workers` 减一，从而保证任意分支（取消、队空、正常结束）后 `live_workers` 都能回归零，这是 `start_background` 幂等与取消后无悬挂的前提。

`pop_item` 的实现值得单独关注：它在持锁循环内尝试 `fg.pop_front().or_else(|| bg.pop_front())`，找到后立即判定三项失效条件之一，满足则 `pending.saturating_sub(1)` 并 `continue` 取下一项；只有通过全部检查才 `insert(dir_id)` 并返回，确保 `pending` 在"真正开始工作"的那一刻递减。`mark_expanded` 则做 `expanded = true` 并 `in_flight.remove(&id)`。

```mermaid
flowchart TD
    Pop(["pop_item"]) --> TryFgBg{"fg.pop_front()<br/>或 bg.pop_front()"}
    TryFgBg -->|None| ReturnNone["返回 None"]
    TryFgBg -->|item| CheckGen{"gen 匹配？"}
    CheckGen -->|否| DecPending1["pending--"] --> TryFgBg
    CheckGen -->|是| CheckExp{"已展开？"}
    CheckExp -->|是| DecPending2["pending--"] --> TryFgBg
    CheckExp -->|否| CheckInFlight{"已在 in_flight？"}
    CheckInFlight -->|是| DecPending3["pending--"] --> TryFgBg
    CheckInFlight -->|否| Insert["in_flight.insert(dir_id)"] --> ReturnItem["返回 WorkItem"]
```

**图表来源**
- [session.rs:330-380](file://engine/ai-dir/src/session.rs#L330-L380)
- [session.rs:1660-1700](file://engine/ai-dir/src/session.rs#L1660-L1700)
- [session.rs:2235-2260](file://engine/ai-dir/src/session.rs#L2235-L2260)

**章节来源**
- [session.rs:330-380](file://engine/ai-dir/src/session.rs#L330-L380)
- [session.rs:1554-1650](file://engine/ai-dir/src/session.rs#L1554-L1650)
- [session.rs:2235-2260](file://engine/ai-dir/src/session.rs#L2235-L2260)

### process_item 与 scan 失败语义

`process_item(item)` 是异步 IO 入口，核心流程：

1. 取消检查；
2. 取 `target`（`target_depth.unwrap_or(u32::MAX)`），若 `item.level > target` 则直接 `mark_expanded`（因为不再需要展开）；
3. 解出 `opts`、构造 `NameFilter`；
4. 从 arena 取出 `rel`、`right_rel`、`gen`，再判断 `can_expand_dir` 与 `name_filter.dir_pruned(&segments)` —— 命中剪枝也直接 `mark_expanded`，避免"目录因排除而未展开导致父目录被误判为空/相同"；
5. 分情况调用 `vfs.list_dir`（左右任一侧缺失侧等价于空列表）；
6. 任一 `Err` 进入错误分支：**只在 `st.gen == item.gen` 时写入 errors 与 `scan_failed`**，否则说明该 work 已过期，静默丢弃。错误分支还调用了 `aggregate_after_locked`，使扫描失败沿父链向上推到祖先；
7. 随后又一次取消检查，再持锁检查 `gen` 与 `expanded`（允许其他 worker 先完成同一目录）；
8. 两侧分别排序，`opts.aligner.align(&le, &re)` 得出 `AlignedPair`；
9. 逐个 `decide_pair`，其中 `is_dir` 情况下走目录快速分支（`DirSame`），非目录则走 `file_status`；
10. 持有 state 锁调用 `commit_children` + `mark_expanded` + `recompute_est`；
11. `apply_pending_pairs()` 补配对；`scanned.fetch_add(fanout)`。

`decide_pair` 内部会构造 rel / right_rel，按 name_key 分组后对 `is_dir` 做目录过滤、对非目录做 `name_filter.file_allowed`；`OtherFilter` 对单侧过滤失败不做 false，而是记 error 并保留 Unknown/半隐藏配对。对于既有左又有右的非目录，走 `file_status`。

`file_status` 的流程是 QuickTest 三岔：`Same` → `Same`；`Diff` 若原因是 mtime 则为 `QuickDiff`（mtime 判异确定性成立），否则 `ContentDiff`；`NeedContent` 如果 `content_compare == Never` 则返回 `QuickDiff`，否则调用 `crate::verdict::content_verdict_stats`，成功走 `verdict_to_status`，失败退化为 `QuickDiff`（IO 失败不中断扫描，只是"未证实"）。

```mermaid
flowchart TD
    Entry(["process_item"]) --> Canceled{"取消？"}
    Canceled -->|是| ReturnEarly["return"]
    Canceled -->|否| LevelCheck{"level > target ?"}
    LevelCheck -->|是| MarkExp1["mark_expanded"]
    LevelCheck -->|否| ReadFilter["NameFilter::from_spec"]
    ReadFilter --> CanExpand{"can_expand_dir ?"}
    CanExpand -->|否| ReturnSkip["return"]
    CanExpand -->|是| Pruned{"name 过滤剪枝？"}
    Pruned -->|是| MarkExp2["mark_expanded"]
    Pruned -->|否| ListBoth["vfs.list_dir 左/右"]
    ListBoth --> BothOk{"两侧均 Ok ?"}
    BothOk -->|否| ErrBranch["写入 errors + scan_failed<br/>Unknown + aggregate"]
    BothOk -->|是| Canceled2{"取消？"}
    Canceled2 -->|是| ReturnEarly
    Canceled2 -->|否| GenCheck2{"gen 匹配 且 未展开？"}
    GenCheck2 -->|否| ReturnSkip2["return"]
    GenCheck2 -->|是| SortAlign["排序 + aligner.align"]
    SortAlign --> DecideLoop["decide_pair 逐个判定"]
    DecideLoop --> Commit["commit_children + mark_expanded<br/>+ recompute_est + apply_pending_pairs"]
    Commit --> ScanCount["scanned += fanout"]
```

**图表来源**
- [session.rs:380-610](file://engine/ai-dir/src/session.rs#L380-L610)
- [session.rs:610-700](file://engine/ai-dir/src/session.rs#L610-L700)

**章节来源**
- [session.rs:380-700](file://engine/ai-dir/src/session.rs#L380-L700)

### 逐目录聚合上推（FR-DIR-002）

`DirEntryStatus` 向祖先上推由两条路径触发：

- **`commit_children` 自底向上**：每插入一批子节点后，`cur = parent` 沿 `parent` 指针上溯，对 `is_paired_dir() && expanded` 的目录重新 `aggregate_children(node, &arena)`，并通过 `set_status` 更新；
- **`aggregate_after` / `aggregate_after_locked`**：在 `set_status` 变更或 scan 失败分支中，沿父链上推直到非 paired 目录。

`aggregate_children` 位于 `crate` 中，把子节点的 status 归约为父目录状态；`finish_locked` 完成后做一次全量反向遍历，对所有 `is_paired_dir() && expanded` 的节点重跑一次聚合，并把 `est_extra` 清零、`phase` 置 Completed。

**章节来源**
- [session.rs:570-608](file://engine/ai-dir/src/session.rs#L570-L608)
- [session.rs:950-1020](file://engine/ai-dir/src/session.rs#L950-L1020)

### 进度估算与事件

`progress()` 取 `scanned`（原子递增）、`arena_rows = row_estimate()`（arena.len()-1），以及 `est_extra`（`queued × avg_fanout`，其中 queued = fg.len() + bg.len() + in_flight.len()）：

- `phase == COMPLETED` 时 `total = Some(arena_rows)`；
- 否则 `total = Some(arena_rows + est_extra)`，呈现为一个**估计值**，可能大于最终实际行数；
- 完成后 `est_extra` 被 `finish_locked` 和 `rescan` 清零。

`ScanProgress` 随 delta 一起下发（`take_delta` 在持锁结束后 `self.progress()`），`ProgressPhase` 由 `phase()` 映射；`wait_until_done` 是轮询工具，每 5ms 读一次 `phase()`，直至非 Running 或超时。

**章节来源**
- [session.rs:1470-1520](file://engine/ai-dir/src/session.rs#L1470-L1520)

### dir/expand：前台优先与同步兜底

`expand(path, depth)` 的行为：

1. 按 `path` 查 `index`，找不到返回 `NotFound`；
2. 校验 `kind == Dir`，否则返回 `NotADirectory`；
3. 计算 `before = row_estimate()`，`level` 为 path 分段数；
4. 在 state 锁内检查 `!expanded && !in_flight.contains`，命中则把 work 压入 `fg`、`pending++`、`flat_dirty = true`；
5. 立刻 `notify.waiters`；
6. 进入等待循环：每 5ms 检查 `arena[target_id].expanded`；若 `phase == COMPLETED` 则说明无 worker 在跑，**退回同步执行 `process_item_sync(target_id, level)`**；超时 30s 亦退出；
7. `depth > 1` 时递归 `expand_sync(target_id, level, level + depth - 1)`；
8. 最后 `after - before` 返回新增可见行数。

`expand_sync` 是 BFS：对每个节点先取锁判断 `can_expand_dir`、`expanded`、`in_flight`，三者任一命中就 continue，否则入 `in_flight` 后调用 `process_item_sync`，并把未展开的 `children` 以 `lv+1` 继续推进。`process_item_sync` 构造一个 `Priority::Foreground` 的 `WorkItem` 交给同一个 `process_item`，最后移除 `in_flight`。

此外 `expand_for_execute(path)` 是一个特例入口：它为受限执行提前展开整棵子树，做法是**临时把 `opts.target_depth` 设为 None**（保存并恢复原值），然后对子目录下所有 `kind == Dir` 且未展开的节点走 `process_item_sync`；其中加入最长 30s 等待 in_flight 的逻辑，防止后台 worker 正展开同名目录时误判。

**章节来源**
- [session.rs:1000-1100](file://engine/ai-dir/src/session.rs#L1000-L1100)
- [session.rs:1120-1200](file://engine/ai-dir/src/session.rs#L1120-L1200)

### dir/filter（重扫）与 dir/align（手动对齐）

`update_filters(name_filter, other_filter)` 先把空 spec 归一为 `None`，与原 `opts.name_filter`、`opts.other_filter` 逐项比较，**不变则直接 `Ok(())` 不重扫**——这解决了 UI 每次显示类切换都附带 nameFilter 导致的静默丢失问题。变化时才调用 `rescan()`。

`refresh()` 只是 `rescan()` 的别名，语义为"文件系统已被外部改动后的强制重扫"。

`rescan()` 的完整动作：

1. 在 state 锁内取出 `visible_depth` 并复制一份 `opts_new`；同时克隆 `manual_pairs` 并回填进 `opts.manual_pairs`（保证对齐关系随重扫重建）；
2. 释放锁，`vfs.stat` 两侧（不在锁中）；
3. 重新持锁：`st.gen += 1`；`removals` 赋值为 `arena[1..].iter().map(.rel_path)`；`arena` 替换为新根；`index` 重置为 `{"" -> 0}`；`dirty` 置 `{0}`；`fg/bg` 清空；`in_flight` 清空；`pending = 0`；`stats` 归零；`errors` 清空；`flat_cache`/`flat_ids` 清空；`flat_dirty = true`；`scanned = 0`；`est_extra = 0`；`avg_fanout = 0`；`phase = RUNNING`；
4. 调用 `expand_sync_raw(0, 0, visible_depth)`（跳过 in_flight 幂等检查，因为此时 in_flight 必空）；
5. `apply_pending_pairs()` 补对齐；
6. 按 `target_depth` 决定 `finish_locked()` 还是 `enqueue_frontier_background()`；
7. `rev += 1` 并 `notify_waiters()`。

`align(left, right)` 与 `unalign(path)` 通过 `merge_pair` 操作 arena：

- `pair_state` 判断 `AlreadyPaired` / `PairedWithOther` / `Unpaired`；
- `merge_pair` 要求：幂等（已通过 `absorbed_by` 判断）；双方均未参与其他对齐；同父且非根；都是文件；角色正确（一对中一个是 left-only、另一个是 right-only）；不能自配对；存活/被吸收双方都必须是一侧孤立（否则会产生"半配对行"）；
- 合并时把 survivor 的 `right`/`right_rel`/`aligned_with` 与被吸收方的 `absorbed_by` 关联，并做 `stats_remove(absorbed)`、`stats.total--`、`dirty.insert(survivor, absorbed)`、`removals.push(absorbed.rel)`、`flat_dirty = true`；
- 成功后 `rejudge_merged(survivor)` 按真实左右路径做内容复核；

`unalign(path)` 必须对左右入口对称：通过 `pair_roles` 唯一确定 `(survivor, absorbed)`；配对存在时清除 `manual_pairs` 中两端路径记录，恢复 survivor 为左侧孤立项（`right=None, right_rel=None, aligned_with=None`），恢复 absorbed 为右侧孤立项（`absorbed_by=None, aligned_with=None, right_rel=None`），`stats_add` 恢复计数，并**撤销 `removals` 中的对应项**（防止同一批 delta 既 upsert 又 remove），然后把两者都入 `dirty`，最终各自 `rejudge_solo`。`unalign` 在未参与配对时退回 `rejudge_solo(id)` 保持旧语义。

**章节来源**
- [session.rs:1554-1660](file://engine/ai-dir/src/session.rs#L1554-L1660)
- [session.rs:1700-1900](file://engine/ai-dir/src/session.rs#L1700-L1900)
- [session.rs:1900-2100](file://engine/ai-dir/src/session.rs#L1900-L2100)

### 平铺模式（FR-DIR-021）与 delta 构建

`take_delta` 首先根据 `opts.flat` 与 `flat_dirty`/`dirty`+`removals` 选择 `Plan`：

- `Plan::Flat`：调用 `flat_cross_pairs()` 找出 rel 不同但显示键相同的文件对，供轻量判定；
- `Plan::Tree`：走 `tree_rows` 仅产出 `dirty` 集合中的行；
- `Plan::None`：直接返回 `None`，不做任何序列化。

`flat_rows` 的工作：

1. 对 arena[1..] 做两类分支：`aligned_with.is_some()` 的配对节点单独作为 `paired` 行（不参与按名分组，否则会拆成两个孤岛）；其他文件走按 name key 分组（区分大小写与否由 `criteria.compare_case` 控制）；
2. `flat_cross_pairs` 的结果映射为 `(lrel, rrel) -> status` 表；
3. 对每个 key 生成若干 `pending` 行（多行时用 `key#i` 消歧）；
4. 分配 id：单个 key 就是 key 自身，多个 key 时加 `#i`；
5. 应用显示过滤器：`display_visible(status, left, right, display_filter)` 为假时设 `hidden = !suppress`、`suppressed = suppress`；
6. 计算 `new_stats`，与 `flat_cache` 对比，不等才 push；最后把 `flat_ids` 中新出现的 id 对应的陈旧 id 放入 `st.removals`，并从 `flat_cache` 中剔除 stale id（**这一条是关键修复**：解除对齐重新出现的行如果不从缓存剔除，会被判定为"未变化"而永久丢失）。

`tree_rows` 跳过 root（id==0）与被吸收节点（`is_absorbed()`），其余调用 `project_tree_row(node, id, &arena, opts, &name_filter)` 把节点投影为 `DirRow`。

**章节来源**
- [session.rs:1120-1200](file://engine/ai-dir/src/session.rs#L1120-L1200)
- [session.rs:1400-1520](file://engine/ai-dir/src/session.rs#L1400-L1520)
- [session.rs:1520-1700](file://engine/ai-dir/src/session.rs#L1520-L1700)

## 依赖分析

会话模型的内聚性很强，耦合点集中在几处明确的接口：

```mermaid
classDiagram
    class DirSessionOptions {
        +Option~u32~ target_depth
        +u32 visible_depth
        +CompareCriteria criteria
        +ImportanceOptions importance
        +NameAligner aligner
        +Option~NameFilterSpec~ name_filter
        +Option~OtherFilterSpec~ other_filter
        +DisplayFilterSpec display_filter
        +bool suppress
        +bool flat
        +Vec~ManualPair~ manual_pairs
        +Option~HashCache~ cache
        +usize workers
        +new(criteria, aligner)
    }

    class WorkItem {
        +NodeId dir_id
        +VfsPath lp
        +VfsPath rp
        +u32 level
        +Prio prio
        +u64 gen
    }

    class ModelState {
        +Vec~DirNode~ arena
        +HashMap index
        +BTreeSet dirty
        +Vec removals
        +VecDeque fg
        +VecDeque bg
        +usize pending
        +BTreeSet in_flight
        +Vec manual_pairs
        +DirStats stats
        +Vec errors
        +BTreeMap flat_cache
        +BTreeSet flat_ids
        +bool flat_dirty
        +u64 gen
    }

    class DirDeltaData {
        +u64 rev
        +Vec~DirRow~ upserts
        +Vec~String~ removals
        +DirStats stats
        +ScanProgress progress
        +Vec scan_errors
    }

    class DirModel {
        +opts Mutex~DirSessionOptions~
        +vfs Arc~VfsProvider~
        +roots VfsPath x2
        +cancel CancelFlag
        +state Mutex~ModelState~
        +scanned AtomicU32
        +phase AtomicU8
        +est_extra AtomicU32
        +avg_fanout AtomicU32
        +rev AtomicU64
        +live_workers AtomicUsize
        +notify Notify
        +open(...)
        +start_background(...)
        +take_delta()
        +expand(...)
        +refresh()
        +align(...)
        +unalign(...)
        +set_display(...)
        +progress()
        +phase()
        +wait_until_done(...)
    }

    DirModel --> DirSessionOptions : "持有"
    DirModel --> ModelState : "受 Mutex 保护"
    ModelState --> WorkItem : "fg/bg 承载"
    DirModel --> DirDeltaData : "产出"
    DirModel --> VfsProvider : "list/stat"
    DirModel --> NameAligner : "调用 align"
```

**图表来源**
- [session.rs:36-120](file://engine/ai-dir/src/session.rs#L36-L120)
- [session.rs:120-200](file://engine/ai-dir/src/session.rs#L120-L200)
- [session.rs:200-330](file://engine/ai-dir/src/session.rs#L200-L330)

依赖方向清晰：`DirModel` 是唯一可变中心，单向依赖 `VfsProvider`、`NameAligner`、`HashCache`、协议类型与 core 算法。没有反向引用，也没有循环依赖。潜在风险在于：

- `crate::aggregate_children` 是一次 O(子树尺寸) 的全量归约，虽然每次只被调用在上溯路径或终态，但面对深树时需要留意；
- `tree_rows` 只对 `dirty` 产出行，而 `flat_rows` 每次都全量扫描 arena[1..]，在大规模平铺场景下开销更高；
- `rescan` 会重建 arena 并设置 `removals` 为全部历史 rel，属于"全量替换"代价较高的操作，应只在真正需要重扫时调用。

**章节来源**
- [session.rs:120-200](file://engine/ai-dir/src/session.rs#L120-L200)
- [session.rs:1400-1520](file://engine/ai-dir/src/session.rs#L1400-L1520)

## 性能考量

可以从几个层面评估会话模型的运行特征：

1. **时间复杂度**。扫描阶段，每个目录恰好被展开一次（`expanded` + `in_flight` 双守卫）；`commit_children` 的上溯聚合最多访问 `目录高度` 次 parent；终态 `finish_locked` 反向遍历全 arena，是 O(arena.size)。delta 构建方面，`tree_rows` 是 O(dirty.size)，`flat_rows` 是 O(arena.size + 文件分组开销)。

2. **空间复杂度**。arena 按 `arena.len()` 线性增长且永不收缩（`rescan` 重建但总量通常不会显著超过最终规模）；`flat_cache` 与 `flat_ids` 各保存一份额外的行副本；`removals` 在树模式下按批次消费，在重扫时会先被填满再取走。

3. **并发上限**。默认 `min(32, cpus*4)`，在大核机器上可达 32，在小核/虚拟机上回退到 `cpus×4` 的下界（至少 1）。`est_extra = queued × max(avg_fanout, 1)` 提供了一个 O(1) 的剩余估算，相比"先数完所有目录"更廉价。

4. **锁粒度与竞争热点**。`Mutex<ModelState>` 是全局单锁，`set_status`、`commit_children`、`aggregate_after_locked` 都会短暂占用；但由于 IO 都在锁外，主要争用在 `process_item` 结尾提交阶段。`in_flight` 用 `BTreeSet`，`dirty` 用 `BTreeSet`，查询 O(log N)；`index` 用 `HashMap`，平均 O(1)。

5. **估计算法的保守性**。`est_extra` 只乘了 `avg_fanout`，未计入未展开子目录的内部深度，因此在"浅展开 + 深层大量文件"的场景下 `total` 可能被低估；反之，`scanned` 按 `fanout` 累加，偏向乐观。

6. **取消的快速路径**。取消后 `worker_loop` 直接 return，`WorkerGuard::Drop` 回收 `live_workers`；`pop_item` 的 `gen` 检查会在下一次持锁时抛弃旧 work；`process_item` 在多个 await 点检查 `cancel`，因此整体停顿时间与 IO 等待成正比，不会无限挂起。

[本节提供通用性能讨论，不直接分析具体源码行，故不提供章节来源]

## 故障排查指南

常见现象与对应原因：

| 现象 | 可能原因 | 定位切入点 |
| --- | --- | --- |
| open 返回后 UI 只有根一行 | `visible_depth` 较小（默认 1）或 `target_depth <= visible_depth` 命中完成；确认是否调用了 `start_background` | `DirModel::open` 末尾的 `done_now` 分支 |
| 顶层目录有 `has_children` 但下游永远不出现 | 未调用 `start_background`，或 `workers` 被设为 0 且环境 `available_parallelism` 异常 | `enqueue_frontier_background` 与 `default_workers()` |
| 取消后仍有任务挂住 | 检查 `cancel()` 是否在 `start_background` 之前；确认 `WorkerGuard::Drop` 能运行（task 未被强制中止） | `worker_loop` + `WorkerGuard` |
| 文件显示为 `Unknown` | `vfs.list_dir` 返回 Err；错误只留在 `errors` 且不会中断扫描 | `process_item` 错误分支 + `scan_errors` |
| 删除某过滤器后旧行还在 | `update_filters` 发现 spec 未变，走 `Ok(())` 不重扫 | `update_filters` 归一化与 changed 判断 |
| 切回树形后子树文件丢失 | 旧 bug：`update_filters` 无条件重扫摧毁已展开子树；现版本通过 spec 不变判定规避 | `update_filters` |
| 平铺模式下某文件突然消失 | `flat_ids` 差分会把新 id 加入 removals；若该 id 仍在 `flat_cache` 而不被剔除，会永久缺失 | `flat_rows` 末尾的 stale 清理 |
| 手动对齐后仍是两行 | `pair_state` 检测到 `AlreadyPaired` 或 `PairedWithOther`，返回无操作 | `pair_state` 与 `merge_pair` |
| 解除对齐后角色反转 | 原缺陷：从右侧路径解除时幸存者/被吸收者辨认反；已由 `pair_roles` + 对称处理修复 | `unalign` |
| 对齐再重扫后配对被重建 | 重扫时 `manual_pairs` 已回填进 `opts.manual_pairs`，属于预期行为 | `rescan` |
| 统计总数与实际行数不符 | 确认是否处于配对状态；配对后 `stats.total` 会减去被吸收节点 | `merge_pair` 与 `unalign` |

建议的诊断顺序：先看 `phase()` 与 `progress().total` 是否达到完成；再看 `stats_snapshot()` 与 `rows_snapshot().len()` 是否一致；必要时打印 `scan_errors()` 排除 `Unknown`。

**章节来源**
- [session.rs:1554-1660](file://engine/ai-dir/src/session.rs#L1554-L1660)
- [session.rs:1700-1900](file://engine/ai-dir/src/session.rs#L1700-L1900)

## 结论

`DirModel` 通过一组清晰的职责分割实现了"惰性 + 后台扫描 + 可视优先"的目录会话模型：`open` 只做根 stat 与 `visible_depth` 层的 BFS 同步展开，保证首个 delta 可用；`start_background` 以 `min(32, cpus*4)` 的并发上限启动 tokio worker 池；`take_delta` 提供单调递增 rev 的增量；`dir/expand`、`dir/filter`（重扫）、`dir/align`、平铺模式都能在会话存续期间安全叠加。

并发安全建立在四条互相印证的机制上：`Mutex<ModelState>` 不含 IO、`WorkerGuard` 保证 worker 退出、`gen` 代际让旧 work 失效、`in_flight` + `expanded` 保证每个目录恰被展开一次。这两组机制共同支撑了 `lazy_open_answers_top_level_and_background_completes` 与 `cancel_leaves_no_hanging_tasks` 两项验收要求。

[本节总结全文，不直接分析具体源码文件]

## 附录：调用示例与验收用例

### open + start_background + wait_until_done 完整示例

下面给出符合 API 的调用骨架（仅列出关键步骤与返回值含义，具体代码见 `tests.rs` 对应用例）：

1. 准备 `DirSessionOptions`：`DirSessionOptions::new(criteria, aligner)` 获得默认值，按需设置 `target_depth`（`None` 全量）、`visible_depth`（默认 1）、`workers`（默认 0 表示 auto）。
2. 调用 `DirModel::open(vfs, &left, &right, opts, cancel)`，返回值 `(Arc<DirModel>, DirDeltaData)`。
3. 立即消费首个 delta：`first.upserts` 应包含 `visible_depth` 以内的条目（顶层通常是 2 行：文件 + 子目录，且子目录 `has_children = true`）。
4. 调用 `model.start_background()` 获取 `Vec<JoinHandle>`。
5. 调用 `model.wait_until_done(Duration::from_secs(10))` 等待，期望 `ProgressPhase::Completed`。
6. 对每个 handle 用 `tokio::time::timeout(Duration::from_secs(5), h).await` 断言正常退出——这是"无悬挂任务"的核心断言。
7. 循环 `while let Some(d) = model.take_delta().await { ... }` 消费后续增量，观察 `sub` 的 `status` 从 `DirSame` 升级为 `DirDiff`（`aggregate_children` 把 a.txt 的差异上推）。
8. 如需取消，调用 `model.cancel()` 并在 `wait_until_done` 上期望 `ProgressPhase::Cancelled`，其后同样验证所有 handle 在限定时间内退出。

**章节来源**
- [tests.rs:30-140](file://engine/ai-dir/src/session/tests.rs#L30-L140)

### lazy_open_answers_top_level_and_background_completes 行为说明

该用例验证"懒打开 + 后台扫描最终完成"的最基本链路：

- 建立左右两份小树：顶层都有 `top.txt`，子目录都有 `a.txt`/`b.txt`，其中 `A1 ≠ A2` 构成一处差异；
- 固定 `criteria.content_compare = Always`，`target_depth = None`（全量），`visible_depth = 1`；
- `open` 返回的首个 delta `upserts.len() == 2`，且包含 `id == "sub"` 且 `has_children` 的行；
- `start_background()` 拿到 handles，`wait_until_done(10s)` 期望 `Completed`；
- 对每个 handle 做 5s 超时的 join 断言，失败即代表 worker 悬挂；
- 最终 `sub.status == DirEntryStatus::DirDiff`，证明 `aggregate_children` 上推有效，且 `total_upserts > 0`。

这个用例的要点不在于"第一个 delta 有几行"，而在于"**第一个 delta 已经足够让界面滚动起来，后续的 completion 才是后台工作的终点**"，这正是 FR-DIR-043 的设计意图。

**章节来源**
- [tests.rs:30-115](file://engine/ai-dir/src/session/tests.rs#L30-L115)

### cancel_leaves_no_hanging_tasks 行为说明

该用例验证取消后**不留下任何仍在运行的 task**：

- 构造 40 层深度的虚拟树（每层一个 `f.txt`），使得扫描需要多次 await，给取消提供足够的时间窗口；
- 设置 `workers = 2`、`target_depth = None`；
- `open` 后立即 `start_background()` 并**立即** `model.cancel()`；
- `wait_until_done(5s)` 期望 `Cancelled`；
- 对每个 handle 做 5s 超时的 join 断言。

这个用例的价值在于覆盖了一条容易遗漏的边界：worker 可能在 `vfs.list_dir` 的 await 之间被取消，若在某个 await 点后没有检查 `cancel` 或 `gen`，就会残留运行中的 future，表现为 join 超时。本实现的三个关键 checkpoint（`worker_loop` 开头、`process_item` 内 list_dir 前后、`decide_pair` 循环）共同消除了这一隐患。

**章节来源**
- [tests.rs:115-145](file://engine/ai-dir/src/session/tests.rs#L115-L145)

### 补充相关验收用例（选摘）

| 用例名 | 验证目标 |
| --- | --- |
| `expand_returns_new_rows_and_updates_stats` | `expand("sub", 1)` 返回新增行数；幂等展开返回 0；`target_depth = 1` 时已完成。 |
| `update_filters_rescans_and_removes_old_rows` | `*.log` 被排除后 `removals` 含 `"drop.log"`，upserts 不再包含该行。 |
| `unchanged_name_filter_must_not_rescan_away_expanded_rows` | 空 spec 重复下发不得重扫；`set_display` 不得移除已展开子树。 |
| `display_filter_hides_rows_without_affecting_status` | same 行 `hidden = true`，status 仍为 Same；抑制后 `hidden = false && suppressed = true`。 |
| `manual_align_pairs_and_unalign_restores` | 配对后只剩一行（id 为左侧 real）、左右路径分别为真实 rel；`unalign` 恢复两孤立项与原始统计。 |
| `manual_align_survives_rescan_and_unalign_clears_it` | 配对关系在 `refresh()` 后重建；`unalign` 后再刷新不再重建。 |
| `unalign_from_right_side_restores_two_isolated_rows` | 从右侧（被吸收节点）路径解除时角色不反转，D0 回归测试。 |
| `unalign_from_right_side_flat_delta_reemits_both_rows` | 解除对齐后的平铺 delta 必须把两行都作为 upsert 下发，且 removals 中不得出现它们。 |
| `manual_align_parent_aggregation_has_no_duplicate_or_missing` | 配对后父目录状态正确、统计不重复不遗漏。 |

**章节来源**
- [tests.rs:145-600](file://engine/ai-dir/src/session/tests.rs#L145-L600)
- [tests.rs:600-1465](file://engine/ai-dir/src/session/tests.rs#L600-L1465)