# 三向合并视图 (Merge3View)

<cite>
**本文引用的文件**
- [ui/src/views/merge3/Merge3View.tsx](file://ui/src/views/merge3/Merge3View.tsx)
- [ui/src/views/merge3/mergeSave.ts](file://ui/src/views/merge3/mergeSave.ts)
- [ui/src/ipc/engineProcess.ts](file://ui/src/ipc/engineProcess.ts)
- [ui/src/protocol/types.ts](file://ui/src/protocol/types.ts)
- [ui/src/protocol/generated/MergeOpenParams.ts](file://ui/src/protocol/generated/MergeOpenParams.ts)
- [ui/src/protocol/generated/MergeOpenResult.ts](file://ui/src/protocol/generated/MergeOpenResult.ts)
- [ui/src/protocol/generated/MergeSectionsParams.ts](file://ui/src/protocol/generated/MergeSectionsParams.ts)
- [ui/src/protocol/generated/MergeSectionsResult.ts](file://ui/src/protocol/generated/MergeSectionsResult.ts)
- [ui/src/protocol/generated/MergeChunkDto.ts](file://ui/src/protocol/generated/MergeChunkDto.ts)
- [ui/src/protocol/generated/MergeDecideParams.ts](file://ui/src/protocol/generated/MergeDecideParams.ts)
- [ui/src/protocol/generated/MergeDecideResult.ts](file://ui/src/protocol/generated/MergeDecideResult.ts)
- [ui/src/protocol/generated/MergeDecisionDto.ts](file://ui/src/protocol/generated/MergeDecisionDto.ts)
- [ui/src/protocol/generated/MergeOutputParams.ts](file://ui/src/protocol/generated/MergeOutputParams.ts)
- [ui/src/protocol/generated/MergeOutputResult.ts](file://ui/src/protocol/generated/MergeOutputResult.ts)
- [ui/src/protocol/generated/MergeSaveParams.ts](file://ui/src/protocol/generated/MergeSaveParams.ts)
- [ui/src/protocol/generated/MergeSaveResult.ts](file://ui/src/protocol/generated/MergeSaveResult.ts)
- [ui/src/protocol/generated/MergeMarkerStyle.ts](file://ui/src/protocol/generated/MergeMarkerStyle.ts)
- [ui/src/protocol/generated/MergeOutputMode.ts](file://ui/src/protocol/generated/MergeOutputMode.ts)
- [ui/src/protocol/generated/MergeDecisionKind.ts](file://ui/src/protocol/generated/MergeDecisionKind.ts)
- [ui/src/protocol/generated/MergeChunkOrigin.ts](file://ui/src/protocol/generated/MergeChunkOrigin.ts)
- [ui/src/views/merge3/merge3View.test.ts](file://ui/src/views/merge3/merge3View.test.ts)
- [ui/src/views/merge3/mergeSave.test.ts](file://ui/src/views/merge3/mergeSave.test.ts)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构定位](#项目结构定位)
3. [核心组件与职责边界](#核心组件与职责边界)
4. [架构总览](#架构总览)
5. [三栏界面与交互详解](#三栏界面与交互详解)
6. [决策按钮、未决冲突与状态标签](#决策按钮未决冲突与状态标签)
7. [输出模式、复制与保存流程](#输出模式复制与保存流程)
8. [props、state、事件与渲染管线](#propsstate事件与渲染管线)
9. [底层 AI 调用序列](#底层-ai-调用序列)
10. [加载状态、错误与取消场景](#加载状态错误与取消场景)
11. [最小使用示例](#最小使用示例)
12. [依赖关系分析](#依赖关系分析)
13. [性能与正确性要点](#性能与正确性要点)
14. [故障排查指南](#故障排查指南)
15. [总结](#总结)

## 简介

`Merge3View` 是 ui/src/views/merge3 中的三向文本合并视图，负责展示 base/left/right 三路源内容与合并结果块，处理采用 left、right、base、先左后右、先右后左等命令族，以及手动编辑输出的决策，并提供 output 预览、复制与落盘保存。

它的业务语义由顶部注释中的 FR-TMRG-001 至 FR-TMRG-007 驱动：三源窗格不可编辑；颜色按来源区分稳定区、左侧仅改、右侧仅改、冲突和双方都改；过滤器支持全部、更改、冲突及左右对称组合；输出模式包含 plain 合成文本与 marker 冲突标记两类；保存由引擎直接写入目标文件并返回备份路径与未决冲突清单。

本组件属于 P7 三向文本合并能力在 UI 层的消费端，通过 `ui/src/ipc/engineProcess.ts` 中封装的 `text/merge3/open|sections|decide|output` 与 `saveMerge3` 调用远端引擎会话。它不实现具体合并算法，而是把协议数据组织成可判定的块、统计、过滤、输出与保存工作流。

**本节未直接分析特定源码行。**

## 项目结构定位

`ui/src/views/merge3` 目前包含四份主要产物：

- `Merge3View.tsx`：React 视图、工具函数、块着色与过滤、三部分渲染、决策与保存编排。
- `mergeSave.ts`：跨标签存活、基于 editVersion 与 rev 的会话级保存控制器，含 `runMergeSave`、`openMergeSession`、`submitMergeDecisions`、`saveMergeSession`、`saveMergeOutputForTab`。
- `merge3View.test.ts`：块着色、过滤、状态标签、行号与统计测试，覆盖 FR-TMRG-002、FR-TMRG-005 与 FR-TMRG-007。
- `mergeSave.test.ts`：覆盖警示顺序、取消语义、方法缺失降级、异常消息归一化及 save 回执字段传递。

该视图位于 React 应用壳的 `views/` 命名空间之下，由 shell tab 模型持有 `kind: 'merge3'` 标签，并通过 `tab.merge3` 暴露 base、left、right、sessionId 和 outputPath。协议类型统一通过 `ui/src/protocol/types.ts` re-export 生成的 ts-rs 类型。

```mermaid
graph TB
    Merge3View["Merge3View 视图<br/>三栏 + 决策 + 输出 + 保存入口"] --> mergeSave["mergeSave 会话控制器"]
    Merge3View --> engineProcess["engineProcess RPC 封装"]
    engineProcess --> protocolTypes["protocol/types.ts<br/>协议类型出口"]
    protocolTypes --> generated["protocol/generated<br/>ts-rs 生成类型"]
    mergeSave --> engineProcess
```

**图表来源**
- [ui/src/views/merge3/Merge3View.tsx:1-24](file://ui/src/views/merge3/Merge3View.tsx#L1-L24)
- [ui/src/views/merge3/mergeSave.ts:1-22](file://ui/src/views/merge3/mergeSave.ts#L1-L22)
- [ui/src/ipc/engineProcess.ts:530-612](file://ui/src/ipc/engineProcess.ts#L530-L612)
- [ui/src/protocol/types.ts:43-85](file://ui/src/protocol/types.ts#L43-L85)

**分节来源**
- [ui/src/views/merge3/Merge3View.tsx:1-24](file://ui/src/views/merge3/Merge3View.tsx#L1-L24)
- [ui/src/views/merge3/mergeSave.ts:1-22](file://ui/src/views/merge3/mergeSave.ts#L1-L22)
- [ui/src/protocol/types.ts:1-20](file://ui/src/protocol/types.ts#L1-L20)

## 核心组件与职责边界

| 名称 | 位置 | 主要职责 | 是否导出 |
|---|---|---|---|
| `Merge3View` | `Merge3View.tsx` | 挂载三栏、决策区、输出区；拉取 open/sections/output；编排 decide、保存与刷新。 | 是 |
| `chunkCls` | `Merge3View.tsx` | 根据块的 origin 与 decision 决定 CSS class；manual 决策优先黄色。 | 否 |
| `originLabel` | `Merge3View.tsx` | 翻译 stable、leftOnly、rightOnly、bothChanged、conflict。 | 否 |
| `filterChunks` | `Merge3View.tsx` | 实现 all、changes、conflicts、leftChanges、rightChanges 五类筛选。 | 否 |
| `stateLabel` | `Merge3View.tsx` | 优先级 manual > decided > autoResolved > unresolved。 | 否 |
| `decisionLabel` | `Merge3View.tsx` | 把决策动作转为本地文案。 | 否 |
| `rangeText` | `Merge3View.tsx` | LineRange 转 1 起范围文本，空区间为 `—`。 | 否 |
| `paneLines` | `Merge3View.tsx` | 按 base/left/right 取行内容并以空数组兜底 undefined。 | 否 |
| `formatMergeStats` | `Merge3View.tsx` | chunkCount/conflictCount/unresolved/decided 统计串。 | 否 |
| `MERGE3_FILTERS` | `Merge3View.tsx` | 五个显示过滤器常量。 | 是 |
| `MERGE3_TAKE_ACTIONS` | `Merge3View.tsx` | 非 manual 的五个直接决策动作。 | 是 |
| `runMergeSave` | `mergeSave.ts` | 覆盖确认 → 串行 save → 解释 null/成功/异常。 | 是 |
| `ensureMergeSession` / `getMergeSession` / `deleteMergeSession` | `mergeSave.ts` | 跨 StrictMode、重挂载与关闭存活 Map 生命周期。 | 是 |
| `openMergeSession` | `mergeSave.ts` | 避免重复 text/merge3/open，防 411 与决策丢失。 | 是 |
| `updateMergeOptions` | `mergeSave.ts` | mode/markerStyle 变更才递增 editVersion。 | 是 |
| `submitMergeDecisions` | `mergeSave.ts` | 串行 decide，失败进入 failed map，提交完成后清理已解决块。 | 是 |
| `saveMergeSession` / `saveMergeOutputForTab` | `mergeSave.ts` | 保存起点收敛 pending/failed，输出成功后回填 savedVersion/savedRev。 | 是 |

**分节来源**
- [ui/src/views/merge3/Merge3View.tsx:37-160](file://ui/src/views/merge3/Merge3View.tsx#L37-L160)
- [ui/src/views/merge3/mergeSave.ts:24-186](file://ui/src/views/merge3/mergeSave.ts#L24-L186)

## 架构总览

Merge3View 处于“视图层”，不持有真实 I/O。实际调用链分为三段：

1. 视图层只读状态更新、本地缓冲 chunks 与 output。
2. `mergeSave.ts` 维护跨视图与闭包存活的会话选项、打开 Promise、版本、待提交提交与失败块。
3. `engineProcess.ts` 负责连接选择、RPC 封装与 `text/merge3/*` 请求；`saveMerge3` 还承担能力位与方法不存在时的 `null` 降级。

```mermaid
graph LR
    View["Merge3View<br/>tab/props/state"] --> SaveCtrl["mergeSave.ts<br/>会话控制"]
    View --> Rpcs["engineProcess.ts<br/>RPC 封装"]
    SaveCtrl --> Rpcs
    Rpcs --> Protocol["协议类型<br/>protocol/types.ts"]
    Protocol --> Generated["协议生成类型<br/>protocol/generated"]
```

**图表来源**
- [ui/src/views/merge3/Merge3View.tsx:201-609](file://ui/src/views/merge3/Merge3View.tsx#L201-L609)
- [ui/src/views/merge3/mergeSave.ts:201-313](file://ui/src/views/merge3/mergeSave.ts#L201-L313)
- [ui/src/ipc/engineProcess.ts:530-612](file://ui/src/ipc/engineProcess.ts#L530-L612)
- [ui/src/protocol/types.ts:43-85](file://ui/src/protocol/types.ts#L43-L85)

**分节来源**
- [ui/src/views/merge3/Merge3View.tsx:201-609](file://ui/src/views/merge3/Merge3View.tsx#L201-L609)
- [ui/src/ipc/engineProcess.ts:530-612](file://ui/src/ipc/engineProcess.ts#L530-L612)

## 三栏界面与交互详解

### 三个只读源窗格

底部三个 ChunkPane 分别渲染 base、left、right。每个区块以 `data-side` 标识方向，以 `data-chunk-id` 与 `data-origin` 标注行号区间和来源；每块头显示 id、半开 Range、来源说明、可选冲突类别与不重要冲突提示，随后显示三方各自行内容及状态标记。空侧不会渲染崩溃：`paneLines` 对 undefined 返回空数组，`paneLines` 读取为空时显示短横线占位。

base 列默认显示，可通过工具栏复选框切换隐藏；隐藏时使用 `no-base` 变体布局，用于查看左右差异而不受中间公共祖先干扰。

```mermaid
flowchart TD
    Visible["可见过滤后的块列表"] --> Base{"showBase ?"}
    Base -->|是| BasePane["base 只读窗格"]
    Base -->|否| LeftPane["left 只读窗格"]
    BasePane --> LeftPane
    LeftPane --> RightPane["right 只读窗格"]
    RightPane --> ConflictBlock["冲突决策区域"]
```

**图表来源**
- [ui/src/views/merge3/Merge3View.tsx:205-247](file://ui/src/views/merge3/Merge3View.tsx#L205-L247)
- [ui/src/views/merge3/Merge3View.tsx:482-489](file://ui/src/views/merge3/Merge3View.tsx#L482-L489)
- [ui/src/views/merge3/Merge3View.tsx:552-556](file://ui/src/views/merge3/Merge3View.tsx#L552-L556)

### 工具栏交互

工具栏包含标题、能力降级提示、过滤下拉、base 显隐开关、全部采用 left 按钮与全部采用 right 按钮。其中：

- 过滤器由 `MERGE3_FILTERS` 与 `filterChunks` 共同实现，五项互不重复。
- base 开关只改变展示列，不修改引擎侧数据。
- “全部采用”使用 `decideAll`，对当前 `chunks` 中所有 `unresolved` 块批量提交同一个 action。
- 所有触发决策或保存的按钮都随 `busy || closing` 禁用。

**分节来源**
- [ui/src/views/merge3/Merge3View.tsx:37-87](file://ui/src/views/merge3/Merge3View.tsx#L37-L87)
- [ui/src/views/merge3/Merge3View.tsx:435-481](file://ui/src/views/merge3/Merge3View.tsx#L435-L481)
- [ui/src/views/merge3/Merge3View.tsx:408-428](file://ui/src/views/merge3/Merge3View.tsx#L408-L428)

## 决策按钮、未决冲突与状态标签

### 冲突块决策区

对于 visible 列表中 origin 等于 conflict 的块，视图在冲突区逐条展示：

| 元素 | 来源 |
|---|---|
| 块 id | 协议块 id |
| 冲突类别 | `MergeChunkDto.conflictKind` 翻译 |
| 不重要冲突 | `conflictUnimportant` |
| 当前状态 | `stateLabel` |
| 直接决策 | 五个 MERGE3_TAKE_ACTIONS |
| 手动编辑 | manual 按钮 |

五个直接决策对应 `"left"`、`"right"`、`"base"`、`"leftThenRight"`、`"rightThenLeft"`。manual 不在直接按钮族内，因为需要额外传入 text；它展开后提供只读保护下的 textarea、应用与取消按钮。

### 状态标签优先级

`stateLabel` 的判定顺序为 manual > decided > autoResolved > unresolved。测试覆盖空稳定块无标签、未决、自动采用与已采用，验证了 FR-TMRG-004 的已采用语义与 FR-TMRG-005 的手动输出高亮语义。

### 未决冲突清单

未决冲突来自两块数据：

- `MergeChunkDto.unresolved` 表示单个块是否仍有决策缺口。
- `MergeOutputResult.unresolvedChunks` 表示本次输出时仍未决的 id 升序列表，用于警告提示。

当用户切换到 marker 模式且 `hasConflicts` 为真时，输出区上方会显示未决冲突提示。保存后，若 `MergeSaveResult.hasConflicts` 为真，通知中还应附带未决 id 清单。

**分节来源**
- [ui/src/views/merge3/Merge3View.tsx:109-160](file://ui/src/views/merge3/Merge3View.tsx#L109-L160)
- [ui/src/views/merge3/Merge3View.tsx:520-590](file://ui/src/views/merge3/Merge3View.tsx#L520-L590)
- [ui/src/protocol/generated/MergeChunkDto.ts:1-43](file://ui/src/protocol/generated/MergeChunkDto.ts#L1-L43)
- [ui/src/protocol/generated/MergeOutputResult.ts:1-22](file://ui/src/protocol/generated/MergeOutputResult.ts#L1-L22)

## 输出模式、复制与保存流程

### output 模式

`MergeOutputMode` 取值为 `plain` 或 `marker`。plain 返回已生效决策的合成纯文本；marker 返回带冲突标记的可阅读文本。Marker 模式下还会显示 `MergeMarkerStyle` 下拉，可选 `"merge"` 或 `"diff3"`。

output 在 opened 建立、mode 或 markerStyle 变化、decide 成功后重新获取。`refreshOutput` 把 `{ sessionId, mode, markerStyle }` 发给 `merge3Output`，并用 `setNotice` 捕获异常。

### 复制

`copyOutput` 使用 `navigator.clipboard.writeText`，成功设置“已复制”，失败设置“复制失败”。它容错地以空字符串替代尚未取得的 output 文本。

### 保存流程

保存入口是 `doSaveOutput`，再经 `saveOutput` 调 Shell Prompt。真正落盘走 `saveMergeOutputForTab`，它：

1. 从 tab 或 prompt 取得目标 path。
2. 调用 `saveMergeSession`，内部先等待 pending decision。
3. 通过 shell 弹出覆盖确认对话框；false 表示取消。
4. `runMergeSave` 再次等待 decision，并把 mode、markerStyle、backup 透传至 `saveMerge3`。
5. `saveMerge3` 检查 `capabilities.mergeSave`，方法缺失或不支持时返回 null。
6. 成功时记录 savedVersion、savedRev，并根据 stillDirty 决定通知文案是否仍标“仍不干净”。
7. 失败、取消或不支持时均不能视为成功。

```mermaid
flowchart TD
    Start["点击保存"] --> Path["取得或询问目标路径"]
    Path --> DirtyCheck{"路径有效？"}
    DirtyCheck -->|否| Cancel["置取消通知"]
    DirtyCheck -->|是| WaitPending["等待待提交 decision"]
    WaitPending --> Confirm["显示覆盖确认"]
    Confirm --> UserOk{"用户确认？"}
    UserOk -->|否| Cancelled["cancelled=true"]
    UserOk -->|是| RunSave["runMergeSave + awaitDecisions"]
    RunSave --> SaveCall["saveMerge3"]
    SaveCall --> Supported{"引擎支持 text/merge3/save？"}
    Supported -->|否| Unsupported["unsupported=true"]
    Supported -->|是| SaveDone{"写入成功？"}
    SaveDone -->|是| Update["记录 savedVersion/savedRev/path"]
    SaveDone -->|否| SaveError["error 消息通知"]
    Update --> Notice["根据 stillDirty 给出成功通知"]
    Cancel --> End(["结束"])
    Cancelled --> End
    Unsupported --> End
    SaveError --> End
    Notice --> End
```

**图表来源**
- [ui/src/views/merge3/Merge3View.tsx:408-428](file://ui/src/views/merge3/Merge3View.tsx#L408-L428)
- [ui/src/views/merge3/mergeSave.ts:40-113](file://ui/src/views/merge3/mergeSave.ts#L40-L113)
- [ui/src/views/merge3/mergeSave.ts:201-313](file://ui/src/views/merge3/mergeSave.ts#L201-L313)
- [ui/src/ipc/engineProcess.ts:594-612](file://ui/src/ipc/engineProcess.ts#L594-L612)

**分节来源**
- [ui/src/views/merge3/Merge3View.tsx:370-385](file://ui/src/views/merge3/Merge3View.tsx#L370-L385)
- [ui/src/views/merge3/Merge3View.tsx:560-609](file://ui/src/views/merge3/Merge3View.tsx#L560-L609)
- [ui/src/views/merge3/mergeSave.ts:40-113](file://ui/src/views/merge3/mergeSave.ts#L40-L113)
- [ui/src/views/merge3/mergeSave.ts:201-313](file://ui/src/views/merge3/mergeSave.ts#L201-L313)
- [ui/src/protocol/generated/MergeOutputMode.ts:1-7](file://ui/src/protocol/generated/MergeOutputMode.ts#L1-L7)
- [ui/src/protocol/generated/MergeMarkerStyle.ts:1-6](file://ui/src/protocol/generated/MergeMarkerStyle.ts#L1-L6)

## props、state、事件与渲染管线

### props

`Merge3View` 只接收一个 `tab` prop。它在组件内部通过 TypeScript 约束为 `kind: 'merge3'` 的子类型，期望 `merge3` 字段包含 `base`、`left`、`right`、`sessionId`，并可包含 `outputPath`。Shell store 负责注册窗口、标签及 tab 元数据，而视图不创建会话句柄，完全依赖 `tab.merge3.sessionId`。

### state 与局部缓存

| 名称 | 位置 | 作用 |
|---|---|---|
| `opened` | `Merge3View` | 最后一次 open 应答，含行数与初始 chunk/conflict 计数。 |
| `chunks` | `Merge3View` | 本地聚合的块清单，来自 sections 多次拼接。 |
| `output` | `Merge3View` | 最新一次 merge3Output 结果，含文本、未决与 decided 计数。 |
| `rev` | `Merge3View` | 最后一次 sections 的 rev，用于标题显示与排序感知。 |
| `notice` | `Merge3View` | 全局提示消息；输出刷新失败或复制异常也写入此处。 |
| `busy` | `Merge3View` | 防抖决策与保存期间按钮行为。 |
| `filter` | `Merge3View` | 当前过滤模式。 |
| `showBase` | `Merge3View` | 是否展示中间 base 列。 |
| `error` | `Merge3View` | 首次 load 失败时替换整个视图。 |
| `mode` / `markerStyle` / `backup` | `mergeSave` 会话 | 输出格式与保存偏好。 |
| `editVersion` / `savedVersion` / `rev` / `savedRev` | `mergeSave` 会话 | 决定是否仍存在未保存修改。 |
| `pending` / `saving` | `mergeSave` 会话 | 串行 decide 与串行 save。 |
| `failed` | `mergeSave` 会话 | chunkId 到失败原因，不得被另一个块的成功掩盖。 |

### 事件与副作用

| 触发点 | 效果 |
|---|---|
| sessionId effect | 幂等 open，等待 pending，trackSession，fetchSections，catch 到 error。 |
| opened/refreshOutput effect | 打开后立刻取一次 output。 |
| decideAll / 单块 decide | 立即 dirty，序列化提交，成功后更新 rev/chunks/output。 |
| manualEdit | 本地暂存 text，apply 后走 submitMergeDecisions。 |
| output mode/marker/backup | updateMergeOptions 并在条件满足时递增 editVersion。 |
| copyOutput / refreshOutput | 覆盖 notice，不抛给外部。 |
| saveOutput | Shell prompt → saveMergeOutputForTab → overwrite → save。 |
| Tab close guard | closing 时停止编辑，已在途 decide 仍保护标签不被静默关闭。 |

### 渲染管线

```mermaid
flowchart TD
    Props["tab.merge3"] --> Session["ensureMergeSession"]
    Session --> OpenEffect["useEffect 打开会话"]
    OpenEffect --> Sections["loadSections 分批取块"]
    Sections --> State["setState chunks/rev"]
    State --> Visible["filterChunks(visible)"]
    Visible --> PaneBase["base 窗格"]
    Visible --> PaneLeft["left 窗格"]
    Visible --> PaneRight["right 窗格"]
    Visible --> Conflicts["冲突决策列表"]
    Conflicts --> ManualEditor["manual textarea"]
    State --> Refresh["refreshOutput"]
    Refresh --> Output["output 文本 + 警告"]
```

**图表来源**
- [ui/src/views/merge3/Merge3View.tsx:201-430](file://ui/src/views/merge3/Merge3View.tsx#L201-L430)
- [ui/src/views/merge3/Merge3View.tsx:482-609](file://ui/src/views/merge3/Merge3View.tsx#L482-L609)

**分节来源**
- [ui/src/views/merge3/Merge3View.tsx:201-481](file://ui/src/views/merge3/Merge3View.tsx#L201-L481)
- [ui/src/views/merge3/Merge3View.tsx:560-609](file://ui/src/views/merge3/Merge3View.tsx#L560-L609)
- [ui/src/views/merge3/mergeSave.ts:64-113](file://ui/src/views/merge3/mergeSave.ts#L64-L113)

## 底层 AI 调用序列

完整的生命周期不是单次调用，而是多个 RPC 组成的有序对话。

### 阶段一：merge/open

`Merge3View` 在 `sessionId` effect 中调用 `openMergeSession(params, merge3OpenIdempotent)`，其中 `params` 包含 `sessionId`、`base`、`left`、`right`。该方法最终落在 `engineProcess.merge3Open`，通过 RpcClient 发送 `text/merge3/open`。

`MergeOpenParams` 的必填项为 `sessionId`、`base`、`left`、`right`，`options` 可选；`MergeOpenResult` 只返回 session 句柄、各侧行数、chunk 总数、conflictCount 与 rev，不含详细块清单。

### 阶段二：merge/sections

`loadSections` 使用固定 `SECTION_PAGE = 200` 循环分页，直到 hasMore 为假或取出空块。每次响应携带新 rev，`lastRev` 被写回视图 `rev`。防御上限设为 1000，防止服务端 `hasMore` 永不终止造成死循环。

`MergeSectionsResult` 的 chunks 数组是三方行区间、行内容与决策状态的完整载体，因此 UI 可在没有后端 diff 的情况下直接渲染只读 pane。

### 阶段三：merge/decide

`applyDecisions` 先把 Tab 标记为脏，再调用 `submitMergeDecisions(sessionId, decisions, merge3Decide)`。`submitMergeDecisions` 递增 editVersion，串行等待上一 pending，校验 released，调用 `text/merge3/decide`，成功后更新 rev 并清除对应失败记录，失败时把所有 chunkId 加入 failed map 并抛出。

`MergeDecideParams` 的 key 是 `sessionid` 与 `decisions`；`MergeDecideResult` 的 `rev` 仅在决策内容变化时递增，`unresolvedChunks` 提供下次输出或保存前必须处理的集合。

### 阶段四：merge/output

`refreshOutput` 调用 `merge3Output`，参数为 sessionId、mode 与 markerStyle。返回值包含合成文本、冲突数、未决冲突列表、hasConflicts 与 decidedCount。视图用其更新 preview、过滤 warning 和 stats bar。

### 阶段五：merge/save

当用户点击保存后，`saveMergeOutputForTab` 调用 `saveMergeSession`，最终经由 `runMergeSave` 把 `{ sessionId, path, mode, markerStyle, backup }` 发给 `saveMerge3`。若引擎没有 `capabilities.mergeSave`，或者 `text/merge3/save` 未声明，则返回 null。其余失败应抛出异常，并由 `runMergeSave` 包装成 `error`。

### 阶段六：session/close

视图自身并不主动完成 merge session close；会话生命周期与 Shell 标签、trackedSessions、reconnect/resync 机制协同。`mergeSave` 的 `deleteMergeSession` 只释放 Map 引用；`released` 标志会让后续 decide 与 save 快速失败，避免在标签关闭过程中产生新的输出修改。

```mermaid
sequenceDiagram
    participant View as "Merge3View"
    participant Save as "mergeSave 会话"
    participant IPC as "engineProcess"
    participant Engine as "引擎 text/merge3"

    View->>Save: "openMergeSession(打开参数)"
    Save->>IPC: "merge3Open(text/merge3/open)"
    IPC-->>Save: "MergeOpenResult"
    Save->>IPC: "merge3Sections(text/merge3/sections)"
    IPC-->>Save: "MergeSectionsResult"
    Save->>View: "setChunks/setRev"

    View->>Save: "submitMergeDecisions(decisions)"
    Save->>IPC: "merge3Decide(text/merge3/decide)"
    IPC-->>Save: "MergeDecideResult"
    Save->>View: "更新 rev/chunks"
    View->>IPC: "merge3Output(text/merge3/output)"
    IPC-->>View: "MergeOutputResult"

    View->>Save: "saveMergeOutputForTab(path)"
    Save->>Save: "awaitDecisions()"
    Save->>IPC: "saveMerge3(text/merge3/save)"
    IPC-->>Save: "MergeSaveResult 或 null"
    Save-->>View: "更新输出路径、notice 与 dirty"
```

**图表来源**
- [ui/src/views/merge3/Merge3View.tsx:303-408](file://ui/src/views/merge3/Merge3View.tsx#L303-L408)
- [ui/src/views/merge3/mergeSave.ts:64-186](file://ui/src/views/merge3/mergeSave.ts#L64-L186)
- [ui/src/views/merge3/mergeSave.ts:201-313](file://ui/src/views/merge3/mergeSave.ts#L201-L313)
- [ui/src/ipc/engineProcess.ts:573-612](file://ui/src/ipc/engineProcess.ts#L573-L612)
- [ui/src/protocol/generated/MergeOpenParams.ts:1-11](file://ui/src/protocol/generated/MergeOpenParams.ts#L1-L11)
- [ui/src/protocol/generated/MergeSaveParams.ts:1-21](file://ui/src/protocol/generated/MergeSaveParams.ts#L1-L21)

**分节来源**
- [ui/src/views/merge3/Merge3View.tsx:303-408](file://ui/src/views/merge3/Merge3View.tsx#L303-L408)
- [ui/src/views/merge3/mergeSave.ts:64-313](file://ui/src/views/merge3/mergeSave.ts#L64-L313)
- [ui/src/ipc/engineProcess.ts:573-612](file://ui/src/ipc/engineProcess.ts#L573-L612)

## 加载状态、错误与取消场景

| 场景 | 前端表现 | 代码依据 |
|---|---|---|
| 首次 open 失败 | 渲染 `aic-m3-error` 容器，显示加载失败与异常消息 | `Merge3View` 顶层 error branch |
| sections 有协议缺陷 | `loadSections` 最多循环 1000 次并 stop on empty or hasMore false | `loadSections` 守卫循环 |
| output 刷新失败 | `refreshOutput` catch 后写入 `notice` | `useEffect` 刷新分支 |
| decide 失败 | setNotice，保留 chunkId 到 session.failed，允许关闭保存拦截 | `applyDecisions` 与 `submitMergeDecisions` |
| 用户在覆盖确认中取消 | `runMergeSave` 返回 cancelled，不下发 save，也不报错 | `runMergeSave` |
| 引擎无 mergeSave 能力 | `saveMerge3` 返回 null | `engineProcess.saveMerge3` |
| 方法未找到 | `isMethodNotFound(err)` → null | `saveMerge3` |
| 磁盘写失败 | 抛异常 → `runMergeSave` 的 error | `saveMergeSave` catch |
| Tab 正在关闭 | `canEdit()` 阻止一切 new decision、output 模式、保存、manual 输入 | 多处 canEdit 与 disabled 判断 |
| StrictMode 或切回标签 | `openMergeSession` 复用 opening Promise，避免重复 open 的 411 | `openMergeSession` |
| 已有 in-flight decide | `markContentDirty(tab.id, { left: true })` 提前建立关闭守卫 | `applyDecisions` |
| 保存期间又发生决策 | `saveMergeSession` 的 save call 内再 awaitDecisions，避免写入旧输出 | `saveMergeSession` |

此外，DOM 测试覆盖了三种典型交互时序：关闭过程中不再产生新编辑；未修改的输出无需 content guard；开始 take 或 manual 后关闭立即弹出 content guard；实际 save 走 Shell prompt 和覆盖确认，成功后清空 dirty 并记录 outputPath。

**分节来源**
- [ui/src/views/merge3/Merge3View.tsx:249-269](file://ui/src/views/merge3/Merge3View.tsx#L249-L269)
- [ui/src/views/merge3/Merge3View.tsx:303-408](file://ui/src/views/merge3/Merge3View.tsx#L303-L408)
- [ui/src/views/merge3/mergeSave.ts:64-113](file://ui/src/views/merge3/mergeSave.ts#L64-L113)
- [ui/src/views/merge3/mergeSave.ts:201-313](file://ui/src/views/merge3/mergeSave.ts#L201-L313)
- [ui/src/views/merge3/Merge3View.dom.test.tsx:1-200](file://ui/src/views/merge3/Merge3View.dom.test.tsx#L1-L200)

## 最小使用示例

假设 shell 已经构造出一个 merge3 标签，最小使用只需把它挂载进 React 树：

1. 准备 `tab` 对象，其 `id` 由 shell 管理，`kind` 为 `'merge3'`，`title` 作为标签标题，`merge3.base/left/right/sessionId` 来自打开会话的结果。
2. 将 `<Merge3View tab={tab} />` 渲染到页面。
3. 组件会在 effect 中调用 `openMergeSession`，随后拉取全部 sections，并初始化一次 output。
4. 用户即可进行过滤、切换 base、批量 or 单块决策、修改 output 模式与 backup，最后保存到目标路径。
5. 关闭标签时，若有 in-flight decide 或未保存 output，shell closeGuard 将要求确认。

如果需要在更复杂场景下控制行为，例如自行覆盖会话 open、decide 或 save 行为，应当保持现有接口形态，因为 DOM 测试与集成测试直接断言它们的存在与调用方式。

**本节为使用指引，未直接引用具体源码片段。**

## 依赖关系分析

```mermaid
graph TB
    MV["Merge3View.tsx"] --> MS["mergeSave.ts"]
    MV --> EP["engineProcess.ts"]
    MS --> EP
    EP --> PT["protocol/types.ts"]
    PT --> G1["generated/MergeOpen*.ts"]
    PT --> G2["generated/MergeSections*.ts"]
    PT --> G3["generated/MergeChunkDto.ts"]
    PT --> G4["generated/MergeDecide*.ts"]
    PT --> G5["generated/MergeDecisionDto.ts"]
    PT --> G6["generated/MergeOutput*.ts"]
    PT --> G7["generated/MergeSave*.ts"]
    PT --> G8["generated/MergeMarkerStyle.ts"]
    PT --> G9["generated/MergeOutputMode.ts"]
    PT --> G10["generated/MergeDecisionKind.ts"]
    PT --> G11["generated/MergeChunkOrigin.ts"]
```

**图表来源**
- [ui/src/views/merge3/Merge3View.tsx:1-24](file://ui/src/views/merge3/Merge3View.tsx#L1-L24)
- [ui/src/views/merge3/mergeSave.ts:1-22](file://ui/src/views/merge3/mergeSave.ts#L1-L22)
- [ui/src/ipc/engineProcess.ts:573-612](file://ui/src/ipc/engineProcess.ts#L573-L612)
- [ui/src/protocol/types.ts:43-85](file://ui/src/protocol/types.ts#L43-L85)

**分节来源**
- [ui/src/views/merge3/Merge3View.tsx:1-24](file://ui/src/views/merge3/Merge3View.tsx#L1-L24)
- [ui/src/views/merge3/mergeSave.ts:1-22](file://ui/src/views/merge3/mergeSave.ts#L1-L22)
- [ui/src/protocol/types.ts:1-20](file://ui/src/protocol/types.ts#L1-L20)

## 性能与正确性要点

| 关注点 | 设计 |
|---|---|
| 大文件块传输 | 使用 sections 分页而非一次性返回全表；`SECTION_PAGE = 200`，最大循环防护 1000 次。 |
| 重复会话 open | `openMergeSession` 缓存 opening Promise，避免 StrictMode 或标签切回导致 411。 |
| 决策幂等 | `text/merge3/decide` 载荷重复时 rev 不变，UI 靠 local rev + failed map 追踪。 |
| 决策与保存一致性 | `saveMergeSession` 在确认前后两次 await decision，保证落盘快照一致。 |
| 失败不可掩盖 | `submitMergeDecisions` 逐个写入 failed，只有同一批 resolve 时才会删除对应键。 |
| 输出预览成本 | output 文本由引擎合成，不经过本地 diff，但复制和大值渲染仍应保持异步与容错。 |
| stale 会话 | `canEdit` 依赖 shell 中最新的 tab.closing；released 会话的 decide 与 save 会快速失败。 |
| 类型权威 | `protocol/types.ts` re-export `protocol/generated`，禁止手工维护协议形状。 |
| 可测性 | 工具函数如 `chunkCls`、`filterChunks`、`rangeText`、`formatMergeStats` 可直接单测。 |

**分节来源**
- [ui/src/views/merge3/Merge3View.tsx:249-408](file://ui/src/views/merge3/Merge3View.tsx#L249-L408)
- [ui/src/views/merge3/mergeSave.ts:64-186](file://ui/src/views/merge3/mergeSave.ts#L64-L186)
- [ui/src/views/merge3/merge3View.test.ts:1-134](file://ui/src/views/merge3/merge3View.test.ts#L1-L134)

## 故障排查指南

### 保存按钮点了没反应

首先确认两个条件：Tab 不在关闭中，`busy` 不为真。然后检查 Shell 是否有 prompt；`saveOutput` 会阻塞式调用 prompt，若用户传回空字符串会被拒绝。若 `requestedPath` 无效，`saveMergeOutputForTab` 会再次弹窗。

### 保存成功但 still dirty

这是有意设计：`stillDirty` 取自 save 之后的 `isMergeSessionDirty`，可能因用户继续决策或切换 output 模式而为真。此时不应重置 closed guard。

### unsupported vs cancel vs error

- `cancelled` 为真表示用户取消了覆盖确认，不应报失败。
- `unsupported` 为真表示引擎不支持 `capabilities.mergeSave` 或 method not found，调用方必须提示未保存。
- `error` 非空表示 save 阶段抛出，通常为磁盘错误或引擎异常。

### 未决冲突一直存在

检查 `MergeDecideResult.unresolvedChunks` 是否为空，并确认 `MergeChunkDto.decided` 是否变为真。若服务端 decide 返回未清空的 unresolved ids，视图会在 output 区持续显示警告；`formatMergeStats` 使用 `output.unresolvedChunks.length` 反映这一事实。

### 视图打开后出现“加载中”

可能是 sections 仍在分页拉取，或者 `loadSections` 收到空块；后者也会结束循环。如果 `error` 为 null，应先检查 network 或 mockEngine 返回的 total/hasMore 是否符合协议。

**分节来源**
- [ui/src/views/merge3/Merge3View.tsx:249-408](file://ui/src/views/merge3/Merge3View.tsx#L249-L408)
- [ui/src/views/merge3/mergeSave.ts:40-113](file://ui/src/views/merge3/mergeSave.ts#L40-L113)
- [ui/src/views/merge3/mergeSave.test.ts:1-169](file://ui/src/views/merge3/mergeSave.test.ts#L1-L169)
- [ui/src/views/merge3/merge3View.test.ts:90-134](file://ui/src/views/merge3/merge3View.test.ts#L90-L134)

## 总结

`Merge3View` 实现了 P7 三向文本合并的完整用户工作流，但没有实现具体合并逻辑。它以协议驱动的 `MergeChunkDto` 为核心数据结构，把 base/left/right 三路行区间转换为可读的三个只读窗格，把冲突转化为可批量提交的决策队列，再把 output 的 plain 或 marker 形式交给用户复制或直接落盘。

`mergeSave.ts` 弥补了 React 组件容易被重挂载破坏的状态问题，用会话级 Map、editVersion、rev、pending 与 failed 把“决策 — 输出 — 保存”串成强一致性序列。`saveMerge3` 的 `null` 降级策略使 UI 能在缺少能力的引擎上明确提示未保存，而不是误认为文件已落盘。

开发和维护时应坚持以下原则：不要绕过 `openMergeSession`、`submitMergeDecisions` 与 `saveMergeOutputForTab`；不要在视图里直接使用 raw RpcClient；所有协议形状必须来自 `protocol/generated`；新增任何分支都应补充 `merge3View.test.ts` 或 `mergeSave.test.ts` 中的等价约束。

**本节为总结，未直接分析具体源码行。**