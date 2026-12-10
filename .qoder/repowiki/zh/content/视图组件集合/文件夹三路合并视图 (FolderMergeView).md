# 文件夹三路合并视图 (FolderMergeView)

<cite>
**本文档引用的文件**
- [FolderMergeView.tsx](file://ui/src/views/folder-merge/FolderMergeView.tsx)
- [mergeSession.ts](file://ui/src/views/folder-merge/mergeSession.ts)
- [mergeRows.ts](file://ui/src/views/folder-merge/mergeRows.ts)
- [mergeRows.test.ts](file://ui/src/views/folder-merge/mergeRows.test.ts)
- [FolderMergeView.dom.test.tsx](file://ui/src/views/folder-merge/FolderMergeView.dom.test.tsx)
- [DirMergeRow.ts](file://ui/src/protocol/generated/DirMergeRow.ts)
- [DirMergePlannedOp.ts](file://ui/src/protocol/generated/DirMergePlannedOp.ts)
- [DirMergeDecision.ts](file://ui/src/protocol/generated/DirMergeDecision.ts)
- [DirMergeExecStatus.ts](file://ui/src/protocol/generated/DirMergeExecStatus.ts)
- [DirMergeRowState.ts](file://ui/src/protocol/generated/DirMergeRowState.ts)
- [DirMergeCategory.ts](file://ui/src/protocol/generated/DirMergeCategory.ts)
- [DirMergeTarget.ts](file://ui/src/protocol/generated/DirMergeTarget.ts)
- [DirMergeOpKind.ts](file://ui/src/protocol/generated/DirMergeOpKind.ts)
- [engineProcess.ts](file://ui/src/ipc/engineProcess.ts)
</cite>

## 目录

1. [概述](#概述)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考虑](#性能考虑)
8. [故障排查](#故障排查)
9. [结论](#结论)
10. [附录：最小使用示例与类型速查](#附录最小使用示例与类型速查)

## 概述

`FolderMergeView` 是 ai-compare 前端中用于三路文件夹合并的 React 视图，承担“扫描 → 决策 → 计划 → 执行 → 报告”的完整可视化工作流。它不直接调用底层 Rust 引擎，而是通过 `ipc/engineProcess` 提供的 JSON-RPC 包装函数，把用户选择转化为可执行的合并操作清单，再分批写入磁盘或目标目录。

该视图遵循明确的用户体验分工：

- 左侧三列表示 base、left、right 三个侧边的文件元信息（大小、时间），并保留一个独立的“名称”列。
- 最右侧为“决策列”，提供取左、取右、两者都取、跳过以及回退到自动五个按钮。
- 目录行代表子树：对目录做决策会递归传播到所有后代节点；叶级内容冲突可通过双击进入文本合并占位。
- 生成合并计划后，预览由引擎返回的 `DirMergePlannedOp[]` 决定，而不是由客户端推导；这保证 UI 与引擎语义一致。
- 执行阶段按 20 条为一个批次轮询执行，并在完成后重建结果报告和明细列表。

文档同时说明会话模型 `mergeSession` 如何通过外部 store 模式管理 `error`、`rows`、`decisions`、`phase`、`report` 等状态，确保同一个合并会话在标签页切换时保持既有选择和已生成的计划。

## 项目结构

`folder-merge` 视图被组织为四个核心文件：视图组件、渲染数据函数、会话管理和对应的测试。协议类型定义位于 `ui/src/protocol/generated`，由 Rust 的 ts-rs 工具生成，不应手动编辑。

```mermaid
graph TB
    FolderMergeView["FolderMergeView<br/>视图组件"] --> MergeSession["mergeSession<br/>会话管理"]
    FolderMergeView --> MergeRows["mergeRows<br/>纯函数数据面"]
    FolderMergeView --> EngineProcess["engineProcess<br dir merge RPC 封装"]
    MergeRows --> ProtocolTypes["协议类型定义<br/>DirMergeRow、PlanOp、Decision…"]
    MergeSession --> ProtocolTypes
    EngineProcess --> ProtocolTypes
    FolderMergeView --> ShellStore["shell/store Tab 与全局状态"]
    ShellStore --> FolderMergeView
```

**图表来源**
- [FolderMergeView.tsx:1-35](file://ui/src/views/folder-merge/FolderMergeView.tsx#L1-L35)
- [mergeSession.ts:1-18](file://ui/src/views/folder-merge/mergeSession.ts#L1-L18)
- [mergeRows.ts:1-33](file://ui/src/views/folder-merge/mergeRows.ts#L1-L33)
- [engineProcess.ts:662-680](file://ui/src/ipc/engineProcess.ts#L662-L680)

视图与测试共同定义了行为边界：

| 文件 | 职责 | 是否可被其他模块 import |
|---|---|---|
| `FolderMergeView.tsx` | 合并视图主组件、四阶段渲染和事件处理 | 是，由 Shell 路由挂载 |
| `mergeRows.ts` | 树序、着色、决策传播、统计、计划预览与报告导出 | 是，被视图导入 |
| `mergeSession.ts` | 按 `sessionId` 管理合并会话 | 否，仅导出访问器 |
| `mergeRows.test.ts` | 覆盖 DFS 排序、继承、聚合、计划预览 | 否 |
| `FolderMergeView.dom.test.tsx` | DOM 测试扫描、计划、重挂、卸载释放行为 | 否 |

**小节来源**
- [FolderMergeView.tsx:1-35](file://ui/src/views/folder-merge/FolderMergeView.tsx#L1-L35)
- [mergeSession.ts:1-18](file://ui/src/views/folder-merge/mergeSession.ts#L1-L18)
- [mergeRows.ts:1-33](file://ui/src/views/folder-merge/mergeRows.ts#L1-L33)
- [mergeRows.test.ts:1-45](file://ui/src/views/folder-merge/mergeRows.test.ts#L1-L45)
- [FolderMergeView.dom.test.tsx:1-45](file://ui/src/views/folder-merge/FolderMergeView.dom.test.tsx#L1-L45)

## 核心组件

`FolderMergeView` 是一个函数式 React 组件，其输入只有一个 `tab`：

| 属性 | 类型 | 含义 |
|---|---|---|
| `tab` | `Tab` | 包含 `id`、`kind`、`title`，以及 `merge.sessionId`、`base`、`left`、`right` |
| 返回值 | JSX | 显示错误、扫描中、树形列表、计划确认、执行进度或结果报告 |

组件内部通过 `useSyncExternalStore` 订阅 `mergeSession`，从而避免重复创建 React state，也让同一会话的变更能够同步到多个挂载位置。会话字段通过 `session.field('...')` 取出 `[value, setter]` 元组，设置器在会话释放后不再应用。

视图维护以下本地引用和 React state：

| 变量 | 来源 | 用途 |
|---|---|---|
| `session` | `getFolderMergeSession(merge.sessionId)` | 合并会话对象 |
| `error` | `session.field('error')` | 初始扫描失败时的提示 |
| `rows` | `session.field('rows')` | 扫描产生的平铺目录行 |
| `expanded` | `session.field('expanded')` | 展开目录路径集合 |
| `target` | `session.field('target')` | `left`、`right`、`output` |
| `outputPath` | `session.field('outputPath')` | 输出目录；仅在 `output` 模式下参与计划 |
| `decisions` | `session.field('decisions')` | 从 relPath 到显式决策的映射 |
| `phase` | `session.field('phase')` | `tree` → `plan` → `running` → `report` |
| `preview` | `session.field('preview')` | 引擎计划预览 |
| `planOps` | `session.field('planOps')` | 待执行操作 |
| `progress` | `session.field('progress')` | `{ done, total }` |
| `report` | `session.field('report')` | 执行完成后的统计和明细 |

视图有四个显著分支：

1. **错误分支**：当 `error` 非空时展示失败消息与刷新按钮。失败分支区分引擎方法不存在错误 `-32601`，显示“引擎不支持”的本地化提示。
2. **扫描中分支**：`rows` 为空时显示扫描进行中。
3. **三列树视图**：表头分别为名称、Base、Left、Right、决策；每行由 `MergeRowLine` 渲染。
4. **计划、执行进度和结果报告**：由 `phase` 控制，分别对应计划确认页、执行进度条和统计卡片及明细列表。

### 三列表格的外观与交互

表格布局由 `aic-folder-toolbar`、`aic-merge-head` 和 `aic-merge-table` 构成。名称列支持层级缩进，类别标签显示为叶子分类，而目录行则显示目录级聚合文案。

每行的 Base、Left、Right 三列统一显示大小为 `size`、修改时间为 `mtimeMs` 的格式化结果；任一侧不存在时显示短横线。决策列根据有效决策决定按钮集合：

- 若有效决策为 `auto`，按钮顺序为取左、取右、两者、跳过。
- 否则追加“自动”作为回退按钮。
- 当前选择的决策按钮带有高亮类。
- 决策不是 `auto` 时，名称区域还会显示决策标记。

目录行具有额外交互：点击三角形可折叠或展开；双击不会打开冲突窗口，因为 `onOpenConflict` 在非目录行才会触发。

### 逐行决策

`setDecision` 是交互入口。它会先判断是否为目录且存在子项；若是则用顶部通知告知用户“此目录决策会影响子树”。随后调用 `applyDecisionToTree`，把决策写入 `DecisionMap`。

`effectiveDecisionLocal` 负责渲染时的决策计算口径：从自身向上查找显式决策；找到即返回；未找到则为 `auto`。它与 `mergeRows.effectiveDecision` 保持相同语义。

### 批量决策

视图提供三类批量能力：

| 操作 | 触发方式 | 效果 |
|---|---|---|
| 全部展开 | 工具栏展开全部按钮 | 以全部目录路径初始化 `expanded` |
| 全部折叠 | 工具栏全部折叠按钮 | `expanded` 设为空集 |
| 清除决策 | 工具栏清空按钮 | `decisions` 重置为空对象 |

此外，决策状态栏显示总数、自动行数、冲突数、孤立项数和“已解决冲突”进度。冲突解决计数会包含通过目录继承得到的已解决项，使进度更符合实际决策覆盖面。

### 执行流程

`buildPlan` 负责生成计划：若目标是输出但输出路径为空，则只显示提示而不发起请求。成功时更新 `planOps`、`preview` 并将 `phase` 置为 `plan`。请求失败时使用通知消息呈现错误。

`runMerge` 的流程如下：

1. 将 `phase` 置为 `running`。
2. 初始化进度和报告对象。
3. 以 20 为批大小遍历 `pendingOps`。
4. 每次调用 `mergeExecute`，累计各状态数量并把明细追加到报告。
5. 捕获异常时把整批标记为失败，并为每个操作追加失败明细。
6. 更新进度。
7. 执行结束后尝试重新扫描；失败不会影响报告展示。
8. 设置 `report` 并回到 `report` 阶段。

报告页提供三项动作：返回树视图、导出报告文本、下载纯文本报告。报告导出优先写入剪贴板，不可用时仍会尝试下载。

```mermaid
flowchart TD
    Start(["用户点击 生成计划"]) --> CheckOutput{"目标为 输出<br/>且路径为空？"}
    CheckOutput -->|是| ShowNotice["提示需要输出路径"]
    CheckOutput -->|否| CallPlan["调用 dir/mergePlan"]
    CallPlan --> PlanOK{"请求成功？"}
    PlanOK -->|否| ShowError["通知失败消息"]
    PlanOK -->|是| SetPreview["设置 planOps、preview<br/>phase 改为 plan"]
    SetPreview --> RunMerge(["用户点击 执行"])
    RunMerge --> Batch["按 20 条分批调用 dir/mergeExecute"]
    Batch --> ScanAfter{"执行结束"}
    ScanAfter --> FreshScan["尝试重新扫描"]
    FreshScan --> ReportPhase["进入 report 阶段"]
```

**图表来源**
- [FolderMergeView.tsx:126-210](file://ui/src/views/folder-merge/FolderMergeView.tsx#L126-L210)
- [FolderMergeView.tsx:211-265](file://ui/src/views/folder-merge/FolderMergeView.tsx#L211-L265)
- [engineProcess.ts:662-680](file://ui/src/ipc/engineProcess.ts#L662-L680)

## 架构总览

整个合并管线分为四层：UI 层、数据面、会话层和引擎 IPC 层。

```mermaid
graph TB
    subgraph ViewLayer
        View["FolderMergeView"]
        Rows["MergeRowLine"]
    end

    subgraph DataLayer
        MergeRows["mergeRows.ts"]
        State["DecisionMap、MergePreviewRow、MergeDecisionStats"]
    end

    subgraph SessionLayer
        MergeSession["mergeSession.ts"]
        Map["按 sessionId 缓存的会话"]
    end

    subgraph IpcLayer
        RpcScan["dir/mergeScan"]
        RpcPlan["dir/mergePlan"]
        RpcExecute["dir/mergeExecute"]
        Engine["AI 引擎进程"]
    end

    View --> Rows
    View --> MergeRows
    View --> MergeSession
    MergeSession --> Map
    Rows --> MergeRows
    View --> RpcScan
    View --> RpcPlan
    View --> RpcExecute
    RpcScan --> Engine
    RpcPlan --> Engine
    RpcExecute --> Engine
```

**图表来源**
- [FolderMergeView.tsx:1-35](file://ui/src/views/folder-merge/FolderMergeView.tsx#L1-L35)
- [mergeSession.ts:16-82](file://ui/src/views/folder-merge/mergeSession.ts#L16-L82)
- [mergeRows.ts:1-33](file://ui/src/views/folder-merge/mergeRows.ts#L1-L33)
- [engineProcess.ts:662-680](file://ui/src/ipc/engineProcess.ts#L662-L680)

## 详细组件分析

### FolderMergeView 渲染管线

视图采用“阶段 + 数据”的组合方式渲染。每个阶段的 UI 只在 `phase` 匹配时出现，因此历史计划、报告和执行进度不会被后续渲染意外移除。

| 阶段 | 条件 | 主要输出 |
|---|---|---|
| 错误 | `error !== null` | 错误框和刷新按钮 |
| 扫描中 | `!rows` | 扫描运行提示 |
| 树视图 | `phase === 'tree'` | 三列目录树 |
| 计划 | `phase === 'plan'` | 操作摘要和预览表 |
| 执行中 | `phase === 'running'` | 进度条 |
| 报告 | `phase === 'report'` | 统计卡、明细、返回和导出 |

`visibleRows` 通过 `orderedMergeRows(rows, expanded)` 生成。该函数的特点是先把 `parent` 构建成子数组索引，再把目录排在同级元素前面并按名称排序，最后深度优先输出。折叠目录时只输出该目录本身。

`decisionStats` 通过 `mergeDecisionStats(rows, decisions)` 得到。它是统计卡和冲突进度显示的数据源。

#### 决策传播与预览

决策由 `mergeRows.applyDecisionToTree` 处理：

- 总是写入目标路径的决策键。
- 若目标是目录，会把同一前缀的所有后代也写入相同决策。
- 若新决策为 `auto`，删除目标路径以及其后代路径中的既有显式决策。

计划预览由 `mergePreviewFromPlan` 构建，它直接使用 `DirMergePlannedOp` 的 `kind`、`path`、`reason`。这实现了“计划权威”原则：即使某些叶级行已有显式决策，只要引擎没有为其生成操作，预览也不会列出该路径。

#### 双击冲突文件占位

当行的 `conflictLeaf` 为真且该行不是目录时，双击会通过 `setTextMergeRow(row)` 显示模态对话框。对话框只显示标题、占位描述和关闭按钮；真正三向文本合并交互属于后续任务。

```mermaid
sequenceDiagram
    participant User as "用户"
    participant View as "FolderMergeView"
    participant Rows as "mergeRows"
    participant Session as "MergeSession"
    participant IPC as "engineProcess"
    participant Engine as "AI 引擎"

    User->>View: 逐行选择 取左、取右、both 或 skip
    View->>Session: setDecisions(prev => applyDecisionToTree)
    Session-->>View: 触发订阅者重新渲染
    View->>Rows: effectiveDecision / decisionAffectsSubtree
    Rows-->>View: 最终决策及传播提示
    User->>View: 点击 生成计划
    View->>IPC: dir/mergePlan
    IPC->>Engine: 提交 decisions
    Engine-->>IPC: ops 计划
    IPC-->>View: result.ops
    View->>Session: setPhase('plan')
    View->>Rows: mergePreviewFromPlan(decisions, ops)
    User->>View: 点击 执行
    loop 每批最多 20 条
        View->>IPC: dir/mergeExecute(batch)
        IPC->>Engine: 执行 ops
        Engine-->>IPC: DirMergeExecuteResult
        IPC-->>View: 累积统计和明细
    end
    View->>IPC: dir/mergeScan
    IPC-->>View: 刷新 rows
    View->>Session: setPhase('report')
```

**图表来源**
- [FolderMergeView.tsx:87-124](file://ui/src/views/folder-merge/FolderMergeView.tsx#L87-L124)
- [FolderMergeView.tsx:126-210](file://ui/src/views/folder-merge/FolderMergeView.tsx#L126-L210)
- [FolderMergeView.tsx:211-265](file://ui/src/views/folder-merge/FolderMergeView.tsx#L211-L265)
- [engineProcess.ts:662-680](file://ui/src/ipc/engineProcess.ts#L662-L680)

**小节来源**
- [FolderMergeView.tsx:36-200](file://ui/src/views/folder-merge/FolderMergeView.tsx#L36-L200)
- [FolderMergeView.tsx:201-420](file://ui/src/views/folder-merge/FolderMergeView.tsx#L201-L420)
- [mergeRows.ts:34-156](file://ui/src/views/folder-merge/mergeRows.ts#L34-L156)

### mergeRows 数据面

`mergeRows.ts` 是所有无副作用的计算逻辑所在地，适合单元测试，也可以随时替换实现而不用改动视图。

| 导出项 | 作用 |
|---|---|
| `orderedMergeRows` | 以父先于子的深度优先序列输出可见行 |
| `hasMergeChildren` | 判断目录是否存在子项 |
| `defaultExpanded` | 默认展开全部目录 |
| `mergeStateClass` | 把 `rowState` 映射成 CSS 类名 |
| `MERGE_STATE_LABELS` | 目录级聚合状态中文标签 |
| `MERGE_CATEGORY_LABELS` | 叶级 diff3 分类中文标签 |
| `DecisionMap` | relPath 到显式决策映射的类型定义 |
| `effectiveDecision` | 自上而下求值有效决策 |
| `applyDecisionToTree` | 设置决策并处理目录递归 |
| `decisionAffectsSubtree` | 判断是否需要展示子树影响提示 |
| `mergeDecisionStats` | 统计冲突、孤立、显式决策和跳过的数量 |
| `mergePreviewFromPlan` | 用引擎 ops 构建预览行 |
| `summarizeMergePlan` | 统计预览中各类操作数量 |
| `exportMergeReportText` | 导出报告为纯文本 |

#### 树排序与可见性

`orderedMergeRows` 先用 `parent` 建立子节点表，再把每个子列表按 `kind` 和 `name` 排序。排序后目录排在普通文件之前，同级目录和文件按名称比较。输出阶段再根据 `expanded` 决定是否递归遍历。

```mermaid
flowchart TD
    Input["平铺 DirMergeRow[]"] --> BuildIndex["按 parent 建子节点索引"]
    BuildIndex --> Sort["子目录按 kind 和 name 排序"]
    Sort --> Walk["深度优先遍历根子节点"]
    Walk --> Output["输出父行"]
    Output --> CheckExpand{"是目录且已展开？"}
    CheckExpand -->|是| WalkChild["递归输出子节点"]
    CheckExpand -->|否| Continue["继续下一个同级节点"]
    WalkChild --> Output
    Continue --> Done["返回有序行数组"]
```

**图表来源**
- [mergeRows.ts:34-71](file://ui/src/views/folder-merge/mergeRows.ts#L34-L71)

#### 决策状态机

有效决策遵循“自身显式 > 最近祖先显式 > auto”的规则。这意味着：

- 对目录 `d` 设 `takeLeft`，子项 `d/cf` 和 `d/lc` 都会读取为 `takeLeft`。
- 若在 `d/sub` 上设置了显式决策，则子项优先读取 `d/sub` 的值，而不是 `d` 的值。
- 对目录设置为 `auto` 会清理该目录及其后代的显式决策，让结果回归分类默认行为。

```mermaid
flowchart TD
    Row["行 relPath"] --> Own{"自身有显式决策？"}
    Own -->|是| UseOwn["返回自身决策"]
    Own -->|否| Ancestors["收集祖先链"]
    Ancestors --> FindAnc{"最近祖先有显式决策？"}
    FindAnc -->|是| UseAnc["返回最近祖先决策"]
    FindAnc -->|否| UseAuto["返回 auto"]
    UseOwn --> End["有效决策"]
    UseAnc --> End
    UseAuto --> End
```

**图表来源**
- [mergeRows.ts:118-156](file://ui/src/views/folder-merge/mergeRows.ts#L118-L156)

`applyDecisionToTree` 与 `decisionAffectsSubtree` 共同支撑交互提示与预期：当用户在目录上做决策且目录下仍有子项时，应提示该操作会覆盖整个子树；`mergeDecisionStats` 在统计时会把继承到的非 `auto` 冲突决策也算作“已解决”。

**小节来源**
- [mergeRows.ts:34-71](file://ui/src/views/folder-merge/mergeRows.ts#L34-L71)
- [mergeRows.ts:118-200](file://ui/src/views/folder-merge/mergeRows.ts#L118-L200)
- [mergeRows.test.ts:70-200](file://ui/src/views/folder-merge/mergeRows.test.ts#L70-L200)

### mergeSession 会话管理

`mergeSession.ts` 通过 `MergeSession` 类封装合并视图的跨生命周期状态。关键点如下：

| 字段 | 类型 | 语义 |
|---|---|---|
| `released` | `boolean` | 会话是否已被销毁；销毁后任何 setter 都不会再写状态 |
| `scanPromise` | `Promise` 或 `null` | 在途扫描的共享 promise，防止并发扫描 |
| `scanGeneration` | `number` | 扫描版本；迟到结果只保留最新版本 |
| `listeners` | `Set` | 订阅者集合 |
| `state` | `MergeViewState` | 单例合并视图状态 |

`getFolderMergeSession(sessionId)` 在内部 `sessions` Map 中查找或新建会话。`deleteFolderMergeSession` 调用 `release()` 清空监听器并从 Map 删除。

`field(key)` 返回 `[currentValue, setter]`，setter 会：

1. 检查 `released`。
2. 把函数式更新转为对新状态的求值。
3. 返回浅拷贝的新 state 对象。
4. 回调所有订阅者。

这种写法让 `useSyncExternalStore` 能安全接收 state 引用变化，同时避免在每个字段变更后产生多余中间对象。

```mermaid
classDiagram
    class MergeSession {
        +boolean released
        +Promise scanPromise
        +number scanGeneration
        -Set listeners
        -MergeViewState state
        +subscribe(listener) Function
        +getSnapshot() MergeViewState
        +field(key) array
        +release() void
    }

    class MergeViewState {
        +string error
        +array rows
        +Set expanded
        +string target
        +string outputPath
        +object decisions
        +string phase
        +array preview
        +array planOps
        +object progress
        +object report
    }

    class SessionStore {
        +Map sessions
        +getFolderMergeSession(sessionId) MergeSession
        +deleteFolderMergeSession(sessionId) void
    }

    MergeSession --> MergeViewState : "持有"
    SessionStore --> MergeSession : "缓存和管理"
```

**图表来源**
- [mergeSession.ts:1-82](file://ui/src/views/folder-merge/mergeSession.ts#L1-L82)

会话与 `FolderMergeView` 的关系符合外部 store 模式：视图只提供查询和更新接口，具体派发逻辑由视图中各个 async 函数负责，例如扫描守卫、计划失效策略和计划参数过期校验。

**小节来源**
- [mergeSession.ts:1-82](file://ui/src/views/folder-merge/mergeSession.ts#L1-L82)
- [FolderMergeView.dom.test.tsx:38-124](file://ui/src/views/folder-merge/FolderMergeView.dom.test.tsx#L38-L124)

### 与底层 AI 方法的调用序列

`FolderMergeView` 不直接构造 RPC 请求参数以外的业务语义。引擎调用集中在 `engineProcess` 的三个函数：

| 函数 | 方法名 | 超时 | 主要输入 | 主要输出 |
|---|---:|---:|---|---|
| `mergeScan` | `dir/mergeScan` | 60 秒 | `sessionId`、`base`、`left`、`right` | `DirMergeScanResult.rows` |
| `mergePlan` | `dir/mergePlan` | 60 秒 | `sessionId`、`target`、`decisions`、可选 `outputPath` | `ops` 执行清单 |
| `mergeExecute` | `dir/mergeExecute` | 120 秒 | `sessionId`、`target`、`ops`、可选 `outputPath` | 累计统计、明细、日志 |

视图还通过 `trackSession` 上报会话基本信息，并通过 `closeSession` 关闭会话。注意 `session/close` 的关闭流程由 Shell 层负责，视图主要负责在卸载时清理会话引用和触发 Shell 关闭。

典型调用顺序为：

1. 组件挂载后调用 `mergeScan`。
2. 用户选择决策后点击“生成计划”，调用 `dir/mergePlan`。
3. 确认后分批调用 `dir/mergeExecute`。
4. 执行后再次调用 `mergeScan` 刷新展示。
5. 关闭标签页时，Shell 调用 `session/close`。

```mermaid
sequenceDiagram
    participant View as "FolderMergeView"
    participant Scan as "dir/mergeScan"
    participant Plan as "dir/mergePlan"
    participant Execute as "dir/mergeExecute"
    participant Close as "session/close"

    View->>Scan: base/left/right
    Scan-->>View: rows
    View->>Plan: decisions、target、outputPath
    Plan-->>View: ops 执行清单
    View->>Execute: 第一批 ops
    Execute-->>View: 批量结果
    View->>Execute: 剩余批次的 ops
    Execute-->>View: 剩余结果
    View->>Scan: 刷新展示
    View->>Close: Shell 层会话关闭
```

**图表来源**
- [FolderMergeView.tsx:87-124](file://ui/src/views/folder-merge/FolderMergeView.tsx#L87-L124)
- [FolderMergeView.tsx:126-210](file://ui/src/views/folder-merge/FolderMergeView.tsx#L126-L210)
- [FolderMergeView.tsx:211-265](file://ui/src/views/folder-merge/FolderMergeView.tsx#L211-L265)
- [engineProcess.ts:662-680](file://ui/src/ipc/engineProcess.ts#L662-L680)

#### 关键类型含义

| 类型 | 取值 | 含义 |
|---|---|---|
| `DirMergeDecision` | `auto`、`takeLeft`、`takeRight`、`both`、`skip` | 行决策；目录决策会传播到子树 |
| `DirMergeRowState` | `same`、`auto`、`conflict`、`orphan` | 行级着色口径 |
| `DirMergeCategory` | `same`、`leftChanged`、`rightChanged`、`bothSame`、`deletedRight`、`deletedLeft`、`conflict`、`leftOnly`、`rightOnly`、`baseOnly` | 叶级 diff3 分类 |
| `DirMergeTarget` | `left`、`right`、`output` | 合并目标 |
| `DirMergeOpKind` | `takeLeft`、`takeRight`、`deleteTarget`、`keep` | 引擎计划的动作 |
| `DirMergePlannedOp` | `{ kind, path, reason }` | 一次合并操作；`reason` 是引擎生成的解释 |
| `DirMergeExecStatus` | `copied`、`deleted`、`touched`、`planned`、`skipped`、`failed` | 执行明细的状态 |
| `DirMergeRow` | 包含 `relPath`、`name`、`kind`、`base`、`left`、`right`、`category`、`rowState`、`parent`、`depth`、`conflictLeaf` | 三路合并的平铺行 |

这些类型均位于 `protocol/generated`，并与 Rust 端的对齐类型保持一致。视图不应自行枚举未知取值，遇到未来新增的 `rowState`、`category`、`opKind` 时应优先通过 `switch` 默认分支降级显示。

**小节来源**
- [DirMergeDecision.ts:1-6](file://ui/src/protocol/generated/DirMergeDecision.ts#L1-L6)
- [DirMergeRowState.ts:1-6](file://ui/src/protocol/generated/DirMergeRowState.ts#L1-L6)
- [DirMergeCategory.ts:1-6](file://ui/src/protocol/generated/DirMergeCategory.ts#L1-L6)
- [DirMergeTarget.ts:1-6](file://ui/src/protocol/generated/DirMergeTarget.ts#L1-L6)
- [DirMergeOpKind.ts:1-6](file://ui/src/protocol/generated/DirMergeOpKind.ts#L1-L6)
- [DirMergePlannedOp.ts:1-8](file://ui/src/protocol/generated/DirMergePlannedOp.ts#L1-L8)
- [DirMergeExecStatus.ts:1-6](file://ui/src/protocol/generated/DirMergeExecStatus.ts#L1-L6)
- [DirMergeRow.ts:1-18](file://ui/src/protocol/generated/DirMergeRow.ts#L1-L18)

## 依赖关系分析

```mermaid
graph LR
    A["FolderMergeView.tsx"] --> B["mergeRows.ts"]
    A --> C["mergeSession.ts"]
    A --> D["engineProcess.ts"]
    B --> E["协议类型"]
    C --> F["协议类型"]
    D --> E
    D --> G["JSON-RPC 传输"]
    H["mergeRows.test.ts"] --> B
    I["FolderMergeView.dom.test.tsx"] --> A
    I --> D
```

**图表来源**
- [FolderMergeView.tsx:1-28](file://ui/src/views/folder-merge/FolderMergeView.tsx#L1-L28)
- [mergeRows.test.ts:1-20](file://ui/src/views/folder-merge/mergeRows.test.ts#L1-L20)
- [FolderMergeView.dom.test.tsx:1-25](file://ui/src/views/folder-merge/FolderMergeView.dom.test.tsx#L1-L25)

依赖方向较为清晰：

- 视图依赖数据面和会话。
- 数据面不依赖视图。
- 会话只依赖协议类型和数据行相关类型。
- 引擎封装函数依赖协议类型和传输层。

潜在的耦合点是 `effectiveDecisionLocal` 与 `mergeRows.effectiveDecision` 各自实现了一部分祖先链查询。目前两个实现语义一致，但若修改继承算法，应同步更新两者的实现，并通过现有单元测试覆盖。

**小节来源**
- [FolderMergeView.tsx:1-35](file://ui/src/views/folder-merge/FolderMergeView.tsx#L1-L35)
- [mergeRows.ts:1-33](file://ui/src/views/folder-merge/mergeRows.ts#L1-L33)
- [mergeSession.ts:1-18](file://ui/src/views/folder-merge/mergeSession.ts#L1-L18)

## 性能考虑

该视图的性能设计主要集中在三个方面：

1. **DFS 线性转换**：`orderedMergeRows` 只做一次父子索引和一次前序输出，时间复杂度与行数成线性关系。
2. **外部 store 复用**：`useSyncExternalStore` 配合会话快照避免大量重复 state 订阅开销，同时防止 StrictMode 下双挂载带来的扫描竞争。
3. **批次执行**：`EXEC_BATCH_SIZE` 固定为 20，避免一次性把全部操作发送到引擎，也让进度可以逐步更新。
4. **计划失效策略**：目标和输出路径变更后立即清空旧计划和预览，避免延迟计算。
5. **扫描幂等保护**：通过 `scanPromise` 和 `scanGeneration` 让并发或老结果无法覆盖新版本数据。

对于超大目录，瓶颈可能出现在第一次 `mergeScan` 返回全部平铺行时，以及 `effectiveDecision` 逐层查找祖先链时。如果后续行数明显增长，可考虑：

- 把常用祖先决策加入快速查找缓存。
- 对预览行进行虚拟滚动。
- 把计划预览拆分为分页加载。
- 在执行期间禁用用户交互以减少状态抖动。

上述优化应保持“计划权威”不变：预览始终来自 `DirMergePlannedOp`。

## 故障排查

| 现象 | 可能原因 | 处理方式 |
|---|---|---|
| 首次打开报错“引擎不支持” | RPC 返回 `-32601`，引擎未实现 `dir/mergeScan` | 检查后端版本并刷新 |
| 扫描中看不到结果 | `mergeScan` 仍在执行 | 等待并观察状态；切走再切回会复用同一 promise |
| 强制刷新后仍看到旧行 | 旧扫描结果迟到 | 已有 `scanGeneration` 守卫阻止旧结果覆盖 |
| 决策没有应用到子树 | 目标不是目录或目录下无子项 | 提示已在 `decisionAffectsSubtree` 中暴露 |
| 计划列表中缺少某决策行 | 引擎未为该路径生成 op | 计划由引擎权威；可在决策页调整后再重新生成计划 |
| 输出目录为空时不能执行 | `buildPlan` 提前返回 | 填写输出路径后再点击“生成计划” |
| 执行中途网络失败 | `mergeExecute` 抛出异常 | 当前批次被计入失败，明细记录错误消息 |
| 执行后目录颜色未更新 | 重建扫描失败 | 视图保持旧行，但不阻塞报告展示 |
| 标签页重新挂载后丢失 | 未正确恢复 `decisions`、`target`、`outputPath`、`phase`、`planOps`、`preview` | 这些字段都保存在 `MergeSession` 中，应在卸载时不主动释放会话 |

错误呈现有两类：

1. **错误状态分支**：`setSession.error` 配合 `error` 分支，主要用于 `mergeScan` 失败。
2. **通知提示**：`setNotice` 用于短期反馈，例如输出路径缺失、目录决策传播、计划失败和报告导出成功。

计划失败使用 `setNotice`，因为它属于阶段性提示而非整体视图错误；执行失败则既更新 `report.failed` 又追加每条明细，便于定位具体失败路径。

**小节来源**
- [FolderMergeView.tsx:87-124](file://ui/src/views/folder-merge/FolderMergeView.tsx#L87-L124)
- [FolderMergeView.tsx:126-210](file://ui/src/views/folder-merge/FolderMergeView.tsx#L126-L210)
- [FolderMergeView.tsx:211-265](file://ui/src/views/folder-merge/FolderMergeView.tsx#L211-L265)

## 结论

`FolderMergeView` 把三路文件夹合并拆分为清晰的四个阶段：树视图、计划确认、执行进度、结果报告。它通过 `mergeRows.ts` 的纯函数维持树序、着色、决策传播和统计，通过 `mergeSession.ts` 的外部 store 保持会话级别的选择和计划不因标签页切换而丢失，再通过 `engineProcess` 中的 `dir/mergeScan`、`dir/mergePlan`、`dir/mergeExecute` 与 Rust 引擎通信。

最重要的工程约束已经内置：

- 引擎返回的 `DirMergePlannedOp[]` 是计划唯一真相来源。
- 有效决策按“自身 > 祖先 > auto”计算。
- 目录决策递归覆盖子树。
- 执行分批推进，失败明细逐条落盘。
- 会话状态按 `sessionId` 隔离并可安全释放。

如果要扩展该视图，建议优先在 `mergeRows.ts` 增加纯函数，然后通过 `mergeDecisionStats`、`mergePreviewFromPlan` 或 `exportMergeReportText` 暴露给视图，而不是直接修改渲染分支。这样既能保持测试稳定，又能减少 UI 与引擎语义之间的二次推导风险。

## 附录：最小使用示例与类型速查

### 最小使用示例

要使用 `FolderMergeView`，只需从 Shell 提供一个带 `merge` 字段的 `Tab`，其中包含 `sessionId` 和三目录路径。

| 字段 | 示例值 | 说明 |
|---|---|---|
| `tab.id` | `"my-merge"` | 标签页唯一标识 |
| `tab.kind` | `"merge"` | 表明这是一个合并视图 |
| `tab.title` | `"文件夹合并"` | 标签页标题 |
| `merge.sessionId` | `"merge-session-1"` | 会话标识，也是 `mergeSession` 的 key |
| `merge.base` | `"/a/base"` | base 目录 |
| `merge.left` | `"/a/left"` | left 目录 |
| `merge.right` | `"/a/right"` | right 目录 |

视图挂载后会：

1. 自动调用 `dir/mergeScan`。
2. 在扫描成功后显示三列目录树。
3. 允许逐行选择决策或点击“展开全部”。
4. 点击“生成计划”后显示由引擎输出的操作预览。
5. 点击“执行”后分批执行并展示报告。

卸载时，`mergeSession.release()` 会停止通知和更新；真正关闭引擎会话由 Shell 层的标签页关闭流程触发。

### 使用要点

- 不要把 `decisions` 当成执行命令，它只是决策声明；只有 `mergePlan` 后才能拿到可执行清单。
- 不要把预览行当作唯一权威；预览只是 `DirMergePlannedOp` 的友好展示。
- 不要修改 `DirMergeRow`、`DirMergePlannedOp`、`DirMergeDecision` 等协议类型；它们由 Rust 代码生成。
- 如果需要在自定义面板展示决策，请使用 `effectiveDecision`，不要用简单的 `decisions[row.relPath]`，否则会忽略祖先继承。
- 如果下游要添加新的 `opKind`、`category` 或 `rowState`，应先扩展 `DirMergeOpKind`、`DirMergeCategory`、`DirMergeRowState` 及 `mergeRows.ts` 的标签映射。

### 常见渲染分支参考

| 场景 | 使用数据 |
|---|---|
| 行状态颜色 | `row.rowState` 经 `mergeStateClass` |
| 叶子类别文案 | `row.category` 经 `MERGE_CATEGORY_LABELS` |
| 目录聚合文案 | `row.rowState` 经 `MERGE_STATE_LABELS` |
| 决策按钮集合 | 基于 `effectiveDecisionLocal(row)` |
| 计划动作标签 | `p.op` 经 `OP_LABELS` |
| 决策标签 | `p.decision` 经 `DECISION_LABELS` |

**小节来源**
- [FolderMergeView.dom.test.tsx:14-37](file://ui/src/views/folder-merge/FolderMergeView.dom.test.tsx#L14-L37)
- [FolderMergeView.tsx:38-76](file://ui/src/views/folder-merge/FolderMergeView.tsx#L38-L76)
- [FolderMergeView.tsx:420-646](file://ui/src/views/folder-merge/FolderMergeView.tsx#L420-L646)
- [mergeRows.ts:72-117](file://ui/src/views/folder-merge/mergeRows.ts#L72-L117)