# 目录引擎 (ai-dir)

<cite>
**本文引用的文件**   
- [lib.rs](file://engine/ai-dir/src/lib.rs)
- [align.rs](file://engine/ai-dir/src/align.rs)
- [filter.rs](file://engine/ai-dir/src/filter.rs)
- [quick.rs](file://engine/ai-dir/src/quick.rs)
- [cache.rs](file://engine/ai-dir/src/cache.rs)
- [execute.rs](file://engine/ai-dir/src/execute.rs)
- [merge3way.rs](file://engine/ai-dir/src/merge3way.rs)
- [Cargo.toml](file://engine/ai-dir/Cargo.toml)
- [session/tests.rs](file://engine/ai-dir/src/session/tests.rs)
- [sync.rs](file://engine/ai-dir/src/sync.rs)
- [compare.rs](file://engine/ai-dir/src/compare.rs)
- [verdict.rs](file://engine/ai-dir/src/verdict.rs)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心数据模型：DirModel 与 Arena + Delta](#核心数据模型dirmodel-与-arena--delta)
4. [架构总览](#架构总览)
5. [关键组件详解](#关键组件详解)
6. [依赖分析](#依赖分析)
7. [性能注意事项](#性能注意事项)
8. [故障排查](#故障排查)
9. [结论](#结论)
10. [附录：调用示例](#附录调用示例)

### 简介

`ai-dir` 是 ai-compare 的目录比较内核（M03）。它不负责前端界面，也不直接发起网络协议请求，而是围绕 **两个虚拟文件系统根** 提供确定性的目录差异结果、过滤器求值、内容校验缓存、同步操作计划，以及三路文件夹合并的数据层。

它的职责可以概括为五个方面：

| 职责 | 入口类型 | 主要实现位置 |
|---|---|---|
| 两树扫描、按名对齐与快速判等 | `scan`、`DirNode`、`QuickTest` | [`lib.rs`](file://engine/ai-dir/src/lib.rs)、[`align.rs`](file://engine/ai-dir/src/align.rs)、[`quick.rs`](file://engine/ai-dir/src/quick.rs) |
| 名称过滤与其他条件过滤 | `NameFilter`、`OtherFilter` | [`filter.rs`](file://engine/ai-dir/src/filter.rs) |
| CRC 内容与 LRU/SQLite 缓存 | `HashCache`、`content_same` | [`cache.rs`](file://engine/ai-dir/src/cache.rs)、[`compare.rs`](file://engine/ai-dir/src/compare.rs) |
| 同步状态机与 operate 计划 | `plan_operations`、`SyncStrategy`、`ExecuteReport` | [`sync.rs`](file://engine/ai-dir/src/sync.rs)、[`execute.rs`](file://engine/ai-dir/src/execute.rs) |
| 三路合并数据层 | `scan_merge` → `plan_merge` → `run_folder_merge` | [`merge3way.rs`](file://engine/ai-dir/src/merge3way.rs) |

仓库说明文档把这一层定位在 P2；同时为 P6 的文件执行链路、P8 的调度策略和文件夹三路合并预留了扩展点，并通过 `ai-protocol`、`ai-vfs`、`ai-core` 三个包建立稳定边界。

本节不直接分析具体源码行，因此不需要小节来源。

### 项目结构

`engine/ai-dir` 以能力为中心划分模块，而不是按分层或按客户端划分：

```mermaid
graph TB
    A["工程入口<br/>Cargo.toml"] --> B["公共 API 与 arena 模型<br/>lib.rs"]
    A --> C["名称对齐器<br/>align.rs"]
    A --> D["通配符与名称过滤<br/>filter.rs"]
    A --> E["快速测试全集<br/>quick.rs"]
    A --> F["CRC 内容与统计哈希缓存<br/>cache.rs"]
    A --> G["文件操作执行层<br/>execute.rs"]
    A --> H["三路合并数据层<br/>merge3way.rs"]
    B --> I["会话模型<br/>session/"]
    B --> J["判定与统计汇总<br/>verdict.rs"]
    B --> K["内容比较工具<br/>compare.rs"]
    B --> L["同步计划与策略<br/>sync.rs"]
    F --> M["ai-vfs 虚拟文件系统"]
    N["ai-protocol 协议 DTO"] --> B
    O["ai-core 规则与重要性模型"] --> B
```

这张图只表达模块分组关系，不是代码级类图，因此不提供图表来源。

`Cargo.toml` 声明本库对外暴露的能力包括：扫描、对齐、快速测试、过滤器、CRC 内容比较、惰性后台扫描、同步 operate 计划。运行时依赖 `ai-protocol`、`ai-core`、`ai-vfs`、`thiserror`、`tokio`；可选持久缓存通过带 `bundled` 特性的 rusqlite 打开 SQLite，避免强绑定系统 sqlite3。

**小节来源**
- [Cargo.toml:1-23](file://engine/ai-dir/Cargo.toml#L1-L23)
- [lib.rs:1-50](file://engine/ai-dir/src/lib.rs#L1-L50)

### 核心数据模型：DirModel 与 Arena + Delta

#### DirNode 的内存布局

`DirNode` 是 arena 中的单个节点。arena 本身是一个 `Vec<DirNode>`，根固定为索引 0；其余节点按 BFS 序插入，父先于子、同层名字典序更稳定。

| 字段 | 语义 | 对内存的影响 |
|---|---|---|
| `rel_path` | POSIX 风格的相对路径；根为空串 | 字符串对象占用 heap |
| `name` | 当前目录项基名 | 小目录通常由 short string / inline buffer 承载 |
| `kind` | `EntryKind::Dir` 或文件 | `u8` |
| `left` / `right` | 两侧元数据，侧不存在时为 `None` | 每侧 `Option<SideInfo>` |
| `right_rel` | 异名配对时右侧真实相对路径 | `Option<String>`，同源时为 `None` |
| `status` | 聚合后的 `DirEntryStatus` | `u8` |
| `parent` | 父节点下标，根为 `None` | `Option<NodeId>` |
| `children` | 子节点 id 列表 | `Vec<NodeId>`，未展开目录为空 |
| `expanded` | 是否已执行过 list_dir | `bool` |
| `aligned_with` | 手动对齐的非同名标记 | `Option<NodeId>` |
| `absorbed_by` | 被配对吸收后不再独立成行 | `Option<NodeId>` |
| `scan_failed` | 权限、IO、类型冲突导致的扫描受阻 | `bool` |

从数据结构角度看，arena 是 **ID + 相邻关系 + 顺序** 的组合：数组下标既是地址，也是 BFS 编号，这使自底向上聚合只需要倒序遍历一遍数组，时间复杂度为 O(N)，空间开销接近连续内存访问模式。

#### 两树扫描与 Delta 产出

`scan` 并不返回最终行视图，而是返回 `DirScanResult`，包含 arena 与 `DirStats`。真正的 UI 增量语义位于 session 层：`DirModel` 用 delta 表达 upsert、remove、phase 变化，并把 `arena[id]` 转换为 `DirRow`。`lib.rs` 提供的辅助函数承担这部分桥接：

- `rows_from_arena`：跳过根与被吸收节点，产出协议行；`id` 取 `rel_path`，`left_path` 和 `right_path` 分别指向左侧真实路径与右侧真实路径。
- `aggregate_all`：逆 arena 序遍历，保证子先更新；只对“两侧都存在且已展开”的目录重新计算状态。
- `aggregate_children`：把未知、差异或孤立项上推为 `DirDiff`；存在读取失败的子项优先记为 `Unknown`。
- `compute_stats`：按行状态累加总数、相同项、快速差异、内容差异、相似、左右孤立和目录差异。

`DirScanError` 把根路径不存在、取消、VFS 错误和内容比较失败统一暴露给上层；根不存在会单独包装成 `RootNotFound { side, path }`，便于区分“一边没有目录”和“其他 IO 异常”。

**小节来源**
- [lib.rs:80-140](file://engine/ai-dir/src/lib.rs#L80-L140)
- [lib.rs:141-200](file://engine/ai-dir/src/lib.rs#L141-L200)
- [lib.rs:201-320](file://engine/ai-dir/src/lib.rs#L201-L320)
- [lib.rs:321-430](file://engine/ai-dir/src/lib.rs#L321-L430)
- [lib.rs:431-534](file://engine/ai-dir/src/lib.rs#L431-L534)

### 架构总览

目录引擎的运行可以拆成一条“只读路径”和两条“写入路径”：

| 路径 | 输入 | 输出 | 是否修改 VFS |
|---|---|---|---|
| 比较 | 左右 `VfsPath`、`CompareCriteria`、名称对齐器 | arena、`DirStats`、`DirRow` | 否 |
| 同步操作 | `DirRow`、预设或自定义策略 | `FileOp` 批次 + `ExecuteReport` | 是 |
| 三路合并 | base/left/right 根 | MergeNode arena、合并计划、执行报告 | 按需执行 |

```mermaid
graph TB
    Client["ui 或 engine 调用方"] --> Scan["scan<br/>对齐 + 判等 + 聚合"]
    Client --> SyncPlan["plan_operations / plan_with_strategy"]
    Client --> MergeScan["scan_merge"]

    Scan --> Arena["arena + DirStats"]
    Scan --> Rows["rows_from_arena<br/>Delta / 行视图"]

    SyncPlan --> FileOps["FileOp 批次"]
    FileOps --> Exec["execute_ops / execute_ops_scoped"]
    Exec --> Vfs["VfsProvider 写路径"]

    MergeScan --> PlanMerge["plan_merge"]
    PlanMerge --> FileOps
    PlanMerge --> MergeRows["MergeNode rows()"]
    MergeRows --> RunMerge["run_folder_merge"]
    RunMerge --> Vfs
```

这张图展示的是组件间的职责边界；其中 `execute` 部分只消费 `FileOp`，实际文件系统调用仍在 ai-vfs 内部完成。因此图示中的“write path”在本模块中体现为 `execute_one` 与 `execute_scoped_step` 对 VFS 的调用点。

**小节来源**
- [lib.rs:201-320](file://engine/ai-dir/src/lib.rs#L201-L320)
- [execute.rs:201-260](file://engine/ai-dir/src/execute.rs#L201-L260)
- [merge3way.rs:260-360](file://engine/ai-dir/src/merge3way.rs#L260-L360)

### 关键组件详解

#### 1. 对齐与快速测试

##### 对齐模型

对齐器共享同一契约：输入两侧的目录条目已经按名字典序排序，输出的配对序列按键字典序，并且左右全部条目恰好各出现一次。`ByNameAligner`、`CaseFoldAligner`、`PatternAligner` 都复用 `build_pairs`，只是键函数不同：

```mermaid
flowchart TD
    Start["左侧与右侧已排序条目"] --> LeftMap["左 key → 下标列表"]
    Start --> RightMap["右 key → 下标列表"]
    LeftMap --> Keys["三侧 key 的并集"]
    RightMap --> Keys
    Keys --> Zip["同名组内按序 zip"]
    Zip --> Pairs["AlignedPair：<br/>left/right 下标 + name"]
    Pairs --> End["按 key 字典序输出"]
```

**图表来源**
- [align.rs:25-75](file://engine/ai-dir/src/align.rs#L25-L75)

`ByNameAligner` 使用原始文件名作为 key；`CaseFoldAligner` 允许忽略大小写、忽略扩展名，并对 Latin 常见重音字符做近似折叠；`PatternAligner` 则在基础对齐之后，对未配对项再按掩码表尝试覆盖匹配。

`;` 多模式、前导 `-` 排除、尾随 `/` 或 `\` 目录限定、`p\f` 锚定、`.\\f` 基文件夹、`...\\f` 任意深度后缀，都由 `MaskRule` 解析，并由 `wildcard_match` 实现 `?`、`*`、`[az]`、`[a-z]`、`[!az]` 与 `[[]` 字面量语义。

##### QuickTest 的判定顺序

快速测试是 `file_verdict` 的第一道门槛，其判断顺序直接影响后续是否发生磁盘 IO：

```mermaid
flowchart TD
    S["size/mtime/name/stat"] --> Size{"size 不同<br/>且非 rules-based"}
    Size -->|是| DiffSize["QuickDiffReason::Size"]
    Size -->|否| Case{"开启 compare_case<br/>且仅大小写不同"}
    Case -->|是| DiffCase["QuickDiffReason::Case"]
    Case -->|否| Attrs{"compare_attributes 开启"}
    Attrs -->|不同| DiffAttr["QuickDiffReason::Attributes"]
    Attrs -->|否| Unix{"unix_meta 开启"}
    Unix -->|不同| DiffUnix["QuickDiffReason::UnixMeta"]
    Unix -->|相同或关闭| Mtime{"mtimes_match"}
    Mtime -->|相同| Mode{"content_compare"}
    Mode -->|Always| Need["NeedContent"]
    Mode -->|Never 或其他| Same["Same"]
    Mtime -->|不同| Never{"content_compare = Never"}
    Never -->|是| DiffMtime["QuickDiffReason::Mtime"]
    Never -->|否| Need
    DiffSize --> Done["QuickOutcome"]
    DiffCase --> Done
    DiffAttr --> Done
    DiffUnix --> Done
    Need --> Done
    Same --> Done
    DiffMtime --> Done
```

**图表来源**
- [quick.rs:80-145](file://engine/ai-dir/src/quick.rs#L80-L145)

mtime 容差按秒转换回毫秒，DST 检查精确的 `HOUR_MS`，时区检查则是整小时倍数。只有 `QuickOutcome::NeedContent` 才会交给 `resolve_content` 进入 crc32 或 rules-based 内容比较。

注意 `rules_based` 与 `ContentCompareMode` 的交互：即使采用规则内容比较，size 不同时仍可能提前判异，因为属性、大小写和 Unix 元数据的差异比内容本身更具确定性。

**小节来源**
- [align.rs:1-200](file://engine/ai-dir/src/align.rs#L1-L200)
- [align.rs:201-402](file://engine/ai-dir/src/align.rs#L201-L402)
- [quick.rs:1-150](file://engine/ai-dir/src/quick.rs#L1-L150)
- [quick.rs:151-380](file://engine/ai-dir/src/quick.rs#L151-L380)
- [filter.rs:1-130](file://engine/ai-dir/src/filter.rs#L1-L130)
- [filter.rs:201-410](file://engine/ai-dir/src/filter.rs#L201-L410)

#### 2. 过滤器引擎侧求值

`filter.rs` 负责“引擎如何决定哪些条应当参与比较”，这是 ui 显示过滤的前置约束。`NameFilter` 处理四列表语法，并把分号内的多个掩码段统一转为 `MaskRule`。

评估顺序是理解这个模块的关键：

1. 若某目录祖先命中 exclude 目录掩码，整棵子树剪枝，`dir_pruned` 为真。
2. 文件自身命中 exclude 文件掩码则拒绝。
3. 如果没有 include 规则，所有未被排除的文件都纳入。
4. 若文件自身命中 include 文件掩码，或通过祖先目录命中 include 目录掩码，则通过。

`dir_visible` 用于显示层：有 include 约束时，只有“自身为 include 目标或其祖先到根的路径命中 include 目录掩码”的行才可见；被 exclude 目录剪枝的行不可见。

`OtherFilter::allows` 还承担非名称条件求值，例如 protected OS 文件、mtime 区间、size 区间、DOS 属性白名单/黑名单、Unix 设备类型字母，以及最多 1MB 范围的字节包含搜索。

```mermaid
flowchart TD
    Entry["目录条目 segments"] --> ExcludeDir{"祖先命中 exclude 目录？"}
    ExcludeDir -->|是| Pruned["dir_pruned = true"]
    ExcludeDir -->|否| ExclFile{"命中 exclude 文件掩码？"}
    ExclFile -->|是| Reject["不允许参与比较"]
    ExclFile -->|否| HasInclude{"是否有 include 规则"}
    HasInclude -->|无| Allow["Allow"]
    HasInclude -->|有| SelfOrAncestor{"文件或祖先目录命中 include？"}
    SelfOrAncestor -->|是| Allow
    SelfOrAncestor -->|否| Reject
    Reject --> Other["OtherFilter::allows 继续求值"]
```

**图表来源**
- [filter.rs:201-410](file://engine/ai-dir/src/filter.rs#L201-L410)

**小节来源**
- [filter.rs:1-130](file://engine/ai-dir/src/filter.rs#L1-L130)
- [filter.rs:201-631](file://engine/ai-dir/src/filter.rs#L201-L631)

#### 3. CRC 内容比较与 LRU/SQLite 缓存

`cache.rs` 维护 `(path, size, mtime_ms, algo) -> crc32` 的映射。其失效规则非常明确：**键不匹配就失效**。如果同一个 path 下一次 stat 出不同 size 或不同 mtime，旧记录会被移出 HashMap，新版本通过 `INSERT ... ON CONFLICT DO UPDATE` 替换。

| 层次 | 命中率 | 失效方式 | 可预测性 |
|---|---|---|---|
| 内存 LRU | 进程内多次扫描与后台 worker 复用 | size/mtime 变化、显式 invalidate、满容量驱逐 | 完全本地 |
| SQLite 落盘 | 进程重启后可命 | 主键变更、显式 `invalidate(path)`、文件被外部改写但 mtime 不变 | 跨会话一致，接受 BC 已知风险 |

内存实现使用单调递增的 `clock` 记录最近使用时间；达到 4096 条上限时，线性扫描选择 `used` 最小者驱逐。虽然淘汰是 O(n)，但在 4096 级别下代价可控，也比维护双端队列更简单可靠。

SQLite 建表语句把 `path`、`size`、`mtime_ms`、`algo` 组成主键，写入时带上 `updated_at`；get 先从内存查，再查数据库，命中后才回填内存。这样正常路径只需一次锁；缓存未命中时的额外落盘失败也不会破坏正确性。

```mermaid
stateDiagram-v2
    [*] --> MemLookup
    MemLookup --> Hit : "size 与 mtime 匹配"
    MemLookup --> DbLookup : "内存未命中"
    DbLookup --> Hit : "key 命中并回填内存"
    DbLookup --> Miss : "数据库无对应行"
    Hit --> Put : "下次写入"
    Miss --> Put
    Put --> UpdateKey : "size 或 mtime 变化"
    Put --> SameKey : "键相同"
    UpdateKey --> Evict : "内存已满且为新键"
    Evict --> Insert
    SameKey --> Insert
    Insert --> [*]
    Put --> Invalidate : "显式路径失效"
    Invalidate --> [*]
```

**图表来源**
- [cache.rs:1-150](file://engine/ai-dir/src/cache.rs#L1-L150)
- [cache.rs:151-264](file://engine/ai-dir/src/cache.rs#L151-L264)

需要特别注意的是，缓存不能代替正确性检查。当外部程序改变了文件内容但没有改变 mtime 时，缓存会返回旧 crc32；模块注释与 ADR-004 约定明确接受该风险，并把显式失效 API 留给会话或上游协调。

**小节来源**
- [cache.rs:1-100](file://engine/ai-dir/src/cache.rs#L1-L100)
- [cache.rs:100-264](file://engine/ai-dir/src/cache.rs#L100-L264)

#### 4. 同步状态机：5 种预设、自定义策略、operate 计划与执行链路

同步的数据层面分为三段：

| 阶段 | 输入 | 输出 | 副作用 |
|---|---|---|---|
| 计划生成 | `DirRow` 列表、`SyncPreset`、自定义 `SyncRule`、选中集合 | `PlannedOperation` | 否 |
| 策略修正 | 基础计划、行列表、`SyncStrategy` | 去冲突/合并/保留无关操作 | 否 |
| 执行 | `FileOp` 批次、`ExecuteOptions`、进度与取消令牌 | `ExecuteReport` | 可能修改 VFS |

##### 五种预设

`plan_operations` 根据行状态与 `SyncPreset` 映射到 `PlannedOpKind`：

| 预设 | LeftOnly | OnlyRight | ContentDiff | QuickDiff | Similar | Orphan | 行为要点 |
|---|---|---|---|---|---|---|---|
| `MirrorLeftToRight` | — | 复制右→左 | — | — | — | — | 单向镜像左为主 |
| `UpdateLeftToRight` | — | 复制左→右 | 复制左→右 | 复制左→右 | 复制左→右 | — | 向右更新 |
| `MirrorRightToLeft` | 复制右→左 | — | — | — | — | — | 单向镜像右为主 |
| `UpdateRightToLeft` | 复制右→左 | — | 复制右→左 | 复制右→左 | 复制右→左 | — | 向左更新 |
| `UpdateBoth` | 删除 | 删除 | 三方判定 | 三方判定 | 三方判定 | — | 双向清理与同步 |

当 `SyncPreset` 为 `None` 时，引擎退回自定义 `SyncRule`；此时若没有任何行匹配任何规则，`plan_operations` 返回空计划。这意味着 **计划为空不等于“没有差异”**，调用方必须根据 `DirRow` 或 `SyncRequest` 自身决定是否提示用户。

```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant Plan as "plan_operations"
    participant Strategy as "apply_strategy"
    participant Exec as "execute_ops"
    participant Vfs as "VfsProvider"

    Caller->>Plan: DirRow + preset + rules + selection
    Plan-->>Caller: PlannedOperation 列表
    Caller->>Strategy: apply_strategy(计划，行，strategy)
    Strategy-->>Caller: 去冲突/合并后的计划
    Caller->>Exec: execute_ops(ops, dry_run?, progress, cancel)
    loop 每个 FileOp
        Exec->>Exec: sanitize_rel + 源/目标存在性检查
        Exec->>Vfs: stat / mkdir / copy / remove / rename
        Vfs-->>Exec: StatInfo / Result
        Exec-->>Caller: OpResult{Succeeded|Failed|Skipped}
    end
    Exec-->>Caller: ExecuteReport
```

**图表来源**
- [sync.rs:21-180](file://engine/ai-dir/src/sync.rs#L21-L180)
- [execute.rs:201-360](file://engine/ai-dir/src/execute.rs#L201-L360)

##### execute 的部分成功语义

`execute_ops` 逐项执行，不会因某一项失败而中断后续项。每一项的结果进入 `succeeded`、`failed`、`skipped` 三张清单之一：

- `Succeeded`：命令真正落盘成功。
- `Failed`：源/目标校验失败、VFS 写入失败、符号链接逃逸防护拒绝等。
- `Skipped`：`dry_run` 下不写盘的校验通过项，或批间检查到取消。

`ExecuteReport::will_execute` 是 `dry_run` 语义的别名，返回已成功项；由于 dry_run 下的成功表示“校验通过”，UI 可用它生成确认清单。`is_all_ok` 只看 `failed` 是否为空——这与 `cancelled` 分开保存，让调用方能区分“有人主动取消”和“有命令失败”。

相对路径护栏是所有可写操作的前置条件：拒绝空路径、绝对路径、反斜杠分隔符、空路径段和 `.`、`..` 段。通过后，VfsPath 的词法拼接不应逃出根目录。

**小节来源**
- [sync.rs:21-180](file://engine/ai-dir/src/sync.rs#L21-L180)
- [sync.rs:294-376](file://engine/ai-dir/src/sync.rs#L294-L376)
- [execute.rs:1-85](file://engine/ai-dir/src/execute.rs#L1-L85)
- [execute.rs:201-360](file://engine/ai-dir/src/execute.rs#L201-L360)

#### 5. 文件夹三路合并：scan_merge → plan_merge → run_folder_merge

三路合并的数据层遵循 “扫描分类 → 生成计划 → 复用 execute 执行” 的分层：

```mermaid
flowchart TD
    Start["base/left/right 三个根"] --> Scan["scan_merge"]
    Scan --> Walk["walk 递归构建 MergeNode arena"]
    Walk --> Align["align3：三侧键字典序 + 同位 zip"]
    Align --> Classify["classify_file：最多两次 crc32 比较"]
    Classify --> Agg["aggregate 自底向上 row_state 与 category"]
    Agg --> Stats["summarize MergeScanStats"]
    Stats --> Rows["rows() → DirMergeRow"]
    Rows --> Plan["plan_merge：MergeDecision → PlannedOperation/FileOp"]
    Plan --> Run["run_folder_merge：组装 FileOp 批次"]
    Run --> Execute["execute_ops / execute_ops_with_roots"]
```

**图表来源**
- [merge3way.rs:260-420](file://engine/ai-dir/src/merge3way.rs#L260-L420)
- [merge3way.rs:600-820](file://engine/ai-dir/src/merge3way.rs#L600-L820)

`AlignTriple` 的 key 函数可以通过 `crate::align_key` 扩展，从而支持三路大小写折叠、忽略扩展名等场景；同一 zipping 规则也适用于两侧对齐。

`classify_file` 尽量复用 `content_same`，并使用 `ContentHashMode::Crc`。三路文件的比较策略是“短路 + 最少比较”：

| base/left/right | 首次比较 | 结果 |
|---|---|---|
| 都有 | b vs l | 相等再比 b vs r；否则比 b vs r 或 l vs r |
| 缺 right | b vs l | 相等即 `DeletedRight`，否则 `Conflict` |
| 缺 left | b vs r | 相等即 `DeletedLeft`，否则 `Conflict` |
| 缺 base | l vs r | 相等为 `BothSame`，否则 `Conflict` |
| 单侧或仅 base | — | 直接 `LeftOnly`、`RightOnly`、`BaseOnly` |

`MergeRowState` 与 `MergeCategory` 的映射不是 1:1：`Auto` 是多种“可自动处理”分类的集合，`Orphan` 涵盖单侧或双侧均删除的情况。目录聚合时冲突最严重：

```
Conflict > Orphan > Auto > Same
```

类型冲突（同名的 file ↔ dir）直接成为叶级 `Conflict`，不再下钻子树。`rows()` 会把 arena 展成 `DirMergeRow`，提供父 rel 路径、depth、`conflict_leaf` 等 UI 友好信息。

关于部分成功报告：`run_folder_merge` 不走 `planned_merge` 的直接执行，而是把三路合并决策转换为 `FileOp` 批次后交给现有 execute 层。因此其失败、跳过与取消语义与 `execute_ops` 一致，`ExecuteReport` 仍是唯一的聚合出口。

**小节来源**
- [merge3way.rs:1-200](file://engine/ai-dir/src/merge3way.rs#L1-L200)
- [merge3way.rs:201-420](file://engine/ai-dir/src/merge3way.rs#L201-L420)
- [merge3way.rs:420-656](file://engine/ai-dir/src/merge3way.rs#L420-L656)
- [merge3way.rs:657-900](file://engine/ai-dir/src/merge3way.rs#L657-L900)

### 依赖分析

```mermaid
graph LR
    AiDir["ai-dir"] --> Proto["ai-protocol<br/>DirRow / PlannedOp / CompareCriteria"]
    AiDir --> Vfs["ai-vfs<br/>VfsProvider / VfsPath / StatInfo / dos_attr"]
    AiDir --> Core["ai-core<br/>ImportanceOptions / 内容算法"]
    AiDir --> This["thiserror"]
    AiDir --> Tokio["tokio"]
    AiDir --> Sqlite["rusqlite:bundled"]
```

**图表来源**
- [Cargo.toml:9-23](file://engine/ai-dir/Cargo.toml#L9-L23)

| 方向 | 依赖 | 耦合强度 | 说明 |
|---|---|---|---|
| 入 | `ai-protocol` | 中 | 协议 DTO 是 arena 行、计划操作、比较条件的公共接口 |
| 入 | `ai-core` | 中 | 内容比较的模式和规则重要性选项 |
| 入 | `ai-vfs` | 高 | 扫描、stat、read_range、list_dir、mkdir、remove 全部经过抽象 |
| 出 | 执行层 | 高 | `execute_ops` 是外部对 ai-dir 写入能力的唯一受控出口 |
| 出 | merge3way | 中 | 三路合并生成计划与 FileOp，但不绕过 execute |
| 出 | sync | 低 | 数据层与策略解耦；P8 的调度扩展通过 `SyncStrategy` |

值得注意的是，`sync.rs` 与 `execute.rs` 之间的耦合是“计划产物 + FileOp”，而不是具体命令分发逻辑。这使 `plan_operations` 可以独立验证，而 `execute_ops` 也可以被右键菜单、批量操作和其他调用方复用。

**小节来源**
- [Cargo.toml:1-23](file://engine/ai-dir/Cargo.toml#L1-L23)
- [execute.rs:201-260](file://engine/ai-dir/src/execute.rs#L201-L260)
- [sync.rs:294-376](file://engine/ai-dir/src/sync.rs#L294-L376)

### 性能注意事项

以下建议来自本模块已实现的行为，不是新增实现的承诺。

| 关注点 | 现状 | 优化建议 |
|---|---|---|
| 扫描复杂度 | arena 按 BFS 构建，聚合为 O(N)；对齐为 O(L+R) 或 O(B+L+R) | 避免重复分配 key；大规模下优先考虑一次性排序 |
| 名称匹配 | `wildcard_match` 含回溯分支，但对单次 basename 很轻 | 高频 include/dir 规则建议在会话层缓存已解析规则 |
| mtime 比较 | O(1)，仅算术与常量比较 | 保持当前设计 |
| 内容比较 | NeedContent 才触发；CRC 走 `HashCache` | large files 优先走 SQLite 持久缓存 |
| 内存 LRU | 容量 4096；淘汰为 O(n) | 对超大缓存应改用 `indexmap` 或双端队列实现 |
| SQLite | 健主键覆盖更新，WAL 模式 | 高并发写入应合并 flush；查询走 `get` 的内存优先路径 |
| 目录聚合 | 逆序一次遍历 | 不要边 scan 边 aggregate；先收集 arena 再聚合 |
| 三路合并分类 | 每种三方存在性组合只做最少必要比较 | 若 base 侧大量重复，可复用 base 的 crc 结果 |

`HashCache::put` 的 SQLite 写入失败被静默忽略，这是有意为之：缓存只影响性能，不影响比较正确性。同样地，`AggregateChildren` 把 `Unknown` 上推到父目录，宁可报“无法判断”也不误报 `DirSame`。

### 故障排查

| 现象 | 首选检查点 | 相关 API |
|---|---|---|
| 根不存在报错 | 确认两侧都是目录且路径可达 | `DirScanError::RootNotFound` |
| 目录显示 Unknown 但子文件看似正常 | 检查 `scan_failed` 上推与 `Unknown` 传播 | `aggregate_children` |
| 大小写不同的文件没被识别 | 确认对齐模式和 `compare_case` 是否启用 | `CaseFoldAligner`、`QuickTest::verdict` |
| DOS 属性差异没生效 | 检查 `attribute_letters` 与 `compare_attributes` | `QuickTest::new` |
| Unix 模式没有比较 | 两侧 `unix_mode` 必须都不为 None | `QuickTest::verdict`、`OtherFilter` |
| mtime 被判为相同 | 检查秒容差、`ignore_dst_hour`、`ignore_tz_hour` | `mtimes_match` |
| 缓存未命中 | 检查 path、size、mtime_ms、algo 是否完全相同 | `HashCache::get` |
| 缓存陈旧 | 外部改动未改 mtime；显式调用 `invalidate` | `HashCache::invalidate` |
| SQLite 失效无效 | 键是 `(path, size, mtime_ms, algo)` | `HashCache::open_sqlite` |
| 同步计划为空 | 没有行匹配 preset 或自定义规则 | `plan_operations` |
| execute 报告 cancelled | 批间检查到取消标志 | `execute_ops` |
| 删除目录后仍有残留 | scoped 模式下未列出子项不会被递归删除 | `execute_scoped_step` |
| 三路合并漏掉冲突目录 | 检查 `row_state` 是否为 Conflict 或 Orphan | `aggregate`、`worse_state` |

本节是通用排查指引，不对应单一源码片段，因此不附加小节来源。

### 结论

`ai-dir` 的核心价值在于把目录比较拆成一组可按粒度复用的子系统：arena 表示树形差异，`QuickTest` 屏蔽多数不含磁盘访问的快速判定，`HashCache` 让 crc32 比较跨调用稳定复用，`NameFilter` 和 `OtherFilter` 集中实现 FR-DIR 的过滤矩阵，`plan_operations` 和 `SyncStrategy` 把“怎么同步”和“怎么执行”分开，`merge3way.rs` 在三路场景沿用同一协议形态但引入独立的 diff3 分类与合并计划。

设计上的几个强约束值得保持：

1. arena 顺序和 BFS 编号保证了确定性与原地聚合。
2. 对齐契约要求“输入有序、输出全覆盖”，避免遗漏单侧条目。
3. 缓存只加速，从不伪造正确性。
4. 同步计划的空结果必须由调用方解释为“未产生计划”，而非“无需同步”。
5. execute 层是写入的唯一安全边界，护栏与部分成功语义必须在每条外部调用链上复用。

### 附录：调用示例

以下内容给出高层调用流程。代码细节请通过下列路径查阅。

#### quick 用例结构

典型用法是：创建 `QuickTest`、准备左右 `StatInfo`、传入对齐后文件名、读取 `QuickOutcome`，再把 `NeedContent` 路由到 `resolve_content`。测试文件覆盖了 size 差异、mtime 容差/DST/时区、大小写开关、DOS 属性掩码、Unix 元数据门控、rules-based 前置检查和 `Always` 强制复核。

**参考路径**
- [`quick.rs:60-145`](file://engine/ai-dir/src/quick.rs#L60-L145)
- [`quick.rs:146-210`](file://engine/ai-dir/src/quick.rs#L146-L210)
- [`quick.rs:210-380`](file://engine/ai-dir/src/quick.rs#L210-L380)

#### scan_merge / plan_merge / run_folder_merge 调用结构

一个完整三路合并流程通常是：

1. 用 `scan_merge` 得到 `MergeScanResult`。
2. 调用 `rows()` 得到协议行供 UI。
3. 将用户在冲突行上的 `MergeDecision` 转给 `plan_merge`。
4. `plan_merge` 产出计划与 FileOp 批次。
5. `run_folder_merge` 通过 execute 层执行并返回 `ExecuteReport`。

**参考路径**
- [`merge3way.rs:260-360`](file://engine/ai-dir/src/merge3way.rs#L260-L360)
- [`merge3way.rs:361-420`](file://engine/ai-dir/src/merge3way.rs#L361-L420)
- [`merge3way.rs:600-656`](file://engine/ai-dir/src/merge3way.rs#L600-L656)
- [`merge3way.rs:657-900`](file://engine/ai-dir/src/merge3way.rs#L657-L900)

#### 会话层集成

session 测试展示了 `DirModel::open` 的惰性行为：顶层立即可用，后台 worker 完成剩余扫描，expand 返回新增行，过滤变更后触发重扫并用 `removals` 清除旧行，取消后 worker 应在限时内退出。它还覆盖了按 `SyncPreset::MirrorLeftToRight` 生成计划的路径，可作为自定义规则扩展的对照实现。

**参考路径**
- [`session/tests.rs:1-80`](file://engine/ai-dir/src/session/tests.rs#L1-L80)
- [`session/tests.rs:80-180`](file://engine/ai-dir/src/session/tests.rs#L80-L180)
- [`session/tests.rs:181-300`](file://engine/ai-dir/src/session/tests.rs#L181-L300)
- [`session/tests.rs:380-420`](file://engine/ai-dir/src/session/tests.rs#L380-L420)
- [`session/tests.rs:840-860`](file://engine/ai-dir/src/session/tests.rs#L840-L860)
- [`session/tests.rs:1250-1300`](file://engine/ai-dir/src/session/tests.rs#L1250-L1300)