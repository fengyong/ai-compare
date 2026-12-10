# 算法矩阵对拍与 fixtures 生成

<cite>
**本文引用的文件**   
- [crosscheck_test.rs](file://tests/algodiff_matrix/crosscheck_test.rs)
- [fixtures.json](file://tests/algodiff_matrix/fixtures.json)
- [generate_fixtures.py](file://tests/algodiff_matrix/generate_fixtures.py)
- [table_test.rs](file://tests/table_matrix/table_test.rs)
- [table_fixtures.json](file://tests/table_matrix/fixtures.json)
- [table_generate_fixtures.py](file://tests/table_matrix/generate_fixtures.py)
- [merge3_test.rs](file://tests/merge3_matrix/merge3_test.rs)
- [then_eof_outputs.golden.json](file://tests/merge3_matrix/then_eof_outputs.golden.json)
- [merge3_outputs.golden.json](file://tests/merge3_matrix/merge3_outputs.golden.json)
- [crosscheck_report.golden.json](file://tests/merge3_matrix/crosscheck_report.golden.json)
- [hex_test.rs](file://tests/hex_matrix/hex_test.rs)
- [patch_test.rs](file://tests/patch_matrix/patch_test.rs)
- [script_test.rs](file://tests/script_matrix/script_test.rs)
- [report_test.rs](file://tests/report_matrix/report_test.rs)
- [golden_test.rs](file://tests/golden/golden_test.rs)
- [Cargo.toml](file://tests/Cargo.toml)
- [lib.rs](file://tests/src/lib.rs)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考虑](#性能考虑)
8. [常见问题排查](#常见问题排查)
9. [结论](#结论)
10. [附录](#附录)

## 简介

本项目在 `tests` 目录下构建了一套**矩阵式对拍测试体系**，其目标是通过同一批语料驱动不同实现或同一实现的不同算法配置，再比对输出。这种设计的价值在于：

- 将“输入”和“期望输出”集中管理为 fixtures 或 golden 快照；
- 用多个参考实现（Python difflib、git diff / merge-file / apply、xxd）做横向校验；
- 对无法完全唯一确定的对齐场景，提供性质断言（编辑量守恒、无缝覆盖、无假等值）而非逐元素硬相等；
- 把 Python 侧归一语义与 Rust 侧行为差异显式文档化。

整体由三类构件组成：

| 类型 | 职责 | 典型位置 |
|---|---|---|
| 语料生成器 | 用 Python 参考实现写出结构化 fixtures | `tests/*/generate_fixtures.py` |
| 矩阵测试用例 | 以 fixtures 驱动 Rust 引擎并断言一致性 | `tests/*_matrix/*_test.rs` |
| Golden 产物 | 固定输出的 JSON / golden 文本快照 | `tests/*_matrix/*.golden.*`、`tests/golden/snapshots/**` |

## 项目结构

`tests` 是一个独立的 Cargo crate `ai-compare-tests`，其 `Cargo.toml` 声明了各个矩阵测试目标；每个子目录通常包含“测试代码 + 可选 fixtures.json + 可选 generate_fixtures.py”。

```mermaid
graph TB
    Tests["集成测试 crate<br/>ai-compare-tests"] --> Algodiff["algodiff_matrix<br/>diff_text/myers/patience/histogram 多算法对拍"]
    Tests --> Merge3["merge3_matrix<br/>三向合并 golden 与 then_eof 分支"]
    Tests --> Hex["hex_matrix<br/>十六进制对齐模式"]
    Tests --> Patch["patch_matrix<br/>补丁解析与应用"]
    Tests --> Table["table_matrix<br/>表格 diff 行清单"]
    Tests --> Script["script_matrix<br/>脚本行为"]
    Tests --> Report["report_matrix<br/>报告产物"]
    Tests --> Golden["golden<br/>协议响应快照"]

    Algodiff --> FixA["fixtures.json<br/>cases + difflib_hunks + git_hunks"]
    Table --> FixT["fixtures.json<br/>leftRows / rightRows"]
    Algodiff --> PyA["generate_fixtures.py<br/>difflib + git diff -U0"]
    Table --> PyT["generate_fixtures.py<br/>python csv oracle"]

    Tests --> Harness["公共测试库<br/>cli_bin / engine_bin / ensure_*_fresh"]
```

**图示来源**

- [Cargo.toml:1-83](file://tests/Cargo.toml#L1-L83)
- [crosscheck_test.rs:1-25](file://tests/algodiff_matrix/crosscheck_test.rs#L1-L25)
- [table_test.rs:1-20](file://tests/table_matrix/table_test.rs#L1-L20)
- [merge3_test.rs:1-25](file://tests/merge3_matrix/merge3_test.rs#L1-L25)

### 关键目录与职责对照

| 目录 | 主要测试目标名 | 主要对外契约 |
|---|---|---|
| `algodiff_matrix` | `algodiff_crosscheck` | 四种 line alignment 算法与 Python difflib、git diff 对齐 hunk 对比 |
| `table_matrix` | `table_matrix` | CSV 解析等价于 Python csv，diff 语义 golden |
| `merge3_matrix` | `merge3_matrix` | diff3 / merge marker golden 与 GNU diff3 -m、git merge-file 活体对拍 |
| `hex_matrix` | `hex_matrix` | xxd 渲染自洽与对齐 golden |
| `patch_matrix` | `patch_matrix` | git apply --check 一致性与自产补丁 roundtrip |
| `script_matrix` | `script_matrix` | `aic script run` 与 `aiscript` 进程级行为 |
| `report_matrix` | `report_matrix` | summary/patch/html/tree/stats golden 及 RPC 端到端 |
| `golden` | `golden` | 协议会话响应 JSON 快照 |

**本节引用来源**

- [Cargo.toml:1-83](file://tests/Cargo.toml#L1-L83)

## 核心组件

### fixtures 驱动的两条主线

所有矩阵都可以抽象为两条主线：

1. **生成阶段**：Python 脚本读取用户编写的原始语料，调用参考实现计算期望结果，写入 JSON fixtures。这一步承担“参考实现互相校验”的职责。
2. **校验阶段**：Rust 测试加载 fixtures，运行被测实现，使用字段级对比、容差或性质断言进行比对。

对于不需要 Python 依赖的矩阵，也可直接内联语料并用 golden JSON 固化输出。

**本节引用来源**

- [generate_fixtures.py:1-45](file://tests/algodiff_matrix/generate_fixtures.py#L1-L45)
- [crosscheck_test.rs:100-115](file://tests/algodiff_matrix/crosscheck_test.rs#L100-L115)
- [table_generate_fixtures.py:1-40](file://tests/table_matrix/generate_fixtures.py#L1-L40)
- [table_test.rs:20-35](file://tests/table_matrix/table_test.rs#L20-L35)

### pytest 虚拟环境 .venv-media 的作用

`.venv-media` 是仓库中的 Python 虚拟环境目录，用于隔离 Python 依赖。它被“媒体 / fixtures 生成流程”使用：生成器本身只依赖 Python 标准库 `difflib`、`csv`、`json`、`subprocess` 等，而 `.venv-media` 的存在说明项目为后续扩展 Python 依赖保留了专用环境，同时通过 `pyvenv.cfg` 标记虚拟环境根目录。

需要注意两点：

- 当前两个 `generate_fixtures.py` 未安装第三方包，因此仅需要系统 `python3`；
- CI 工作流中并没有执行 Python 生成器的步骤，fixtures 属于人工或本地维护的“预先生成数据”。

这意味着：如果 fixtures 缺失或未同步更新，Rust 测试会在运行时 `read_to_string` 失败，而不是编译期失败。

**本节引用来源**

- [generate_fixtures.py:1-45](file://tests/algodiff_matrix/generate_fixtures.py#L1-L45)
- [table_generate_fixtures.py:1-40](file://tests/table_matrix/generate_fixtures.py#L1-L40)

## 架构总览

```mermaid
sequenceDiagram
    participant Dev as "开发者"
    participant Py as "Python 生成器"
    participant FS as "fixtures 文件系统"
    participant Test as "Rust 矩阵测试"
    participant Engine as "ai-core 引擎 API"
    participant Oracle as "外部参考实现"

    Dev->>Py: 修改 / 新增语料
    Py->>Oracle: 调用 difflib / git diff / python csv
    Oracle-->>Py: 期望 hunks / 解析矩阵
    Py->>FS: 写入 fixtures.json
    Dev->>Test: cargo test <matrix>
    Test->>FS: 读取 fixtures.json
    Test->>Engine: 调用 diff_config / parse_table / merge3 / hex
    Engine-->>Test: sections / model / blocks / report
    Test-->>Dev: 断言成功或展示差异
```

**图示来源**

- [generate_fixtures.py:45-149](file://tests/algodiff_matrix/generate_fixtures.py#L45-L149)
- [crosscheck_test.rs:100-160](file://tests/algodiff_matrix/crosscheck_test.rs#L100-L160)
- [table_generate_fixtures.py:88-132](file://tests/table_matrix/generate_fixtures.py#L88-L132)
- [table_test.rs:35-90](file://tests/table_matrix/table_test.rs#L35-L90)

## 详细组件分析

### 算法对拍：algodiff_matrix

#### 设计思想

`algodiff_matrix` 的目标是验证 `ai-core` 四种行对齐算法——Standard、Myers、Patience、Histogram——在线性差分上的输出是否与两套独立参考实现一致。

该模块的核心约定是：

- `exact = true` 的用例要求 hunks 与 Python `difflib.SequenceMatcher(autojunk=False)` 以及 `git diff --no-index -U0` 的输出完全一致；
- `exact = false` 的用例（移动块、高重复行）允许不同对齐结果，但必须满足性质：重放可还原右侧、无假等值、两侧无缝覆盖、编辑行数与参考实现相同。

这意味着“完全一致”只适用于**对齐无歧义**的语料；当对齐不唯一时，回归到“等价性质的断言”，避免把具体算法选择误当作 bug。

```mermaid
flowchart TD
    Start(["加载 fixtures.json"]) --> ReadCase["读取 name / left_raw / right_raw / exact"]
    ReadCase --> BuildTable["构造左右 LineTable"]
    BuildTable --> RunAlgo["按四种算法调用 diff_config"]
    RunAlgo --> Exact{"exact == true ?"}
    Exact -->|"是"| HunksMatch["hunks 必须等于 difflib 和 git"]
    Exact -->|"否"| Properties["性质校验：无缝覆盖 / 无假等值 / Equal 等长"]
    Properties --> EditBalance["编辑行数等于参考实现"]
    HunksMatch --> Properties
    EditBalance --> AllProps["对所有用例再做通用性质校验"]
    AllProps --> End(["结束"])
```

**图示来源**

- [crosscheck_test.rs:1-25](file://tests/algodiff_matrix/crosscheck_test.rs#L1-L25)
- [crosscheck_test.rs:45-95](file://tests/algodiff_matrix/crosscheck_test.rs#L45-L95)
- [crosscheck_test.rs:155-200](file://tests/algodiff_matrix/crosscheck_test.rs#L155-L200)

#### fixtures.json 结构

`algodiff_matrix/fixtures.json` 顶层为 `cases` 数组，每项至少包含以下字段：

| 字段 | 含义 |
|---|---|
| `name` | 用例名称 |
| `left_raw` | 左侧原始文本 |
| `right_raw` | 右侧原始文本 |
| `exact` | 是否要求 hunks 与两套参考实现精确一致 |
| `note` | 人类可读说明 |
| `difflib_hunks` | `SequenceMatcher(opcodes)` 中非 equal 段的 `[i1, i2, j1, j2]` |
| `git_hunks` | 从 `git diff -U0` hunk 头解析出的 `[left_start, left_end, right_start, right_end]` |

测试代码会把 JSON 反序列化为 `serde_json::Value`，并通过键路径取出各字段；其中 hunks 的解析要求每个 hunk 都是长度为 4 的数组。

**本节引用来源**

- [crosscheck_test.rs:100-160](file://tests/algodiff_matrix/crosscheck_test.rs#L100-L160)
- [fixtures.json:1-45](file://tests/algodiff_matrix/fixtures.json#L1-L45)

#### Python 生成器输入与输出

`generate_fixtures.py` 的语料由脚本顶部 `CASES` 中的 `case(...)` 调用构造；每条记录由 name、left、right、exact、note 表达，生成器再用 difflib 和 git 同时计算期望 hunk。

生成过程中的重要约束：

1. **统一行规范**：`norm_lines` 按 ai-core 默认骨架的“键”语义处理行尾风格，但保留末行有无换行的结构性差异；
2. **git 输入规范**：`git_norm` 把行尾统一为 LF，末尾缺换行则去掉，使 git diff -U0 的结果稳定；
3. **一致性自检**：对 `exact = true` 的用例，断言 difflib 和 git 结果相等；不等说明该语料存在歧义，不应标记为 exact。

```mermaid
flowchart TD
    Entry(["执行 generate_fixtures.py"]) --> ForEach["遍历 CASES"]
    ForEach --> NormLeft["norm_lines(left)"]
    ForEach --> NormRight["norm_lines(right)"]
    ForEach --> GitNorm["git_norm(left/right)"]
    NormLeft --> Difflib["SequenceMatcher autojunk=false"]
    NormRight --> Difflib
    GitNorm --> GitDiff["git diff --no-index -U0"]
    Difflib --> Collect["收集非 equal opcodes"]
    GitDiff --> ParseHunks["解析 @@ 行到 0 起半开区间"]
    Collect --> WriteCase["拼装 case 对象"]
    ParseHunks --> WriteCase
    WriteCase --> ExactCheck{"exact && difflib != git ?"}
    ExactCheck -->|"是"| Abort["中止：语料存在歧义"]
    ExactCheck -->|"否"| WriteJson["写 fixtures.json"]
    WriteJson --> Print["打印用例数与 hunk 数量"]
```

**图示来源**

- [generate_fixtures.py:45-120](file://tests/algodiff_matrix/generate_fixtures.py#L45-L120)
- [generate_fixtures.py:120-149](file://tests/algodiff_matrix/generate_fixtures.py#L120-L149)

#### crosscheck 断言策略

测试中的断言分为三层：

| 层级 | 位置 | 语义 |
|---|---|---|
| hunks 精确对比 | `exact = true` | 四种算法 hunks 必须同时等于 difflib 和 git |
| 性质断言 | 所有用例 | 左右区间连续、Equal 段左右长度相等且内容相同、左右全部覆盖 |
| 编辑量守恒 | `exact = false` | hunks 的删除行数加插入行数必须等于参考实现 |

`changed_lines` 通过 hunks 的 `(end - start)` 求和得到变更规模；`assert_properties` 不比较整行字节，而是逐行比较 `LineTable.line(i).text`，从而接受行尾风格差异。

**本节引用来源**

- [crosscheck_test.rs:45-95](file://tests/algodiff_matrix/crosscheck_test.rs#L45-L95)
- [crosscheck_test.rs:95-140](file://tests/algodiff_matrix/crosscheck_test.rs#L95-L140)
- [crosscheck_test.rs:155-200](file://tests/algodiff_matrix/crosscheck_test.rs#L155-L200)

### 三向合并：merge3_matrix

#### 三层验证

`merge3_matrix` 是三向合并矩阵最完整的一部分，其测试文档明确说明三层验证目标：

1. golden 输出：≥20 语料 × 4 输出模式的确定性 snapshot；
2. 活体对拍：GNU `diff3 -m` 与 `git merge-file`；
3. 决策合成幂等性与重要性开关冲突缩小的行为测试。

```mermaid
flowchart TD
    Corpus["corpora() → Vec<Corpus>"] --> Mode{"输出模式"}
    Mode -->|"diff3 marker"| GenA["生成 diff3 格式 golden"]
    Mode -->|"merge marker"| GenB["生成 merge marker golden"]
    Mode -->|"auto-takeLeft"| GenC["自动取左 golden"]
    Mode -->|"auto-takeRight"| GenD["自动取右 golden"]

    GenA --> Snapshot["写入 merge3_outputs.golden.json"]
    GenB --> Snapshot
    GenC --> Snapshot
    GenD --> Snapshot

    Corpus --> Diff3["与 GNU diff3 -m 对拍"]
    Corpus --> MergeFile["与 git merge-file 对拍"]
    Diff3 --> Report["记录差异分析到 crosscheck_report.golden.json"]
    MergeFile --> Report
    Report --> ThenEof["then 分支 golden：then_eof_outputs.golden.json"]
```

**图示来源**

- [merge3_test.rs:1-30](file://tests/merge3_matrix/merge3_test.rs#L1-L30)
- [then_eof_outputs.golden.json:1-40](file://tests/merge3_matrix/then_eof_outputs.golden.json#L1-L40)

#### then_eof 分支 golden

`then_eof_outputs.golden.json` 不是普通 hunks 表，而是一个“行为契约”：key 表示用例标签，value 给出 base/left/right 原文与 `thenLeftRight`、`thenRightLeft` 两种 then 分支下的期望合并结果。

这类 fixture 的价值在于：它将 EOF 无换行边界条件下的 then 分支行为从“源码注释”提升为可回归的数据契约，避免不同算法或不同平台工具链带来的漂移。

**本节引用来源**

- [then_eof_outputs.golden.json:1-40](file://tests/merge3_matrix/then_eof_outputs.golden.json#L1-L40)

#### 已知情形处理

模块文档把 EOF 冲突与重复行歧义写成“已知差异”，这是黄金测试框架的典型用法：**差异可解释、结果仍合法，就不再视为错误**。这比盲目强制逐字节一致更稳健。

**本节引用来源**

- [merge3_test.rs:1-25](file://tests/merge3_matrix/merge3_test.rs#L1-L25)

### 十六进制对拍：hex_matrix

`hex_matrix` 的验证目标是三层的：

1. `render_hex_lines` 输出要与系统 `xxd -g1` 的逐字节渲染逐行一致；
2. `HexAlignMode::Full / Fast / None` 三种对齐模式下，块的 kind 和 left/right 区间符合 FR-HEX-002；
3. CLI 面退出码和摘要行为可观察。

其中，`render_matches_xxd_fixed_corpora` 直接通过管道把数据交给 `xxd -g1`，并断言地址列、十六进制列、ASCII 侧栏。这是一种“把操作系统工具当作参考实现”的对拍方式，非常适合二进制渲染这类强格式问题。

**本节引用来源**

- [hex_test.rs:1-40](file://tests/hex_matrix/hex_test.rs#L1-L40)
- [hex_test.rs:40-110](file://tests/hex_matrix/hex_test.rs#L40-L110)
- [hex_test.rs:110-210](file://tests/hex_matrix/hex_test.rs#L110-L210)

### 补丁应用：patch_matrix

`patch_matrix` 采用双通道策略：

| 通道 | 参考目标 | 断言重点 |
|---|---|---|
| git 对拍 | `git apply --check -p1` | Accept / Reject / Skip / KnownDiff |
| aic roundtrip | `aic diff` 输出 -> `aic patch apply` | 右侧内容还原正确 |

其核心数据结构 `Corpus` 把目标树、补丁文本、期望应用结果、git 预期和应用选项打包在一起；`GitExpect` 枚举专门区分“真一致”“真不一致”“跳过对拍”“已知设计差异”。

值得注意的设计是 `KnownDiff`：当 ai-core 与 git 因特性语义产生合理分歧时，显式记录而不让测试误报。当前示例包括 CRLF 容忍匹配、零上下文全文件补齐模糊搜索、以及无数据 binary patch 的跳过策略。

```mermaid
flowchart TD
    Corpus["15 条 Corpus 定义"] --> Check{"git apply --check"}
    Check -->|"Accept"| ACoreAccept["ai-core 也必须 Accept"]
    Check -->|"Reject"| ACoreReject["ai-core 也必须 Reject"]
    Check -->|"Skip"| KnownSkip["不对拍，跳过一致性判断"]
    Check -->|"KnownDiff"| KnownAccepted["记录已知差异"]

    ACoreAccept --> Roundtrip["aic diff 输出经 apply 还原右侧"]
    ACoreReject --> Roundtrip
    KnownSkip --> Roundtrip
    KnownAccepted --> Roundtrip
    Roundtrip --> Assert["断言目标文件最终内容"]
```

**图示来源**

- [patch_test.rs:1-50](file://tests/patch_matrix/patch_test.rs#L1-L50)
- [patch_test.rs:50-120](file://tests/patch_matrix/patch_test.rs#L50-L120)
- [patch_test.rs:120-220](file://tests/patch_matrix/patch_test.rs#L120-L220)

### 表格 diff：table_matrix

`table_matrix` 是另一个有 Python 生成器的矩阵，但其关注点与 algodiff 不同：

1. **解析层**：`parse_table` 结果必须与 Python `csv.reader` 一致；
2. **diff 语义层**：行类别、单元格状态 golden。

`generate_fixtures.py` 内部做了三项归一，以对齐 Python 与 ai-core 的边界语义：

| 差异 | 归一方式 |
|---|---|
| 空白行 | Python 产出 `[]`，ai-core 跳过；两侧统一跳过 |
| UTF-8 BOM | Python 剥离首单元格 BOM |
| 未闭合引号 | Python 宽松读到末尾，ai-core 报错；fixture 标记 `expectError` |

测试中使用 `include_str!("../table_matrix/fixtures.json")` 把 JSON 编译进二进制，再通过 `serde_json::from_str` 解析；TSV 用例通过名称检测自动切换到 tab 分隔符。

**本节引用来源**

- [table_generate_fixtures.py:1-45](file://tests/table_matrix/generate_fixtures.py#L1-L45)
- [table_generate_fixtures.py:88-132](file://tests/table_matrix/generate_fixtures.py#L88-L132)
- [table_test.rs:35-95](file://tests/table_matrix/table_test.rs#L35-L95)
- [table_fixtures.json:1-25](file://tests/table_matrix/fixtures.json#L1-L25)

### 脚本行为：script_matrix

`script_matrix` 不再是对接 Python，而是对接命令行进程：

- 沙箱创建临时目录与左右目录；
- `run_script` 调用 `aic script run`；
- `run_aiscript` 调用 `aiscript` 独立入口；
- 返回退出码、stdout、stderr；
- 通过文件内容断言 FOLDER-REPORT、TEXT-REPORT 等行为。

它的断言粒度是**进程级**，既检查语义，也检查 CLI 行为，例如 HTML 片段、XML 声明、stats 中的总数等。

**本节引用来源**

- [script_test.rs:1-25](file://tests/script_matrix/script_test.rs#L1-L25)
- [script_test.rs:50-110](file://tests/script_matrix/script_test.rs#L50-L110)
- [script_test.rs:110-170](file://tests/script_matrix/script_test.rs#L110-L170)

### 报告产物：report_matrix

`report_matrix` 的 fixture 策略主要是 golden snapshot：

- ≥12 个文本对 × 多布局抽查；
- ≥3 个文件夹快照；
- 关键布局落 golden 快照；
- HTML/XML 结构校验；
- patch 布局 roundtrip 至右侧文本还原；
- 真实 ai-engine 二进制 report/generate 的 RPC 端到端；
- 通过 `UPDATE_GOLDEN=1` 重新固化；
- 明确要求渲染器没有时钟依赖。

这说明 golden 矩阵不只是“diff 文本是否一样”，还承担了**稳定性契约**责任：任何导致时间、随机顺序、内存地址泄漏到输出的改动都必须被显式接受。

**本节引用来源**

- [report_test.rs:1-30](file://tests/report_matrix/report_test.rs#L1-L30)
- [report_test.rs:30-110](file://tests/report_matrix/report_test.rs#L30-L110)

### 基础 golden 快照：golden_test.rs

`golden_test.rs` 是整个矩阵体系的基线形态：固定目录树 + 文本对 -> 协议响应快照。它特别强调 `content_compare: Always`、字典序扫描、BFS 序和串行请求处理，从而保证“同输入 -> 同输出”。

它对快照的使用有一个很好实践：除了 golden JSON 比对，还有独立的属性断言，防止“测试只是死板的快照比较”。

**本节引用来源**

- [golden_test.rs:1-25](file://tests/golden/golden_test.rs#L1-L25)
- [golden_test.rs:25-120](file://tests/golden/golden_test.rs#L25-L120)

## 依赖关系分析

矩阵测试对 workspace 内的 crates 有清晰的分层依赖。

```mermaid
graph LR
    Harness["tests/src/lib.rs<br/>cli_bin / engine_bin / ensure_*_fresh"] --> Tests["tests/Cargo.toml<br/>ai-compare-tests"]

    Tests --> Core["ai-core<br/>diff_config / merge / hex / table / patch"]
    Tests --> Protocol["ai-protocol"]
    Tests --> Dir["ai-dir"]
    Tests --> Vfs["ai-vfs"]
    Tests --> Json["serde_json"]
    Tests --> Temp["tempfile"]

    Tests --> Cli["aic / aicc<br/>二进制 by cli_bin"]
    Tests --> Engine["ai-engine<br/>二进制 by engine_bin"]

    Tests --> External["外部命令<br/>git diff / git merge-file / git apply<br/>xxd / diff3"]
```

**图示来源**

- [Cargo.toml:1-83](file://tests/Cargo.toml#L1-L83)
- [lib.rs:1-60](file://tests/src/lib.rs#L1-L60)
- [lib.rs:110-200](file://tests/src/lib.rs#L110-L200)

### 测试入口注册

每个矩阵都通过 `[[test]]` 进入 `cargo test` 生命周期：

| 名称 | path | 矩阵主题 |
|---|---|---|
| `algodiff_crosscheck` | `algodiff_matrix/crosscheck_test.rs` | 四种算法对拍 |
| `table_matrix` | `table_matrix/table_test.rs` | CSV 解析 + 表格 diff |
| `hex_matrix` | `hex_matrix/hex_test.rs` | 十六进制对拍 |
| `patch_matrix` | `patch_matrix/patch_test.rs` | 补丁对拍 |
| `script_matrix` | `script_matrix/script_test.rs` | 脚本行为 |
| `report_matrix` | `report_matrix/report_test.rs` | 报告 golden 与 RPC |
| `merge3_matrix` | `merge3_matrix/merge3_test.rs` | 三向合并 |
| `golden` | `golden/golden_test.rs` | 协议快照 |

**本节引用来源**

- [Cargo.toml:1-83](file://tests/Cargo.toml#L1-L83)

### 二进制新鲜度保护

`tests/src/lib.rs` 中实现了 `engine_bin`、`cli_bin`、`ensure_engine_fresh`、`ensure_cli_fresh`。这个机制解决了典型的“单跑某个测试拿到旧二进制”的问题：

1. 按 manifest 所在目录推导 `target/<profile>`；
2. Windows 追加 `.exe`；
3. 收集引擎和 CLI 相关源码与配置文件最新 mtime；
4. 若源码更新而二进制更早，自动执行 `cargo build` 重建；
5. 重建失败直接 panic。

```mermaid
stateDiagram-v2
    [*] --> CheckBin
    CheckBin --> FindPath : "读取 CARGO_TARGET_DIR / profile"
    FindPath --> Exists : "检查二进制 mtime"
    Exists -->|"不存在"| Fail : "提示先构建 aic 或 workspace 测试"
    Exists -->|"已刷新"| Run
    Exists -->|"过期"| BuildNew : "cargo build 指定 crate"
    BuildNew -->|"成功"| Run
    BuildNew -->|"失败"| Error
    Run --> [*]
    Fail --> [*]
    Error --> [*]
```

**图示来源**

- [lib.rs:1-60](file://tests/src/lib.rs#L1-L60)
- [lib.rs:110-200](file://tests/src/lib.rs#L110-L200)

## 性能考虑

矩阵测试的整体复杂度主要来自三方面。

| 来源 | 影响 | 缓解方式 |
|---|---|---|
| Python 调用 git | 每次 case 都可能需要启动 `git` 进程 | 只在生成 fixtures 时调用，不在运行时循环 |
| xxd / git apply / diff3 | 进程启动开销 | 仅用于少数矩阵，固定 small corpus |
| golden 全文件比对 | 大型报告增长后比较成本上升 | golden 按布局拆分，配合 UPDATE_GOLDEN 显式刷新 |

此外，算法对拍的 `exact = false` 分支通过“编辑量守恒”替代“逐个 hunk 相等”，避免了在长重复行上退化为低效的全量内容比较；性质断言只遍历 sections，并按 `len()` 快速做 Equal 段大小比较。

**本节引用来源**

- [crosscheck_test.rs:45-95](file://tests/algodiff_matrix/crosscheck_test.rs#L45-L95)
- [hex_test.rs:40-110](file://tests/hex_matrix/hex_test.rs#L40-L110)
- [report_test.rs:1-30](file://tests/report_matrix/report_test.rs#L1-L30)

## 常见问题排查

###  fixtures 生成失败

常见表现是从 fixtures.json 读到空字段、关键字段不是 array、或生成器报 difflib 与 git 不一致。

建议按顺序排查：

1. 确认当前 Python 解释器支持生成器所需的标准库，尤其是 `subprocess` 能正确找到 `git`；
2. 对 `algodiff_matrix`，如果某条 `exact=true` 的用例两边都能被 difflib 和 git 解释成不同 hunk，说明该语料对齐有歧义，应该改语料或把 `exact` 改为 `false`；
3. 对 `table_matrix`，若出现“限定符未闭合”类错误，对应的是 `expectError=true` 的用例；这类语料不参与解析矩阵对拍，应在生成器中继续保留并在 Rust 侧断言错误信息。

**本节引用来源**

- [generate_fixtures.py:120-149](file://tests/algodiff_matrix/generate_fixtures.py#L120-L149)
- [table_generate_fixtures.py:1-45](file://tests/table_matrix/generate_fixtures.py#L1-L45)
- [table_test.rs:35-90](file://tests/table_matrix/table_test.rs#L35-L90)

### Python 依赖缺失

由于当前两个生成器只依赖 Python 标准库，最常见的“缺失”其实是系统缺少 `git`，而不是 `.venv-media` 中某个包。排查顺序应为：

1. 直接运行生成器脚本，看 stderr 是否指出找不到 `git diff`；
2. 单独执行 `git diff --no-index -U0` 验证当前 shell 环境；
3. 如果未来引入三方依赖，应先把虚拟环境初始化逻辑写入本地指南；目前 `.venv-media` 作为专用环境目录，便于将来切换。

**本节引用来源**

- [generate_fixtures.py:45-85](file://tests/algodiff_matrix/generate_fixtures.py#L45-L85)
- [table_generate_fixtures.py:88-132](file://tests/table_matrix/generate_fixtures.py#L88-L132)

### Golden 漂移排查

Golden 漂移通常有三种原因：

1. **确实的代码变动**：调整 golden 前先确认 diff 是预期行为；
2. **测试数据漂移**：例如文本对、快照构造参数变化；
3. **非确定性来源**：时间戳、随机 seed、迭代顺序、二进制路径。

推荐做法：

- 用 `UPDATE_GOLDEN=1` 覆盖 golden 前，先用 `cargo test` 只看一次实际 diff；
- 优先增加针对漂移字段的**轻量断言**，避免 golden 变成“盲区”；
- 对 HTML/XML 等易变文本，尽量只断言必要标签或语义片段；
- 报告矩阵要明确渲染器无时钟依赖，否则 golden 不可复现。

**本节引用来源**

- [golden_test.rs:1-25](file://tests/golden/golden_test.rs#L1-L25)
- [report_test.rs:1-30](file://tests/report_matrix/report_test.rs#L1-L30)

### Rust 运行时报 fixtures.json 不存在

Rust 测试不是在编译期绑定 fixtures 的内容，而是在运行时读取 `CARGO_MANIFEST_DIR/.../fixtures.json`。一旦遗漏提交或未执行生成器，会得到“文件不存在”的 runtime error。

修复动作：

1. 先回到对应目录执行 `generate_fixtures.py`；
2. 再跑 `cargo test -p ai-compare-tests --test <matrix_name>`；
3. 如果希望减少这类漏提交风险，可在本地文档中把生成 fixtures 加入矩阵新增步骤。

**本节引用来源**

- [crosscheck_test.rs:100-115](file://tests/algodiff_matrix/crosscheck_test.rs#L100-L115)
- [table_test.rs:20-30](file://tests/table_matrix/table_test.rs#L20-L30)

### 二进制版本过旧导致假绿

单跑某个测试目标不会自动重建 `aic`、`aicc`、`ai-engine`。虽然 `tests/src/lib.rs` 尝试通过 mtime 恢复，但路径推导失败或权限异常时会静默降级。

排查方法：

1. 先看 stderr 是否有 `[harness]` 前缀的重建日志；
2. 手动执行 `cargo build -p aic` 或 `cargo build -p ai-engine`；
3. 使用 `cargo test --workspace`，它会先构建整个 workspace。

**本节引用来源**

- [lib.rs:1-60](file://tests/src/lib.rs#L1-L60)
- [lib.rs:110-200](file://tests/src/lib.rs#L110-L200)

## 结论

这套算法矩阵对拍体系的核心价值可以概括为三点：

1. **用数据表达契约**：hunks、then 分支合并结果、表格解析矩阵、golden 快照、RPC 响应都是可直接比较的数据，比纯代码注释更容易回归。
2. **用层次化解耦不确定性**：能精确一致的地方强制精确；只能证明合法的领域用编辑量守恒、无缝覆盖、无假等值等性质约束。
3. **用外部实现扩大信任面**：git、xxd、Python 标准库与 GNU diff3 作为额外参考，使单一 Rust 实现的 bug 更容易暴露。

后续改进空间集中在：

- 把 fixtures 生成纳入本地或 CI 可重现的脚本流程；
- 对 golden 文件增加“最小字段断言 + golden 比对”的双重保护；
- 对 `KnownDiff` 和已知情形建立显式追踪，避免漂移演化成历史债务。

[本小节为总结性内容，不直接分析具体源文件]

## 附录

### 新增矩阵用例的标准步骤

以“准备 fixtures → 注册 case → 验证 golden → 提交”为主线：

1. **准备原始语料**
   - 如果是 CSV、diff 或纯文本，先在 `generate_fixtures.py` 中添加语料条目；
   - 确保 Python 生成器能在当前环境中执行完毕。
2. **重新生成 fixtures**
   - 执行 `python3 tests/<matrix>/generate_fixtures.py`；
   - 确认生成的 `fixtures.json` 语义字段完整，如 `difflib_hunks`、`git_hunks`、`leftRows`、`rightRows`。
3. **在对应 *_test.rs 中注册 or 使用 case**
   - 若已有 fixtures：直接在 `fixtures()` 或 include 的 JSON 下按索引访问；
   - 若使用内联 `Corpus` 或 golden snapshot：在测试函数顶部添加语料，并确保 golden 文件名与测试标识一致。
4. **验证 golden 输出**
   - 首次运行新 golden 时使用 `UPDATE_GOLDEN=1` 覆盖；
   - 二次运行取消环境变量，确认输出不再漂移。
5. **提交前复查**
   - 确认本次变更没有引入新的 `KnownDiff` 或 `exact` 不一致；
   - 如果新增的是对拍行为差异，先在模块 doc 中写明动机和范围；
   - 运行 `cargo test -p ai-compare-tests --test <matrix>`，再跑全量测试。

```mermaid
flowchart TD
    Prep["准备原始语料"] --> Py["运行 generate_fixtures.py"]
    Py --> Fixture["生成 fixtures.json"]
    Fixture --> Register["在 *test.rs 中注册 case 或使用快照"]
    Register --> Run["cargo test matrix"]
    Run --> Change{"golden 需要更新？"}
    Change -->|"是"| Update["UPDATE_GOLDEN=1 更新"]
    Change -->|"否"| Verify["运行全量矩阵"]
    Update --> Verify
    Verify --> Review{"是否存在未知 KnownDiff 或 drift？"}
    Review -->|"否"| Commit["提交"]
    Review -->|"是"| Document["补充模块 doc 与差异说明"]
    Document --> Commit
```

**图示来源**

- [generate_fixtures.py:120-149](file://tests/algodiff_matrix/generate_fixtures.py#L120-L149)
- [table_generate_fixtures.py:88-132](file://tests/table_matrix/generate_fixtures.py#L88-L132)
- [merge3_test.rs:1-25](file://tests/merge3_matrix/merge3_test.rs#L1-L25)
- [report_test.rs:1-30](file://tests/report_matrix/report_test.rs#L1-L30)

### fixtures 与 golden 的选择指南

| 场景 | 建议载体 | 理由 |
|---|---|---|
| 输入多、输出简单、希望 Python 参与期望计算 | `generate_fixtures.py` + `fixtures.json` | 期望由 reference implementation 决定 |
| 输出复杂且稳定，适合全文快照 | golden JSON / golden text | 全量回归成本低 |
| 对齐可能不唯一 | 性质断言 + edited-line balance | 避免把具体算法选择误判为回归 |
| 工具链兼容性问题 | golden + “已知情形”注释 | 把差异解释化而不是掩盖 |
| CLI / 进程级行为 | 子进程 + stdout/stderr/exit code | golden 不足以表达退出码或错误文本 |

**本节引用来源**

- [crosscheck_test.rs:1-25](file://tests/algodiff_matrix/crosscheck_test.rs#L1-L25)
- [patch_test.rs:1-50](file://tests/patch_matrix/patch_test.rs#L1-L50)
- [script_test.rs:1-25](file://tests/script_matrix/script_test.rs#L1-L25)