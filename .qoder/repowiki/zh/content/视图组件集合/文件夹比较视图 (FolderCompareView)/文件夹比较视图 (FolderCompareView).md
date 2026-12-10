# 文件夹比较视图 (FolderCompareView)

<cite>
**本文档引用的文件**   
- [FolderCompareView.tsx](file://ui/src/views/folder-compare/FolderCompareView.tsx)
- [BasePathBar.tsx](file://ui/src/views/folder-compare/BasePathBar.tsx)
- [DirStatsBar.tsx](file://ui/src/views/folder-compare/DirStatsBar.tsx)
- [DirOpsDialogs.tsx](file://ui/src/views/folder-compare/DirOpsDialogs.tsx)
- [BatchRenameDialog.tsx](file://ui/src/views/folder-compare/BatchRenameDialog.tsx)
- [ContentCompareDialog.tsx](file://ui/src/views/folder-compare/ContentCompareDialog.tsx)
- [QuickCompareDialog.tsx](file://ui/src/views/folder-compare/QuickCompareDialog.tsx)
- [dirCriteria.ts](file://ui/src/views/folder-compare/dirCriteria.ts)
- [dirFilters.test.ts](file://ui/src/views/folder-compare/dirFilters.test.ts)
- [dirPanes.ts](file://ui/src/views/folder-compare/dirPanes.ts)
- [dirRowCache.ts](file://ui/src/views/folder-compare/dirRowCache.ts)
- [dirSelection.ts](file://ui/src/views/folder-compare/dirSelection.ts)
- [dirTree.test.ts](file://ui/src/views/folder-compare/dirTree.test.ts)
- [dirDiffNav.test.ts](file://ui/src/views/folder-compare/dirDiffNav.test.ts)
- [clipboard.ts](file://ui/src/views/folder-compare/clipboard.ts)
- [statusDisplay.ts](file://ui/src/views/folder-compare/statusDisplay.ts)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考虑](#性能考虑)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 简介

`FolderCompareView` 是 ai-compare 的文件夹比较主界面，负责展示左右两个目录树（或平铺列表），按名称把相同相对路径的对齐到同一行，在中间 gutter 列显示内容差异状态图标与复制箭头。它既是一个表格视图，也是一个批操作入口：双击打开文件、右键菜单执行复制/移动/删除/重命名/对时/快速比较/批量重命名/内容比较，以及通过同步预设生成计划后执行。

该视图遵循「UI 仅窗口 + 计数」的数据模型：引擎侧完成扫描、对齐、过滤与操作执行；UI 侧用 `DirRowCache` 维护到达的行、统计和进度，用纯函数模块计算选择、排序、树展开、过滤器与操作列表。渲染通过 TanStack Virtual 实现虚拟滚动，目标支持十万行量级。

本节属于总体介绍，不直接分析具体源码，因此不列出来源。

## 项目结构

`folder-compare` 目录采用「一个页面组件 + 多个职责单一的计算模块 + 一组对话框 + 少量工具」的组织方式：

- 页面层：[FolderCompareView.tsx](file://ui/src/views/folder-compare/FolderCompareView.tsx) 聚合所有 UI state 和副作用。
- 布局辅助：[BasePathBar.tsx](file://ui/src/views/folder-compare/BasePathBar.tsx)、[DirStatsBar.tsx](file://ui/src/views/folder-compare/DirStatsBar.tsx)。
- 数据建模：[dirCriteria.ts](file://ui/src/views/folder-compare/dirCriteria.ts)、[dirPanes.ts](file://ui/src/views/folder-compare/dirPanes.ts)、[dirRowCache.ts](file://ui/src/views/folder-compare/dirRowCache.ts)、[dirSelection.ts](file://ui/src/views/folder-compare/dirSelection.ts)、[dirTree.test.ts](file://ui/src/views/folder-compare/dirTree.test.ts)。
- 规则与行为：[dirFilters.test.ts](file://ui/src/views/folder-compare/dirFilters.test.ts)、[dirDiffNav.test.ts](file://ui/src/views/folder-compare/dirDiffNav.test.ts)、[clipboard.ts](file://ui/src/views/folder-compare/clipboard.ts)、[statusDisplay.ts](file://ui/src/views/folder-compare/statusDisplay.ts)。
- 对话框：[DirOpsDialogs.tsx](file://ui/src/views/folder-compare/DirOpsDialogs.tsx)、[BatchRenameDialog.tsx](file://ui/src/views/folder-compare/BatchRenameDialog.tsx)、[ContentCompareDialog.tsx](file://ui/src/views/folder-compare/ContentCompareDialog.tsx)、[QuickCompareDialog.tsx](file://ui/src/views/folder-compare/QuickCompareDialog.tsx)。

```mermaid
graph TB
    View["FolderCompareView<br/>会话建立、筛选、执行、右键、键盘与渲染"]
    Cache["DirRowCache<br/>Delta 聚合、版本订阅、标记与视图偏好"]
    Stats["DirStatsBar<br/>统计 chips + 进度条"]
    Path["BasePathBar<br/>基路径面包屑与编辑"]
    Ops["DirOpsDialogs<br/>确认 / 计划预览 / 单项重命名"]
    Rename["BatchRenameDialog<br/>DOS 掩码与正则批量重命名"]
    Compare["ContentCompareDialog<br/>手动内容比较结果"]
    Quick["QuickCompareDialog<br/>size/mtime 快速比较摘要"]
    Model["dirCriteria / dirPanes / dirSelection / dirTree / statusDisplay"]
    Protocol["engineProcess<br/>open / compare / execute / filter / expand"]

    View --> Cache
    View --> Stats
    View --> Path
    View --> Ops
    View --> Rename
    View --> Compare
    View --> Quick
    View --> Model
    View --> Protocol
    Cache --> Protocol
```

**图表来源**   
- [FolderCompareView.tsx:200-330](file://ui/src/views/folder-compare/FolderCompareView.tsx#L200-L330)
- [dirRowCache.ts:1-120](file://ui/src/views/folder-compare/dirRowCache.ts#L1-L120)
- [DirStatsBar.tsx:1-77](file://ui/src/views/folder-compare/DirStatsBar.tsx#L1-L77)

**节来源**   
- [FolderCompareView.tsx:1-330](file://ui/src/views/folder-compare/FolderCompareView.tsx#L1-L330)
- [dirRowCache.ts:1-120](file://ui/src/views/folder-compare/dirRowCache.ts#L1-L120)

## 核心组件

`FolderCompareView` 是一个会话级视图容器。它从当前 tab 取出 `folder.left` 与 `folder.right`，通过 `cache.ensureOpened(() => openFolder(...))` 建立引擎会话。默认使用惰性扫描：顶层项立即返回，子目录经 `dir/expand` 懒加载。会话判据来自 `dirCriteria.effectiveDirCriteria` 与 `effectiveDirRules`，而不是硬编码值。

视图内部维护以下关键 state：

| State | 职责 |
|---|---|
| `error` / `ready` | 会话建立失败的错误提示与初始就绪标记 |
| `paneSel` | 左右窗格各自独立的 `SelectionState` |
| `activeSide` | 最后一次点击所在的窗格，决定命令默认作用对象 |
| `expanded` | 树形展开节点集合，两侧共用 |
| `flat` / `suppress` / `displayPreset` / `filterText` / `appliedFilterText` | 布局模式、抑制显示、显示过滤与名称过滤 |
| `sortSpec` | 表头排序规格，左右表头共用 |
| `markOnly` | 是否只展示被空格打标的行 |
| `execReport` / `running` / `confirmState` / `planState` | 执行报告与各类对话框 state |
| `editMenuOpen` / `batchRenameState` / `quickCompareState` / `contentCompareState` | P6b 编辑菜单、批量重命名、快速比较、内容比较 |

`useSyncExternalStore(cache.subscribe, cache.getSnapshot)` 使视图只订阅版本号变化；行数据通过 `cache.getRows()` 读取。每次增量 delta、打开结果、标记设置都会增加 `version`，从而触发视图重算 `visibleRows`。

**节来源**   
- [FolderCompareView.tsx:200-360](file://ui/src/views/folder-compare/FolderCompareView.tsx#L200-L360)
- [dirCriteria.ts:60-95](file://ui/src/views/folder-compare/dirCriteria.ts#L60-L95)

## 架构总览

视图与引擎之间的主要通信由 `../../ipc/engineProcess` 暴露：

```mermaid
sequenceDiagram
    participant View as "FolderCompareView"
    participant Cache as "DirRowCache"
    participant Engine as "engineProcess"
    participant Store as "shell store"

    View->>Cache: ensureOpened(openFolder)
    Cache->>Engine: openFolder(sessionId, left, right, criteria, rules, lazyScan)
    Engine-->>Cache: dir/delta（upsert / stats / progress）
    Cache->>View: version bump（useSyncExternalStore）
    View->>View: 重新计算 visibleRows、统计、选中集
    View->>Engine: expandDir（双击目录或全量展开）
    View->>Engine: filterDir（名称 / 显示 / 抑制 / 平铺）
    View->>Engine: planOperations（同步预设）
    View->>Engine: executeOperations（批操作）
    View->>Store: setNotice / openEditTab / openFolderTab
```

**图表来源**   
- [FolderCompareView.tsx:300-580](file://ui/src/views/folder-compare/FolderCompareView.tsx#L300-L580)
- [dirRowCache.ts:140-262](file://ui/src/views/folder-compare/dirRowCache.ts#L140-L262)

### 双栏目录对比的外观与布局

界面分为四个纵向区域：

1. **顶部路径栏**：由 `BasePathBar` 渲染左右两侧路径的面包屑，每级层级都可点击以该层级作为新会话基路径，并提供上一级导航与文本编辑模式。
2. **状态栏**：由 `DirStatsBar` 渲染各状态的 chip，包括相同、内容差异、快速差异、相似、左孤立、右孤立、目录相同，以及扫描错误数、扫描进度和完成提示。
3. **中央表格区**：左侧窗格、中间 gutter、右侧窗格三列。每侧有独立表头、独立横向滚动、独立选择集；纵向滚动由 `scrollSyncPlan` 对齐，避免事件回环。
4. **底部扩展区**：`DirStatsBar` 的输出，以及批量操作、同步预设等交互带来的对话框。

表格行按名称对齐：一行同时承载 `left` 与 `right` 元数据，缺侧整行留白并以 `missing` 样式呈现。gutter 列按 `statusDisplay.statusVisual` 输出中心状态图标；当一侧存在文件时，还显示可点击的复制箭头按钮。

**节来源**   
- [FolderCompareView.tsx:597-900](file://ui/src/views/folder-compare/FolderCompareView.tsx#L597-L900)
- [dirPanes.ts:1-76](file://ui/src/views/folder-compare/dirPanes.ts#L1-L76)
- [statusDisplay.ts:1-72](file://ui/src/views/folder-compare/statusDisplay.ts#L1-L72)

### 双栏布局的关键约束

| 约束 | 说明 |
|---|---|
| 左侧最小宽度 | `PANE_MIN_WIDTH = 464`，窄于此值时每侧可能出现独立横向滚动条 |
| 行高估算 | TanStack Virtual 使用固定 `estimateSize = 28`，`overscan = 12` |
| 同步列 | 垂直方向为 left / gutter / right 三列；水平方向为 body → 对应侧 head |
| 事件回环防护 | `scrollSyncPlan` 跳过 sourceId 自身与 already-aligned（top 相等）的目标 |
| 活动窗格 | 焦点与 click 都会把点击侧设为 `activeSide`，影响命令默认作用域 |
| 选择键 | Ctrl/Cmd+A 作用于当前窗格可见 id；Shift/Ctrl 按 `dirSelection` 状态机 |

**节来源**   
- [FolderCompareView.tsx:597-680](file://ui/src/views/folder-compare/FolderCompareView.tsx#L597-L680)
- [dirPanes.ts:30-76](file://ui/src/views/folder-compare/dirPanes.ts#L30-L76)

## 详细组件分析

### FolderCompareView：视图生命周期与交互入口

#### 视图创建与会话启动

挂载后通过 `ensureOpened` 发起 `openFolder`。该方法幂等保证严格模式下重复调用不会重复发请求。成功后调用 `trackSession` 上报会话参数并置 `ready = true`。异常会落到 `setError`。

惰性扫描意味着首次 `open` 不一定包含全部叶子节点；`hasChildren = true` 且未展开的目录需要用户主动双击或通过「全部展开」消费 `dir/expand`。

#### 行求值链

```mermaid
flowchart TD
    Start(["视图渲染"]) --> Rows["cache.getRows()"]
    Rows --> Sort["treeIndex + sortSpec"]
    Sort --> FlatOrTree{"flat ?"}
    FlatOrTree -->|是| OrderedFlat["orderedFlatRows"]
    FlatOrTree -->|否| BuildIndex["buildTreeIndex"]
    BuildIndex --> OrderedTree["orderedTreeRows(expanded)"]
    OrderedFlat --> MarkFilter["markOnly ? 按 marks 再过滤"]
    OrderedTree --> MarkFilter
    MarkFilter --> Visible["visibleRows / visibleIds / visibleIdSet"]
    Visible --> Virtual["TanStack Virtual items"]
    Virtual --> Render["左侧 / Gutter / 右侧"]
```

**图表来源**   
- [FolderCompareView.tsx:340-380](file://ui/src/views/folder-compare/FolderCompareView.tsx#L340-L380)

#### 双击打开与编辑器入口

双击只在项目实际存在且非空时才触发 `openRow`。右键菜单中的「在编辑器中打开」则取 `leftPath ?? rightPath`，拼接基路径后调用 `openEditTab`。这一分支与双击分开处理的原因是：平铺模式下行 id 可能是显示消歧名，不能直接作为文件地址。

#### 右键菜单职责

右键菜单按 `row.kind`、是否存在源侧/对侧、当前选中数量动态禁用条目：

| 菜单项 | 前置条件 | 后续流程 |
|---|---|---|
| 展开/折叠 | `kind === 'dir'` | 直接 `toggleDir` |
| 复制到右侧 | 左侧存在 | `runOps('copyToRight')` |
| 复制到左侧 | 右侧存在 | `runOps('copyToLeft')` |
| 移动到右侧 | 左侧存在 | `runOps('moveToRight')` |
| 移动到左侧 | 右侧存在 | `runOps('moveToLeft')` |
| 删除 | 始终可用 | `runOps('delete')` |
| 对时 touch | 存在源侧且对侧存在 | `runOps('touch')` |
| 快速比较 | 选中 1~2 个文件 | `openQuickCompare` |
| 批量重命名 | 至少 1 个选中文件或单行 | `openBatchRename` |
| 内容比较 | 至少 1 个选中文件 | `runContentCompare` |
| 复制文件名/全路径/相对路径 | 至少 1 行 | `copyRowText` |
| 重命名 | 至少 1 行 | 弹出 `RenameDialog` → `commandOps('rename', {...})` |
| 编辑器打开 | 文件且 `leftPath`/`rightPath` 至少存在一个 | `openEditTab` |
| 刷新 | 始终可用 | `applyFilters({ rescan: true })` |

#### 执行链路

```mermaid
sequenceDiagram
    participant User as "用户"
    participant View as "FolderCompareView"
    participant Confirm as "ConfirmOpsDialog"
    participant Exec as "executeOperations"
    participant Store as "Shell Notice"

    User->>View: 点击复制/删除/重命名
    View->>View: buildOpsForCommand(targetRows())
    View->>Confirm: setConfirmState(title, ops, summary, irreversible)
    User->>Confirm: 确认执行
    Confirm->>View: onConfirm
    View->>Exec: doExecute(ops)
    Exec-->>View: DirExecuteResult
    View->>Store: setNotice(execReport)
```

**图表来源**   
- [FolderCompareView.tsx:660-720](file://ui/src/views/folder-compare/FolderCompareView.tsx#L660-L720)
- [DirOpsDialogs.tsx:140-210](file://ui/src/views/folder-compare/DirOpsDialogs.tsx#L140-L210)

执行期间 `setRunning(ops.length)` 阻止并行覆盖；完成后把成功、失败、跳过的明细合并进 `execReport`，并按是否需要详情决定是否显示明细面板。捕获到的 `-32601` 方法不存在错误会被识别为引擎尚未支持该能力，改用提示文案而非普通失败文案。

**节来源**   
- [FolderCompareView.tsx:300-580](file://ui/src/views/folder-compare/FolderCompareView.tsx#L300-L580)
- [FolderCompareView.tsx:597-980](file://ui/src/views/folder-compare/FolderCompareView.tsx#L597-L980)
- [DirOpsDialogs.tsx:1-210](file://ui/src/views/folder-compare/DirOpsDialogs.tsx#L1-L210)

### BasePathBar：基文件夹导航

`BasePathBar` 的 props：

| Prop | 类型 | 说明 |
|---|---|---|
| `left` | `string` | 左侧基路径 |
| `right` | `string` | 右侧基路径 |
| `onOpen` | `(newLeft, newRight) => void` | 以修改后的完整路径打开新会话 |

内部状态：

| State | 说明 |
|---|---|
| `editing` | `'left' \| 'right' \| null`，决定输入框显示在哪一侧 |
| `draft` | 正在编辑的草稿路径 |

核心逻辑：

1. `splitPath` 根据前导 `/` 或 `\` 判断根路径，再按 `/` 或 `\` 切分路径段。
2. `prefixPath(p, count)` 返回第 `count` 层之前的前缀路径。
3. `parentPath(p)` 返回去掉最后一个有效路径段的父路径。
4. 渲染侧片段时，若处于编辑态则渲染带标签的 `<input>`；Enter 提交，Escape 取消。
5. 非编辑态按层级逐个渲染按钮；根路径时额外显示 `/` 快捷按钮。
6. 每一侧都有「上一级 ↑」和「编辑 ✎」按钮。
7. 外部调用方还需实现「交换侧 ⇄」。

该组件本身只产生字符串和事件，不做文件系统访问。实际打开新标签的工作由 `openBaseSession(newLeft, newRight)` 经 `openFolderTab` 完成，校验空串后再打开。

**节来源**   
- [BasePathBar.tsx:1-221](file://ui/src/views/folder-compare/BasePathBar.tsx#L1-L221)
- [FolderCompareView.tsx:600-615](file://ui/src/views/folder-compare/FolderCompareView.tsx#L600-L615)

### DirStatsBar：统计栏与扫描进度

`DirStatsBar` 接收一个 `DirStatsSnapshot`：

| Snapshot 字段 | 含义 |
|---|---|
| `stats` | `DirStats`，same / contentDiff / quickDiff / similar / leftOnly / rightOnly / dirSame 等计数 |
| `scanState` | `'running' \| 'completed'` |
| `progress` | `ScanProgress` |
| `total` | 缓存行总数 |
| `scanErrors` | `DirScanIssue[]` |

渲染顺序：

1. 相同文件 chip。
2. 内容差异 chip。
3. 快速差异 chip。
4. 仅当 `similar > 0` 时渲染相似 chip。
5. 左孤立 chip。
6. 右孤立 chip。
7. 目录相同 chip。
8. 仅当存在扫描错误时渲染错误 chip，title 显示所有失败路径及原因。
9. 进度栏仅在 `scanState === 'running'` 时渲染，包含已完成数、总数与百分比条。
10. 完成态显示完成文案。

百分比取自 `Math.min(100, Math.round((scanned / total) * 100))`；`progress.total` 为空时使用占位。

**节来源**   
- [DirStatsBar.tsx:1-77](file://ui/src/views/folder-compare/DirStatsBar.tsx#L1-L77)
- [dirRowCache.ts:14-25](file://ui/src/views/folder-compare/dirRowCache.ts#L14-L25)

### DirOpsDialogs：操作确认与计划预览族

该模块导出三个独立对话框：

| 导出组件 | State 字段 | 职责 |
|---|---|---|
| `ConfirmOpsDialog` | `title` / `ops` / `summary` / `irreversible` / `onConfirm` / `onCancel` | 显示批操作清单、统计、不可逆警示 |
| `PlanPreviewDialog` | `presetLabel` / `plan` / `onConfirm` / `onCancel` | 显示 `dir/operate` 的计划及按 op 分类统计 |
| `RenameDialog` | `currentName` / `onOk(newName)` / `onCancel` | 单项重命名，回车提交，Escape 取消 |

内部辅助：

- `PlanRows` 按 `plannedOpKind` 给操作行着色：复制左到右为蓝、复制右到左为绿、删除为红。
- `ExecRows` 渲染 `DirExecuteOp`，显示 kind、path、side。
- `SummaryChips` 汇总 copies、moves、deletes、renames、touches、mkdirs。

`ConfirmOpsDialog` 最多显示 12 条操作；超出部分用更多提示。当 `irreversible` 为真时显示不可逆警告——当前对不可逆的判断落在 `dirOps.hasIrreversible`，命中 `delete` 或 `move`。

`PlanPreviewDialog` 使用 `summarizePlan` 按 `PlannedOpKind` 累计，超过 40 项时截断并提示余量。

**节来源**   
- [DirOpsDialogs.tsx:1-210](file://ui/src/views/folder-compare/DirOpsDialogs.tsx#L1-L210)
- [dirOps.ts:200-230](file://ui/src/views/folder-compare/dirOps.ts#L200-L230)

### BatchRenameDialog：批量重命名

`BatchRenameDialogState`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `rows` | `readonly DirRow[]` | 已选中的待重命名文件 |
| `allRows` | `readonly DirRow[]` | 全量行，用于检查目标是否与已有项冲突 |
| `onOk` | `(renames) => void` | 传入 `{ row; newName }[]` |
| `onCancel` | `() => void` | 关闭 |

本地 state：

| State | 默认值 | 用途 |
|---|---|---|
| `mode` | `'dos'` | DOS 掩码 / 正则模板 |
| `mask` | `'IMG####.jpg'` | DOS 模板 |
| `counterStart` | `1` | 数字序号起点 |
| `pattern` | `''` | 正则匹配表达式 |
| `template` | `''` | 替换模板 |

`planRenames` 在 `useMemo` 中求值，依赖传入的所有模板相关 state。返回值含 `items`、`conflicts` 和 `renames`。`PREVIEW_LIMIT = 200`，仅预览前 200 行。

状态列规则：

| 条件 | 显示 |
|---|---|
| `state === 'invalid'` | 非法，类 `bad` |
| `conflict === 'duplicate' \| 'exists'` | 批次内重复或命中现有行，类 `bad` |
| `state === 'unchanged'` | 不变，灰色 |
| `state === 'rename'` | 打勾 |
| 其余 | 保持原名的说明文案 |

只有 `plan.conflicts === 0` 且 `plan.renames.length > 0` 时才启用执行。注意此处“冲突拦截”在 UI 层表现为取消 `blocked`，而不是提前拒绝所有变更。

视图层接到 `renames` 后，调用 `renamesToOps` 转为 `DirExecuteOp[]`，再走 `runOps` 统一确认和执行链条。

**节来源**   
- [BatchRenameDialog.tsx:1-238](file://ui/src/views/folder-compare/BatchRenameDialog.tsx#L1-L238)
- [FolderCompareView.tsx:635-652](file://ui/src/views/folder-compare/FolderCompareView.tsx#L635-L652)

### ContentCompareDialog：手动内容比较

`ContentCompareDialogState`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `method` | `ContentCompareMethod` | crc / binary / rulesBased |
| `scopeLabel` | `string` | 选定 N 项或全部内容 |
| `results` | `DirContentCompareRow[] \| null` | 结果为空表示进行中 |
| `error` | `string \| null` | 不支持或请求失败 |
| `onClose` | `() => void` | 关闭 |

渲染阶段：

1. 无 results 且无 error → 显示运行提示。
2. results 为 null 且存在 error → 显示错误告警。
3. 存在 results → 调用 `summarizeContentCompare` 得到 `total` 与汇总文案，并渲染 id / result / status 三列表格。

结果标签来源于 `RESULT_LABELS`，状态文本来源于 `statusDisplay.statusVisual` 的 label。

视图层在调用前先检测 `getEngineCapabilities()` 是否满足 `contentCompareSupported`；旧引擎返回 `null` 时一律视为不支持，不作为「已成功比较」。

**节来源**   
- [ContentCompareDialog.tsx:1-88](file://ui/src/views/folder-compare/ContentCompareDialog.tsx#L1-L88)
- [FolderCompareView.tsx:654-710](file://ui/src/views/folder-compare/FolderCompareView.tsx#L654-L710)

### QuickCompareDialog：快速比较摘要

`QuickCompareDialogState`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `rows` | `readonly DirRow[]` | 长度为 1 或 2 |
| `onClose` | `() => void` | 关闭 |

行为差异：

- 单行模式：使用该行的 `left` 与 `right`，组合为 A / B 两侧标签。
- 两行模式：分别取各行存在的侧；左优先，孤立项取存在侧。

判定逻辑基于 `size` 与 `mtimeMs` 是否都存在。若任一为 null，则缺失项显示占位文本。

差异结论区分两种情况：只要任一行状态为 `contentDiff`，就说明已经做过内容比较，结论文案为内容判定；否则为快速判定。这种区分直接对应 FR-DIR-010 / FR-DIR-011 / FR-DIR-013 的要求。

视图层限制 `pickedFiles.length >= 1 && length <= 2`，并在右键菜单禁用不符合条件的场景。

**节来源**   
- [QuickCompareDialog.tsx:1-153](file://ui/src/views/folder-compare/QuickCompareDialog.tsx#L1-L153)
- [FolderCompareView.tsx:616-634](file://ui/src/views/folder-compare/FolderCompareView.tsx#L616-L634)

### dirCriteria：比较条件来源

`dirCriteria.ts` 解决的是「设置页改了内容比较选项，但视图仍用硬编码默认」的历史问题。

导出职责：

| 导出 | 说明 |
|---|---|
| `CONTENT_METHODS` | crc / binary / rulesBased 白名单 |
| `isContentMethod` | 白名单守卫 |
| `isContentMode` | never / auto / always 白名单守卫 |
| `criteriaFromCompareGroup` | 解析 `mtimeToleranceSec`、`contentCompare`、`contentMethod`，非法值回落 `DEFAULT_DIR_CRITERIA` |
| `rulesFromCompareRulesGroup` | 空组返回 undefined，否则转换 `RulesSpec` |
| `effectiveDirCriteria` | 会话有效值 → `CompareCriteria` |
| `effectiveDirRules` | 会话有效值 → `RulesSpec \| undefined` |

会话取值路径：先取 `sessionService.getSession(sessionNodeId)?.overrides`，再通过 `resolveSessionEffective('folder-compare', overrides).values` 得到最终值。解析失败时直接抛出，外层 try/catch 返回默认 `DEFAULT_DIR_CRITERIA`。

**节来源**   
- [dirCriteria.ts:1-95](file://ui/src/views/folder-compare/dirCriteria.ts#L1-L95)

### dirPanes：左右窗格建模

`dirPanes.ts` 是纯函数数据面，不含 React 副作用：

| 导出 | 说明 |
|---|---|
| `PaneColumn` | `{ label, key: DirSortKey \| null, align: '' \| 'r' }` |
| `paneColumns(side)` | 名称列两侧共用；大小列为该侧 size；时间列为该侧 mtime |
| `sidePresent(row, side)` | 检查 `row.left/right` 是否为 null |
| `gutterCopyDirs(row)` | 源侧存在才可复制 |
| `nextSortSpec(prev, key)` | 升序 → 降序 → null 循环 |
| `PaneSelections` | `{ left: SelectionState, right: SelectionState }` |
| `withPaneSelection(all, side, next)` | 浅合并两侧 |
| `ScrollPos` | `{ id, top }` |
| `scrollSyncPlan(sourceId, sourceTop, others)` | 跳过源本身与已对齐者 |

**节来源**   
- [dirPanes.ts:1-76](file://ui/src/views/folder-compare/dirPanes.ts#L1-L76)

### dirSelection：选择与标记

`SelectionState` 包含：

| 字段 | 类型 | 说明 |
|---|---|---|
| `anchor` | `string \| null` | Shift 连锚点 |
| `selected` | `ReadonlySet<string>` | 行 id 集合 |

关键函数：

| 函数 | 语义 |
|---|---|
| `onRowClick(state, rowId, mods, visible)` | Shift 区间、Ctrl 累加反选、单击单选重置 anchor |
| `selectAll(visible)` | 当前可见 id 全选 |
| `invertSelection(state, visible)` | 反选可见行 |
| `clearSelection()` | 清空 |
| `selectWhere(rows, pred)` | 按谓词选出 visible 行 |
| `selectedIdsInOrder(state, visible)` | 保持可见顺序的子集 id |

编辑菜单命令 `EditSelectCommand` 包括全选、选择文件、反选，以及较新/较旧/孤立的左侧、右侧、两侧版本。其中「两侧」语义是任一侧命中即选中该行。较旧要求 `status === 'quickDiff'` 且对应侧时间严格更小。

标记集以行 id 为键，`toggleMark`、`setMarks`、`clearMarks`、`isMarked` 在计算模块中定义，而真实持久化由 `DirRowCache` 承担。

**节来源**   
- [dirSelection.ts:1-207](file://ui/src/views/folder-compare/dirSelection.ts#L1-L207)
- [dirRowCache.ts:96-140](file://ui/src/views/folder-compare/dirRowCache.ts#L96-L140)

### dirTree：树结构与平铺序

测试文件展示了算法契约，也是当前代码的行为基准：

- `parentOf(id)` 返回路径的前一段，顶级返回空串。
- `rowDepth(id)` 返回路径段数。
- `buildTreeIndex(rows)` 构建父子索引。
- `orderedTreeRows(index, expanded)` 使用 DFS 序：展开目录下目录优先于文件，未展开目录不出现其子项。
- `orderedFlatRows(rows, sortSpec?)` 仅文件参与平铺，名称排序，hidden 剔除；`sortSpec` 可为 name / leftSize / leftMtime 等。
- `toggleExpanded(set, id)` 不可变切换。
- `expandAll(rows)` 收集所有目录 id。

重要约定：平铺模式下 `id` 可能不是真实路径；树模式下 `id` 恰好等于相对路径，但不能当作通用地址。目录单独选中时按整树处理，选中目录且子项也被选中时忽略该目录行、由子项覆盖。

**节来源**   
- [dirTree.test.ts:1-152](file://ui/src/views/folder-compare/dirTree.test.ts#L1-L152)
- [FolderCompareView.tsx:340-380](file://ui/src/views/folder-compare/FolderCompareView.tsx#L340-L380)

### dirDiffNav：差异导航

差异导航的测试覆盖了三种语义：

1. `same` 与 `dirSame` 不参与差异遍历。
2. `nextDirDiffIndex(visibleRows, currentId, direction)` 支持下一处与上一处。
3. 从当前选择之后继续；找不到时返回 -1。

视图层的 `gotoDirDiff` 会：

1. 取 anchor 或首个选中 id。
2. 调用 `nextDirDiffIndex`。
3. 小于 0 时提示没有更多差异项。
4. 根据 `activeSide` 和目标行是否在一侧存在，切换活动窗格。
5. 把选中集更新为单个 id。
6. `virtualizer.scrollToIndex(index, { align: 'auto' })`。

**节来源**   
- [dirDiffNav.test.ts:1-35](file://ui/src/views/folder-compare/dirDiffNav.test.ts#L1-L35)
- [FolderCompareView.tsx:730-758](file://ui/src/views/folder-compare/FolderCompareView.tsx#L730-L758)

### clipboard：剪贴板降级策略

`copyText(text)` 返回三类结果：

| 结果 | 含义 |
|---|---|
| `'clipboard'` | `navigator.clipboard.writeText` 成功 |
| `'fallback'` | 回退到 `document.execCommand('copy')` 成功 |
| `'failed'` | 两次尝试都失败 |

视图层的 `copyRowText` 在 `'failed'` 时将内容打印到控制台，并使用通用失败提示；成功时提示复制项数。这解释了 Tauri WebView 环境下的剪贴板受限现象。

**节来源**   
- [clipboard.ts:1-32](file://ui/src/views/folder-compare/clipboard.ts#L1-L32)
- [FolderCompareView.tsx:616-628](file://ui/src/views/folder-compare/FolderCompareView.tsx#L616-L628)

### statusDisplay：状态展示语义

`statusVisual(status)` 将协议枚举映射为 UI 展示对象：

| 状态 | tone | centerGlyph | 说明 |
|---|---|---|---|
| `same` | same | `=` | 完全相同 |
| `contentDiff` | diff | `≠` | 已做内容比较并不同 |
| `quickDiff` | diff | `≈` | 快速测试判异且未做内容复核 |
| `similar` | diff | `≈` | 基于规则的零值省略键 |
| `leftOnly` | orphan | 空 | 左孤立 |
| `rightOnly` | orphan | 空 | 右孤立 |
| `dirSame` | same | 空 | 目录相同 |
| `dirDiff` | diff | 空 | 聚合出差异的目录 |
| 其他 | unknown | 空 | 未知兜底 |

`toneClass(tone)` 输出 CSS class；`statusDotClass` 给出圆点类名对照。颜色惯例来自附录 C.1：相同绿色、差异红色、孤立另色。

**节来源**   
- [statusDisplay.ts:1-72](file://ui/src/views/folder-compare/statusDisplay.ts#L1-L72)

## 依赖关系分析

```mermaid
classDiagram
    class FolderCompareView {
        +state paneSel
        +state activeSide
        +state expanded
        +state sortSpec
        +render()
        +doExecute(ops)
        +openBatchRename()
        +runContentCompare()
    }
    class DirRowCache {
        +sessionId
        -rows
        -indexOfId
        -marks
        -version
        +applyDelta(d)
        +getRows()
        +subscribe(fn)
        +ensureOpened(open)
        +setViewState(st)
    }
    class DirStatsBar {
        +snapshot
    }
    class BasePathBar {
        +left
        +right
        +onOpen(l,r)
    }
    class ConfirmOpsDialog {
        +state
    }
    class BatchRenameDialog {
        +state
    }
    class ContentCompareDialog {
        +state
    }
    class QuickCompareDialog {
        +state
    }
    class DirOps {
        +buildOpsForCommand()
        +summarizeOps()
        +hasIrreversible()
    }
    class DirFilters {
        +parseMaskInput()
        +displayVisible()
    }
    class DirSelection {
        +onRowClick()
        +runEditSelectCommand()
    }

    FolderCompareView --> DirRowCache : "订阅 Delta"
    FolderCompareView --> DirStatsBar : "渲染统计"
    FolderCompareView --> BasePathBar : "渲染路径"
    FolderCompareView --> ConfirmOpsDialog : "显示确认"
    FolderCompareView --> BatchRenameDialog : "显示批量重命名"
    FolderCompareView --> ContentCompareDialog : "显示内容比较"
    FolderCompareView --> QuickCompareDialog : "显示快速比较"
    FolderCompareView --> DirOps : "生成操作"
    FolderCompareView --> DirFilters : "解析筛选"
    FolderCompareView --> DirSelection : "选择状态机"
```

**图表来源**   
- [FolderCompareView.tsx:1-650](file://ui/src/views/folder-compare/FolderCompareView.tsx#L1-L650)
- [dirRowCache.ts:1-140](file://ui/src/views/folder-compare/dirRowCache.ts#L1-L140)
- [dirOps.ts:1-300](file://ui/src/views/folder-compare/dirOps.ts#L1-L300)
- [dirSelection.ts:1-207](file://ui/src/views/folder-compare/dirSelection.ts#L1-L207)

### dirOps：操作编排

`buildOpsForCommand(cmd, rows, selectedIds, arg?)` 是所有右键命令与命令总线操作的共同上游：

| 命令 | 关键约束 |
|---|---|
| `copyToRight` / `copyToLeft` | 需要源侧存在；子项覆盖目录；目标路径优先使用对侧已有真实 rel |
| `moveToRight` / `moveToLeft` | 同 copy，但 `kind` 为 move |
| `delete` | 删除左右两侧各自真实路径；目录子项覆盖跳过目录 |
| `rename` | 只处理单行与单侧，另一侧同名跟随由引擎 rename 语义覆盖 |
| `touch` | 两侧各构造一次 touch；`mtimeMs = 0` 表示取对侧时间戳 |
| `newFolder` | 由调用方拼装 parent/name/side |

`summarizeOps` 把一批操作转换为 `OpSummary`，供 `ConfirmOpsDialog.SummaryChips` 渲染。`hasIrreversible` 决定不可逆警示。

`opsFromPlan` / `plannedToOp` 把 `dir/operate` 返回的计划转为执行载荷。这里特别注意：引擎计划在计划阶段解析好 `sourcePath` 与 `targetPath`，所以必须使用这些字段，而不能把 `p.path`（行 id 或平铺显示名）当文件地址。

**节来源**   
- [dirOps.ts:1-304](file://ui/src/views/folder-compare/dirOps.ts#L1-L304)
- [FolderCompareView.tsx:720-770](file://ui/src/views/folder-compare/FolderCompareView.tsx#L720-L770)

### dirFilters：名称/格式/内容过滤器契约

测试覆盖了三项过滤器能力：

1. **名称过滤器**：`;` 分隔 include / exclude，`-` 前缀排除，`\` 尾部的排除目录，以及通配符 `?`、`*`、`[seq]`、`[a-z]`、`[!seq]`。默认大小写不敏感；可通过显式参数控制。
2. **文件求值**：include 未命中即排除；exclude 命中即排除；目录排除匹配父目录链；允许中间段相对掩码如 `src/*.rs`。
3. **显示过滤器**：`same` 与 `dirSame` 由 showSame 控制；`quickDiff` 按 mtime 分左右较新；`leftOnly`/`rightOnly` 由孤儿开关控制。
4. **抑制模式**：抑制下不可见行变为 `suppressed`，非抑制下变为 `hidden`；两者互斥且不改变差异行。

注意这些 `filterDir` 的参数最终进入引擎求值，客户端的 `markOnly` 只在 `visibleRows` 阶段过滤。

**节来源**   
- [dirFilters.test.ts:1-161](file://ui/src/views/folder-compare/dirFilters.test.ts#L1-L161)
- [FolderCompareView.tsx:530-560](file://ui/src/views/folder-compare/FolderCompareView.tsx#L530-L560)

### dirRowCache：扫描、增量推送与 LRU/SQLite 定位

`DirRowCache` 承担了本模块里最重的数据职责：

| 成员 | 职责 |
|---|---|
| `rows` | 按到达顺序追加，upsert 按 `row.id` |
| `indexOfId` | 行 id → 数组下标 |
| `marks` | P6b 空格标记 |
| `stats` | `DirStats`，按 `zeroStats()` 兜底零值键 |
| `scanErrors` | path → message |
| `scanState` / `progress` | 扫描态与进度 |
| `viewState` | R3-28 视图偏好 |
| `version` | 驱动 `useSyncExternalStore` |

`applyDelta(d)` 的关键细节：

1. 对 `upserts`：id 不在 `indexOfId` 则 push，否则原地替换。
2. 对 `removals`：从 map 删除、`splice` 移除、从下标起 `reindex`、从 `marks` 清除悬挂 id。
3. `stats` 先用 `zeroStats()` 初始化，再 `...d.stats`，防止引擎省略零值键导致读到 undefined。
4. `progress` 直接覆盖。
5. 仅在 `batch.index === 0` 时清空 `scanErrors`，然后累计后续批次错误，因此重扫恢复后可读的路径不会留下陈旧错误。
6. 最后 `bump()`。

`ensureOpened(open)` 保留 `openPromise` 以避免重复发请求；异常时把它归空，允许重试。

`ensureDirCacheAttached(sessionId)` 按会话复用 `DirRowCache`；同一会话只注册一次 `subscribeDirDelta`。这是会话隐藏期间也不丢 delta 的前提。

关于 LRU 或 SQLite：当前仓库中 `FolderCompareView` 与 `dirRowCache` 的实现都是内存行数组 + Map 下标，未见 `LRU` 实例或 SQLite 语句。因此可以确认：

- UI 层目前**不是** LRU 缓存，而是完整内存投影。
- 缓存命中应理解为：`getDirCache` / `ensureDirCacheAttached` 在进程内 Map 命中缓存实例；`open` promise 命中避免重复 RPC；`delta upsert by id` 命中避免重复插入。
- 若工程未来引入 LRU/SQLite，应当改在 `DirRowCache` 的内部存储策略或引擎侧完成，而不应污染视图渲染层。

```mermaid
stateDiagram-v2
    [*] --> 运行中
    运行中 --> 运行中 : "收到首批 Delta<br/>batch.index = 0"
    运行中 --> 运行中 : "收到后续 Delta<br/>累计 scanErrors"
    运行中 --> 已完成 : "引擎通知 completed"
    已完成 --> 运行中 : "rescan / refresh"
    运行中 --> 失败 : "open 异常"
    失败 --> 运行中 : "重试 ensureOpened"
```

**图表来源**   
- [dirRowCache.ts:140-262](file://ui/src/views/folder-compare/dirRowCache.ts#L140-L262)

**节来源**   
- [dirRowCache.ts:1-262](file://ui/src/views/folder-compare/dirRowCache.ts#L1-L262)

## 性能考虑

### 虚拟滚动

视图把 `visibleRows.length` 传给 TanStack Virtual，固定 28 像素估计高度和 12 行 overscan。虚拟项挂在左侧滚查元素上，左右两侧与 gutter 共享同一 `items`。这样即使行数达到十万级别，DOM 也只渲染视窗附近的部分。

### 行列同步

纵向同步使用 `scrollSyncPlan`，同时跳过源自身和已经对齐的元素。如果任意一条过滤条件失效，会出现 scroll 赋值 → 事件 → 再赋值 的回环。

### 过滤与排序

- `visibleRows` 通过 `useMemo` 依赖 `allRows`、`flat`、`expanded`、`version`、`sortSpec`、`markOnly`、`marks`。
- 树形模式每次重新 `buildTreeIndex`，随后按 `expanded` 走 DFS。
- 平铺模式直接 `orderedFlatRows`，可选携带 `sortSpec`。
- `markOnly` 是客户端过滤，不影响引擎侧显示的 `suppress`/`display` 标志。

### 执行反馈

`setRunning(ops.length)` 在 `finally` 中复位，因此无论正常结果还是 reject 都能退出运行态。只有当 `result.failed.length > 0` 时才显示详情面板。

### 选择与标记

选择集合以 id 为键；排序不改变 id，所以排序与选择正交。`marks` 位于 `DirRowCache`，切换标签卸载视图也不丢失；它只影响 `markOnly` 过滤与橙色角标计数。

**节来源**   
- [FolderCompareView.tsx:340-380](file://ui/src/views/folder-compare/FolderCompareView.tsx#L340-L380)
- [FolderCompareView.tsx:380-460](file://ui/src/views/folder-compare/FolderCompareView.tsx#L380-L460)
- [dirRowCache.ts:96-140](file://ui/src/views/folder-compare/dirRowCache.ts#L96-L140)

## 故障排查指南

| 现象 | 可能原因 | 建议检查 |
|---|---|---|
| 打开后一直未显示内容 | `openFolder` 失败、`lazyScan` 无首批 delta、或 `ready` 未置位 | 查看 `error`、`ready` 和 `cache.getStats()` 的 `scanState` |
| 状态栏显示扫描错误 | 部分路径无法读取；读取失败不等于相同 | 把 title tooltip 中的多条记录复制出来排查 |
| 差分行被隐藏 | 显示过滤器不是「全部」，或抑制模式把差异以外的行 suppressed | 检查 `displayPreset` 与 `suppress` |
| 某行在左图可见、在右图空白 | 左孤立或右孤立，或缺侧 `leftPath`/`rightPath` 为空 | 用 `sidePresent(row, 'left'|'right')` 检查 |
| 复制或移动到对侧按钮禁用 | 缺少源侧 | 右键菜单中 `disabled: !hasSource('right'|'left')` |
| 操作执行报错但未显示详情 | 只有失败集合非空才展开详情；错误或 `-32601` 走 notice | 检查 `showDetail` 与 `execReport.details` |
| 引擎返回 `-32601` | 引擎版本不支持当前能力 | 查看 `opsEngineUnsupported` 分支与 `getEngineCapabilities()` |
| 内容比较不可用 | 引擎不满足 `contentCompareSupported`，或 API 不可用 | 关注 `contentCompareUnsupported` 与 `contentCompareFailed` |
| 批量重命名按钮禁用 | 无匹配行、或冲突数大于 0 | 检查 `plan.conflicts` 与预览冲突原因 |
| 快速比较显示缺失 | 某一侧 `size` 或 `mtimeMs` 为 null | 查看对话框 missing 文案 |
| 剪贴板复制失败 | WebView 权限不足 | 控制台会打印原文；提示手动复制 |
| 虚拟滚动错位 | 行估测与实际不一致 | 不要混用可变行高行；保持 estimateSize 稳定 |
| 选择跨侧互相影响 | 使用了全局选择而非 `withPaneSelection` | 确保 `setSelection(next, side)` |
| 扫描结束仍有进度条 | `scanState` 未被引擎改为 `completed` | 检查 `DirStatsBar` 的分支条件 |
| 展开后新增项不出现 | `expanded` 已加入但还没收到 expand delta | 观察 `expandDir` catch 中的 notice |

**节来源**   
- [FolderCompareView.tsx:300-580](file://ui/src/views/folder-compare/FolderCompareView.tsx#L300-L580)
- [FolderCompareView.tsx:616-770](file://ui/src/views/folder-compare/FolderCompareView.tsx#L616-L770)
- [DirStatsBar.tsx:1-77](file://ui/src/views/folder-compare/DirStatsBar.tsx#L1-L77)
- [clipboard.ts:1-32](file://ui/src/views/folder-compare/clipboard.ts#L1-L32)

## 结论

`FolderCompareView` 把一个复杂的双栏文件夹对比需求拆成清晰的边界：

- 视图只持有会话级 state、对话框 state 和渲染相关的计算。
- 引擎接口集中在 IPC 调用；真正的比较、过滤、计划与执行都在引擎侧。
- `DirRowCache` 是唯一真正拥有行数据的 UI 缓存，对外只暴露 immutable snapshot、`applyDelta`、标记与视图偏好。
- `dirCriteria` 负责把设置页生效配置喂给引擎，避免了历史遗留的硬编码默认问题。
- `dirPanes`、`dirSelection`、`dirTree`、`dirOps`、`dirFilters`、`dirDiffNav`、`statusDisplay`、`clipboard` 都是无副作用的纯函数模块，便于测试与复用。
- `DirStatsBar`、`BasePathBar`、`DirOpsDialogs`、`BatchRenameDialog`、`ContentCompareDialog`、`QuickCompareDialog` 都是受控组件，数据由 `FolderCompareView` 注入，回调由 `FolderCompareView` 执行业务逻辑。

对于后续演进，建议继续保持这三条线：渲染端只关心状态和交互；协议层只做序列化包装；领域逻辑留在纯函数或引擎侧。若要引入 LRU 或 SQLite，应当在 `DirRowCache` 的内部存储或引擎侧完成，并通过 `applyDelta` 的 immutability 约束继续保证虚拟滚动正确性。