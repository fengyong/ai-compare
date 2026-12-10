# 同步计划与文件操作执行（sync + execute）

<cite>
**本文档引用的文件**
- [sync.rs](file://engine/ai-dir/src/sync.rs)
- [execute.rs](file://engine/ai-dir/src/execute.rs)
- [lib.rs](file://engine/ai-dir/src/lib.rs)
- [DirExecuteOpKind.ts](file://ui/src/protocol/generated/DirExecuteOpKind.ts)
- [DirMergePlannedOp.ts](file://ui/src/protocol/generated/DirMergePlannedOp.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖分析](#依赖分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录](#附录)

## 简介

本文件围绕 ai-dir crate 中「目录同步」的**计划层（sync.rs）**与**执行层（execute.rs）**，系统性说明从选择集过滤、规则/预设分支、大小写不敏感卷排序保护，到 `PlannedOperation` 字段语义、`FileOp` 枚举、`execute_ops` / `execute_planned_operations` 的核心语义、部分成功语义（OP-002）、dry_run、取消、源路径存在性与目标类型冲突校验、rel 安全护栏、mtime 保留与 VFS rename 能力位等全部关键实现细节。同时给出 plan → FileOp → execute_ops 的端到端示例以及 dry_run 断言方式。

## 项目结构

同步链路涉及两个核心 Rust 模块：`engine/ai-dir/src/sync.rs` 负责生成计划，`engine/ai-dir/src/execute.rs` 负责把计划或用户直接构造的操作交给 VFS 落盘。二者通过 `crate::execute::{FileOp, from_planned}` 与 `ai_protocol` 中的 `PlannedOpKind` / `PlannedOperation` 解耦。

```mermaid
graph TB
    subgraph "计划层 sync"
        SYNC["plan_operations<br/>apply_preset / apply_rules"]
        PLAN["SyncStrategy<br/>apply_strategy / plan_with_strategy"]
        REORDER["reorder_case_collisions"]
    end
    subgraph "协议"
        POKIND["PlannedOpKind"]
        POP["PlannedOperation"]
    end
    subgraph "执行层 execute"
        FILEOP["FileOp (Copy/Move/Rename/Delete/Touch/Mkdir)"]
        EXE["execute_ops<br/>execute_planned_operations"]
        OPT["ExecuteOptions OpResult OpStatus"]
        PROT["ProgressFn cancel"]
    end
    SYNC --> PLAN
    PLAN --> POP
    SYNC --> REORDER
    POP --> FILEOP
    FILEOP --> EXE
    EXE --> OPT
    EXE --> PROT
```

**图表来源**
- [sync.rs:1-120](file://engine/ai-dir/src/sync.rs#L1-L120)
- [execute.rs:1-200](file://engine/ai-dir/src/execute.rs#L1-L200)

**小节来源**
- [lib.rs:21-63](file://engine/ai-dir/src/lib.rs#L21-L63)

## 核心组件

| 组件 | 位置 | 职责 |
| --- | --- | --- |
| `plan_operations` | sync.rs | 入口：选择集过滤 → 规则/预设分支 → 生成 `PlannedOperation` 列表 |
| `apply_preset` | sync.rs | 按 5 个 `SyncPreset` 判定 copy/delete/touch |
| `apply_rules` | sync.rs | 按序首条命中生效；无命中=跳过 |
| `reorder_case_collisions` | sync.rs | 大小写不敏感卷上把碰撞 delete 提前到对应 copy 之前 |
| `SyncStrategy` / `ConflictPolicy` | sync.rs | 调度策略：删除孤儿开关、冲突策略、只读侧、空文件夹同步开关 |
| `apply_strategy` / `plan_with_strategy` | sync.rs | 对既有计划施加策略，拆出 ops/skipped 两类 |
| `run_sync` | sync.rs | 端到端：计划→执行(进度/取消)→结果报告 |
| `FileOp` | execute.rs | 执行级操作枚举 |
| `FileOp::from_planned` | execute.rs | `PlannedOperation` → `FileOp` |
| `execute_ops` / `execute_planned_operations` | execute.rs | 批次逐项执行 + 部分成功 + 失败收集 |
| `Validate` + sanitize | execute.rs | 源存在性、目标类型冲突、rel 安全护栏、符号链接逃逸防护 |

**小节来源**
- [sync.rs:1-200](file://engine/ai-dir/src/sync.rs#L1-L200)
- [execute.rs:1-250](file://engine/ai-dir/src/execute.rs#L1-L250)

## 架构总览

同步执行的整体时序如下：UI/上层传入 rows 与 `SyncRequest`，先产生计划再走执行层。

```mermaid
sequenceDiagram
    participant Caller as "调用方 (UI)"
    participant Sync as "sync.run_sync"
    participant Plan as "plan_with_strategy / apply_strategy"
    participant Exec as "execute.execute_ops_scoped"
    participant One as "execute_one"
    participant VFS as "ai_vfs::VfsProvider"

    Caller->>Sync: run_sync(rows, req, progress, cancel)
    Sync->>Sync: 空目录实测(is_empty_dirs)
    Sync->>Plan: plan_with_strategy(rows, preset, rules, selection, strategy, is_empty)
    Plan->>Plan: plan_operations.apply_preset/apply_rules.reorder_case_collisions
    Plan-->>Sync: SyncPlan{ops, skipped}
    Sync->>Exec: execute_ops_scoped(vfs, roots, ops, scope, opts)
    loop 每项 op
        Exec->>One: execute_one(vfs, roots, op, opts)
        One->>One: sanitize_rel + reject_symlink_escape
        alt dry_run
            One->>One: validate(...)
            One-->>Exec: OpStatus::Succeeded
        else 真实落盘
            alt Copy/Move
                One->>VFS: stat / mkdir_all / copy_file / remove
            else Rename
                One->>VFS: rename(cap MOVE)
            else Delete
                One->>VFS: stat / remove
            else Touch/Mkdir
                One->>VFS: set_mtime / mkdir_all
            end
            VFS-->>One: Ok/Err
        end
    end
    Exec-->>Sync: ExecuteReport{total,succeeded,failed,skipped,cancelled}
    Sync-->>Caller: SyncReport(统计+明细+日志)
```

**图表来源**
- [sync.rs:560-850](file://engine/ai-dir/src/sync.rs#L560-L850)
- [execute.rs:250-520](file://engine/ai-dir/src/execute.rs#L250-L520)
- [execute.rs:720-900](file://engine/ai-dir/src/execute.rs#L720-L900)

## 详细组件分析

### 计划层（sync.rs）：`plan_operations`、预设与规则、大小写碰撞重排

#### 入口 `plan_operations`

`plan_operations(rows, preset, rules, selection)` 是 operate 主入口，行为分三步：

1. **选择集过滤**：把 `selection` 转为 `BTreeSet<&String>`；对每个行，若 `row.hidden` 或 id 不在选中集中则跳过。注释明确：过滤器语义由调用方传“未隐藏行”。
2. **规则/预设分支**：若有 `rules` 则调用 `apply_rules`；否则用 `preset` 走 `apply_preset`。
3. **碰撞重排**：最后统一调用 `reorder_case_collisions(plan)`。

选择集过滤与规则优先的决策点见函数体（入口段）。

**小节来源**
- [sync.rs:1-120](file://engine/ai-dir/src/sync.rs#L1-L120)

#### `apply_preset` vs `apply_rules`

- `apply_preset(row, preset, plan)` 依据 `SyncPreset`（MirrorLeftToRight / MirrorRightToLeft / UpdateLeftToRight / UpdateRightToLeft / UpdateBoth）判定 copy / delete / touch 行为，并用 `is_diff(status)` 识别差异行。对目录行在 Update 语义下**禁止整树复制**，只处理子文件行自身携带的 Update 语义，避免 mtime 误判导致较新文件被覆写（数据丢失）。
- `apply_rules(row, rules, plan)` 按 rule 顺序逐个检查 `name_mask`（`wildcard_match`）、`status`、`newer`（`RuleSide`），首条命中则推入一个 `push(...)` 并**立即 return**（含 Skip 终止规则链）；无命中 = 跳过整行。

两者差异小结：

| 维度 | `apply_preset` | `apply_rules` |
| --- | --- | --- |
| 触发条件 | 无自定义规则时 | 有 `&[SyncRule]` 时 |
| 匹配方式 | 基于 `row.status` 与 mtime 比较 | 基于 name 掩码 → status → newer 三段 |
| 目录行特殊处理 | Update 语义跳过整树复制 | 与 dir diff 无关，沿用通用逻辑 |
| 命中行为 | 可能一次推多条计划 | 首条命中即返回，不再看后续规则 |

**小节来源**
- [sync.rs:120-300](file://engine/ai-dir/src/sync.rs#L120-L300)

#### `reorder_case_collisions`：大小写不敏感卷保护

当左侧只有 `A.txt`、右侧只有 `a.txt`（且文件系统大小写不敏感）时，它们实为同一条目。镜像计划若先 copy 后 delete，copy 会原地覆写 `a.txt`，随后 delete 又把它删掉，导致目标清空且退出码 0（数据丢失）。该函数把这些碰撞的 delete **提前到对应 copy 之前**。

其要点：

- 用 `fold(address())`（全小写折叠）判断碰撞；**注意对比的是 `address()`（真实文件地址）而非行 id**——平铺模式 id 为 `name/name#i`，后缀 `#i` 会破坏大小写折叠比较（R3-03）。
- 记录 `before[copy_index] = [del_indices...]`，重组输出时先把对应的 delete 前推，再放原 copy。
- 若无移动项则直接原样返回。

```mermaid
flowchart TD
    Start(["输入 plan"]) --> MakeBefore["遍历每对 (copy, del)<br/>以 fold(address) 判断碰撞"]
    MakeBefore --> AnyMoved{"存在移动项?"}
    AnyMoved -->|否| ReturnPlan["直接返回原 plan"]
    AnyMoved -->|是| BuildOut["按序重建 out：<br/>遇到 moved 索引跳过，<br/>先在当前位置插入待提前 delete"]
    BuildOut --> End(["输出重排后的 plan"])
```

**图表来源**
- [sync.rs:60-120](file://engine/ai-dir/src/sync.rs#L60-L120)

**小节来源**
- [sync.rs:60-120](file://engine/ai-dir/src/sync.rs#L60-L120)

#### `SyncStrategy` 调度策略与 Presets 配置

`SyncStrategy` 定义于 sync.rs，是 FR-SYNC-004 处理选项的调度面，供预设生成计划后施加：

| 字段 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `delete_orphans` | bool | true | false = 镜像预设保留对侧孤立项（仅复制不删除） |
| `conflict_policy` | ConflictPolicy | NewerWins | 时间戳冲突策略：NewerWins/LeftWins |
| `readonly` | Option<Side> | None | 只读侧：写入该侧操作全部跳过（FR-SYNC-005） |
| `sync_empty_dirs` | bool | true | false = 孤立空目录跳过（不复制不删除） |

`ConflictingPolicy::LeftWins` 还会改向：配对差异行的右→左复制改为左→右，并把 `source_path/target_path` 同步换向，保证真实侧地址一致性（R3-03 §2.3 要求 5）；无行关联时用 `std::mem::swap` 交换源/目标。

`SyncPlan{ops, skipped}` 承载策略化产物。`plan_with_strategy` 封装了「先 `plan_operations` 再 `apply_strategy`」的两步流程；`apply_strategy` 是纯函数，可复用内核。

`apply_strategy` 内部的四道过滤顺序至关重要：**1 只读侧 > 2 冲突策略改向 > 3 删除孤儿开关 > 4 空文件夹开关**，最后才入 `out.ops`。

**小节来源**
- [sync.rs:300-480](file://engine/ai-dir/src/sync.rs#L300-L480)
- [sync.rs:480-620](file://engine/ai-dir/src/sync.rs#L480-L620)

### 计划产物：`PlannedOperation` 字段语义（R3-03）

`PlannedOperation` 的字段由 `push(...)` 统一构造，核心语义（R3-03）：**一律使用引擎在计划阶段解析好的真实侧路径，绝不回退用 `p.path` 寻址**。

| 字段 | 语义 |
| --- | --- |
| `op` | 计划动作类别（`PlannedOpKind`） |
| `path` | **始终等于 `row.id`**。保持为选择集/策略行关联/逐项改写的键（历史兼容） |
| `reason` | 触发原因（如 `preset:...`、`rule#idx`、`strategy:readonlySide(...)`） |
| `source_path` | 源侧真实 rel（Copy 时为左侧或右侧路径，Touch 时为对侧路径） |
| `target_path` | 目标侧真实 rel（Copy 为目标 rel，Touch 时取对侧 rel；None = 沿用源 rel） |
| `operation_path` | 实际操作的 rel（Delete 为该侧路径，Touch 为本侧路径） |
| `display_path` | 展示给 UI 的地址：优先 target_path，其次 operation_path，其次 source_path |

`push` 的关键构造：

- 孤立项复制到对侧时目标侧尚无 rel：按源侧 rel 在对侧创建同名项（`left_target` / `right_target` 推导）。
- 删除取该孤立项实际存在侧的路径（`operation_path`）。
- 旧载荷两侧路径字段都缺失时回退到 `row.id`，保证树形同路径场景兼容。

**小节来源**
- [sync.rs:190-270](file://engine/ai-dir/src/sync.rs#L190-L270)

### 执行层（execute.rs）：`FileOp` 枚举与 `from_planned`

`FileOp` 是执行级统一形态，来自 `PlannedOperation` 展开或右键/批量操作直接构造：

| 变体 | 字段 | 语义 |
| --- | --- | --- |
| `Copy` | path, target_path, from, to | 跨侧复制；`path`=源侧 real rel，`target_path`=目标侧 real rel，None=沿用源 rel |
| `Move` | 同上 | 移动 = 复制 + 删源 |
| `Rename` | path, side, new_name | 同侧改名，目标 = 源父目录 + new_name |
| `Delete` | path, side | 删除；目录为递归删除 |
| `Touch` | path, target_path, side, mtime_ms | mtime_ms>0 设为指定值；0=从对侧复制时间戳 |
| `Mkdir` | path, side | 新建文件夹 |

`FileOp::from_planned(p)` 的映射规则（R3-03）：

- `CopyLeftToRight` → `Copy { path: p.source_path.unwrap_or_else(|| p.path), target_path: p.target_path, Left, Right }`
- `CopyRightToLeft` → 方向相反
- `DeleteLeft/DeleteRight` → `Delete { path: p.operation_path.unwrap_or_else(|| p.path), side }`
- `TouchLeft/TouchRight` → `Touch { path: p.operation_path..., target_path: p.source_path, side, mtime_ms: 0 }`

辅助方法：`describe()`（人类可读描述，用于 dry_run 清单/确认框）、`path()`（源侧/操作侧 rel）、`target_rel()`（目标侧 real rel，缺省=源 rel）、`all_rels()`（全部需做安全护栏的 rel 集合，包含异名对齐时的目标 rel）。

```mermaid
classDiagram
    class PlannedOperation {
        +op: PlannedOpKind
        +path: String
        +reason: String
        +source_path: Option~String~
        +target_path: Option~String~
        +operation_path: Option~String~
        +display_path: Option~String~
    }
    class FileOp {
        +from_planned(p)
        +describe() String
        +path() str
        +target_rel() str
        +all_rels() Vec~str~
    }
    class Side {
        <<enum>>
        Left
        Right
    }
    PlannedOperation ..> FileOp : "from_planned"
    FileOp ..> Side : "使用"
```

**图表来源**
- [execute.rs:20-200](file://engine/ai-dir/src/execute.rs#L20-L200)
- [sync.rs:190-270](file://engine/ai-dir/src/sync.rs#L190-L270)

**小节来源**
- [execute.rs:20-250](file://engine/ai-dir/src/execute.rs#L20-L250)

### `execute_ops` 与 `execute_planned_operations` 的核心语义

`execute_planned_operations` 只是把 `PlannedOperation` 批量 `FileOp::from_planned` 后转发给 `execute_ops`。

**`execute_ops` 语义（OP-002 部分成功）：**

- 逐项执行，单项失败**不中断**批次；
- 失败收集到 `report.failed`，成功进 `succeeded`，跳过进 `skipped`；
- 循环内先 `cb(i+1, total, op)` 再检查 `cancel.is_cancelled()`；取消后当前及剩余项记 `Skipped`（detail=`"已取消"`）；
- 最终返回 `ExecuteReport`，含 `total` / `succeeded` / `failed` / `skipped` / `dry_run` / `cancelled`。

**`ExecuteReport` 三清单与辅助方法：**

- `succeeded`：通过校验或落盘的项；
- `failed`：校验失败或 I/O 失败的项；
- `skipped`：不存在/取消/护栏拒绝且可预期的项；
- `is_all_ok()`：`failed` 为空；
- `will_execute()`：dry_run 语义别名，返回 `&succeeded`。

**Dry_run 语义：** 只做校验不落盘。`execute_one` 中若在 `opts.dry_run` 分支进入 `validate(...)`，返回 `Ok(Some("DRY: ..."))` 或带覆盖提示的字符串；不会调用任何写路径。

**取消语义：** 每次迭代开头检查 `CancelFlag`，置 `report.cancelled = true` 并把当前及之后所有项放入 `skipped`。

**源存在性与目标类型冲突前置校验：** `validate_copy_pair` 先 stat 源，若失败报 `源不存在或不可读`；接着 `reject_same_object` 检查同一物理对象；然后 stat 目标，若目标是符号链接报错 `拒绝写入符号链接目标`；再用 `type_conflict` 校验 `src.kind != dst.kind` 时报 `目标类型冲突（文件/目录）`。

**Rel 路径安全护栏（sanitize_rel）：** 拒绝空路径、绝对路径、反斜杠分隔符、空路径段、`.` 与 `..` 段；通过后 `root.join(rel)` 不可能逃出根。

**符号链接逃逸防护（FR-DIR-063）：** `reject_symlink_escape` 对全部 involved `(side, rel)` 调用祖先分量校验；写入型操作额外校验末分量。目录删除**不跟随符号链接**（remove 第二个参数 `recursive=false`，目录删除走 `vfs.remove(&target, false)`）。

**mtime 保留与 move/rename：**

- 复制：`copy_file_via` 优先走 `vfs.capabilities_for(...).has(VfsCaps::COPY)` 的原生 `copy_file`（保留源 mtime）；否则 read+write 降级组合。目录树递归复制 `copy_tree_inner` 在每层都重做末分量护栏。
- Move = `copy_path(...)` + `remove_side(..., strict_missing=false)`（源不存在也记 Skipped 而非 Fail）。
- Rename 优先走 `vfs.rename(src, dst)`，但必须先有 `VfsCaps::MOVE`，否则报错。

**Scope 机制（execute_ops_scoped）：** 针对同步场景，按会话可见快照（非重新枚举整树）拆分父子关系：父目录的 Copy/Move/Delete 展开为子项的逐步执行，子项先删后删目录，未列出的内容永不删除；并使用 `completed` HashMap 缓存结果避免重复删除报失败。

**小节来源**
- [execute.rs:250-520](file://engine/ai-dir/src/execute.rs#L250-L520)
- [execute.rs:720-900](file://engine/ai-dir/src/execute.rs#L720-L900)
- [execute.rs:900-1100](file://engine/ai-dir/src/execute.rs#L900-L1100)
- [execute.rs:1100-1350](file://engine/ai-dir/src/execute.rs#L1100-L1350)

### 执行选项：`ExecuteOptions`、`OpResult`、`OpStatus`、`ProgressFn`

| 类型 | 字段/成员 | 说明 |
| --- | --- | --- |
| `ExecuteOptions` | `dry_run: bool` | 试运行：只校验不落盘 |
| `OpStatus` | `Succeeded` / `Failed` / `Skipped` | 单项结果状态 |
| `OpResult` | `op: FileOp`, `status: OpStatus`, `detail: Option<String>` | 单项结果，detail 含失败原因/跳过原因/dry_run 说明 |
| `ExecuteReport` | `total`, `succeeded`, `failed`, `skipped`, `dry_run`, `cancelled` | 批次报告（部分成功语义） |
| `ProgressFn<'a>` | `dyn FnMut(usize, usize, &FileOp) + Send + 'a` | 回调签名 `progress(done, total, op)`，done 为已处理数（含当前项） |

**小节来源**
- [execute.rs:250-320](file://engine/ai-dir/src/execute.rs#L250-L320)

### 完整示例：plan_operations → FileOp → execute_ops

以下按仓库真实调用顺序给出步骤（代码路径引用代替具体代码片段）：

1. **生成计划**：`sync.rs` 中 `plan_operations(rows, Some(SyncPreset::MirrorLeftToRight), None, None)`。示例测试 `mirror_left_to_right` 期望得到 CopyLeftToRight(lonly)、DeleteRight(ronly)、CopyLeftToRight(diff) 三条计划。
2. **转成 `FileOp`**：`execute_ops` 入口处 `let ops: Vec<FileOp> = plan.iter().map(FileOp::from_planned).collect();`
3. **构建执行选项**：`ExecuteOptions { dry_run: req.dry_run }`（由 `run_sync` 装配）。
4. **执行批次**：`crate::execute::execute_ops_scoped(vfs, roots, &ops, &scope, &opts, progress, cancel).await`。
5. **读取结果**：`exec.total`、`exec.succeeded`、`exec.failed`、`exec.skipped`、`exec.cancelled`。
6. **组报告**：`run_sync` 中把 `plan.skipped` 标记为 `RecordStatus::Skipped`（detail=`策略跳过`），`succeeded` 按 `r.op` 映射 `Copied/Deleted/Touched`；dry_run 情况下统一映射 `Planned`。最后把 `summary_line` 与 failed/skipped 日志追加进 `BatchRunReport.log`。

Dry_run 断言方式：在 dry_run 分支下 `validate(...)` 返回值 `Ok(Some(note))` 会被包成 `OpStatus::Succeeded` 且 detail 为 `"DRY: ..."`；断言时可检查 `report.will_execute()`（等价于 `&report.succeeded`）是否不为空，以及 detail 前缀为 `"DRY:"`。

```mermaid
flowchart LR
    A["rows + preset/rules/selection"] --> B["plan_operations"]
    B --> C["planned: Vec<PlannedOperation>"]
    C --> D["FileOp::from_planned"]
    D --> E["ExecuteOptions {dry_run}"]
    E --> F["execute_ops / execute_ops_scoped"]
    F --> G["ExecuteReport{total,succeeded,failed,skipped,cancelled}"]
    G --> H["SyncReport + BatchRunReport + log"]
```

**图表来源**
- [sync.rs:560-850](file://engine/ai-dir/src/sync.rs#L560-L850)
- [execute.rs:250-520](file://engine/ai-dir/src/execute.rs#L250-L520)

**小节来源**
- [sync.rs:190-270](file://engine/ai-dir/src/sync.rs#L190-L270)
- [sync.rs:640-850](file://engine/ai-dir/src/sync.rs#L640-L850)
- [execute.rs:250-520](file://engine/ai-dir/src/execute.rs#L250-L520)

## 依赖分析

计划层与执行层之间仅依赖两件事：`ai_protocol` 的 `PlannedOpKind` / `PlannedOperation` 与 `crate::execute::FileOp`。`sync.rs` 还依赖 `ai_vfs::VfsProvider`（`run_sync` 中 list_dir 实测空目录）和 `crate::execute::{ExecuteOptions, ProgressFn}`。

```mermaid
graph LR
    SYNTAX["sync.rs"]
    EXE["execute.rs"]
    PROTO["ai_protocol<br/>PlannedOpKind / PlannedOperation"]
    VFS["ai_vfs::VfsProvider"]
    FILTER["filter::wildcard_match"]
    CANCEL["crate::CancelFlag / Side"]

    SYNTAX --> PROTO
    SYNTAX --> EXE
    SYNTAX --> VFS
    SYNTAX --> FILTER
    SYNTAX --> CANCEL
    EXE --> PROTO
    EXE --> VFS
    EXE --> CANCEL
```

**图表来源**
- [sync.rs:1-30](file://engine/ai-dir/src/sync.rs#L1-L30)
- [execute.rs:1-30](file://engine/ai-dir/src/execute.rs#L1-L30)

**小节来源**
- [lib.rs:21-63](file://engine/ai-dir/src/lib.rs#L21-L63)

## 性能考量

- **选择集过滤**使用 `BTreeSet<&String>`，逐行 O(log n) 查找；规则匹配为短路求值，通常 O(1) 条命中即返回。
- **大小写碰撞重排**需要嵌套双层遍历，复杂度 O(n²)，但碰撞数量极少（仅在大小写不敏感卷上出现少量冲突），因此实际开销很小。
- **策略过滤**是一次线性扫描，配合按 row id 建立的 HashMap 索引查找 DirRow（O(1)），整体线性。
- **执行批次数**为 `ops.len()`；每行只产生一次进度事件，即使 `execute_ops_scoped` 内部展开为多个子步骤也不泄露到协议层。
- **复制优化**：原生 `copy_file` 保留 mtime，避免 read+write 带来的额外 I/O；只有跨 Provider 且无 COPY 能力时才退化。
- **删除优化**：`Remove` 对已存在目标按递归标志走系统 API；不存在且 `strict_missing=false` 时返回 Skipped，不阻塞批次。

[本节提供通用指导，不涉及具体源码行号]

## 故障排查指南

| 现象 | 可能原因 | 定位点 |
| --- | --- | --- |
| 目标侧文件变空 | 大小写不敏感卷上 copy 后被 delete 覆盖 | `reorder_case_collisions`（R3-03 保护） |
| 计划与预览不一致 | 使用了 `p.path`（行 id）而不是真实路径 | `push` / `FileOp::from_planned`（R3-03） |
| 删除触发了根目录保护 | `sanitize_rel` 或根直删保护 | `remove_side` 中 `target.as_str() == side_root(...)` 检查 |
| 复制报目标类型冲突 | 目标已有但类型不同 | `type_conflict` |
| 移不动目标 | 目标侧不支持 DELETE | `remove_side` 的能力位检查 |
| 改名失败 | 目标侧不支持 MOVE | `rename_side` 能力位检查 |
| on_touch 报对侧不存在 | mtime=0 时取对侧但不存在 | `touch_side` |
| dry_run 仍落盘？ | 未在 `opts.dry_run` 分支 | `execute_one` 分支 |
| 取消后仍有部分项被处理 | 取消检查在进度回调之后 | `execute_ops` 循环开头 |
| 同步后报告遗漏某项 | 该项被 `strategy.skipped` 拦截 | `run_sync` 中对 `plan.skipped` 追加 `Skipped` 明细 |

**小节来源**
- [execute.rs:250-520](file://engine/ai-dir/src/execute.rs#L250-L520)
- [execute.rs:720-900](file://engine/ai-dir/src/execute.rs#L720-L900)
- [sync.rs:640-850](file://engine/ai-dir/src/sync.rs#L640-L850)

## 结论

sync + execute 两层通过 `PlannedOperation` 严格解耦：计划层负责“做什么”，执行层负责“怎么做且如何汇报”。R3-03 把“显示 id”与“真实文件地址”彻底分离，消除 UI/执行器猜测路径的风险；OP-002 的部分成功语义让单项失败不中断批次；dry_run 与取消语义分别保证了“预览可拍”与“及时中止”；而 `sanitize_rel`、`reject_symlink_escape`、`type_conflict` 三重前置校验构成完整的安全防线。理解这条链路的关键在于：**始终沿真实路径推进**，从 `push` 的 `source_path/target_path/operation_path`，到 `from_planned`，再到 `execute_one` 的 `resolve(...)` 落盘。

[本节为总结，不涉及具体源码行号]

## 附录

### 关键常量与协议对照

| 名称 | 所在 | 说明 |
| --- | --- | --- |
| `PlannedOpKind` | ai_protocol | 计划动作类别 |
| `SyncPreset` | ai_protocol | 5 种预设计略 |
| `SyncRule` | ai_protocol | 自定义规则（name_mask/status/newer/action） |
| `RuleAction` / `RuleSide` | ai_protocol | 规则动作与作用侧 |
| `DirExecuteOp` / `DirExecuteOpKind` | ui/protocol/generated | 协议映射至 UI |
| `DirMergePlannedOp` | ui/protocol/generated | 合并场景的计划操作 |

**小节来源**
- [DirExecuteOpKind.ts](file://ui/src/protocol/generated/DirExecuteOpKind.ts)
- [DirMergePlannedOp.ts](file://ui/src/protocol/generated/DirMergePlannedOp.ts)