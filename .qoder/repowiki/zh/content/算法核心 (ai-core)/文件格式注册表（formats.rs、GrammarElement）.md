# 文件格式注册表（formats.rs、GrammarElement）

<cite>
**本文档引用的文件**
- [engine/ai-core/src/formats.rs](file://engine/ai-core/src/formats.rs)
- [engine/ai-protocol/src/types.rs](file://engine/ai-protocol/src/types.rs)
- [ui/src/protocol/generated/DetectedFileKind.ts](file://ui/src/protocol/generated/DetectedFileKind.ts)
- [ui/src/protocol/generated/FileFormatSpec.ts](file://ui/src/protocol/generated/FileFormatSpec.ts)
- [ui/src/protocol/generated/FormatPackSpec.ts](file://ui/src/protocol/generated/FormatPackSpec.ts)
- [ui/src/protocol/generated/GrammarItemSpec.ts](file://ui/src/protocol/generated/GrammarItemSpec.ts)
- [ui/src/protocol/generated/GrammarElementSpec.ts](file://ui/src/protocol/generated/GrammarElementSpec.ts)
- [ui/src/protocol/generated/GrammarItemKind.ts](file://ui/src/protocol/generated/GrammarItemKind.ts)
- [ui/src/protocol/generated/FormatsListResult.ts](file://ui/src/protocol/generated/FormatsListResult.ts)
- [ui/src/protocol/generated/FormatsLoadParams.ts](file://ui/src/protocol/generated/FormatsLoadParams.ts)
- [ui/src/protocol/generated/FormatsSaveParams.ts](file://ui/src/protocol/generated/FormatsSaveParams.ts)
- [ui/src/shell/settings/formatsRuntime.ts](file://ui/src/shell/settings/formatsRuntime.ts)
- [ui/src/shell/settings/formatsModel.test.ts](file://ui/src/shell/settings/formatsModel.test.ts)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心类型与职责](#核心类型与职责)
4. [架构总览](#架构总览)
5. [关键组件详解](#关键组件详解)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录：新增文件格式的 Rust 示例](#附录新增文件格式的-rust-示例)

## 简介

`engine/ai-core/src/formats.rs` 是 ai-compare 引擎侧的文件格式注册表实现，对应需求规范中 FR-FMT-001 ~ FR-FMT-005 以及 FR-TXT-010 的要求。它的核心职责是在不读取磁盘的情况下，仅凭“文件名 + 文件头字节”判断：

1. 文件属于文本还是二进制。
2. 如果属于文本，应该使用哪种视图打开。
3. 命中哪个格式条目。
4. 把该格式的语法元素（注释、字符串、列表、列标题等）转换为行级重要性判定依据。

该模块采用“纯函数为主、静态全局缓存一次”的结构：掩码匹配、内容嗅探、语法扫描和行分类都是无 I/O 的纯计算；只有在导出整个运行时注册表时，才通过 `OnceLock` 构造单例。协议类型则集中在 `engine/ai-protocol/src/types.rs`，由 ts-rs 同步生成 TypeScript 绑定到 `ui/src/protocol/generated`。

## 项目结构

```mermaid
graph TB
    subgraph engine_ai_core["engine/ai-core"]
        formats_mod["formats.rs<br/>格式定义、内置表、掩码、嗅探、注册表"]
    end

    subgraph engine_ai_protocol["engine/ai-protocol"]
        types_mod["types.rs<br/>协议形态 FormatPackSpec / FileFormatSpec<br/>GrammarItemSpec / GrammarElementSpec<br/>FormatsListResult / FormatsSaveParams / FormatsLoadParams"]
    end

    subgraph ui_generated["ui/protocol/generated"]
        generated_specs["TypeScript 类型文件<br/>FormatPackSpec.ts<br/>FileFormatSpec.ts<br/>Grammar*Spec.ts<br/>DetectedFileKind.ts<br/>Formats*Result*.ts"]
    end

    subgraph ui_shell["ui/src/shell/settings"]
        runtime_ts["formatsRuntime.ts<br/>effectiveFormatsFromSettings"]
        model_test_ts["formatsModel.test.ts<br/>纯逻辑测试入口"]
    end

    formats_mod --> types_mod
    types_mod --> generated_specs
    ui_shell --> generated_specs
    ui_shell --> formats_mod
```

**图表来源**
- [engine/ai-core/src/formats.rs:1-60](file://engine/ai-core/src/formats.rs#L1-L60)
- [engine/ai-protocol/src/types.rs:2685-3066](file://engine/ai-protocol/src/types.rs#L2685-L3066)
- [ui/src/protocol/generated/DetectedFileKind.ts:1-6](file://ui/src/protocol/generated/DetectedFileKind.ts#L1-L6)
- [ui/src/shell/settings/formatsRuntime.ts:1-20](file://ui/src/shell/settings/formatsRuntime.ts#L1-L20)

文件组织上可以按四条线划分：

| 层次 | 负责内容 | 主要文件 |
|---|---|---|
| 数据模型层 | `SyntaxItem`、`GrammarElement`、`LineWeight`、`FileFormat` | [engine/ai-core/src/formats.rs](file://engine/ai-core/src/formats.rs) |
| 行为层 | 掩码匹配、正则子集、魔数嗅探、`detect`、`classify_file`、`line_classify` | [engine/ai-core/src/formats.rs](file://engine/ai-core/src/formats.rs) |
| 持久契约层 | `FormatPackSpec`、`FileFormatSpec`、`GrammarItemSpec`、`GrammarElementSpec`、各 API 参数结果 | [engine/ai-protocol/src/types.rs](file://engine/ai-protocol/src/types.rs) |
| 用户界面衔接层 | TS 生成类型、设置态合并、`effectiveFormatsFromSettings` | [ui/src/shell/settings/formatsRuntime.ts](file://ui/src/shell/settings/formatsRuntime.ts)、[ui/src/shell/settings/formatsModel.test.ts](file://ui/src/shell/settings/formatsModel.test.ts)、生成的 `ui/src/protocol/generated/*.ts` |

**小节来源**
- [engine/ai-core/src/formats.rs:1-28](file://engine/ai-core/src/formats.rs#L1-L28)
- [engine/ai-protocol/src/types.rs:2685-3066](file://engine/ai-protocol/src/types.rs#L2685-L3066)

## 核心类型与职责

### 视图类型

`FormatViewKind` 描述一个文件应被何种视图处理，取值包括文本、表格、十六进制、图片和外部扩展。它同时出现在 ai-core 的运行时模型和 ai-protocol 的协议形态中，因此两端必须保持一致的序列化行为。协议版本通过 `#[serde(rename_all = "camelCase")]` 输出为小驼峰，避免前端出现下划线字段。

| 成员 | 作用 |
|---|---|
| `Text` | 默认文本比较视图 |
| `Table` | CSV / TSV / TAB 类行列视图 |
| `Hex` | 十六进制字节视图 |
| `Picture` | 像素级图片对比视图 |
| `External` | 交由外部程序或插件打开 |

**小节来源**
- [engine/ai-core/src/formats.rs:24-36](file://engine/ai-core/src/formats.rs#L24-L36)
- [engine/ai-protocol/src/types.rs:2760-2778](file://engine/ai-protocol/src/types.rs#L2760-L2778)

### 检测到的文件类别

`DetectedFileKind` 是 JSON-RPC 契约暴露给前端的类别值，只有 `text` 与 `binary` 两种。Rust 侧对应 `SniffKind::Text` 与 `SniffKind::Binary`，而更完整的运行时常量类型是 `FileClass`，它在文本分支还会携带命中的格式引用。

| TypeScript | 语义 | Rust 等价 |
|---|---|---|
| `"text"` | 可解码为文本，可能附带格式 | `SniffKind::Text` |
| `"binary"` | 含 NUL 字节或已知二进制魔数 | `SniffKind::Binary` |

**小节来源**
- [ui/src/protocol/generated/DetectedFileKind.ts:1-6](file://ui/src/protocol/generated/DetectedFileKind.ts#L1-L6)
- [engine/ai-core/src/formats.rs:973-987](file://engine/ai-core/src/formats.rs#L973-L987)

### 语法项五类

`SyntaxItem` 是语法树的基本单元，表示一行或一行片段中的一个语法片段。它的内部 tag 为 `kind`，JSON 形态由 `GrammarItemKind` 表达。

| 语法项类别 | 字段要点 | 典型用途 |
|---|---|---|
| `Text` | `pattern`、`regex`、`case_sensitive` | 精确关键字或轻量正则 |
| `Delimited` | `start`、可选 `end`、`escape`、`to_eol`、`regex`、`case_sensitive` | `/* ... */`、`"..."`、`//` 到行尾 |
| `List` | `tokens`、`regex`、`case_sensitive` | token 集合最长匹配 |
| `Column` | `from`、可选 `to` | 基于列位置的比较掩码 |
| `RowTitle` | `pattern`、`lines`、`or_first_line` | 每页标题或首页标题行 |

`match_len_at` 会返回从指定字符位置起能匹配的跨度长度；`Column` 与 `RowTitle` 不经过逐位置扫描，而是作为整行或位置范围处理。`match_len_at` 在处理多字节字符前会把字符下标换算为字节偏移，避免对中文或 emoji 直接切片导致 panic。

**小节来源**
- [engine/ai-core/src/formats.rs:38-71](file://engine/ai-core/src/formats.rs#L38-L71)
- [engine/ai-core/src/formats.rs:73-122](file://engine/ai-core/src/formats.rs#L73-L122)
- [engine/ai-protocol/src/types.rs:2685-2760](file://engine/ai-protocol/src/types.rs#L2685-L2760)

### 语法元素层级

`GrammarElement` 表示一个带名称的语法概念，例如“注释”或“字符串”。它包含若干 `SyntaxItem`，顺序即优先级。`GrammarElementSpec` 是其跨进程契约形态，`items` 使用 `Vec::is_empty` 作为省略判据，以支持协议字段的“零值省略”策略。

语法元素在运行时还承担两项重要作用：

1. `unimportant_mask` 只保留 `unimportant` 列表中声明的名称对应的元素。
2. `ensure_item_case` 让元素级的 `case_sensitive` 成为项级缺省的兜底。

```mermaid
classDiagram
    class SyntaxItem {
        +match_len_at(text, pos) Option~usize~
    }

    class GrammarElement {
        +String name
        +bool case_sensitive
        +Vec~SyntaxItem~ items
    }

    class LineWeight {
        +String pattern
        +i32 weight
    }

    class FileFormat {
        +String id
        +bool enabled
        +Vec~String~ masks
        +String description
        +FormatViewKind view_kind
        +Vec~GrammarElement~ grammar
        +Vec~LineWeight~ weights
        +u32 tab_stops
        +bool independent_lines
        +bool column_data
    }

    SyntaxItem *-- GrammarElement : "items 包含"
    GrammarElement -- LineWeight : "格式并列存在"
    GrammarElement *-- FileFormat : "grammar 包含"
```

**图表来源**
- [engine/ai-core/src/formats.rs:38-144](file://engine/ai-core/src/formats.rs#L38-L144)
- [engine/ai-core/src/formats.rs:200-278](file://engine/ai-core/src/formats.rs#L200-L278)

**小节来源**
- [engine/ai-core/src/formats.rs:125-144](file://engine/ai-core/src/formats.rs#L125-L144)
- [engine/ai-core/src/formats.rs:200-278](file://engine/ai-core/src/formats.rs#L200-L278)
- [engine/ai-protocol/src/types.rs:2760-2800](file://engine/ai-protocol/src/types.rs#L2760-L2800)

### 文件路径下的类型映射

`FileFormat`、`FormatPack` 是 ai-core 的纯运行时形态；`FileFormatSpec`、`FormatPackSpec`、`GrammarItemSpec`、`GrammarElementSpec` 是协议形态。二者字段几乎同构，但协议形态更强调向前兼容：

- 新增字段使用 `skip_serializing_if` 或 `Option`。
- 枚举统一使用 camelCase。
- `default_pack_version` 固定为 `1`，`default_pack_kind` 固定为 `ai-compare-format-pack`。

| ai-core 运行时类型 | ai-protocol 协议类型 | 用途差异 |
|---|---|---|
| `FormatPack` | `FormatPackSpec` | 前者面向内存与导入导出的 Rust 原生操作；后者面向 JSON-RPC 载荷与 ts-rs 生成 |
| `FileFormat` | `FileFormatSpec` | 协议版增加可选序列化钩子 |
| — | `GrammarItemSpec`、`GrammarElementSpec` | 通过显式 `skip_serializing_if` 控制键省略 |
| `LineWeight` | 暂未暴露为独立协议字段 | 当前主要用于引擎内部的优先级线索 |

**小节来源**
- [engine/ai-protocol/src/types.rs:2800-3010](file://engine/ai-protocol/src/types.rs#L2800-L3010)
- [engine/ai-core/src/formats.rs:1490-1610](file://engine/ai-core/src/formats.rs#L1490-L1610)

## 架构总览

```mermaid
flowchart TD
    Open(["打开文件或 dir 扫描"]) --> Head["读取文件头字节"]
    Head --> Sniff{"sniff_bytes<br/>魔数 / NUL / UTF-16 BOM"}
    Sniff -->|"二进制"| BinaryOut["Binary"]
    Sniff -->|"文本"| Detect["formatRegistry.detect"]
    Detect --> MaskScan["按顺序扫描 masks"]
    Detect --> ShebangCheck["shebang 解释器归一"]
    MaskScan --> Result["命中 FileFormat 或 None"]
    ShebangCheck --> Result
    Result --> Classify["classify_file"]
    Classify --> View["根据 view_kind 选择视图"]
    Classify --> Important["line_classify 与 unimportant_mask"]
    Important --> Compare["进入 diff 规则阶段"]
```

**图表来源**
- [engine/ai-core/src/formats.rs:1030-1090](file://engine/ai-core/src/formats.rs#L1030-L1090)
- [engine/ai-core/src/formats.rs:1860-1930](file://engine/ai-core/src/formats.rs#L1860-L1930)

总体流程分为四个阶段：

1. **字节嗅探**：先判断是否二进制，不再继续做语法解析。
2. **掩码匹配**：按 `FormatRegistry.formats` 从上到下扫描，首个启用且掩码命中者生效。
3. **shebang 兜底**：当文件名没有命中任何掩码时，从 `#!/usr/bin/env python3` 等形式识别解释器并查 `builtin-{name}` 格式。
4. **行重要性与视图决策**：根据命中格式的 `view_kind` 打开对应视图；根据 `unimportant_elements` 生成不重要掩码，再交给 P1 空白与大小写折叠阶段处理。

**小节来源**
- [engine/ai-core/src/formats.rs:1030-1090](file://engine/ai-core/src/formats.rs#L1030-L1090)
- [engine/ai-core/src/formats.rs:973-1090](file://engine/ai-core/src/formats.rs#L973-L1090)

## 关键组件详解

### 掩码系统

`mask_matches` 实现了 BC 风格通配符语义，并与前端 `formatsModel.maskMatches` 保持算法同构。重要语义包括：

| 规则 | 说明 |
|---|---|
| `*.*` 或 `*` | 匹配任意文件名，包括无扩展名 |
| 掩码以`.`结尾 | 仅匹配无扩展名文件，`?` 和 `*` 不吞掉句点 |
| 大小写 | 全部转入小写后比较 |
| 空掩码 | 经 trim 后为空字符串，不匹配任何文件 |
| `[!...]` | 字符类补集 |
| `*.???` | 恰好三个字符的扩展名 |

`glob_match` 使用星号回溯位置记录 `star_pi` 与 `star_ni`，在 dot-free 分支遇到句点时提前失败。

**小节来源**
- [engine/ai-core/src/formats.rs:290-420](file://engine/ai-core/src/formats.rs#L290-L420)
- [ui/src/shell/settings/formatsModel.test.ts:11-53](file://ui/src/shell/settings/formatsModel.test.ts#L11-L53)

### 轻量正则子集

为了让注释模式既具备表达能力又保持极低的开销，ai-core 自己实现了有限子集的正则。它支持字面字符、`.`、字符类、`\` 转义，以及后缀 `*`、`+`、`?`，并提供 full 模式决定是否要求匹配到字符串末尾。

该实现不是完整 PCRE，而是为语法包量身定制的最小栈：

1. `parse_atom` 解析一个字面、`.`、`\x` 或 `[...]`。
2. `regex_here` 进行贪心消费后再反向回溯，取最长匹配。
3. `literal_match_len` 保证空模式不产生零长度噪音。

**小节来源**
- [engine/ai-core/src/formats.rs:432-680](file://engine/ai-core/src/formats.rs#L432-L680)

### 内容嗅探

`sniff_bytes` 的处理顺序如下：

1. 若以 `FF FE` 或 `FE FF` 开头，视为文本。
2. 剥离 UTF-8 BOM。
3. 对照魔数表：PDF、PNG、GIF、MZ、ELF、PK、Java class、OLE2、gzip、Rar、ICO 等。
4. 若含有 NUL 字节，视为二进制。
5. 其余视为文本。

`strip_utf8_bom` 与 ai-vfs 侧 BOM 剥离保持相同语义；`sniff_shebang` 会将 `python3` 规范化为 `python`，将常见 shell 归一化为 `sh`，并从 `/usr/bin/env` 之后提取解释器名。

**小节来源**
- [engine/ai-core/src/formats.rs:700-972](file://engine/ai-core/src/formats.rs#L700-L972)

### 内置注册表与 builtin_registry

`FormatRegistry::builtin()` 由 `builtin_formats()` 构建。其结构是：

1. 文本语言格式优先，顺序即为优先级。
2. C 家族共用注释与字符串语法元素。
3. SQL、Shell、Perl、Ruby、Lua 等脚本语言依次追加。
4. Node 脚本使用空 `masks`，主要由 shebang 定位。
5. 表格、十六进制、图片等视图格式以 `view_format` 追加。

`builtin_registry()` 通过 `OnceLock<FormatRegistry>` 提供线程安全的单例，这样 CLI、引擎和测试都可以复用同一份内置数据结构，而不是每次调用都重新构造向量。

**小节来源**
- [engine/ai-core/src/formats.rs:1092-1450](file://engine/ai-core/src/formats.rs#L1092-L1450)
- [engine/ai-core/src/formats.rs:1894-1910](file://engine/ai-core/src/formats.rs#L1894-L1910)

### 查找与屏蔽检测

| 方法 | 时间复杂度 | 语义 |
|---|---|---|
| `detect(file_name, head)` | 最坏 O(n × m)，n 为格式数，m 为掩码数 | 跳过已禁用与空掩码，返回首个启用格式 |
| `classify_file(file_name, head)` | 嗅探 O(1) + detect | 文本分支附命中格式，二进制返回 `Binary` |
| `shadowed_ids()` | O(n² × k)，k 为掩码数 | UI 红显被更高项拦截的格式 id |
| `upsert(fmt)` | O(n) | id 存在则覆盖，否则尾部追加 |

`shadowed_ids` 的实现是一个近似策略：如果某个较早启用的格式的掩码是全匹配 `*.*` 或 `*`，或者与其自身的某个掩码完全相同，则认为该项被遮蔽。被禁用的格式不参与遮蔽判定。

```mermaid
sequenceDiagram
    participant UI as "前端 formatsModel"
    participant Registry as "FormatRegistry"
    participant Match as "mask_matches"
    participant Shebang as "sniff_shebang"

    UI->>Registry: detect("app.py", head)
    Registry->>Registry: 遍历 formats
    Registry->>Match: mask_matches("*.py", "app.py")
    Match-->>Registry: true
    Registry-->>UI: Some(FileFormat for Python)

    UI->>Registry: detect("runme", shebang_head)
    Registry->>Registry: 掩码全未命中
    Registry->>Shebang: sniff_shebang(head)
    Shebang-->>Registry: Some("sh")
    Registry->>Registry: 查找 builtin-sh
    Registry-->>UI: Some(builtin-sh)
```

**图表来源**
- [engine/ai-core/src/formats.rs:1030-1110](file://engine/ai-core/src/formats.rs#L1030-L1110)

**小节来源**
- [engine/ai-core/src/formats.rs:1030-1110](file://engine/ai-core/src/formats.rs#L1030-L1110)

### 语法折叠与行分类

`unimportant_mask` 的目标是把不重要语法内容替换为占位字符 `\u{2}`，使它们在后续 importance key 计算中互相等价。主要步骤：

1. 把用户选择的元素名转为小写后与语法元素名匹配。
2. 快速判断页标题：`RowTitle` 匹配换页字符前缀，或在 `or_first_line` 下把第 0 行当作标题。
3. 对 `Column` 元素按 1 起列号建立布尔位置掩码。
4. 从左到右扫描每个字符，对活跃语法项取最长匹配长度。
5. 用单个占位符替代该跨度。
6. `line_classify` 判断掩码结果中是否只剩占位符或空白。

这正好连接了 FR-FMT-003 与 FR-TXT-010：格式提供“什么是注释”，会话规则提供“哪些语法项不算差异”。

**小节来源**
- [engine/ai-core/src/formats.rs:1614-1892](file://engine/ai-core/src/formats.rs#L1614-L1892)

### formats/list、formats/save、formats/load 的协议契约

ai-protocol 定义的三个接口形成一组对称的数据流。

| RPC | 方向 | 参数 | 主要返回值 |
|---|---|---|---|
| `formats/list` | 引擎 → 前端 | 无 | `formats` 列表与 `builtin_count` |
| `formats/save` | 前端 → 引擎 | `formats: FileFormatSpec[]` | `saved` 与保存后的全量 `formats` |
| `formats/load` | 前端 → 引擎 | `path: string` | `loaded` 与加载后的全量 `formats` |

```mermaid
sequenceDiagram
    participant SettingsPage as "设置页"
    participant Runtime as "formatsRuntime.ts"
    participant Model as "formatsModel.ts"
    participant Protocol as "ai-protocol types.rs"
    participant Engine as "ai-engine 处理器"
    participant FS as "文件系统"

    SettingsPage->>Runtime: 读取 fileFormats
    Runtime->>Model: effectiveFormats(state)
    Model-->>Runtime: 生效格式列表
    Runtime-->>SettingsPage: 展示内置 + 自定义

    SettingsPage->>Engine: formats/save({ formats })
    Engine->>Engine: upsert 逐个替换或追加
    Engine-->>SettingsPage: saved、formats

    SettingsPage->>Engine: formats/load({ path })
    Engine->>FS: 读取 bcpack 或 JSON
    FS-->>Engine: 格式集文本
    Engine->>Engine: merge_pack
    Engine-->>SettingsPage: loaded、formats
```

**图表来源**
- [engine/ai-protocol/src/types.rs:2950-3066](file://engine/ai-protocol/src/types.rs#L2950-L3066)
- [engine/ai-core/src/formats.rs:1570-1645](file://engine/ai-core/src/formats.rs#L1570-L1645)

#### FormatsListResult

`FormatsListResult` 只暴露“生效序列”，并用 `builtin_count` 区分内置条目与自定义条目。这对前端渲染很重要：内建项可通过 id 参与覆盖，而自定义项需要额外删除能力。

#### FormatsSaveParams 与 FormatsSaveResult

`FormatsSaveParams` 接受 `FileFormatSpec[]`，由引擎按 id 执行覆盖或尾部追加。`saved` 统计本次真正新增的数量，而不是数组总长度；`formats` 返回保存后的完整生效序列。这与 `FormatRegistry::upsert` 返回布尔值的语义一致。

#### FormatsLoadParams 与 FormatsLoadResult

`FormatsLoadParams.path` 指向 `.bcpack` 或 JSON 格式集。引擎端将其反序列化为 `FormatPack`，再调用 `merge_pack`。版本大于 1 时应当拒绝加载；协议层的 `FormatPackError` 通过 RPC error 向上传播，不会静默降级。

**小节来源**
- [engine/ai-protocol/src/types.rs:2950-3066](file://engine/ai-protocol/src/types.rs#L2950-L3066)
- [engine/ai-core/src/formats.rs:1510-1645](file://engine/ai-core/src/formats.rs#L1510-L1645)

### 与 ui 层的双向同步机制

`ui/src/shell/settings/formatsRuntime.ts` 的职责很克制：它不做纯逻辑，只做“读设置 → 调用纯函数 → 回退默认”的边界封装。其关键点在于：

1. 从全局设置中取出 `fileFormats` 组。
2. 与 `defaultFileFormatsState()` 展开合并。
3. 通过 `effectiveFormats` 得到运行时生效列表。
4. 整个调用链放入 try-catch；一旦损坏就回落默认状态，不阻断打开文件。

```mermaid
flowchart LR
    Settings["sessionService.getGlobalSettings()<br/>fileFormats"] --> Merge["展开 defaultFileFormatsState() 与用户设置"]
    Merge --> Pure["formatsModel.effectiveFormats"]
    Pure --> Effective["有效格式序列"]
    Settings --> TryCatch{"try/catch"}
    TryCatch -->|"成功"| Effective
    TryCatch -->|"异常"| Default["effectiveFormats(defaultFileFormatsState())"]
```

**图表来源**
- [ui/src/shell/settings/formatsRuntime.ts:1-20](file://ui/src/shell/settings/formatsRuntime.ts#L1-L20)

双向同步可归纳为三条链路：

| 方向 | 触发点 | 数据 |
|---|---|---|
| 引擎 → UI | 启动设置页、`formats/list` | 内置目录 + 自定义 + `builtin_count` |
| UI → 引擎 | `formats/save` | 按 id 的全量覆盖或追加列表 |
| UI → 引擎 | `formats/load` | `.bcpack` / JSON 格式集 |

`formatsModel.test.ts` 覆盖了前端纯逻辑的关键约定，包括：

- `*.*` 与 `*` 都匹配任意名称。
- `*.c` 能匹配 `foo.c`。
- 禁用某一项后下一条同名掩码接管。
- 全匹配 `*` 会使后续具体掩码被标记为遮蔽。
- `exportFormatPack` 与 `importFormatPack` 在 roundtrip 后保持内置 override 落位。
- 新建自定义格式自动带上注释语法元素。
- 内置前缀不可被自定义占用。

**小节来源**
- [ui/src/shell/settings/formatsRuntime.ts:1-20](file://ui/src/shell/settings/formatsRuntime.ts#L1-L20)
- [ui/src/shell/settings/formatsModel.test.ts:1-249](file://ui/src/shell/settings/formatsModel.test.ts#L1-L249)

### 自定义格式扩展方式

新增一种文件类型有两种路径。

#### 运行时追加运行时注册表

在引擎或插件初始化阶段，构造一个 `FileFormat`，然后通过 `FormatRegistry::upsert` 加入现有注册表。`upsert` 的行为是：

- 若目标 `id` 已存在，则替换原条目并返回 `false`。
- 否则压入末尾并返回 `true`。

这是“后注册者可覆盖内置 id”的关键通道，也是 `formats/save` 的实际落地语义。

#### 运行时注册 GrammarElement

语法元素不需要单独注册到全局表；它已经以 `Vec<SyntaxItem>` 的形式存在于某个 `FileFormat.grammar` 中。新增一个语法元素的典型方式是：

1. 构造若干个 `SyntaxItem`。
2. 包装成新的 `GrammarElement`。
3. 作为该格式的 `grammar` 新元素追加。
4. 元素名将成为 `unimportant_elements` 的匹配键。

这种方式不会引入全局可变状态，因为 `GrammarElement` 是可克隆的值类型。

#### 通过协议持久化

若要在设置中永久生效，应先构造 `FileFormatSpec`，再通过 `formats/save` 发送给引擎；若希望跨机器共享，应先导出 `FormatPackSpec`，再交给其他环境通过 `formats/load` 注入。

```mermaid
flowchart TD
    NewSpec["构造 FileFormatSpec 或 FileFormat"] --> Insert{"id 是否已存在"}
    Insert -->|"是"| Overwrite["upsert 返回 false<br/>覆盖既有格式"]
    Insert -->|"否"| Append["upsert 返回 true<br/>追加至末尾"]
    Append --> Persist{"需要持久化？"}
    Overwrite --> Persist
    Persist -->|"是"| Save["formats/save 或 exportFormatPack"]
    Persist -->|"否"| RuntimeOnly["仅影响本次会话"]
    Save --> Load["formats/load 在其它进程恢复"]
```

**图表来源**
- [engine/ai-core/src/formats.rs:1096-1110](file://engine/ai-core/src/formats.rs#L1096-L1110)
- [engine/ai-protocol/src/types.rs:2960-3010](file://engine/ai-protocol/src/types.rs#L2960-L3010)

**小节来源**
- [engine/ai-core/src/formats.rs:1096-1110](file://engine/ai-core/src/formats.rs#L1096-L1110)
- [engine/ai-core/src/formats.rs:1510-1645](file://engine/ai-core/src/formats.rs#L1510-L1645)
- [engine/ai-protocol/src/types.rs:2960-3010](file://engine/ai-protocol/src/types.rs#L2960-L3010)

## 依赖关系分析

```mermaid
graph LR
    CoreFormat["formats.rs<br/>FormatRegistry / FileFormat"] --> CoreMask["mask_matches / glob_match"]
    CoreFormat --> CoreSniff["sniff_bytes / sniff_shebang / strip_utf8_bom"]
    CoreFormat --> CoreGrammar["GrammarElement / SyntaxItem / line_classify"]
    CoreFormat --> CoreRegistry["builtin_registry"]
    ProtocolTypes["ai-protocol types.rs<br/>FileFormatSpec / GrammarElementSpec"] --> GeneratedTs["ui/protocol/generated/*.ts"]
    RuntimeTs["formatsRuntime.ts"] --> GeneratedTs
    ModelTestTs["formatsModel.test.ts"] --> RuntimeTs
    ModelTestTs --> GeneratedTs
```

**图表来源**
- [engine/ai-core/src/formats.rs:1-680](file://engine/ai-core/src/formats.rs#L1-L680)
- [engine/ai-core/src/formats.rs:1894-1910](file://engine/ai-core/src/formats.rs#L1894-L1910)
- [engine/ai-protocol/src/types.rs:2685-3066](file://engine/ai-protocol/src/types.rs#L2685-L3066)

| 依赖方向 | 耦合程度 | 风险与建议 |
|---|---|---|
| `FileFormat` ↔ `GrammarElement` | 高内聚 | 两者属于同一语法包的组合结构，调整时需同时校验 `unimportant_mask` |
| `FileFormat` ↔ `FormatViewKind` | 低 | 视图枚举需与协议保持枚举顺序稳定 |
| `FormatRegistry` ↔ `mask_matches` | 中 | 改变掩码语义会影响 `shadowed_ids` 与测试矩阵 |
| `FormatRegistry` ↔ `builtin_registry` | 低 | `OnceLock` 避免了重复构造开销 |
| `ai-core` ↔ `ai-protocol` | 中 | 协议字段只增不改；新增列优先使用 `Option` 而非直接修改已有字段 |
| `ui` ↔ `generated` | 中 | 生成代码不应手动修改，应由 ts-rs 重新生成 |

**小节来源**
- [engine/ai-core/src/formats.rs:1092-1138](file://engine/ai-core/src/formats.rs#L1092-L1138)
- [engine/ai-protocol/src/types.rs:1-14](file://engine/ai-protocol/src/types.rs#L1-L14)

## 性能考量

`formats.rs` 的设计刻意偏向“只读计算 + 少量一次性分配”。值得注意的细节如下：

| 关注点 | 当前做法 | 影响 |
|---|---|---|
| 内置表创建 | `OnceLock<FormatRegistry>` | 进程内首次访问时一次性构造，此后零拷贝获取 |
| 掩码比较 | 先整体 `trim` 与 `to_lowercase`，特殊串短路为 `*.*` / `*` | 普通匹配走 `glob_match`，避免正则引擎 |
| 多字节字符 | `char_indices().nth(pos)` 再切片 | 避免中文或 emoji 导致 `&str` 切片 panic |
| 语法项匹配 | `match_len_at` 返回最大跨度后跳过 | 单次行扫描可完成所有语法项比对 |
| 轻量正则 | 手写原子解析 + 回溯 | 比完整 PCRE 更快，但只支持字面、`.`、字符类、`*+?` 与转义 |
| 二进制嗅探 | 魔数与 NUL 前 O(k) 前缀比较 | 通常在几十字节内结束 |
| `shadowed_ids` | 双层循环加短路的 `mask == "*" || "*.*"` 判断 | 设置页交互频繁，但条数通常远小于数千 |
| `unimportant_mask` | `UNIMPORTANT_MARK` 字符替换 | 把不同注释行映射到同样内容，降低后续哈希成本 |

需要注意的风险是 `shadowed_ids` 在大量自定义格式下呈二次增长；此外，`match_len_at` 会为 Delimited 语法收集整行 `Vec<char>`。对于超大日志文件，这一路径仍发生在 diff 之前的预处理环节，一般不会造成主比较性能瓶颈，但如果新增昂贵的 `regex=true` 模式，则需要补充对应基准用例。

**小节来源**
- [engine/ai-core/src/formats.rs:432-680](file://engine/ai-core/src/formats.rs#L432-L680)
- [engine/ai-core/src/formats.rs:1070-1138](file://engine/ai-core/src/formats.rs#L1070-L1138)
- [engine/ai-core/src/formats.rs:1614-1892](file://engine/ai-core/src/formats.rs#L1614-L1892)

## 故障排查指南

| 现象 | 可能原因 | 排查建议 |
|---|---|---|
| 某个 `.log` 文件没有进入预期格式 | 前面存在全匹配 `*` 或相同掩码 | 检查 `shadowed_ids` 是否包含该 id；把更具体的掩码放在更靠前的位置 |
| 禁用格式仍然被选中 | 对 id 使用了错误的覆盖通道 | 自定义格式只能通过 `upsertCustom` 调整；`overrides` 只对内置 id 生效 |
| 掩码 `*.` 没有匹配文件 | 它只匹配无扩展名文件 | 使用 `*` 或 `*.*` 匹配任意名称 |
| `sniff_bytes` 返回二进制但文件可打开 | 首字节含 NUL 或落入魔数表 | 检查 PDF、ZIP、PNG、ELF、glibc ELF、JAR 等特征；可在加载时改为强制文本 |
| shebang 识别成错误语言 | `env` 后的解释器被截断或命名不常规 | 确认 shebang 位于第一行且不含多余注释；Python 系列会被归一为 `python` |
| 注释差异仍然明显 | 未在会话规则中勾选该语法元素 | 确认 `unimportant_elements` 中包含正确的 `GrammarElement.name` |
| `formats/load` 失败 | JSON 损坏、`version > 1` 或缺少 `formats` 字段 | 检查导入文件的 JSON 结构以及 `version` 是否为 1 |
| 前端读取格式列表抛出异常 | `fileFormats` 设置损坏 | `formatsRuntime.effectiveFormatsFromSettings` 会回落到内置默认，不应阻塞打开 |

**小节来源**
- [ui/src/shell/settings/formatsModel.test.ts:90-160](file://ui/src/shell/settings/formatsModel.test.ts#L90-L160)
- [engine/ai-core/src/formats.rs:1510-1610](file://engine/ai-core/src/formats.rs#L1510-L1610)
- [engine/ai-core/src/formats.rs:1894-1910](file://engine/ai-core/src/formats.rs#L1894-L1910)

## 结论

`engine/ai-core/src/formats.rs` 承担了 AI 比较引擎中最基础的“文件名 + 字节头 → 格式 → 视图”决策。它把较容易出错的 BC 风格通配符语义、二进制魔数识别、shebang 归一化、注释与字符串语法解析，以及不重要行折叠，全部收敛为一组纯函数，并通过 `FormatRegistry` 提供统一的 `detect`、`classify_file`、`upsert`、`shadowed_ids`、`to_pack` 和 `merge_pack` 入口。

协议层则在 `ai-protocol` 中以 `FileFormatSpec`、`FormatPackSpec`、`GrammarItemSpec`、`GrammarElementSpec` 和三个 format API 的结果类型固化了“可读、可持久、可跨进程”的最小集合。用户界面层通过 `formatsRuntime.ts` 完成“IO + 纯函数”的边界隔离，并用 `effectiveFormatsFromSettings` 保证配置损坏时仍可安全打开文件。

对于需要新增语言或文件格式的开发者，推荐顺序是：先在引擎侧用 `FileFormat` 与 `GrammarElement` 验证算法正确性，再用 `FormatPack` 做导出/导入 roundtrip 测试，最后通过 `formats/save` 把运行时变更纳入持久格式集。

## 附录：新增文件格式的 Rust 示例

下面的示例聚焦于“如何注册一个新格式”，不复制仓库中的完整常量定义，只给出方法路径供定位实现。

**第一步：定义语法元素。**

构造一个 `GrammarElement`，其中 `items` 按照优先级排列。例如第一个元素为注释、第二个元素为字符串。若新增元素用于“不重要内容折叠”，还需要保证 `name` 可被会话规则中的 `unimportant_elements` 匹配。

相关实现位置：

- `GrammarElement::new`
- `SyntaxItem::Delimited`
- `SyntaxItem::Text`
- `SyntaxItem::Column`
- `SyntaxItem::RowTitle`

**第二步：构造文件规格。**

使用 `FileFormat::text` 传入 id、描述、掩码数组与语法元素。若目标是十六进制、表格或图片，使用 `view_format` 传入 `FormatViewKind` 即可，无需语法元素。

**第三步：注册进运行时表。**

- 新增：`registry.upsert(FileFormat::text(...))`，返回 `true`。
- 覆盖：`registry.upsert(FileFormat { id: ..., .. })`，返回 `false`。
- 导出当前会话表：`registry.to_pack()`。
- 从外部文件合并：`registry.merge_pack(&pack)`。

**第四步：查询与验证。**

- 掩码匹配：`mask_matches("*.xxx", "name.xxx")`。
- 文件探测：`registry.detect("name.xxx", &head)`。
- 文本或二进制分类：`registry.classify_file("name.xxx", &head)`。
- 行级别重要性折叠：`line_classify(&text, &grammar, &unimportant_elements, Some(line_index))`。
- 进程级复用：`builtin_registry()`。

**第五步：与协议及前端对齐。**

若要让前端也能看到该格式，需要：

1. 在 `ai-protocol` 中确认 `FileFormatSpec` 已包含所需字段。
2. 重新执行 ts-rs 生成步骤，确保 `ui/src/protocol/generated` 更新。
3. 通过 `formats/save` 发送该 `FileFormatSpec`。
4. 用 `formats/list` 核对 `formats` 列表与 `builtin_count`。
5. 如需跨进程迁移，导出 `FormatPackSpec` 后用 `formats/load` 加载。

相关接口定位：

| 目标 | 类型或函数 |
|---|---|
| 运行时语法元素 | `GrammarElement`、`SyntaxItem` |
| 文件格式 | `FileFormat`、`FormatRegistry` |
| 外部格式载体 | `FormatPack`、`FormatPackError` |
| 协议载荷 | `FileFormatSpec`、`FormatPackSpec`、`GrammarElementSpec`、`GrammarItemSpec` |
| 查询协议 | `FormatsListResult` |
| 保存协议 | `FormatsSaveParams`、`FormatsSaveResult` |
| 加载协议 | `FormatsLoadParams`、`FormatsLoadResult` |

**小节来源**
- [engine/ai-core/src/formats.rs:149-278](file://engine/ai-core/src/formats.rs#L149-L278)
- [engine/ai-core/src/formats.rs:1092-1110](file://engine/ai-core/src/formats.rs#L1092-L1110)
- [engine/ai-core/src/formats.rs:1510-1645](file://engine/ai-core/src/formats.rs#L1510-L1645)
- [engine/ai-protocol/src/types.rs:2800-3066](file://engine/ai-protocol/src/types.rs#L2800-L3066)