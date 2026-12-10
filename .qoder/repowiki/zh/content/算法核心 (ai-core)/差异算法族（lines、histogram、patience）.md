# 差异算法族（lines、histogram、patience）

<cite>
**本文档引用的文件**
- [lines.rs](file://engine/ai-core/src/lines.rs)
- [myers.rs](file://engine/ai-core/src/myers.rs)
- [histogram.rs](file://engine/ai-core/src/histogram.rs)
- [patience.rs](file://engine/ai-core/src/patience.rs)
- [pipeline.rs](file://engine/ai-core/src/pipeline.rs)
- [options.rs](file://engine/ai-core/src/options.rs)
- [lib.rs](file://engine/ai-core/src/lib.rs)
- [Cargo.toml](file://engine/ai-core/Cargo.toml)
- [pb05_algo_matrix.rs](file://engine/ai-core/benches/pb05_algo_matrix.rs)
- [sections.rs](file://engine/ai-core/src/sections.rs)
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
10. [附录](#附录)

## 简介

`ai-core` 的 `engine/ai-core` 子模块是一个纯函数式的文本差异计算库：它只做输入解析与计算，不访问文件系统、网络或 UI。本次文档聚焦其中「行级差异」这一关键链路——即把两段文本逐行拆分成规整的行序列后，如何找出最优的编辑脚本。

在仓库中，行级差异由四个层次组成：

- **行表示层**：`lines.rs` 负责按 `\n` / `\r\n` / `\r` 拆分文本、记录每行的行尾风格、生成可严格还原原文的 `LineTable`。
- **键构建层**：`keys.rs` 在空白、大小写、行尾、编码等语义上构造比较键（本系列文档不展开键的具体实现细节）。
- **行对齐引擎层**：`pipeline.rs` 根据 `LineAlignAlgo` 选择四种行级算法之一，并统一输出同一格式的 `RawOp` 序列。
- **差异结果层**：`sections.rs` 把相邻 `Delete` + `Insert` 合并为 `Change`，最终产出 UI 渲染用的 section 列表。

理解这条链路，就能回答以下问题：**为什么对“大块移动 / 重排”的代码，Standard / Patience / Histogram 比直接 Myers 更好？** `Myers` 只保证“操作数最少”，但不保证这些操作在人类眼中的语义一致性；而后面三种算法通过寻找更稳定的「锚点」（唯一行），避免把一段被整体复制粘贴的代码误判成“先删后增”。

## 项目结构

与本主题相关的源文件组织方式如下：

| 文件 | 职责 | 对外暴露的关键符号 |
|---|---|---|
| `lines.rs` | 行尾枚举、单行条目、行表与文本到行的转换 | `LineEnding`、`LineEntry`、`LineTable` |
| `myers.rs` | O(ND) 线性空间分治 Myer diff | `RawOp`、`diff_seq`、`diff_seq_deadline`、`coalesce_ops` |
| `histogram.rs` | 基于 `imara-diff` 直方图哈希的键级 diff | `diff_keys` |
| `patience.rs` | Patience Diff（LIS + patience sorting） | `diff_seq`、`unique_anchor_lis` |
| `pipeline.rs` | 算法路由、Standard 分块实现 | `route_keyed_diff`、`blocked_standard_ops` |
| `options.rs` | `LineAlignAlgo` 枚举及空白/导入选项 | `LineAlignAlgo::Standard / Myers / Patience / Histogram` |
| `lib.rs` | `myers`、`ops`、`LineAlignAlgo` 等再导出 | `pub use ...` |
| `sections.rs` | 从 `RawOp` 构造 section | `build_sections` |

```mermaid
flowchart TD
    A["原始文本"] --> B["LineTable::from_text<br/>按行尾拆分"]
    B --> C["keys 键化<br/>空白/大小写/行尾规范化"]
    C --> D["pipeline.route_keyed_diff<br/>按 LineAlignAlgo 分支"]
    D --> E1["Standard: unique_anchor_lis 分块 + 块内 Myers"]
    D --> E2["Myers: 一次性 diff_seq"]
    D --> E3["Patience: LIS 锚点 + 递归 + Myers 回退"]
    D --> E4["Histogram: 键串 intern → imara-diff → RawOp"]
    E1 --> F["coalesce_ops 规范化"]
    E2 --> F
    E3 --> F
    E4 --> F
    F --> G["sections.build_sections<br/>Equal/Delete/Insert → Section"]
    G --> H["报告 / 在线 diff / 三向合并"]
```

**图表来源**
- [lib.rs:31-41](file://engine/ai-core/src/lib.rs#L31-L41)
- [pipeline.rs:24-67](file://engine/ai-core/src/pipeline.rs#L24-L67)
- [options.rs:22-43](file://engine/ai-core/src/options.rs#L22-L43)

**本节来源**
- [lib.rs:29-48](file://engine/ai-core/src/lib.rs#L29-L48)
- [options.rs:22-43](file://engine/ai-core/src/options.rs#L22-L43)

## 核心组件

### LineTable：行尾保留的行视图

`LineTable` 是整条链路的输入载体，它同时保存两个信息：**行内容（不含换行符）** 和 **该行的换行风格**。这正是仓库文档 03 §6.1 要求的行为：`to_text` 必须能够严格还原原文，因此不能简单丢掉换行风格。

关键点：

- `from_text` 手工按字节扫描，依次识别 `\n`、`\r\n`、`\r`；末行若无换行则记为 `LineEnding::None`。
- `ends_with_eol` 仅由末行的 `ending` 决定，空表返回 false；`set_ends_with_eol` 通过 `dominant_eol` 取出现最频繁的换行风格来补齐末行换行，避免引入新的平台猜测。
- `replace_lines` 用于增量 diff 后的落盘替换，并在非空新内容前、旧行缺失换行时补主导换行风格。

```mermaid
classDiagram
    class LineEnding {
        +Lf
        +CrLf
        +Cr
        +None
        +as_str() string
    }
    class LineEntry {
        +string text
        +LineEnding ending
    }
    class LineTable {
        +Vec~LineEntry~ lines
        +from_text(text) LineTable
        +len() usize
        +is_empty() bool
        +line(i) &LineEntry
        +ends_with_eol() bool
        +set_ends_with_eol(has_eol) void
        +lines_range(start, end) &slice
        +iter() Iter
        +to_text() string
        +replace_lines(start, end, new_text) void
        +replace_lines_entries(start, end, entries) void
        -dominant_eol() LineEnding
    }
    LineTable o* LineEntry : "持有"
    LineEntry *-- LineEnding : "使用"
```

**图表来源**
- [lines.rs:13-16](file://engine/ai-core/src/lines.rs#L13-L16)
- [lines.rs:22-30](file://engine/ai-core/src/lines.rs#L22-L30)
- [lines.rs:32-39](file://engine/ai-core/src/lines.rs#L32-L39)

`LineTable` 本身不包含 trim/normalize 逻辑：trim、空白折叠、大小写折叠等操作由下游的键构建层负责，其目的是让比较键体现业务语义，而不是破坏原文还原能力。

**本节来源**
- [lines.rs:1-30](file://engine/ai-core/src/lines.rs#L1-L30)
- [lines.rs:41-120](file://engine/ai-core/src/lines.rs#L41-L120)

### RawOp：统一的差异原子操作

所有算法最终都向同一个抽象集合输出操作：`RawOp::Equal(k)`、`RawOp::Delete(k)`、`RawOp::Insert(k)`，参数均为**行数**而非字节偏移。这是“差异行格式统一化流程”的共同契约，也是 `sections.rs::build_sections` 与上层报告模块的唯一输入。

| 变体 | 含义 | 游标推进规则 |
|---|---|---|
| `Equal(k)` | 两侧各 `k` 行完全相等 | 两侧游标同步前进 `k` |
| `Delete(k)` | 左侧缺少 `k` 行（等价于“删除左侧 k 行”） | 左侧前进 `k`，右侧不动 |
| `Insert(k)` | 右侧多出 `k` 行（等价于“插入右侧 k 行”） | 左侧不动，右侧前进 `k` |

这比传统 diff 的 `(offset, length)` pair 更易流式消费：下游只需要维护两个游标，无需反向查找区间。

**本节来源**
- [myers.rs:12-16](file://engine/ai-core/src/myers.rs#L12-L16)
- [sections.rs:143-147](file://engine/ai-core/src/sections.rs#L143-L147)

## 架构总览

下图给出一次完整文本对比在 `ai-core` 内的数据流。重点在于：**算法选择发生在键序列之后，算法之间互不耦合**，它们共享 `RawOp` 语义与 `coalesce_ops` 规范化阶段。

```mermaid
graph TB
    subgraph "输入层"
        LT["LineTable<br/>from_text(...)"]
        K["键序列 a_keys / b_keys<br/>WhitespaceMode + ImportanceOptions"]
    end

    subgraph "算法路由"
        ROUTE["pipeline.route_keyed_diff<br/>match LineAlignAlgo"]
        STD["blocked_standard_ops<br/>Unique anchor LIS + block Myers"]
        MYERS["myers::diff_seq"]
        PAT["patience::diff_seq"]
        HIST["histogram::diff_keys"]
    end

    subgraph "标准化"
        COAL["coalesce_ops<br/>Swap Ins/Del then merge"]
    end

    subgraph "结果层"
        SEC["sections::build_sections"]
        OUTPUT["DiffOutput<br/>Section[] + Summary"]
    end

    LT --> K --> ROUTE
    ROUTE --> STD --> COAL
    ROUTE --> MYERS --> COAL
    ROUTE --> PAT --> COAL
    ROUTE --> HIST --> COAL
    COAL --> SEC --> OUTPUT
```

**图表来源**
- [pipeline.rs:24-67](file://engine/ai-core/src/pipeline.rs#L24-L67)
- [myers.rs:154-176](file://engine/ai-core/src/myers.rs#L154-L176)
- [sections.rs:143-147](file://engine/ai-core/src/sections.rs#L143-L147)

## 详细组件分析

### 行分割与规范化路径

#### 行拆分步骤

`LineTable::from_text` 的实现顺序为：

1. 以 `Vec<LineEntry>` 作为输出缓冲。
2. 按字节遍历：遇到 `\n` 直接结束上一行，记为 `Lf`；遇到 `\r` 时向前看一位，若下一个是 `\n` 则为 `CrLf` 且跳过两位，否则为 `Cr`。
3. 循环结束后若 `start < text.len()`，说明末尾还有一段未结束的文本，推入 `LineEnding::None`。
4. 空文本得到空表——注意这不同于“含一个空行”：`""` 的长度是 0，`"\n"` 才是 1 行。

#### 行尾修复策略

`dominant_eol` 在 `O(n)` 时间内统计 `Lf` / `CrLf` / `Cr` 三类计数，选择出现次数最多的那种；全表无换行则回退 `Lf`。`set_ends_with_eol` 只在末行 `ending == None` 时才真正改写，从而最小化写入面。

```mermaid
flowchart TD
    START(["from_text 入口"]) --> SCAN{"下一字节<br/>= \\n ?"}
    SCAN -->|是| PUSHLF["push text[start..i]<br/>ending=Lf"]
    PUSHLF --> INCN["i += 1"]
    SCAN -->|否| ISCR{"= \\r ?"}
    ISCR -->|是| LOOKAHEAD{"i+1 < len<br/>且 bytes[i+1] = \\n ?"}
    LOOKAHEAD -->|是| PUSHCRLF["ending=CrLf<br/>i+=1"]
    LOOKAHEAD -->|否| PUSHCR["ending=Cr"]
    PUSHCRLF --> PUSHROW["push text 片段"]
    PUSHCR --> PUSHROW
    PUSHROW --> ADJ["i 前进到下一 start"]
    INCN --> ADJ
    ADJ --> NEXT{"i < len ?"}
    NEXT -->|是| SCAN
    NEXT -->|否| TRAIL{"start < len ?"}
    TRAIL -->|是| PUSHTAIL["push text[start..]<br/>ending=None"]
    TRAIL -->|否| DONE(["返回 LineTable"])
    PUSHTAIL --> DONE
```

**图表来源**
- [lines.rs:41-100](file://engine/ai-core/src/lines.rs#L41-L100)

#### trim / normalize / compare_key 的职责边界

在当前的实现组织中，行表本身不做 trim 与 normalize。真正的归一化发生在键层（`keys.rs`）：调用方通过 `WhitespaceMode` 与 `ImportanceOptions` 指定哪些差异「不重要」。仓库文档 03 §6.1 明确规定，这种选择不改变行对齐骨架，只影响后续的重要性判定与可视化——因此行级对齐与视觉重要性是两个独立开关。

需要注意的一个易错点是 `None` 行尾：由于 `a\ n` 与 `a` 都是 1 行，比较时必须借助 `ends_with_eol` 显式表达这个信息，否则两端的行数会不一致。

**本节来源**
- [lines.rs:41-100](file://engine/ai-core/src/lines.rs#L41-L100)
- [lines.rs:121-160](file://engine/ai-core/src/lines.rs#L121-L160)
- [options.rs:88-110](file://engine/ai-core/src/options.rs#L88-L110)

### Myers O(ND) 行级 diff

#### 复杂度与内存保护

`myers.rs` 采用论文第 4b 节的线性空间分治描述。代码通过显式工作栈 `stack: Vec<Task>` 替代递归，从而消除深度爆炸风险；`middle_snake` 内部使用 V 数组按对角线索引，空间规模为 `O(N+M)`。时间复杂度为 `O((N+M)·D)`，其中 `D` 是编辑距离。

关键实现要点：

- `diff_seq` 只是对 `diff_seq_deadline(...)` 的薄封装，默认不提供 deadline。
- `diff_seq_deadline` 在每次进入子任务时检查时钟；过期则以「全删 + 全插」降级并置 `degraded`，保证退出路径始终合法。
- `middle_snake` 的 `max_d` 取自 `(n + m) / 2` 向上取整；当 `deadline.is_some()` 时按固定间隔巡检，摊销开销很小。
- `coalesce_ops` 执行两轮：第一轮把相邻的 `Insert` + `Delete` 交换成 `Delete` + `Insert`（因为二者互不相干，交换安全），第二轮合并同类型连续操作。这保证了 Change section 始终呈现为「先删后增」，符合 unified diff 惯例。

```mermaid
flowchart TD
    ENTRY(["diff_seq / diff_seq_deadline"]) --> STACK["初始化 stack 含 Range(0..n, 0..m)"]
    STACK --> POP{"弹出 Task"}
    POP -->|Range| PRE["扫描公共前缀 pre"]
    PRE --> POST["扫描公共后缀 suf<br/>压入 Eq(suf) 延后"]
    POST --> EMPTY{"剩余 n==0 && m==0 ?"}
    EMPTY -->|是| SKIP["无更多处理"]
    EMPTY -->|否| ONE{"仅一侧为空？"}
    ONE -->|是 INSERT|"push Ins(m)" / "push Del(n)" --> STACK
    ONE -->|否 MIDDLE| MID["middle_snake(...)"]
    MID --> GOOD{"x,y 均取得进展?"}
    GOOD -->|是| SPLIT["压入 left,right 两个 Range"]
    GOOD -->|否| FALLBACK["退化：Del(n)+Ins(m)<br/>必要时标记 degraded"]
    SPLIT --> STACK
    FALLBACK --> STACK
    POP -->|Eq| OUT1["out.push(Equal)"]
    POP -->|Ins| OUT2["out.push(Insert)"]
    POP -->|Del| OUT3["out.push(Delete)"]
    OUT1 --> STACK
    OUT2 --> STACK
    OUT3 --> STACK
    STACK --> FIN(["coalesce_ops(out)"])
```

**图表来源**
- [myers.rs:54-156](file://engine/ai-core/src/myers.rs#L54-L156)
- [myers.rs:159-176](file://engine/ai-core/src/myers.rs#L159-L176)

关于「最大回溯深度」：当前版本没有独立的 `MAX_BACKTRACK_DEPTH` 常量，而是用 **时间预算 + 理论退化守卫** 双重保护。`middle_snake` 的 `if !((x == 0 && y == 0) || (x == n && y == m))` 守卫保证了分割点一定收敛；若真的失败，退化为 `Del(n) + Ins(m)`。对于行内 diff 这类大输入场景，建议调用带 deadline 的版本并配合 `InlineOptions.timeout_ms`，超时部分降级为整行差异。

**本节来源**
- [myers.rs:1-12](file://engine/ai-core/src/myers.rs#L1-L12)
- [myers.rs:39-51](file://engine/ai-core/src/myers.rs#L39-L51)
- [myers.rs:54-156](file://engine/ai-core/src/myers.rs#L54-L156)
- [myers.rs:159-176](file://engine/ai-core/src/myers.rs#L159-L176)

### Histogram 算法

Histogram 是基于 git 同源实现的哈希直方图对齐，代码层面通过 `imara-diff` 0.2.0 crate 接入。仓库注释明确指出：`Algorithm::Histogram` 面向「人类可读」而非最小编辑序列，并且内置了对高重复 token 的 Myers 回退机制，因此不会出现二次方行为。

#### 核心流程

1. **键映射为共享 u32 id**：左右两侧各自遍历 `a`、`b`，用同一个 `HashMap<&str, u32>` 做字符串间置（intern）。这保证两侧的相等性语义与调用方的键保持一致，且 `num_tokens` 精确记录去重后的 Token 数量。
2. **运行 imara-diff 的直方图算法**：`Diff::compute_with(Algorithm::Histogram, &before, &after, num_tokens)`。
3. **hunks → RawOp**：遍历 hunks，计算 gap 并依次推入 `Equal` / `Delete` / `Insert`。
4. **尾部校验与 coalesce**：`rest_a == rest_b` 的 `debug_assert` 确保两侧覆盖完整，最后调用 `coalesce_ops` 完成规范化。

```mermaid
flowchart LR
    A["a 键序列"] --> INT_A["intern -> Token u32"]
    B["b 键序列"] --> INT_B["intern -> Token u32"]
    INT_A --> D1["Diff.compute_with(Histogram)"]
    INT_B --> D1
    D1 --> H["hunks()"]
    H --> GAP["gap = hunk.before.start - cur_a"]
    GAP --> RAW["push Equal(gap)<br/>Delete(d) / Insert(i)"]
    RAW --> END["coalesce_ops"]
```

**图表来源**
- [histogram.rs:22-75](file://engine/ai-core/src/histogram.rs#L22-L75)

#### 关键调优参数

虽然 `histogram.rs` 本身不暴露可调参数，但调用它的上游（`pipeline.rs`）在把 `&Cow<str>` 转为 `&str` 切片后再交给 `imara-diff`，这一步的输入质量完全取决于 `keys.rs` 产出的键：

- **key 粒度决定 hash_bits 敏感度**：如果键本身就是整行，hash 碰撞几乎不可能发生；如果键经过过度归一化（例如全部忽略大小写与空白），则相同 key 对应的实际文本可能不同，此时应依赖外层规则的 `ignore` 隔离而非降低精度。
- **高频 token 剪枝**：`imara-diff` 内部的直方图统计天然对高频 token 敏感；对全重复语料（如测试用例中的交替 `x` / `y`）走的是回退分支，因此不会产生 `O(n²)`。

**本节来源**
- [histogram.rs:1-25](file://engine/ai-core/src/histogram.rs#L1-L25)
- [histogram.rs:22-75](file://engine/ai-core/src/histogram.rs#L22-L75)
- [pipeline.rs:31-40](file://engine/ai-core/src/pipeline.rs#L31-L40)
- [Cargo.toml:12-18](file://engine/ai-core/Cargo.toml#L12-L18)

### Patience 算法

Patience Diff（Bram Cohen）的核心思想是：只有**两侧都只出现一次**的行才值得当作锚点。锚点一旦稳定，子问题就被切成若干小片，片内再用 Myers 解决。这样一段被整体搬移到新位置的代码不会变成“先删后增”，而会被识别为“中间插入了一大段”。

#### 主循环与任务栈

`diff_seq` 用 `stack: Vec<Task>` 模拟递归：

1. 初始压入 `Range(0, a.len(), 0, b.len())`。
2. 弹出 Range 后先裁剪公共前缀（立即输出 Equal），再裁剪公共后缀（压栈延迟输出——因为后缀必须在「中段」之后）。
3. 若无唯一锚点，退回 `myers::diff_seq`；若有锚点对 `(i, j)`，则按输出顺序把 `Range(prev_a .. i, prev_b .. j)` 与 `Eq(1)` 交替压入临时 `tasks`，再**逆序**压入主栈，从而弹出顺序就是输出顺序。
4. 最后对所有累积操作调用 `coalesce_ops`。

```mermaid
flowchart TD
    ENTRY(["diff_seq(a, b)"]) --> T1["stack=[Range(0,n,0,m)]"]
    T1 --> LOOP{"stack 非空？"}
    LOOP -->|是| POPT["弹出 Task"]
    POPT --> EQTASK{"Task::Eq(len) ?"}
    EQTASK -->|是| OEQ["out.push(Equal(len))"]
    EQTASK -->|否| RGET["Range(a0,a1,b0,b1)"]
    RGET --> PRE["裁剪公共前缀 pre"]
    PRE --> SUF["裁剪公共后缀 suf<br/>stack.push(Eq(suf))"]
    SUF --> EMPTY2{"n==0 && m==0 ?"}
    EMPTY2 -->|是| DONE2["继续"]
    EMPTY2 -->|否| INSDEL{"n==0 ?"}
    INSDEL -->|是| ADDINS["push Insert(m)"]
    INSDEL -->|否|MDEL{"m==0 ?"}
    MDEL -->|是| ADDDEL["push Delete(n)"]
    MDEL -->|否| ANCHOR["unique_anchor_lis(...)"]
    ANCHOR --> HASANCHOR{"有锚点？"}
    HASANCHOR -->|否| RETMYERS["out.extend(myers::diff_seq(segment))"]
    HASANCHOR -->|是| PART["按锚点对生成 tasks 并逆序压栈"]
    ADDINS --> LOOP
    ADDDEL --> LOOP
    RETMYERS --> LOOP
    PART --> LOOP
    LOOP -->|否| FINAL["coalesce_ops(out)"]
    OEQ --> LOOP
    FINAL --> EXIT(["返回 ops"])
```

**图表来源**
- [patience.rs:28-116](file://engine/ai-core/src/patience.rs#L28-L116)

#### 锚点筛选与 LIS

`unique_anchor_lis` 是 patience 的过滤核心：

1. 分别对 `a` 与 `b` 做一次 `HashMap<T, u32>` 计数，`O(K)`。
2. 提取 `b` 中计数为 1 的行及其下标 → `pos_b`。
3. 扫描 `a`，收集 `count_a[line]==1` 且存在于 `pos_b` 的行，形成候选 `(a_idx, b_idx)`。
4. 对候选按 `b_idx` 做 **严格递增的最长递增子序列**：使用 `pile_top` + `pile_idx` + `back` 指针，每个候选执行 `partition_point` 二分查找（`O(log K)`），总时间 `O(K log K)`。
5. 从最后一个 pile 项回溯，得到有序锚点对；结果为空时返回 `None`，调用方即退回 Myers。

这意味着 patience 的最坏时间复杂度是 `O(K log K) + O(D·(n+m))`：LIS 部分与回退的 Myers 部分相加。在代码里，LIS 的 `back` 指针实现了“带回溯的重构”，这是 patience 相比普通 LCS 更省内存的原因。

```mermaid
flowchart TD
    AIN["a 子段"] --> CA["count_a 计数 O(K)"]
    BIN["b 子段"] --> CB["count_b 计数 O(K)"]
    CB --> POSB["pos_b: 仅 count_b==1 的行 -> idx"]
    CA --> CAND["candidates: a 中唯一且在 b 中也唯一"]
    POSB --> CAND
    CAND --> LIS["pile_top / pile_idx / back<br/>partition_point 二分 O(K log K)"]
    LIS --> BACKTRACE["回溯 back 重建 LIS"]
    BACKTRACE --> RETURN{"非空？"}
    RETURN -->|是| PAIRS["返回 (a_idx, b_idx) 对"]
    RETURN -->|否| NONE["返回 None → 调用方回退 Myers"]
```

**图表来源**
- [patience.rs:118-186](file://engine/ai-core/src/patience.rs#L118-L186)

**本节来源**
- [patience.rs:1-25](file://engine/ai-core/src/patience.rs#L1-L25)
- [patience.rs:28-116](file://engine/ai-core/src/patience.rs#L28-L116)
- [patience.rs:118-186](file://engine/ai-core/src/patience.rs#L118-L186)

### 三种算法的选择条件与性能对比

#### 选择条件

`LineAlignAlgo` 定义在 `options.rs`，并通过 `pipeline.rs` 的 `route_keyed_diff` 分发：

- **`Standard`**：先在整份键上做一次 `unique_anchor_lis`（patience 的唯一锚点 LIS），把键序列切分成多个块；每个块内部再单独跑一次 `myers::diff_seq`。好处是块可以渐进交付（配合 `ProgressiveDiffer`），适合大文件的分块渲染。
- **`Myers`**：一次性 `myers::diff_seq`，适合「大插入、大量重复文本」的场景，匹配更一致。
- **`Patience`**：完整的 patience 递归，直到锚点稀少时才回退 Myers，适合包含大块移动 / 重排的源码文件。
- **`Histogram`**：走 imara-diff 的直方图哈希，强调「人类可读」的对齐效果。

`Standard` 与 `Patience` 的差异在于：**Standard 只做一层锚点分块，然后每个块都用 Myers 解；Patience 是递归地、在每个子问题上都尝试找锚点**。当锚点稀疏时，Patience 能进一步缩小子问题规模。

```mermaid
flowchart LR
    KEY["键序列 a_keys, b_keys"] --> SEL{"LineAlignAlgo ?"}
    SEL -->|Standard| STDB["blocked_standard_ops<br/>一次 unique_anchor_lis 切块"]
    SEL -->|Myers| MRS["myers::diff_seq 一次性"]
    SEL -->|Patience| PTS["patience::diff_seq<br/>递归 LIS 锚点"]
    SEL -->|Histogram| HGK["histogram::diff_keys<br/>Token intern + imara-diff"]
    STDB --> OUT["统一 RawOp"]
    MRS --> OUT
    PTS --> OUT
    HGK --> OUT
```

**图表来源**
- [options.rs:22-43](file://engine/ai-core/src/options.rs#L22-L43)
- [pipeline.rs:24-67](file://engine/ai-core/src/pipeline.rs#L24-L67)

#### PB-05 基准矩阵

`pb05_algo_matrix.rs` 构造了 `200_000` 行、约 10MB 的两侧文本：每 1000 行跳 1 行（对应相对删除），每 1000 行中的第 500 行执行插入、每 500 行中的第 250 行执行修改，总体编辑密度约 0.4%（`D ≈ 1.6k`）。基准对四种算法各预热 1 次、计时 3 次取最优，输出形如：

```
PB-05 | text-diff | corpus=200k-lines(~10MB) | algo=myers     | best=XXX.X ms | YYYYYYY 行/s | sections=N | 预热校验 sections=M | 达标线(整链路): 800ms/2000ms
```

达标线来自 PB-报表规范：整条链路在 10MB/20 万行场景下理想 800ms、可接受 2s；本基准测量的是其中「行级 diff」这一段，属于总预算的一部分。

基准显示的主要特征是：由于编辑密度很低，`D` 远小于 `N`，因此 Myers 的 `O((N+M)D)` 路径表现很稳；而 `Standard` 与 `Patience` 的额外锚点扫描开销通常低于其在重复场景下的收益，具体优劣需以真实语料为准。

| 算法 | 时间特性 | 适用场景 | 返回值 |
|---|---|---|---|
| Standard | `O((N+M)D)` × 块数；块越小越省内存 | 需要渐进渲染的大文件；有大量重复块 | `RawOp[]` |
| Myers | 单次 `O((N+M)D)` | 大插入 / 大量重复文本；追求一致行为 | `RawOp[]` |
| Patience | `O(K log K)` 锚点 LIS + 子问题 Myers | 大块移动 / 重排；希望减少 Change 块 | `RawOp[]` |
| Histogram | 直方图哈希 + 高重复 token 自动回退 Myers | 重视人类可读对齐；git 行为偏好者 | `RawOp[]` |

**本节来源**
- [pb05_algo_matrix.rs:1-98](file://engine/ai-core/benches/pb05_algo_matrix.rs#L1-L98)
- [pipeline.rs:24-67](file://engine/ai-core/src/pipeline.rs#L24-L67)
- [options.rs:22-43](file://engine/ai-core/src/options.rs#L22-L43)

### 算法返回的差异行格式统一化流程

统一化的核心环节在 `coalesce_ops`，它在三种算法路径上都被复用：

```mermaid
flowchart LR
    RAW["算法输出的 RawOp 序列"] --> SWAP["扫描相邻 Insert+Delete<br/>swap 为 Delete+Insert"]
    SWAP --> MERGE["扫描同类相邻元素<br/>合并长度字段"]
    MERGE --> CLEAN["已标准化的 Equal / Delete / Insert 序列"]
    CLEAN --> SEC["sections::build_sections"]
    SEC --> SECT["Section[] + DiffSummary"]
```

**图表来源**
- [myers.rs:159-176](file://engine/ai-core/src/myers.rs#L159-L176)
- [sections.rs:143-147](file://engine/ai-core/src/sections.rs#L143-L147)

统一化保证了无论调用哪条算法路径，下游的 section 构建、在线 diff 渲染、补丁应用都能建立在同一份契约之上。这也是 `lib.rs` 把 `coalesce_ops`、`diff_seq_deadline`、`RawOp` 一并 `pub use` 的原因。

**本节来源**
- [myers.rs:159-176](file://engine/ai-core/src/myers.rs#L159-L176)
- [lib.rs:75](file://engine/ai-core/src/lib.rs#L75)

### 各算法调用示例与参数调优建议

#### 调用路径示例

仓库中已经存在可直接参考的调用模式（不涉及具体代码内容，仅提供路径）：

- **标准一次性 diff**：见 `progressive.rs` 中直接调用 `myers::diff_seg` 的路径。
- **Patience 递归 diff**：见 `patience.rs` 的 `diff_seq`。
- **Histogram 键 diff**：见 `histogram.rs` 的 `diff_keys`，以及 `pipeline.rs` 中把 `&Cow<'_, str>` 转成 `&str` 切片的桥接处。
- **PB-05 四项对比**：见 `benches/pb05_algo_matrix.rs` 的 `run_algo` 与 `main`，展示如何组装 `DiffConfig` + `TextDiffOptions` 并按 `LineAlignAlgo` 逐项计时。

#### 推荐做法

| 关注点 | 建议 |
|---|---|
| `min_line_length` | 当前仓库未提供该参数；若目标是抑制短行的噪声差异，应通过 `keys.rs` 的键构建规则（如过滤掉过短的键或不重要的键）实现，而非修改 diff 内核 |
| `hash_bits` | 直方图哈希精度由 `imara-diff` 决定，当前 crate 未暴露 `hash_bits` 配置；如需更高精度，应提升 `keys.rs` 中的键区分度 |
| 行内 diff | 使用 `InlineOptions.max_line_chars`（默认 1000）与 `timeout_ms`（默认 50ms），超时后 Myers 会按 deadline 抢占并返回 `degraded` |
| 大文件 | 优先 `Standard` 配合 `ProgressiveDiffer`，或使用 `diff_seq_deadline` 控制单次最长耗时 |
| 大量重复 / 大插入 | `Myers` 是最稳妥的选择 |
| 源码大规模移动 / 重排 | `Patience` 通常能产生更少 Change 块；若锚点极少会自动退回 Myers |
| 想贴近 git 行为 | `Histogram` 的注释明确说明其行为对标 git，且对高重复 token 自动回退 |

**本节来源**
- [pb05_algo_matrix.rs:54-98](file://engine/ai-core/benches/pb05_algo_matrix.rs#L54-L98)
- [options.rs:68-105](file://engine/ai-core/src/options.rs#L68-L105)
- [myers.rs:39-51](file://engine/ai-core/src/myers.rs#L39-L51)

## 依赖关系分析

`ai-core` 刻意保持「纯算法 crate」定位，Cargo.toml 中仅声明了 `thiserror`、`imara-diff`、`serde`、`serde_json` 以及图像解码所需的最小化 `image` 功能。

```mermaid
graph TB
    CORE["ai-core"]
    THISERROR["thiserror"]
    IMD["imara-diff 0.2.0"]
    SERDE["serde / serde_json"]
    IMAGE["image 0.25.10"]

    CORE --> THISERROR
    CORE --> IMD
    CORE --> SERDE
    CORE --> IMAGE

    MDIFF["imara-diff 内部"]
    MDIFF --> MYERSR["内部 Myers 回退"]

    CORE -.->|间接| MDIFF
```

**图表来源**
- [Cargo.toml:12-18](file://engine/ai-core/Cargo.toml#L12-L18)

### 模块内耦合

`histogram.rs` 通过 `use crate::myers::{coalesce_ops, RawOp};` 直接依赖 `myers`；`patience.rs` 同样通过 `use crate::myers::{self, RawOp};` 依赖 `myers`；`pipeline.rs` 则是唯一的调度中心，同时引用 `myers` 与 `patience`。`progressive.rs`、`table.rs`、`hex.rs`、`report.rs`、`merge.rs`、`patch.rs`、`inline.rs` 等消费层依赖 `myers` 导出的 `coalesce_ops` 与 `diff_seq_deadline`。

不存在循环依赖：`myers` 不引用任何其它 `ai-core` 子模块；`patience` 只依赖 `myers`；`histogram` 也单向依赖 `myers`。这种设计意味着可以单独测试任意一种算法路径，而不必加载上层 pipeline。

**本节来源**
- [pipeline.rs:1-18](file://engine/ai-core/src/pipeline.rs#L1-L18)
- [histogram.rs:21-25](file://engine/ai-core/src/histogram.rs#L21-L25)
- [patience.rs:12-13](file://engine/ai-core/src/patience.rs#L12-L13)
- [lib.rs:38-41](file://engine/ai-core/src/lib.rs#L38-L41)

## 性能考量

1. **Myers 的空间上限受控于 `O(N+M)`**：使用 V 数组而非二维 DP 表，并通过显式 `stack` 消去递归，避免栈溢出。
2. **超时可降级**：`diff_seq_deadline` 允许在大行（行内 diff）场景下把超长子问题直接降级为「全删 + 全插」，确保 UI 不会被阻塞。
3. **Patience 的 LIS 开销可控**：每个候选做一次 `partition_point` 二分，整体 `O(K log K)`；在 `K` 接近 `min(N,M)` 时略高于 Myers 一次搜索，但换来更好的锚点稳定性。
4. **Histogram 的高重复安全**：`imara-diff` 在直方图统计失效时会走 Myers 回退，因此不会出现 `O(n²)`。
5. **PB-05 的预算视角**：整链路 20 万行目标 800ms–2000ms，行级 diff 只是其中一段；基准输出 `rows/s` 便于横向比对。

[本节为通用性能指导，不直接分析具体源码文件]

## 故障排查指南

| 现象 | 可能原因 | 排查建议 |
|---|---|---|
| 两端行数不等导致断言失败 | 行尾处理不一致，或 `ends_with_eol` 判断错误 | 先核对 `ends_with_eol` 与 `LineTable::from_text` 产生的末行 `LineEnding` |
| Histogram 的 `rest_a != rest_b` 触发 debug_assert | hunks 未完整覆盖尾部 | 检查 `a` / `b` 是否被提前截断；确认 `hunks()` 遍历顺序 |
| Patience 未找到锚点 | 两边全是重复行 | 属预期行为，已回退 Myers；若要改善，先调整 `keys.rs` 的键区分度 |
| 行内 diff 耗时过长 | `max_line_chars` 过大或超时关闭 | 设置 `InlineOptions.timeout_ms`，超时后会返回 `degraded` |
| 报告 sections 数异常 | `coalesce_ops` 合并结果不符合预期 | 在 `pipeline` 与 `sections` 之间打印 RawOp，确认相邻 Insert/Delete 已被 swap 并合并 |
| 直方图在高重复数据上卡慢 | 依赖的 `imara-diff` 版本 | 检查 Cargo.toml 锁定版本是否为 `0.2.0` |

**本节来源**
- [histogram.rs:63-75](file://engine/ai-core/src/histogram.rs#L63-L75)
- [patience.rs:118-124](file://engine/ai-core/src/patience.rs#L118-L124)
- [myers.rs:39-51](file://engine/ai-core/src/myers.rs#L39-L51)
- [myers.rs:159-176](file://engine/ai-core/src/myers.rs#L159-L176)
- [Cargo.toml:12-18](file://engine/ai-core/Cargo.toml#L12-L18)

## 结论

`ai-core` 的行级差异链路遵循「输入归一 → 键构建 → 算法选择 → 统一 RawOp → section 构建」的五段式结构。四种行对齐算法并非互相竞争的关系，而是针对不同语义偏好的工具集：`Standard` 侧重渐进渲染，`Myers` 追求一致性与低插入成本，`Patience` 利用唯一锚点与 LIS 提升大块移动的可读性，`Histogram` 则贴近 git 的直方图对齐习惯并自带高重复安全网。

值得注意的是，仓库目前并未暴露 `min_line_length` 或 `hash_bits` 这类细粒度开关——这既是限制，也是一种保护：参数集中在 `keys.rs` 与 `options.rs` 的语义层，让行为更容易审计。未来新增差异相关开关时，应延续这一原则：放在独立结构体中，不要修改 `TextDiffOptions` 已有字段。

## 附录

### 算法复杂度速查

| 算法 | 时间 | 空间 | 回退策略 |
|---|---|---|---|
| Standard | `O((N+M)D) × 块数` | `O(N+M)` | 无 |
| Myers | `O((N+M)D)` | `O(N+M)` | 退化时 `Del(n)+Ins(m)` |
| Patience | `O(K log K) + 子问题 Myers` | `O(K log K)` | 无唯一锚点时退回 Myers |
| Histogram | 直方图哈希 + 可选 Myers 回退 | 取决于 `imara-diff` | 高重复 token 自动回退 |

### 关键函数清单

| 函数 | 所在文件 | 作用 |
|---|---|---|
| `LineTable::from_text` | `lines.rs` | 文本 → 行表 |
| `LineTable::to_text` | `lines.rs` | 行表 → 严格还原原文 |
| `myers::diff_seq` | `myers.rs` | 一次性行级 diff |
| `myers::diff_seq_deadline` | `myers.rs` | 带超时占抢的 diff |
| `myers::coalesce_ops` | `myers.rs` | Swap 并合并 RawOp |
| `histogram::diff_keys` | `histogram.rs` | 键序列 → RawOp |
| `patience::diff_seq` | `patience.rs` | patience 递归 diff |
| `patience::unique_anchor_lis` | `patience.rs` | 唯一锚点 + 严格递增 LIS |
| `pipeline::route_keyed_diff` | `pipeline.rs` | 按 `LineAlignAlgo` 分派 |
| `pipeline::blocked_standard_ops` | `pipeline.rs` | Standard 的分块实现 |
| `sections::build_sections` | `sections.rs` | RawOp → Section 序列 |

**本节来源**
- [lines.rs:41-100](file://engine/ai-core/src/lines.rs#L41-L100)
- [myers.rs:39-51](file://engine/ai-core/src/myers.rs#L39-L51)
- [myers.rs:154-176](file://engine/ai-core/src/myers.rs#L154-L176)
- [histogram.rs:22-75](file://engine/ai-core/src/histogram.rs#L22-L75)
- [patience.rs:28-116](file://engine/ai-core/src/patience.rs#L28-L116)
- [patience.rs:118-186](file://engine/ai-core/src/patience.rs#L118-L186)
- [pipeline.rs:24-67](file://engine/ai-core/src/pipeline.rs#L24-L67)
- [sections.rs:143-147](file://engine/ai-core/src/sections.rs#L143-L147)