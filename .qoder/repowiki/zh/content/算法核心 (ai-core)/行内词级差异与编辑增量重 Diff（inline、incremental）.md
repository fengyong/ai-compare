# 行内词级差异与编辑增量重 Diff（inline、incremental）

<cite>
**本文档引用的文件**
- [engine/ai-core/src/inline.rs](file://engine/ai-core/src/inline.rs)
- [engine/ai-core/src/incremental.rs](file://engine/ai-core/src/incremental.rs)
- [engine/ai-core/src/options.rs](file://engine/ai-core/src/options.rs)
- [engine/ai-core/src/lib.rs](file://engine/ai-core/src/lib.rs)
- [engine/ai-engine/src/handlers.rs](file://engine/ai-engine/src/handlers.rs)
- [engine/ai-protocol/src/types.rs](file://engine/ai-protocol/src/types.rs)
- [ui/src/ipc/engineProcess.ts](file://ui/src/ipc/engineProcess.ts)
- [ui/src/views/text-compare/editSync.ts](file://ui/src/views/text-compare/editSync.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [组件详细分析](#组件详细分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 引言

本文档聚焦 engine/ai-core 中的两条关键机制：**行内词级差异**与**编辑增量重 diff**。前者负责在 Change section 内部对左右行做“词 → Myers 对齐 → 字符区间”的精粒度高亮；后者负责在一次用户编辑之后只重算受影响窗口，从而以接近 `O(受影响的行 × 行平均长度)` 的成本刷新全量 sections。两者共同支撑编辑器侧“编辑即重 diff + 懒计算行内高亮”的流畅体验。

本文覆盖：

- inline.rs：`InlineSpan` / `InlineLineDiff` / `TextInlineDiffParams/Result` 的结构与语义映射。
- incremental.rs：`DiffEngine` 的 `apply_edit` 窗口判定、失效合并与事件流构造。
- 变更感知范围判定与失效区间合并策略。
- 与 UI 层 `editSync` / `editPatch` 的调用链路。
- 性能要求与常见瓶颈。
- 从初始 diff 到首次编辑后增量更新的 Rust 调用示例，以及回退到全量 diff 的时机。

## 项目结构

本次涉及的源码位于如下模块中：

- **ai-core（算法内核）**：`inline.rs`（行内差异）、`incremental.rs`（编辑增量重 diff）、`options.rs`（行内选项与对齐配置）、`lib.rs`（对外导出）。
- **ai-engine（服务端处理器）**：`handlers.rs` 中的 `text_inline_diff` 与 edit RPC handler。
- **ai-protocol（协议 DTO）**：`types.rs` 中的 `TextInlineDiffParams`、`TextInlineDiffResult`、`TextEditOp`。
- **UI 前端**：`engineProcess.ts` 的 `requestInlineDiff`、`editSync.ts` 的编辑队列与落盘回退逻辑。

```mermaid
graph TB
    subgraph "UI 层"
        InlineClient["requestInlineDiff()"]
        EditQueue["editSync: flushEdits / drainEditsInLock"]
        Patch["editPatch.fullSideReplayOp"]
    end

    subgraph "AI 引擎 (Rust)"
        Handlers["handlers.rs<br/>text/inlineDiff / text/edit"]
        CoreInline["ai-core:inline.rs<br/>inline_diff_section"]
        CoreInc["ai-core:incremental.rs<br/>DiffEngine::apply_edit"]
    end

    subgraph "协议与数据"
        Proto["ai-protocol:type.rs<br/>TextInlineDiff* / TextEditOp"]
        Options["options.rs<br/>InlineOptions / ManualAlignOptions"]
    end

    InlineClient --> Handlers
    EditQueue --> Handlers
    Handlers --> Proto
    Handlers --> CoreInline
    Handlers --> CoreInc
    CoreInline --> Options
    CoreInc --> Options
```

**图表来源**
- [ui/src/ipc/engineProcess.ts:789-806](file://ui/src/ipc/engineProcess.ts#L789-L806)
- [ui/src/views/text-compare/editSync.ts:54-137](file://ui/src/views/text-comample/editSync.ts#L54-L137)
- [engine/ai-engine/src/handlers.rs:1668-1715](file://engine/ai-engine/src/handlers.rs#L1668-L1715)
- [engine/ai-core/src/inline.rs:302-330](file://engine/ai-core/src/inline.rs#L302-L330)
- [engine/ai-core/src/incremental.rs:45-60](file://engine/ai-core/src/incremental.rs#L45-L60)
- [engine/ai-protocol/src/types.rs:1159-1206](file://engine/ai-protocol/src/types.rs#L1159-L1206)

**小节来源**
- [engine/ai-core/src/inline.rs:1-30](file://engine/ai-core/src/inline.rs#L1-L30)
- [engine/ai-core/src/incremental.rs:1-25](file://engine/ai-core/src/incremental.rs#L1-L25)
- [engine/ai-engine/src/handlers.rs:1668-1715](file://engine/ai-engine/src/handlers.rs#L1668-L1715)

## 核心组件

### inline.rs：行内词级差异

`inline.rs` 实现的是「Change section 内部的行内高亮」。其处理流程为：

1. 对单行输入按 `InlineLevel`（Word / Char）分词为 token，Word 模式下空白串、字母数字下划线单词、独立标点三者交替成 token。
2. 将两侧 token 序列交给 Myers 序列 diff（`myers::diff_seq_deadline`），返回 `RawOp`（Equal / Delete / Insert）。
3. 用 `spans_from_ops` 把 op 流映射成 `InlineSpan` 向量，再根据 `char_span(token, i, n)` 还原为 Unicode scalar 索引上的半开区间 `[start, end)`。
4. 若启用 `SemanticCleanup::Dmp`，则进一步合并被极短等值段分隔的两个编辑区间。
5. 超长行或超时直接返回 `truncated = true`（空 spans），由上层按整行差异渲染。

关键数据结构：

| 名称 | 说明 |
| --- | --- |
| `CharSpan` | `{ start, end }` 半开区间，单位为 Unicode scalar 索引 |
| `InlineSpanKind` | `Equal` / `Replace` / `Insert` / `Delete` |
| `InlineSpan` | `{ left: Option<CharSpan>, right: Option<CharSpan>, kind }`，两侧区间成对出现 |
| `InlineLineResult` | `{ spans: Vec<InlineSpan>, truncated: bool }`，单行结果 |
| `InlineLineDiff` | `{ left_line, right_line, result }`，Change section 内的逐行位置配对结果 |
| `InlineOptions` | `{ level, max_line_chars, timeout_ms, semantic_cleanup }` |
| `InlineState` | `Full` / `Partial` / `NotComputed`，标记 section 行内是否可完全展示 |

公共接口：`inline_diff_line`（单行）、`inline_diff_section`（针对 Change section 逐行位置配对）、`mark_inline`（写回 section 的 inline state）。

```mermaid
flowchart TD
    Start(["inline_diff_section(entry)"]) --> KindCheck{"section.kind == Change ?"}
    KindCheck -->|否| Empty["返回空 Vec"]
    KindCheck -->|是| Pairing["按 min(l.len(), r.len()) 配对行号"]
    Pairing --> Each["对每一对 (li, ri) 调用 inline_diff_line"]
    Each --> CheckTrunc{"result.truncated || !result.spans.is_empty() ?"}
    CheckTrunc -->|是| Push["收集 InlineLineDiff"]
    CheckTrunc -->|否| Skip["跳过该行（同文本零差异）"]
    Push --> Next{"还有下一行？"}
    Skip --> Next
    Next -->|是| Each
    Next -->|否| Return(["返回 Vec&lt;InlineLineDiff&gt;"])
```

**图表来源**
- [engine/ai-core/src/inline.rs:302-330](file://engine/ai-core/src/inline.rs#L302-L330)

**小节来源**
- [engine/ai-core/src/inline.rs:302-330](file://engine/ai-core/src/inline.rs#L302-L330)
- [engine/ai-core/src/inline.rs:1-30](file://engine/ai-core/src/inline.rs#L1-L30)

### incremental.rs：编辑增量重 diff

`incremental.rs` 的核心是 `DiffEngine`，它持有 `left` / `right` 两侧 `LineTable` 和当前 `sections` 列表。新增 `apply_edit(edit)` 方法承担编辑后的一次局部重 diff：

1. 校验编辑区间越界，并把 `new_text` 按既有分割规则解析为 `Vec<LineEntry>`，计算行数变化 `delta`。
2. 计算“窗口边界”——最近的 Equal section 边界作为对齐锚点（`window_bounds`），得到编辑前坐标 `(ws, we)`。
3. 找出窗口覆盖的 section 下标范围（`window_section_range`），并据此计算待替换 span。
4. 根据编辑侧平移/丢弃手动对齐锚点与隔离/忽略区间（`adjust_manual`）。
5. 先把编辑应用到对应侧 `LineTable`，再调用 `pipeline::run_range(&left, &right, &cfg, lr, rr, manual)` 重新计算窗口区间的 sections。
6. 用 `splice_window` 把窗口结果拼回全量列表（并对前后相邻的同类连续 section 做吸收合并），最终 `renumber` 全局 id 并生成事件流。

返回值类型：`SectionEvent` —— `Replace { span, with }`、`Append`、`Done(summary)`，外加 `ImportanceUpdate`。

```mermaid
flowchart TD
    Entry(["apply_edit(edit)"]) --> Validate["校验 start/end 越界 / new_text 解析"]
    Validate --> Delta["计算 delta = 新行数 - 旧行数"]
    Delta --> Bounds["window_bounds 找 Equal 边界 ws/we"]
    Bounds --> SecRange["window_section_range 确定 replace 区间"]
    SecRange --> Adjust["adjust_manual 调整锚点/隔离/忽略"]
    Adjust --> TablePut["LineTable::replace_lines_entries 更新行表"]
    TablePut --> WindowCalc["pipeline::run_range 窗口重算"]
    WindowCalc --> Splice["splice_window 拼回 + 相邻吸收合并"]
    Splice --> Renumber["renumber 全量 ID"]
    Renumber --> Events{"span 是否为 None ?"}
    Events -->|是| AppendEvt["Append 尾部追加事件"]
    Events -->|否| ReplaceEvt["Replace { span, with } + Done"]
```

**图表来源**
- [engine/ai-core/src/incremental.rs:73-155](file://engine/ai-core/src/incremental.rs#L73-L155)
- [engine/ai-core/src/incremental.rs:201-260](file://engine/ai-core/src/incremental.rs#L201-L260)
- [engine/ai-core/src/incremental.rs:262-320](file://engine/ai-core/src/incremental.rs#L262-L320)

**小节来源**
- [engine/ai-core/src/incremental.rs:45-155](file://engine/ai-core/src/incremental.rs#L45-L155)
- [engine/ai-core/src/incremental.rs:262-320](file://engine/ai-core/src/incremental.rs#L262-L320)

## 架构总览

从一次编辑开始，到 ui 渲染出新高亮，整体时序如下：

```mermaid
sequenceDiagram
    participant User as "用户"
    participant EditQueue as "editSync.ts 编辑队列"
    participant Handler as "handlers.rs<br/>text/edit"
    participant Engine as "DiffEngine.apply_edit"
    participant Pipeline as "pipeline::run_range"
    participant Section as "Sections 全量列表"
    participant UI as "ui 视图 adopt(res)"

    User->>EditQueue: 键入 / 删除 / 粘贴
    EditQueue->>EditQueue: queueEditSyncOp 入队 + version++
    EditQueue->>Handler: edit(edits[]) 批量发送
    Handler->>Engine: apply_edit(edit)
    Engine->>Pipeline: run_range(ws..we, lr, rr, manual)
    Pipeline-->>Engine: window_secs
    Engine->>Section: splice_window + merge_two + renumber
    Engine-->>Handler: Vec<SectionEvent>
    Handler-->>EditQueue: TextEditResult{leftLineCount, rightLineCount}
    EditQueue->>UI: adopt(res) 驱动渲染
    Note over UI: 若 edit 不可用，editSync 回落至客户端词级 LCS
```

**图表来源**
- [ui/src/views/text-compare/editSync.ts:54-137](file://ui/src/views/text-compare/editSync.ts#L54-L137)
- [engine/ai-engine/src/handlers.rs:1668-1715](file://engine/ai-engine/src/handlers.rs#L1668-L1715)
- [engine/ai-core/src/incremental.rs:73-155](file://engine/ai-core/src/incremental.rs#L73-L155)

## 组件详细分析

### inline.rs 详解

#### 分词与粒度选择

`tokenize(text, level)` 根据 `InlineLevel` 产出 `TokenSpan` 向量：

- `Char`：每个 Unicode scalar 一个 token，长度为 1。
- `Word`：依次识别空白串、`is_word_char`（ASCII 字母数字+下划线）组成的单词，其余单个标点单独成 token。这一口径与前端正则 `/s+|[A-Za-z0-9_]+|./g` 严格一致，避免早期版本“逗号整体圈进差异”的问题。

`byte_range(text, t)` 再从 char index 转成字节切片区间，供子串提取。

#### 行内 diff 主流程

`inline_diff_line(left, right, opts)` 的流程为：

1. 两端字符数判断：都为空时返回空 spans（未降级）；任一侧超过 `max_line_chars` 时返回 `truncated = true`（FR-BIG 策略）。
2. 两侧分词，再把 token 序列按原字符串切片取出形成 `Vec<&str>`，交给 `myers::diff_seq_deadline`。
3. 若 myers 提前降级（超时），同样返回 `truncated = true`；否则用 `spans_from_ops` 产出 `InlineSpan`。
4. 若 `semantic_cleanup == Dmp`，调 `cleanup_semantic` 把被 ≤ `DMP_SEMANTIC_EDIT_COST` 字符等值段分隔的编辑块合并成一个 Replace。

`spans_from_ops` 把 `RawOp` 归并为三类输出：连续 Equal / 独立的 Delete（只有 left）/ 独立的 Insert（只有 right）/ 带 ins > 0 且 d > 0 的 Replace。

#### 与协议字段的对应关系

协议端 DTO 由 `#[derive(ts_rs::TS)]` 从同名 Rust 结构体导出，字段命名经 `serde(rename_all = "camelCase")` 映射到前端：

| Rust 字段 | JSON / TS 字段 | 含义 |
| --- | --- | --- |
| `TextInlineDiffParams.session_id` | `sessionId` | 会话标识 |
| `TextInlineDiffParams.section_id` | `sectionId` | 要计算的 Change section id |
| `TextInlineDiffResult.session_id` | `sessionId` | 应答会话 |
| `TextInlineDiffResult.section_id` | `sectionId` | 对应 section |
| `TextInlineDiffResult.kind` | `kind` | Equal / Change / Insert / Delete |
| `TextInlineDiffResult.state` | `state` | Full / Partial |
| `TextInlineDiffResult.lines[]` | `lines` | 逐行 `InlineLineDiffDto` |
| `InlineLineDiffDto.left_line` | `leftLine` | 左侧行号 |
| `InlineLineDiffDto.right_line` | `rightLine` | 右侧行号 |
| `InlineLineDiffDto.spans` | `spans` | `InlineSpanDto[]` |
| `InlineLineDiffDto.truncated` | `truncated` | 是否超长 / 超时降级 |
| `InlineSpanDto.left` | `left` | 左侧字符区间（可选） |
| `InlineSpanDto.right` | `right` | 右侧字符区间（可选） |
| `InlineSpanDto.kind` | `kind` | equal / replace / insert / delete |

**小节来源**
- [engine/ai-core/src/inline.rs:1-30](file://engine/ai-core/src/inline.rs#L1-L30)
- [engine/ai-core/src/inline.rs:130-175](file://engine/ai-core/src/inline.rs#L130-L175)
- [engine/ai-core/src/inline.rs:201-260](file://engine/ai-core/src/inline.rs#L201-L260)
- [engine/ai-core/src/inline.rs:302-330](file://engine/ai-core/src/inline.rs#L302-L330)
- [engine/ai-protocol/src/types.rs:1159-1206](file://engine/ai-protocol/src/types.rs#L1159-L1206)

### incremental.rs 详解

#### 窗口边界判定（哪些 span 因编辑而失效）

`window_bounds` 扫描全部 `Section`，把所有 `Equal` 段的两侧起止点收集为 `(mine.start, other.start)` 边界对，排序去重后：

- `ws` = 不大于 `a0` 的最大边界（没有则回到 `(0,0)`）
- `we` = 不小于 `a1` 的最小边界（没有则走到文件尾）
- 若 `we.0 <= ws.0`，说明 a0/a1 恰好落在同一个边界点上（纯插入刚好切在边界），需向后取一段以保证窗口非空，使插入位置参与相邻差异区重评估

这保证了“窗口外的对齐关系不变”这一不变式。

#### 失效 section 下标范围

`window_section_range` 按本侧区间与游标扫描，决定哪些 section 进入 `replace` 区间。对无本侧区间的零宽 section（Insert / Delete），额外要求**对侧区间完整落在窗口对侧范围内**；这样当两侧游标并列（如 `(105,105)` vs `(105,107)`）时，越界的 Insert 不会被吞进窗口，保持两侧覆盖连续。

#### 手动选项调整（失效的锚点清理）

`adjust_manual` 会把跨越编辑区间 `[a0,a1)` 的手动对齐锚点、隔离、忽略区间**丢弃**，而对位于其后（`r.start >= a1`）的项按 `delta` 平移；同时丢弃已变为空的锚点。由于这些手工约束基于旧的行号坐标，不参与窗口重 diff 的旧内容无法再保证有效，因此需要丢弃。

#### 失效区间合并策略（splice_window）

`splice_window` 是增量结果与全量结果结构一致的“粘合层”，完成三件事：

1. **平移**：把 `replace` 之后的所有 section 在本侧坐标上整体加 `delta`（对侧不变）。
2. **头部 / 尾部吸收**：若窗口首/尾部 section 与已有相邻 section **同类、重要性一致、两侧区间连续**（`sections_mergeable`），则就地合并（`merge_two`）。例如两段相邻 Change 会合并为一个 Change，使增量结果的分块结构与全量重 diff 完全一致。
3. **splice 替换**：`std::mem::take(window)` 后用 `splice` 原地替换原区间，返回新的 `with` 起点及被替换 span 的首尾 id（None 表示尾部追加）。

注意 `sections_mergeable` 还检查 `prev.kind == next.kind && prev.important == next.important`，并且左右区间必须端点对齐相等。这解释了为什么 `reclassify_importance` 修改 importance 不会自动触发合并——需要由上层触发一次增量或全量重 diff 才能生效。

```mermaid
flowchart TD
    SpliceStart(["splice_window(replace, window, side, delta)"]) --> Empty{"replace 为空？"}
    Empty -->|是| AppendOnly["尾部 Append 追加"]
    Empty -->|否| Shift["replace.end 之后 section 坐标 +delta"]
    Shift --> HeadMerge["头部循环：同类 + 连续 → merge_two"]
    HeadMerge --> TailMerge["尾部循环：同类 + 连续 → merge_two"]
    TailMerge -> Take["mem::take(window)"]
    Take -> Splice["sections.splice 原地替换"]
    Splice -> SpanReturn(["返回 (with_start, Some(old_first..old_last))"])
    AppendOnly --> NoneSpan(["返回 (at, None)"])
```

**图表来源**
- [engine/ai-core/src/incremental.rs:322-375](file://engine/ai-core/src/incremental.rs#L322-L375)
- [engine/ai-core/src/incremental.rs:377-420](file://engine/ai-core/src/incremental.rs#L377-L420)

**小节来源**
- [engine/ai-core/src/incremental.rs:201-260](file://engine/ai-core/src/incremental.rs#L201-L260)
- [engine/ai-core/src/incremental.rs:322-420](file://engine/ai-core/src/incremental.rs#L322-L420)

### 与 UI 层 editSync / editPatch 的协作

#### editSync：编辑队列与增量落盘

`ui/src/views/text-compare/editSync.ts` 定义：

- `EditSyncState.queue`：待落盘编辑数组
- `flushEdits(st, ops, io)`：入队 + 递增 `version`，并用 `queueEditSyncOp` 串行化执行
- `drainEditsInLock(st)`：实际执行循环，最多一次全侧重放
- `io.edit` 回调签名 `(edits: TextEditOp[]) => Promise<TextEditResult | null>`

`drainEditsInLock` 的关键决策：

- 若 `res` 为 `null`（引擎不支持 text/edit 能力），置 `unsupported` 并走 `io.fallback()` 回退。
- 若 `res.leftLineCount` / `res.rightLineCount` 与 UI 当前行数量不一致，认为发生了并发分歧：`resynced` 标志置位，下次循环自动用 `fullSideReplayOp` 重放整侧全文后再重试一次；若已是第二次失败，置 `diverged` 并回退。
- 成功后调用 `adopt(res)` 把新的 sections 推入视图；若状态为 `diverged` 则先 `diverged()` 再 `fallback()`。

#### editPatch：全侧重放补丁

`fullSideReplayOp(side, text)` 用 `start=0` 与 `end` 省略（等价于到文件末尾）的 `TextEditOp` 表达“对该侧全文重放”。这是 editSync 在遭遇行数分歧时的统一恢复路径。

#### inlineDiff 能力位回退

`ui/src/ipc/engineProcess.ts` 的 `requestInlineDiff`：

- 读取 `initialize.capabilities.inlineDiff`；为 false 时直接返回 `null`。
- 调用 `c.request('text/inlineDiff', params, 30_000)`，超时阈值 30 秒；捕获异常（包括 `-32601`、`410` 等）后返回 `null`。
- 调用方（`lib/inlineDiffCore`）在得到 `null` 时回退到客户端词级 LCS 实现。

**小节来源**
- [ui/src/views/text-compare/editSync.ts:1-137](file://ui/src/views/text-compare/editSync.ts#L1-L137)
- [ui/src/ipc/engineProcess.ts:789-806](file://ui/src/ipc/engineProcess.ts#L789-L806)

## 依赖关系分析

```mermaid
classDiagram
    class DiffEngine {
        +left: LineTable
        +right: LineTable
        +cfg: DiffConfig
        +sections: Vec~Section~
        +summary: DiffSummary
        +new(left, right, cfg) Result
        +apply_edit(edit) Result~Vec~SectionEvent~~
        +reclassify_importance(imp) Vec~SectionEvent~
        -window_bounds(side, a0, a1) ((u32,u32),(u32,u32))
        -window_section_range(side, ws, we) Range
        -adjust_manual(side, a0, a1, delta) ManualAlignOptions
        -splice_window(replace, window, side, delta) Result
    }

    class TextEdit {
        +side: DiffSide
        +start: u32
        +end: u32
        +new_text: String
    }

    class InlineOptions {
        +level: InlineLevel
        +max_line_chars: usize
        +timeout_ms: u64
        +semantic_cleanup: SemanticCleanup
    }

    class TextInlineDiffParams {
        +session_id: String
        +section_id: u32
    }

    class TextInlineDiffResult {
        +session_id: String
        +section_id: u32
        +kind: SectionKind
        +state: InlineState
        +lines: Vec~InlineLineDiffDto~
    }

    DiffEngine ..> TextEdit : "消费"
    DiffEngine ..> ManualAlignOptions : "维护"
    DiffEngine ..> Section : "产出"
    DiffEngine --> pipeline : "run_full / run_range"
    TextInlineDiffParams <.. handlers : "解析参数"
    TextInlineDiffResult <.. handlers : "构造应答"
    InlineOptions --> InlineLineResult : "约束行为"
```

**图表来源**
- [engine/ai-core/src/incremental.rs:45-155](file://engine/ai-core/src/incremental.rs#L45-L155)
- [engine/ai-core/src/inline.rs:120-175](file://engine/ai-core/src/inline.rs#L120-L175)
- [engine/ai-protocol/src/types.rs:1159-1206](file://engine/ai-protocol/src/types.rs#L1159-L1206)

**小节来源**
- [engine/ai-core/src/lib.rs:62-62](file://engine/ai-core/src/lib.rs#L62-L62)
- [engine/ai-core/src/incremental.rs:45-70](file://engine/ai-core/src/incremental.rs#L45-L70)

## 性能考量

### 目标成本

编辑增量重 diff 的目标是一次编辑仅重新计算**窗口内**的 sections，而不是整份文档。窗口大小受最近 Equal section 边界限制；大多数键盘编辑的窗口宽度非常小（通常几条到几十条行），因此耗时近似 `O(窗口行数 × 行平均长度)`，而非 `O(全文行数²)`。

### 各阶段复杂度

| 阶段 | 复杂度 | 说明 |
| --- | --- | --- |
| `window_bounds` | O(n_sections) | 线性扫一遍 sections 收集边界 |
| `window_section_range` | O(n_sections) | 扫描定位 replace 区间 |
| `adjust_manual` | O(锚点数 + isolate + ignore) | 遍历手动选项并平移 |
| `LineTable::replace_lines_entries` | O(k) | 就地替换 k 行条目 |
| `pipeline::run_range` | 取决于底层算法 | 只在 `lr..rr` 区间重 diff |
| `splice_window` | O(w + m) | w 为窗口宽度，m 为相邻吸收次数 |
| `renumber` | O(n_sections) | 重新编号全局 id |

### 常见瓶颈

1. **超长行**：`max_line_chars`（默认 1000）之上的行不走行内 diff，返回 `truncated = true`，交由 UI 按整行差异渲染。但窗口 diff 仍按整行文本走算法管线；若 `run_range` 内包含超长行，Myers 代价可能很高。超时由 `myers::diff_seq_deadline` 的 deadline 抢占控制（`timeout_ms`，默认 50 ms）。
2. **大量连续修改**：一次替换覆盖 N 行会使窗口变宽。此时 `run_range` 的输入规模随 N 增长，是最大开销来源。可通过增大 `inline.max_line_chars` 让更长文本进入行内 diff（获得更细粒度高亮），但这也会增加单次计算的开销。
3. **手动锚点数量**：每次 edit 都会完整遍历 `align_anchors`、`isolate`、`ignore`；锚点过多时 `adjust_manual` 会成为次要开销。
4. **Absorb 合并**：`splice_window` 的头部/尾部吸收每次比较前后 section，极端情况下可能产生较多尝试，但整体仍是线性扫描。

### 回退到全量 diff 的时机

在增量链路中有两类“回退”：

- **editSync 层回退**：当 `io.edit` 返回 `null`（引擎无 `text/edit` 能力）时，`st.outcome = 'unsupported'` 并调用 `io.fallback()`；当响应行数与本地不一致且不是首次发生时，置 `diverged` 并调用 `io.fallback()`。回退路径通过 `fullSideReplayOp` 重放两侧全文。
- **算法层降级**：`inline_diff_line` 遇到超长行或超时直接 `truncated = true`，上层按整行渲染而非展开 spans；`myers::diff_seq_deadline` 内部按每 32 轮检查 deadline，超出则直接放弃。

### 建议的配置方向

- 合理设置 `InlineOptions.timeout_ms`：过小会导致高频误降级；过大则在超长行上卡界面。默认 50 ms 是兼顾即时反馈的经验值。
- 对超大二进制日志类文本适当提高 `max_line_chars` 或直接关闭行内 diff，以避免行级 diff 本身成为瓶颈。
- 减少不必要的 `align_anchors`，尤其是跨大范围的全局锚点。

[本节为通用性能指导，不直接分析具体源码文件]

## 故障排查指南

| 现象 | 可能原因 | 排查要点 |
| --- | --- | --- |
| 行内高亮始终为整行红色 | 超长行降级或超时 | 检查 `max_line_chars` 与 `timeout_ms`；对照 `truncated` 字段 |
| inlineDiff 请求返回 `null` | 能力位未置或 RPC 报 -32601/410 | 查看 `getEngineCapabilities().inlineDiff` 与网络错误码 |
| 编辑后 sections 出现“错行” | `apply_edit` 区间越界或 `window_section_range` 判断异常 | 确认 `start`/`end` 是否满足 `start ≤ end`，且不超 `side_len` |
| 编辑后 Importace 标注未刷新 | 未触发 `reclassify_importance` 或合并未重新跑 diff | importance 只在 `reclassify_importance` 或全量重 diff 时改变 |
| 手动锚点“漂移”或消失 | 锚点跨越编辑区间被丢弃 | 检查 `adjust_manual` 对跨越 `[a0,a1)` 的区间处理 |

`apply_edit` 对越界输入的明确报错：

```rust
if edit.start > edit.end || edit.end > side_len {
    return Err(DiffError::InvalidEdit(...));
}
```

`text_inline_diff` 对缺失 section 的报错：

```rust
let core_idx = data.sections.iter().position(|s| s.id == params.section_id)
    .ok_or_else(|| ai_protocol::error_object_with_data(codes::INVALID_PARAMS, ...))?;
```

测试用例中覆盖了两种典型场景：普通 change 的懒计算（state 为 full、包含 delete span）以及超长行降级（state 为 partial、lines[0].truncated 为 true、spans 为空）。

**小节来源**
- [engine/ai-core/src/incremental.rs:73-90](file://engine/ai-core/src/incremental.rs#L73-L90)
- [engine/ai-engine/src/handlers.rs:1668-1715](file://engine/ai-engine/src/handlers.rs#L1668-L1715)
- [engine/ai-engine/src/handlers.rs:4395-4530](file://engine/ai-engine/src/handlers.rs#L4395-L4530)

## 结论

- `inline.rs` 提供基于 token 化的词级/字符级行内差异，把 Myers 的 `RawOp` 精确还原为 Unicode scalar 索引下的 `InlineSpan`，并通过 `truncated` 标记超长/超时降级，再由 `mark_inline` 写回 section 的 `InlineState`。
- `incremental.rs` 的 `DiffEngine::apply_edit` 以 Equal section 边界为锚点，精确锁定“受影响的窗口”，只做 `pipeline::run_range` 局部重 diff，再通过 `splice_window` 平移坐标、吸收合并相邻同构 section 并统一 `renumber`，产出 `Replace` / `Append` / `Done` 事件流，从而在绝大多数编辑场景下达到近常数级的增量开销。
- UI 侧 `editSync.ts` 负责编辑入队、串行化、与引擎的 `text/edit` 协同，并在引擎不支持或出现分行分歧时通过 `fullSideReplayOp` 重放全侧、走 `fallback` 路径；`requestInlineDiff` 通过能力位与 30 秒超时保护，回落到客户端词级 LCS。
- 性能上应重点关注超长行（直接走整行渲染）与大量连续修改（窗口扩大带来的 `run_range` 开销），并通过 `timeout_ms` / `max_line_chars` 两个开关在即时反馈与高亮质量之间取得平衡。