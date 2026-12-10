# 文件夹三路合并数据层（scan_merge → plan_merge → run_folder_merge）

<cite>
**本文引用的文件**
- [merge3way.rs](file://engine/ai-dir/src/merge3way.rs)
- [align.rs](file://engine/ai-dir/src/align.rs)
- [lib.rs](file://engine/ai-dir/src/lib.rs)
- [execute.rs](file://engine/ai-dir/src/execute.rs)
- [sync.rs](file://engine/ai-dir/src/sync.rs)
- [compare.rs](file://engine/ai-dir/src/compare.rs)
- [DirMergeCategory.ts](file://ui/src/protocol/generated/DirMergeCategory.ts)
- [DirMergeRow.ts](file://ui/src/protocol/generated/DirMergeRow.ts)
- [DirMergeScanResult.ts](file://ui/src/protocol/generated/DirMergeScanResult.ts)
- [DirMergePlanResult.ts](file://ui/src/protocol/generated/DirMergePlanResult.ts)
- [DirMergeScanStats.ts](file://ui/src/protocol/generated/DirMergeScanStats.ts)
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

本文件面向 ai-dir 的**文件夹三路合并数据层**。该数据层围绕 base / left / right 三侧目录树，提供从“扫描对齐”到“分类决策”，再到“合并计划生成”与“执行批次组装”的完整链路。模块位于 `engine/ai-dir/src/merge3way.rs`，通过 `pub use merge3way::{...}` 在 `engine/ai-dir/src/lib.rs` 中对外暴露，并与 UI 协议中的 `DirMerge*` TypeScript 类型保持一一对应。

关键设计约定：

- 三路对齐复用同一套键构造 + 名表 + 按序 zip 实现，保证同名多重出现时平铺语义一致。
- 叶级 diff3 分类以 CRC 内容比较为核心判据，类型冲突（file ↔ dir）直接升级为 `Conflict`，不再进入子树。
- 目录行着色口径采用 `MergeRowState` 的四态值，自底向上聚合取最重状态。
- `plan_merge` 是纯计划生成函数，不执行任何 I/O；实际修改由 `run_folder_merge` 通过现有 execute 层完成。
- 失败不会中断整批：已完成项继续记录，最终报告包含成功、失败、跳过三类明细及退出码约定来源。

## 项目结构

| 路径 | 职责 |
| --- | --- |
| `engine/ai-dir/src/merge3way.rs` | 三路对齐、扫描、分类、合并计划、执行批次组装 |
| `engine/ai-dir/src/align.rs` | 两侧对齐实现、对齐键、`ByNameAligner` 契约 |
| `engine/ai-dir/src/lib.rs` | 公共 API 重新导出，`MergeCategory`、`MergeRowState`、`scan_merge`、`plan_merge`、`run_folder_merge` 等 |
| `engine/ai-dir/src/compare.rs` | 内容相同性判定（含 `ContentHashMode::Crc`） |
| `engine/ai-dir/src/execute.rs` | `FileOp`、`ExecuteOptions`、`execute_ops_with_roots`、进度与取消 |
| `engine/ai-dir/src/sync.rs` | `BatchRunReport`、`BatchStats`、`OpRecord`、`RecordStatus` |
| `ui/src/protocol/generated/*` | Rust ↔ TS 类型桥接（`DirMergeRow`、`DirMergeCategory` 等） |

```mermaid
graph TB
    subgraph "数据层"
        align["align.rs<br/>NameAligner / build_pairs"]
        compare["compare.rs<br/>content_same + Crc"]
        merge3way["merge3way.rs<br/>align3 / scan_merge / classify / plan / exec"]
        lib["lib.rs<br/>对外重新导出"]
        execute["execute.rs<br/>FileOp / ExecuteOptions"]
        sync_mod["sync.rs<br/>BatchRunReport / BatchStats"]
    end

    subgraph "UI 协议"
        cat_ts["DirMergeCategory.ts"]
        row_ts["DirMergeRow.ts"]
        scan_ts["DirMergeScanResult.ts"]
        plan_ts["DirMergePlanResult.ts"]
    end

    align --> merge3way
    compare --> merge3way
    merge3way --> lib
    merge3way --> execute
    merge3way --> sync_mod
    lib --> row_ts
    lib --> cat_ts
    lib --> scan_ts
    lib --> plan_ts
```

**图表来源**
- [merge3way.rs:1-200](file://engine/ai-dir/src/merge3way.rs#L1-L200)
- [align.rs:1-80](file://engine/ai-dir/src/align.rs#L1-L80)
- [lib.rs:1-80](file://engine/ai-dir/src/lib.rs#L1-L80)

**章节来源**
- [merge3way.rs:1-200](file://engine/ai-dir/src/merge3way.rs#L1-L200)
- [lib.rs:1-120](file://engine/ai-dir/src/lib.rs#L1-L120)

## 核心组件

### 三路对齐 `align3(base, left, right, key)`

`align3` 是三路合并的对齐基元。其输入要求**每侧内部已按名字典序排序**，输出是一个按键字典序递增的 `AlignedTriple` 序列，且覆盖 base / left / right 三侧的全部条目。

主要行为：

- 分别把三个输入的 `(name, 原始下标)` 建为 `BTreeMap<String, Vec<u32>>`。
- 取三组键的并集，按键字典序遍历。
- 对每个键，计算三侧匹配数量 `n = max(len(base), len(left), len(right))`。
- 按位置 `i` 依次取出各侧下标；三者同时为 `None` 属于不可能分支。
- 输出 `AlignedTriple{name, base:Option<u32>, left:Option<u32>, right:Option<u32>}`。

其“同名 × 按序 zip”语义与两侧的 `ByNameAligner` / `build_pairs` 保持一致，因此平铺场景下可复用相同的匹配直觉。

| 特性 | 说明 |
| --- | --- |
| 输入前提 | 各侧按名字典序已排序 |
| 输出顺序 | 键字典序 |
| 是否覆盖全部 | 是，键集合为三方并集 |
| 重复名处理 | 同位置按序配对 |
| 时间复杂度 | O(n log n) 建表 + O(n) 归并，其中 n 为总条目数 |
| 空间复杂度 | O(n) 索引映射 |

**章节来源**
- [merge3way.rs:45-110](file://engine/ai-dir/src/merge3way.rs#L45-L110)
- [align.rs:25-75](file://engine/ai-dir/src/align.rs#L25-L75)

### 分类决策：`MergeCategory` 与叶子分类真值表

`MergeCategory` 表示单条三列对齐结果在叶子路径上的 diff3 分类。其取值覆盖了“存在性 × 内容关系”的全部组合，以及单侧孤立、双方均已删除等边界情况。

| 分类 | 含义 | 自动策略 | 行色 |
| --- | --- | --- | --- |
| `Same` | 三方同；或两侧同增且内容一致 | 目标即左侧则保持 | 暗（Same） |
| `LeftChanged` | 仅左改，右与 base 一致 | 取左 | 绿（Auto） |
| `RightChanged` | 仅右改 | 取右 | 绿（Auto） |
| `BothSame` | 两侧同改但彼此相等 | 目标非输出时保持 | 绿（Auto） |
| `DeletedRight` | 右侧删、左侧未改 | 自动跟随删除 | 绿（Auto） |
| `DeletedLeft` | 左侧删、右侧未改 | 自动跟随删除 | 绿（Auto） |
| `Conflict` | 互不相等、改删组合、类型冲突 | 人工 | 红（Conflict） |
| `LeftOnly` | 仅左侧存在 | 并入目标侧 | 灰（Orphan） |
| `RightOnly` | 仅右侧存在 | 并入目标侧 | 灰（Orphan） |
| `BaseOnly` | 仅 base 存在 | 两侧均视为删除 | 灰（Orphan） |

叶子分类通过 `classify_file` 实现，按存在性分五类情形调用 `same(...)`，而 `same` 使用 `content_same(..., ContentHashMode::Crc)` 进行三方同名内容的 CRC 判定。这样可以在 zip 与缓存支持下以较低代价判断等价。

```mermaid
flowchart TD
    Start(["叶子节点分类"]) --> Detect["检测 base / left / right 是否存在"]
    Detect --> AllThree{"三方都存在？"}
    AllThree -->|是| CompareBL["比较 base 与 left"]
    CompareBL --> BLEqual{"base == left？"}
    BLEqual -->|是| CompareBR["比较 base 与 right"]
    CompareBR --> BREqual{"base == right？"}
    BREqual -->|是| SameCat["Same"]
    BREqual -->|否| RightChangedCat["RightChanged"]
    BLEqual -->|否| CompareBR2["比较 base 与 right"]
    CompareBR2 --> BREqual2{"base == right？"}
    BREqual2 -->|是| LeftChangedCat["LeftChanged"]
    BREqual2 -->|否| CompareLR["比较 left 与 right"]
    CompareLR --> LREqual{"left == right？"}
    LREqual -->|是| BothSameCat["BothSame"]
    LREqual -->|否| ConflictCat["Conflict"]
    AllThree -->|否| CaseTwo{"仅两方存在？"}
    CaseTwo -->|b+l| BLCase["b==l？ DeletedRight 否则 Conflict"]
    CaseTwo -->|b+r| BRCase["b==r？ DeletedLeft 否则 Conflict"]
    CaseTwo -->|l+r| LRCase["l==r？ BothSame 否则 Conflict"]
    CaseTwo -->|否| OneSide{"仅一侧或仅 base？"}
    OneSide --> LeftOnlyCat["LeftOnly"]
    OneSide --> RightOnlyCat["RightOnly"]
    OneSide --> BaseOnlyCat["BaseOnly"]
```

**图表来源**
- [merge3way.rs:430-520](file://engine/ai-dir/src/merge3way.rs#L430-L520)

**章节来源**
- [merge3way.rs:120-195](file://engine/ai-dir/src/merge3way.rs#L120-L195)
- [merge3way.rs:430-520](file://engine/ai-dir/src/merge3way.rs#L430-L520)
- [compare.rs](file://engine/ai-dir/src/compare.rs)

### 目录行 `MergeRow` 与 `MergeRowState` 着色口径

`MergeNode` 同时承担“叶节点分类”和“目录聚合结果”两种角色：

- 叶子节点的 `category` 为真实分类。
- 目录节点的 `category` 为子树内最重的分类与自身存在性的叠加结果。
- `leaf` 字段标志“文件 / 类型冲突叶”，目录行的计划展开只作用于 `leaf == false` 的子目录。

`MergeRowState` 是视图着色口径：

- `Same`：三方一致（暗）。
- `Auto`：无冲突、可由分类自动决定（绿）。
- `Conflict`：需人工处理（红）。
- `Orphan`：孤立或未同步侧（灰）。

目录聚合规则为自底向上递归：

1. 先计算自身存在性对应的 `presence_cat`。
2. 将 `presence_cat` 与所有子节点的 `category` 求最小权重（`category_rank`），得到目录分类。
3. 子节点状态按 `Conflict > Orphan > Auto > Same` 提升；再用 `worse_state` 与自身状态取更重者。
4. 目录行最终写入 `category` 和 `row_state`。

```mermaid
flowchart TD
    RevStart(["逆序遍历 arena"]) --> SkipCheck{"目录且非根且非叶？"}
    SkipCheck -->|否| Next["继续"]
    SkipCheck -->|是| Presence["根据 base/left/right 计算 presence_cat"]
    Presence --> CatMin["用 presence_cat 与子 category 求最小 rank"]
    CatMin --> ChildState["子状态取 Conflict > Orphan > Auto > Same"]
    ChildState --> OwnState["presence_cat 转为 MergeRowState"]
    OwnState --> Worse["worse_state 取更重者"]
    Worse --> Write["写入 node.row_state 与 node.category"]
    Write --> Next
    Next --> End(["汇总完成"])
```

**图表来源**
- [merge3way.rs:520-620](file://engine/ai-dir/src/merge3way.rs#L520-L620)

**章节来源**
- [merge3way.rs:130-200](file://engine/ai-dir/src/merge3way.rs#L130-L200)
- [merge3way.rs:520-620](file://engine/ai-dir/src/merge3way.rs#L520-L620)

### 扫描 `scan_merge`：输入输出与统计

`scan_merge(vfs, base, left, right, cancel)` 负责完整的三路扫描流程：

1. 校验 base / left / right 均为目录，不是则返回 `VfsError::NotADirectory`。
2. 构建 arena 根节点 `MergeNode`。
3. 递归 `walk(...)` 列出每层条目、三路 `align3`、构造节点、必要时下钻子目录。
4. 若任一侧为 dir 而另一侧为 file，记为类型冲突叶且不进入子树。
5. 完成后调用 `aggregate(&mut arena)` 自底向上修正目录分类与行状态。
6. 最后 `summarize(&arena)` 统计 total / files / dirs / same / auto / conflict / orphan。

`MergeScanResult` 包含 arena 与 `MergeScanStats`，并通过 `rows()` 转为协议友好数组：`parent` 为父 rel 路径，`depth` 从 1 起算，`conflict_leaf` 标记“文件 + 冲突”，便于 UI 双击进入文本合并视图。

**章节来源**
- [merge3way.rs:205-360](file://engine/ai-dir/src/merge3way.rs#L205-L360)

### 计划生成 `plan_merge`

`plan_merge(nodes, params)` 接收扫描得到的 `MergeNode[]` 与 `MergePlanParams { target, decisions }`，产出 `MergePlanResult { ops, stats }`。它遵循以下原则：

- 不执行任何 I/O。
- 对目录：Skip 整树记 `Keep`；空且孤立目录可按目标侧并入；非空目录向下展开。
- 非显式决策继承父级决策；显式决策优先。
- 文件叶用 `decide_file(effective, category, target, has_left, has_right)` 生成具体 `MergeOpKind`。
- Auto 默认由 `auto_default(category, target)` 决定；`MergeDecision::Both` 在文件上降级为 Auto。
- Keep 项在预览时可保留，但进入执行阶段会被 `plan_to_exec` 拒绝。

`MergePlannedOp { kind, path, reason }` 复用 `PlannedOperation` 的 op/path/reason 三字段形态，使前端可直接渲染计划预览。

```mermaid
flowchart TD
    PlanStart(["plan_merge"]) --> ForEachChild["遍历根的直接子节点"]
    ForEachChild --> Descend["walk_plan(node, inherit)"]
    Descend --> Effective{"有效决策"}
    Effective --> Dir{"目录且非叶？"}
    Dir -->|是| SkipCheck{"显式 Skip？"}
    SkipCheck -->|是| KeepSub["push Keep 不下钻"]
    SkipCheck -->|否| Adopt{"目标侧是否缺失此目录？"}
    Adopt -->|是| EmptyAdopt["空目录取 Left 或 Right"]
    Adopt -->|否| PassDown["传递决策到子节点"]
    Dir -->|否| DecideFile["decide_file → MergeOpKind"]
    DecideFile --> KindKeep{"是否 Keep？"}
    KindKeep -->|是| MaybePush["非 Auto 才加入预览"]
    KindKeep -->|否| PushOp["计入 copied/deleted 并 push"]
    PushOp --> Done(["返回 MergePlanResult"])
```

**图表来源**
- [merge3way.rs:680-920](file://engine/ai-dir/src/merge3way.rs#L680-L920)

**章节来源**
- [merge3way.rs:640-740](file://engine/ai-dir/src/merge3way.rs#L640-L740)
- [merge3way.rs:740-920](file://engine/ai-dir/src/merge3way.rs#L740-L920)

### 执行 `run_folder_merge`

`run_folder_merge(vfs, roots, plan, target, progress, cancel)` 把 `MergePlannedOp[]` 组装成 `FileOp` 批次后交给 execute 层，形成 scan → plan → execute 完整链路：

1. 初始化 `BatchRunReport`，统计总量为 `plan.len()`。
2. 当目标为 Output 时先确保第三目录可用；创建失败则把所有计划项记为 Failed，不得上报成功。
3. 遍历计划：`Keep` 记 Planned，其余经 `plan_to_exec` 转成 `(FileOp, logical_left_root, logical_right_root)`。
4. 调 `crate::execute::execute_ops_with_roots(vfs, items, &ExecuteOptions::default(), progress, cancel)`。
5. 成功列表转为 Copied / Deleted；失败与跳过保持原状；最终汇总日志与 `summary_line("合并完成")`。

部分成功语义很重要：中途失败仍会继续执行后续项，cancel 会停止剩余执行并将剩余项记为 Skipped。统计中的 success / failed / skipped 各自独立，可用于上层界面展示与退出码计算。

```mermaid
sequenceDiagram
    participant UI as "调用方"
    participant Data as "merge3way::run_folder_merge"
    participant Exec as "execute_ops_with_roots"
    participant VFS as "VfsProvider"

    UI->>Data: "传 plan/target/roots/cancel"
    Data->>Data: "准备 BatchRunReport"
    Data->>Data: "Output 目标时 mkdir_all"
    alt 目标创建失败
        Data->>UI: "全量 Failed 报告"
    else 目标可用
        Data->>Data: "Keep 计 Planned；其余转 FileOp"
        Data->>Exec: "批量执行 (items, ExecuteOptions)"
        Exec->>VFS: "Copy / Delete"
        VFS-->>Exec: "succeeded / failed / skipped"
        Exec-->>Data: "执行结果"
        Data->>Data: "合并统计与 OpRecord"
        Data-->>UI: "BatchRunReport"
    end
```

**图表来源**
- [merge3way.rs:960-1180](file://engine/ai-dir/src/merge3way.rs#L960-L1180)
- [execute.rs](file://engine/ai-dir/src/execute.rs)

**章节来源**
- [merge3way.rs:960-1180](file://engine/ai-dir/src/merge3way.rs#L960-L1180)
- [sync.rs](file://engine/ai-dir/src/sync.rs)

## 架构总览

```mermaid
graph TB
    A["用户命令 / UI"] --> B["scan_merge"]
    B --> C["walk + align3 + list_sorted"]
    C --> D["classify_file + content_same(Crc)"]
    D --> E["aggregate + summarize"]
    E --> F["MergeScanResult"]
    F --> G["plan_merge"]
    G --> H["MergePlanResult / planned ops"]
    H --> I["run_folder_merge"]
    I --> J["plan_to_exec → FileOp"]
    J --> K["execute_ops_with_roots"]
    K --> L["BatchRunReport / stats"]
    L --> A
```

**图表来源**
- [merge3way.rs:205-360](file://engine/ai-dir/src/merge3way.rs#L205-L360)
- [merge3way.rs:680-920](file://engine/ai-dir/src/merge3way.rs#L680-L920)
- [merge3way.rs:960-1180](file://engine/ai-dir/src/merge3way.rs#L960-L1180)

## 详细组件分析

### `align3` 的数据结构与时空特征

`align3` 返回 `Vec<AlignedTriple>`，其中 `base` / `left` / `right` 是对应输入向量的原始下标，不存在侧为 `None`。由于使用了 BTreeMap 与 BTreeSet，整体遍历天然按键字典序，无需二次排序。

对于大量文件名存在重复名的场景，`bs.len().max(ls.len()).max(rs.len())` 保证多份条目被逐一匹配，这与 `ByNameAligner` 的平铺语义完全一致。

| 名称 | 类型 | 作用 |
| --- | --- | --- |
| `AlignedTriple::name` | `String` | 输出行的可见名称 |
| `AlignedTriple::base` | `Option<u32>` | base 侧输入下标 |
| `AlignedTriple::left` | `Option<u32>` | left 侧输入下标 |
| `AlignedTriple::right` | `Option<u32>` | right 侧输入下标 |

**章节来源**
- [merge3way.rs:45-110](file://engine/ai-dir/src/merge3way.rs#L45-L110)

### `MergeCategory` 的断言样例

仓库测试覆盖了典型场景，可作为分类断言示例参考：

| 场景 | 期望分类 | 期望状态 |
| --- | --- | --- |
| `a.txt` 三方内容相同 | `Same` | `Same` |
| base=`v0`、left=`v1`、right=`v0` | `LeftChanged` | `Auto` |
| base=`v0`、left=`v0`、right=`v2` | `RightChanged` | `Auto` |
| base=`v0`、left=`v1`、right=`v1` | `BothSame` | `Auto` |
| base=`v0`、left=`v1`、right=`v2` | `Conflict` | `Conflict` |
| 仅左侧新增 `new.txt` | `LeftOnly` | `Orphan` |
| 左右同增相同内容 | `BothSame` | `Auto` |
| 仅 base 有文件 | `BaseOnly` | `Orphan` |
| 右侧删除、左侧未改 | `DeletedRight` | `Auto` |
| 左改 + 右侧删除 | `Conflict` | `Conflict` |
| 文件名在左侧为 dir、base/right 为 file | `Conflict`，且不进子树 | `Conflict` |
| 隔离目录 `od/a.txt` 与 `od/sub/b.txt` | 父子均为 `LeftOnly`，目录为 `Orphan` | `Orphan` |

`type_conflict_file_vs_dir` 尤其重要：即使其他侧都是正常文件，只要某侧是 dir 而另一侧是 file，就立即判为 `Conflict`，并且 `inner.txt` 不被纳入 arena。

**章节来源**
- [merge3way.rs:1050-1350](file://engine/ai-dir/src/merge3way.rs#L1050-L1350)

### `plan_merge` 的典型断言

| 目标 | 分类组合 | 期望计划 |
| --- | --- | --- |
| Right | `lc`（仅左改）、`lo`（左孤立）、`dl`（右删） | `TakeLeft lc`、`TakeLeft lo`、`DeleteTarget dl` |
| Left | `rc`（仅右改） | `TakeRight rc` |
| 任意 | `same`、`bothSame`、`conflict`、`baseOnly` | Keep（预览中可能省略 Auto Keep） |

`plan_defaults_target_right` 与 `plan_defaults_target_left_mirrored` 是这两个方向的代表性用例。

**章节来源**
- [merge3way.rs:1350-1430](file://engine/ai-dir/src/merge3way.rs#L1350-L1430)

### `auto_default_matrix_all_30_cells`：10 × 3 全矩阵守卫

`auto_default_matrix_all_30_cells` 是 Auto 默认决策表的穷举守卫。它对 10 种分类与 3 个目标逐格钉死预期，避免“左侧自动策略正确，右侧镜像错误”这类回归。这个测试是维护 `auto_default` 表格的关键安全网。

**章节来源**
- [merge3way.rs:1430-1517](file://engine/ai-dir/src/merge3way.rs#L1430-L1517)

## 依赖关系分析

```mermaid
graph LR
    ml["merge3way.rs"] --> ma["align.rs"]
    ml --> mc["compare.rs"]
    ml --> me["execute.rs"]
    ml --> ms["sync.rs"]
    ml --> av["ai-vfs"]
    ml --> ap["ai-protocol"]
    api["lib.rs"] --> ml
    ui["DirMerge*.ts"] --> api
```

| 依赖模块 | 使用点 | 说明 |
| --- | --- | --- |
| `align.rs` | `align3` 的命名与 zip 语义、`ByNameAligner` | 三路对齐复制其键映射 + 按序 zip 思路 |
| `compare.rs` | `content_same(ContentHashMode::Crc)` | 叶子三元比较唯一的内容判据 |
| `execute.rs` | `FileOp`、`ExecuteOptions`、`execute_ops_with_roots` | 合并执行不走新写代码，而是复用既有执行层 |
| `sync.rs` | `BatchRunReport`、`BatchStats`、`OpRecord`、`RecordStatus` | 报告与统计复用同步体系 |
| `ai-vfs` | `VfsProvider`、`EntryKind`、`StatInfo` | 目录列表、stat、CRC 预查入口 |
| `ai-protocol` | `EntryKind`、`SideInfo` | 协议类型与 `DirMergeRow` 字段来源 |

**章节来源**
- [lib.rs:1-120](file://engine/ai-dir/src/lib.rs#L1-L120)
- [merge3way.rs:1-45](file://engine/ai-dir/src/merge3way.rs#L1-L45)

## 性能考量

| 环节 | 成本模型 | 优化点 |
| --- | --- | --- |
| `align3` | O(n log n) + O(n) | 键构造一次、双向 map + set 并集、无需再次排序 |
| `list_sorted` | O(m log m) | 每层 list_dir 后立即按 name 排序 |
| `classify_file` | 最多两次 `content_same` | 优先 b==l 短路；随后 b==r 或 l==r，避免四次全量比较 |
| `same` | `ContentHashMode::Crc` | 借助 `stored_crc32` 免读判定可减少 I/O |
| `aggregate` | 对 arena 反向遍历一次 | 单次循环 + min_by_key，不重复 DFS |
| `summarize` | 一次线性扫描 | 边遍历边累加 total/files/dirs/stats |
| `plan_merge` | DFS on nodes | 决策继承、提前跳过 Skip 子树 |
| `run_folder_merge` | 依计划长度线性 | 先过滤 Keep，再统一批量执行 |

总体来看，merge3way 的数据层以“少 I/O、多哈希、单次遍历”为主风格。真正的大对象读取被压到 `content_same` 的 crc32 分支，从而让扫描与计划阶段保持轻量。

[本节为通用性能说明，不直接分析具体行，故不附“章节来源”]

## 故障排查指南

| 现象 | 可能原因 | 建议定位 |
| --- | --- | --- |
| 扫描报 NotADirectory | base / left / right 任一侧不是目录 | 检查 `scan_merge` 根校验路径 |
| 目录下的 inner.txt 未出现在 arena | 类型冲突：某 side file↔dir | 查看 `clash` 分支与 `type_conflict_file_vs_dir` |
| 目录行显示 Conflict 但叶看起来正常 | 子节点有 Conflict，状态被提升到父目录 | 检查 `aggregate` 与 `category_rank` |
| 计划为空但实际有差异 | 目标即源侧的 Keep 被排除 | 核对 `auto_default` 与 `decide_file` |
| 计划中有 Keep 却进入执行 | `Keep` 不应进入执行批次 | 确认 `run_folder_merge` 中 Keep 分支 |
| Output 目标整批失败 | `mkdir_all` 失败导致提前退出 | 查看 output_root 与 report.failed 填充逻辑 |
| 中途失败但仍看到部分结果 | 批量执行未原子回滚 | 检查 `exec.succeeded / failed / skipped` 合并逻辑 |
| 取消后剩余任务未标记 | cancel 应在执行后标记 Skipped | 查看 `report.cancelled |= exec.cancelled` 与 skipped 链 |

**章节来源**
- [merge3way.rs:280-360](file://engine/ai-dir/src/merge3way.rs#L280-L360)
- [merge3way.rs:520-620](file://engine/ai-dir/src/merge3way.rs#L520-L620)
- [merge3way.rs:960-1180](file://engine/ai-dir/src/merge3way.rs#L960-L1180)

## 结论

文件夹三路合并数据层以 `align3` 为统一对齐基元，用 `MergeCategory` 表达叶子分类，用 `MergeRowState` 统一视图着色，再以 `plan_merge` 生成不执行的计划、通过 `run_folder_merge` 复用 execute 层落盘。相比单独为新路径写执行器，这条方案的优势在于：

- 对齐与命名匹配复用两侧已有模式，减少认知负载。
- CRC 主导的文件内容比较兼顾速度与确定性。
- 目录聚合采用明确的“最重策略”，使冲突与孤立能够稳定冒泡。
- 计划与执行分离，使 UI 预览、用户决策、审计日志与幂等回看成为自然产物。
- 部分成功报告与统计字段让失败不掩盖既有成果，方便增量修复与重试。

扩展时建议优先考虑 `MergeCategory` 表格与 `auto_default` 的同步更新，并用新的 `assert_eq!(cat_of(...), ...)` 或 `auto_default` 矩阵单元格加以保护。

[本节为总结，不直接分析具体文件，故不附“章节来源”]