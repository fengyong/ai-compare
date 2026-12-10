# Golden 快照测试

<cite>
**本文引用的文件**
- [golden_test.rs](file://tests/golden/golden_test.rs)
- [lib.rs](file://tests/src/lib.rs)
- [merge3_session.golden.json](file://tests/golden/snapshots/merge3_session.golden.json)
- [text_paging_inline_importance.golden.json](file://tests/golden/snapshots/text_paging_inline_importance.golden.json)
- [dir_text_session.golden.json](file://tests/golden/snapshots/dir_text_session.golden.json)
- [dir_identical_html.golden.txt](file://tests/golden/snapshots/report/dir_identical_html.golden.txt)
- [simple_change_summary.golden.txt](file://tests/golden/snapshots/report/simple_change_summary.golden.txt)
- [unicode_patch.golden.txt](file://tests/golden/snapshots/report/unicode_patch.golden.txt)
- [long_lines_stats.golden.txt](file://tests/golden/snapshots/report/long_lines_stats.golden.txt)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考虑](#性能考虑)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 引言

Golden 快照测试是一种“期望输出先行、运行输出断言”的回归保护机制。本项目把两种主要形式同时纳入测试体系：

- **JSON 形态 golden**：以 `*.golden.json` 文件保存引擎响应序列，每次测试将实际输出的 JSON 与快照进行精确字符串比较。
- **报告形态 golden**：位于 `snapshots/report/` 下的 `*.golden.txt`，用于固定 HTML、CSV、List、Table、XML、Patch、Tree、Stats、Summary 等报告文本格式的输出。

其核心价值在于：**任何导致行为变化的代码改动都会被自动捕获**。如果修改后产生不同输出，测试会失败；只有人工确认变更后，才应通过更新流程刷新快照。

## 项目结构

Golden 相关代码集中在测试包中：`tests/golden/` 包含测试用例与快照目录，`tests/src/lib.rs` 则提供驱动引擎、构造语料、归一化路径、读取/写入快照等公共设施。

```mermaid
graph TB
    golden_test["tests/golden/golden_test.rs<br/>测试用例"]
    harness["tests/src/lib.rs<br/>公共测试设施"]
    snapshots["tests/golden/snapshots/<br/>golden 快照目录"]
    report_dir["tests/golden/snapshots/report/<br/>HTML / CSV / List / Table / XML<br/>Patch / Tree / Stats / Summary"]
    engine_bin["target/profile/ai-engine<br/>协议服务进程"]
    corpus["tempfile 创建的临时目录<br/>left/right 双树"]

    golden_test --> harness
    golden_test --> snapshots
    golden_test --> engine_bin
    harness --> corpus
    harness --> snapshots
    golden_test -. 生成并比对 .-> report_dir
```

**图源**
- [golden_test.rs:1-30](file://tests/golden/golden_test.rs#L1-L30)
- [lib.rs:1-15](file://tests/src/lib.rs#L1-L15)

### 文件组织约定

| 位置 | 作用 | 示例 |
|---|---|---|
| `tests/golden/golden_test.rs` | 测试用例入口、请求组装、行为断言与快照比对 | `golden_dir_and_text_session_snapshot` |
| `tests/golden/snapshots/*.golden.json` | JSON 会话/响应快照 | `dir_text_session.golden.json` |
| `tests/golden/snapshots/report/*.golden.txt` | 各报告格式的文本快照 | `dir_identical_html.golden.txt` |
| `tests/src/lib.rs` | 引擎调用、语料构建、归一化、快照 bless | `run_engine`、`build_corpus` |

**节来源**
- [golden_test.rs:1-30](file://tests/golden/golden_test.rs#L1-L30)
- [lib.rs:1-15](file://tests/src/lib.rs#L1-L15)

## 核心组件

Golden 测试体系由四个职责明确的部分组成。

### 测试用例模块：`tests/golden/golden_test.rs`

该模块定义三类 Golden 测试，全部遵循同一三段式结构：

1. 构建输入请求序列；
2. 执行引擎会话，得到输出数组；
3. 先做独立于快照的行为断言，再做快照比对。

当前覆盖的测试包括：

- `golden_dir_and_text_session_snapshot`：`initialize` → `dir/open` → 目录 delta → `text/open` → `text/sections` → `session/close` → 未知方法 → 不存在会话 → `shutdown`。
- `golden_text_paging_inline_and_importance_snapshot`：`text/lines` 分页、`text/inlineDiff` 懒计算、`text/sections` 带 `withKeys` 与 `importance` 重判，以及 `importanceUpdate` 通知。
- `golden_merge3_session_snapshot`：`text/merge3/open` → 分块窗口 → `decide`（含幂等）→ `output`（marker/plain）→ 手动编辑。

### 测试公共设施：`tests/src/lib.rs`

| 函数 | 职责 |
|---|---|
| `engine_bin()` | 根据 `AIC_ENGINE_BIN`、`CARGO_TARGET_DIR`、`profile` 定位引擎二进制 |
| `ensure_engine_fresh()` | 若二进制早于源码则现场重建 `ai-engine` |
| `cli_bin()` | 定位 CLI 二进制并强制保证最新 |
| `run_engine(inputs, record)` | 以 `--stdio` 启动子进程，序列化请求入 stdin、收集 stdout NDJSON |
| `build_corpus()` | 创建左/右目录树，包含同名相同文件、改名对、仅单侧文件、相同/不同二进制文件及子目录 |
| `normalize(value, roots)` | 递归删除 `mtimeMs`，并将真实路径替换为 `<LEFT>` / `<RIGHT>` 等占位符 |
| `test_data_dir()` | 返回 `tests/` 目录 |
| `snapshots_dir()` | 返回 `tests/golden/snapshots` |
| `should_bless()` | 读取环境变量 `UPDATE_GOLDEN`，等于 `"1"` 时开启 bless |
| `assert_matches_snapshot(name, path, actual_pretty)` | bless 模式下写回快照，否则读取期望并做逐行 diff |
| `req(id, method, params)` / `note(method, params)` | 组装 JSON-RPC 请求与通知 |
| `Rng`、`build_big_corpus()` | xorshift64* 确定性伪随机，构造大规模双树语料 |

**节来源**
- [lib.rs:1-15](file://tests/src/lib.rs#L1-L15)
- [lib.rs:201-260](file://tests/src/lib.rs#L201-L260)
- [lib.rs:350-425](file://tests/src/lib.rs#L350-L425)
- [lib.rs:426-475](file://tests/src/lib.rs#L426-L475)
- [lib.rs:476-542](file://tests/src/lib.rs#L476-L542)

### 快照断言机制

`assert_matches_snapshot` 是 golden 测试的最终判据：

- **bless 模式**（`UPDATE_GOLDEN=1`）：创建快照父目录并直接写入 `actual_pretty`。
- **校验模式（默认）**：读取期望文件；缺失时报错并提示使用 bless 命令；内容不等时，按行比对并最多截取 2000 个字符的差异信息。

`normalize` 是快照可比性的前提：它移除易变的 `mtimeMs`，并把绝对路径替换成占位字符串，从而让同一个逻辑在不同机器、不同临时目录路径下输出一致。

```mermaid
flowchart TD
    Start(["开始断言"]) --> Bless{"UPDATE_GOLDEN=1 ?"}
    Bless -->|是| CreateDir["创建快照父目录"]
    CreateDir --> WriteSnapshot["写入实际结果"]
    WriteSnapshot --> Success(["bless 成功"])

    Bless -->|否| ReadExpected["读取期望快照"]
    ReadExpected --> Missing{"文件存在？"}
    Missing -->|否| ErrorMissing["报错并提示 UPDATE_GOLDEN=1 生成"]
    Missing -->|是| CompareLines["逐行比较期望与实际"]
    CompareLines --> DiffFound{"发现差异？"}
    DiffFound -->|否| Success
    DiffFound -->|是| CollectDiff["收集至多 2000 字符差异"]
    CollectDiff --> ErrorMismatch["报错并附带差异片段"]
```

**图源**
- [lib.rs:426-475](file://tests/src/lib.rs#L426-L475)

**节来源**
- [lib.rs:426-475](file://tests/src/lib.rs#L426-L475)

### 快照目录与命名约定

snapshot 根目录为 `tests/golden/snapshots/`，其中的文件采用如下命名策略：

| 命名形式 | 含义 |
|---|---|
| `<scenario>.golden.json` | JSON 形态会话/响应快照 |
| `<scenario>_<format>.golden.txt` | 报告格式 snapshot，`_` 后接 HTML、CSV、List、Table、XML、Patch、Tree、Stats、Summary 之一 |
| `<scenario>_<format>.golden.json` | 特定场景+格式的双态 golden，如 `dir_text_session.golden.json` |

当前 JSON 形态 snapshot 包括：

- `dir_text_session.golden.json`：目录与文本混合会话。
- `text_paging_inline_importance.golden.json`：分页、行内 diff 与重要性重判。
- `merge3_session.golden.json`：三向合并会话决策流程。

报告形态 golden 位于 `snapshots/report/`，目前覆盖的场景与格式矩阵包括：

| 场景 | 已生成的报告格式 |
|---|---|
| `dir_identical_*` | csv、html、list、stats、summary、tree、xml |
| `dir_mixed_*` | csv、html、list、stats、summary、tree、xml |
| `dir_orphans_only_*` | csv、html、list、stats、summary、tree、xml |
| `simple_change_*` | html、patch、stats、summary |
| `unicode_*` | html、patch、stats、summary |
| `whitespace_only_diff_*` | html、patch、stats、summary |
| `delete_tail_*` | html、patch、stats、summary |
| `insert_head_*` | html、patch、stats、summary |
| `moves_blocks_*` | html、patch、stats、summary |
| `interleaved_edits_*` | html、patch、stats、summary |
| `long_lines_*` | html、patch、stats、summary |
| `no_trailing_newline_*` | html、patch、stats、summary |
| `mixed_*` | html、patch、stats、summary |
| `identical_*` | html、stats、summary |
| `content_vs_empty_*` | html、patch、stats、summary |
| `empty_vs_content_*` | html、patch、stats、summary |
| `crlf_vs_lf_content_*` | html、patch、stats、summary |

**节来源**
- [golden_test.rs:1-30](file://tests/golden/golden_test.rs#L1-L30)
- [lib.rs:405-415](file://tests/src/lib.rs#L405-L415)

## 架构总览

Golden 测试本质上是“外部进程的集成测试”。单元测试只验证内存数据结构，golden 测试则通过 `--stdio` 启动完整的引擎进程，把 JSON-RPC 消息序列作为标准输入输出流，再以快照文件固化可观察行为。

```mermaid
sequenceDiagram
    participant Test as "测试线程"
    participant Harness as "harness.run_engine"
    participant Engine as "ai-engine 进程"
    participant Snapshot as "golden 快照文件"

    Test->>Harness: run_engine(inputs)
    Harness->>Harness: ensure_engine_fresh()
    Harness->>Engine: spawn --stdio
    Test->>Harness: normalize(outputs)
    Harness->>Engine: 写入 NDJSON 请求行
    Engine-->>Harness: 返回 NDJSON 响应行
    Harness-->>Test: Vec&lt;Value&gt; outputs
    Test->>Snapshot: assert_matches_snapshot()
    alt UPDATE_GOLDEN=1
        Snapshot-->>Test: 写回快照
    else 默认
        Snapshot-->>Test: 读取并逐行比较
    end
```

**图源**
- [golden_test.rs:100-150](file://tests/golden/golden_test.rs#L100-L150)
- [lib.rs:201-260](file://tests/src/lib.rs#L201-L260)
- [lib.rs:426-475](file://tests/src/lib.rs#L426-L475)

## 详细组件分析

### JSON Golden：会话级快照

#### `golden_dir_and_text_session_snapshot`

该用例验证目录对齐、文本分段、会话生命周期和 JSON-RPC 错误码。其行为断言至少覆盖以下内容：

| 阶段 | 断言要点 |
|---|---|
| `initialize` | 版本号、`deltaBatching` 能力位、响应 id |
| `dir/open` | 行数 10、扫描状态 completed |
| `dir/delta` | rev、batch index、hasMore=false、upserts 共 10 行且顺序按字典序 |
| 行语义 | same、contentDiff、leftOnly、rightOnly、dirSame、kind=dir |
| `text/open` + `text/sections` | 左右行数、段数 equal/change/equal/insert |
| 窗口查询 | offset=1 count=1 仅返回 change 段且 hasMore=true |
| session/close | result 存在 |
| 未知方法 | error code -32601 |
| 不存在的会话 | error code 410 |
| shutdown | null result |

快照前会对每条输出调用 `normalize(&[(&left_str,"<LEFT>"), (&right_str,"<RIGHT>")])`，使路径无关；随后以 `serde_json::to_string_pretty` 格式化并与 `dir_text_session.golden.json` 比较。

#### `golden_text_paging_inline_and_importance_snapshot`

该用例面向 P3 新增特性：

- `text/lines` 分页：`start=0,count=2` 返回 2 行且 done=false；`start=2,count=10` 返回 3 行且 done=true；越界请求返回空页且 done=true。
- `text/sections`：Change 段的 inline 字段应为 `full`，非 Change 段为 `notComputed`。
- `text/inlineDiff`：Change 段返回词级 spans；Equal 段返回 0 行但 state=full；不存在的 section 返回 -32602。
- `withKeys`：Change 段对应左右双键条目数为 3。
- `importance` 重判：先推送 `text/sections` 通知，event=importanceUpdate，updatedIds=[1]，importance=unimportant；随后应答中第 1 段 important=unimportant，第 3 段保持 important。
- 能力位：`inlineDiff=true`、`linesRead=true`。

快照名 `text_paging_inline_importance.golden.json`。

#### `golden_merge3_session_snapshot`

该用例模拟一个典型三向合并工作流：

1. 创建 base、left、right 三个临时文件。
2. `text/merge3/open`：chunkCount=6、conflictCount=2、rev=0。
3. 两窗口 `text/merge3/sections`：首窗 hasMore=true，尾窗 hasMore=false。
4. `text/merge3/output mode=marker`：出现两处冲突标记，unresolvedChunks=[1,3]。
5. 提交 `{chunkId:1,left}, {chunkId:3,right}`，rev 变为 1，unresolvedChunks=[]。
6. 重复相同 decide，验证幂等：rev 不变。
7. plain output 结果为合并后的文本及 decidedCount=2。
8. `decide action=manual`，rev=2，再 output 得到包含手工编辑行的新结果。
9. session/close 与 shutdown。

快照使用 `normalize(&[(&pb,"<BASE>"), (&pl,"<LEFT>"), (&pr,"<RIGHT>")])`，文件名 `merge3_session.golden.json`。

**节来源**
- [golden_test.rs:31-200](file://tests/golden/golden_test.rs#L31-L200)
- [golden_test.rs:201-410](file://tests/golden/golden_test.rs#L201-L410)
- [golden_test.rs:410-485](file://tests/golden/golden_test.rs#L410-L485)

### 报告格式 golden：HTML、CSS、List、Table、XML、Patch、Tree、Stats、Summary

`tests/golden/snapshots/report/` 下的 golden 文件是各类报告格式的期望输出。这些文件的命名统一为：

`<scenario>_<format>.golden.txt`

其中 `<scenario>` 描述被测输入集合或行为特征，`<format>` 对应具体报告格式。以下按格式分类说明。

| 报告格式 | 文件名示例 | 断言重点 |
|---|---|---|
| HTML | `dir_identical_html.golden.txt`、`simple_change_html.golden.txt`、`unicode_html.golden.txt`、`long_lines_html.golden.txt` | 页面结构、表格、差异标注、超长行处理方式 |
| Patch | `simple_change_patch.golden.txt`、`unicode_patch.golden.txt`、`no_trailing_newline_patch.golden.txt` | unified patch、换行处理、尾随换行策略 |
| Stats | `dir_identical_stats.golden.txt`、`simple_change_stats.golden.txt`、`long_lines_stats.golden.txt` | 行列统计数字是否一致 |
| Summary | `dir_identical_summary.golden.txt`、`simple_change_summary.golden.txt`、`unicode_summary.golden.txt` | 总结文本的文案一致性 |
| CSV | `dir_identical_csv.golden.txt`、`dir_mixed_csv.golden.txt` | 分隔、转义、列顺序 |
| List | `dir_identical_list.golden.txt`、`dir_orphans_only_list.golden.txt` | 列表项与层级呈现 |
| Table | 由表矩阵测试配套 golden 文件约束 | 单元格对齐、跨行/跨列 |
| Tree | `dir_identical_tree.golden.txt`、`dir_mixed_tree.golden.txt`、`dir_orphans_only_tree.golden.txt` | 目录树缩进与状态图标 |
| XML | `dir_identical_xml.golden.txt`、`dir_mixed_xml.golden.txt`、`dir_orphans_only_xml.golden.txt` | 标签闭合、属性顺序、转义 |
| CSS | 通常内嵌在 HTML 快照中被整体约束 | 样式类名与布局类稳定 |

这类 golden 的价值在于：**报告渲染一旦变化，用户可见输出就会立即在 CI 中暴露**。它比“只断言段落数量”强得多，因为它是整个文档字符串层面的契约。

```mermaid
flowchart LR
    Report["报告生成器"] --> HTML["HTML 快照"]
    Report --> Patch["Patch 快照"]
    Report --> Stats["Stats 快照"]
    Report --> Summary["Summary 快照"]
    Report --> CSV["CSV 快照"]
    Report --> List["List 快照"]
    Report --> Table["Table 快照"]
    Report --> Tree["Tree 快照"]
    Report --> XML["XML 快照"]
```

本图为概念结构图，不映射具体源代码文件。

**节来源**
- [golden_test.rs:1-30](file://tests/golden/golden_test.rs#L1-L30)
- [lib.rs:405-415](file://tests/src/lib.rs#L405-L415)

### 为什么应先做行为断言再做快照比对

所有 golden 用例都遵循同一个顺序：

1. 获取 `outputs`；
2. 用 `assert_eq!`、`assert!(...)` 等断言关键字段；
3. 对每个输出调用 `normalize`；
4. 序列化并调用 `assert_matches_snapshot`。

这样设计的目的是防止“盲比对”：即使没有 golden 文件或 golden 被意外重置，用例仍会检查重要的返回值，避免行为退化被跳过。

**节来源**
- [golden_test.rs:130-190](file://tests/golden/golden_test.rs#L130-L190)
- [golden_test.rs:280-360](file://tests/golden/golden_test.rs#L280-L360)

### Golden 更新流程

Golden 快照不应手工直接编辑。推荐流程如下：

1. 确保引擎可运行。若未构建，则先执行对应构建步骤，或使用 `cargo test --workspace` 触发完整构建。
2. 以 bless 模式运行：

   ```
   UPDATE_GOLDEN=1 cargo test -p ai-compare-tests --test golden
   ```

3. 用版本控制工具审查变更，确认差异确实来自预期修改。
4. 提交 golden 文件。
5. 再次以正常模式运行，确认通过。

`assert_matches_snapshot` 在非 bless 模式下，找不到快照文件时会抛出提示信息，引导开发者执行上述 bless 命令。

**节来源**
- [lib.rs:426-475](file://tests/src/lib.rs#L426-L475)
- [golden_test.rs:1-10](file://tests/golden/golden_test.rs#L1-L10)
- [golden_test.rs:200-205](file://tests/golden/golden_test.rs#L200-L205)

### 为何不应随意改错输出

直接改写 golden 文件相当于覆盖断言本身，会让真正的问题“消失”。仓库注释明确指出，某些旧实现中的假绿测试曾经因为只依赖二进制定位而没有重新构建而失效；因此本项目在 harness 层引入 mtime 检查与可选重建。这提醒我们：golden 是契约，不是缓冲区。

**节来源**
- [lib.rs:16-95](file://tests/src/lib.rs#L16-L95)
- [lib.rs:426-475](file://tests/src/lib.rs#L426-L475)

## 依赖关系分析

Golden 测试依赖多个层次的外部资源。

```mermaid
graph LR
    golden_test["golden_test.rs"]
    lib_rs["tests/src/lib.rs"]
    protocol["ai-protocol"]
    core["ai-core"]
    dir_mod["ai-dir"]
    vfs["ai-vfs"]
    bin["ai-engine 二进制"]
    json_fmt["serde_json::Value"]

    golden_test --> json_fmt
    golden_test --> lib_rs
    lib_rs --> bin
    lib_rs --> protocol
    lib_rs --> core
    lib_rs --> dir_mod
    lib_rs --> vfs
    golden_test --> json_fmt
```

**图源**
- [golden_test.rs:1-20](file://tests/golden/golden_test.rs#L1-L20)
- [lib.rs:1-15](file://tests/src/lib.rs#L1-L15)

### 运行期依赖

| 依赖 | 说明 |
|---|---|
| `ai-engine` 二进制 | 通过 `--stdio` 启动，接收 NDJSON 请求并返回 NDJSON 响应 |
| `serde_json` | 请求参数、响应体、规范化与 pretty-print |
| `tempfile` | 为 Corpus、merge3 基/左/右文件提供临时目录，避免污染仓库 |
| `std::process` | 启动子进程、读写标准输入输出 |

### 构建期依赖

`ensure_engine_fresh()` 会检查引擎源码与配置文件的最后修改时间。若发现二进制较旧，则通过 `cargo build -p ai-engine --bin ai-engine --quiet` 现场重建。CLI 测试也有对应的 `ensure_cli_fresh()`。

**节来源**
- [lib.rs:16-95](file://tests/src/lib.rs#L16-L95)
- [lib.rs:96-180](file://tests/src/lib.rs#L96-L180)
- [lib.rs:201-260](file://tests/src/lib.rs#L201-L260)

## 性能考虑

Golden 测试的性能特点如下：

| 关注点 | 现状与建议 |
|---|---|
| 进程启动开销 | 每个用例都会 fork 一次 `ai-engine`。用例少时可以接受；大量 golden 用例应分组运行或复用工程级 CI 缓存 |
| 引擎重建检查 | mtime 扫描会遍历若干源码目录；首次冷启动可能略慢，之后命中 |
| 管道读写字节量 | `run_engine` 先把全部输入写到单独线程，再收集 stdout，避免大输出时死锁 |
| JSON 格式化 | 快照使用 `to_string_pretty`，属于 I/O 密集型；不要因追求性能而绕过 |
| 并行运行风险 | golden 使用 tempfile 隔离目录，天然互斥；但建议避免在同一进程内并行修改同一快照目录 |

本节提供一般性指导，不针对某一行源码。

## 故障排查指南

### 找不到引擎二进制

**现象**：断言报出 `引擎二进制不存在`。

**原因**：未构建 `ai-engine`，或 `CARGO_TARGET_DIR` 指向了非常规目录。

**处理**：

1. 执行构建目标所需的编译命令；
2. 或直接设置 `AIC_ENGINE_BIN` 指向已有二进制；
3. 也可运行全量测试任务以触发完整构建。

### 快照缺失

**现象**：`assert_matches_snapshot` 报错，提示 `快照缺失 ...`。

**处理**：按提示执行 bless 命令，然后再 review 实际差异。

### golden 不一致但差异很小

**现象**：失败信息中出现少量行差异。

**处理**：

1. 判断是否为有意变更；
2. 若是，执行 `UPDATE_GOLDEN=1 cargo test -p ai-compare-tests --test golden`；
3. 审查 diff；
4. 复跑一次 normal 模式。

### JSON 快照里出现机器路径

**现象**：快照在不同目录或不同平台上比对失败。

**原因**：未正确调用 `normalize`，或新增了未被占位规则覆盖的字段。

**处理**：在快照比对前，确保每条输出都已经过 `normalize`，并把新的可变路径加入 roots 参数。

**节来源**
- [lib.rs:201-260](file://tests/src/lib.rs#L201-L260)
- [lib.rs:350-425](file://tests/src/lib.rs#L350-L425)
- [lib.rs:426-475](file://tests/src/lib.rs#L426-L475)

## 结论

Golden 快照测试在本项目中承担“端到端行为契约”的角色。JSON golden 锁定协议响应的确定性输出，report golden 锁定用户可见报告的文本形态；二者都依赖统一的 bless 流程与维护规范。

使用建议总结如下：

- 新增用例时，先写 fixture，再通过 `UPDATE_GOLDEN=1` 生成期望快照，再提交 golden 文件。
- 不要直接编辑 golden 来掩盖失败。
- 优先保留独立于快照的行为断言。
- 保持命名约定，便于未来维护者理解 `<scenario>_<format>.golden.(txt|json)` 的含义。
- 若需变更行为，必须显式 bless、review 并提交变更，而不是静默覆盖。

[本节为总结性内容，不引用具体源码文件]