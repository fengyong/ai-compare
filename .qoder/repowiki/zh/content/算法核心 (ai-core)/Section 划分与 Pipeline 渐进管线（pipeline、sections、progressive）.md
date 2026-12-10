# Section 划分与 Pipeline 渐进管线（pipeline、sections、progressive）

<cite>
**本文档引用的文件**
- [engine/ai-core/src/sections.rs](file://engine/ai-core/src/sections.rs)
- [engine/ai-core/src/pipeline.rs](file://engine/ai-core/src/pipeline.rs)
- [engine/ai-core/src/progressive.rs](file://engine/ai-core/src/progressive.rs)
- [ui/src/views/text-compare/textSession.ts](file://ui/src/views/text-compare/textSession.ts)
- [ui/src/protocol/generated/TextSectionsParams.ts](file://ui/src/protocol/generated/TextSectionsParams.ts)
- [ui/src/protocol/generated/TextSectionsResult.ts](file://ui/src/protocol/generated/TextSectionsResult.ts)
- [ui/src/protocol/generated/Section.ts](file://ui/src/protocol/generated/Section.ts)
- [ui/src/protocol/generated/SectionKind.ts](file://ui/src/protocol/generated/SectionKind.ts)
- [ui/src/protocol/generated/Importance.ts](file://ui/src/protocol/generated/Importance.ts)
- [ui/src/protocol/generated/ImportanceOptionsSpec.ts](file://ui/src/protocol/generated/ImportanceOptionsSpec.ts)
- [ui/src/protocol/generated/TextSectionEventKind.ts](file://ui/src/protocol/generated/TextSectionEventKind.ts)
- [ui/src/protocol/generated/TextSectionsNotification.ts](file://ui/src/protocol/generated/TextSectionsNotification.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心数据结构：Section、SectionKind 与 Importance](#核心数据结构sectionsectionkind-与-importance)
4. [Pipeline 分块装配管线](#pipeline-分块装配管线)
5. [Progressive 粗粒度占位到精化 Replace 状态机](#progressive-粗粒度占位到精化-replace-状态机)
6. [分批拉取与分页策略](#分批拉取与分页策略)
7. [UI 层 text-compare 的分页配合](#ui-层-text-compare-的分页配合)
8. [端到端调用时序](#端到端调用时序)
9. [依赖关系分析](#依赖关系分析)
10. [性能考量](#性能考量)
11. [疑难排查](#疑难排查)
12. [结论](#结论)

## 引言

`engine/ai-core` 的文本比较能力由三段协作构成：**`sections.rs` 定义不可变的 diff section 模型**；**`pipeline.rs` 提供按窗口运行的一次性装配管线，并决定 Standard 算法是否走渐进路径**；**`progressive.rs` 把一次完整 Standard diff 拆解成“先粗后细”的多轮事件流**。对外暴露的是 `text/open` 结果、`text/sections` 分页接口以及可选的 `text/sections` 推送通知。

该文档面向工程实现：以实际源文件为依据，说明每一组字段如何从 diff 骨架变成 UI 可消费的批次，以及为什么这样做能避免大文件首屏卡顿。

## 项目结构

```mermaid
graph TB
    subgraph "ai-core"
        sections["sections.rs<br/>Section / LineRange / DiffSummary"]
        pipeline["pipeline.rs<br/>run_range / run_full / blocked_standard_ops"]
        progressive["progressive.rs<br/>ProgressiveDiffer"]
    end

    subgraph "ui"
        params["TextSectionsParams<br/>offset / count / withKeys / importance"]
        result["TextSectionsResult<br/>total / hasMore / sections"]
        session["textSession.ts<br/>loadAllSections 滚动分页"]
        notification["TextSectionsNotification<br/>Append / Replace / ImportanceUpdate / Done"]
    end

    pipeline --> sections
    progressive --> pipeline
    progressive --> sections
    session --> params
    session --> result
    progressive --> notification
```

**图表来源**
- [engine/ai-core/src/sections.rs:1-120](file://engine/ai-core/src/sections.rs#L1-L120)
- [engine/ai-core/src/pipeline.rs:1-60](file://engine/ai-core/src/pipeline.rs#L1-L60)
- [engine/ai-core/src/progressive.rs:1-70](file://engine/ai-core/src/progressive.rs#L1-L70)
- [ui/src/views/text-compare/textSession.ts:1-40](file://ui/src/views/text-compare/textSession.ts#L1-L40)

**本节来源**
- [engine/ai-core/src/sections.rs:1-334](file://engine/ai-core/src/sections.rs#L1-L334)
- [engine/ai-core/src/pipeline.rs:1-512](file://engine/ai-core/src/pipeline.rs#L1-L512)
- [engine/ai-core/src/progressive.rs:1-604](file://engine/ai-core/src/progressive.rs#L1-L604)
- [ui/src/views/text-compare/textSession.ts:1-91](file://ui/src/views/text-compare/textSession.ts#L1-L91)

## 核心数据结构：Section、SectionKind 与 Importance

### Section 与 LineRange

`Section` 是不可变的结果模型：`id` 在同一 diff 内从 0 连续编号；`left` / `right` 是半开行区间 `[start, end)`；`kind` 表达左侧、右侧、双侧各自的情况；`important` 是重要性等级；`inline` 记录行内差异是否计算过。

`LineRange` 只提供 `new`、`len`（饱和减法）、`is_empty`。它不持有索引外的数据，因此可以被多次复用而不产生额外分配。

| 成员 | 类型 | 含义 |
|---|---|---|
| `id` | `SectionId = u32` | 同一 diff 中稳定、从 0 起连续的段编号 |
| `kind` | `SectionKind` | `Equal`、`Insert`、`Delete`、`Change` |
| `left` | `Option<LineRange>` | 左侧行区间；`Insert` 时为空 |
| `right` | `Option<LineRange>` | 右侧行区间；`Delete` 时为空 |
| `important` | `Importance` | P0 恒为 `Important`，P1 由规则系统重判 |
| `inline` | `InlineState` | `NotComputed` / `Partial` / `Full`，懒计算标记 |

**本节来源**
- [engine/ai-core/src/sections.rs:30-90](file://engine/ai-core/src/sections.rs#L30-L90)
- [ui/src/protocol/generated/Section.ts:1-10](file://ui/src/protocol/generated/Section.ts#L1-L10)

### SectionKind：Matched / Added / Deleted / Unchanged 的工程语义

Rust 侧使用 `Equal` / `Insert` / `Delete` / `Change`，TypeScript 协议侧等价映射为 `"equal"` / `"insert"` / `"delete"` / `"change"`。

| Rust | 协议字符串 | 工程语义 |
|---|---|---|
| `Equal` | `"equal"` | 两侧都有且内容相同；左右区间必须等长 |
| `Insert` | `"insert"` | 仅右侧有行 |
| `Delete` | `"delete"` | 仅左侧有行 |
| `Change` | `"change"` | 相邻 `Delete` + `Insert` 合并出的替换；左右区间长度可以不同 |

需要注意：仓库注释里使用的 “Matched / Added / Deleted / Unchanged” 描述在代码中表现为 `Equal / Insert / Delete / Change`。`Unchanged` 与 `Matched` 都对应 `Equal`。

**本节来源**
- [engine/ai-core/src/sections.rs:12-26](file://engine/ai-core/src/sections.rs#L12-L26)
- [engine/ai-core/src/sections.rs:201-230](file://engine/ai-core/src/sections.rs#L201-L230)
- [ui/src/protocol/generated/SectionKind.ts:1-6](file://ui/src/protocol/generated/SectionKind.ts#L1-L6)

### Importance：重要性等级及其判定边界

`Importance` 有三个取值：`Important`、`Unimportant`、`Ignored`。P0 阶段全部 section 初始化为 `Important`；真正的分级由 `keys::classify_sections` 完成，而 TypeScript 中的 `ImportanceOptionsSpec` 只影响“哪些差异特征不参与重要度判定”，不会改变 diff 骨架。

| 协议字段 | 默认语义 | 作用域 |
|---|---|---|
| `leadingWsUnimportant` | 控制前导空白是否降级 | 重要性重判 |
| `embeddedWsUnimportant` | 控制内嵌空白是否降级 | 重要性重判 |
| `trailingWsUnimportant` | 控制尾部空白是否降级 | 重要性重判 |
| `caseUnimportant` | 大小写差异是否降级 | 重要性重判 |
| `eolStyleUnimportant` | 行尾风格差异是否降级 | 重要性重判，缺省 true |
| `encodingUnimportant` | 编码差异是否降级 | 重要性重判，缺省 true |

`withKeys=true` 时，请求还允许返回窗口内差异行的逐行双键 `(raw, importance)`，作为 `Equal` section 之外的差异证据；它不参与 section 排序，只增加响应体积。

**本节来源**
- [engine/ai-core/src/sections.rs:16-20](file://engine/ai-core/src/sections.rs#L16-L20)
- [ui/src/protocol/generated/Importance.ts:1-6](file://ui/src/protocol/generated/Importance.ts#L1-L6)
- [ui/src/protocol/generated/ImportanceOptionsSpec.ts:1-18](file://ui/src/protocol/generated/ImportanceOptionsSpec.ts#L1-L18)
- [ui/src/protocol/generated/TextSectionsParams.ts:1-22](file://ui/src/protocol/generated/TextSectionsParams.ts#L1-L22)

### SectionEvent 与 DiffSummary

`DiffOutput` 是一次性产物：`sections` 向量 + `summary` 统计。`build_sections` 会做三件事——构建 section 向量、统一重编号、统计行数。

`SectionEvent` 是流式契约的根：

| 事件 | 触发时机 | 客户端行为 |
|---|---|---|
| `Append(Section)` | 粗粒度首次装配完成 | 追加到本地 section 列表 |
| `Replace { span, with }` | 某个粗粒度 block 精化完毕 | 用 `with` 原地替换 `[span.start, span.end]`，再重编号 |
| `ImportanceUpdate { ids, important }` | 用户修改了重要性选项 | 只改 `important`，不改 diff 骨架 |
| `Done(DiffSummary)` | 所有 block 精化完成 | 收起加载进度，更新统计栏 |

`DiffSummary` 统计段数与四类行数，便于状态栏显示变更总量而不用遍历所有 section。

**本节来源**
- [engine/ai-core/src/sections.rs:90-170](file://engine/ai-core/src/sections.rs#L90-L170)

## Pipeline 分块装配管线

`pipeline.rs` 的核心职责不是“生成 diff”，而是把 diff 算法输出统一为带全量坐标、已分类重要性、已合并相邻 `Equal`、已重编号的 `Vec<Section>`。

### Standard 的一次性 vs 渐进路径

`algo_ops` 根据配置选择具体算法；`Standard` 分支进入 `blocked_standard_ops`，即：先用 `patience::unique_anchor_lis` 找出唯一行锚点（相当于最长递增子序列），以锚点切分窗口，窗口内部用 Myers 对齐，最后 `coalesce_ops` 压缩。

`run_full` 是一个关键路由：当 `cfg.base.algo == LineAlignAlgo::Standard` 时，不走 `run_range`，而是交给 `ProgressiveDiffer::run_to_end` 同步跑完。这样对上层而言调用形式一致，但底层可以从“单次阻塞分配”切换为“多轮 poll”。

对于非 Standard 算法，`run_full` 走传统路径：一次性 `run_range((0, left.len()), (0, right.len()))`，重编号后打包为 `KeyedDiffOutput`。

```mermaid
flowchart TD
    Start(["run_full(left, right, cfg)"]) --> IsStandard{"base.algo 是 Standard ?"}
    IsStandard -->|"否"| RunRange["run_range((0,N),(0,M))"]
    IsStandard -->|"是"| Progressive["ProgressiveDiffer::run_to_end"]
    RunRange --> BuildKeyed["build_keyed_output()"]
    Progressive --> Coarse["coarse_events 构造粗粒度计划"]
    Coarse --> PollLoop["poll 循环精化各 block"]
    PollLoop --> Done["done 提交最终 summary"]
    Done --> BuildKeyed
    BuildKeyed --> End(["返回 KeyedDiffOutput"])
    PollLoop --> End
```

**图表来源**
- [engine/ai-core/src/pipeline.rs:270-305](file://engine/ai-core/src/pipeline.rs#L270-L305)
- [engine/ai-core/src/progressive.rs:390-430](file://engine/ai-core/src/progressive.rs#L390-L430)

### run_range：窗口内的标准装配流程

`run_range(left, right, cfg, lr, rr, manual_adjusted)` 输入输出都是**全量坐标**，这正是它可以被增量重算复用的原因。步骤如下：

1. 用 `window_anchors` 过滤出落在当前窗口内的手动对齐锚点，并转为局部坐标。
2. 用 `clip_ranges` 裁剪隔离区间到窗口内。
3. 通过 `keys_for_range` 提取键序列，并把隔离行替换为带侧标签与全量行号的全局哨兵，使其永不匹配。
4. 按锚点切分：锚点前一段 → 算法 diff → 插入锚点强制 section → 尾段。
5. 对每段执行 `algo_ops`，再通过 `build_section_vec` 转为 section，并加上窗口偏移恢复为全量坐标。
6. 调用 `keys::classify_sections` 进行重要性重判。
7. 若 `never_align_important` 则应用不对齐逻辑。
8. `merge_adjacent_equal` 合并相邻 `Equal`。
9. `renumber` 重新归零编号并产出 `DiffSummary`。

`run_range` 保证窗口内 section 左/右侧区间严格连续，且不会越界 `[lr, rr)`。同一段源码里的测试覆盖了“窗口中段结果与全量结果一致”这一性质。

**本节来源**
- [engine/ai-core/src/pipeline.rs:60-170](file://engine/ai-core/src/pipeline.rs#L60-L170)
- [engine/ai-core/src/pipeline.rs:170-270](file://engine/ai-core/src/pipeline.rs#L170-L270)
- [engine/ai-core/src/pipeline.rs:400-512](file://engine/ai-core/src/pipeline.rs#L400-L512)

### build_section_vec 与 Change 合并

`build_section_vec` 维护三个游标：左侧行号 `la`、右侧行号 `lr`、ops 下标 `i`，以及自增 `next_id`。它把 `myers::RawOp` 扫描为 `Section`，并处理两种规范化：

- `Equal(len)` 直接产出一个 `Equal`，左右各推进 `len`。
- `Delete(dlen)`：如果下一条是 `Insert`，则合并为 `Change`；否则为 `Delete`。
- `Insert(ilen)`：如果上一条是 `Delete`，则已经在上一步并入同一个 `Change`；否则单独生成 `Insert`。

这保证了“删除 + 插入”总呈现为一个 Change 段，使上层导航与高亮不必分别处理一对段。

`merge_adjacent_equal` 要求 `Equal` 区间严格连续：断言 `last.left.end == sec.left.start` 与右区间同样连续，然后扩展 `left` / `right`。这在分块装配之后尤为重要，因为多个块之间的边界可能原本是 `Equal`。

`renumber` 会把 `id` 重写为 0…n-1，同时重新统计各类段与行数量。因此所有下游 API —— 包括 `sections()`、`diffs`、`export` —— 看到的 `id` 都与下标一一对应。

**本节来源**
- [engine/ai-core/src/sections.rs:170-334](file://engine/ai-core/src/sections.rs#L170-L334)

## Progressive 粗粒度占位到精化 Replace 状态机

`ProgressiveDiffer` 的设计目标是：让 UI 在看到第一屏之前拿到可用的 coarse 骨架，随后再把每个粗 block 展开为真实 diff 片段。

### 构造时的粗粒度计划

`ProgressiveDiffer::new` 不执行任何行级 diff。它做四件事：

1. 校验 `manual`，防止锚点或隔离区间越界。
2. 获取两侧全量键序列（隔离行已被替换为全局哨兵）。
3. 用 `pipeline::window_anchors` 取得全量锚点，把两侧拆成若干 `Segment`。
4. 对每个 `Segment` 调用 `push_segment_items`，展开为三种 `PlanItem`：

| PlanItem | 是否精化 | 含义 |
|---|---|---|
| `Anchor(LineRange, LineRange)` | 否 | 手动锚点强制段 |
| `Run(LineRange, LineRange)` | 否 | 唯一锚点间的等值段 |
| `Block(usize)` | 是 | 需要后续逐块 diff 的区域 |

随后 `build_coarse` 把每种 `PlanItem` 翻译成一个 placeholder `Section`：

- `Anchor`：比较左右键是否完全相等，等于则 `Equal`，否则 `Change`。
- `Run`：固定为 `Equal`。
- `Block`：若左侧为空则是 `Insert`，右侧为空则是 `Delete`，否则为 `Change`。`left` / `right` 取空或对应的粗区间。

`item_sec_idx` 记录每个 plan item 在 `sections` 中的起始下标，使后续精化知道替换哪个位置。

```mermaid
stateDiagram-v2
    [*] --> New : "构造、裁剪、构建 plan"
    New --> CoarseBuilt : "build_coarse 生成 placeholder"
    CoarseBuilt --> EventsReady : "coarse_events 输出 Append 序列"
    EventsReady --> Polling : "poll 逐个 block 精化"
    Polling --> Replaced : "block 精化完成，emit Replace"
    Replaced --> Polling : "next_block += 1"
    Polling --> DoneReady : "blocks 耗尽"
    DoneReady --> Completed : "done 提交最终 summary"
    CoarseBuilt --> Completed : "run_to_end 无等待"
```

**图表来源**
- [engine/ai-core/src/progressive.rs:70-190](file://engine/ai-core/src/progressive.rs#L70-L190)
- [engine/ai-core/src/progressive.rs:190-260](file://engine/ai-core/src/progressive.rs#L190-L260)

### coarse_events 与 poll 的幂等性

`coarse_events` 是幂等的：第一次调用返回整个粗粒度 `Append` 列表，同时置 `coarse_emitted = true`；再次调用返回空数组。这使得调用方可以把“构造 → 拿粗段 → 后台 poll”写成安全顺序，即使 UI 先渲染再 poll 也不会重复入栈。

`poll` 每次处理一个 block，返回 0 条或 1 条 `Replace` 事件；返回 `None` 时表示所有 block 都已处理完。

### Replace 的事件拼装细节

单个 block 的精化步骤与一次性管线基本一致：

1. 用 `a_keys[bl.start..bl.end]` / `b_keys[br.start..br.end]` 取出块内键切片。
2. 执行 `myers::diff_seq`，必要时加 `proximity_pass`。
3. `build_section_vec` 转为临时 section，并用块起点坐标平移回全量坐标。
4. 块内重要性重判、应用 `never_align_important`、合并相邻 `Equal`。
5. **边界 Equal 吸收**：把精化结果最前端/最后端的 `Equal` 与前后已有的终态 `Equal` 合并。这一步保证精化不会产生相邻 `Equal` 造成视图抖动。
6. 如果精化后的形状与占位完全相同（段数、`kind`、左右区间、`important` 都一样），则**跳过事件**：不拼 `Replace`，也不改动 `sections`。这对“形变很小”的频繁编辑特别有利。
7. 否则用 `splice(sec_idx..sec_idx+1, refined)` 原地替换，再整体 `renumber`，并把 `item_sec_idx` 中位于该位置之后的条目平移 `delta = refined.len - 1`。
8. 若精炼结果为空，说明占位被前后 `Equal` 完全吸收，需移除对应 plan 项与其下标映射。
9. 返回 `Replace { span: (head_id, head_id), with }`。

`Done` 只在 `done()` 时生成，此时重新计算统计摘要。

**本节来源**
- [engine/ai-core/src/progressive.rs:170-410](file://engine/ai-core/src/progressive.rs#L170-L410)
- [engine/ai-core/src/progressive.rs:530-604](file://engine/ai-core/src/progressive.rs#L530-L604)

### push_segment_items：唯一锚点的块拆分规则

`push_segment_items(seg_a, seg_b)` 把一段键序列按 `unique_anchor_lis` 的结果展开：

- 若无锚点，则整段作为一个 `Block`。
- 若有锚点 `(i,j)`，把上一个锚点到当前锚点之间的区间当作 `Block`。
- 每个锚点自身是一个 `Run`；若下一个锚点紧接其后（前驱 `Run` 的 `end` 等于当前锚点前缀），则合并进同一个 `Run`。
- 末尾剩余区间也是 `Block`。

这就是“先粗”的具体体现：只有非等值锚点之间的区域才真正去 diff；等值段和手动锚点立即成为终态 section。

**本节来源**
- [engine/ai-core/src/progressive.rs:430-520](file://engine/ai-core/src/progressive.rs#L430-L520)

## 分批拉取与分页策略

### TextSectionsParams 与 TextSectionsResult

| 字段 | 类型 | 语义 |
|---|---|---|
| `sessionId` | string | 已打开会话 |
| `offset` | number | 0 起的起始段下标 |
| `count` | number | 本轮最大取回数量 |
| `withKeys` | boolean | 可选，附带窗口内差异行的双键证据 |
| `importance` | `ImportanceOptionsSpec` | 可选，只做重要性重判并推送 `ImportanceUpdate` |

响应包含：

| 字段 | 语义 |
|---|---|
| `sessionId` | 会话标识 |
| `offset` | 本次响应对应的 offset |
| `total` | 当前已知 total；后端可在全部精化完成后修正 |
| `hasMore` | 是否还有后续批次 |
| `sections` | 本批 section |
| `lineKeys` | `withKeys=true` 时的附加字段 |

由于 `sections` 的下标是稳定的 0…n-1，`offset` 可以直接作为 `sections[offset..]` 的起始切片，无需重新映射。

**本节来源**
- [ui/src/protocol/generated/TextSectionsParams.ts:1-22](file://ui/src/protocol/generated/TextSectionsParams.ts#L1-L22)
- [ui/src/protocol/generated/TextSectionsResult.ts:1-13](file://ui/src/protocol/generated/TextSectionsResult.ts#L1-L13)

### max_lines 与滚动阈值驱动的 pagination

UI 侧使用常量 `SECTIONS_CHUNK = 4000` 作为批量上限，并在 `loadAllSections` 中按 `offset` 循环追加。循环带双重保护：

1. `guard` 最多 10000 次迭代，防止服务器端 bug 导致的无限循环。
2. `!res.hasMore || res.sections.length === 0` 提前终止。

这意味着分页策略遵循以下顺序：

1. 服务端按 `count` 返回第一段。
2. 若 `hasMore=false` 或本批为空，停止。
3. 否则 `offset += 本批长度`，继续下一批。
4. `loadTextSession` 与 `loadTextSessionReuse` 并行发起 sections、左侧行内容、右侧行内容，谁先到不影响其余两项。

### 关于“段落重要性优先级排序”

需要明确：`build_sections` 与 `renumber` 的排序依据是 diff 操作在原文件中出现的前后顺序，而不是按重要性降序。`merge_adjacent_equal` 只会合并相邻的 `Equal`，不会交换其他段的相对位置。`classification` 只写入 `important` 字段，不移动段。

也就是说：

- **排序方向**：按原文件行序保持 stable。
- **可见性方向**：UI 可按 `important` 过滤，但引擎不负责重排。
- **统计口径**：`DiffSummary` 的四个行数累加与段类别计数基于 `kind` 与区间长度，不受排序变化影响。

若业务确实需要“重要段优先”的展示次序，应在 UI 层对 `sections` 做拷贝排序，不要假定引擎返回的顺序就是重要性排序。

**本节来源**
- [ui/src/views/text-compare/textSession.ts:30-91](file://ui/src/views/text-compare/textSession.ts#L30-L91)
- [engine/ai-core/src/sections.rs:140-334](file://engine/ai-core/src/sections.rs#L140-L334)
- [engine/ai-core/src/pipeline.rs:240-270](file://engine/ai-core/src/pipeline.rs#L240-L270)

## UI 层 text-compare 的分页配合

### open → sections → lines 的编排

`LoadedTextSession` 聚合了会话、左右行数、完整 `sections`、`summary`、两侧行内容以及生效编码。

`loadTextSession(opened, leftPath, rightPath)` 的职责是：

1. 取 `opened.sessionId`。
2. `Promise.all` 并发发起：
   - `loadAllSections(sessionId)` —— 以 `{offset=0, count=4000}` 循环拉满。
   - `engine.loadSideLines(sessionId, 'left', opened.leftLineCount, leftPath)`。
   - `engine.loadSideLines(sessionId, 'right', opened.rightLineCount, leftPath)`。
3. 组装 `LoadedTextSession`。

`loadTextSessionReuse(sessionId, leftPath, rightPath)` 用于 `openText` 报 `SESSION_EXISTS` 的场景：不重新 open，直接用已有 `sessionId` 拉 sections 与行内容，并通过 `summarizeSections(sections)` 重建统计，因为 `opened.summary` 不可用。

### 事件通知与增量更新

`TextSectionsNotification` 保留了对异步事件通道的向后兼容字段：

- 缺省（没有 `event`）= `Append`。
- `event="replace"` 时携带 `replacedSpan` 与 `with`。
- `event="importanceUpdate"` 时携带 `updatedIds` 与新的 `importance`。
- `event="done"` 表示全部 block 精化完成。
- `appended` / `done` / `summary` 始终存在，使旧负载字节级不变。

注意：P0 阶段引擎走请求/响应模式，这些通知字段是为协议稳定预留的空间；UI 应既能消费 `getTextSections` 的批量响应，也能消费通知流。

**本节来源**
- [ui/src/views/text-compare/textSession.ts:1-91](file://ui/src/views/text-compare/textSession.ts#L1-L91)
- [ui/src/protocol/generated/TextSectionsNotification.ts:1-40](file://ui/src/protocol/generated/TextSectionsNotification.ts#L1-L40)

## 端到端调用时序

```mermaid
sequenceDiagram
    participant UI as "text-compare 视图"
    participant Session as "loadTextSession / loadTextSessionReuse"
    participant Engine as "引擎服务端"
    participant Pipe as "pipeline.run_full"
    participant Prog as "ProgressiveDiffer"

    UI->>Session: 打开文本对比
    Session->>Engine: text/open
    Engine-->>Session: TextOpenResult(sessionId, 行数, 统计)
    Session->>Engine: getTextSections(offset=0, count=4000)
    Engine->>Pipe: 若 algo=Standard 则转调 progressive
    Pipe->>Prog: new 构造粗粒度计划
    Prog-->>Pipe: 无 diff，只有 plan
    Engine-->>Session: first batch with hasMore

    loop hasMore
      Session->>Engine: getTextSections(offset, 4000)
      Engine->>Prog: poll 逐个 block 精化
      Prog-->>Engine: Replace 事件链
      Engine-->>Session: next batch
    end

    Session-->>UI: LoadedTextSession 含 sections 与 side lines
```

**图表来源**
- [ui/src/views/text-compare/textSession.ts:45-91](file://ui/src/views/text-compare/textSession.ts#L45-L91)
- [engine/ai-core/src/pipeline.rs:270-305](file://engine/ai-core/src/pipeline.rs#L270-L305)
- [engine/ai-core/src/progressive.rs:190-260](file://engine/ai-core/src/progressive.rs#L190-L260)

## 依赖关系分析

```mermaid
classDiagram
    class Section {
        +u32 id
        +SectionKind kind
        +Option~LineRange~ left
        +Option~LineRange~ right
        +Importance important
        +InlineState inline
    }

    class LineRange {
        +u32 start
        +u32 end
        +new(start, end)
        +len()
        +is_empty()
    }

    class DiffSummary {
        +u32 section_count
        +u32 equal_sections
        +u32 insert_sections
        +u32 delete_sections
        +u32 change_sections
        +u32 equal_lines
        +u32 inserted_lines
        +u32 deleted_lines
    }

    class SectionEvent {
        +Append(Section)
        +Replace(span, with)
        +ImportanceUpdate(ids, important)
        +Done(summary)
    }

    class DiffOutput {
        +Vec~Section~ sections
        +DiffSummary summary
    }

    class ProgressiveDiffer {
        +left: LineTable
        +right: LineTable
        +plan: Vec~PlanItem~
        +items_sec_idx: Vec<usize>
        +blocks: Vec~(LineRange,LineRange)~
        +sections: Vec~Section~
        +coarse_events()
        +poll()
        +done()
        +run_to_end()
        +sections()
    }

    class Pipeline {
        +run_range(...)
        +run_full(...)
        +blocked_standard_ops(...)
    }

    Section --> LineRange : "引用"
    DiffOutput --> Section : "持有"
    DiffOutput --> DiffSummary : "统计"
    SectionEvent --> Section : "Append/Replace"
    SectionEvent --> DiffSummary : "Done"
    ProgressiveDiffer --> Section : "持有与精化"
    ProgressiveDiffer --> LineRange : "规划块区间"
    ProgressiveDiffer --> Pipeline : "调用 keys/anchors 工具"
    Pipeline --> Section : "产出"
```

**图表来源**
- [engine/ai-core/src/sections.rs:30-170](file://engine/ai-core/src/sections.rs#L30-L170)
- [engine/ai-core/src/pipeline.rs:1-305](file://engine/ai-core/src/pipeline.rs#L1-L305)
- [engine/ai-core/src/progressive.rs:70-260](file://engine/ai-core/src/progressive.rs#L70-L260)

**本节来源**
- [engine/ai-core/src/sections.rs:1-170](file://engine/ai-core/src/sections.rs#L1-L170)
- [engine/ai-core/src/pipeline.rs:1-305](file://engine/ai-core/src/pipeline.rs#L1-L305)
- [engine/ai-core/src/progressive.rs:70-260](file://engine/ai-core/src/progressive.rs#L70-L260)

## 性能考量

### 内存与零拷贝原则

1. **Section 本身不含行文本**  
   `Section` 只保存 `LineRange`、`Importance`、`InlineState` 与一行元信息。真正的行文本保存在 `LineTable` 中，由调用方持有。页面滚动或展开详情时再按 `left` / `right` 索引 `LineTable`，从而避免把全文复制到 diff 结果里。

2. **区间是值类型**  
   `LineRange` 是 Copy 结构体，`build_sections` 与 `merge_adjacent_equal` 可以按值搬运而无需 clone 行串。

3. **键序列共享引用**  
   `keys_for_range` 与渐进模型的 `a_keys` / `b_keys` 使用 `Cow<'_, str>`。比较键来自 `LineTable::compare_key`，同一 key 字符串可在多处被借用。

4. **block 内只截取键切片**  
   `poll` 用 `&self.a_keys[bl.start..bl.end]` 做函数参数切片，这是视图切片而非 clone。原始 `Vec` 仍由 `ProgressiveDiffer` 单点持有。

5. **原地 splice 与 renumber**  
   Replace 使用 `splice(sec_idx..sec_idx+1, refined)` 就地替换占位元素，只调整相邻元素的指针位移，不重建整表。

6. **形状相同时不发送 Replace**  
   若 `refined` 与占位完全相同，`poll` 直接 `continue`。这对高频编辑场景显著减少了序列化与 UI 重绘次数。

7. **相邻 Equal 预合并**  
   `merge_adjacent_equal` 在一次性与块内两条路径都被调用，避免 UI 因相邻 `Equal` 而出现多余的高亮闪烁。

8. **粗粒度先行避免浪费**  
   对于“大量相同内容”的文件，`push_segment_items` 把锚点间区域做成 `Run(=Equal)`，根本不需要 `poll`。只有真正变化的块才进入 Myers。

9. **分页容量限制首屏**  
   `SECTIONS_CHUNK = 4000` 限制单批响应大小；虽然 UI 目前会循环拉满，但协议 `hasMore` 与 `count` 允许更激进的按需滚动模型。

10. **Guard 防死循环**  
    `loadAllSections` 的 `guard++ < 10_000` 避免了服务器端 `hasMore` 错误导致的主线程长时间占用。

### 建议的按需扩展

- 当前 `textSession.ts` 的 `loadAllSections` 会在首轮请求拉满全部 sections。对超大型文件，更优方案是让 `offset` 跟随可视区滚动动态推进，在 `hasMore` 为真时再继续拉。
- `withKeys` 仅在确需证据时开启；它会使 `lineKeys` 随差异行数线性增长。
- 若需要“重要段优先”的展示，应在 UI 侧对 `sections` 的 shallow copy 排序，以保持引擎侧稳定顺序不变。

[本节为通用性能指导，不直接分析具体代码行，因此不附“本节来源”]

## 疑难排查

| 现象 | 可能原因 | 定位方式 |
|---|---|---|
| 同一份 diff 两次 `coarse_events` 只收到第一批 | 这是预期行为；`coarse_emitted` 置位后第二次返回空 | 检查是否在第一次调用后就期望再次得到全部粗段 |
| `poll` 未返回任何 `Replace` | block 内精化结果与占位形状一致；或者 block 已全部为空 | 检查差异是否与占位 `kind` / `left` / `right` / `important` 一致 |
| 锚点报错“无效的手动对齐锚点” | 锚点在窗口内不单调、左右区间不等长 | 使用 `InvalidManualAnchor` 消息中的 `left` / `right` 值核对 |
| section 区间不连续 | 窗口入口越界或被外部修改；调试器中断在非 `renumber` 之后 | 确认 `run_range` 或 `poll` 最后经过了 `renumber` |
| 统计的行数与实际不一致 | 混用了未经重编号的中间状态 | 使用 `diffs` / `done` 之后拿到的 `summary` |
| `total` 看起来偏小 | 全部 block 尚未精化，`total` 反映的是阶段性认知 | `done` / `ImportanceUpdate` 后才代表终态规模 |
| `Equal` 段被意外拉长 | 块内精化的首尾 `Equal` 被吸收到相邻终态 `Equal` | 这是 `poll` 的边界吸收逻辑，用于消除相邻 `Equal` |
| 变更没有出现在界面 | `important` 虽为 `Important`，但 UI 过滤掉了其他段 | 检查 UI 是否按 `important` 做了筛选 |
| 反复打开同一文件报 `SESSION_EXISTS` | 应走 `loadTextSessionReuse` | 该路径不再调用 `open`，改用已有 `sessionId` 拉取 |

**本节来源**
- [engine/ai-core/src/sections.rs:140-190](file://engine/ai-core/src/sections.rs#L140-L190)
- [engine/ai-core/src/pipeline.rs:100-170](file://engine/ai-core/src/pipeline.rs#L100-L170)
- [engine/ai-core/src/progressive.rs:260-410](file://engine/ai-core/src/progressive.rs#L260-L410)
- [ui/src/views/text-compare/textSession.ts:45-91](file://ui/src/views/text-compare/textSession.ts#L45-L91)

## 结论

这段机制的价值在于把“完整 diff + 全部行文”拆成三层可控成本：

1. **数据结构层**：`Section` / `LineRange` / `DiffSummary` 不包含行文本，靠 `LineRange` 的半开区间与稳定 `id` 建立轻量索引。
2. **装配层**：`pipeline.rs` 的 `run_range` 保证窗口、锚点、隔离、哨兵、重要性、不对齐、相邻 `Equal`、编号都在同一函数内收敛，使 `run_full`、增量重算与渐进流共用同一套规范。
3. **交付层**：`progressive.rs` 的 `new` 只做哈希 + LIS + 计划，不 diff 任何块；`coarse_events` 立刻给出可浏览骨架，`poll` 按块逐步 `Replace`，`done` 收口统计。

对调用方的约定可以概括为一句话：**先 `offset=0, count=4000` 获得可用骨架，再用 `hasMore` 驱动后续拉取；收到 `Replace` 时用 `span` 原地替换后再重编号；收到 `ImportanceUpdate` 只改 importance；`done` 后以 `summary.total` 为准。** 这套约定既让大文件的首屏尽可能早，也让后续编辑、重要性调整、滚动分页都能在不复制整份行文的条件下工作。