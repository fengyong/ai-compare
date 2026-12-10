# 文本比较视图 (TextCompareView)

<cite>
**本文档引用的文件**
- [TextCompareView.tsx](file://ui/src/views/text-compare/TextCompareView.tsx)
- [AlignedPane.tsx](file://ui/src/views/text-compare/AlignedPane.tsx)
- [OverviewBar.tsx](file://ui/src/views/text-compare/OverviewBar.tsx)
- [FindPanel.tsx](file://ui/src/views/text-compare/FindPanel.tsx)
- [LineDetailsPanel.tsx](file://ui/src/views/text-compare/LineDetailsPanel.tsx)
- [CompareStatusBar.tsx](file://ui/src/views/text-compare/CompareStatusBar.tsx)
- [DiffListPanel.tsx](file://ui/src/views/text-compare/DiffListPanel.tsx)
- [textSession.ts](file://ui/src/views/text-compare/textSession.ts)
- [textModel.ts](file://ui/src/views/text-compare/textModel.ts)
- [editSync.ts](file://ui/src/views/text-compare/editSync.ts)
- [editPatch.ts](file://ui/src/views/text-compare/editPatch.ts)
- [parentWriteback.ts](file://ui/src/views/text-compare/parentWriteback.ts)
- [folding.ts](file://ui/src/views/text-compare/folding.ts)
- [bookmarks.ts](file://ui/src/views/text-compare/bookmarks.ts)
- [lineDetailsModel.ts](file://ui/src/views/text-compare/lineDetailsModel.ts)
- [overview.ts](file://ui/src/views/text-compare/overview.ts)
- [cmDecorations.ts](file://ui/src/views/text-compare/cmDecorations.ts)
- [langDetect.ts](file://ui/src/views/text-compare/langDetect.ts)
- [langPacks.ts](file://ui/src/views/text-compare/langPacks.ts)
- [rulesRuntime.ts](file://ui/src/views/text-compare/rulesRuntime.ts)
- [diffFileNav.ts](file://ui/src/views/text-compare/diffFileNav.ts)
- [textSave.ts](file://ui/src/views/text-compare/textSave.ts)
- [undoStack.test.ts](file://ui/src/views/text-compare/undoStack.test.ts)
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

`TextCompareView` 是面向文本文件的差异对比编辑视图。它由 React 容器组件组织：左侧与右侧 `AlignedPane`（基于 CodeMirror 6）作为可编辑渲染层，`OverviewBar` 提供概览色带跳转，`FindPanel` 实现查找替换，`LineDetailsPanel` 显示当前行的文本/十六进制/对齐详情，`CompareStatusBar` 展示统计与当前行状态，`DiffListPanel` 列出全部差异段并支持跳转到对应位置。

它的核心职责不是直接绘制代码，而是编排“打开会话 → 加载差异段落 → 构建对齐文档 → 渲染 → 用户编辑 → 引擎重 diff → 同步回写”的完整生命周期。会话级编辑内容、撤销栈、编码选择、折叠与详细信息面板偏好等数据持久保存在 `textModel.ts` 的 `TextSessionModel` 中，标签页切换不会丢失编辑。

该模块遵循协议端驱动的数据流：底层 AI 服务通过 JSON-RPC 暴露 `text/open`、`text/sections`、`text/lines`、`text/inline-diff`、`text/edit`、`text/save`、`session/close` 等方法；UI 侧按协议类型消费响应，并在能力不足时回落到客户端纯函数实现。

## 项目结构

`ui/src/views/text-compare` 采用“单一视图 + 多职责小模块”的扁平组织方式，所有模块与 `TextCompareView.tsx` 同层级，没有更深层的领域子包。整体可分为四组：

| 分组 | 文件 | 主要职责 |
|---|---|---|
| 视图与窗格 | `TextCompareView.tsx`、`AlignedPane.tsx`、`OverviewBar.tsx`、`FindPanel.tsx`、`LineDetailsPanel.tsx`、`CompareStatusBar.tsx`、`DiffListPanel.tsx` | 渲染界面、接收用户交互、向上汇报状态 |
| 会话模型 | `textSession.ts`、`textModel.ts`、`textSave.ts` | 加载 `text/open` 结果、维护会话缓存、落盘控制 |
| 编辑与差异管线 | `editSync.ts`、`editPatch.ts`、`alignment.ts`、`cmDecorations.ts`、`folding.ts`、`bookmarks.ts` | 编辑转补丁、对齐文档构建、CodeMirror 装饰 |
| 辅助运行时 | `langDetect.ts`、`langPacks.ts`、`rulesRuntime.ts`、`diffFileNav.ts`、`lineDetailsModel.ts`、`overview.ts`、`parentWriteback.ts` | 语言探测、规则运行时、差异文件导航、行详情计算、概览条计算、父会话回传 |

```mermaid
graph TB
    TextCompareView["TextCompareView<br/>容器与编排"] --> AlignedPane["AlignedPane ×2<br/>CodeMirror 可编辑窗格"]
    TextCompareView --> OverviewBar["OverviewBar<br/>概览色带"]
    TextCompareView --> FindPanel["FindPanel<br/>查找替换面板"]
    TextCompareView --> LineDetailsPanel["LineDetailsPanel<br/>行详情面板"]
    TextCompareView --> CompareStatusBar["CompareStatusBar<br/>底部状态栏"]
    TextCompareView --> DiffListPanel["DiffListPanel<br/>差异清单"]
    TextCompareView --> TextModel["textModel.ts<br/>TextSessionModel 缓存"]
    TextCompareView --> TextSession["textSession.ts<br/>加载编排"]
    TextCompareView --> EditSync["editSync.ts<br/>编辑队列与 drain"]
    TextCompareView --> EditPatch["editPatch.ts<br/>对齐行转补丁"]
    TextCompareView --> Alignment["alignment.ts<br/>buildAlignedDocs"]
    TextCompareView -> cmDecorations["cmDecorations.ts<br/>CodeMirror 装饰"]
    TextCompareView -> Folding["folding.ts<br/>等值区折叠"]
    TextCompareView -> Bookmarks["bookmarks.ts<br/>书签 0-9"]
    TextCompareView -> LangDetect["langDetect.ts<br/>扩展名到语言 id"]
    TextCompareView -> LangPacks["langPacks.ts<br/>按需加载语言包"]
    TextCompareView -> RulesRuntime["rulesRuntime.ts<br/>比较规则运行时"]
    TextCompareView -> DiffFileNav["diffFileNav.ts<br/>差异文件导航"]
    TextCompareView -> TextSave["textSave.ts<br/>逐侧保存"]
    TextCompareView -> LineDetailsModel["lineDetailsModel.ts<br/>行详情计算"]
    TextCompareView -> OverviewCalc["overview.ts<br/>概览游程编码"]
    TextCompareView -> ParentWriteback["parentWriteback.ts<br/>父目录刷新参数"]
```

**图表来源**
- [TextCompareView.tsx:1-200](file://ui/src/views/text-compare/TextCompareView.tsx#L1-L200)
- [AlignedPane.tsx:1-200](file://ui/src/views/text-compare/AlignedPane.tsx#L1-L200)
- [textModel.ts:1-129](file://ui/src/views/text-compare/textModel.ts#L1-L129)

**章节来源**
- [TextCompareView.tsx:1-200](file://ui/src/views/text-compare/TextCompareView.tsx#L1-L200)

## 核心组件

### TextCompareView 容器

`TextCompareView` 以 props 接收一个 `Tab` 对象，从中取出 `tab.text`。这个 `tab` 由外层 shell 创建，包含会话标识、路径与 UI 元信息；`TextCompareView` 不直接负责解析文件路径，只消费已填充的 `Tab`。

容器内部维持三类状态：

1. **加载与就绪状态**：`error` 记录错误消息，`ready` 表示会话内容已完成水合，`loadMs` 记录打开耗时。
2. **派生可视化状态**：`navIndex` 是差异列表选中项，`currentSectionId` 是当前差异段，`viewport` 是当前视口行列范围，`showDiffList` 控制差异清单显隐，`editing` 控制是否允许编辑。
3. **功能状态**：`syntaxOn` 开关语法高亮，`contextRows` 是上下文折叠行数，`findOpen`/`findState`/`findIdx` 管理查找面板，`wrap` 管理自动换行，`bookmarks` 保存编号 0-9 的书签映射，`detailsOpen`/`detailsMode`/`detailsCursor` 控制行详情面板及光标位置，`loadingSession` 类变量在首次打开时被赋值。

非响应式引用用于避免 React 重渲染带来的副作用问题：`modelRef` 指向 `TextSessionModel`，`liveSessionRef` 绑定当前正在使用的引擎会话 id，`paneL`/`paneR` 持有左右窗格的句柄，`derivedRef` 缓存对齐文档、行元数据、行内标记、重要性映射、差异段和折叠区间，`collapsedRef` 存储已折叠段 key，`editingRef` 保证可编辑判断的一致性。

### AlignedPane

`AlignedPane` 是左右两侧 CodeMirror 实例的封装。它把一次内容更新描述为 `PaneContentInput`，包括对齐文档文本、`AlignedRow[]`、`sectionImportance`、行内标记、折叠区间、查找命中、当前差异段、语言扩展、是否可编辑以及可选书签。

关键设计点：

- CodeMirror `EditorView` 只在首次挂载时创建，之后通过 `setContent` 复用。这保留滚动、焦点与选择，不会因为 diff 重算而重建视图。
- 语法高亮、装饰、可编辑性分别放在 `Compartment` 上，便于在不销毁视图的情况下重新配置。
- 通过 `transactionFilter` 拒绝受保护场景下的编辑事务。
- `updateListener` 上报 `onUserEdit`、`onScroll`、`onSelection`，由父组件触发真正的引擎重 diff。
- `revealLine`、`topVisibleLine`、`bottomVisibleLine`、`selectRange`、`cursorPos`、`focusPane` 是父组件定位可视区的接口。
- 折叠占位条使用 `WidgetType`，点击由宿主 DOM 事件委托至 `onUnfold`。

`AlignedPane` 自身不负责业务 diff，因此它是一个稳定的渲染单元；真正的数据变化都来自 `TextCompareView` 调用 `setContent`。

**章节来源**
- [AlignedPane.tsx:1-289](file://ui/src/views/text-compare/AlignedPane.tsx#L1-L289)

### OverviewBar

`OverviewBar` 使用 Canvas 绘制 mini-map 风格色带：每行约一像素，相同颜色合并为游程段。它会绘制底色、差异色块、折叠区暗色覆盖、当前差异段边框与当前视口矩形。

输入为行数组、重要性映射、折叠区间、当前差异范围、视口范围和跳转回调。颜色来源于 `overview.ts` 的 `OVERVIEW_COLORS`，其中 CSS 变量名称在渲染前通过 `resolveCssColor` 转换为实际颜色值。Canvas 尺寸跟随父容器 `ResizeObserver` 变化。

`rowAtFraction` 把鼠标点击高度比例换算成对齐行号，实现“点击概览条跳转到该行”。

**章节来源**
- [OverviewBar.tsx:1-131](file://ui/src/views/text-compare/OverviewBar.tsx#L1-L131)
- [overview.ts:1-82](file://ui/src/views/text-compare/overview.ts#L1-L82)

### FindPanel

`FindPanel` 是纯受控面板，不直接操作编辑器。它维护查找表达式、替换值、正则/大小写/整词开关、作用域（左/右/两侧），并通过 props 把查找结果中的总数、当前索引和正则错误向上汇报。

行为约定：

- 回车执行查找或当前替换。
- Escape 关闭面板。
- “下一个/上一个”按钮触发 `onFind`，布尔参数区分方向。
- “替换当前/全部替换/全选匹配行”在匹配数为 0 时禁用。
- 侧选择下拉决定查找作用于哪一侧窗格。

真正的匹配由 `TextCompareView` 调用 `lib/findCore` 计算后回填。

**章节来源**
- [FindPanel.tsx:1-146](file://ui/src/views/text-compare/FindPanel.tsx#L1-L146)

### LineDetailsPanel

`LineDetailsPanel` 展示当前活动光标所在行的详情，模式分为：

- `text`：左右文本，行内差异区间被高亮。
- `hex`：UTF-8 字节序列及其 ASCII 等价字符，当前列偏移加粗标注。
- `align`：对齐状态、左右行号、UTF-8 字节长度、重要性与行内差异说明。

输入 `cursor` 包含 `side`、0 基 `row`、0 基 `col`，输出通过 `onToggle` 与 `onMode` 通知父组件。它依赖 `lineDetailsModel.ts` 的 `byteOffsetAtColumn`、`lineHexBytes`、`detailInlineMarks` 等纯函数。

**章节来源**
- [LineDetailsPanel.tsx:1-171](file://ui/src/views/text-compare/LineDetailsPanel.tsx#L1-L171)
- [lineDetailsModel.ts:1-52](file://ui/src/views/text-compare/lineDetailsModel.ts#L1-L52)

### CompareStatusBar

`CompareStatusBar` 是底部常驻状态栏。左边显示左右当前行文本，右边汇总差异部分数量、是否含重要差异、加载时间和当前行状态。当前行状态由 `currentLineState` 根据 `AlignedRow.status` 与 `important` 推导：插入、删除、单侧缺行、重要差异、次要差异、相同或就绪。

**章节来源**
- [CompareStatusBar.tsx:1-70](file://ui/src/views/text-compare/CompareStatusBar.tsx#L1-L70)

### DiffListPanel

`DiffListPanel` 列出协议中的 `Section[]`。每一行显示：

- 差异形状符号：`=`、`+`、`−`、`≠`。
- 左侧行范围与右侧行范围拼接成的提示文本。
- 1 基序号。

`currentId` 相等的条目显示当前态样式，点击调用 `onGoto(index)` 跳转到该差异段。若没有差异则展示空提示。

**章节来源**
- [DiffListPanel.tsx:1-61](file://ui/src/views/text-compare/DiffListPanel.tsx#L1-L61)

## 架构总览

文本比较视图的整体流程可归纳为：容器从 shell 拿到 `tab` → 打开或复用引擎会话 → 加载 sections 与两侧行 → 构建对齐文档 → 渲染双窗格与概览条 → 用户编辑 → 生成补丁 → 发送 `text/edit` → 引擎返回新行计数与增量 → 同步视图 → 保存时按脏侧落盘。

```mermaid
flowchart TD
    Start(["TextCompareView 挂载"]) --> GetTab["读取 tab.text"]
    GetTab --> HasCache{"textModel 缓存命中"}
    HasCache -->|否| OpenSession["open text/session"]
    HasCache -->|是| ReuseSession["loadTextSessionReuse"]
    OpenSession --> LoadSections["loadAllSections<br/>text/sections 分页"]
    LoadSections --> LoadLines["loadSideLines<br/>text/lines 或本地兜底"]
    ReuseSession --> LoadSections
    LoadLines --> BuildModel["newTextSessionModel"]
    BuildModel --> BuildAligned["buildAlignedDocs"]
    BuildAligned --> Render["渲染 AlignedPane / OverviewBar / FindPanel<br/>LineDetailsPanel / CompareStatusBar / DiffListPanel"]
    Render --> UserAction{"用户行为"}
    UserAction -->|编辑| PatchSide["patchSideFromDocEdit"]
    UserAction -->|查找| ComputeFind["findMatches + findNext"]
    UserAction -->|折叠/导航| UpdateFolds["computeFolds / unfoldKeysFor"]
    PatchSide --> Enqueue["queueEditSyncOp / flushEdits"]
    Enqueue --> SendEdit["engine.edit<br/>text/edit"]
    SendEdit --> AdoptResult["adopt 新行与装饰"]
    AdoptResult --> Render
    UserAction -->|保存| DrainEdits["drainEditsInLock"]
    DrainEdits --> RunSave["runTextSave"]
    RunSave --> ClearDirty["clear modifiedSides"]
```

**图表来源**
- [TextCompareView.tsx:1-200](file://ui/src/views/text-compare/TextCompareView.tsx#L1-L200)
- [textSession.ts:1-91](file://ui/src/views/text-compare/textSession.ts#L1-L91)
- [editSync.ts:1-137](file://ui/src/views/text-compare/editSync.ts#L1-L137)
- [textSave.ts:1-112](file://ui/src/views/text-compare/textSave.ts#L1-L112)
- [editPatch.ts:1-201](file://ui/src/views/text-compare/editPatch.ts#L1-L201)

## 详细组件分析

### 会话初始化流程：open → sections → diff → save

#### open 阶段

容器首先构造 `TextSessionModel`，随后尝试打开文本会话。打开失败时可能收到 `SESSION_EXISTS`，此时不再新建引擎会话，而是走复用路径。复用时使用已有 `sessionId` 直接拉取 sections 与行内容。

#### sections 与行加载

`loadTextSession` 和 `loadTextSessionReuse` 都会并行执行：

1. `loadAllSections`：循环调用 `text/sections`，每次取 4000 条，直到 `hasMore` 为假或本页为空。
2. `loadSideLines`：加载左右两侧完整行，演示引擎扩展可用；真实引擎未开放时走 Tauri 通道读本地文件。

二者完成后合并为 `LoadedTextSession`，包含会话 id、两侧行数、sections、摘要、两侧行内容与引擎回传的生效编码。

#### 差异与对齐

`sessions` 来自引擎，表示原始行范围划分；真正进入编辑器的内容是 `buildAlignedDocs` 产出的“行数相等、逐行 1:1”的对齐文档。对侧缺失的行会被填充空字符串并标记为 `absent`；`insert` 在左侧放填充行，`delete` 在右侧放填充行，`change` 顶对齐并在短侧填充 `absent`。

#### 保存阶段

保存由 `saveTextSession` 包装，确保先串行排空编辑队列，再调用 `runTextSave`。`runTextSave` 逐侧调用 `text/save`，并返回 `saved`、`unsupported`、`error`。成功后清除对应脏侧标记，更新 `leftPath`/`rightPath`，并把模型重新写入缓存。

```mermaid
sequenceDiagram
    participant View as "TextCompareView"
    participant Model as "textModel.ts"
    participant Session as "textSession.ts"
    participant Engine as "AI 服务"
    participant Pane as "AlignedPane"

    View->>Model: "查询文本会话缓存"
    alt "缓存无命中"
        View->>Engine: "open text/session"
        Engine-->>View: "TextOpenResult"
        View->>Session: "loadTextSession"
    else "会话存在"
        View->>Session: "loadTextSessionReuse"
    end
    Session->>Engine: "text/sections 循环分页"
    Session->>Engine: "text/lines 或 loadSideLines"
    Engine-->>Session: "sections + 两侧行"
    Session-->>View: "LoadedTextSession"
    View->>Model: "newTextSessionModel"
    View->>Pane: "setContent(buildAlignedDocs)"
    Pane-->>View: "初次渲染完成"
```

**图表来源**
- [textSession.ts:1-91](file://ui/src/views/text-compare/textSession.ts#L1-L91)
- [textModel.ts:1-129](file://ui/src/views/text-compare/textModel.ts#L1-L129)
- [alignment.ts:1-185](file://ui/src/views/text-compare/alignment.ts#L1-L185)

#### 最小使用示例（概念说明）

要在外部嵌入该视图，需要传递一个满足 shell `Tab` 类型的对象。其字段需包含用于识别视图类型的 `kind`、可访问的 `text` 会话对象，以及 shell 能根据 `id` 查询 tab 所需的信息。`TextCompareView` 不会自行创建 `Tab`，因为文件选择、标签管理与窗口布局由 shell 统一管理。

### 行对齐算法：myers、histogram、patience

对齐数据本身来自引擎返回的 `Section[]`。真正的差异计算位于 Rust 引擎的 `ai-core` 库中，前端只消费结构化段。仓库中可见的相关算法源文件包括：

| 算法或模块 | 文件位置 | 前端作用 |
|---|---|---|
| Myers 差分 | `engine/ai-core/src/incremental.rs` 与 `histogram.rs` 关联管线 | 由引擎实现，前端获取段与行 |
| Histogram | `engine/ai-core/src/histogram.rs` | 引擎侧直方图键构建 |
| Patience | `engine/ai-core/src/patience.rs` | 引擎侧耐心差分 |
| 行差异 | `engine/ai-core/src/lines.rs` | 行级比较基准 |
| 行内差 | `engine/ai-core/src/inline.rs` | 引擎 inline-diff |
| 前端行 diff 参考 | `ui/src/lib/lineDiffCore.ts` | 引擎无能力时的回落实现 |
| 前端行内 diff 参考 | `ui/src/lib/inlineDiffCore.ts` | 客户端构建行内 mark |

在前端视角，`alignment.ts` 的核心接口是 `buildAlignedDocs`、`mapLineBySections` 与 `findDiffSectionAtLine`。这些函数把协议段转换成编辑器可用的二维表坐标：对齐行号、左侧原始行、右侧原始行、状态与所属差异段 id。`buildAlignedDocs` 的时间复杂度大致与总行数线性相关，因为它对每个 section 做顶对齐迭代并推进偏移量。

如果引擎不提供某些能力，前端会回落到 `lib/lineDiffCore.ts` 与 `lib/inlineDiffCore.ts` 的纯 JavaScript 实现。这意味着 UI 仍可在离线或引擎暂不可用时展示基础差异，但在编辑时仍应等待引擎权威 re-diff 或在无法使用时给出降级提示。

**章节来源**
- [alignment.ts:1-185](file://ui/src/views/text-compare/alignment.ts#L1-L185)
- [editPatch.ts:1-201](file://ui/src/views/text-compare/editPatch.ts#L1-L201)

### 编辑同步：editSync 与 editPatch

#### patch 推导

`editPatch.ts` 解决的是“CM6 文档是对齐文档，但引擎 `text/edit` 需要真实单侧行内容”的问题。

`patchSideFromDocEdit` 用 `lineDiffCore.diffLinesOps` 比较编辑前后的对齐文档，沿操作序列遍历：

- `equal`：真实行复制到新内容，填充行不产出这一侧的行。
- `delete`/`insert`/`change`：先收集该侧的原行，再收集编辑后的新行。
- 多 hunk 顺序累加 `cumDelta`，使得 `start` 始终等于“应用补丁时该侧内容数组中的位置”。

`opsFromPatches` 将补丁集合转为 `TextEditOp[]`。文档强调必须经过 `linesToEditText` 处理，否则末尾空行会导致引擎少解析一行。

`fullSideReplayOp` 用于编辑态与 UI 态已经分叉时的收敛：用整侧内容发起全量重写。

#### 编辑排队与 drain

`editSync.ts` 的 `EditSyncState` 维护：

- `queue`：待发往引擎的 `TextEditOp[]`。
- `flushing`：当前是否正在 drain。
- `drain`：全局共同 Promise，防止重复并发 drain。
- `io`：当前视图绑定的编辑 I/O。
- `outcome`：`ok`、`unsupported`、`diverged`。
- `version`：每侧入队即递增，使保存快照可判断是否仍属于本次编辑批。

`queueEditSyncOp` 通过 `WeakMap` 为每个 `EditSyncState` 挂接顺序 Promise，保证同一会话内编辑与保存串行。`flushEdits` 把操作推入队列、递增版本并启动 drain；`drainEditsInLock` 在同一锁内循环消费队列，调用 `io.edit`。

成功路径：

1. 得到 `res`，检查 `leftLineCount` 和 `rightLineCount` 是否与当前行长度一致。
2. 一致性成立则将 `outcome` 置为 `ok`，并通过 `st.io ?? io.adopt` 把结果写回当前视图。
3. 若仍有剩余操作且结果为 `ok`，继续 drain。

失败与分叉路径：

- RPC 异常：第一次失败时重置内容为整侧重放，第二次仍然失败则置为 `diverged`。
- `res` 为 null：说明引擎不支持 `text/edit`，置为 `unsupported` 并回退到客户端渲染。
- 行数分叉且已经 resynced：立即终止并置 `diverged`。
- 最终若为 `diverged`，清空队列并调用 `diverged()` 与 `fallback()`。

**章节来源**
- [editPatch.ts:1-201](file://ui/src/views/text-compare/editPatch.ts#L1-L201)
- [editSync.ts:1-137](file://ui/src/views/text-compare/editSync.ts#L1-L137)
- [undoStack.test.ts:1-61](file://ui/src/views/text-compare/undoStack.test.ts#L1-L61)

### 父级写回：parentWriteback

`parentWriteback.ts` 提供 `parentRescanParams`。当文本比较会话是从文件夹比较派生的子会话时，子会话保存后应让父会话看到新状态。它返回带 `rescan: true` 的 `DirFilterParams`，但不传入 `suppress`、`flat` 或过滤器值，以免覆盖父会话已有设置。引擎重扫后推送 `dir/delta`，父会话订阅即可更新。

若无父会话，返回值是 `null`，调用方不得执行重扫。

**章节来源**
- [parentWriteback.ts:1-25](file://ui/src/views/text-compare/parentWriteback.ts#L1-L25)

### 代码折叠

`folding.ts` 定义等值区折叠语义：只有超出 `2×contextRows + 1` 的连续 `equal` 段才可折叠。折叠状态由“段首对齐行号 key”组成，因此 diff 重算后可以沿用原 key。

导出工具包括：

| 函数 | 作用 |
|---|---|
| `equalRuns` | 扫描全部最大连续 `equal` 段 |
| `runCollapsible` | 判断段长度是否可折叠 |
| `defaultCollapsedKeys` | 默认折叠全部可折叠段 |
| `computeFolds` | 由 rows、contextRows、collapsedKeys 计算隐藏区间 |
| `foldRangeAt` | 判断行是否落在某折叠区间内 |
| `unfoldKeysFor` | 把目标行展开所需的 runKey 集返回给上层 |
| `allCollapsibleKeys` | “全部折叠”按钮的目标集合 |
| `hiddenRowCount` | 隐藏行数合计 |

折叠会在 `cmDecorations.ts` 中以 replace 装饰和占位 widget 表现；`AlignedPane` 宿主点击事件读取 `data-from-row` 与 `data-to-row`，转发给 `onUnfold`。

**章节来源**
- [folding.ts:1-117](file://ui/src/views/text-compare/folding.ts#L1-L117)
- [cmDecorations.ts:1-200](file://ui/src/views/text-compare/cmDecorations.ts#L1-L200)

### 书签

`bookmarks.ts` 是一个纯函数库，操作 0 到 9 共十个插槽，值为 0 基对齐行号。主要功能：

- `toggleBookmark`：有书签则清除，否则分配最小空闲槽。十槽全满且当前行无书签时返回空新增。
- `setBookmark`/`clearBookmark`/`clearBookmarks`：精确设定、单个清除或全部清除。
- `bookmarkTargets`：排序后的有效书签列表。
- `nextBookmarkLine`/`prevBookmarkLine`：严格大于/小于当前位置的最小/最大书签；不存在时循环回到第一/最后一个。
- `bookmarkLabel`：用于展示的 `slot:行号` 字符串。

书签由 `TextCompareView` 保存在视图级 state 中，传递给 `AlignedPane`，再由 `cmDecorations.ts` 写出 `cm-aic-line-bookmark` 行类和 `data-bookmark` 属性。

**章节来源**
- [bookmarks.ts:1-84](file://ui/src/views/text-compare/bookmarks.ts#L1-L84)
- [cmDecorations.ts:1-200](file://ui/src/views/text-compare/cmDecorations.ts#L1-L200)

### 行详情面板：lineDetailsModel

`lineDetailsModel.ts` 把当前行字符串与另一侧字符串转换成 hex 字节、ASCII 字符与行内差异区间。`byteOffsetAtColumn` 使用 `TextEncoder` 把字符列映射为 UTF-8 字节偏移。`lineHexBytes` 生成左右两侧的字节数组，其中 `changed` 表示该字节在另一侧对应位置不同。`detailInlineMarks` 复用 `buildInlineMarks([left], [right], 0, 0, 1)`，把整行当作一个片段计算差异 span。

`LineDetailsPanel` 把这些数据组合为三视图，并把当前列的高亮字节与 ASCII 旁白同时呈现。

**章节来源**
- [lineDetailsModel.ts:1-52](file://ui/src/views/text-compare/lineDetailsModel.ts#L1-L52)
- [LineDetailsPanel.tsx:1-171](file://ui/src/views/text-compare/LineDetailsPanel.tsx#L1-L171)

### 概览条：overview

`overview.ts` 是纯函数实现：

- `colorForRow`：`equal` 为相等色，`absent` 为缺失色，其它差异按 `importance` 归为不重要差异或重要差异。
- `buildOverviewSegments`：游程编码，相邻同色段合并，减少 Canvas 绘制次数。
- `rowAtFraction`：把 0 到 1 的高度分数映射到 0 基行号。
- `viewportFractions`：把 top/bottom 行号换算为 0 到 1 分数，空文档返回 null。
- `OVERVIEW_COLORS`：CSS 变量名表。

`OverviewBar.tsx` 接收 `rows`、`importance`、`folds`、`currentRange`、`viewport` 与 `onJump`，内部用 `ResizeObserver` 保持画布与容器宽高一致，并用 `ResolveCssColor` 读取 CSS 变量实际颜色。

**章节来源**
- [overview.ts:1-82](file://ui/src/views/text-compare/overview.ts#L1-L82)
- [OverviewBar.tsx:1-131](file://ui/src/views/text-compare/OverviewBar.tsx#L1-L131)

### CodeMirror 装饰：cmDecorations

`cmDecorations.ts` 是 CM6 与差异数据的桥梁。它导出：

- `PaneViewData`：一次性装饰构建输入。
- `FindMark`：查找命中文本区间。
- `StatusMarker`：gutter 指示器，输出不同 CSS 类的圆点。
- `FoldWidget`：折叠占位条 widget，DOM 冒泡事件由父组件接管。
- `buildPaneDecorations`：按 row status、`sectionImportance`、当前 section、书签、行内标记、查找命中与折叠区间生成 `DecorationSet`。
- `buildStaticExtensions`：静态扩展，包括 gutter、行号、撤销/重做 keymap 与 undo/redo 回调桥接。

行类优先级为：`cm-aic-line-diff` > `cm-aic-line-insig` > `cm-aic-line-absent`。当前差异段还会追加 `cm-aic-line-current`。

**章节来源**
- [cmDecorations.ts:1-200](file://ui/src/views/text-compare/cmDecorations.ts#L1-L200)
- [AlignedPane.tsx:1-200](file://ui/src/views/text-compare/AlignedPane.tsx#L1-L200)

### 语言检测与语言包：langDetect / langPacks

`langDetect.ts` 是纯映射层：按文件名最后一段扩展名解析出 Lezer 语言 id。没有匹配时返回 `null`，上层渲染纯文本。

`langPacks.ts` 是按需加载层：

- 以 `LangId` 为键注册动态 import 函数。
- 使用进程内 `cache` 缓存扩展对象，避免重复请求。
- `loadLangExtension` 支持 `null`，失败也不抛错，回退为 `null`。
- `cachedLangs` 用于测试与诊断。

这样可以把语言语法包打入 Vite 分包，不使用的语言不会加入主 bundle。

**章节来源**
- [langDetect.ts:1-42](file://ui/src/views/text-compare/langDetect.ts#L1-L42)
- [langPacks.ts:1-43](file://ui/src/views/text-compare/langPacks.ts#L1-L43)

### 规则运行时：rulesRuntime

`rulesRuntime.ts` 的 `effectiveRulesFor` 把壳层设置转换为 `RulesSpec`：

1. 从 `sessionService.getKindDefaults('text-compare')` 获取 `compareRules`。
2. 合并默认值。
3. 从全局设置中取 `fileFormats`。
4. 根据左右文件名匹配第一个文件格式。
5. 调用 `toRulesSpec(state, formatId)` 转换为引擎协议。
6. 任何读取失败静默返回 `undefined`，语义等同于未配置规则。

这是 P10 运行时无侵入接线：UI 设置改变后下次 open 自然携带新规则，而不会阻止打开流程。

**章节来源**
- [rulesRuntime.ts:1-36](file://ui/src/views/text-compare/rulesRuntime.ts#L1-L36)

### 差异文件导航：diffFileNav

`diffFileNav.ts` 服务于“从文件夹比较进入文本比较后，再跳回上一级差异文件”的场景。

- `DIFF_STATUSES`：只接受 `quickDiff`、`contentDiff`、`similar`。
- `orderedDiffFileRows`：先把 `hidden` 抹平，再按名称序构建完整树并过滤出差异文件对。
- `currentDiffIndex`：按根路径拼接后的 `leftPath`/`rightPath` 在当前有序列表中找下标。不在列表返回 -1。
- `pickDiffTarget`：按 next/prev 方向回绕取值；不在列表时从首/尾进入。

注意：这里使用的是 `leftPath`/`rightPath`，而不是树的 `id`，因此平坦模式和树形模式都能正确定位。

**章节来源**
- [diffFileNav.ts:1-66](file://ui/src/views/text-compare/diffFileNav.ts#L1-L66)

### 保存与补丁应用：editPatch / textSave

`textSave.ts` 的关键约束是：**逐侧保存**。引擎 `side: 'both'` 依赖引擎侧的“未保存编辑”标记；而编码切换会重开引擎会话、丢失该标记，UI 侧却仍持有编辑内容。因此 UI 用 `modifiedSides.left`/`modifiedSides.right` 决定写哪一侧。

导出逻辑：

- `saveRequestsFor`：从左到右筛选脏侧，顺序固定。
- `runTextSave`：逐次调用 `TextSaveIO.save`；RPC 异常返回错误；`res === null` 表示 `unsupported`。
- `saveTextSession`：先 `drainEditsInLock` 等待编辑同步，再保存；成功后按落盘快照版本清理脏标记，并重新写入缓存。
- `applySavedEntries`：仅清理版本号匹配的侧，并更新路径。

**章节来源**
- [textSave.ts:1-112](file://ui/src/views/text-compare/textSave.ts#L1-L112)
- [editPatch.ts:1-201](file://ui/src/views/text-compare/editPatch.ts#L1-L201)

### 调用底层 AI 方法的顺序与错误呈现

下表归纳文本比较场景中的底层方法及其调用时机。

| 方法 | 调用阶段 | 成功效果 | 失败或降级处理 |
|---|---|---|---|
| `text/open` | 首次挂载或标签切换 | 得到 `sessionId`、两侧行数、摘要、可能存在的生效编码 | 会话已存在时改走 `loadTextSessionReuse` |
| `text/sections` | 打开后循环分页 | 逐步累积完整 `Section[]` | 达到上限页数后终止 |
| `text/lines` | 打开后并行 | 补齐两侧完整行文本 | 由 `engineProcess.loadSideLines` 兜底读取本地路径 |
| `text/inline-diff` | 行内高亮构建 | 在 change section 上获得 span | P1 前按文档一次性全量构建；引擎开放后可改为懒取 |
| `text/edit` | 用户编辑后 | 返回 `leftLineCount`、`rightLineCount`、增量内容 | null = `unsupported`；异常/行数分叉 = `diverged`，回滚为全侧重放或退回客户端渲染 |
| `text/save` | 工具栏保存或关闭守卫 | 返回 `saved` 条目 | 异常返回错误；`null` 表示 `unsupported` |
| `session/close` | 标签关闭与会话生命周期收尾 | 释放引擎资源 | 由 shell 会话生命周期统一管理 |

`TextCompareView` 使用 shell 的 engine IPC 抽象，例如 `openText`、`trackSession`、`requestInlineDiff`、`editText`、`saveText`、`closeSession` 与 `filterDir`。`RpcError` 通过 `protocol/client` 引入，用于识别引擎返回的 RPC 错误对象。错误通常写入 `error` state 并由 UI 呈现。

`text/sections` 的加载使用最多 10,000 次循环作为护栏，避免极端情况下的无限等待。`loadTextSession` 与 `loadTextSessionReuse` 都以 `Promise.all` 并行拉取 sections 与两侧行，提升冷启动速度。

```mermaid
sequenceDiagram
    participant View as "TextCompareView"
    participant IPC as "engineProcess"
    participant Engine as "AI 后端"

    View->>IPC: "openText(textSpec)"
    IPC->>Engine: "text/open"
    Engine-->>IPC: "TextOpenResult"
    IPC-->>View: "sessionId"
    View->>IPC: "text/sections 分页"
    IPC->>Engine: "text/sections(offset,count)"
    Engine-->>View: "sections + hasMore"
    View->>IPC: "loadSideLines(sessionId, side)"
    IPC->>Engine: "text/lines"
    Engine-->>View: "两侧行文本"
    Note over View,Engine: "编辑阶段"
    View->>IPC: "editText(TextEditOp[])"
    IPC->>Engine: "text/edit"
    Engine-->>IPC: "TextEditResult"
    IPC-->>View: "adopt 新内容"
    Note over View,Engine: "保存阶段"
    View->>IPC: "saveText(side, sessionId)"
    IPC->>Engine: "text/save"
    Engine-->>IPC: "TextSaveResult"
    IPC-->>View: "saved + unsupported"
```

**图表来源**
- [TextCompareView.tsx:1-200](file://ui/src/views/text-compare/TextCompareView.tsx#L1-L200)
- [textSession.ts:1-91](file://ui/src/views/text-compare/textSession.ts#L1-L91)
- [editSync.ts:1-137](file://ui/src/views/text-compare/editSync.ts#L1-L137)

## 依赖关系分析

### 组件内部依赖

`TextCompareView` 处于依赖链顶部，向下依赖所有渲染与状态子模块。`AlignedPane` 只向上汇报编辑、滚动、选择和折叠动作，不感知会话或引擎。`findCore`、`lineDiffCore`、`inlineDiffCore` 属于 `lib` 层的通用核心，被 `TextCompareView` 与 `cmDecorations.ts`、`editPatch.ts`、`lineDetailsModel.ts` 共同使用。

```mermaid
graph LR
    TextCompareView["TextCompareView"] --> AlignedPane["AlignedPane"]
    TextCompareView --> OverviewBar["OverviewBar"]
    TextCompareView --> FindPanel["FindPanel"]
    TextCompareView --> LineDetailsPanel["LineDetailsPanel"]
    TextCompareView --> CompareStatusBar["CompareStatusBar"]
    TextCompareView --> DiffListPanel["DiffListPanel"]
    TextCompareView --> textModel["textModel.ts"]
    TextCompareView --> textSession["textSession.ts"]
    TextCompareView --> editSync["editSync.ts"]
    TextCompareView --> editPatch["editPatch.ts"]
    TextCompareView --> folding["folding.ts"]
    TextCompareView --> bookmarks["bookmarks.ts"]
    TextCompareView --> langDetect["langDetect.ts"]
    TextCompareView --> langPacks["langPacks.ts"]
    TextCompareView --> rulesRuntime["rulesRuntime.ts"]
    TextCompareView --> diffFileNav["diffFileNav.ts"]
    TextCompareView --> textSave["textSave.ts"]
    TextCompareView --> lineDetailsModel["lineDetailsModel.ts"]
    TextCompareView --> overview["overview.ts"]
    AlignedPane --> cmDecorations["cmDecorations.ts"]
    OverviewBar --> overview
    FindPanel --> findCore["lib/findCore"]
    TextCompareView --> lineDiffCore["lib/lineDiffCore"]
    TextCompareView --> inlineDiffCore["lib/inlineDiffCore"]
```

**图表来源**
- [TextCompareView.tsx:1-200](file://ui/src/views/text-compare/TextCompareView.tsx#L1-L200)
- [AlignedPane.tsx:1-200](file://ui/src/views/text-compare/AlignedPane.tsx#L1-L200)

### 无循环导入的检查建议

当前模块按职责划分清晰，但没有发现反向依赖：例如 `textModel.ts` 不导入 `TextCompareView`，`editSync.ts` 不导入视图组件，`folding.ts`、`bookmarks.ts`、`overview.ts`、`langDetect.ts`、`diffFileNav.ts` 都是纯函数模块。`textSave.ts` 仅依赖 `textModel.ts` 与 `editSync.ts`，不会形成视图回环。

**章节来源**
- [textModel.ts:1-129](file://ui/src/views/text-compare/textModel.ts#L1-L129)
- [editSync.ts:1-137](file://ui/src/views/text-compare/editSync.ts#L1-L137)
- [textSave.ts:1-112](file://ui/src/views/text-compare/textSave.ts#L1-L112)

### 引擎与 UI 契约

协议类型集中在 `ui/src/protocol/generated`，如 `TextOpenResult`、`TextSectionsParams`、`TextSectionsResult`、`TextEditOp`、`TextEditResult`、`TextSaveParams`、`TextSaveResult`、`Section`、`DiffSummary`、`TextEditParams` 等。`ipc/engineProcess.ts` 是 JSON-RPC 客户端入口，`client.ts`、`jsonrpc.ts`、`transport.ts` 构成协议传输栈。视图不应硬编码 RPC 名称，而应通过该 IPC 层统一分发。

## 性能考虑

### 大文件渲染

对话中提到对齐文档采用“一次性构建完整文本”的方式，由 CM6 虚拟化负责可视区渲染。这对 PB-05 正式线是可接受的方案，但仍需注意：

- `buildAlignedDocs` 会遍历全部 sections，时间复杂度与总行数线性相关。
- `buildAllInlineMarks` 只对 `change` 段计算行内标记，避免对 equal 段浪费 CPU。
- 行内标记可在未来从引擎 `text/inline-diff` 懒取，当前是全文构建。
- 概览条使用游程编码，避免为每一行单独绘制 canvas 矩形。
- `resize` 通过 `ResizeObserver` 去抖动绘制，而不是每帧重绘。

### 编辑重 diff

`editSync` 通过 `WeakMap<EditSyncState, Promise<void>>` 序列化同一会话内的编辑，保证不出现并发写。`queueEditSyncOp` 不允许在锁内再次等待同一状态，否则会自等待。对于频繁编辑场景，建议减少中间态提交，尽量让用户编辑稳定后再触发下一次 flush。

### 编码切换

`encodingChanging` 是会话级锁，开启期间拒绝编辑。切换编码会关闭会话并重开，因此编辑必须先进入 `editSync` 排队或直接放弃，以免两个会话状态交叉。

### 内存与缓存

`TextSessionModel` 缓存上限为 20，淘汰策略优先删除未修改会话。源码注释明确警告：脏会话不会被淘汰，全脏时容量仍可超限。这说明内存占用与打开标签数成正比。

**章节来源**
- [editSync.ts:1-137](file://ui/src/views/text-compare/editSync.ts#L1-L137)
- [textModel.ts:1-129](file://ui/src/views/text-compare/textModel.ts#L1-L129)
- [overview.ts:1-82](file://ui/src/views/text-compare/overview.ts#L1-L82)
- [alignment.ts:1-185](file://ui/src/views/text-compare/alignment.ts#L1-L185)

## 故障排查指南

### 编辑后行号分叉

症状：编辑器内容改变，但右侧/左侧行计数与引擎不一致。

原因：`editSync.drainEditsInLock` 检测到 `res.leftLineCount` 或 `res.rightLineCount` 与当前行长度不符。

处理：第一次分叉会整侧重放；如果再次分叉则置 `diverged` 并调用 `diverged()` 与 `fallback()`。常见诱因包括补丁坐标错位或补丁应用导致行尾换行被吞。排查时可检查 `opsFromPatches` 是否走 `linesToEditText`，以及多 hunk 的 `cumDelta` 是否正确。

**章节来源**
- [editSync.ts:1-137](file://ui/src/views/text-compare/editSync.ts#L1-L137)
- [editPatch.ts:1-201](file://ui/src/views/text-compare/editPatch.ts#L1-L201)

### 引擎不支持 text/edit

症状：编辑仍可在浏览器编辑，但不能保存到引擎，也无法参与引擎权威的 re-diff。

原因：`io.edit` 返回 null。

处理：`outcome` 变为 `unsupported`，并调用 `io.fallback()` 回到客户端渲染。保存时必须把 `unsupported` 返回给调用者，不能视为已保存。

**章节来源**
- [editSync.ts:1-137](file://ui/src/views/text-compare/editSync.ts#L1-L137)
- [textSave.ts:1-112](file://ui/src/views/text-compare/textSave.ts#L1-L112)

### 保存后父目录未刷新

症状：子会话保存文件，但文件夹父会话仍显示旧差异状态。

原因：没有触发父会话重扫。

处理：确认子会话存在 `parentFolderSessionId`，并且调用方传入 `parentRescanParams(parentFolderSessionId)` 返回的结果不为 null。若为 null，说明没有父会话，不应触发重扫。

**章节来源**
- [parentWriteback.ts:1-25](file://ui/src/views/text-compare/parentWriteback.ts#L1-L25)

### 找不到当前差异文件

症状：从文本比较返回上一层“下一个差异文件”时跳到错误文件。

原因：依赖 `leftPath`/`rightPath` 而非节点 `id`。

处理：检查 `currentDiffIndex` 的根路径拼接，以及 `pickDiffTarget` 是否处理了 index 为 -1 的情况。同时注意 `orderedDiffFileRows` 在遍历前会抹掉 `hidden`。

**章节来源**
- [diffFileNav.ts:1-66](file://ui/src/views/text-compare/diffFileNav.ts#L1-L66)

### 概览条颜色异常或整条黑色

症状：概览条颜色不跟随主题，或整条变黑。

原因：Canvas API 不解析 CSS 变量。若未经过 `resolveCssColor` 转换，赋值会被静默忽略。

处理：`OverviewBar.tsx` 已在绘制中使用 `resolveCssColor(v, canvas)`；新增颜色分支时同样需要经过这一步。

**章节来源**
- [OverviewBar.tsx:1-131](file://ui/src/views/text-compare/OverviewBar.tsx#L1-L131)
- [overview.ts:1-82](file://ui/src/views/text-compare/overview.ts#L1-L82)

### 语言高亮不生效

症状：`.ts`、`.py` 等文件仍显示纯文本。

原因：`detectLangId` 没有找到扩展名映射，或 `import('@codemirror/lang-*')` 抛出异常。

处理：确认文件名末尾扩展名存在于 `langDetect.ts` 的 `EXT_MAP`；确认语言包 import 成功。失败时 `loadLangExtension` 返回 null，视图应安全回退纯文本。

**章节来源**
- [langDetect.ts:1-42](file://ui/src/views/text-compare/langDetect.ts#L1-L42)
- [langPacks.ts:1-43](file://ui/src/views/text-compare/langPacks.ts#L1-L43)

### 打开会话耗尽资源

症状：sections 循环不退出。

原因：后端持续返回 `hasMore: true` 但 sections 长度为 0，或返回大量超大数据。

处理：`loadAllSections` 有最多 10,000 次循环保护；排查时应检查后端 `hasMore` 是否稳定、offset 是否在增长，以及分页粒度 `SECTIONS_CHUNK` 是否为 4000。

**章节来源**
- [textSession.ts:1-91](file://ui/src/views/text-compare/textSession.ts#L1-L91)

### 关闭或崩溃重放认领

症状：引擎崩溃后，标签重新挂载但 UI 编辑内容未认领。

原因：引擎换新会话句柄，旧 `TextSessionModel` 仍在缓存。

处理：`findDirtyTextSessionByPaths` 按 `leftPath`/`rightPath` 和 `isTextModified` 查找，同时排除当前会话并尊重 `isLive` 判定。只有判为“已死”的会话才会被认领。

**章节来源**
- [textModel.ts:1-129](file://ui/src/views/text-compare/textModel.ts#L1-L129)

## 结论

`TextCompareView` 是一个典型的“编排型视图容器”：它只负责组合 `AlignedPane`、`OverviewBar`、`FindPanel`、`LineDetailsPanel`、`CompareStatusBar` 与 `DiffListPanel`，并把真正的数据责任交给 `textSession`、`textModel`、`editSync`、`editPatch`、`alignment`、`textSave` 以及若干纯函数模块。

它的设计优点包括：

1. **引擎权威 diff**：用户编辑通过 `text/edit` 交由引擎重新计算差异和重要性，UI 只做 `adopt` 渲染；无能力时安全回落。
2. **编辑与保存串行化**：`editSync` 保证同一会话的编辑、re-diff 与保存不会并发乱序。
3. **会话级状态持久**：`TextSessionModel` 在标签切换期间保留编辑、撤销栈、编码、折叠与详情偏好。
4. **分层纯函数**：`folding`、`bookmarks`、`overview`、`diffFileNav`、`lineDetailsModel`、`langDetect` 均可独立单测。
5. **协议与 UI 解耦**：RPC 方法集中在 IPC 层，协议类型集中在 `protocol/generated`。

需要特别注意的风险点是：大文档的全量对齐文档构建、引擎能力降级路径、编码切换导致的会话重开、`side: 'both'` 保存语义不清，以及父目录刷新仅在确有父会话时进行。这些点在 `editSync.ts`、`textSave.ts`、`parentWriteback.ts`、`textSession.ts` 与 `rulesRuntime.ts` 中均有对应的边界条件处理。