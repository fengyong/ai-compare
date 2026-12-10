# 手动对齐与多形态比较（manual、merge、table、hex、picture）

<cite>
**本文引用的文件**   
- [lib.rs](file://engine/ai-core/src/lib.rs)
- [manual.rs](file://engine/ai-core/src/manual.rs)
- [merge.rs](file://engine/ai-core/src/merge.rs)
- [table.rs](file://engine/ai-core/src/table.rs)
- [hex.rs](file://engine/ai-core/src/hex.rs)
- [picture.rs](file://engine/ai-core/src/picture.rs)
- [formats.rs](file://engine/ai-core/src/formats.rs)
- [server.rs](file://engine/ai-engine/src/server.rs)
- [handlers.rs](file://engine/ai-engine/src/handlers.rs)
- [types.rs](file://engine/ai-protocol/src/types.rs)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [关键组件详解](#关键组件详解)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 引言

`engine/ai-core` 是 diff 工具链的核心算法库，采用「纯函数 + 无 IO」的 L2 设计原则：模块只读取行数组、字节流或元数据，不直接访问文件系统、网络或 UI。本次文档聚焦五类辅助对齐与多形态比较能力：

| 模块 | 职责 | 核心产出 |
| --- | --- | --- |
| `manual` | 手动对齐语义：从不对齐差异、接近度匹配 | 对行段 ops 做改写 / 拆分 |
| `merge` | 三向文本合并 base/l/r，冲突分类与决策输出 | `MergeModel` / 块序列 |
| `table` | 表格解析、列类型推断、行列对齐 | `TableData` 与行/单元格状态 |
| `hex` | 十六进制字节流比较、ASCII 侧栏 | `HexDiffModel`、`HexLineDto` 分页行 |
| `picture` | PNG/JPEG 像素级比对、差异区块聚合 | `PictureDiffResult` 与 `PictureBlockDto` |

这些模块通过 `lib.rs` 的 `pub use` 暴露给上层，并由引擎服务层把协议 DTO 转换为内部模型再回送结果。

## 项目结构

本次关注的源文件集中在 `engine/ai-core/src` 根目录下，按单一职责组织，没有使用子包目录：

```mermaid
graph TB
    A["engine/ai-core/src/lib.rs<br/>导出与公共入口"] --> B["manual.rs<br/>手动对齐"]
    A --> C["merge.rs<br/>三向合并"]
    A --> D["table.rs<br/>表格比较"]
    A --> E["hex.rs<br/>十六进制比较"]
    A --> F["picture.rs<br/>图片比较"]
    A --> G["formats.rs<br/>格式注册表与 line_classify"]
    H["engine/ai-engine/src/handlers.rs<br/>协议转换层"] --> A
    I["engine/ai-protocol/src/types.rs<br/>TS/RPC 传输模型"] --> H
    J["engine/ai-engine/src/server.rs<br/>RPC 路由"] --> H
```

该图仅展示源码模块之间的引用方向，不构成运行时调用栈；具体 RPC 调用路径见后续「架构总览」章节。

**图示来源**
- [lib.rs:1-156](file://engine/ai-core/src/lib.rs#L1-L156)
- [manual.rs:1-50](file://engine/ai-core/src/manual.rs#L1-L50)
- [merge.rs:1-60](file://engine/ai-core/src/merge.rs#L1-L60)
- [table.rs:1-30](file://engine/ai-core/src/table.rs#L1-L30)
- [hex.rs:1-30](file://engine/ai-core/src/hex.rs#L1-L30)
- [picture.rs:1-30](file://engine/ai-core/src/picture.rs#L1-L30)

`lib.rs` 同时完成模块可见性声明和对外 `pub use`：`formats`、`hex`、`table`、`picture`、`merge` 等模块全部作为 crate 公共 API 暴露，并在此处重新导出 `MergeChunk`、`MergeOptions`、`ConflictKind`、`MergeDecision`、`HexBlock`、`HexDiffModel`、`PictureDiffResult`、`parse_table`、`diff_bytes` 等关键类型。

**本节来源**
- [lib.rs:1-156](file://engine/ai-core/src/lib.rs#L1-L156)

## 核心组件

### 手动对齐：manual

`manual.rs` 实现 FR-TXT-011 描述的手动对齐语义，包含两个 `pub(crate)` 级别的主动改写器：

| 函数 | 触发条件 | 效果 |
| --- | --- | --- |
| `apply_never_align` | `SectionKind::Change` 且 `Importance::Important` | 拆为 Delete 与 Insert 两段，使重要差异不再被误判为 Change |
| `proximity_pass` | 相邻 `Delete(gap)` → `Equal` → `Insert(m)` 模式，`gap ≤ skew` | 对窗口重跑 Myers，新编辑量更低时才替换 |

`apply_never_align` 会原地消费原始 section 列表，构建新的 `out` 向量：当某节为重要的 Change 时，保留左侧区间并改为 Delete，同时追加一个 id 自增 1 的 Insert 节承载右侧区间；不重要 Change 原样保留。这样做的好处是让下游渲染与统计把「确实被删除的行」与「确实新增的行」当作两侧内容处理，避免 Change 节点中两列共享 row index 带来的显示混淆。

`proximity_pass` 在已 coalesce 的 `RawOp` 序列上扫描固定三步模式，把左右索引游标 `(ia, ib)` 与操作下标 `i` 同步推进。匹配到候选后构造 a、b 两侧窗口区间，用 `myers::diff_seq` 重新计算 diff，然后汇总所有 Non-equal 操作的长度得到 `new_cost`；仅当 `new_cost < old_cost` 才替换，否则保留原来的三步操作。这保证了接近度匹配只会改善对齐、不会引入更差的结果，满足「最小性不变」的预期。测试覆盖以下行为：

- 有共同子序列 `[c1,c2]` 时编辑量由 6 降至 4；
- 无收益时保持原 ops；
- 偏斜容差 `skew = 0` 且不捕获 gap 时跳过；
- `ManualAlignOptions::proximity_match` 接入完整管线后仍能正确重建右侧文本。

需要注意：`ManualAlignPair` 与 `TextManualAlignSpec` 不在 `manual.rs` 中定义，而是作为 RPC/TS 绑定出现在协议层，由引擎映射层把用户显式配对的 (left_line, right_line) 翻译为人工区间的强制锚点，再由 `pipeline` 的分段装配阶段生效。因此 manual.rs 提供的是「如何改写 diff 结果」的纯函数，而配对关系的加载属于协议与 pipeline 的职责。

**本节来源**
- [manual.rs:1-288](file://engine/ai-core/src/manual.rs#L1-L288)
- [lib.rs:40-156](file://engine/ai-core/src/lib.rs#L40-L156)

### 三向合并：merge

`merge.rs` 实现 Khanna–Kunal–Pierce 形式的经典 diff3：

1. base↔left、base↔right 分别做行级 diff，得到以 base 坐标表示的 hunk 序列；
2. 沿 base 坐标贪心合并两路 hunk，起始位置相接（起点 ≤ 当前区域终点）归入同一不稳定区域，区域之间由稳定行分隔；
3. 取三方切片 `(O, L, R)` 分类：

| 判定 | 结果 |
| --- | --- |
| L 键序列 == O | `RightOnly` |
| R 键序列 == O | `LeftOnly` |
| L == R ≠ O | `BothChanged` |
| 其他 | `Conflict` |
| 三方键序列全等 | `Stable` |

4. `conflict_window = Some(n)` 时，将彼此间隔不超过 n 行的 `LeftOnly`/`RightOnly` 聚合成一个大冲突块供审查。

模型方面：

| 类型 | 说明 |
| --- | --- |
| `FavorSide` | `Left` / `Right`，决定不重要冲突自动采用的受惠侧 |
| `ConflictDefault` | `TakeLeft` / `TakeRight` / `TakeBase` / `TakeLeftThenRight` / `TakeRightThenLeft` / `Marker` |
| `MarkerStyle` | `Merge`（git merge-file）与 `Diff3`（GNU diff3 -m）两种 marker 风格 |
| `ConflictKind` | `ModifyModify` / `DeleteModify` / `AddAdd` |
| `ConflictRow` | 左/右行号 + `unimportant` 标志 |
| `ConflictDetail` | 冲突类别、L↔R 行级子对齐、是否不重要冲突 |
| `MergeChunk` | 三方 `LineRange` + `ConflictDetail?` + `auto_decision?` |
| `MergeModel` | chunk 序列 + base/left/right 行计数 |

`merge3` 主流程维护 `(o, l, r)` 三个已消费行数游标以及 `(i, j)` 两个 hunk 下标：先找出下一个不稳定区域的起点，写入 `Stable` 区间；再扩张收集所有 base 区间相接的 hunk，通过 hunk 的 `side_len() - base_len()` 推算 left/right 膨胀量得到 L、R 区间，然后用 `keys_equal` 比较键序列得到 `origin`；只有 `Conflict` 才调用 `build_conflict_detail` 做 L↔R 子对齐与重要性键判定。末尾补充尾部稳定区后，依次执行：

- `apply_conflict_window`：合并近距 Only 冲突；
- `renumber`：把 id 重置为下标；
- `apply_auto_resolve`：按 `ignore_unimportant` 与 `favor` 填充 `auto_decision`；
- `debug_assert!(model.is_well_formed())`：校验三方行区间各自连续且完整划分全表。

`MergeModel` 还提供 `conflict_count`、`unresolved`、`unresolved_with(decisions)` 与 `is_well_formed`，其中 `unresolved_with` 用于把协议层传入的显式决策与自动决策区分开。

关于冲突决策 `MergeDecision`，它对应协议层的 `MergeDecisionDto`，取值包括 `TakeLeft`、`TakeRight`、`TakeBase`、`TakeLeftThenRight`、`TakeRightThenLeft` 以及 `Manual(Vec<String>)`。`Manual` 分支表示用户逐行编辑的输出形式，由 `synthesize` 根据 `SynthesizeOptions` 与 `UnresolvedPolicy` 合成最终输出，同时支持 conflict marker 模式输出与 `/force CVS` 风格的标记行。模块注释还指出与 GNU diff3 -m 的行为差异：当冲突位于文件末尾且末行无换行符时，GNU diff3 会把 marker 粘到内容行后，而本实现始终补齐换行，以保持与 git merge-file 一致的无换行语义。

**本节来源**
- [merge.rs:1-450](file://engine/ai-core/src/merge.rs#L1-L450)
- [lib.rs:60-95](file://engine/ai-core/src/lib.rs#L60-L95)

### 表格比较：table

`table.rs` 的目标是把原始文本变成带行列语义的数据集合，再做二维 diff。它遵循 P9 的纯函数约束：输入是字符串，输出是结构化数据，没有文件 IO。

主要能力分三层：

| 层次 | 内容 | 参考需求 |
| --- | --- | --- |
| 解析层 | RFC4180 CSV/TSV，引号嵌套、转义、CRLF/LF/裸 CR、BOM、空尾、真空白行 | FR-TBL-005 |
| 建模层 | 列名、宽松类型推断（Text/Number/Date）、列宽最大值 | FR-TBL-003 |
| 对齐层 | 列对齐 → 行键列匹配 → Myers 回退 → 偏斜容差补配 → 单元格 diff | FR-TBL-003、FR-TBL-004 |

`parse_table` 是一个单遍历字符机：进入引号字段后只在遇到未转义的结束引号时退出，期间逗号与换行都按字面保留；记录分隔符统一为 `\n`，并在读到 `\r\n` 时一起前移；`has_header = true` 时首行变为 `header`，其余成为 `rows`；若解析结束时仍处于 `in_quotes`，返回 `UnclosedQuote { line }`。解析后 `TableData.width()` 取 header 与数据行最大宽度，`cell(row, col)` 越界返回空串，`column_name(col)` 为空表头则生成 `Column N`。

列类型判断走宽松路线：`parse_number` 要求至少含一个 ASCII 数字且能完整解析为有限 `f64`，拒绝无穷与 NaN；`parse_date` 支持 `YYYY-MM-DD`、`YYYY/MM/DD`、`MM/DD/YYYY`、`DD.MM.YYYY` 四类格式并做月份 1..12、日期 1..31 的粗校验。

行对齐策略可配：

1. 若配置了键列集，先按键列值顺序配对重复出现项；
2. 键未命中的区域退回按 Myers 键对齐；
3. Myers 路径设置时间预算 `MYERS_ROWS_BUDGET_MS = 1000` 毫秒，超时退化成全删全插，避免引擎 worker 被冻结；
4. 无键时直接在行序对齐与位置对齐之间选择。

单元格状态复用 P1 的重要性键思路：空白三类、大小写差异可以标记为不重要；数值列预留了相差小于容差即判为相同的扩展点。最终输出表格 section 模型时，每行带有 same/changed/added/removed 类型，每个单元格携带独立的 status。

**本节来源**
- [table.rs:1-260](file://engine/ai-core/src/table.rs#L1-L260)

### 十六进制比较：hex

`hex.rs` 是典型的「按偏移分页消费」模型。它把任意字节流切分为相同/变化/插入/删除四类块，再向外暴露两个查询能力：

- `status_maps(&model)`：构建左右两张状态数组，下标就是字节偏移，值为 `Same` / `Changed` / `Inserted` / `Deleted`；
- `render_hex_lines(data, start_row, rows)`：每次拉取指定行窗口，行内固定 16 字节，十六进制列两位小写加空格分隔，非可打印 ASCII 输出点号。

对齐模式由 `HexAlignMode` 控制，`diff_bytes(left, right, opts)` 是主入口：

| 模式 | 策略 | 适用场景 |
| --- | --- | --- |
| `None` | 按较短长度逐字节比较 | 精确字节比较、短文件或快速预览 |
| `Fast` | 分块哈希粗对齐 + 块内逐字节精对齐，不感知插入删除 | 大文件 |
| `Full` | Fast 基础上非同区域走字节级 Myers | 插入/删除较复杂的二进制 |

`Full` 有两个保护开关：

- `FULL_REGION_MAX = 1 MiB`：单区域超过阈值降级为 Fast 的 `refine_pair` 等位对齐，防止 `O(ND)` 失控；
- `FULL_REFINE_BUDGET_MS = 1000`：整个分块对齐过程设置 deadline，`diff_seq_deadline` 失败时整体退化成交替的全删全插脚本，保证引擎仍能在约 1 秒内交付合法输出。

分块骨架 `diff_chunked` 先用 FNV-1a 64 位 hash 给每个 chunk 编号，对 hash 序列调 Myers；Equal 命中时用实际字节切片复核，防碰撞产生假同；非 Equal 段的连续删除+插入被合并为一个 region 交给 `refine_region`。`refine_region` 在满足 Full 且两侧都不超 1 MiB 时使用 `diff_seq_deadline(lb, rb)`，再按 `Equal/Delete/Insert` 操作把相邻 delete+insert 的最小部分识别为 Changed，多余尾部标记为 Deleted 或 Inserted；否则退化为 `refine_pair`。孤立删除区走 `emit_leftover`，孤立插入区走 `emit_rightover`。

`BlockBuilder.push` 在插入块之前检查：同 kind、左侧区间或两者都为空、且左右偏移连续时合并长度，这样同一颜色块在渲染时不会出现大量细碎段。

单元测试覆盖了 bytewise 末尾插入/删除语义、Full 模式下中段插入的 single-inserted-block、Fast 模式块内改、区块单调范围、`render_hex_lines` 的十六进制行长与 ASCII 映射、以及状态图全覆盖。

**本节来源**
- [hex.rs:1-550](file://engine/ai-core/src/hex.rs#L1-L550)
- [hex.rs:551-842](file://engine/ai-core/src/hex.rs#L551-L842)

### 图片比较：picture

`picture.rs` 实现图片对比的数据面，依赖 `image` crate。公开能力：

| 成员 | 作用 |
| --- | --- |
| `PictureDiffOptions` | `tolerance` 通道容差、`block` 差异聚合边长 |
| `decode_rgba(data)` | 内存解码为 `image::RgbaImage`，失败返回错误信息 |
| `diff_rgba(left, right, opts)` | 核心像素比较 |
| `diff_bytes(left, right, opts)` | 便捷包装：解码 + 比较 |

比较流程：

1. 画布宽高取 `max(left_width, right_width)` / `max(left_height, right_height)`；
2. `tolerance` 转为 i32，`block` 下限为 1；
3. 按 `blocks_x = width / block + ceil` 建立一维网格计数器；
4. 逐像素用 `get_pixel_checked` 安全采样：`(Some(l), Some(r))` 计算 RGBA 各通道绝对差，任一超过 tolerance 即计为差异；`(None, None)` 相同；一侧存在另一侧缺失也视为差异——这就是尺寸不一致时的左上对齐约定；
5. 差异累加到总像素数与对应 `block_counts[bi]`；
6. 扫描时只保留 `diff_ratio > 0` 的块，边界用 `block.min(width - bx)` 截断到画布边缘；
7. `similarity_pct` 按 `(total - diff) / total * 100` 计算并保留两位小数；空画布返回 100.0。

`PictureDiffResult.left_size` 与 `right_size` 用于告诉 UI 哪一侧发生尺寸变更，从而决定差异出现在右侧还是下侧边缘。相关协议 DTO 是 `PictureBlockDto`，其 x、y、w、h、diff_ratio 与 Rust 结构完全对应。

单元测试覆盖：相同图片 100% 相似、容差吸收噪声、固定 16x16 差异区落在 block=32 的特定网格、高度不足时缺失行全部计入差异、横纵维度不同时不生成 (1,1) 交叉格，以及 JPEG 编码往返。

**本节来源**
- [picture.rs:1-260](file://engine/ai-core/src/picture.rs#L1-L260)

## 架构总览

五个模块都是 no-IO 纯数据转换层，上层由 `engine/ai-engine` 负责把 JSON-RPC 参数映射到 ai-core 模型、调用算法、再把结果序列化回协议 DTO。

```mermaid
sequenceDiagram
    participant UI as "前端"
    participant Server as "AI Engine server"
    participant Handlers as "Handlers"
    participant Core as "ai_core"
    participant Protocol as "ai_protocol 传输模型"

    UI->>Server: "打开 hex / table / picture / merge / text 请求"
    Server->>Handlers: "转发到对应 handler"
    Handlers->>Protocol: "反序列化为 HexBytesParams / TableOpenParams<br/>PictureOpenParams / MergeOpenParams"
    Handlers->>Core: "调用 hex::diff_bytes / table::parse_table<br/>picture::diff_bytes / merge::merge3"
    Core-->>Handlers: "HexDiffModel / TableData / PictureDiffResult / MergeModel"
    Handlers->>Protocol: "转换为 HexLineDto / TableOpenResult<br/>PictureBlockDto / MergeOutput 系列"
    Protocol-->>Server: "JSON 响应"
    Server-->>UI: "分页行 / 区块 / 冲突列表"
```

**图示来源**
- [server.rs:140-160](file://engine/ai-engine/src/server.rs#L140-L160)
- [handlers.rs:2130-2200](file://engine/ai-engine/src/handlers.rs#L2130-L2200)
- [handlers.rs:2350-2370](file://engine/ai-engine/src/handlers.rs#L2350-L2370)
- [handlers.rs:2520-2550](file://engine/ai-engine/src/handlers.rs#L2520-L2550)
- [types.rs:2173-2250](file://engine/ai-protocol/src/types.rs#L2173-L2250)

协议层把 DTO 与 TS 类型解耦：`ai-protocol/src/types.rs` 是 Rust 传输模型，`ts_export.rs` 负责把需要暴露给前端的类型导出成 TypeScript；例如 `HexLineDto`、`PictureBlockDto`、`TableOpenParams`、`TableOpenResult` 都在导出清单中明确声明。UI 层的 `ui/src/protocol/generated/*` 由该清单生成。

**本节来源**
- [types.rs:1905-2250](file://engine/ai-protocol/src/types.rs#L1905-L2250)
- [handlers.rs:2130-2550](file://engine/ai-engine/src/handlers.rs#L2130-L2550)

## 关键组件详解

### 手动对齐：为何要显式配对行号

自动对齐在以下情况容易失败：

- 两列都有大量行但内容只是错位；
- Myers 找到局部最优解后，把本来应对齐的两组行判为独立删除/插入；
- Change 节点把两侧行捆绑在一起，显示为“一块修改”而不是“左侧删除 vs 右侧新增”。

`ManualAlignPair` 提供的解决方式是让用户声明：“左侧第 X 行应该等于右侧第 Y 行”，把这一对强关系加入 pipeline 的分段锚点。管道随后在重要 Change 区域上做 `apply_never_align` 拆分，并在 coalesce 之后运行 `proximity_pass` 做第二层接近度匹配。也就是说，显式配对解决的是「自动对齐根本找不到这对匹配」的情况，而接近度匹配优化的是「已经分成 Delete/Insert 但对行内容有重合」的情况。

推荐的工作流：

1. 打开普通文本比较会话；
2. 若某处 Change 明显被误判为整块，先在 `ManualAlignPair` 列表中添加一行；
3. 开启 `proximity_match` 让接近度匹配尝试降低剩余编辑量；
4. 用 `SectionKind::Equal` 数量确认 P 与 Q 之间的目标行已被拉平。

注意 `ManualAlignPair` 是配置型输入，`manual.rs` 不提供配对解析逻辑——它接受上游已经整理好的分段信息并只做 diff 结果的再平衡。

**本节来源**
- [manual.rs:1-288](file://engine/ai-core/src/manual.rs#L1-L288)
- [lib.rs:40-70](file://engine/ai-core/src/lib.rs#L40-L70)

### merge3 主循环与冲突分类

`merge3` 的控制流可以用下面的流程图表达：

```mermaid
flowchart TD
    Start(["进入 merge3"]) --> Hunks["base↔left / base↔right 两次 diff"]
    Hunks --> Init["初始化 o / l / r 与 hunk 下标 i / j"]
    Init --> NextP["取 next_a / next_b 的较小者作为 p"]
    NextP --> StableCheck{"p > o ?"}
    StableCheck -->|"是"| WriteStable["写入 Stable 区间<br/>base[ o..p ) 与左右各 d 行"]
    StableCheck -->|"否"| CollectHunks
    WriteStable --> CollectHunks["收集 base_start ≤ end 的所有 hunk"]
    CollectHunks --> Expand["按 side_len - base_len 算出 left / right 膨胀量"]
    Expand --> KeysEqual{"L==O / R==O / L==R ?"}
    KeysEqual -->|"三方相等"| OriginStable["ChunkOrigin::Stable"]
    KeysEqual -->|"L==O"| OriginRO["ChunkOrigin::RightOnly"]
    KeysEqual -->|"R==O"| OriginLO["ChunkOrigin::LeftOnly"]
    KeysEqual -->|"L==R"| OriginBoth["ChunkOrigin::BothChanged"]
    KeysEqual -->|"以上都不是"| OriginConflict["ChunkOrigin::Conflict"]
    OriginConflict --> BuildDetail["build_conflict_detail"]
    BuildDetail --> PushChunk["写入 MergeChunk"]
    OriginStable --> PushChunk
    OriginRO --> PushChunk
    OriginLO --> PushChunk
    OriginBoth --> PushChunk
    PushChunk --> More{"还有 hunk ?"}
    More -->|"是"| NextP
    More -->|"否"| TailStable{"o < base.len() ?"}
    TailStable -->|"是"| WriteTail["写入尾部稳定区"]
    TailStable -->|"否"| WindowMerge
    WriteTail --> WindowMerge["apply_conflict_window"]
    WindowMerge --> Renumber["renumber"]
    Renumber --> AutoResolve["apply_auto_resolve"]
    AutoResolve --> AssertWellFormed["is_well_formed"]
    AssertWellFormed --> End(["返回 MergeModel"])
```

**图示来源**
- [merge.rs:280-420](file://engine/ai-core/src/merge.rs#L280-L420)
- [merge.rs:430-450](file://engine/ai-core/src/merge.rs#L430-L450)

关键点在于 `end` 的扩张方式：只要 `dl[i].base_start <= end` 就继续往后扫，所以 base 坐标上的相邻不稳定 hunk 会被合进同一个区间，而中间的稳定行天然形成隔离边界。这也解释了为什么 `conflict_window` 只需按「稳定行数」限制：真正需要同步审查的 Only-Left / Only-Right 片段已经被稳定行隔开，窗口参数控制的是哪些隔离段值得合并到一起。

### hex 分页与字节偏移定位

hex 的视图消费模型是「引擎持有完整字节流 + 视窗查询」。一次打开文件后，引擎可以：

1. 计算 `HexDiffModel` 一次性保存；
2. 按需调用 `render_hex_lines(data, start_row, rows)` 获得 `HexLineDto` 分页；
3. 在滚动过程中更新 `start_row`，无需重新解析文件；
4. 用 `status_maps` 为每个字节着色，配合十六进制列渲染。

分页边界规则如下：

| 场景 | 行为 |
| --- | --- |
| `off >= data.len()` | 立即 `break`，返回空列表 |
| 末行不满 16 字节 | 不补零，`hex` 实际长度缩短 |
| 非 ASCII 控制字符 | ASCII 列输出 `.` |
| 16 字节以内 | hex 列不加末尾分隔空格 |
| 超出请求范围 | 提前停止，不浪费分配 |

`RenderHexLines` 与 `status_maps` 分开是有意的设计：前者是 UI 消费入口，后者面向内部状态查询。两者共享同一 `HexBlock` 语义，因此不会出现「界面看到 6 个 changed 而状态图只有 4 个」之类的偏差。

**本节来源**
- [hex.rs:550-720](file://engine/ai-core/src/hex.rs#L550-L720)
- [handlers.rs:2520-2550](file://engine/ai-engine/src/handlers.rs#L2520-L2550)
- [types.rs:2211-2250](file://engine/ai-protocol/src/types.rs#L2211-L2250)

### picture 差异区块聚合

图片比较不需要 diff 语义，而是像素级容差检测。由于像素矩阵可能很大，比较时并不生成全分辨率状态图，而是维护 `block_counts`：

```mermaid
flowchart LR
    A["左右 RGBA 画布"] --> B["画布宽高取 max"]
    B --> C["按 block 分块<br/>width / block 向上取整"]
    C --> D["逐像素 get_pixel_checked 采样"]
    D --> E{"任一通道差 > tolerance<br/>或一侧缺失？"}
    E -->|"是"| F["diff_pixels += 1<br/>grid[y/block][x/block] += 1"]
    E -->|"否"| G["跳过"]
    F --> H["过滤 diff_ratio == 0"]
    G --> H
    H --> I["PictureDiffResult.blocks"]
```

**图示来源**
- [picture.rs:55-160](file://engine/ai-core/src/picture.rs#L55-L160)

区块边界用 `block.min(...)` 向画布收缩，因此右下角的残缺块总是恰好贴合真实画布，不会泄漏负数长度。`similarity_pct` 对 `total_pixels == 0` 做了保护，避免除零。

### formats.rs 内置注册的关联方式

`formats.rs` 不是 diff 算法本身，而是决定「这个字节流该用哪种视图」：

| 关注点 | 说明 |
| --- | --- |
| `FormatViewKind` | `Text` / `Table` / `Hex` / `Picture` / `External` |
| 掩码 | `*` / `?` / `[...]` / `[!...]`，`*.*` 匹配任意文件名，句点结尾仅匹配无扩展名 |
| 内容嗅探 | shebang、魔数二进制、BOM/CRLF 容错 |
| 匹配优先级 | 列表中首个启用项胜出，被遮蔽的项红显 |
| 语法元素 | Text / Delimited / List / Column / RowTitle |
| `line_classify` | 把格式语法元素映射为重要性掩码 |

`line_classify` 是关键桥梁：它接收行文本与格式定义的语法元素，把“注释行”“字符串内容”“页标题行”等翻译成 importance key 阶段的折叠占位，然后走标准的空白、大小写、行尾折叠。这意味着表格、十六进制、图片之外的文本文件也可以借助 formats 的 grammar 控制哪些内容不应该被视为差异。

`FormatViewKind` 里的 `Table`、`Hex`、`Picture` 正是这三个比较模块的消费方；当某个文件的 mask 匹配到对应的 View 时，引擎侧 handler 才会调用 `table::parse_table`、`hex::render_hex_lines` 或 `picture::diff_bytes`。

**本节来源**
- [formats.rs:1-200](file://engine/ai-core/src/formats.rs#L1-L200)
- [handlers.rs:2130-2550](file://engine/ai-engine/src/handlers.rs#L2130-L2550)

## 依赖关系分析

```mermaid
graph TD
    CoreLib["ai_core::lib.rs"] --> Manual["manual"]
    CoreLib --> Merge["merge"]
    CoreLib --> Table["table"]
    CoreLib --> Hex["hex"]
    CoreLib --> Picture["picture"]
    CoreLib --> Formats["formats"]
    CoreLib --> Myers["myers"]
    CoreLib --> Sections["sections"]
    CoreLib --> Lines["lines"]
    CoreLib --> Options["options"]
    CoreLib --> Keys["keys"]
    Manual --> Myers
    Manual --> Sections
    Merge --> Myers
    Merge --> Lines
    Merge --> Keys
    Merge --> Options
    Merge --> Sections
    Table --> Myers
    Table --> Options
    Hex --> Myers
    Picture --> Image["image 图片库"]
    Server["engine/ai-engine::server"] --> Handlers["engine/ai-engine::handlers"]
    Handlers --> CoreLib
    Handlers --> Types["ai_protocol::types"]
```

**图示来源**
- [lib.rs:1-156](file://engine/ai-core/src/lib.rs#L1-L156)
- [merge.rs:1-60](file://engine/ai-core/src/merge.rs#L1-L60)
- [table.rs:1-30](file://engine/ai-core/src/table.rs#L1-L30)
- [hex.rs:1-30](file://engine/ai-core/src/hex.rs#L1-L30)
- [picture.rs:1-30](file://engine/ai-core/src/picture.rs#L1-L30)
- [server.rs:140-160](file://engine/ai-engine/src/server.rs#L140-L160)
- [handlers.rs:2130-2550](file://engine/ai-engine/src/handlers.rs#L2130-L2550)

依赖特征总结：

1. `manual`、`merge`、`table`、`hex` 都依赖 `myers` 的 diff 原语，区别只在操作粒度：行 / 分块 / 字节。
2. `merge` 额外依赖 `lines`、`keys`、`options`、`sections`，因为三向合并需要在规范化键空间做三路比较，再回到原文坐标。
3. `picture` 是唯一直接依赖第三方图像库的模块，不过它的 public 接口只暴露 `Vec<u8>` 与结构化结果，`String` 错误消息由调用方决定如何呈现。
4. 所有模块都没有互相引用，也没有环：`manual` 不引用 `merge`，`table` 不引用 `hex`，耦合点集中在 `lib.rs` 的 `pub use` 上。
5. `server.rs` 与 `handlers.rs` 构成唯一的外部桥接点，负责 `ai_protocol` 类型转换。

## 性能考量

| 模块 | 性能瓶颈 | 已有防护 | 建议 |
| --- | --- | --- | --- |
| `manual::proximity_pass` | 窗口重 diff 成本随窗口长度增大 | 仅在 `g ≤ skew` 且 `new_cost < old_cost` 时采纳 | 调优 `skew`，避免对超大窗口反复跑 Myers |
| `merge` | 三路 diff 与冲突细节构建 | 仅在 `Conflict` 时 `build_conflict_detail` | 大规模历史合并优先关闭不必要的重要行标注 |
| `table` | Myers 在最坏情况下 O(N²) | `MYERS_ROWS_BUDGET_MS = 1000` | 大表格先筛键列，必要时降低 `has_header` 的影响 |
| `hex` | `Full` 模式的大区域字节级 Myers | `FULL_REGION_MAX` 与 `FULL_REFINE_BUDGET_MS` | 随机数据会自动退化，不要强行关闭时间预算 |
| `picture` | 双重逐像素循环 | 块级聚合减少输出体积 | 调大 `block` 可以降低区块数，但不能掩盖真实差异 |

值得注意的是，三个模块都采用“时间兜底而非 panic”的统一策略：表格在 `MyersRowsBudgetMs` 内未完成时输出粗粒度全删全插，十六进制在 budget 耗尽时回退为交替脚本。这种一致性使得 UI 层面可以用“引擎超时”统一解释各种大文件的卡顿现象。

## 故障排查指南

| 现象 | 可能原因 | 排查位置 |
| --- | --- | --- |
| 重要 Change 显示成一对左右行，而不是同一段修改 | `apply_never_align` 把重要 Change 拆分成了 Delete+Insert，这是预期行为 | `manual.rs::apply_never_align` |
| 接近度匹配完全没有作用 | 间隙大于 `skew`，或重新 diff 后编辑量没有下降 | `proximity_pass` 的模式匹配与 cost 比较 |
| 三向合并把本该识别为 BothChanged 的情况报 Conflict | L 与 R 的键序列存在不可忽略的差异 | `merge3` 中的 `keys_equal` 与 `ConflictDetail` |
| 冲突窗口没有把相邻 Only 冲突合并 | 间隔的稳定行超过 `conflict_window` 配置 | `apply_conflict_window` |
| 十六进制视图中同一颜色块很碎 | 相邻同类别区间不连续，或被 `ByteRange` 偏移打断 | `BlockBuilder.push` 的合并条件 |
| 十六进制 ASCII 列出现很多点号 | 字节不是 0x20–0x7e | `render_hex_lines` 的 ASCII 映射 |
| 大文件中 `Full` 模式没有出现 Same 块 | deadline 过期触发降级 | `full_refine_degrades_on_expired_deadline` 用例与 `FULL_REFINE_BUDGET_MS` |
| 图片相似度为 100%，但视觉上有差别 | 差异通道差在 `tolerance` 以内 | `PictureDiffOptions.tolerance` |
| 图片尺寸不同导致下方整条都是差异 | 短侧缺失像素计为差异 | `diff_rgba` 的 `get_pixel_checked` 分支 |
| 表格解析报未闭合引号 | 数据里存在未转义的 `"` | `parse_table` 的 `UnclosedQuote` |
| 表格大文件卡住 | 键列缺少有效匹配，Myers 退化为 O(N²) | `MYERS_ROWS_BUDGET_MS` |

调试建议：先确认产物是否符合“区间连续且完备覆盖”的不变量。`merge::MergeModel::is_well_formed`、`hex` 中区块范围单调断言、`table` 的 `width()` 与 `row_count()` 都可以用来在测试层快速发现数据不一致。

## 结论

这五个模块共同构成 ai-core 的多形态比较底座，其设计有一致性的主线：

1. **输入始终是数据**：行表、字节流、字符串、RGBA 图像，不碰文件系统。
2. **对齐发生在合适的粒度**：行、块、字节、像素，越精细的粒度越需要成本上限。
3. **输出是可消费的模型**：section、chunk、block、state map、line window、diff result。
4. **协议与实现分离**：`ai-protocol` 承载 DTO，`ai-core` 专注算法，`ai-engine` 承担转换与调度。
5. **手动对齐只是第一道防线**：`ManualAlignPair` 解决自动对齐无法发现的问题，`apply_never_align` 修正语义，`proximity_pass` 做增量优化，三者组合覆盖「漏匹配」「误分组」「局部次优」三类常见缺陷。

未来如果需要扩展新的对比形态，推荐的接入方式是：在 `formats.rs` 注册 View、在 protocol 层增加 DTO 与导出条目、在 handlers 中编写转换、最后在 `lib.rs` 保持模块对外可见。这五个模块已经提供了足够清晰的边界，新增形态不会破坏现有 diff、merge、hex、table、picture 的职责。