# Arena + Delta 数据模型（DirNode / DirDeltaData）

<cite>
**本文档引用的文件**
- [lib.rs](file://engine/ai-dir/src/lib.rs)
- [session.rs](file://engine/ai-dir/src/session.rs)
- [tests.rs](file://engine/ai-dir/src/session/tests.rs)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 引言

本文档聚焦于 `engine/ai-dir` 中的 **Arena + Delta** 数据模型，即目录比较引擎在“两树扫描、按名对齐、惰性后台扫描”过程中所使用的核心内存结构与增量协议。它由两部分组成：

- **Arena 侧**：`NodeId = u32` 下标语义 + `Vec<DirNode>` 按 BFS 序顺序存放的节点表，配合每个节点的 `parent` / `children` 指针共同维护一棵完整的树。同时还有配对标记字段（`aligned_with` / `absorbed_by`）、受阻标记 `scan_failed`，以及若干判定方法 `is_paired_dir()` / `can_expand_dir()` / `right_rel_path()` / `is_absorbed()`。
- **Delta 侧**：`DirScanResult`（arena + 状态计数 `DirStats`）作为同步扫描的一次性产出；`DirDeltaData`（`rev` / `upserts` / `removals` / `stats` / `progress` / `scan_errors`）作为会话级增量上推产物，把 arena 的改动转成 UI / 协议可消费的增量序列。

文档还将说明 arena 节点 id 与 `rel_path`、协议行 id 三者的转换关系，对齐（`aligned_with` / `absorbed_by`）对行显示的影响，`sorted_entries` 排序约定，以及 `aggregate_children` 自底向上重算流程。

## 项目结构

`engine/ai-dir` 以 crate 根 `lib.rs` 暴露目录扫描与 arena 操作的核心 API（`DirNode`、`DirScanResult`、`DirScanError`、`scan`、`aggregate_children`、`rows_from_arena`、`compute_stats`），而 `session` 模块提供会话级模型 `DirModel` 与增量数据结构 `DirDeltaData`。二者通过 `pub use session::{DirDeltaData, DirModel, ...}` 从 crate 根重新导出。

```mermaid
graph TB
    subgraph "ai-dir crate"
        Lib["lib.rs<br/>DirNode / DirScanResult / DirScanError<br/>scan / aggregate_children / rows_from_arena"]
        Session["session.rs<br/>DirSessionOptions / DirModel / DirDeltaData<br/>take_delta / expand / worker_loop"]
        Align["align.rs<br/>ByNameAligner / NameAligner"]
        Quick["quick.rs<br/>QuickTest / QuickOutcome"]
        Vfs["ai-vfs (外部)<br/>VfsProvider / VfsEntryKind / StatInfo"]
        Proto["ai-protocol (外部)<br/>DirRow / DirStats / SideInfo / EntryKind"]
    end
    Lib --> Session
    Lib --> Align
    Lib --> Quick
    Lib --> Vfs
    Lib --> Proto
    Session --> Lib
    Session --> Proto
```

**图表来源**
- [lib.rs:1-200](file://engine/ai-dir/src/lib.rs#L1-L200)
- [session.rs:1-250](file://engine/ai-dir/src/session.rs#L1-L250)

## 核心组件

### NodeId 与 arena 布局

- `NodeId = u32`，是 arena 的下标（docs/03 §4.2）。arena 的第一个元素 `arena[0]` 固定为**根节点**，其 `parent = None`、`rel_path = ""`、`name = ""`、`kind = EntryKind::Dir`。
- 其余节点按 **BFS 序**插入：父先于子、兄弟之间名字典序。因此遍历 `arena` 时天然满足“父在上、子在下”，且 `aggregate_all` 只需逆序 `for id in (0..arena.len() as NodeId).rev()` 即可完成自底向上聚合。
- 任一节点 `n` 的子集由 `n.children: Vec<NodeId>` 给出；父指针由 `n.parent: Option<NodeId>` 给出。**树形结构由两者共同维护**——插入新节点时同时写入 `arena[dir_id].children.push(id)` 与 `arena[id].parent = Some(dir_id)`。

### DirNode 字段语义

| 字段 | 类型 | 语义 |
| --- | --- | --- |
| `rel_path` | `String` | 相对根的 POSIX 路径（根为空串），也是协议行的默认 `id` |
| `name` | `String` | 当前层级文件名 |
| `kind` | `EntryKind` | `File` 或 `Dir`；任一侧为目录即按目录行展示 |
| `left` | `Option<SideInfo>` | 左侧元数据（缺失为 `None`） |
| `right` | `Option<SideInfo>` | 右侧元数据（缺失为 `None`） |
| `right_rel` | `Option<String>` | 右侧真实相对路径；异名配对时与 `rel_path` 不同，同名时为 `None` |
| `status` | `DirEntryStatus` | 行状态（Same / QuickDiff / ContentDiff / Similar / LeftOnly / RightOnly / DirSame / DirDiff / Unknown） |
| `parent` | `Option<NodeId>` | 父节点（根为 `None`，聚合上推用） |
| `children` | `Vec<NodeId>` | 子节点 id（按名字典序；未展开时空且 `expanded=false`） |
| `expanded` | `bool` | 是否执行过 list_dir 展开（区别于空目录叶子） |
| `aligned_with` | `Option<NodeId>` | 非同名配对（手动/覆盖对齐，FR-DIR-022/023），对称指向另一节点 |
| `absorbed_by` | `Option<NodeId>` | 被配对吸收，不再独立成行，指向存活的配对节点 |
| `scan_failed` | `bool` | 扫描受阻（权限/IO/类型冲突），不得展开或聚合成 `DirSame` |

**判定方法**

- `is_paired_dir()`: 两侧都存在且可展开（`can_expand_dir()` 且 `left` / `right` 均非 `None`）。
- `can_expand_dir()`: `kind == EntryKind::Dir` 且 `scan_failed == false`。
- `right_rel_path()`: 异名配对时返回配对侧路径，否则返回 `rel_path`。
- `is_absorbed()`: `absorbed_by.is_some()`，用于过滤掉不再独立成行的节点。

### DirScanResult 与 DirScanError

- `DirScanResult` 是同步 `scan` 的一次性产出，包含 `arena: Vec<DirNode>` 与 `stats: DirStats`。
- `DirScanError` 定义三类错误面：
  - `RootNotFound { side, path }`：根路径不存在。
  - `Cancelled`：扫描被取消。
  - `Vfs(VfsError)`：底层 VFS 错误（含 `NotADirectory`）。
  - `Content(String)`：内容比较失败（IO 或规则判定），R3-16 统一走字符串。

**本节来源**
- [lib.rs:90-200](file://engine/ai-dir/src/lib.rs#L90-L200)
- [lib.rs:201-360](file://engine/ai-dir/src/lib.rs#L201-L360)

## 架构总览

Arena 在“扫描 → 对齐 → 判等 → 聚合”流水线中逐步构建。顶层 `scan` 函数从 VFS 获取左右根 stat，构造根节点后以 BFS 队列逐目录展开，每对对齐条目产生一个 `DirNode` 并记录 `parent`/`children`，最后调用 `aggregate_all` 与 `compute_stats` 产出结果。

```mermaid
flowchart TD
    Start(["scan(vfs, left, right)"]) --> StatLeft["vfs.stat(left) / vfs.stat(right)"]
    StatLeft --> RootCheck{"两侧均为目录?"}
    RootCheck -->|否| ErrVfs["返回 Vfs(NotADirectory)"]
    RootCheck -->|是| PushRoot["构建根 DirNode(arena[0]) 入队"]
    PushRoot --> Loop{"取队首 (dir_id, lp, rp, level)"}
    Loop --> CancelCheck{"cancel.is_cancelled()?"}
    CancelCheck -->|是| ErrCancel["返回 Cancelled"]
    CancelCheck -->|否| DepthCheck{"level >= target_depth?"}
    DepthCheck -->|是| Continue["跳过该目录继续下一个"]
    DepthCheck -->|否| ListDirs["vfs.list_dir 两侧; sorted_entries 排序"]
    ListDirs --> Align["aligner.align(le, re) 得到 Pair"]
    Align --> ForPair{"逐个 pair"}
    ForPair --> KindCalc{"任一侧为目录?"}
    KindCalc -->|是| DirKind["kind=Dir; 类型冲突则 scan_failed=true"]
    KindCalc -->|否| FileKind["kind=File"]
    DirKind --> StatusCalc["计算 status"]
    FileKind --> StatusCalc
    StatusCalc --> PushNode["push DirNode; children.push; parent=dir_id"]
    PushNode --> QueueChild{"是目录且无类型冲突?"}
    QueueChild -->|是| Enqueue["queue.push_back(id, ...)"]
    QueueChild -->|否| NextPair["下一个 pair"]
    Enqueue --> NextPair
    NextPair --> Loop
    Continue --> Loop
    Loop --> Done["所有目录出队"]
    Done --> Aggregate["aggregate_all (逆序自底向上)"]
    Aggregate --> Stats["compute_stats"]
    Stats --> Ok(["返回 DirScanResult"])
    ErrVfs --> End(["结束"])
    ErrCancel --> End
```

**图表来源**
- [lib.rs:201-360](file://engine/ai-dir/src/lib.rs#L201-L360)

**本节来源**
- [lib.rs:201-360](file://engine/ai-dir/src/lib.rs#L201-L360)

## 详细组件分析

### 1. DirNode 的构造与 tree 指针维护

在 `scan` 中，每当为一个对齐条目构造 `DirNode` 时，会做以下两件事来维护树形结构：

1. 将新节点追加到 `arena`，并设置 `parent = Some(dir_id)`。
2. 将新的 `id` 追加到 `arena[dir_id].children`。

随后若该条目是目录且两侧均为目录（类型冲突时不展开），才把 `(id, lp, rp, level+1)` 入队。最终把 `arena[dir_id].expanded = true` 置位，表示该目录已执行过 list_dir。

这保证了：**任意 `child` ∈ `parent.children`，且 `child.parent == Some(parent.id)`**，双向一致。

```mermaid
flowchart TD
    A["构造 DirNode(id)"] --> B["arena.push(DirNode{parent: Some(dir_id), children: []})"]
    B --> C["arena[dir_id].children.push(id)"]
    C --> D{"是目录且无类型冲突?"}
    D -->|是| E["queue.push_back(id, ... , level+1)"]
    D -->|否| F["不入队"]
    E --> G["最终设置 expanded=true"]
    F --> G
```

**图表来源**
- [lib.rs:260-345](file://engine/ai-dir/src/lib.rs#L260-L345)

### 2. sorted_entries 排序约定

`sorted_entries` 对 list_dir 返回的 `Vec<VfsDirEntry>` 以 `a.name.cmp(&b.name)` 进行**升序名字典序**排序。这一约定决定了：

- arena 中同一级的节点排列顺序。
- `children` 向量的顺序（从而 BFS 遍历和后续 UI 展示顺序）。
- 异步 worker 队列处理顺序（前台优先但同级内保持该顺序）。

### 3. aggregate_children 自底向上聚合

`aggregate_children` 的输入是一个已展开的目录节点与其完整 arena 切片，输出是该目录的聚合 `DirEntryStatus`。核心规则（FR-DIR-002）：

- 若 `dir.scan_failed` 直接返回 `Unknown`。
- 遍历 `dir.children`，对未被吸收的节点：
  - 若子节点自身扫描失败（且不是 `DirDiff`）或子节点状态为 `Unknown` → `unknown = true`。
  - 若子节点状态属于 `ContentDiff` / `Similar` / `QuickDiff` / `DirDiff` / `LeftOnly` / `RightOnly` → `diff = true`。
- 优先级：`unknown ? Unknown : diff ? DirDiff : DirSame`。

重要设计点：**Unknown 必须上推而非落入 DirSame**。原因是「不可把未知当相同」——读不到的子目录里可能藏着差异，报 `DirSame` 会让用户误以为已核对完毕。此外，被吸收的节点被跳过，避免重复计入孤立项导致父目录误报 `DirDiff`。

**本节来源**
- [lib.rs:360-430](file://engine/ai-dir/src/lib.rs#L360-L430)

### 4. DirDeltaData 与会话增量上推

`DirDeltaData` 由 `DirModel::take_delta` 构造，每次取出都带一个**单调递增的 `rev`**（由 `AtomicU64 rev` 原子递增生成）。它包含：

| 字段 | 含义 |
| --- | --- |
| `rev` | 单调递增版本号，供 engine pump 轮询判断是否已有新数据 |
| `upserts` | 新增/更新的 `DirRow` 列表（行序 = arena id 序） |
| `removals` | 被移除的行 id 列表（如过滤器变更后旧行） |
| `stats` | 当前目录统计 `DirStats` |
| `progress` | `ScanProgress`（scanned / total 估算） |
| `scan_errors` | `(rel, 消息)` 列表，让 UI 知道「读不到」不是「相同」 |

`take_delta` 的工作流（三段式，锁与 IO 分离）：

1. **阶段 1（持锁）**：根据 `flat` 选项与脏集决定计划 `Plan::Flat / Tree / None`。若无需更新则返回 `None`。
2. **阶段 2（锁外）**：平铺视图需要跨路径配对的重判时，收集配对信息并等待 `flat_cross_pairs`。
3. **阶段 3（持锁）**：构建行（`tree_rows` 或 `flat_rows`），取出 `removals`，清空脏集，递增 `rev`，再释放锁去取 `progress`。

这种设计避免了在持有 state 锁期间阻塞其他线程（如进度、取消、expand 调用）。

```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant Model as "DirModel"
    participant State as "ModelState(arena/index/dirty)"
    participant Progress as "progress()"

    Caller->>Model: take_delta()
    Model->>State: 加锁, 决定 Plan(Tree/Flat/None)
    alt Plan == None
        State-->>Caller: 返回 None
    else Plan == Flat
        Model->>Model: flat_cross_pairs() 锁外收集配对
    end
    Model->>State: 加锁, tree_rows / flat_rows
    Model->>State: mem::take(removals), dirty.clear(), flat_dirty=false
    Model->>Model: rev.fetch_add(+1)
    Model->>State: 释放锁
    Model->>Progress: progress()
    Progress-->>Model: ScanProgress
    Model-->>Caller: DirDeltaData{rev, upserts, removals, stats, progress, scan_errors}
```

**图表来源**
- [session.rs:1070-1135](file://engine/ai-dir/src/session.rs#L1070-L1135)

**本节来源**
- [session.rs:144-155](file://engine/ai-dir/src/session.rs#L144-L155)
- [session.rs:1070-1135](file://engine/ai-dir/src/session.rs#L1070-L1135)

### 5. arena 节点 id 与 rel_path / 协议 id 的转换关系

arena 有三个不同的“标识层”：

1. **`NodeId`**：arena 下标，`u32`，内部使用，保证父子引用稳定、便于 BFS 与逆序遍历。
2. **`rel_path`**：节点在文件系统上的相对路径（POSIX `/` 分隔），是 `row.id` 的**默认值**。`join_rel` 负责拼接：根为空则直接用 name，否则 `parent/name`。
3. **协议行的 `id`**：`rows_from_arena` 中默认等于 `n.rel_path.clone()`。注意 `rows_from_arena` 会跳过根（`skip(1)`）并过滤掉被吸收的节点（`filter(|n| !n.is_absorbed())`）。

因此对于同名列，协议行 id 是 `rel_path`；对于**异名手动对齐**场景，行 `left_path` / `right_path` 分别取 `rel_path` 与 `right_rel_path()`，但 `id` 仍来自 `rel_path`（即始终代表左侧真实路径，作为选择键）。

```mermaid
flowchart LR
    A["NodeId i"] -- "arena[i]" --> B["DirNode"]
    B --> C["rel_path -> row.id (默认)"]
    B --> D["left.rel_path -> left_path"]
    B --> E["right_rel_path -> right_path"]
    B --> F["absorbed_by.is_some() -> 过滤不出行"]
    C -.->|"同名列时 same"| E
    F -.->|"不在结果中"| G["DirRow 序列"]
```

**图表来源**
- [lib.rs:430-480](file://engine/ai-dir/src/lib.rs#L430-L480)
- [lib.rs:345-360](file://engine/ai-dir/src/lib.rs#L345-L360)

**本节来源**
- [lib.rs:430-480](file://engine/ai-dir/src/lib.rs#L430-L480)

### 6. 对齐（aligned_with / absorbed_by）对行显示的影响

- `aligned_with` 是**对称标记**：两侧互相指向，无法区分存活与被吸收，因此角色判定必须看 `absorbed_by`（`session::pair_roles` 实现职责）。
- `is_absorbed()` 为真时：
  - `aggregate_children` 跳过该子节点，避免父目录误报 `DirDiff`。
  - `rows_from_arena` / `tree_rows` 直接过滤掉该行，因为它的内容已与存活配对行合并。
  - `compute_stats` 跳过该节点，不计入 `total` 与各类别计数。
- `compute_stats` 中除 `Unknown` 之外的每一种 `DirEntryStatus` 都有对应计数器（`same` / `quick_diff` / `content_diff` / `similar` / `left_only` / `right_only` / `dir_same` / `dir_diff`），`Unknown` 不计入任何类别。

**本节来源**
- [lib.rs:380-430](file://engine/ai-dir/src/lib.rs#L380-L430)
- [lib.rs:480-534](file://engine/ai-dir/src/lib.rs#L480-L534)

### 7. 示例：构造两侧文件对并插入 arena 的思路

结合源码中的构造与插入逻辑，可以概括如下步骤（不粘贴具体代码，仅说明要点）：

1. 调用 `scan`，传入左右根 `VfsPath`、`DirScanOptions`、`NameAligner` 与 `CancelFlag`。
2. `scan` 先 `stat` 两个根，校验均为目录；否则返回 `Vfs(NotADirectory)`。
3. 构造 `arena[0]` 根节点（`rel_path=""`, `name=""`, `kind=Dir`, `expanded=true`），并把 `(0, left, right, 0)` 入队。
4. BFS 循环弹出目录：检查取消；按 `depth` 决定是否展开；各自 `list_dir` 并 `sorted_entries`；用 `aligner.align` 得到 `AlignedPair`。
5. 对每个 pair：计算 `kind`（任侧目录即为 `Dir`）、`type_conflict`、`status`（两侧均有时使用 `file_verdict`，单侧为 `LeftOnly`/`RightOnly`，类型冲突为 `DirDiff`）。
6. `arena.push(DirNode{... parent=Some(dir_id); })` 并将 `id` 加入 `arena[dir_id].children`。
7. 若是目录且无类型冲突，`(id, ...)` 入队；循环结束后对所有目录调用 `aggregate_all`，再用 `compute_stats` 产出 `DirScanResult`。

在会话场景中，`DirModel::open` 还会调用 `expand_sync(0, 0, visible_depth)` 同步展开可视层、`apply_pending_pairs()` 应用预置手动对齐，然后决定是否需要 `enqueue_frontier_background()` 启动后台。

**本节来源**
- [lib.rs:201-360](file://engine/ai-dir/src/lib.rs#L201-L360)
- [session.rs:210-300](file://engine/ai-dir/src/session.rs#L210-L300)

## 依赖关系分析

```mermaid
graph LR
    DirNode["DirNode<br/>lib.rs"] --> SideInfo["SideInfo<br/>ai-protocol"]
    DirNode --> EntryKind["EntryKind<br/>ai-protocol"]
    DirNode --> DirEntryStatus["DirEntryStatus<br/>ai-protocol"]
    DirScanResult["DirScanResult"] --> DirStats["DirStats<br/>ai-protocol"]
    DirDeltaData["DirDeltaData"] --> DirRow["DirRow<br/>ai-protocol"]
    DirDeltaData --> ScanProgress["ScanProgress<br/>ai-protocol"]
    scan["scan<br/>lib.rs"] --> aligned_with["NameAligner<br/>align.rs"]
    scan --> vfs["VfsProvider<br/>ai-vfs"]
    DirModel["DirModel<br/>session.rs"] --> DirNode
    DirModel --> DirDeltaData
    DirModel --> DirScanError["DirScanError"]
    DirModel --> HashCache["HashCache<br/>cache.rs"]
```

**图表来源**
- [lib.rs:90-200](file://engine/ai-dir/src/lib.rs#L90-L200)
- [session.rs:140-250](file://engine/ai-dir/src/session.rs#L140-L250)

**本节来源**
- [lib.rs:1-60](file://engine/ai-dir/src/lib.rs#L1-L60)
- [session.rs:1-140](file://engine/ai-dir/src/session.rs#L1-L140)

## 性能考量

- **arena 按 BFS 序**：节点按创建/入队顺序连续追加，分配开销小，且逆序遍历天然适合自底向上聚合，无需额外拓扑排序。
- **单向指针冗余但 O(1) 查询**：`parent` + `children` 双写保证父子双向查找都是常数时间。
- **聚合只遍历 children**：`aggregate_children` 对每个已展开目录仅遍历一次子数组，整体复杂度为 O(n)。
- **delta 分段锁定**：`take_delta` 把锁外 IO（内容重判）与锁内行构建分开，避免死锁与长时间持锁阻塞。
- **worker 限并发**：后台 worker 数上限 `min(32, cpus*4)`，两级优先级队列（前台 expand > 后台全量）。
- **去抖**：`pending` 计数配合 `in_flight` 集合，重复展开幂等（`pop_item` 对已展开/已在途项丢弃），且 `expand` 对已覆盖深度的调用返回 0。

[本节不提供具体源码分析，故无来源标注]

## 故障排查指南

常见问题与定位方式：

| 现象 | 可能原因 | 排查要点 |
| --- | --- | --- |
| 根找不到 | 路径无效或非目录 | `DirScanError::RootNotFound` 携带 `side` 与 `path`；`map_root_err` 会把 `VfsError::NotFound` 映射为该变体 |
| 扫描中断 | 显式取消或任务超时 | `DirScanError::Cancelled`，检查 `CancelFlag::is_cancelled()` |
| 目录只显示 Unknown | 某子项读取失败或类型为冲突 | `aggregate_children` 遇 `Unknown` 立即上推；检查 `scan_failed` 与 `status` |
| 异名列不出行 | 已被 `absorbed_by` 吸收 | `rows_from_arena` / `tree_rows` 过滤掉被吸收节点；确认配对逻辑与 `aligned_with` 对称性 |
| delta 不推送 | 无脏行 | `take_delta` 在 `dirty` 与 `removals` 均为空时返回 `None` |

**本节来源**
- [lib.rs:345-360](file://engine/ai-dir/src/lib.rs#L345-L360)
- [session.rs:1070-1135](file://engine/ai-dir/src/session.rs#L1070-L1135)

## 结论

`engine/ai-dir` 的 Arena + Delta 数据模型通过三层标识（`NodeId`、`rel_path`、协议 `id`）与双向树指针（`parent` / `children`）组合，在 `Vec<DirNode>` 的 BFS 连续存储上构建了高效的内存树。`DirNode` 的配对与受阻字段 (`aligned_with` / `absorbed_by` / `scan_failed`) 控制行的可见性与聚合行为，`aggregate_children` 以「未知优先」原则自底向上重算状态。`DirScanResult` 提供一次性的同步快照，`DirDeltaData` 则以单调 `rev` + `upserts/removals/stats/progress/scan_errors` 的形式持续把 arena 改动投递给上游。整个模型兼顾确定性（BFS 序决定展示顺序）、可测试性（golden 快照与回放）以及大目录下的可扩展性（后台 worker + 增量上推）。