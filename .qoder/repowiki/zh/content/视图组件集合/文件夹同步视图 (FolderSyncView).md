# 文件夹同步视图 (FolderSyncView)

<cite>
**本文引用的文件**   
- [FolderSyncView.tsx](file://ui/src/views/folder-sync/FolderSyncView.tsx)
- [syncPlan.ts](file://ui/src/views/folder-sync/syncPlan.ts)
- [syncPlan.test.ts](file://ui/src/views/folder-sync/syncPlan.test.ts)
- [FolderSyncView.dom.test.tsx](file://ui/src/views/folder-sync/FolderSyncView.dom.test.tsx)
- [SyncPreset.ts](file://ui/src/protocol/generated/SyncPreset.ts)
- [SyncRule.ts](file://ui/src/protocol/generated/SyncRule.ts)
- [DirDelta.ts](file://ui/src/protocol/generated/DirDelta.ts)
- [DirExecuteOp.ts](file://ui/src/protocol/generated/DirExecuteOp.ts)
- [DirExecuteOpKind.ts](file://ui/src/protocol/generated/DirExecuteOpKind.ts)
- [DirExecuteOpStatus.ts](file://ui/src/protocol/generated/DirExecuteOpStatus.ts)
- [DirExecuteOpResult.ts](file://ui/src/protocol/generated/DirExecuteOpResult.ts)
- [DirExecuteParams.ts](file://ui/src/protocol/generated/DirExecuteParams.ts)
- [DirExecuteResult.ts](file://ui/src/protocol/generated/DirExecuteResult.ts)
- [DirOperateParams.ts](file://ui/src/protocol/generated/DirOperateParams.ts)
- [DirOperateResult.ts](file://ui/src/protocol/generated/DirOperateResult.ts)
- [types.ts](file://ui/src/protocol/types.ts)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能与执行特性](#性能与执行特性)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 简介

`FolderSyncView` 是 `ai-compare` 的“文件夹同步”用户界面入口，位于 `ui/src/views/folder-sync`。它的职责是把两个目录的比较结果翻译成“下一步要做什么”，让用户在落盘前确认，并分批真正执行这些操作。

它的设计重点有三个：

1. **可预览、可改写**。计划不是黑盒；用户可以在每条操作上切换“按预设”“保持不变”“复制到左/右”“删除左侧/右侧”。
2. **策略独立于预设**。五个预设决定“大概做什么”，同步策略决定“对镜像、时间戳和只读侧怎么调整”。
3. **部分成功语义**。一次执行可能既有成功也有失败或跳过，UI 用进度条、统计卡和明细行一起表达这个事实，而不是只报一个成功或失败。

该组件通过 `tab.sync` 拿到会话信息，复用文件夹比较的 `dir/open` 会话，再调用 `dir/operate` 生成计划、`dir/execute` 分批执行，最后导出文本报告。

## 项目结构

| 文件 | 主要责任 |
|---|---|
| [FolderSyncView.tsx](file://ui/src/views/folder-sync/FolderSyncView.tsx) | React 组件：阶段状态机、预设计划请求、批量执行、进度与结果渲染 |
| [syncPlan.ts](file://ui/src/views/folder-sync/syncPlan.ts) | 纯函数数据面：策略施加、预览行合成、统计聚合、报告导出 |
| [syncPlan.test.ts](file://ui/src/views/folder-sync/syncPlan.test.ts) | 测试引擎策略行为、预览行状态机与导出逻辑 |
| [FolderSyncView.dom.test.tsx](file://ui/src/views/folder-sync/FolderSyncView.dom.test.tsx) | 真实渲染与交互测试：异名对齐、取消、预览到执行的地址一致性 |
| `generated/` 类型 | 由 Rust 协议生成的权威数据类型，负责 UI 与引擎之间的契约 |

```mermaid
graph TB
    Tab["Tab 同步页签<br/>left / right / sessionId"] --> FolderSyncView["FolderSyncView"]
    FolderSyncView --> DirCache["目录比较缓存"]
    FolderSyncView --> SyncPlan["syncPlan 纯函数层"]
    FolderSyncView --> EngineProcess["ipc/engineProcess<br/>openFolder / planOperations / executeOperations"]
    EngineProcess --> Engine["AI 引擎<br/>dir/open → dir/operate → dir/execute"]
    SyncPlan --> Types["协议类型<br/>PlannedOperation / DirExecuteOp / SyncStrategyUi"]
```

**图示来源** 
- [FolderSyncView.tsx:1-200](file://ui/src/views/folder-sync/FolderSyncView.tsx#L1-L200)
- [syncPlan.ts:1-120](file://ui/src/views/folder-sync/syncPlan.ts#L1-L120)

**章节来源**
- [FolderSyncView.tsx:1-60](file://ui/src/views/folder-sync/FolderSyncView.tsx#L1-L60)
- [syncPlan.ts:1-20](file://ui/src/views/folder-sync/syncPlan.ts#L1-L20)
- [types.ts:1-40](file://ui/src/protocol/types.ts#L1-L40)

## 核心组件

### FolderSyncView 的职责

`FolderSyncView` 是一个接收 `tab` 的 React 函数组件。它从 `tab.sync` 中读取 `sessionId`、`left` 和 `right`，把这两个目录接入已有的文件夹比较会话，然后管理四个阶段：

1. **准备**：挂载缓存、打开目录、记录会话、等待首屏 delta。
2. **设置**：选择同步方向（预设）和调整策略。
3. **计划预览**：显示每行的最终动作、方向、警告与原因，并允许逐项改写。
4. **运行与报告**：分批执行、更新进度条、汇总成功/跳过/失败明细。

#### 对外输入：props

组件目前只暴露一个 props：

| 名称 | 类型 | 含义 |
|---|---|---|
| `tab` | `Tab` | 包含 `kind === 'sync'` 以及 `sync.sessionId`、`sync.left`、`sync.right` 的页签模型 |

组件没有公开事件回调、方法 ref 或子组件接口。当前实现下，它是内部由 Shell 页签系统驱动使用的展示组件；新增交互应当通过扩展 `Tab`、状态或外部 Store，而不是直接为组件添加复杂回调签名。

**章节来源**
- [FolderSyncView.tsx:60-90](file://ui/src/views/folder-sync/FolderSyncView.tsx#L60-L90)
- [types.ts:1-40](file://ui/src/protocol/types.ts#L1-L40)

#### 内部状态

| 状态 | 作用 |
|---|---|
| `ready` | 表示 `dir/open` 已完成，才可启用预设与“生成计划”按钮 |
| `error` | 打开失败时显示错误框 |
| `preset` | 当前选择的同步预设 |
| `strategy` | 当前同步策略 |
| `phase` | 四阶段状态机：`setup`、`plan`、`running`、`report` |
| `planRows` | 计划预览行 |
| `overrides` | 每项操作的逐项改写映射 |
| `progress` | `{ done, total }` 执行进度 |
| `report` | 聚合后的执行报告 |
| `reportPreset` | 报告标题所用的预设显示名 |
| `cancelRef` | 长循环使用的取消标记 |
| `basePlan` | 基线计划及原始行，供改写后重新合成预览行 |

其中最重要的三个组合是：

- `phase` 控制整块渲染管线。
- `planRows` 是渲染与执行共同的数据源：它既决定表格内容，也通过 `planRowsToExecuteOps` 决定真正传给引擎的操作。
- `basePlan` 保证预览行始终可以回退到引擎返回的计划，并用最新 `overrides` 重新计算。

**章节来源**
- [FolderSyncView.tsx:80-120](file://ui/src/views/folder-sync/FolderSyncView.tsx#L80-L120)

### syncPlan.ts 的职责

`syncPlan.ts` 是客户端同步数据面的核心。它不渲染任何 JSX，只做四类纯函数工作：

1. **策略施加**：在引擎计划上应用删除孤立项、左侧优先、只读侧跳过、空目录开关。
2. **地址派生**：当用户把某行改写成不同方向或不同操作时，重新计算真实 source/target/operation 路径。
3. **预览行合成**：把引擎计划、策略跳过项和用户改写合并成一行一条 `SyncPlanRow`。
4. **统计与报告**：汇总计划摘要、聚和执行结果、导出可读文本。

**章节来源**
- [syncPlan.ts:1-25](file://ui/src/views/folder-sync/syncPlan.ts#L1-L25)

## 架构总览

从用户点击“生成计划”到报告导出，整个调用序列如下：

```mermaid
sequenceDiagram
    participant User as "用户"
    participant View as "FolderSyncView"
    participant Plan as "syncPlan"
    participant IPC as "ipc/engineProcess"
    participant Engine as "AI 引擎"

    User->>View: 打开同步页签
    View->>IPC: openFolder(left, right)
    IPC-->>View: 目录 delta 增量刷新
    View->>View: ready = true

    User->>View: 选择预设并点击“生成计划”
    View->>IPC: planOperations(preset)
    IPC->>Engine: dir/operate
    Engine-->>IPC: DirOperateResult(plan, total)
    IPC-->>View: 预设计划
    View->>Plan: applyStrategyToPlan(plan, rows, strategy)
    View->>Plan: buildSyncPlanRows(ops, skipped, rows, overrides)
    Plan-->>View: 预览行与统计

    User->>View: 点击确认执行
    View->>IPC: executeOperations(batch)
    IPC->>Engine: dir/execute
    Engine-->>IPC: DirExecuteResult(succeeded, failed, skipped)
    View->>Plan: reportFromExecute(result)
    Plan-->>View: 执行报告
    View->>User: 进度条与统计卡片
```

**图示来源** 
- [FolderSyncView.tsx:120-200](file://ui/src/views/folder-sync/FolderSyncView.tsx#L120-L200)
- [FolderSyncView.tsx:200-230](file://ui/src/views/folder-sync/FolderSyncView.tsx#L200-L230)
- [syncPlan.ts:45-120](file://ui/src/views/folder-sync/syncPlan.ts#L45-L120)
- [DirOperateParams.ts:1-20](file://ui/src/protocol/generated/DirOperateParams.ts#L1-L20)
- [DirExecuteParams.ts:1-8](file://ui/src/protocol/generated/DirExecuteParams.ts#L1-L8)
- [DirExecuteResult.ts:1-8](file://ui/src/protocol/generated/DirExecuteResult.ts#L1-L8)

## 详细组件分析

### 外观与交互模式

视图分为左右两条根路径，并通过下拉菜单选择同步方向。当前实现使用五类预设值代表常见的同步语义，而不是用单一布尔值表达方向。

#### 五类同步预设

| 预设值 | 典型语义 |
|---|---|
| `mirrorLeftToRight` | 以左侧为主做镜像：右侧缺少则复制过去，右侧多余通常会被镜像删除计划覆盖 |
| `mirrorRightToLeft` | 以右侧为主做镜像 |
| `updateLeftToRight` | 补充式从左到右更新 |
| `updateRightToLeft` | 补充式从右到左更新 |
| `updateBoth` | 两侧都参与更新的更复杂情况 |

这些值来自 `[SyncPreset.ts](file://ui/src/protocol/generated/SyncPreset.ts)`，并由 `folder-compare/dirOps` 中的常量提供标签。

**章节来源**
- [FolderSyncView.tsx:230-270](file://ui/src/views/folder-sync/FolderSyncView.tsx#L230-L270)
- [SyncPreset.ts:1-6](file://ui/src/protocol/generated/SyncPreset.ts#L1-L6)
- [types.ts:1-40](file://ui/src/protocol/types.ts#L1-L40)

#### 同步策略

策略位于预设下方，用于微调“默认计划如何被安全处理”。

| 选项 | 默认值 | 语义 |
|---|---:|---|
| 保留孤立项 | `true` | 关闭后，镜像产生的删除孤立项进入执行；开启后被策略跳过 |
| 时间戳冲突策略 | 较新优先 | 左侧优先会把差异行的右→左复制改向为左→右 |
| 只读侧 | 无 | 该侧的任何写入复制或删除都被跳过 |
| 同步空文件夹 | `true` | 关闭后，孤立叶子空目录被跳过 |

**章节来源**
- [syncPlan.ts:25-45](file://ui/src/views/folder-sync/syncPlan.ts#L25-L45)
- [FolderSyncView.tsx:265-315](file://ui/src/views/folder-sync/FolderSyncView.tsx#L265-L315)
- [syncPlan.test.ts:40-110](file://ui/src/views/folder-sync/syncPlan.test.ts#L40-L110)

#### 计划预览表

计划表每行包含四个重要视觉维度：

1. **最终动作**：例如复制、删除或对时。
2. **真实路径**：与最终执行路径一致；异名对齐时可能与行 id 不同。
3. **方向色**：左→右、右→左或不带方向。
4. **删除警示**：删除操作标记为危险项，并在工具提示中给出确认语义。

预览支持四项改写：

| 改写值 | 行为 |
|---|---|
| 按预设 | 不改变引擎原动作 |
| 保持不变 | 不产生执行载荷 |
| 复制到右 | 派生左→右的真实地址 |
| 复制到左 | 派生右→左的真实地址 |
| 删除左侧 | 以左侧真实路径作为删除操作路径 |
| 删除右侧 | 以右侧真实路径作为删除操作路径 |

**章节来源**
- [syncPlan.ts:170-245](file://ui/src/views/folder-sync/syncPlan.ts#L170-L245)
- [syncPlan.ts:250-365](file://ui/src/views/folder-sync/syncPlan.ts#L250-L365)
- [FolderSyncView.tsx:345-430](file://ui/src/views/folder-sync/FolderSyncView.tsx#L345-L430)

#### 运行中状态

执行阶段显示百分比进度条。批大小硬编码为 20，目的是让大批量目录仍然有连续推进感。

取消按钮会做两件事：

- 将 `cancelRef.current` 置为 `true`；
- 调用 `cancelEngineRequest('dir/execute')`，把取消信号发给引擎。

需要注意，取消不能立即中断已经在磁盘操作中进度的那一批；它只能阻止后续批次继续发起。因此取消仍会出现在报告中，并把剩余待处理项记作跳过。

**章节来源**
- [FolderSyncView.tsx:90-95](file://ui/src/views/folder-sync/FolderSyncView.tsx#L90-L95)
- [FolderSyncView.tsx:200-230](file://ui/src/views/folder-sync/FolderSyncView.tsx#L200-L230)
- [FolderSyncView.tsx:460-505](file://ui/src/views/folder-sync/FolderSyncView.tsx#L460-L505)

#### 报告页面

报告页面展示五张统计卡，并列出全部明细。每一项的状态来自引擎响应，可能是 `succeeded`、`failed` 或 `skipped`。报告还可以导出为文本，优先尝试剪贴板，失败时改为下载文件。

**章节来源**
- [FolderSyncView.tsx:232-253](file://ui/src/views/folder-sync/FolderSyncView.tsx#L232-L253)
- [FolderSyncView.tsx:505-529](file://ui/src/views/folder-sync/FolderSyncView.tsx#L505-L529)
- [syncPlan.ts:380-500](file://ui/src/views/folder-sync/syncPlan.ts#L380-L500)

### 计划生成管线

计划生成由 `acceptPlan` 负责。其流程是：

1. 调用 `planOperations` 发送 `dir/operate`。
2. 从目录缓存取出可见行。
3. 调用 `applyStrategyToPlan` 进行策略叠加。
4. 调用 `buildSyncPlanRows` 生成预览行。
5. 切换到 `plan` 阶段。

如果引擎不支持该方法，RPC 错误码 `-32601` 会被转换为“引擎不受支持”提示，而不是普通失败消息。

```mermaid
flowchart TD
    Start["接受计划"] --> CallOperate["调用 planOperations"]
    CallOperate --> Strategy["applyStrategyToPlan"]
    Strategy --> BuildRows["buildSyncPlanRows"]
    BuildRows --> PhasePlan["phase = plan"]
    Start -->|引擎不支持| NoticeEngine["显示引擎不受支持"]
    CallOperate -->|其他错误| NoticeError["显示失败消息"]
```

**图示来源** 
- [FolderSyncView.tsx:120-175](file://ui/src/views/folder-sync/FolderSyncView.tsx#L120-L175)
- [syncPlan.ts:45-120](file://ui/src/views/folder-sync/syncPlan.ts#L45-L120)

**章节来源**
- [FolderSyncView.tsx:120-175](file://ui/src/views/folder-sync/FolderSyncView.tsx#L120-L175)

### 执行管线与部分成功报告

执行由 `runSync` 负责。它维护一个按 20 项切分的循环：

1. 初始化累计报告对象。
2. 每批切片，先检查取消标志。
3. 调用 `executeOperations`。
4. 用 `reportFromExecute` 把引擎三清单转化为 UI 报告的分类计数。
5. 累计 `copied`、`deleted`、`touched`、`skipped`、`failed`。
6. 遇到批量调用异常时，把这一整批计入失败并补充失败明细。
7. 每次迭代更新进度条。
8. 循环结束后进入报告阶段。

`reportFromExecute` 的核心语义是：

- `delete` 转为 `deleted`；
- `touch` 转为 `touched`；
- 其它成功项归类为 `copied`；
- `skipped` 和 `failed` 分别入明细并计入对应计数；
- `cancelled` 透传到报告，用于显示“已取消”标签。

```mermaid
stateDiagram-v2
    [*] --> 设置
    设置 --> 计划预览 : "生成计划"
    计划预览 --> 运行中 : "确认执行"
    运行中 --> 报告 : "全部批次结束或取消"
    报告 --> 设置 : "返回列表"
```

**图示来源** 
- [FolderSyncView.tsx:200-230](file://ui/src/views/folder-sync/FolderSyncView.tsx#L200-L230)
- [FolderSyncView.tsx:232-253](file://ui/src/views/folder-sync/FolderSyncView.tsx#L232-L253)

**章节来源**
- [FolderSyncView.tsx:200-230](file://ui/src/views/folder-sync/FolderSyncView.tsx#L200-L230)
- [FolderSyncView.tsx:232-253](file://ui/src/views/folder-sync/FolderSyncView.tsx#L232-L253)
- [syncPlan.ts:380-465](file://ui/src/views/folder-sync/syncPlan.ts#L380-L465)

### 与底层 AI 方法的调用序列

该组件依赖以下 RPC 语义：

| 步骤 | 参数语义 | 结果语义 |
|---|---|---|
| `dir/open` | `sessionId`、`left`、`right`、`criteria`、`lazyScan`、`flat` | 打开并推送初始目录 delta |
| `dir/delta` | — | 增量追加 `upserts` 与可选 `removals`，递增 `rev` |
| `dir/operate` | `sessionId`、可选 `preset`、可选 `rules`、可选 `paths` | `plan` 与 `total` |
| `dir/execute` | `sessionId`、`ops`、可选 `dryRun` | `succeeded`、`failed`、`skipped`、`dryRun`、`cancelled` |
| `session/close` | — | 释放引擎会话资源 |

当前 `FolderSyncView` 显式调用了 `dir/open`、`dir/operate` 和 `dir/execute`。`session/close` 一般由 Shell 会话生命周期管理；视图本身不应在单次同步完成后主动关闭共享目录会话，否则会影响后续浏览。

**章节来源**
- [DirOpenParams.ts](file://ui/src/protocol/generated/DirOpenParams.ts)
- [DirDelta.ts:1-24](file://ui/src/protocol/generated/DirDelta.ts#L1-L24)
- [DirOperateParams.ts:1-20](file://ui/src/protocol/generated/DirOperateParams.ts#L1-L20)
- [DirOperateResult.ts:1-4](file://ui/src/protocol/generated/DirOperateResult.ts#L1-L4)
- [DirExecuteParams.ts:1-8](file://ui/src/protocol/generated/DirExecuteParams.ts#L1-L8)
- [DirExecuteResult.ts:1-8](file://ui/src/protocol/generated/DirExecuteResult.ts#L1-L8)
- [SessionCloseParams.ts](file://ui/src/protocol/generated/SessionCloseParams.ts)

### DirDelta、DirExecuteOpKind 与 DirExecuteOpResult 的语义

#### DirDelta：目录增量通知

`DirDelta` 表示引擎向 UI 推送的目录快照增量。它包含：

- `sessionId`：目标会话；
- `rev`：单调递增版本号；
- `upserts`：新增或替换的行；
- `removals`：被移除的行 id；
- `stats`：统计摘要；
- `progress`：扫描进度；
- `batch`：分页位置；
- `scanErrors`：扫描期错误。

UI 使用 `rev` 判断是否需要追平或重建快照；使用 `upserts` 和 `removals` 构造表格行列；使用 `scanErrors` 诊断目录不可读等底层问题。

#### DirExecuteOpKind：执行级操作类型

执行级操作类型为拷贝、移动、重命名、删除、对时和创建目录。它与目录操作计划中的 `PlannedOpKind` 不在同一层：前者是文件系统级动作，后者是面向用户的计划动作。`planRowsToExecuteOps` 正是把 `effectiveOp` 映射到执行级操作的关键桥梁。

#### DirExecuteOpResult：单个操作的结果

每个执行结果包含三个字段：

- `op`：操作载荷；
- `status`：`succeeded`、`failed`、`skipped`；
- `detail`：失败、跳过或试运行说明。

由于 `detail` 是可选字段，报告中必须容错处理缺失值；当前 `exportSyncReportText` 使用 `d.detail ?? ''` 避免空指针。

**章节来源**
- [DirDelta.ts:1-24](file://ui/src/protocol/generated/DirDelta.ts#L1-L24)
- [DirExecuteOpKind.ts:1-6](file://ui/src/protocol/generated/DirExecuteOpKind.ts#L1-L6)
- [DirExecuteOpResult.ts:1-9](file://ui/src/protocol/generated/DirExecuteOpResult.ts#L1-L9)
- [syncPlan.ts:380-500](file://ui/src/views/folder-sync/syncPlan.ts#L380-L500)

## 依赖关系分析

```mermaid
graph LR
    FolderSyncView["FolderSyncView.tsx"] --> SyncPlan["syncPlan.ts"]
    FolderSyncView --> DirOps["folder-compare/dirOps<br/>SYNC_PRESETS / plannedToOp"]
    FolderSyncView --> RowCache["folder-compare/dirRowCache"]
    FolderSyncView --> EngineProcess["ipc/engineProcess"]
    SyncPlan --> DirOps
    FolderSyncView --> ProtocolTypes["protocol/types.ts"]
    ProtocolTypes --> GeneratedTypes["protocol/generated/*"]
    SyncPlan --> ProtocolTypes
```

**图示来源** 
- [FolderSyncView.tsx:1-25](file://ui/src/views/folder-sync/FolderSyncView.tsx#L1-L25)
- [syncPlan.ts:1-25](file://ui/src/views/folder-sync/syncPlan.ts#L1-L25)
- [types.ts:1-40](file://ui/src/protocol/types.ts#L1-L40)

模块耦合具有清晰分层：

- `FolderSyncView.tsx` 依赖 Shell 层、`ipc/engineProcess`、`dirRowCache` 和 `syncPlan.ts`。
- `syncPlan.ts` 不直接访问网络或 React DOM，只依赖协议类型和 `dirOps.plannedToOp`。
- 两类测试互相互补：`syncPlan.test.ts` 关注纯函数，`FolderSyncView.dom.test.tsx` 关注组件渲染、delta 增删、异步调用与最终执行载荷。

**章节来源**
- [FolderSyncView.tsx:1-25](file://ui/src/views/folder-sync/FolderSyncView.tsx#L1-L25)
- [syncPlan.ts:1-25](file://ui/src/views/folder-sync/syncPlan.ts#L1-L25)
- [syncPlan.test.ts:1-35](file://ui/src/views/folder-sync/syncPlan.test.ts#L1-L35)
- [FolderSyncView.dom.test.tsx:1-40](file://ui/src/views/folder-sync/FolderSyncView.dom.test.tsx#L1-L40)

## 性能与执行特性

1. **懒扫描与扁平模式**。`dir/open` 传入 `lazyScan: true` 和 `flat: false`，使首次加载更快，同时保留目录层级以便正确识别孤儿空目录。
2. **批执行粒度**。批量大小为 20，平衡“一次性完成”与“持续显示进度”。
3. **缓存驱动更新**。`useSyncExternalStore(cache.subscribe, cache.getSnapshot)` 使 delta 变更以 O(n) 过滤可见行，不会重建完整 state。
4. **预览行缓存基线**。`basePlan` 保存引擎原始结果，用户改写只在本地触发 `buildSyncPlanRows`，不需要反复请求 `dir/operate`。
5. **部分成功不短路**。单批异常进入 `catch` 后会累加失败数量、填充明细，然后继续下一次迭代。这一点有利于大目录同步时保留其余成功记录。

## 故障排查指南

### 常见错误场景

| 现象 | 可能原因 | 定位方式 |
|---|---|---|
| “生成计划”不生效 | `openFolder` 尚未完成 | 检查 `ready` 是否变为 `true`，并确认 `version` 随 `DirDelta.rev` 增长 |
| 显示“引擎不受支持” | `dir/operate` 返回 RPC 错误码 `-32601` | 检查后端能力声明与该命令是否存在 |
| 执行期间点击取消后仍有部分进度 | 已发出的 `dir/execute` 无法立即中止 | 这是预期行为：取消只阻止后续批次，已在途批次可能仍完成 |
| 报告只有部分成功 | 引擎返回了 `failed` 或 `skipped` 清单 | 查看报告明细的 `status` 与 `detail` |
| 异名文件落盘路径与预览不一致 | 预览未使用派生地址 | 通过 `deriveOpAddresses` 与 `plannedToOp` 检查 `sourcePath`、`targetPath` 和 `displayPath` |
| 同步空目录不符合预期 | `syncEmptyDirs` 或孤儿目录判定导致跳过 | 检查 `isLeafOrphanDir` 的前缀判定与 `rows` 是否包含子项 |

### 最小验证方式

最小使用方式是把一个同步类型页签交给 `FolderSyncView`，并提供 `sync.sessionId`、`sync.left` 和 `sync.right`。实际组件会在挂载时调用 `openFolder`，因此测试需要为 `ipc/engineProcess` 提供 mock，并为目录缓存注入 `DirDelta`。端到端应依次验证：

1. 渲染出左侧与右侧目录路径。
2. 选择预设后能生成计划。
3. 单项改写后预览统计减少并保留方向变化。
4. 点击确认后进入进度阶段。
5. 报告统计与明细与 `DirExecuteResult` 三清单一致。

**章节来源**
- [FolderSyncView.tsx:100-110](file://ui/src/views/folder-sync/FolderSyncView.tsx#L100-L110)
- [FolderSyncView.tsx:160-175](file://ui/src/views/folder-sync/FolderSyncView.tsx#L160-L175)
- [FolderSyncView.tsx:200-230](file://ui/src/views/folder-sync/FolderSyncView.tsx#L200-L230)
- [syncPlan.ts:60-120](file://ui/src/views/folder-sync/syncPlan.ts#L60-L120)
- [syncPlan.ts:380-465](file://ui/src/views/folder-sync/syncPlan.ts#L380-L465)
- [FolderSyncView.dom.test.tsx:40-160](file://ui/src/views/folder-sync/FolderSyncView.dom.test.tsx#L40-L160)

## 结论

`FolderSyncView` 把复杂的目录同步过程拆成了四个人类可读的阶段：选择、预览、执行与报告。真正的业务重量不在组件里，而在 `syncPlan.ts`：

- `SyncPreset` 确定计划的基础语义；
- `applyStrategyToPlan` 在客户端精确模拟引擎策略；
- `deriveOpAddresses` 保证异名对齐下的真实地址不被改写破坏；
- `buildSyncPlanRows` 把计划、策略和用户修改统一成一份可渲染、可执行的预览；
- `planRowsToExecuteOps` 和 `reportFromExecute` 打通 UI 预览与引擎执行的对称类型。

理解这个组件时，最关键的三条规则是：

1. **行 id 不等于文件地址**。`path` 用于键匹配，`displayPath`、`sourcePath`、`targetPath`、`operationPath` 才决定最终落盘位置。
2. **预设与策略分层**。预设回答“大致做什么”，策略回答“在哪些边缘情况下不做或改向”。
3. **执行是部分成功的**。不要只关心总数，应始终显示 `succeeded`、`failed`、`skipped` 三类明细。