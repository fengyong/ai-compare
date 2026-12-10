# 算法核心 (ai-core)

<cite>
**本文档引用的文件**
- [lib.rs](file://engine/ai-core/src/lib.rs)
- [options.rs](file://engine/ai-core/src/options.rs)
- [lines.rs](file://engine/ai-core/src/lines.rs)
- [histogram.rs](file://engine/ai-core/src/histogram.rs)
- [patience.rs](file://engine/ai-core/src/patience.rs)
- [pipeline.rs](file://engine/ai-core/src/pipeline.rs)
- [progressive.rs](file://engine/ai-core/src/progressive.rs)
- [sections.rs](file://engine/ai-core/src/sections.rs)
- [inline.rs](file://engine/ai-core/src/inline.rs)
- [incremental.rs](file://engine/ai-core/src/incremental.rs)
- [manual.rs](file://engine/ai-core/src/manual.rs)
- [merge.rs](file://engine/ai-core/src/merge.rs)
- [hex.rs](file://engine/ai-core/src/hex.rs)
- [picture.rs](file://engine/ai-core/src/picture.rs)
- [report.rs](file://engine/ai-core/src/report.rs)
- [patch.rs](file://engine/ai-core/src/patch.rs)
- [rules.rs](file://engine/ai-core/src/rules.rs)
- [formats.rs](file://engine/ai-core/src/formats.rs)
- [table.rs](file://engine/ai-core/src/table.rs)
- [Cargo.toml](file://engine/ai-core/Cargo.toml)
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

`ai-core` 是 ai-compare 项目的**纯函数 diff 内核**（crate 名 `ai-core`）。它不感知任何 I/O、协议或业务层，只面向"行表（LineTable）、字节流、语法元数据"做比较与输出建模。文档与代码注释多处引用 `docs/03 §2.2 L2 规则`，明确要求 crate 仅处理行数组/字节流/元数据。

该 crate 的目标可归纳为四条：

1. **行分割**：完整保留 CRLF / LF / CR / 无尾换行等原始信息，保证 `to_text()` 严格还原原文，从而既支持"忽略行尾风格比较"又支持无损落盘。
2. **行级 diff**：提供 Myers O(ND)、Patience（Bram Cohen）、Histogram（imara-diff 0.2.0）以及 Standard 分块渐进四种对齐算法，统一通过 [`LineAlignAlgo`](file://engine/ai-core/src/options.rs) 切换。
3. **行内差异**：词级/字符级 inline diff，含长度上限与超时降级（默认单行 1000 字符、50 ms），可选 DMP 语义清理。
4. **section 化流式输出**：equal/insert/delete/change section 序列 + `SectionEvent` 流（Append → Replace 精化 → Done）。

P1 范围新增重要性规范化双键（FR-TXT-010）、手动对齐/隔离/接近度匹配（FR-TXT-011）、编辑增量重 diff（Replace 事件范围有界），并配套对拍测试矩阵（difflib/git golden）与 PB-05 算法矩阵基准。

**章节来源**
- [lib.rs:1-16](file://engine/ai-core/src/lib.rs#L1-L16)
- [Cargo.toml:1-28](file://engine/ai-core/Cargo.toml#L1-L28)

## 项目结构

`engine/ai-core/src` 按"功能面 + 算法面"组织，顶层 `mod` 由 `lib.rs` 统一声明并通过 `pub use` 导出到 crate 外。

```mermaid
graph TB
    subgraph "对外入口层"
        LIB["lib.rs<br/>diff_text / diff_config / diff_stream"]
    end

    subgraph "装配管线层"
        PIPE["pipeline.rs<br/>run_full / run_range / algo_ops"]
        PROGRESS["progressive.rs<br/>ProgressiveDiffer<br/>粗粒度 Append → 逐块 Replace"]
        SECT["sections.rs<br/>Section / SectionEvent / build_sections"]
    end

    subgraph "对齐算法层"
        MYERS["myers.rs<br/>O(ND) 行级 diff"]
        PAT["patience.rs<br/>唯一行锚点 LIS"]
        HIST["histogram.rs<br/>imara-diff Histogram"]
        INLINE["inline.rs<br/>行内词/字符级 diff"]
    end

    subgraph "配置与模型层"
        OPTS["options.rs<br/>TextDiffOptions / DiffConfig"]
        LINES["lines.rs<br/>LineTable / LineEntry"]
        KEYS["keys.rs<br/>raw_key / importance_key"]
    end

    subgraph "扩展能力层"
        INCR["incremental.rs<br/>DiffEngine 增量重 diff"]
        MANUAL["manual.rs<br/>从不对齐 / 接近度匹配"]
        RULES["rules.rs<br/>CompareRules / RuleSet / RulesOptions"]
        FORMAT["formats.rs<br/>FormatRegistry / GrammarElement"]
    end

    subgraph "视图与报告层"
        HEX["hex.rs<br/>十六进制比较"]
        PIC["picture.rs<br/>图片比较"]
        TABLE["table.rs<br/>表格比较"]
        REPORT["report.rs<br/>HTML/XML/Patch/List/Table/XML/Tree/Stats/Summary"]
        PATCH["patch.rs<br/>补丁解析与应用"]
        MERGE["merge.rs<br/>merge3 三向合并"]
    end

    LIB --> PIPE
    PIPE --> PROGRESS
    PIPE --> SECT
    PIPE --> MYERS
    PIPE --> PAT
    PIPE --> HIST
    PIPE --> INLINE
    PIPE --> OPTIONS
    PIPE --> LINES
    PIPE --> KEYS
    PIPE --> RULES
    PIPE --> FORMAT
    PROGRESS --> MANUAL
    INCR --> PIPE
    REPORT --> HEX
    REPORT --> PIC
    REPORT --> TABLE
    REPORT --> SECT
    PATCH --> SECT
    MERGE --> SECT
```

**图表来源**
- [lib.rs:46-95](file://engine/ai-core/src/lib.rs#L46-L95)
- [pipeline.rs:1-40](file://engine/ai-core/src/pipeline.rs#L1-L40)
- [progressive.rs:1-45](file://engine/ai-core/src/progressive.rs#L1-L45)
- [sections.rs:1-30](file://engine/ai-core/src/sections.rs#L1-L30)

**章节来源**
- [lib.rs:46-95](file://engine/ai-core/src/lib.rs#L46-L95)
- [Cargo.toml:1-28](file://engine/ai-core/Cargo.toml#L1-L28)

## 核心组件

### 对外三大入口（lib.rs）

`lib.rs` 暴露三个文本 diff 入口，三者最终都汇聚到 P1 完整入口：

| 入口 | 参数 | 返回值 | 职责 |
| --- | --- | --- | --- |
| `diff_text` | `left: &LineTable, right: &LineTable, opts: &TextDiffOptions` | `Result<DiffOutput, DiffError>` | P0 兼容一次性接口；内部构造 `DiffConfig { base: opts.clone(), ..Default() }` 后调用 `diff_config`，再取 `output` |
| `diff_config` | `left/right: &LineTable, cfg: &DiffConfig` | `Result<KeyedDiffOutput, DiffError>` | P1 完整入口，委托 `pipeline::run_full`，返回键控输出（含 raw/importance 双键） |
| `diff_stream` | `left/right: &LineTable, opts: &TextDiffOptions, sink: &mut dyn FnMut(SectionEvent)` | `Result<DiffSummary, DiffError>` | 流式输出：对 `KeyedDiffOutput.sections` 逐项 `sink(Append(...))`，最后 `sink(Done(summary))` |

此外 `compare_key` 把 RowKey 借用的规范计算转发给 `LineTable::compare_key`。

**章节来源**
- [lib.rs:106-156](file://engine/ai-core/src/lib.rs#L106-L156)

### TextDiffOptions 与 DiffConfig 配置体系

`options.rs` 定义了整个 diff 的参数空间：

- [`LineAlignAlgo`](file://engine/ai-core/src/options.rs)：`Standard`（分块渐进先粗后细）、`Myers`（一次性 O(ND)）、`Patience`（两侧唯一行锚点递归）、`Histogram`（git 同源 imara-diff）。
- [`WhitespaceMode`](file://engine/ai-core/src/options.rs)：`Significant` / `IgnoreAmount` / `IgnoreAll`，作用于骨架规范化键。
- [`InlineLevel`](file://engine/ai-core/src/options.rs)：`Word`（默认）/ `Char`。
- [`SemanticCleanup`](file://engine/ai-core/src/options.rs)：`None`（默认，区间最小化）/ `Dmp`（被 ≤ `DMP_SEMANTIC_EDIT_COST`=4 字符的等值段分隔的相邻编辑区间合并）。
- [`InlineOptions`](file://engine/ai-core/src/options.rs)：`level`、`max_line_chars`（默认 1000）、`timeout_ms`（默认 50）、`semantic_cleanup`。
- [`ImportanceOptions`](file://engine/ai-core/src/options.java)：空白三类 / 大小写 / 行尾 / 编码是否"不重要"，勾选时折叠进**重要性键**而不改变行对齐骨架。
- [`ManualAlignOptions`](file://engine/ai-core/src/options.rs)：`align_anchors`、`isolate`、`never_align_important`、`skew_tolerance`（默认 `DEFAULT_SKEW_TOLERANCE`=2500）、`proximity_match`、`ignore`；提供 `effective_skew()` 与 `validate(left_len, right_len)` 做单调递增、不重叠、越界校验。
- [`DiffConfig`](file://engine/ai-core/src/options.rs)：P1 完整配置 = `base: TextDiffOptions` + `importance: ImportanceOptions` + `manual: ManualAlignOptions`。
- [`TextDiffOptions`](file://engine/ai-core/src/options.rs)：P0 骨架选项集（`algo`、`whitespace`、`ignore_case`、`ignore_eol_style`、`inline`、`rules`），字段集冻结，P1 新配置一律进入 `DiffConfig`。

**章节来源**
- [options.rs:15-30](file://engine/ai-core/src/options.rs#L15-L30)
- [options.rs:63-108](file://engine/ai-core/src/options.rs#L63-L108)
- [options.rs:126-173](file://engine/ai-core/src/options.rs#L126-L173)
- [options.rs:222-269](file://engine/ai-core/src/options.rs#L222-L269)

### 行表（lines.rs）

[`LineTable`](file://engine/ai-core/src/lines.rs) 是一次文本载入的行数组视图（P0 内存态），每行 `LineEntry` 包含 `text`（不含行尾字符）与 `ending: LineEnding`（Lf / CrLf / Cr / None）。关键方法：

- `from_text(text)`：一次扫描识别 `\n` 与 `\r`（含 `\r\n`），末尾残片记为 `None`。
- `ends_with_eol()` / `set_ends_with_eol(has_eol)`：末行是否带行尾符；补行尾时风格取表中最常见者（并列取先出现），全表无行尾符则用 LF。
- `dominant_eol()`：统计 Lf / CrLf / Cr 出现次数，取最多者。
- `to_text()`：严格按 `text + ending.as_str()` 拼接还原原文。
- `replace_lines(start, end, new_text)` / `replace_lines_entries(start, end, entries)`：编辑增量重 diff 的行表落盘，含行尾修正逻辑（非空新内容前旧行缺行尾符时补主导行尾；新内容末行后仍有旧行且缺行尾符时继承被替换首行行尾风格；文件末行本身不补尾换行）。
- `line(i)` / `len()` / `is_empty()` / `lines_range(start, end)` / `iter()`。

**章节来源**
- [lines.rs:12-33](file://engine/ai-core/src/lines.rs#L12-L33)
- [lines.rs:40-140](file://engine/ai-core/src/lines.rs#L40-L140)
- [lines.rs:142-237](file://engine/ai-core/src/lines.rs#L142-L237)

## 架构总览

整体数据流是"**键比较 → 编辑脚本 → section 装配 → 重要性重判 → 输出渲染**"的流水线，Standard 算法在此之上叠加"先粗后细"的双阶段流式交付。

```mermaid
flowchart TD
    Start(["输入 left/right: LineTable"]) --> Keys["keys_for_range()<br/>生成骨架键与隔离哨兵"]
    Keys --> Anchors["window_anchors()<br/>手动锚点窗口过滤"]
    Anchors --> AlgoOps["algo_ops()<br/>按 LineAlignAlgo 选算法"]
    AlgoOps --> My["myers::diff_seq"]
    AlgoOps --> Pa["patience::diff_seq"]
    AlgoOps --> Hi["histogram::diff_keys"]
    AlgoOps --> Std["blocked_standard_ops<br/>唯一行锚点 LIS"]
    My --> Sections["build_section_vec<br/>Equal/Delete/Insert → Change"]
    Pa --> Sections
    Hi --> Sections
    Std --> Sections
    Sections --> Classify["keys::classify_sections<br/>重要性重判"]
    Classify => Never["apply_never_align<br/>从不对齐拆分"]
    Never => MergeEq["merge_adjacent_equal<br/>相邻 Equal 合并"]
    MergeEq => Renumber["renumber<br/>重新编号"]
    Renumber => Output["DiffOutput<br/>sections + summary"]
    StandardFlow["Standard 路径"] --> Progressive["ProgressiveDiffer<br/>coarse_events() 先粗"]
    Progressive --> Poll["poll() 逐块 Replace 精化"]
    Poll --> Done["Done(summary)"]
```

**图表来源**
- [pipeline.rs:29-45](file://engine/ai-core/src/pipeline.rs#L29-L45)
- [pipeline.rs:248-300](file://engine/ai-core/src/pipeline.rs#L248-L300)
- [progressive.rs:1-45](file://engine/ai-core/src/progressive.rs#L1-L45)
- [sections.rs:129-145](file://engine/ai-core/src/sections.rs#L129-L145)

## 详细组件分析

### 行分割策略与四大对齐算法

#### 行分割（lines.rs）

行分割采用**零拷贝建索引 + 保留行尾字符**的策略。`from_text` 一次遍历扫描：遇到 `\n` 记为 Lf，遇到 `\r` 时检查下一字节是否为 `\n`——是则为 CrLf 并跳过两字节，否则为 Cr；剩余片段（可能为空字符串，即空行）记为 `LineEntry` 且 `ending=LineEnding::None`。空字符串输入产出空表（0 行），这是 `"a"` 与 `"a\n"` 区别的唯一载体。

`to_text()` 先按各行的 `text.len() + ending.as_str().len()` 求和预分配容量，再顺序 `push_str`，避免重复扩容。`replace_lines*` 则复用 `from_text` 的解析结果直接替换条目切片，并在边界处处理行尾风格继承，从而保证行表 ↔ 文件字节可无损互转。

#### Myers O(ND) 行级 diff（myers.rs）

`myers::RawOp` 是三种操作：`Equal(k)`、`Delete(d)`、`Insert(i)`。算法使用"线性空间分治"实现 Myers O(ND)，并提供：

- `diff_seq(a, b)`：返回未合并的 `RawOp` 序列。
- `diff_seq_deadline(a, b, deadline)`：带抢占的时间预算版本，用于行内 diff 与大图精对齐。
- `coalesce_ops(ops)`：合并相邻同类操作（如 `Delete(2)+Delete(3)` → `Delete(5)`）。

#### Patience 算法（patience.rs）

基于 Bram Cohen 的思路：只在两侧都**唯一出现**的行上做锚点，以锚点位置做最长递增子序列（LIS），在锚点间递归执行 Myers。`unique_anchor_lis(a_keys, b_keys)` 返回 `(usize, usize)` 配对序列，作为 Standard 分块的锚点来源。

#### Histogram 算法（histogram.rs）

面向 imara-diff 0.2.0 的包装层，遵循"自己的 HashMap"策略，保证与空白/大小写规范化语义一致：

1. 把两侧键序列映射为共享 u32 id（`HashMap<&str, u32>`），用 `Token(id)` 包装成 `Vec<Token>`；
2. 调用 `Diff::default().compute_with(Algorithm::Histogram, &before, &after, num_tokens)`，完全绕开 imara 的行分割/interner；
3. 遍历 `hunks()`，把每个 hunk 转换为若干 `RawOp`（gap→Equal、删除→Delete、插入→Insert），尾部补齐 Equal 段，最后 `coalesce_ops`。

设计说明指出：Histogram 面向"人类可读"而非最小编辑序列（与 git 行为一致），对高重复 token 内建 Myers 回退以避免二次方行为。单元测试覆盖 equal/empty、single change、moved block、highly repeated tokens 终止性、random pairs replay。

**章节来源**
- [histogram.rs:1-73](file://engine/ai-core/src/histogram.rs#L1-L73)
- [histogram.rs:73-170](file://engine/ai-core/src/histogram.rs#L73-L170)
- [lines.rs:1-140](file://engine/ai-core/src/lines.rs#L1-L140)

### Section 化流式输出与 Pipeline 渐进管线

#### Section 模型（sections.rs）

[`Section`](file://engine/ai-core/src/sections.rs) 是不可变结果模型，含 `id: SectionId`、`kind: SectionKind`（Equal / Insert / Delete / Change）、`left: Option<LineRange>`、`right: Option<LineRange>`、`important: Importance`、`inline: InlineState`。`LineRange` 是半开区间 `[start, end)`，提供 `len()` / `is_empty()`。

`DiffOutput` 承载 `sections: Vec<Section>` 与 `summary: DiffSummary`；`DiffSummary` 统计 section 数与各类型的行数累计。`SectionEvent` 表达流式消费契约：

| 事件 | 含义 |
| --- | --- |
| `Append(Section)` | 追加一个已完成的 section |
| `Replace { span, with }` | P1 局部重算：span 为被替换的首尾 section id，with 为新 sections（ID 已重编号，后续 ID 平移对齐） |
| `ImportanceUpdate { ids, important }` | 重要性规则变更后重判（不重跑 diff） |
| `Done(DiffSummary)` | 终态统计 |

`build_sections(ops)` 负责把 coalesce 后的 `RawOp` 序列转为 section 序列：**Delete 后随 Insert 合并为 Change**，随后 `renumber` 连续编号并生成 summary。`build_section_vec` 是不重编号的原始构建，供分段装配管线复用。

#### Pipeline 装配管线（pipeline.rs）

`pipeline.rs` 是 P1 交付物①③的共享骨架，流程为：

1. 比较键（含隔离哨兵）→ 
2. 手动锚点分段 → 
3. 逐段算法 diff（+ 接近度匹配）→ 
4. section 装配 → 
5. 重要性重判 → 
6. 从不对齐拆分 → 
7. 相邻 Equal 合并。

关键 API：

- `algo_ops(algo, a_keys, b_keys)`：按 `LineAlignAlgo` 分发到 myers / patience / histogram / Standard。
- `blocked_standard_ops(a_keys, b_keys)`：Standard 一次性形态——`unique_anchor_lis` 找唯一行锚点，锚点间用 Myers 比较，锚点处推 `Equal(1)`，尾部补齐。
- `keys_for_range(table, range, opts, isolate_local, side)`：生成窗口局部坐标的骨架键，并把隔离区间替换为逐行唯一哨兵（格式 `\u{0}ISOL\u{0}{侧标签}\u{0}{全量行号}`），保证永不匹配。
- `window_anchors(manual, lr, rr)`：手动锚点经窗口内过滤 + 局部坐标变换（`r.start - lr.0` 等），并做局部单调性校验。
- `clip_ranges(ranges, side, window)`：隔离/忽略区间裁剪到窗口内。
- `anchor_section_kind(left, right, opts, lr, rr)`：锚点强制段判定——两侧键逐行全相等则 `Equal`，否则 `Change`。
- `run_range(left, right, cfg, lr, rr, manual_adjusted)`：在任意窗口上运行线性管线，返回**全量坐标**的 sections。它是增量重算复用的基础。
- `run_full(left, right, cfg)`：全文件一次性入口。Standard 走 `ProgressiveDiffer::run_to_end`；其他算法走 `run_range` 后 `keys::build_keyed_output`。

#### Standard 渐进流（progressive.rs）

`ProgressiveDiffer<'a>` 遵循两阶段事件模型（FR-TXT-011、FR-BIG-001、docs/03 §4.1）：

1. **粗粒度**（`coarse_events`）：公共前缀/后缀裁剪 + 唯一行锚点分块（O(N) 哈希 + LIS，不做逐块 diff），立即交付全部 `Append` 事件——每个块以单一占位 section（Change/Delete/Insert）呈现；
2. **精化**（`poll`）：逐块独立 diff，以 `Replace` 事件原位替换占位 section（先粗后细）；
3. `done`：全部块精化完毕后返回终态 `Done` 统计。

`new(left, right, cfg)` 依次完成：`cfg.manual.validate`、键序列计算（隔离哨兵注入）、锚点分段、`push_segment_items` 构建 `PlanItem` 序列（`Anchor` / `Run` / `Block`）、`build_coarse` 装配粗粒度 sections 与 `summary`。`coarse_events` 只做一次发射（`coarse_emitted` 标志守卫）。`Poll` 轮询取出下一个待精化块索引（`next_block`），`done` 聚合最终统计。

一致性契约要求 `run_to_end`（同步跑完）与 `pipeline::run_range` 的 Standard 一次性路径产出相同 section 结构。

```mermaid
sequenceDiagram
    participant Client as "调用方"
    participant PD as "ProgressiveDiffer"
    participant PL as "pipeline"
    participant MS as "myers/patience"
    participant SC as "sections"

    Client->>PD: new(left, right, cfg)
    PD->>PL: keys_for_range / clip_ranges
    PD->>PL: window_anchors
    PD->>PD: push_segment_items → PlanItem[]
    PD->>SC: build_coarse()
    Client->>PD: coarse_events()
    PD-->>Client: [Append(占位 section)...] + Done(summary)
    loop poll() 逐块
        Client->>PD: poll()
        PD->>MS: 块内 diff
        PD->>SC: renumber + replace sections
        PD-->>Client: [Replace(span, with)]
    end
    Client->>PD: done()
    PD-->>Client: DiffSummary
```

**图表来源**
- [progressive.rs:57-120](file://engine/ai-core/src/progressive.rs#L57-L120)
- [progressive.rs:121-200](file://engine/ai-core/src/progressive.rs#L121-L200)
- [pipeline.rs:29-45](file://engine/ai-core/src/pipeline.rs#L29-L45)

**章节来源**
- [sections.rs:9-128](file://engine/ai-core/src/sections.rs#L9-L128)
- [sections.rs:129-200](file://engine/ai-core/src/sections.rs#L129-L200)
- [progressive.rs:1-200](file://engine/ai-core/src/progressive.rs#L1-L200)
- [pipeline.rs:1-300](file://engine/ai-core/src/pipeline.rs#L1-L300)

### 行内词级差异与编辑增量重 diff

#### 行内 diff（inline.rs）

`inline.rs` 提供行内差异模型与计算入口：

- `CharSpan`：字符区间（`start`、`end`）。
- `InlineSpanKind`：同值 / 修改 / 添加 / 删除。
- `InlineSpan`：跨度 + 种类。
- `InlineLineResult`：行内差异结果（`spans` + `truncated` 标志）。
- `InlineLineDiff`：更精细的行级行内对比。
- `inline_diff_line(left, right, opts)`：核心实现，依据 `InlineOptions.level`（Word / Char）、`max_line_chars`、`timeout_ms`、`semantic_cleanup` 决定策略。

关键机制：当任一侧超过 `max_line_chars`（默认 1000）时不执行行内 diff 并置 `truncated = true`；超时后 Myers 中点搜索按 deadline 抢占，超时降级为整行差异（P1 起为**真超时**）。`semantic_cleanup` 可选启用 `Dmp` 语义清理（合并被 ≤ 4 字符等值段分隔的相邻编辑区间）。

#### 增量重 diff（incremental.rs）

`incremental.rs` 实现编辑增量重 diff（P1 交付物④），核心是持有 `LineTable` 对 + 当前 `sections` 的会话状态：

- `TextEdit`：一次行区间替换编辑（`side`、`start`、`end`、`new_text`）。
- `DiffEngine`：会话状态（`left`、`right`、`cfg`、`sections`、`summary`）。

`DiffEngine::new(left, right, cfg)` 做一次全量 diff 初始化（Standard 走分块管线）。之后单行/区间编辑只重算**受影响窗口**：窗口以最近的 Equal section 边界（对齐锚点）为界，窗口外对齐关系保持不变。返回事件流：

- `Replace { span, with }`：span 为首尾 section id（重编号前），with 为重算出的新 sections（新 id）；span 之后 section id 按 `with.len() - span 长度` 平移（全列表始终 0 起连续编号）；
- 文件尾/空文件插入以 `Append` 表达（语义 = 列表尾部追加）；
- `Done(summary)`：新统计。

契约由随机编辑 oracle 测试保证：窗口重算与"全量重 diff"结构等价。

```mermaid
flowchart TD
    Edit(["TextEdit { side, start, end, new_text }"]) --> BuildLT["LineTable.replace_lines()"]
    BuildLT --> Window["计算受影响窗口<br/>最近 Equal section 边界为界"]
    Window --> ReRun["pipeline::run_range(window)"]
    ReRun --> Events["生成事件流"]
    Events --> Replace["Replace { span, with }"]
    Events --> Append["Append（尾部追加）"]
    Events --> Done["Done(summary)"]
```

**图表来源**
- [incremental.rs:1-60](file://engine/ai-core/src/incremental.rs#L1-L60)
- [lines.rs:200-237](file://engine/ai-core/src/lines.rs#L200-L237)

**章节来源**
- [inline.rs:1-125](file://engine/ai-core/src/inline.rs#L1-L125)
- [incremental.rs:1-90](file://engine/ai-core/src/incremental.rs#L1-L90)

### 手动对齐（manual.rs）

`manual.rs` 实现 FR-TXT-011 的手动对齐语义：

- `apply_never_align(sections)`：**"从不对齐差异"**——把重要 Change section 拆分为 Delete + Insert 两个文本块。**前置条件**：sections 已做过重要性重判（Unimportant 的 Change 保持为 Change）。
- `proximity_pass(&ops, seg_a, seg_b, skew)`：**"使用接近度匹配"**——扫描 coalesce 后的 ops，寻找 `[Delete, Equal(g), Insert]` / `[Insert, Equal(g), Delete]` 模式（g ≤ skew），对"块 + 间隙"窗口重跑 Myers；**仅当重 diff 减少编辑量时才采纳**（因此只改善对齐、不劣化最小性）。

手动对齐锚点（强制并排）与隔离哨兵在 `pipeline` 的分段装配中实现，`manual.rs` 专注"差异区内的二次优化"。`ManualAlignOptions::validate` 在 `ProgressiveDiffer::new` 与 `pipeline::run_full` 入口处校验锚点的等长、单调递增、不重叠、越界。

**章节来源**
- [manual.rs:1-80](file://engine/ai-core/src/manual.rs#L1-L80)
- [options.rs:174-220](file://engine/ai-core/src/options.rs#L174-L220)

### merge3 三向合并（merge.rs）

`merge.rs` 暴露三向合并能力（上游源码库约定）：

- `MergeModel` / `MergeChunk` / `ConflictRow` / `MergeDecision` / `MergeOutput`：合并模型、冲突行、用户决策、输出。
- `auto_merge_text` / `merge3` / `synthesize`：自动合并、三向合并、人工干预合成。
- `FavorSide` / `ConflictDefault` / `ConflictDetail` / `ConflictKind` / `MarkerOptions` / `MarkerStyle` / `MergeOptions` / `SynthesizeOptions` / `UnresolvedPolicy`：选择偏向、冲突默认策略、冲突详情、标记样式、输出模式、未决策略。

合并结果通过 `Section` 风格的冲突表示与 `SectionEvent` 交互，可与 diff 的 section 体系衔接。

**章节来源**
- [merge.rs:1-200](file://engine/ai-core/src/merge.rs#L1-L200)

### table 表格比较、hex 十六进制比较、picture 图片比较

#### hex.rs

十六进制比较引擎（P9 / FR-HEX-001~003），面向"字节流的纯函数，无 IO"：

- `HexAlignMode`：`Full`（复杂算法对齐字节，插入/删除感知）、`Fast`（块哈希粗对齐 + 块内逐字节精对齐，适合大文件）、`None`（逐字节对齐，同偏移比较）。
- `HexOptions`：`chunk_size`（默认 `DEFAULT_CHUNK_SIZE`=4096）、`align_mode`。
- `HexBlockKind` / `HexBlock` / `HexDiffSummary` / `HexDiffModel` / `ByteRange` / `HexByteStatus`：块与字节级状态模型。
- `fnv1a(data)`：FNV-1a 64 块哈希（比较仍以字节相等复核，哈希仅用于粗对齐）。
- `diff_bytes(left, right, opts)`：核心比较，支持 Full 模式下的时间预算兜底（`FULL_REFINE_BUDGET_MS`=1000ms），超大区域降回到 Fast，避免 O(ND) 失控；超时后降级为全删全插的合法脚本。
- `render_hex_lines(data, start_row, rows)`：ASCII 侧栏数据（16 字节/行，`HEX_LINE_BYTES`=16）。
- `status_maps(model)`：生成双侧字节状态图。

#### picture.rs

图片比较引擎（P14 / FR-PIC），headless 可全量单测：

- `PictureDiffOptions`：`tolerance`（0-255，默认 8）、`block`（差异聚合块边长，默认 32）。
- `PictureDiffBlock`：`x/y/w/h` + `diff_ratio`（块内差异像素占比）。
- `PictureDiffResult`：画布尺寸、两侧原始尺寸、`diff_pixels`、`total_pixels`、`similarity_pct`、`blocks`。
- `decode_rgba(data)`：解码 PNG/JPEG 等为 RGBA8 画布。
- `diff_rgba(left, right, opts)`：按 `max(width) × max(height)` 画布比较，短侧缺失像素计为"差异像素"（出现在右侧/下侧边缘），实现 BC 左上对齐语义子集；按 `block` 网格聚合差异区。
- `diff_bytes`：字节流→画布→结果的两步封装。

#### table.rs

表格比较模块：

- `TableParseOptions` / `TableData` / `TableParseError`：表格解析模型与错误。
- `parse_table(text, opts)`：解析行列，支持 CSV-like 输入。
- `ColumnType`：推断列类型（数字/日期/字符串），`parse_number` / `parse_date` / `infer_column_type(values)`。
- `ColumnAlign` / `ComparisonColumn` / `ColumnTypeInfo`：列对齐与信息。
- `CellDiffStatus`：单元格差异状态，`compare_cell(l, r, ty, imp)` 做按类型差异判断。
- `TableRowKind` / `RowAlign`：行分类与对齐。
- `CellDiff` / `TableDiffRow` / `TableDiffSummary` / `TableDiffModel` / `TableDiffOptions`：表格 diff 结果模型。
- `diff_tables(left, right, opts)` / `diff_table_data(data, opts)`：主入口。

**章节来源**
- [hex.rs:21-207](file://engine/ai-core/src/hex.rs#L21-L207)
- [hex.rs:477-555](file://engine/ai-core/src/hex.rs#L477-L555)
- [picture.rs:16-157](file://engine/ai-core/src/picture.rs#L16-L157)
- [table.rs:34-665](file://engine/ai-core/src/table.rs#L34-L665)

### 报告生成（report.rs）

`report.rs` 实现多格式报告渲染（FR-REP 系列）：

- `ReportEntryKind` / `ReportEntryStatus` / `ReportSideInfo` / `DirReportRow` / `DirReportStats`：报告条目与目录行模型。
- `ReportSnapshot`：`TextSnapshot` / `TableSnapshot` / `HexSnapshot` / `MergeSnapshot` / `DirSnapshot`，统一报告源。
- `ReportLayout`：布局枚举（对应 HTML / XML / Patch / List / Table / Tree / Stats / Summary 等）。
- `DisplayFilter` / `DirDisplayFilter` / `DirColumns` / `PatchStyle` / `ColorMode` / `WrapMode` / `ReportNaming`：显示控制项。
- `ReportOptions` / `ReportError`：渲染配置与错误。
- `renderer_for_layout(layout)`：按布局返回 `Box<dyn ReportRenderer>`，所有 renderer 都实现 `ReportRenderer` trait。
- `render_report(snap, opts)`：组合器，调用具体 renderer 并组装文件名（`default_report_name` / `expand_template` / `civil_from_epoch_ms`）。

内置 renderer 包括：`SummaryRenderer`、`PatchRenderer`、`HtmlRenderer`、`XmlRenderer`、`CsvRenderer`、`TreeRenderer`、`ListRenderer`、`StatsRenderer`、`SideBySideRenderer`、`InterleavedRenderer`。其中 `html_escape(s)` 做 HTML 转义。模板命名工具链 (`expand_template`, `default_report_name`, `layout_extension`) 支撑 `.txt/_name_/.date_...` 形式的报告文件名生成。

**章节来源**
- [report.rs:40-596](file://engine/ai-core/src/report.rs#L40-L596)
- [report.rs:617-770](file://engine/ai-core/src/report.rs#L617-L770)

### 补丁应用（patch.rs）

`patch.rs` 提供补丁解析与应用能力：

- `PatchFile` / `PatchLine` / `PatchHunk` / `ParsedPatch` / `PatchError`：补丁结构（含 `@@ -a,b +d,e @@` 语法解析）。
- `parse_patch(text)`：把补丁文本解析为 `ParsedPatch`。
- `PatchApplyOptions` / `PatchApplyReport` / `ApplyOutcome` / `FileApplyStatus` / `FileApplyResult`：应用配置与结果。
- `apply_file(...)`：在内存文本上应用单个文件补丁，返回 `ApplyOutcome`（成功/部分失败/失败及原因）。
- `StdFs` / `PatchFs` trait：文件系统抽象，让 apply 可被测试驱动。
- `sanitize_patch_path(path)`：补丁路径清洗（防 `..` 跳出目标目录，安全跳转）。
- `apply_patch(paths, patch_content, opts)`：批量应用补丁（按路径逐一 `apply_file`），汇总 `PatchApplyReport`。

**章节来源**
- [patch.rs:26-114](file://engine/ai-core/src/patch.rs#L26-L114)
- [patch.rs:451-942](file://engine/ai-core/src/patch.rs#L451-L942)

### 规则系统（rules.rs）

`rules.rs` 实现三层协作的规则体系（SRS 2.4）：

- **格式层**（`crate::formats`）：定义语法元素的具体匹配（细节层）。
- **规则层**（本模块）：声明"勾选哪些元素不重要"（抽象层，引用元素名）与比较开关（空白三类 / 大小写 / 行尾 / 编码）。
- **作用域层**：规则按 Global → TypeDefault → Session 继承（FR-SES-006，读时逐层合并、深层覆盖浅层）。

关键结构：

- `CompareRules`：与 `ImportanceOptions` 同形的比较开关，提供 `From<CompareRules> for ImportanceOptions` 转换。
- `RuleLayer` / `RuleSet` / `EffectiveRules`：规则层集合与生效规则集。
- `RuleTarget` / `RuleAction` / `RuleScope` / `RuleSide`：规则原子。
- `RuleFormatBinding` / `RulesDocument` / `FormatsDocument` / `FormatOverride`：序列化文档与格式绑定。
- `RulesOptions`：附加到 `TextDiffOptions` 的字段（P10），`unimportant_elements` + 格式语法实现**语法折叠**：注释行 / 字符串内容在重要性键中折叠为占位符；**骨架键不受影响**，因此行对齐不变、仅触发重要性重判。
- `builtin_rules()` / 相关持久化载荷（`.bcpack` / JSON 载体，见 docs/03 §8.3 耦合规则）。

**章节来源**
- [rules.rs:1-80](file://engine/ai-core/src/rules.rs#L1-L80)
- [rules.rs:89-225](file://engine/ai-core/src/rules.rs#L89-L225)
- [rules.rs:259-350](file://engine/ai-core/src/rules.rs#L259-L350)

### 文件格式注册表（formats.rs）

`formats.rs` 管理文件识别与语法折叠描述：

- `SyntaxItem` / `GrammarElement`：语法元素（如 "comment"、"string"），`GrammarElement::is_unimportant` 等辅助。
- `LineWeight` / `FileClass`：行权重与文件分类（`Binary` / `Text { format }`）。
- `FileFormat`：`id`、`desc`、`masks`（glob 掩码）、`grammar`（`Vec<GrammarElement>`）、`enabled` 等字段，提供 `text(id, desc, masks, els)` 构造与 `matches(name)` 判定。
- `mask_matches(mask, name)`：glob-style 掩码匹配（如 `*.rs`、`src/**`）。
- `FormatRegistry`：`formats: Vec<FileFormat>`，提供 `builtin()`、`upsert(fmt)`（追加或按 id 覆盖）、`detect(file_name, head)`（掩码优先，shebang 兜底）、`classify_file(file_name, head)`（二进制 vs 文本）、`shadowed_ids()`（UI 红显被遮蔽的格式）。
- `sniff_bytes(head)` / `SniffKind`：前导字节嗅探（Magic / BOM / NUL / UTF-16 头 / shebang 分支）。
- `strip_utf8_bom(bytes)`：去掉 UTF-8 BOM。
- `sniff_shebang(head)`：从 `#!` 行抽出解释器。
- `builtin_formats()`：≥12 种语言内置语法包（C 家族、JS/TS、Rust、Python、Java、Markdown、JSON/YAML/TOML、CSV、Shell 等），按"越具体越靠前"排序。
- `unimportant_mask(elements)`：按语法元素集合生成"不重要"掩码。
- `line_classify(lines, registry)`：逐行分类（`LineClass`）。
- `LineClass`：行分类结果。

外部扩展方式：通过 `FormatRegistry::upsert(FileFormat)` 追加或覆盖，或通过导入 `.bcpack` / JSON 格式的 `FormatPack`（`FormatPackError` 错误类型），从而在不改源码的前提下扩展格式识别与语法折叠规则。

**章节来源**
- [formats.rs:31-224](file://engine/ai-core/src/formats.rs#L31-L224)
- [formats.rs:670-760](file://engine/ai-core/src/formats.rs#L670-L760)
- [formats.rs:1480-1706](file://engine/ai-core/src/formats.rs#L1480-L1706)

### diff_text 调用示例

下面的代码片段展示了 `diff_text` 的典型调用流程（含 `diff_stream` 与 `DiffEngine` 增量重 diff），便于理解参数与返回值：

**一次性比较（diff_text）**

```rust
use ai_core::{diff_text, DiffOutput, TextDiffOptions, LineTable};

let left = LineTable::from_text("hello\nworld");
let right = LineTable::from_text("hello\ntown");
let opts = TextDiffOptions::default(); // algo=Standard, whitespace=Significant
let result: DiffOutput = diff_text(&left, &right, &opts)?;
// result.sections 含 equal/delete/insert/change 段
// result.summary 含 section_count / change_sections / deleted_lines 等
```

**流式比较（diff_stream）**

```rust
use ai_core::{diff_stream, SectionEvent, TextDiffOptions, LineTable};

let mut events: Vec<SectionEvent> = Vec::new();
let summary = diff_stream(&left, &right, &TextDiffOptions::default(), &mut |event| {
    match event {
        SectionEvent::Append(sec) => { /* 收集粗粒度 section */ },
        SectionEvent::Done(s) => { /* 终态统计 s */ },
        _ => {}
    }
})?;
```

**渐进式标准对齐（先粗后细）**

```rust
use ai_core::{ProgressiveDiffer, DiffConfig, LineTable};

let cfg = DiffConfig::default();
let mut differ = ProgressiveDiffer::new(&left, &right, &cfg)?;

// 第一阶段：粗粒度全部 Append
let coarse = differ.coarse_events(); // 得到占位 section + Done(summary)

// 第二阶段：poll 逐块 Replace 精化
loop {
    if let Some(replace) = differ.poll() {
        // replace 是把一段占位 section 替换为精确 diff 的 Replace 事件
    } else {
        break;
    }
}

// 结束
let final_summary = differ.done()?;
```

**编辑增量重 diff（DiffEngine）**

```rust
use ai_core::{DiffEngine, DiffConfig, TextEdit, DiffSide, SectionEvent};

let engine = DiffEngine::new(left, right, DiffConfig::default())?;
let old_sections = engine.sections().clone();

// 左侧第 1 行改为 "hi"
let edit = TextEdit {
    side: DiffSide::Left,
    start: 0,
    end: 1,
    new_text: "hi",
};

for event in engine.apply_edit(edit).into_iter() {
    match event {
        SectionEvent::Replace { span, with } => {
            // 用 with 替换 span 范围内的旧 sections
        }
        SectionEvent::Append(sec) => {
            // 尾部追加
        }
        SectionEvent::Done(summary) => {
            // 新的 summary
        }
        _ => {}
    }
}
```

**章节来源**
- [lib.rs:106-156](file://engine/ai-core/src/lib.rs#L106-L156)
- [progressive.rs:57-120](file://engine/ai-core/src/progressive.rs#L57-L120)
- [incremental.rs:1-90](file://engine/ai-core/src/incremental.rs#L1-L90)

### Section 分批读取示例

对于"section 分批读取"（大文件按 section 粒度分段加载），典型思路是**先拿到粗粒度的 section 列表，再按左/右 `LineRange` 分别切取 `LineTable` 片段**，配合 `diff_stream` 的 `Append` 事件进行分批消费：

```rust
use ai_core::{diff_stream, SectionEvent, SectionKind, LineTable, TextDiffOptions};

let all_sections = /* 通过 diff_stream 的 Append 事件收集到的 sections */;

for sec in all_sections {
    match sec.kind {
        SectionKind::Equal => {
            // 左右行区间相同，可直接 skip
        }
        SectionKind::Insert => {
            let right_lines = right.lines_range(sec.right.unwrap().start as usize, sec.right.unwrap().end as usize);
            // 消费右侧新增行
        }
        SectionKind::Delete => {
            let left_lines = left.lines_range(sec.left.unwrap().start as usize, sec.left.unwrap().end as usize);
            // 消费左侧被删行
        }
        SectionKind::Change => {
            // 左侧删除 + 右侧插入
        }
    }
}
```

若需要"先粗后细"地拉取（`FR-BIG-001`），推荐直接走 `ProgressiveDiffer::coarse_events()` 拿到占位 sections 后立即渲染/定位，再用 `poll()` 拿 `Replace` 事件做增量精化，这样无需一次性加载全部行详情。

**章节来源**
- [progressive.rs:1-45](file://engine/ai-core/src/progressive.rs#L1-L45)
- [sections.rs:48-70](file://engine/ai-core/src/sections.rs#L48-L70)
- [lines.rs:142-160](file://engine/ai-core/src/lines.rs#L142-L160)

## 依赖关系分析

`ai-core` 是一个**纯算法 crate**，依赖极其克制（`Cargo.toml` 明确声明：`thiserror`、`imara-diff 0.2.0`、`serde`、`serde_json`、`image`（png/jpeg feature）），且 crate 级别注释强调"纯算法 crate：不依赖任何 IO / 协议 / 业务 crate（docs/03 §8.3 耦合规则）"。

```mermaid
graph LR
    A["ai-core"] --> B["thiserror"]
    A --> C["imara-diff 0.2.0"]
    A --> D["serde / serde_json"]
    A --> E["image(png,jpeg)"]
    C --> F["Algorithm / Diff / Token"]
    E --> G["RgbaImage"]
    A -. 内部模块 .-> H["myers / patience / histogram"]
    A -. 内部模块 .-> I["pipeline / progressive"]
    A -. 内部模块 .-> J["sections / incremental / manual"]
```

**图表来源**
- [Cargo.toml:1-28](file://engine/ai-core/Cargo.toml#L1-L28)

### 内部模块耦合

- `lib.rs` 仅作为门面（`pub mod` + `pub use` 重导出），不承载业务逻辑。
- `pipeline.rs` 是算法调度中心，依赖 myers/patience/histogram/progressive/manual/keys/options/sections/lines。
- `progressive.rs` 依赖 pipeline（`run_range`）、sections（`build_section_vec`/`merge_adjacent_equal`/`renumber`）、manual、options。
- `incremental.rs` 依赖 pipeline、lines、options、sections。
- `inline.rs` 依赖 options 中的 `InlineOptions`。
- `manual.rs` 依赖 myers 与 sections。
- `hex.rs` / `picture.rs` / `table.rs` 相互独立，均面向自身的数据面。
- `report.rs` 依赖 sections 的 `Section`/`SectionKind` 等模型，但不反向依赖算法模块。
- `formats.rs` / `rules.rs` 是独立的"描述层"，被 pipeline/keys 在重要性重判阶段消费。

```mermaid
graph TB
    PIPE["pipeline.rs"] --> MYERS["myers.rs"]
    PIPE --> PAT["patience.rs"]
    PIPE --> HIST["histogram.rs"]
    PIPE --> PROG["progressive.rs"]
    PIPE --> SECT["sections.rs"]
    PIPE --> MAN["manual.rs"]
    PIPE --> OPTS["options.rs"]
    PIPE --> KEYS["keys.rs"]
    PIPE --> LINES["lines.rs"]
    PROG --> PIPE
    PROG --> SECT
    INCR["incremental.rs"] --> PIPE
    INCR --> SECT
    INLINE["inline.rs"] --> OPTS
    HEX["hex.rs"] --> MYERS
    REPORT["report.rs"] --> SECT
    FORMATS["formats.rs"] --> RULES["rules.rs"]
    RULES --> FORMATS
```

**图表来源**
- [lib.rs:46-95](file://engine/ai-core/src/lib.rs#L46-L95)
- [pipeline.rs:1-45](file://engine/ai-core/src/pipeline.rs#L1-L45)
- [progressive.rs:1-45](file://engine/ai-core/src/progressive.rs#L1-L45)
- [incremental.rs:1-40](file://engine/ai-core/src/incremental.rs#L1-L40)

**章节来源**
- [Cargo.toml:1-28](file://engine/ai-core/Cargo.toml#L1-L28)
- [lib.rs:46-95](file://engine/ai-core/src/lib.rs#L46-L95)

## 性能考量

以下要点来自代码注释与常量定义，可作为选型参考：

1. **算法复杂度**：Myers O(ND)（`myers` 模块）适合"少量改动"的场景；Patience 与 Histogram 在"大量重复文本"与"移动块"场景表现更优。`blocked_standard_ops` 在找不到唯一行锚点时回退到 Myers。
2. **线性空间**：`myers::diff_seq` 采用线性空间分治，避免传统 O(N²) 空间的 Myer 实现。
3. **超时保底**：
   - 行内 diff：`DEFAULT_INLINE_TIMEOUT_MS`=50 ms，超时降级为整行差异；
   - Hex Full 精对齐：`FULL_REFINE_BUDGET_MS`=1000 ms，超时降级为全删全插合法脚本（防冻结引擎 worker，PB-06 十六进制打开 1s 目标）；
   - 大图精对齐区域 > `FULL_REGION_MAX`=1 MiB 降级 Fast，避免 O(ND) 失控。
4. **内存**：`to_text()` 使用 `String::with_capacity(sum(...))` 单次预分配；`LineTable::from_text` 单遍扫描；`LineTable::replace_lines*` 复用 `from_text` 结果避免重复解析。
5. **分块渐进**：`ProgressiveDiffer` 的粗粒度阶段"只做 O(N) 哈希 + LIS，不做逐块 diff"，让 UI 先收到完整但粗略的 view，再异步精化，显著降低首帧延迟。
6. **接近度匹配**：仅在重 diff 减少编辑量时才采纳，确保不会因追求相似度而恶化最小性。
7. **基准**：`benches/pb04_diff_smoke.rs` 与 `benches/pb05_algo_matrix.rs` 提供性能基线用例。

[本节为通用性能指导，不直接分析具体源文件]

## 故障排查指南

### 常见错误类型

| 错误来源 | 错误形式 | 触发条件与排查建议 |
| --- | --- | --- |
| `DiffError` | `InvalidManualAnchor(String)` | 手动锚点行数不等、非单调递增、重叠或越界。排查：确认 `AlignAnchor.left.len() == right.len()`，左/右均单调递增，且 `end <= left_len/right_len`。 |
| `DiffError` | `InvalidEdit(String)` | 编辑区间超出行表范围或 `start > end`。排查：`TextEdit` 的 `start`/`end` 需落在 `LineTable` 实际范围内。 |
| `HexOptions` 未生效 | Full 模式降为 Fast | 区域 > 1 MiB 或超过 `FULL_REFINE_BUDGET_MS` 时自动降级，属预期行为。调整 `chunk_size` 或改用 Fast/None。 |
| Hex diff 结果"全部不同" | 数据为随机噪声 | 无公共子序列时 D≈N → O(N²)，时间兜底会输出全删全插脚本。这是算法限制，不是 bug。 |
| Report 渲染报错 | `ReportError` | 检查 `ReportLayout` 与 `ReportOptions`（`wrap_mode`、`color_mode`、`dir_columns`）是否与快照类型匹配。 |
| Patch 应用失败 | `PatchError` / `ApplyOutcome::Failed` | 检查补丁路径安全校验（`sanitize_patch_path`）、`@@` 头部的 `-a,b +d,e` 是否与实际行数一致、权限/目录不存在。 |
| 规则无效 | 语法折叠未生效 | 确认 `RulesOptions.unimportant_elements` 中的元素名与 `FileFormat.grammar` 中的 `GrammarElement` 名称一致；规则层作用域是否正确继承（Global→TypeDefault→Session）。 |

**章节来源**
- [sections.rs:129-145](file://engine/ai-core/src/sections.rs#L129-L145)
- [options.rs:174-220](file://engine/ai-core/src/options.rs#L174-L220)
- [hex.rs:52-67](file://engine/ai-core/src/hex.rs#L52-L67)
- [patch.rs:114-114](file://engine/ai-core/src/patch.rs#L114-L114)

## 结论

`ai-core` 以极小的外部依赖实现了完整的文本 diff 核心能力：**行分割 → 四算法行级 diff → row key 双键 → section 装配 → 重要性重判 → 输出渲染**。其设计上的几个关键点值得注意：

- **纯函数、无 IO**：`lib.rs` 头注释明确 `docs/03 §2.2 L2 规则`，使模块天然可被 CLI、Web Worker、Tauri Native、Rust-only 测试自由复用。
- **配置分层冻结**：`TextDiffOptions` 的 P0 字段集冻结，P1 新增项进入 `DiffConfig`（`base` + `importance` + `manual`），保障既有调用方 `..Default` 展开即可向后兼容（P10 新增 `rules` 字段也遵循此约定）。
- **两段式渐进交付**：`ProgressiveDiffer` 把"先粗后细"固化为 `Append` 占位 → `Replace` 精化的事件契约，同时 `run_to_end` 保证与一次性路径的结构等价，兼顾实时性与确定性。
- **增量重算窗口化**：`DiffEngine` 以最近 `Equal` section 为界截断重算窗口，保证"局部编辑"不会触发全量重 diff，配合 `LineTable::replace_lines*` 的行尾修正实现编辑落盘的幂等。
- **可扩展的格式与规则体系**：`FormatRegistry::upsert`、`FormatPack`、`RulesDocument` 与 `GrammarElement` 形成开放注册机制，`builtin_formats()` ≥12 种语言开箱即用。

对于使用者而言，最简单的路径是 `diff_text` / `diff_stream`；对大文件与在线编辑场景，应优先选用 `ProgressiveDiffer` 与 `DiffEngine`；对非文本场景，可直接调用 `hex::diff_bytes`、`picture::diff_rgba`、`table::diff_tables` 获取各自领域的 diff 模型。

[本节为总结性内容，不直接分析具体源文件]