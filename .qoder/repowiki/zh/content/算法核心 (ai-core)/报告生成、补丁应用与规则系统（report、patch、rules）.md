# 报告生成、补丁应用与规则系统（report、patch、rules）

<cite>
**本文档引用的文件**
- [report.rs](file://engine/ai-core/src/report.rs)
- [patch.rs](file://engine/ai-core/src/patch.rs)
- [rules.rs](file://engine/ai-core/src/rules.rs)
- [handlers.rs](file://engine/ai-engine/src/handlers.rs)
- [types.rs](file://engine/ai-protocol/src/types.rs)
- [report_cmd.rs](file://cli/aic/src/report_cmd.rs)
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

该文档面向 `engine/ai-core` 中的三个子系统：**报告生成**、**补丁解析与应用**、**会话规则体系**。三者共同构成引擎向客户端提供“结果产出”“内容变更回写”和“差异重要度决策”的基础能力：

| 模块 | 主要职责 | 关键类型 | 协议衔接点 |
|---|---|---|---|
| 报告子系统 | 把上层提供的统一会话快照渲染为 HTML、XML、CSV、Tree、List、Stats、Summary、Patch、双栏、交错等多种格式 | `ReportSnapshot`、`ReportLayout`、`ReportOptions`、`ReportRenderer` | `ReportGenerateParams` / `ReportGenerateResult` |
| 补丁子系统 | 解析 unified diff/git patch，精确与模糊回退应用到目标文件，维护行号偏移与新/删态语义 | `ParsedPatch`、`PatchFile`、`apply_file` | `PatchApplyParams` / `PatchApplyResult` |
| 规则子系统 | 全局/类型默认/会话三层作用域合并得到生效比较规则，并驱动重要性折叠与空白/大小写/行尾开关 | `RuleSet`、`EffectiveRules`、`RulesOptions` | `RulesGetParams` / `RulesGetResult` / `RulesSetParams` / `RulesSetResult` |

这三个模块都遵循 L2 纯函数约定：除补丁的文件落盘抽象外，它们不直接持有 IO 句柄与时钟依赖，从而保证确定性输出和 golden 快照测试可重现。

[本节不分析具体源文件，无需引用来源]

## 项目结构

下图给出三个模块在引擎进程内的调用路径：CLI → AI Engine RPC Handler → ai-core → protocol 类型层。

```mermaid
graph TB
    CLI["aic CLI<br/>report_cmd.rs"] --> EngineRPC["AI Engine RPC 分发<br/>handlers::dispatch"]
    EngineRPC --> ReportHandler["report_generate"]
    EngineRPC --> PatchHandler["patch_apply"]
    EngineRPC --> RulesGetHandler["rules_get"]
    EngineRPC --> RulesSetHandler["rules_set"]
    ReportHandler --> CoreReport["ai-core report.rs"]
    PatchHandler --> CorePatch["ai-core patch.rs"]
    RulesGetHandler --> CoreRules["ai-core rules.rs"]
    RulesSetHandler --> CoreRules
    CoreReport --> ProtocolTypes["ai-protocol types.rs"]
    CorePatch --> ProtocolTypes
    CoreRules --> ProtocolTypes
```

**图表来源**
- [handlers.rs:100-150](file://engine/ai-engine/src/handlers.rs#L100-L150)
- [handlers.rs:2568-2580](file://engine/ai-engine/src/handlers.rs#L2568-L2580)
- [handlers.rs:3052-3146](file://engine/ai-engine/src/handlers.rs#L3052-L3146)
- [handlers.rs:3149-3157](file://engine/ai-engine/src/handlers.rs#L3149-L3157)
- [report.rs:800-875](file://engine/ai-core/src/report.rs#L800-L875)

**小节来源**
- [handlers.rs:1-160](file://engine/ai-engine/src/handlers.rs#L1-L160)
- [report_cmd.rs:1-30](file://cli/aic/src/report_cmd.rs#L1-L30)

## 核心组件

### 报告生成器

报告子系统的输入是统一快照枚举 `ReportSnapshot`，它把文本、目录、表格、十六进制与三向合并五类会话归一为一个只读视图。输出由布局调度到各渲染器实现；公共选项集中在 `ReportOptions`，包含标题、布局、文本显示过滤、目录显示过滤、忽略不重要差异、行号、上下文行数、补丁样式、CSV 分隔符、颜色模式、换行模式、HTML 换行列数、文件夹可选列与文件链接开关。

关键行为要点：

1. **快照口径**：每种快照都实现 `has_differences()`，但统计口径不同——文本按 section 种类计数，目录用 `DirReportStats`，表格看已变/新增/删除行，十六进制按字节统计，合并模型则区分稳定块与未决冲突。
2. **布局解析**：`ReportLayout::parse` 接受多种拼写兼容形式，例如 `side-by-side`、`sidebyside`、`csv`/`tsv`、`stats`/`statistics`；`as_str` 返回协议稳定的短标签。
3. **显示过滤**：`DisplayFilter` 控制相同段是否展示，`DirDisplayFilter` 基于 `ReportEntryStatus` 的组合判断孤儿与新旧时间戳方向。
4. **分段可见性**：`section_visibility` 先把“不重要段 + ignore_unimportant”排除，再按显示策略保留相同段；`visible_text_sections` 对 context_lines 做邻近裁剪。
5. **Patch 脚本构建**：`build_patch_script` 把 sections 转为含左右索引的 `PatchEntry`；`ignore_unimportant` 时折叠的不重要变更只使用左侧行作上下文，且插入会被撤销，避免产生对两侧都不成立的 hunk。
6. **上下文窗口**：`select_hunks` 按非上下文项为中心展开 `context_lines`，前后重叠 hunks 合并成连续窗口。
7. **无换行标记**：`patch_no_newline_marker` 依据 `TextSnapshot.left_no_trailing_newline`/`right_no_trailing_newline` 与当前段末行位置，在 unified/context 输出中追加 `\ No newline at end of file`。

渲染器通过 `ReportRenderer` trait 与 `renderer_for_layout` 统一分发，`render_report` 是按布局一站式入口。不支持的组合返回 `ReportError::Unsupported{layout, kind}`。

**小节来源**
- [report.rs:290-510](file://engine/ai-core/src/report.rs#L290-L510)
- [report.rs:510-750](file://engine/ai-core/src/report.rs#L510-L750)
- [report.rs:800-875](file://engine/ai-core/src/report.rs#L800-L875)
- [report.rs:875-935](file://engine/ai-core/src/report.rs#L875-L935)
- [report.rs:935-1005](file://engine/ai-core/src/report.rs#L935-L1005)

### 补丁解析与应用

补丁模块同时承担 unified diff 解析与文件级应用：

- `parse_patch` 逐行识别 `diff --git` 头、`new file mode`、`deleted file mode`、`Binary files`/`GIT binary patch`、`---`/`+++` 文件头与 `@@ -a[,b] +c[,d] @@<title>` hunk 头，支持 tab 后时间戳、引号路径、`\ No newline at end of file`，以及“只有 git 头没有 hunk”的模式元数据文件。若整个输入不含 hunk、二进制或有效头部，返回 `PatchError::Empty`。
- `parse_hunk` 严格校验上下文、删除、新增三类行的数量边界，并把末尾 `\` 修饰符传播给 `old_no_newline`/`new_no_newline`。
- `split_lines_raw`/`join_lines` 在应用侧保持原文件的 CRLF/LF/CR/无换行风格。
- `match_key` 用于 fuzz 上下文匹配时对 `\r` 去除与连续空白折叠。

`apply_file` 的目标路径由 `PatchFile.target_path()` 决定：新建取新路径，删除取旧路径，修改优先新路径。应用流程为：

1. 空 hunk 直接返回 `NoOp`。
2. 新文件或 `old_path` 缺失时拼接所有 Add 行，并按最后一条 hunk 的无换行标志清空末尾换行。
3. 已有文件拆行为带行尾键值对，推导主导 EOL。
4. 逐个 hunk 先做“已应用”检测：含 Add 的行预期新内容在当前偏移位置精确命中时返回 `AlreadyApplied`，纯删除 hunk 跳过该检测，否则继续搜索匹配窗口。
5. 成功或失败后按 fuzz 层级丢弃首尾连续上下文重试，并在每个成功 hunk 上累积 `offset` 修正后续期望位置。
6. 若全部失败，则整体报错；单文件层面不会静默落盘部分结果。

**小节来源**
- [patch.rs:1-140](file://engine/ai-core/src/patch.rs#L1-L140)
- [patch.rs:201-350](file://engine/ai-core/src/patch.rs#L201-L350)
- [patch.rs:555-631](file://engine/ai-core/src/patch.rs#L555-L631)
- [patch.rs:631-750](file://engine/ai-core/src/patch.rs#L631-L750)

### 规则系统

规则子系统定义三层作用域继承链：Global → TypeDefault(kind) → Session(session_id)，并在解析末尾应用 FormatBinding。合并语义为“字段级覆盖”：

- `CompareRules` 整体被下一层替换，而不是逐项合并。
- `unimportant_elements` 为 `Some` 时表示“显式覆盖”，`None` 表示“不覆盖、回落上一层”。
- 格式化绑定只在 `format_id` 匹配时替换元素集，未命中标签沿用会话层最终结果。

`RulesOptions.resolve` 把生效规则与具体 `FileFormat` 组合成语法折叠配置：仅当 `unimportant_elements` 与 `grammar` 均非空时才启用折叠；其 `fold_line` 调用格式层的 `unimportant_mask`，而骨架键不受影响。持久化形态由 `RulesDocument` 承载，版本常量与 JSON round-trip 方法位于同一模块。

UI 设置与引擎规则模型的映射要点：

| UI 概念 | 引擎模型 | 说明 |
|---|---|---|
| 全局默认 | `RuleSet.global` | 对所有会话类型生效 |
| 会话类型默认 | `RuleSet.type_defaults[sessionKind]` | 例如 `text-compare` |
| 会话实例 | `RuleSet.sessions[sessionId]` | 由 sessions map 管理 |
| 格式复选框 | `RuleSet.format_bindings` | 按 `format_id` 命中时覆盖元素集 |
| 空白/大小写/行尾/编码 | `CompareRules` | 序列化为 camelCase JSON |

**小节来源**
- [rules.rs:1-200](file://engine/ai-core/src/rules.rs#L1-L200)
- [rules.rs:201-260](file://engine/ai-core/src/rules.rs#L201-L260)
- [rules.rs:260-360](file://engine/ai-core/src/rules.rs#L260-L360)
- [rules.rs:360-763](file://engine/ai-core/src/rules.rs#L360-L763)

## 架构总览

下面的图描述一次报告生成请求的实际调用过程，包括协议参数、handler、快照构造与渲染分发。

```mermaid
sequenceDiagram
    participant Client as "调用方"
    participant Engine as "AI Engine 处理器"
    participant Protocol as "ai-protocol 类型"
    participant Core as "ai-core 报告模块"
    participant Renderer as "具体渲染器"
    
    Client->>Engine: "report/generate"<br/>ReportGenerateParams
    Engine->>Protocol: "反序列化 ReportGenerateParams"
    Protocol-->>Engine: "强类型参数"
    Engine->>Core: "按 sessionId 取得快照并组装 ReportOptions"
    Core->>Core: "renderer_for_layout(layout)"
    Core->>Renderer: "render(snap, opts)"
    Renderer-->>Core: "字符串报告"
    Core-->>Engine: "ReportGenerateResult"
    Engine-->>Client: "JSON 应答"
```

**图表来源**
- [handlers.rs:3149-3165](file://engine/ai-engine/src/handlers.rs#L3149-L3165)
- [types.rs:3744-3820](file://engine/ai-protocol/src/types.rs#L3744-L3820)
- [report.rs:800-875](file://engine/ai-core/src/report.rs#L800-L875)

补丁应用的调用时序如下。

```mermaid
sequenceDiagram
    participant Client as "调用方"
    participant Engine as "AI Engine 处理器"
    participant CorePatch as "ai-core patch.rs"
    participant FS as "PatchFs / std_fs"
    
    Client->>Engine: "text/patch/apply"<br/>PatchApplyParams
    Engine->>CorePatch: "parse_patch(patch_text)"
    CorePatch-->>Engine: "ParsedPatch"
    Engine->>FS: "读取目标文件"
    FS-->>Engine: "原始文本"
    Engine->>CorePatch: "apply_file(orig, file, options)"
    CorePatch->>CorePatch: "上下文精确匹配 + fuzz 回退"
    alt 已应用或纯删除
        CorePatch-->>Engine: "AlreadyApplied 或 NoOp"
    else 应用成功
        CorePatch-->>Engine: "Applied{text, fuzz_used, offset}"
        Engine->>FS: "写入目标路径"
        FS-->>Engine: "完成"
    else 应用失败
        CorePatch-->>Engine: "错误原因"
    end
    Engine-->>Client: "PatchApplyResult"
```

**图表来源**
- [handlers.rs:2568-2580](file://engine/ai-engine/src/handlers.rs#L2568-L2580)
- [patch.rs:631-750](file://engine/ai-core/src/patch.rs#L631-L750)
- [types.rs:2262-2340](file://engine/ai-protocol/src/types.rs#L2262-L2340)

## 详细组件分析

### 报告子系统详解

#### 报告快照与布局分类

`ReportSnapshot` 是跨后端类型的适配面。它的 `kind()` 返回 `text`、`dir`、`table`、`hex`、`merge`，既用于标题模板的 `%k` 占位符，也用于 `unsupported` 错误消息。`RenderOptions` 默认布局为 `Summary`，默认上下文行数为 `DEFAULT_REPORT_CONTEXT`，默认颜色模式为 `Color`，默认 wrap 为 `None`，默认 CSV 分隔符为 `,`。

| 布局 | 典型用途 | 主要副作用 |
|---|---|---|
| Summary | 命令行摘要与 CI 断言 | 全量遍历 sections 统计 |
| Patch | 生成可被 `aic` 重新解析应用的 unified/context/normal diff | 需维持行号与无换行标记 |
| Html | 浏览器查看 | 内联样式，颜色/灰度态 |
| Xml/ Csv | 机器消费 | 遵循结构化转义 |
| Tree/List/Stats | 目录概览 | 走 DirSnapshot |
| SideBySide/Interleaved | 文本详细比较 | 走 TextSnapshot 上下文窗口 |

#### SectionVis 与不可见段处理

可见性判定先于渲染执行：当 `ignore_unimportant` 开启且段为非相同段且 `important != Important` 时，直接跳过；对于相同段，再根据 `DisplayFilter` 决定是否保留或跳过；Context 显示模式保留相同段，由调用方负责裁剪。这样使 Summary、Patch 与详细视图共享同一不可见判定。

#### Patch 三种样式的生成逻辑

`PatchStyle::Unified` 生成标准 unified diff 头与 `@@` 节，hunk 起始行号按之前脚本中 Left/SameLeft/Right 的累计数量计算，并在末尾输出无换行标记。`Context` 样式以固定上下文行数包围差值行，Normal 样式只列出删除与新增块。无论哪种样式，当脚本仅由上下文项构成时输出为空字符串，对应“无差异或全部不重要差异被折叠”。

**小节来源**
- [report.rs:290-510](file://engine/ai-core/src/report.rs#L290-L510)
- [report.rs:800-875](file://engine/ai-core/src/report.rs#L800-L875)
- [report.rs:935-1165](file://engine/ai-core/src/report.rs#L935-L1165)

### 补丁子系统详解

#### 状态语义与回退策略

| 状态 | 含义 | 触发条件 |
|---|---|---|
| `alreadyApplied` | 目标文件已是补丁期望结果 | 含 Add 的预期新内容在当前位置精确命中 |
| `noOp` | 不需要任何改动 | hunk 列表为空 |
| `applied` | 已成功重建目标文件 | 至少一个 hunk 应用成功 |
| 解析错误 | `Empty`、无效 hunk 头、无效 hunk 体、缺少配对 `+++` | 输入不符合 unified diff 约定 |
| 应用错误 | 上下文无法匹配，或空洞目标与删除态冲突 | fuzz 回退耗尽后仍找不到匹配窗口 |

回退分为两级：

1. **hunk 级 fuzz**：每轮从首尾丢弃连续 Context 行，最多尝试 `PatchApplyOptions.fuzz` 层；Delete 行不允许作为可丢上下文。
2. **全局失败回退**：若任意 hunk 匹配失败，整个 `apply_file` 返回错误，不清空或部分写入文件。

二进制补丁通过 `PatchFile.binary` 标记，在 handler 层单独上报，不参与文本应用。

#### 位置漂移校正

每次成功应用 hunk 后，`offset` 会累积“新增行减去删除行”的数量变化。后续 hunk 的 base position 加上 offset 后再与 `old_start` 做一致性检查，从而容忍前面 hunk 造成的行号漂移。首个非零漂移记录在 `first_drift`，供上层诊断信息使用。

**小节来源**
- [patch.rs:555-750](file://engine/ai-core/src/patch.rs#L555-L750)

### 规则子系统详解

#### 三层作用域合并流程图

```mermaid
flowchart TD
    Start(["开始 resolve"]) --> Global["加载 RuleLayer.global"]
    Global --> KindCheck{"传入 kind？"}
    KindCheck -->|是| LoadType["加载 type_defaults[kind]"]
    KindCheck -->|否| SessionCheck
    LoadType --> SessionCheck{"传入 session_id？"}
    SessionCheck -->|是| LoadSession["加载 sessions[session_id]"]
    SessionCheck -->|否| FormatCheck
    LoadSession --> FormatCheck{"传入 format_id？"}
    FormatCheck -->|是| BindFormat["按 format_id 命中 element 集合"]
    FormatCheck -->|否| BuildResult
    BindFormat --> BuildResult["构造 EffectiveRules"]
    BuildResult --> End(["返回 compare 与 unimportant_elements"])
```

**图表来源**
- [rules.rs:295-350](file://engine/ai-core/src/rules.rs#L295-L350)

`resolve` 的实现顺序与测试用例保持一致：

1. 以 `CompareRules::default()` 初始化。
2. 应用 global 层；compare 整段赋值，elements 仅在 `is_some()` 时覆盖。
3. 若存在 kind，找到 `type_defaults` 并应用。
4. 若存在 session_id，找到 `sessions` 并应用。
5. 若存在 format_id，在 bindings 中查找并覆写元素集。
6. 用 `elements.unwrap_or_default()` 生成最终向量。

`set_layer` 负责 `rules/set` 的写入；`to_document`/`from_document` 与 `RulesDocument` 字段一致，版本常量为 1。

**小节来源**
- [rules.rs:201-260](file://engine/ai-core/src/rules.rs#L201-L260)
- [rules.rs:260-360](file://engine/ai-core/src/rules.rs#L260-L360)

## 依赖关系分析

### 组件间依赖

```mermaid
graph LR
    AIC["aic report_cmd.rs"] --> Report["ai-core report.rs"]
    Handlers["ai-engine handlers.rs"] --> Report
    Handlers --> Patch["ai-core patch.rs"]
    Handlers --> Rules["ai-core rules.rs"]
    Report --> Types["ai-protocol types.rs"]
    Patch --> Types
    Rules --> Types
    Rules --> Formats["ai-core formats"]
    Report --> Sections["ai-core sections"]
    Report --> Merge["ai-core merge"]
```

**图表来源**
- [report.rs:1-40](file://engine/ai-core/src/report.rs#L1-L40)
- [patch.rs:1-30](file://engine/ai-core/src/patch.rs#L1-L30)
- [rules.rs:1-40](file://engine/ai-core/src/rules.rs#L1-L40)
- [handlers.rs:100-160](file://engine/ai-engine/src/handlers.rs#L100-L160)

### 协议契约

报告相关协议字段集中在 `ReportGenerateParams` 与 `ReportGenerateResult`，其中 `layout`、`patch_style`、`color`、`wrap`、`columns`、`content`、`offset`、`limit` 分别承担布局选择、文本比较细节、HTML 表现、换行策略、目录列、流式内容分块等职责。补丁与规则分别通过 `PatchApplyParams`/`PatchApplyResult` 与 `RulesGet/SetParams`/`RulesGet/SetResult` 在 JSON-RPC 信封层传输。

`HandlerCtx` 保存进程内权威态的 `rules`，以互斥锁保护，默认初始化为空 `RuleSet`；同时持有一个 `formats` 注册表，二者均由 UI 设置层负责持久化更新。

**小节来源**
- [types.rs:2262-2340](file://engine/ai-protocol/src/types.rs#L2262-L2340)
- [types.rs:2989-3046](file://engine/ai-protocol/src/types.rs#L2989-L3046)
- [types.rs:3744-3820](file://engine/ai-protocol/src/types.rs#L3744-L3820)
- [handlers.rs:30-70](file://engine/ai-engine/src/handlers.rs#L30-L70)

### 与 aic CLI 的组合方式

CLI 侧不直接构造 `ReportSnapshot`，而是把命令行参数解析为内部 `ReportFlags`，再通过 `ReportNaming`/`ReportOptions`/`ReportLayout`/`WrapMode`/`ColorMode` 等类型组织成引擎请求参数。`cmd_report` 的返回值采用退出码约定：0 表示报告已产出，2 表示参数或 IO 错误。`--layout`、`--display`、`--dir-display`、`--patch-style`、`--wrap`、`--kind`、`--rules`、`--format-load` 都会映射到报告生成所需的参数。

```mermaid
flowchart LR
    Args["命令行参数"] --> Flags["ReportFlags"]
    Flags --> Options["ReportOptions / ReportNaming"]
    Options --> Engine["engine REPORT_GENERATE"]
    Engine --> Output["文件 -o 或 stdout"]
```

**图表来源**
- [report_cmd.rs:1-120](file://cli/aic/src/report_cmd.rs#L1-L120)

**小节来源**
- [report_cmd.rs:1-200](file://cli/aic/src/report_cmd.rs#L1-L200)

## 性能考虑

### 报告生成

- 渲染器均为一次性 `String` 构建，`Summary`、`Xml`、`Csv`、`Tree`、`List`、`Stats`、`Html` 在较大结果下可能占用较多堆内存。
- `SelectHunks` 只对包含差异的位置进行上下文展开，避免对整个文件做无意义扫描。
- `ignore_unimportant` 会让 fold 后的 Change/Delete 不贡献行，减少补丁输出规模。
- `effective_title` 与 `has_differences` 都只做一次轻量判断，不在重复渲染中被缓存。

### 补丁应用

- `split_lines_raw` 按字节扫描，保留每个行的真实换行键，成本为 O(n)。
- fuzz 每层都会重新做一次上下文匹配，因此 fuzz 值越大，越坏情况下比较次数越多。模块默认 fuzz 为 3，属于对常见编辑器漂移的合理范围。
- 已应用检测能在“补丁已经应用”的场景立刻拒绝，与 `git apply --check` 的拒绝语义对齐。
- 纯删除 hunk 跳过已应用检测，避免误判导致不必要的 fuzz 开销。

### 规则计算

- `EffectiveRules::resolve` 为 O(1) 次 map 查找加线性 format binding 扫描，bindings 通常较短。
- `RulesOptions.fold_line` 在无折叠路径直接返回原字符串，避免分配。
- 只有在 `unimportant_elements` 与 `grammar` 均非空时才进入格式层 mask 计算，默认 P0/P1 行为保持零额外成本。

[本节为通用性能讨论，不分析具体源文件段落，无需引用来源]

## 故障排查指南

### 报告相关常见问题

| 现象 | 可能原因 | 建议定位点 |
|---|---|---|
| 报“布局不支持某会话快照” | 例如 summary/pool 之外的布局对 hex/merge 的兼容性限制 | `ReportError::Unsupported` 中的 layout/kind |
| 输出完全没有差异 | snapshot 本身没有差异，或 display=Matches 隐藏相同段 | `ReportSnapshot::has_differences` 与各快照实现 |
| Patch 输出为空 | 所有 section 均为上下文，或全部不重要差异被折叠 | `build_patch_script` 结束判定 |
| HTML 或 list 不符合预期 | `wrap_columns` 与 `color` 未随命令参数传递 | `ReportOptions::default` 与各 CLI 分支 |
| 行号偏移异常 | context_lines 与 display 同时使用时，可见区间裁剪发生在渲染之外 | `visible_text_sections` 的 range 切片 |

### 补丁相关常见问题

| 现象 | 可能原因 | 建议定位点 |
|---|---|---|
| “未找到任何补丁内容” | 输入不包含 hunk、二进制或有效文件头 | `PatchError::Empty` |
| “hunk 头不合法” | `@@` 前缀缺失、范围字段解析失败 | `parse_hunk` 的 header error |
| “hunk 体不合法” | 上下文/删除/新增行与 old/new 计数不匹配 | `parse_hunk` 的 body error |
| “缺少配对的 +++ 头” | `---` 行之后不存在 `+++` 行 | `parse_patch` 中的 plus 检查 |
| 文件未被修改 | `dry_run=true` 或 hunk 为空 | `apply_file` 开头与调用方 |
| 报“已应用” | 含 Add 的新内容已在当前位置精确匹配 | `find_match_window` 后的 AlreadyApplied 分支 |
| 乱删文件 | fuzz 过大导致期望上下文丢失 | 模块明确限制 Delete 不得作为可丢上下文 |
| CRLF 处理后行尾改变 | 输出使用原文件的主导 EOL；混合行尾取首行非空换行风格 | `split_lines_raw` 与 dominant eol 推导 |

### 规则相关常见问题

| 现象 | 可能原因 | 建议定位点 |
|---|---|---|
| 会话设置没有覆盖全局 | 需要显式传入 kind 与 session_id | `RuleSet::resolve` 的参数 |
| compare 开关只生效一半 | compare 是整段覆盖，不是字段级合并 | `apply` lambda 的比较赋值 |
| 元素集合未按格式切换 | 未在 get 参数中传入 format_id | `resolve` 末尾的 format binding 覆盖 |
| 注释差异仍重要 | 没有传入对应格式的 grammar | `RulesOptions::has_folding` |
| set 报错 | kind 缺 kind、session 缺 sessionId | `rules_set` 目标校验 |
| 持久化内容丢失 | 写入了空的 document 或未走 to/from_document | `RulesDocument` 序列化路径 |

**小节来源**
- [report.rs:510-570](file://engine/ai-core/src/report.rs#L510-L570)
- [patch.rs:120-200](file://engine/ai-core/src/patch.rs#L120-L200)
- [patch.rs:631-750](file://engine/ai-core/src/patch.rs#L631-L750)
- [rules.rs:295-360](file://engine/ai-core/src/rules.rs#L295-L360)

## 结论

报告、补丁与规则三个子系统在 engine 层形成了清晰的边界：

- 报告子系统以 `ReportSnapshot` 收敛五类会话，以 `ReportRenderer` trait 收敛多种输出，以 `ReportOptions` 收敛布局、显示过滤与文本对比细节；`summary`、`patch`、`html`、`xml`、`csv`、`tree`、`list`、`stats`、`side-by-side`、`interleaved` 共用一套 visibility 判定与 section 访问工具。
- 补丁子系统坚持“纯解析 + 纯文本应用 + 文件级 IO 抽象”的分层，fuzz 只作用于边缘上下文，Delete 行不受 fuzz 影响，已应用检测与位置漂移校正使 roundtrip 更稳健。
- 规则子系统用三段 `apply` 闭包表达“浅层定义 + 深层覆盖 + 最后应用格式绑定”的语义，与 `ImportanceOptions`、`UnimportantElements`、`TextDiffOptions.rules` 一起成为比较算法的重要度输入。
- 三者都经由 `handlers.rs` 的方法分发接入协议，并通过 `ai-protocol/types.rs` 的类型暴露给 UI 与 CLI。理解这三者的输入形状、合并语义与失败语义，是调试 aic CLI、engine 进程与 UI 设置交互的关键。

[本节为总结性内容，不直接分析特定源码段落，无需引用来源]