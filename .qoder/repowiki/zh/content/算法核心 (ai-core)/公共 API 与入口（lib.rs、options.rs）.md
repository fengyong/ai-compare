# 公共 API 与入口（lib.rs、options.rs）

<cite>
**本文档引用的文件**
- [lib.rs](file://engine/ai-core/src/lib.rs)
- [options.rs](file://engine/ai-core/src/options.rs)
- [sections.rs](file://engine/ai-core/src/sections.rs)
- [lines.rs](file://engine/ai-core/src/lines.rs)
- [pipeline.rs](file://engine/ai-core/src/pipeline.rs)
- [keys.rs](file://engine/ai-core/src/keys.rs)
- [incremental.rs](file://engine/ai-core/src/incremental.rs)
- [progressive.rs](file://engine/ai-core/src/progressive.rs)
- [rules.rs](file://engine/ai-core/src/rules.rs)
- [Cargo.toml](file://engine/ai-core/Cargo.toml)
- [lib.rs (ai-engine)](file://engine/ai-engine/src/lib.rs)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录：Rust 调用示例路径](#附录rust-调用示例路径)

## 简介

`ai-core` 是 ai-compare 的 diff 核心算法 crate（M01），以**纯函数 + 无 IO** 的方式提供「行分割 → 行级 diff → 行内差异 → section 化流式输出」的全链路能力。它的对外公共接口集中在 `lib.rs` 与 `options.rs` 两个文件中：

- `lib.rs` 暴露三个顶层入口：`diff_text`（一次性）、`diff_config`（P1 完整配置）、`diff_stream`（流式分批交付），以及返回类型辅助器 `compare_key`。
- `options.rs` 定义全部配置选项：`TextDiffOptions`（P0 骨架）、`ImportanceOptions`（P1 重要性模型）、`ManualAlignOptions`（P1 手动对齐/隔离/忽略）、`DiffConfig`（三者组合容器），以及 `LineAlignAlgo`、`WhitespaceMode`、`InlineLevel`、`SemanticCleanup`、`InlineOptions`、`DiffSide`、`AlignAnchor` 等子类型。

本仓库文档聚焦这两个文件的公共 API 契约、参数语义、返回值结构、错误类型以及与上游 `ai-dir` / `ai-engine` 的协作方式。

**本节来源**
- [lib.rs:1-26](file://engine/ai-core/src/lib.rs#L1-L26)
- [options.rs:1-12](file://engine/ai-core/src/options.rs#L1-L12)
- [Cargo.toml:1-12](file://engine/ai-core/Cargo.toml#L1-L12)

## 项目结构

`ai-core` 采用按职责分文件的扁平结构：每个功能模块一个文件，顶层 `lib.rs` 只做 `pub mod` 与 `pub use` 再导出。

```mermaid
graph TB
    subgraph "ai-core 公共层"
        lib["lib.rs<br/>顶层入口 diff_text/diff_config/diff_stream"]
        opts["options.rs<br/>TextDiffOptions/DiffConfig/手动对齐"]
        sections["sections.rs<br/>Section/DiffError/DiffOutput/DiffSummary"]
        lines["lines.rs<br/>LineTable/LineEntry/LineEnding"]
        rules["rules.rs<br/>RulesOptions/RulesSet/EffRule"]
    end

    subgraph "ai-core 算法层"
        pipeline["pipeline.rs"]
        keys["keys.rs"]
        myers["myers/"]
        patience["patience/"]
        histogram["histogram/"]
        progressive["progressive.rs"]
        inline_mod["inline.rs"]
        incremental["incremental.rs"]
    end

    subgraph "外部消费者"
        engine["ai-engine<br/>RPC 服务层"]
        dirmod["ai-dir<br/>会话/对齐/合并"]
    end

    lib --> pipeline
    pipeline --> keys
    pipeline --> progressive
    lines --> opts
    sections --> myers
    opts --> rules
    lib --> sections
    lib --> lines
    engine --> lib
    dirmod --> lib
```

**图示来源**
- [lib.rs:26-110](file://engine/ai-core/src/lib.rs#L26-L110)
- [options.rs:1-269](file://engine/ai-core/src/options.rs#L1-L269)
- [lines.rs:1-40](file://engine/ai-core/src/lines.rs#L1-L40)

### 关键约定

| 主题 | 约定 |
| --- | --- |
| 纯函数 | 不访问磁盘/网络，只面对「行数组 × 元数据」（`docs/03 §2.2` L2 规则） |
| 向后兼容 | P1 起新增字段放入 `DiffConfig`，`TextDiffOptions` 字段集冻结 |
| 默认行为 | `DiffConfig::default()` 下 `base` 的默认值与 P0 `diff_text` 完全一致 |
| 键 vs 原文 | diff 在**规范化比较键**上运算，渲染使用**原文**；默认零拷贝借用键 |
| 返回值 | `DiffOutput`（section 序列 + 统计）、`SectionEvent` 事件流 |

**本节来源**
- [lib.rs:1-26](file://engine/ai-core/src/lib.rs#L1-L26)
- [options.rs:155-200](file://engine/ai-core/src/options.rs#L155-L200)

## 核心组件

### 入口函数签名

`lib.rs` 暴露 4 个被 `pub use` 重新导出的顶层符号：

```mermaid
flowchart TD
    A["diff_text(left,right,opts)"] --> B["构造 DiffConfig{ base: opts }"]
    B --> C["diff_config(left,right,&cfg)"]
    C --> D["pipeline::run_full(...)"]
    D --> E["KeyedDiffOutput"]
    E --> F{"消费端"}
    F --> G["output -> DiffOutput"]
    F --> H["sections -> SectionEvent 逐个 Append+Done"]
```

**图示来源**
- [lib.rs:110-155](file://engine/ai-core/src/lib.rs#L110-L155)

### `diff_text` 的三个重载语义

| 签名变体 | 作用 | 典型用法 |
| --- | --- | --- |
| `diff_text(&LineTable, &LineTable, &TextDiffOptions)` | P0 兼容入口，一次性返回 `DiffOutput` | 直接拿 `sections` 与 `summary` |
| `diff_config(&LineTable, &LineTable, &DiffConfig)` | P1 完整入口，返回 `KeyedDiffOutput`（含 raw/importance 双键） | 需要重要性键、section key info 的场景 |
| `diff_stream(&LineTable, &LineTable, &TextDiffOptions, &mut dyn FnMut(SectionEvent))` | 流式分批交付 `SectionEvent`，最后投递 `Done(summary)` | 大屏增量渲染、内存受限场景 |

注意：两个文本字符串对版本在实际实现中**先由 `ai-dir` 侧用 `LineTable::from_text` 构造 `LineTable`**，再把 `&LineTable` 传入；`lib.rs` 自身只暴露基于 `LineTable` 的签名，因此所谓「三个重载」实为「一个 `TextDiffOptions` 基签名的两种包装语义 + 一行 `diff_config`」。

`diff_text` 内部等价于：

1. 从 `opts` 克隆出 `DiffConfig { base: opts.clone(), ..Default::default() }`；
2. 委托给 `diff_config`；
3. 取 `keyed.output` 作为 `DiffOutput`。

### 返回值数据结构

| 类型 | 含义 | 关键点 |
| --- | --- | --- |
| `Section` | 一段连续的同构区间 | `id` 0 起连续；`kind ∈ {Equal,Insert,Delete,Change}`；`left`/`right` 为 `Option<LineRange>`（Insert 左空、Delete 右空）；`important` 为 `Importance`；`inline` 为懒计算状态 |
| `SectionKind` | 区间类别 | Equal / Insert / Delete / Change（相邻 Delete+Insert 合并而来） |
| `Importance` | 重要性 | Important / Unimportant / Ignored |
| `LineRange` | `[start, end)` 半开区间 | 有 `len()` / `is_empty()` |
| `InlineState` | 行内差异状态 | NotComputed / Partial / Full |
| `SectionEvent` | 流式事件 | `Append(Section)` / `Replace{span,with}` / `ImportanceUpdate{ids,important}` / `Done(DiffSummary)` |
| `DiffOutput` | 一次性结果 | `sections: Vec<Section>` + `summary` |
| `DiffSummary` | 统计量 | 各类 section 计数 + equal_lines / inserted_lines / deleted_lines |

**本节来源**
- [lib.rs:110-155](file://engine/ai-core/src/lib.rs#L110-L155)
- [sections.rs:1-160](file://engine/ai-core/src/sections.rs#L1-L160)
- [sections.rs:200-260](file://engine/ai-core/src/sections.rs#L200-L260)

## 架构总览

```mermaid
graph TB
    subgraph "调用方"
        UI["UI / ai-engine RPC"]
        DIR["ai-dir 会话"]
    end

    subgraph "ai-core 公共入口"
        DT["diff_text"]
        DC["diff_config"]
        DS["diff_stream"]
        CK["compare_key"]
    end

    subgraph "ai-core 内部管线"
        CFG["DiffConfig"]
        PIPE["pipeline::run_full"]
        KEYS["keys::{raw_key,importance_key}"]
        PROG["progressive::ProgressiveDiffer"]
        SECT["sections::build_sections"]
        INLINE["inline::*"]
    end

    subgraph "底层算法"
        MY["myers O(ND)"]
        PT["patience"]
        HG["histogram"]
        STD["Standard 分块渐进"]
    end

    UI --> DIR
    DIR --> DT
    DIR --> DS
    DT --> DC
    DS --> DC
    DC --> PIPE
    PIPE --> KEYS
    KEYS --> PROG
    PIPE --> SECT
    PROG --> SECT
    SECT --> INLINE
    PIPE --> MY
    PIPE --> PT
    PIPE --> HG
    PIPE --> STD
```

**图示来源**
- [lib.rs:26-155](file://engine/ai-core/src/lib.rs#L26-L155)
- [options.rs:200-240](file://engine/ai-core/src/options.rs#L200-L240)
- [pipeline.rs](file://engine/ai-core/src/pipeline.rs)

## 详细组件分析

### options.rs：全部选项字段说明

#### 算法选择 `LineAlignAlgo`

| 变体 | 行为 | 适用 |
| --- | --- | --- |
| `Standard` | 标准对齐：先粗后细——公共前后缀裁剪 + 唯一行锚点分块，各块独立 diff，可渐进交付 | 大文件、需要渐进首帧 |
| `Myers` | 一次性 Myers O(ND)，大插入/大量重复文本匹配更好 | 小文件或已知 Myers 更优 |
| `Patience` | 仅两侧均唯一出现的行做锚点递归 | 代码文件常见增删块 |
| `Histogram` | git 同源实现（`imara-diff`），patience 的低频锚点泛化 | 混合语言/弱锚点文本 |

**本节来源**
- [options.rs:14-40](file://engine/ai-core/src/options.rs#L14-L40)

#### 空白语义 `WhitespaceMode`

| 变体 | 效果 |
| --- | --- |
| `Significant` | 空白完全有效（P0 默认） |
| `IgnoreAmount` | 忽略空白数量：连续空白折叠为一个空格 |
| `IgnoreAll` | 忽略所有空白 |

空白开关影响**骨架规范化键**，开启后空白差异在行对齐层面消失。

**本节来源**
- [options.rs:42-56](file://engine/ai-core/src/options.rs#L42-L56)

#### `InlineOptions`（行内差异选项）

| 字段 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `level` | `InlineLevel` | `Word` | 词级（默认）或字符级 |
| `max_line_chars` | `usize` | `DEFAULT_INLINE_MAX_LINE_CHARS = 1000` | 任一侧超过该字符数则不做行内 diff（`truncated = true`） |
| `timeout_ms` | `u64` | `DEFAULT_INLINE_TIMEOUT_MS = 50` | 单行超时（毫秒）；0 = 不限时；超时降级为整行差异 |
| `semantic_cleanup` | `SemanticCleanup` | `None` | 是否执行 DMP 语义清理 |

常量与默认值集中位于 `options.rs` 末尾。

**本节来源**
- [options.rs:58-100](file://engine/ai-core/src/options.rs#L58-L100)
- [options.rs:240-269](file://engine/ai-core/src/options.rs#L240-L269)

#### `ImportanceOptions`（重要性模型）

| 字段 | 类型 | 默认值 | 行为影响 |
| --- | --- | --- | --- |
| `leading_ws_unimportant` | `bool` | `false` | 行首空白不重要 |
| `embedded_ws_unimportant` | `bool` | `false` | 嵌入空白不重要 |
| `trailing_ws_unimportant` | `bool` | `false` | 行尾空白不重要 |
| `case_unimportant` | `bool` | `false` | 大小写不重要（对比 `ignore_case` 的反面） |
| `eol_style_unimportant` | `bool` | `true` | 行尾风格（CRLF/LF/CR）不重要；勾选「比较行尾」时应设 false |
| `encoding_unimportant` | `bool` | `true` | 纯编码差异不重要（解码层已消除） |

关键语义：勾选「不重要」的方面仅在**重要性规范化键**中被折叠，diff 骨架始终在 raw 键上计算，因此切换这些开关**不改变行对齐骨架**，只会触发 `SectionEvent::ImportanceUpdate` 重判重要性。

**本节来源**
- [options.rs:101-140](file://engine/ai-core/src/options.rs#L101-L140)

#### `ManualAlignOptions`（手动对齐/隔离/忽略）

| 字段 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `align_anchors` | `Vec<AlignAnchor>` | `[]` | 强制左右行区间并排 |
| `isolate` | `Vec<(DiffSide, LineRange)>` | `[]` | 指定区间「从不对齐」，独立成 Delete/Insert 块 |
| `never_align_important` | `bool` | `false` | 重要差异行显示为「添加+删除」而非「更改」 |
| `skew_tolerance` | `u32` | `DEFAULT_SKEW_TOLERANCE = 2500` | 偏斜容差，增大改善大间隙但对齐更慢 |
| `proximity_match` | `bool` | `false` | 按相似度尝试对齐剩余不匹配行 |
| `ignore` | `Vec<(DiffSide, LineRange)>` | `[]` | 与这些区间重叠的差异 section 标记为 `Importance::Ignored` |

此外提供 `validate(&self, left_len, right_len) -> Result<(), DiffError>` 校验锚点等长、单调递增、不重叠、在行数范围内。

**本节来源**
- [options.rs:141-200](file://engine/ai-core/src/options.rs#L141-L200)
- [options.rs:200-240](file://engine/ai-core/src/options.rs#L200-L240)

#### `DiffConfig`：构造与默认项合并

`DiffConfig` 是 P1 完整配置容器，字段为 `base: TextDiffOptions` + `importance: ImportanceOptions` + `manual: ManualAlignOptions`，全部 `Default`。

默认合并策略：

1. `base` 使用 `TextDiffOptions::default()`：`algo = Standard`、`whitespace = Significant`、`ignore_case = false`、`ignore_eol_style = true`、`inline = InlineOptions::default()`、`rules = RulesOptions::default()`。
2. `importance` 使用 `ImportanceOptions::default()`：除 `eol_style_unimportant = true`、`encoding_unimportant = true` 外其余 `false`。
3. `manual` 使用 `ManualAlignOptions::default()`：锚点/隔离/忽略为空列表，`skew_tolerance = DEFAULT_SKEW_TOLERANCE`，`proximity_match = false`。

在默认配置下（无重要性折叠、无手动锚点），`DiffConfig` 行为与 P0 `diff_text` **完全一致**。新增配置一律通过 `..Default::default()` 展开覆盖。

**本节来源**
- [options.rs:200-240](file://engine/ai-core/src/options.rs#L200-L240)

#### `TextDiffOptions`：全部字段

| 字段 | 类型 | 默认值 | 行为影响 |
| --- | --- | --- | --- |
| `algo` | `LineAlignAlgo` | `Standard` | 行对齐算法 |
| `whitespace` | `WhitespaceMode` | `Significant` | 空白三类语义 |
| `ignore_case` | `bool` | `false` | Unicode 简单大小写折叠 |
| `ignore_eol_style` | `bool` | `true` | 行尾风格不参与骨架比较 |
| `inline` | `InlineOptions` | `InlineOptions::default()` | 行内粒度/上限/超时 |
| `rules` | `crate::rules::RulesOptions` | `RulesOptions::default()` | 语法折叠（注释/字符串），缺省空 = 行为不变 |

注意 `ignore_eol_style` 的默认值与 `importance.eol_style_unimportant` 的关系：前者控制骨架键，后者控制重要性键；勾选 UI 中的「比较行尾」时应将两者都调为 `false`。

**本节来源**
- [options.rs:232-240](file://engine/ai-core/src/options.rs#L232-L240)

### `diff_text` 参数详解

| 参数 | 类型 | 含义 |
| --- | --- | --- |
| `left` | `&LineTable` | 左侧行表，来自待比较文本 |
| `right` | `&LineTable` | 右侧行表 |
| `opts` | `&TextDiffOptions` | 算法 + 骨架规范化 + 行内选项 |

返回值 `Result<DiffOutput, DiffError>`：`ok` 分支拿到 `DiffOutput { sections, summary }`，逐段 `for` 迭代即可消费。

内部实现：把 `opts` 拷贝进 `DiffConfig { base: opts.clone(), ..Default::default() }` 后交给 `diff_config`。

**本节来源**
- [lib.rs:110-125](file://engine/ai-core/src/lib.rs#L110-L125)

### `compare_key` 辅助

`compare_key<'a>(table: &'a LineTable, i: usize, opts: &TextDiffOptions) -> Cow<'a, str>` 是对 `LineTable::compare_key` 的薄包装，供外部测试兼容使用。它决定了 diff 实际比较的**规范化键**：

- `ignore_eol_style = true`（默认）：LF/CRLF/CR 风格不参与；但末行**有无**换行符始终参与（否则三向合并会丢侧）。
- `ignore_case = true`：Unicode 简单大小写折叠。
- `whitespace` 非 `Significant`：执行对应空白折叠。
- 当无需任何变换且正文不含 `\0` 时返回 `Cow::Borrowed`，零分配；否则走 `Cow::Owned`。

`LineEntry::compare_key` 在键中注入 EOF 标记（`\0{text.len()}:{eol_tag}`）以防止伪造 `none` 结尾。

**本节来源**
- [lib.rs:152-155](file://engine/ai-core/src/lib.rs#L152-L155)
- [lines.rs:200-260](file://engine/ai-core/src/lines.rs#L200-L260)
- [lines.rs:260-320](file://engine/ai-core/src/lines.rs#L260-L320)

### `diff_stream` 的流式迭代语义

`diff_stream` 的回调签名是 `&mut dyn FnMut(SectionEvent)`。其语义为：

1. 对 `keyed.output.sections` 顺序投递 `SectionEvent::Append(section)`；
2. 最后投递 `SectionEvent::Done(keyed.output.summary)`；
3. 返回 `Ok(keyed.output.summary)`。

对于 `Standard` 算法，实际的分块管线还会产出更丰富的 `Replace { span, with }` 与 `ImportanceUpdate` 事件：先交付粗粒度的 `Append`（占位），再以 `Replace` 精化，形成「先粗后细」的渐进交付（FR-BIG-001）。其他算法（Myers / Patience / Histogram）一次性交付。

消费者通常的做法是维护一个 `Vec<Section>` 或按 `SectionId` 索引，收到 `Append` 时追加、收到 `Replace` 时替换区间、收到 `Done` 时结束并消费 `DiffSummary`。

```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant Stream as "diff_stream"
    participant Pipeline as "pipeline::run_full"
    participant Consumer as "Sink 闭包"

    Caller->>Stream: diff_stream(left, right, opts, sink)
    Stream->>Pipeline: diff_config(left, right, cfg)
    Pipeline-->>Stream: KeyedDiffOutput
    Stream->>Consumer: SectionEvent::Append(s1)
    Stream->>Consumer: SectionEvent::Append(s2)
    Note over Consumer: Standard 可能后续投递 Replace/ImportanceUpdate
    Stream->>Consumer: SectionEvent::Done(summary)
    Stream-->>Caller: Ok(summary)
```

**图示来源**
- [lib.rs:135-151](file://engine/ai-core/src/lib.rs#L135-L151)
- [sections.rs:60-110](file://engine/ai-core/src/sections.rs#L60-L110)

### 错误类型

`DiffError` 定义在 `sections.rs`，由 `thiserror` 派生，仅有两种变体：

| 变体 | 触发条件 |
| --- | --- |
| `InvalidManualAnchor(String)` | 手动对齐锚点无效：区间不等长、不单调递增、重叠、越界（超出 `left_len` / `right_len`） |
| `InvalidEdit(String)` | 编辑区间无效（用于增量编辑场景） |

常见失败场景归因：

- **手动锚点非法**：`ManualAlignOptions::validate` 在 `left.start < prev_l`、`right.start < prev_r`（必须严格单调递增且不重叠）以及 `left.end > left_len` / `right.end > right_len` 时报错。
- **编辑区间越界**：`LineTable::replace_lines_entries` 对 `start <= end && end <= self.lines.len()` 使用 `assert!` 断言，越界直接 panic（这是内部不变式，外部应前置检查）。

关于「内存超限、文件过大截断」：`ai-core` 本身是纯函数 crate（`Cargo.toml` 注释明确标注「不依赖任何 IO / 协议 / 业务 crate」），**不实现内存预算拦截与文件大小截断**。相关的资源限额由上层 `ai-engine`（RPC 服务层）与 `ai-dir` 负责；`options.rs` 中体现到上限能力的仅有 `InlineOptions.max_line_chars`（行内 diff 长度上限，超限时跳过行内 diff 并置 `truncated = true`）与 `InlineOptions.timeout_ms`（行内超时降级）。

**本节来源**
- [sections.rs:130-145](file://engine/ai-core/src/sections.rs#L130-L145)
- [options.rs:200-240](file://engine/ai-core/src/options.rs#L200-L240)
- [lines.rs:200-230](file://engine/ai-core/src/lines.rs#L200-L230)
- [Cargo.toml:6-12](file://engine/ai-core/Cargo.toml#L6-L12)

## 依赖关系分析

`ai-core` 只依赖三个第三方 crate：`thiserror`（错误派生）、`imara-diff = 0.2.0`（Histogram 算法，git 同源）、`serde`/`serde_json`（格式持久化模型）、`image`（图片处理，带 `png`/`jpeg` 特性关闭）。

```mermaid
graph LR
    core["ai-core"]
    thiserror["thiserror"]
    imara["imara-diff"]
    serde["serde / serde_json"]
    image["image(png+jpeg)"]

    core --> thiserror
    core --> imara
    core --> serde
    core --> image
```

**图示来源**
- [Cargo.toml:6-21](file://engine/ai-core/Cargo.toml#L6-L21)

### 模块依赖链

```mermaid
flowchart TD
    LIB["lib.rs 入口"]
    OPTS["options.rs"]
    LINES["lines.rs"]
    SECTIONS["sections.rs"]
    PIPELINE["pipeline.rs"]
    KEYS["keys.rs"]
    PROGRESSIVE["progressive.rs"]
    RULES["rules.rs"]
    MYERS["myers"]
    PATIENCE["patience"]
    HISTOGRAM["histogram"]
    INLINE["inline.rs"]
    INC["incremental.rs"]

    LIB --> PIPELINE
    LIB --> OPTIONS
    LIB --> SECTIONS
    LIB --> LINES
    PIPELINE --> KEYS
    PIPELINE --> PROGRESSIVE
    PIPELINE --> SECTIONS
    SECTIONS --> MYERS
    KEYSLIB["keys.rs"] --> LINES
    KEYSLIB --> OPTS
    PROGRESSIVE --> MYERS
    PROGRESSIVE --> PATIENCE
    PROGRESSIVE --> HISTOGRAM
    INLINE --> OPTS
    INC --> LINES
```

**图示来源**
- [lib.rs:26-110](file://engine/ai-core/src/lib.rs#L26-L110)
- [lines.rs:1-20](file://engine/ai-core/src/lines.rs#L1-L20)
- [sections.rs:1-20](file://engine/ai-core/src/sections.rs#L1-L20)

### 与 ai-engine / ai-dir 的协作

| 方向 | 方式 |
| --- | --- |
| `ai-engine` → `ai-core` | 通过 RPC 封装 `ai-core` 的 `diff_text` / `diff_stream` / `merge3` / `report` 等接口，将 JSON 请求体映射为 `DiffConfig` / `TextDiffOptions` |
| `ai-dir` → `ai-core` | `ai-dir` 负责将文件字节解析为 `LineTable`（`LineTable::from_text`），再把 `&LineTable` 传入 `diff_text`；同时消费 `SectionEvent` 流推进 UI 渲染 |
| 协议桥接 | `ai-protocol` 中的 `TextDiffOptions` TS 绑定由 `ts_export` 自动生成，`ai-engine` 的 mapping 层按字段逐一赋值 |

`lib.rs` 头部注释明确指出：兼容性要求是「P0 入口 `diff_text` / `diff_stream` 签名不变；`TextDiffOptions` P0 字段集冻结，P1 新配置进 `DiffConfig`」。

**本节来源**
- [lib.rs:1-26](file://engine/ai-core/src/lib.rs#L1-L26)
- [Cargo.toml:6-21](file://engine/ai-core/Cargo.toml#L6-L21)

## 性能考量

| 维度 | 机制与建议 |
| --- | --- |
| 空间复杂度 | Myers 实现为线性空间分治；Standard 分块渐进可降低峰值占用 |
| 时间复杂度 | Myers O(ND)；Patience 在稀疏锚点场景更快；Histogram 对 git 风格更鲁棒 |
| 行内差异开销 | 默认单行上限 1000 字符、50ms 超时；超大行会被跳过以避免阻塞 |
| 键构造 | `compare_key` 在默认选项下返回 `Cow::Borrowed`，零分配；开启折叠后转 `Cow::Owned` |
| 流式输出 | `diff_stream` 按 section 批量投递，避免一次性持有一大图景 |
| 算法选择 | 大文件优先 `Standard`（分块渐进）以获得首帧；已知大插入/重复文本可用 `Myers`；代码类文本优先 `Patience` / `Histogram` |

**本节来源**
- [options.rs:58-100](file://engine/ai-core/src/options.rs#L58-L100)
- [options.rs:240-269](file://engine/ai-core/src/options.rs#L240-L269)
- [lines.rs:260-320](file://engine/ai-core/src/lines.rs#L260-L320)

## 故障排查指南

| 现象 | 可能原因 | 定位线索 |
| --- | --- | --- |
| `Err(InvalidManualAnchor(...))` | 锚点区间不等长 / 不单调 / 重叠 / 越界 | 检查 `ManualAlignOptions::validate` 的报错文案；确认 `left.end ≤ left_len` |
| 编辑区域抛 panic | `replace_lines_entries` 区间越界（`start <= end <= len` 断言失败） | 调用方需自行保证区间合法 |
| 行内 diff 未生效 | 行长度 ≥ `max_line_chars` 或耗时 ≥ `timeout_ms` | 查看 `InlineState` 与 `Truncated` 标志 |
| 空白/大小写未生效 | 未在 `TextDiffOptions` 或 `ImportanceOptions` 设置对应开关 | 注意二者作用于不同键（骨架键 vs 重要性键） |
| 行尾差异仍被当作相等 | `ignore_eol_style` 为 true 且未启用 EOF 标记差异 | 末行有无换行符仍视为差异（键中注入 EOF 标记） |
| 内存压力大 | 一次性持有整个 `LineTable` 或大文件全量 diff | 优先使用 `diff_stream` 分批消费 |

**本节来源**
- [options.rs:200-240](file://engine/ai-core/src/options.rs#L200-L240)
- [lines.rs:200-260](file://engine/ai-core/src/lines.rs#L200-L260)
- [sections.rs:130-145](file://engine/ai-core/src/sections.rs#L130-L145)

## 结论

`engine/ai-core/src/lib.rs` 与 `options.rs` 共同构成了 ai-compare 的 diff 核心对外契约：`lib.rs` 只提供三条稳定入口（`diff_text` / `diff_config` / `diff_stream`）与 `compare_key` 辅助，而所有行为变异都收敛在 `options.rs` 的配置层级中——`TextDiffOptions` 锁死 P0 骨架，`DiffConfig` 承接 P1 重要性模型与手动对齐扩展，`DiffSide`、`AlignAnchor`、`InlineOptions`、`ManualAlignOptions` 则细化到单个锚点、隔离区与行内粒度。

这套设计的收益是：

1. **向后兼容**：`TextDiffOptions` 字段集冻结，既有调用方只需 `..Default::default()`；
2. **可扩展**：P1 新增项统一进入 `DiffConfig`，默认配置与 P0 语义等价；
3. **可观测**：`SectionEvent` 流让 UI 能在超大输入下渐进渲染；
4. **清晰分层**：ai-core 专注纯算法，`ai-dir` / `ai-engine` 承担 I/O、映射与 RPC 职责。

需要留意的是，`ai-core` 不做内存与文件大小拦截——预算与截断策略属于上层责任，当前只有 `InlineOptions` 的行内尺寸与时延保护落在本 crate。

[本节为总结性内容，不分析具体源文件]

## 附录：Rust 调用示例路径

以下为三种调用形态对应的源码位置，可直接跳转阅读其内部行为与约束：

| 用途 | 代码片段指向 |
| --- | --- |
| 一次性 diff：纯文本对 → 差异行 | `lib.rs` 中 `diff_text` 实现：[lib.rs:110-125](file://engine/ai-core/src/lib.rs#L110-L125) |
| 构造与合并默认配置 | `lib.rs` 中 `DiffConfig { base: opts.clone(), ..Default::default() }` 两处实例化：<br>[lib.rs:113-117](file://engine/ai-core/src/lib.rs#L113-L117)、[lib.rs:139-142](file://engine/ai-core/src/lib.rs#L139-L142)<br>默认合并逻辑：[options.rs:200-240](file://engine/ai-core/src/options.rs#L200-L240) |
| 流式分批消费 | `diff_stream` 实现与 `SectionEvent` 枚举：<br>[lib.rs:135-151](file://engine/ai-core/src/lib.rs#L135-L151) <br>[sections.rs:60-110](file://engine/ai-core/src/sections.rs#L60-L110) |
| `TextDiffOptions` 全部字段 | [options.rs:232-240](file://engine/ai-core/src/options.rs#L232-L240) |
| `diff_config` 完整入口 | [lib.rs:127-134](file://engine/ai-core/src/lib.rs#L127-L134) |
| `LineTable` 构建与 `compare_key` | [lines.rs:30-120](file://engine/ai-core/src/lines.rs#L30-L120)、[lines.rs:260-320](file://engine/ai-core/src/lines.rs#L260-L320) |
| 算法选择策略（按大小与配置决定） | `LineAlignAlgo` 语义与 `pipeline::run_full` 分发：<br>[options.rs:14-40](file://engine/ai-core/src/options.rs#L14-L40)、[pipeline.rs](file://engine/ai-core/src/pipeline.rs) |
| 错误类型与验证 | [sections.rs:130-145](file://engine/ai-core/src/sections.rs#L130-L145)、[options.rs:200-240](file://engine/ai-core/src/options.rs#L200-L240) |